import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ReleaseLookup, ReleaseVersion } from "../../src/db/release-lookups";
import { ConveyorStore } from "../../src/db/store";
import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubAdapter, GitHubTransportError } from "../../src/plugins/github/shared/adapter";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { RELEASE_SOURCES } from "../../src/tasks/release-sources";
import { annotated, commitOf, release, ScriptedReleases, type ScriptedRepository } from "../support/scripted-releases";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
const REPOSITORY = "owner/my-app";
const github = { kind: "github", repository: REPOSITORY };
const NOW = "2026-12-21T12:00:00.000Z";

async function world(repositories: Record<string, ScriptedRepository>, options: { codeHost?: null } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-release-"));
  directories.push(root);
  const file = path.join(root, "db.sqlite");
  let store = await ConveyorStore.open(file);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: REPOSITORY, folder: "/f", configHash: "h" });
  for (const [index, id] of ["i1", "i2", "i3"].entries()) {
    store.upsertIssue({
      id, repositoryId: "repo", sourceNumber: index + 1, sourceUrl: `https://example.com/${index + 1}`, title: id,
      body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
  }
  const transport = new ScriptedReleases(repositories);
  const codeHost = options.codeHost === null ? null : new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));
  const call = async (name: string, input: unknown, issueId = "i1"): Promise<TaskResult> => {
    const deps = { store, issueId, codeHost, clock: () => new Date(NOW), run: { id: "run-1", actor: null } } as unknown as TaskDeps;
    return runTask(registry.require(name), { config: {}, context: {}, deps, input, actor: "kaveh", instance: { id: name, stage: "implementation", idempotencyKey: "k", resumed: false } });
  };
  return {
    transport,
    store: () => store,
    latest: (input: Record<string, unknown> = {}, issueId?: string) => call("release.latest", { source: github, ...input }, issueId),
    list: async (issueId?: string) => (output(await call("release.listLookups", {}, issueId)) as { lookups: ReleaseLookup[] }).lookups,
    call,
    reopen: async () => {
      store.close();
      store = await ConveyorStore.open(file);
    },
    events: () => store.events().read().filter((event) => event.type === "release.lookedUp"),
  };
}

const output = (result: TaskResult): unknown => {
  if (result.status !== "pass") throw new Error(`expected a pass, got ${JSON.stringify(result)}`);
  return result.output;
};
const versions = (result: TaskResult) => (output(result) as { versions: ReleaseVersion[] }).versions;
const tags = (result: TaskResult) => versions(result).map((version) => version.tag);
const failure = (result: TaskResult): string => {
  if (result.status !== "fail") throw new Error(`expected a failure, got ${JSON.stringify(result)}`);
  return result.message;
};
const published = (tag: string, publishedAt: string) =>
  ({ tag, commitSha: commitOf(tag), url: `https://github.com/${REPOSITORY}/releases/tag/${tag}`, publishedAt });

/** A newer prerelease and a draft above the stable release marked latest. */
const mixed: ScriptedRepository = {
  latest: "v1.5.0",
  releases: [
    release("v2.0.0", null, { draft: true }),
    release("v2.0.0-rc.1", "2026-12-01T00:00:00Z", { prerelease: true }),
    release("v1.5.0", "2026-11-01T00:00:00Z"),
    release("v1.4.0", "2026-10-01T00:00:00Z"),
  ],
};

describe("release.latest", () => {
  test("AC-1.1: returns the release GitHub marks as latest with its tag, commit, URL and date", async () => {
    const w = await world({ [REPOSITORY]: { releases: [release("v2.1.0", "2026-11-02T10:00:00Z"), release("v2.0.0", "2026-10-02T10:00:00Z")] } });
    expect(output(await w.latest())).toEqual({
      lookupId: expect.stringMatching(/.+/), source: github, fetchedAt: NOW, versions: [published("v2.1.0", "2026-11-02T10:00:00Z")],
    });
  });

  test("AC-1.2: the marked release wins over a newer one, and a draft is never returned", async () => {
    const w = await world({ [REPOSITORY]: {
      latest: "v1.9.1",
      releases: [release("v3.0.0", null, { draft: true }), release("v2.0.0", "2026-12-01T00:00:00Z"), release("v1.9.1", "2026-11-01T00:00:00Z")],
    } });
    expect(tags(await w.latest())).toEqual(["v1.9.1"]);
  });

  test("AC-1.3: both are tools, and release.latest records on every call instead of replaying a response", () => {
    expect(registry.require("release.latest")).toMatchObject({ kind: "tool", mutating: true, journal: false });
    expect(registry.require("release.listLookups").kind).toBe("tool");
    expect(registry.require("release.listLookups").mutating).toBeFalsy();
  });

  test("AC-1.3: an invalid input is refused before GitHub is asked", async () => {
    const w = await world({ [REPOSITORY]: mixed });
    for (const input of [
      { count: 0 }, { count: 21 }, { count: 1.5 }, { includePrereleases: "yes" }, { extra: true }, { source: undefined },
      { source: { kind: "github", repository: "owner" } }, { source: { kind: "github", repository: "a/b/c" } },
      { source: { kind: "github", repository: "owner/.." } }, { source: { kind: "github", repository: "../my-app" } },
      { source: { kind: "github", repository: "owner/my-app?x=1" } }, { source: { kind: "github", repository: REPOSITORY, extra: 1 } },
      { source: { kind: "unknown", name: "x" } },
    ]) {
      await expect(w.latest(input)).rejects.toThrow("Invalid input for task release.latest");
    }
    expect(w.transport.paths).toEqual([]);
    expect(await w.list()).toEqual([]);
    for (const count of [1, 20]) expect((await w.latest({ count })).status).toBe("pass");
  });

  test("AC-1.4: no stable release, or no code host, fails without a version and records nothing", async () => {
    const prereleases = await world({ [REPOSITORY]: { releases: [release("v1-rc", "2026-01-01T00:00:00Z", { prerelease: true }), release("v1", null, { draft: true })] } });
    expect(failure(await prereleases.latest())).toBe(`GitHub repository ${REPOSITORY} has no stable release; set includePrereleases to get its prereleases`);
    expect(await prereleases.list()).toEqual([]);
    const hostless = await world({}, { codeHost: null });
    expect(failure(await hostless.latest())).toContain("no code host");
    expect(await hostless.list()).toEqual([]);
  });

  test("AC-1.5: a GitHub failure names the repository, passes on no upstream text and records nothing", async () => {
    const w = await world({ [REPOSITORY]: mixed });
    w.transport.failure = new GitHubTransportError("GitHub API GET failed: HTTP 500 Authorization: token ghp_abcdefghijklmnopqrstuvwxyz", 1, "HTTP 500");
    const message = failure(await w.latest());
    expect(message).toContain(REPOSITORY);
    expect(message).toContain("could not be made (HTTP 500)");
    expect(message).not.toMatch(/token|Authorization|ghp_/);
    expect(await w.list()).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  test("AC-2.1: an annotated tag gives its commit", async () => {
    const w = await world({ [REPOSITORY]: { releases: [release("v3.0.0", "2026-11-02T10:00:00Z")], tags: annotated("v3.0.0", ["a".repeat(40)], "b".repeat(40)) } });
    expect(versions(await w.latest())[0]?.commitSha).toBe("b".repeat(40));
  });

  test("AC-2.2: a tag that leads to no commit fails naming the tag and records nothing", async () => {
    const w = await world({ [REPOSITORY]: { releases: [release("v1", "2026-01-01T00:00:00Z")], tags: { refs: { v1: { type: "blob", sha: "5".repeat(40) } }, objects: {} } } });
    expect(failure(await w.latest())).toContain("the tag v1 of a release could not be resolved to a commit");
    expect(await w.list()).toEqual([]);
  });

  test("AC-3.1: a newer prerelease is not returned unless asked for", async () => {
    const w = await world({ [REPOSITORY]: mixed });
    expect(tags(await w.latest())).toEqual(["v1.5.0"]);
    expect(tags(await w.latest({ includePrereleases: false }))).toEqual(["v1.5.0"]);
    expect(JSON.stringify(await w.list())).not.toContain("v2.0.0");
  });

  test("AC-4.1: with prereleases, a newer one comes first and a draft never appears", async () => {
    const w = await world({ [REPOSITORY]: mixed });
    expect(versions(await w.latest({ includePrereleases: true }))).toEqual([published("v2.0.0-rc.1", "2026-12-01T00:00:00Z")]);
    expect(tags(await w.latest({ includePrereleases: true, count: 3 }))).toEqual(["v2.0.0-rc.1", "v1.5.0", "v1.4.0"]);
  });

  test("AC-4.2: with prereleases, a newer stable release still comes first", async () => {
    const w = await world({ [REPOSITORY]: { releases: [release("v1.5.0-rc.1", "2026-10-01T00:00:00Z", { prerelease: true }), release("v1.5.0", "2026-11-01T00:00:00Z")] } });
    expect(tags(await w.latest({ includePrereleases: true }))).toEqual(["v1.5.0"]);
  });

  test("AC-5.1: count returns the newest stable releases, newest first, and records what it returned", async () => {
    const w = await world({ [REPOSITORY]: { latest: "v1.4.0", releases: [
      release("v1.2.0", "2026-03-01T00:00:00Z"), release("v1.4.0", "2026-05-01T00:00:00Z"), release("v2-rc", "2026-06-01T00:00:00Z", { prerelease: true }),
      release("v1.0.0", "2026-01-01T00:00:00Z"), release("v3", null, { draft: true }), release("v1.3.0", "2026-04-01T00:00:00Z"), release("v1.1.0", "2026-02-01T00:00:00Z"),
    ] } });
    const three = await w.latest({ count: 3 });
    expect(tags(three)).toEqual(["v1.4.0", "v1.3.0", "v1.2.0"]);
    expect((await w.list())[0]?.versions).toEqual(versions(three));
    expect(tags(await w.latest({ count: 1 }))).toEqual(["v1.4.0"]);
    expect(tags(await w.latest({ count: 20 }))).toEqual(["v1.4.0", "v1.3.0", "v1.2.0", "v1.1.0", "v1.0.0"]);
  });

  test("AC-6.4: a recorded lookup appends one event of identifiers; a failed one appends none", async () => {
    const w = await world({ [REPOSITORY]: mixed });
    const { lookupId } = output(await w.latest()) as { lookupId: string };
    expect(w.events().map((event) => event.payload)).toEqual([{ lookupId, kind: "github", name: REPOSITORY }]);
    await w.latest({ source: { kind: "github", repository: "owner/missing" } });
    expect(w.events()).toHaveLength(1);
  });

  test("AC-8.1, AC-8.2: a missing repository and one without releases fail with different messages, unrecorded", async () => {
    const w = await world({ [REPOSITORY]: { releases: [] } });
    expect(failure(await w.latest({ source: { kind: "github", repository: "owner/missing" } }))).toBe("GitHub repository owner/missing was not found, or Conveyor cannot read it");
    expect(failure(await w.latest())).toBe(`GitHub repository ${REPOSITORY} has no releases`);
    expect(await w.list()).toEqual([]);
  });
});

describe("release.listLookups", () => {
  test("AC-6.1: a lookup survives a reopened store with its source, options, times, run and versions", async () => {
    const w = await world({ [REPOSITORY]: mixed });
    const first = output(await w.latest({ count: 2 })) as { lookupId: string; versions: ReleaseVersion[] };
    await w.reopen();
    expect(await w.list()).toEqual([{
      id: first.lookupId, runId: "run-1", source: github, sourceName: REPOSITORY, options: { includePrereleases: false, count: 2 },
      fetchedAt: NOW, recordedAt: NOW, versions: first.versions,
    }]);
    expect(first.versions.map((version) => version.url)).toEqual(["v1.5.0", "v1.4.0"].map((tag) => `https://github.com/${REPOSITORY}/releases/tag/${tag}`));
    const second = output(await w.latest({ count: 2 })) as { lookupId: string };
    expect(second.lookupId).not.toBe(first.lookupId);
    // Both were recorded in the same millisecond: the later one still comes first.
    expect((await w.list()).map((lookup) => lookup.id)).toEqual([second.lookupId, first.lookupId]);
  });

  test("AC-7.1: an item sees its own lookups only", async () => {
    const w = await world({ [REPOSITORY]: mixed, "owner/other": { releases: [release("v9", "2026-01-01T00:00:00Z")] } });
    const id = async (issueId: string, repository: string) => (output(await w.latest({ source: { kind: "github", repository } }, issueId)) as { lookupId: string }).lookupId;
    const one = await id("i1", REPOSITORY);
    const two = await id("i2", REPOSITORY);
    const three = await id("i2", "owner/other");
    expect((await w.list("i1")).map((lookup) => lookup.id)).toEqual([one]);
    expect((await w.list("i2")).map((lookup) => lookup.id)).toEqual([three, two]);
    expect(await w.list("i3")).toEqual([]);
  });

  test("AC-7.2: takes no item, and reading changes nothing", async () => {
    const w = await world({ [REPOSITORY]: mixed });
    await w.latest({}, "i2");
    for (const input of [{ itemId: "i2" }, { issueId: "i2" }]) await expect(w.call("release.listLookups", input)).rejects.toThrow("Invalid input");
    const before = [w.events().length, (await w.list("i2")).length];
    await w.list("i2");
    expect([w.events().length, (await w.list("i2")).length]).toEqual(before);
  });
});

describe("release sources", () => {
  test("AC-C.1: the list holds each kind once, and the GitHub kind has its own input schema", () => {
    expect(RELEASE_SOURCES.map((source) => source.kind)).toEqual(["github", "npm", "pypi", "crates", "pub", "espressif", "image"]);
    const input = RELEASE_SOURCES[0].input;
    expect(input.safeParse(github).success).toBe(true);
    expect(input.safeParse({ kind: "github", repository: "x" }).success).toBe(false);
  });
});
