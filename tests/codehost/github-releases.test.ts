import { describe, expect, test } from "bun:test";

import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubAdapter } from "../../src/plugins/github/shared/adapter";
import { GitHubReadCache } from "../../src/plugins/github/shared/read-cache";
import { annotated, commitOf, release, ScriptedReleases } from "../support/scripted-releases";

const REPOSITORY = "owner/my-app";
const lookUp = (github: ScriptedReleases, options: { includePrereleases?: boolean; count?: number } = {}) =>
  new GitHubCodeHost(new GitHubAdapter(github, "conveyor")).listReleases({ repository: REPOSITORY, includePrereleases: false, count: 1, ...options });

describe("GitHub listReleases", () => {
  test("AC-2.1: an annotated tag gives the commit it points to, not the tag object", async () => {
    const github = new ScriptedReleases({ [REPOSITORY]: { releases: [release("v3.0.0", "2026-11-02T10:00:00Z")], tags: annotated("v3.0.0", ["a".repeat(40)], "b".repeat(40)) } });
    expect(await lookUp(github)).toEqual({
      found: true,
      releases: [{ tag: "v3.0.0", commitSha: "b".repeat(40), url: `https://github.com/${REPOSITORY}/releases/tag/v3.0.0`, publishedAt: "2026-11-02T10:00:00Z" }],
    });
  });

  test("AC-2.2: a lightweight tag keeps its commit and a tag of a tag is followed to its commit", async () => {
    const light = new ScriptedReleases({ [REPOSITORY]: { releases: [release("v1", "2026-01-01T00:00:00Z")] } });
    expect(await lookUp(light)).toMatchObject({ found: true, releases: [{ commitSha: commitOf("v1") }] });
    const nested = new ScriptedReleases({ [REPOSITORY]: { releases: [release("v2", "2026-01-01T00:00:00Z")], tags: annotated("v2", ["2".repeat(40), "3".repeat(40)], "4".repeat(40)) } });
    expect(await lookUp(nested)).toMatchObject({ found: true, releases: [{ commitSha: "4".repeat(40) }] });
  });

  test("AC-2.2: a tag that leads to no commit is reported, not guessed", async () => {
    const releases = [release("v1", "2026-01-01T00:00:00Z")];
    for (const tags of [
      { refs: { v1: { type: "tree", sha: "5".repeat(40) } }, objects: {} },
      { refs: { v1: null }, objects: {} },
      // Two tag objects naming one another never reach a commit.
      { refs: { v1: { type: "tag", sha: "6".repeat(40) } }, objects: { ["6".repeat(40)]: { type: "tag", sha: "7".repeat(40) }, ["7".repeat(40)]: { type: "tag", sha: "6".repeat(40) } } },
    ]) {
      expect(await lookUp(new ScriptedReleases({ [REPOSITORY]: { releases, tags } }))).toEqual({ found: false, reason: "unresolved-tag", tag: "v1" });
    }
  });

  test("a tag with slashes and reserved characters is read by its own name", async () => {
    const tag = "@scope/pkg@1.0.0#a";
    const github = new ScriptedReleases({ [REPOSITORY]: { releases: [release(tag, "2026-01-01T00:00:00Z")] } });
    expect(await lookUp(github)).toMatchObject({ found: true, releases: [{ tag, commitSha: commitOf(tag) }] });
  });

  test("AC-5.2: later pages are read until there are enough releases, and no further", async () => {
    const day = (index: number) => new Date(Date.UTC(2026, 0, 400 - index)).toISOString();
    const releases = Array.from({ length: 330 }, (_, index) => release(`v${330 - index}`, day(index), { prerelease: index < 130 }));
    const github = new ScriptedReleases({ [REPOSITORY]: { releases } });
    const result = await lookUp(github, { count: 5 });
    expect(result.found && result.releases.map((entry) => entry.tag)).toEqual(["v200", "v199", "v198", "v197", "v196"]);
    expect(github.paths.filter((path) => path.includes("/releases?"))).toHaveLength(2);
  });

  test("the read cache never answers a release lookup, so it holds what GitHub says now", async () => {
    const script = { [REPOSITORY]: { releases: [release("v1", "2026-01-01T00:00:00Z")] } };
    const github = new ScriptedReleases(script);
    const host = new GitHubCodeHost(new GitHubAdapter(new GitHubReadCache(github), "conveyor"));
    const input = { repository: REPOSITORY, includePrereleases: false, count: 1 };
    expect(await host.listReleases(input)).toMatchObject({ releases: [{ tag: "v1" }] });
    script[REPOSITORY].releases.unshift(release("v2", "2026-02-01T00:00:00Z"));
    expect(await host.listReleases(input)).toMatchObject({ releases: [{ tag: "v2" }] });
  });
});
