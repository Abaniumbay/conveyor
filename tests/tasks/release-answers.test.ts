import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ReleaseLookup, ReleaseVersion } from "../../src/db/release-lookups";
import { ConveyorStore } from "../../src/db/store";
import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubAdapter, GitHubTransportError } from "../../src/plugins/github/shared/adapter";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskDeps } from "../../src/tasks/deps";
import { dispatchTool } from "../../src/tasks/dispatch";
import { release, ScriptedReleases, type ScriptedRepository } from "../support/scripted-releases";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const REPOSITORY = "owner/my-app";
const T0 = Date.parse("2026-12-21T12:00:00.000Z");
const MINUTE = 60_000;
const at = (offset: number) => new Date(T0 + offset).toISOString();
const actor = { id: "kaveh", name: "Kaveh", title: "Implementer" };

interface Answer { lookupId: string; fetchedAt: string; versions: ReleaseVersion[] }
interface Call { repository?: string; includePrereleases?: boolean; count?: number; item?: string; run?: string }

const stable = (...tags: string[]): ScriptedRepository => ({
  releases: tags.map((tag, index) => release(tag, new Date(Date.UTC(2026, 9, 28 - index)).toISOString())),
});

/** A store and a scripted GitHub, asked through the MCP dispatcher with dependencies built anew for every call, as the service does. */
async function world(repositories: Record<string, ScriptedRepository> = { [REPOSITORY]: stable("v1.2.0", "v1.1.0") }) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-release-answers-"));
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: REPOSITORY, folder: "/f", configHash: "h" });
  for (const [index, id] of ["i1", "i2"].entries()) {
    store.upsertIssue({
      id, repositoryId: "repo", sourceNumber: index + 1, sourceUrl: `https://example.com/${index + 1}`, title: id,
      body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
  }
  const transport = new ScriptedReleases(repositories);
  const clock = { offset: 0 };
  const dispatch = (name: string, input: unknown, issueId: string, runId: string) => dispatchTool(
    { name, input, actor, grant: { runId, stageId: "implementation", issueScoped: true, actor, tasks: new Set(["release.latest", "release.listLookups"]) } },
    {
      registry: createTaskRegistry(),
      deps: () => ({ store, issueId, codeHost: new GitHubCodeHost(new GitHubAdapter(transport, "conveyor")), clock: () => new Date(T0 + clock.offset) }) as unknown as TaskDeps,
      liveHeadSha: async () => null,
      store,
    },
  );
  return {
    transport,
    clock,
    repositories,
    latest: ({ repository = REPOSITORY, item = "i1", run = "r1", ...options }: Call = {}) =>
      dispatch("release.latest", { source: { kind: "github", repository }, count: 2, ...options }, item, run) as Promise<Answer>,
    list: async (item = "i1") => (await dispatch("release.listLookups", {}, item, "reader") as { lookups: ReleaseLookup[] }).lookups,
    /** How many times GitHub was asked for a repository's releases. */
    asked: () => transport.paths.filter((requested) => /\/releases[/?]/.test(requested)).length,
  };
}

const tags = (answer: Answer) => answer.versions.map((version) => version.tag);
const LIMIT = /this run has reached its lookup limit of 30\b/;
const unavailable = (status: number) => new GitHubTransportError(`GitHub API GET failed: HTTP ${status}`, 1, `HTTP ${status}`);

describe("release.latest answers kept for an hour", () => {
  test("AC-1.1: the same lookup ten minutes later gets the same versions without a request", async () => {
    const w = await world();
    const first = await w.latest();
    expect(tags(first)).toEqual(["v1.2.0", "v1.1.0"]);
    const requests = w.transport.paths.length;
    expect(w.asked()).toBe(1);
    w.clock.offset = 10 * MINUTE;
    const second = await w.latest();
    expect(second.versions).toEqual(first.versions);
    expect(second.fetchedAt).toBe(at(0));
    expect(w.transport.paths).toHaveLength(requests);
  });

  test("AC-1.2: another repository, count or prerelease choice is another lookup", async () => {
    const w = await world({ [REPOSITORY]: stable("v1.2.0", "v1.1.0"), "owner/other-app": stable("v9.0.0") });
    await w.latest();
    await w.latest({ includePrereleases: true });
    expect(w.asked()).toBe(2);
    expect(tags(await w.latest({ count: 1 }))).toEqual(["v1.2.0"]);
    expect(w.asked()).toBe(3);
    expect(tags(await w.latest({ repository: "owner/other-app" }))).toEqual(["v9.0.0"]);
    expect(w.asked()).toBe(4);
    expect(tags(await w.latest())).toEqual(["v1.2.0", "v1.1.0"]);
    expect(w.asked()).toBe(4);
  });

  test("AC-1.3: an answer is still used just before it is an hour old", async () => {
    const w = await world();
    await w.latest();
    w.clock.offset = 60 * MINUTE - 1_000;
    expect((await w.latest()).fetchedAt).toBe(at(0));
    expect(w.asked()).toBe(1);
  });

  test("AC-1.4: another item's run gets the answer the first one brought", async () => {
    const w = await world();
    const first = await w.latest();
    w.clock.offset = 5 * MINUTE;
    expect((await w.latest({ item: "i2", run: "r2" })).versions).toEqual(first.versions);
    expect(w.asked()).toBe(1);
  });

  test("AC-1: identical lookups made at once share one request, each recorded on its own item", async () => {
    const w = await world();
    const [one, two] = await Promise.all([w.latest(), w.latest({ item: "i2", run: "r2" })]);
    expect(w.asked()).toBe(1);
    expect(two.versions).toEqual(one.versions);
    expect((await w.list("i1")).map((lookup) => lookup.id)).toEqual([one.lookupId]);
    expect((await w.list("i2")).map((lookup) => lookup.id)).toEqual([two.lookupId]);
  });

  test("AC-1: another store has its own answers", async () => {
    await (await world()).latest();
    const other = await world({ [REPOSITORY]: stable("v7.0.0") });
    expect(tags(await other.latest())).toEqual(["v7.0.0"]);
  });

  test("AC-1: at most 500 answers are kept, and the oldest is dropped first", async () => {
    const names = Array.from({ length: 501 }, (_, index) => `owner/app-${index}`);
    const w = await world(Object.fromEntries(names.map((name) => [name, stable("v1")])));
    for (const [index, repository] of names.entries()) await w.latest({ repository, run: `r${Math.floor(index / 30)}` });
    expect(w.asked()).toBe(501);
    await w.latest({ repository: names[1]!, run: "last" });
    await w.latest({ repository: names[500]!, run: "last" });
    expect(w.asked()).toBe(501);
    await w.latest({ repository: names[0]!, run: "last" });
    expect(w.asked()).toBe(502);
  });

  test("AC-2.1: an answer more than an hour old is replaced by a new one", async () => {
    const w = await world();
    await w.latest();
    w.repositories[REPOSITORY] = stable("v1.3.0", "v1.2.0", "v1.1.0");
    w.clock.offset = 60 * MINUTE + 1_000;
    const renewed = await w.latest();
    expect(tags(renewed)).toEqual(["v1.3.0", "v1.2.0"]);
    expect(renewed.fetchedAt).toBe(at(60 * MINUTE + 1_000));
    expect(w.asked()).toBe(2);
  });

  test("AC-2.2: using an answer does not keep it fresh for longer", async () => {
    const w = await world();
    await w.latest();
    w.clock.offset = 40 * MINUTE;
    await w.latest();
    expect(w.asked()).toBe(1);
    w.clock.offset = 70 * MINUTE;
    expect((await w.latest()).fetchedAt).toBe(at(70 * MINUTE));
    expect(w.asked()).toBe(2);
  });

  test("AC-2: an answer from after the present, when the clock was set back, is not used", async () => {
    const w = await world();
    await w.latest();
    w.clock.offset = -MINUTE;
    expect((await w.latest()).fetchedAt).toBe(at(-MINUTE));
    expect(w.asked()).toBe(2);
  });

  test("AC-3.1: a reused answer is recorded as its own lookup with the first answer's time", async () => {
    const w = await world();
    const first = await w.latest();
    w.clock.offset = 10 * MINUTE;
    const second = await w.latest();
    expect(second.lookupId).not.toBe(first.lookupId);
    const listed = await w.list();
    expect(listed.map(({ id, fetchedAt, recordedAt }) => ({ id, fetchedAt, recordedAt }))).toEqual([
      { id: second.lookupId, fetchedAt: at(0), recordedAt: at(10 * MINUTE) },
      { id: first.lookupId, fetchedAt: at(0), recordedAt: at(0) },
    ]);
    expect(listed[0]!.versions).toEqual(listed[1]!.versions);
    expect(listed[0]!.versions).toEqual(first.versions);
  });

  test("AC-3.2: an answer reused by another item is recorded on that item, under its run", async () => {
    const w = await world();
    await w.latest();
    w.clock.offset = 5 * MINUTE;
    await w.latest({ item: "i2", run: "r2" });
    expect(await w.list("i1")).toMatchObject([{ runId: "r1", fetchedAt: at(0), recordedAt: at(0) }]);
    expect(await w.list("i2")).toMatchObject([{ runId: "r2", fetchedAt: at(0), recordedAt: at(5 * MINUTE) }]);
    expect(w.asked()).toBe(1);
  });
});

describe("release.latest calls of one run", () => {
  test("AC-4.1: the 31st call is refused without a request or a record", async () => {
    const names = Array.from({ length: 31 }, (_, index) => `owner/app-${index + 1}`);
    const w = await world(Object.fromEntries(names.map((name) => [name, stable("v1")])));
    for (const repository of names.slice(0, 30)) expect(tags(await w.latest({ repository }))).toEqual(["v1"]);
    const requests = w.transport.paths.length;
    expect(w.asked()).toBe(30);
    await expect(w.latest({ repository: "owner/app-31" })).rejects.toThrow(LIMIT);
    expect(w.transport.paths).toHaveLength(requests);
    const listed = (await w.list()).map((lookup) => lookup.sourceName);
    expect(listed).toHaveLength(30);
    expect(listed).not.toContain("owner/app-31");
  });

  test("AC-4.2: reused answers count, and the limit also refuses a known answer", async () => {
    const w = await world();
    for (let call = 1; call <= 30; call += 1) await w.latest();
    await expect(w.latest()).rejects.toThrow(LIMIT);
    expect(w.asked()).toBe(1);
    expect(await w.list()).toHaveLength(30);
  });

  test("AC-4: failed lookups count, so a run cannot repeat them without end", async () => {
    const w = await world();
    for (let call = 1; call <= 30; call += 1) await expect(w.latest({ repository: "owner/missing" })).rejects.toThrow("was not found");
    const requests = w.transport.paths.length;
    await expect(w.latest()).rejects.toThrow(LIMIT);
    expect(w.transport.paths).toHaveLength(requests);
  });

  test("AC-4: calls made at once cannot pass the limit together", async () => {
    const w = await world();
    const settled = await Promise.allSettled(Array.from({ length: 35 }, () => w.latest()));
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(30);
    expect(await w.list()).toHaveLength(30);
  });

  test("AC-5.1: a run at its limit does not limit another run", async () => {
    const w = await world({ [REPOSITORY]: stable("v1.2.0"), "owner/other-app": stable("v9.0.0") });
    for (let call = 1; call <= 30; call += 1) await w.latest();
    expect(tags(await w.latest({ run: "r2" }))).toEqual(["v1.2.0"]);
    expect(tags(await w.latest({ run: "r2", repository: "owner/other-app" }))).toEqual(["v9.0.0"]);
    await expect(w.latest()).rejects.toThrow(LIMIT);
  });

  test("AC-5.2: another run's 30 calls leave a run its own last one", async () => {
    const w = await world();
    for (let call = 1; call <= 29; call += 1) await w.latest();
    for (let call = 1; call <= 30; call += 1) await w.latest({ run: "r2", item: "i2" });
    expect(tags(await w.latest())).toEqual(["v1.2.0", "v1.1.0"]);
    await expect(w.latest()).rejects.toThrow(LIMIT);
  });
});

describe("release.latest when GitHub cannot answer", () => {
  test("AC-6.1: a 5xx fails naming the repository and records nothing", async () => {
    for (const status of [502, 503]) {
      const w = await world();
      w.transport.failure = unavailable(status);
      await expect(w.latest()).rejects.toThrow(`the github lookup of ${REPOSITORY} could not be made (HTTP ${status})`);
      expect(await w.list()).toEqual([]);
    }
  });

  test("AC-6.2: a timeout and a network error fail the same way, without the upstream's text", async () => {
    for (const failure of [
      new DOMException("The operation timed out.", "TimeoutError"),
      new GitHubTransportError("GitHub API GET failed: net/http: TLS handshake timeout Authorization: token ghp_abcdefghijklmnopqrstuvwxyz", 1, "net/http: TLS handshake timeout"),
      new GitHubTransportError("GitHub API GET failed: dial tcp: connect: connection refused", 1, "dial tcp: connect: connection refused"),
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ]) {
      const w = await world();
      w.transport.failure = failure;
      await expect(w.latest()).rejects.toThrow(new Error(`the github lookup of ${REPOSITORY} could not be made; no version is known from it`));
      expect(await w.list()).toEqual([]);
    }
  });

  test("AC-6.3: once the answer has expired, a failure is not covered up with it", async () => {
    const w = await world();
    const { lookupId } = await w.latest();
    w.clock.offset = 61 * MINUTE;
    w.transport.failure = unavailable(503);
    await expect(w.latest()).rejects.toThrow(`${REPOSITORY} could not be made`);
    expect((await w.list()).map((lookup) => lookup.id)).toEqual([lookupId]);
  });

  test("AC-7.1: after a failure the same lookup asks again, and its answer is then reused", async () => {
    const w = await world();
    w.transport.failure = unavailable(503);
    await expect(w.latest()).rejects.toThrow("could not be made");
    expect(w.asked()).toBe(1);
    w.transport.failure = null;
    const second = await w.latest();
    expect(w.asked()).toBe(2);
    const third = await w.latest();
    expect(w.asked()).toBe(2);
    expect((await w.list()).map((lookup) => lookup.id)).toEqual([third.lookupId, second.lookupId]);
  });

  test("AC-7.2: a network error is not kept either", async () => {
    const w = await world();
    w.transport.failure = new Error("connect ECONNREFUSED");
    await expect(w.latest()).rejects.toThrow("could not be made");
    w.transport.failure = null;
    expect(tags(await w.latest())).toEqual(["v1.2.0", "v1.1.0"]);
    expect(w.asked()).toBe(2);
  });

  test("AC-7: lookups waiting for the same request all fail with it, and the next one asks again", async () => {
    const w = await world();
    w.transport.failure = unavailable(503);
    const settled = await Promise.allSettled([w.latest(), w.latest({ item: "i2", run: "r2" })]);
    expect(settled.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(w.asked()).toBe(1);
    w.transport.failure = null;
    await w.latest();
    expect(w.asked()).toBe(2);
  });
});

describe("release.latest without a stable release", () => {
  const candidates = [release("v2.0.0-rc.1", "2026-11-02T00:00:00Z", { prerelease: true }), release("v2.0.0-beta.2", "2026-11-01T00:00:00Z", { prerelease: true })];
  const none = `${REPOSITORY} has no stable release`;

  test("AC-8.1: only prereleases fail saying so, unrecorded, and the failure is not kept", async () => {
    const w = await world({ [REPOSITORY]: { releases: candidates } });
    await expect(w.latest({ includePrereleases: false })).rejects.toThrow(none);
    await expect(w.latest({ count: 1 })).rejects.toThrow(none);
    expect(await w.list()).toEqual([]);
    w.repositories[REPOSITORY] = stable("v2.0.0");
    expect(tags(await w.latest())).toEqual(["v2.0.0"]);
  });

  test("AC-8.2: a draft and a prerelease are no stable release", async () => {
    const w = await world({ [REPOSITORY]: { releases: [release("v2.0.0", null, { draft: true }), candidates[0]!] } });
    await expect(w.latest()).rejects.toThrow(none);
    expect(await w.list()).toEqual([]);
  });

  test("AC-8.3: prereleases are returned when asked for, and a mixed repository gives its stable ones", async () => {
    const w = await world({
      [REPOSITORY]: { releases: candidates },
      "owner/mixed": { releases: [release("v2", null, { draft: true }), release("v1.1.0-rc.1", "2026-11-01T00:00:00Z", { prerelease: true }), release("v1.0.0", "2026-10-01T00:00:00Z")] },
    });
    expect(tags(await w.latest({ includePrereleases: true }))).toEqual(["v2.0.0-rc.1", "v2.0.0-beta.2"]);
    expect(await w.list()).toHaveLength(1);
    expect(tags(await w.latest({ repository: "owner/mixed", count: 5 }))).toEqual(["v1.0.0"]);
  });
});
