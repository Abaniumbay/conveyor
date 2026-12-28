// The review scope through `change.get` and `change.comment`, over real git repositories: a bare origin, the
// item's clone with its branch, and real rebases.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ChangeDelivery, CodeHost } from "../../src/codehost/types";
import { ConveyorStore } from "../../src/db/store";
import { ReviewFindings } from "../../src/db/review-findings";
import { FINDING_TYPES } from "../../src/engine/finding-types";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { dispatchTool } from "../../src/tasks/dispatch";
import type { TaskDeps } from "../../src/tasks/deps";
import type { ReviewScope } from "../../src/tasks/review-scope";
import { cliGit } from "../../src/workspace/git";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
const actor = { id: "reviewer", name: "Reviewer", title: "Reviewer" };
const lines = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`).join("\n") + "\n";

async function sh(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_EDITOR: "true" } });
  const out = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${await new Response(child.stderr).text()}`);
  return out.trim();
}

/** A real repository: `main` with a few files on a bare origin, the item's clone on branch `item`, and a second clone to advance main. */
async function scenario() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-scope-"));
  directories.push(root);
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  await sh(root, "init", "--bare", "-b", "main", origin);
  await sh(root, "clone", origin, other);
  await mkdir(path.join(other, "src"));
  await writeFile(path.join(other, "src/base-only.ts"), lines("base", 3));
  await writeFile(path.join(other, "src/f.txt"), lines("base", 8));
  await sh(other, "add", "."); await sh(other, "commit", "-m", "base");
  await sh(other, "push", "origin", "HEAD:main");
  await sh(root, "clone", origin, work);
  await sh(work, "checkout", "-b", "item");
  const write = (dir: string, name: string, content: string) => writeFile(path.join(dir, name), content);
  return {
    root, work, other,
    write: (name: string, content: string) => write(work, name, content),
    async commit(message: string) { await sh(work, "add", "."); await sh(work, "commit", "-m", message); return sh(work, "rev-parse", "HEAD"); },
    head: () => sh(work, "rev-parse", "HEAD"),
    git: (...args: string[]) => sh(work, ...args),
    /** Commits on main from the second clone, then fetches them into the item's clone. */
    async advanceMain(files: Record<string, string>, message = "main moves") {
      for (const [name, content] of Object.entries(files)) await write(other, name, content);
      await sh(other, "add", "."); await sh(other, "commit", "-m", message);
      await sh(other, "push", "origin", "HEAD:main");
      await sh(work, "fetch", "origin");
    },
  };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

async function world(repo: Scenario) {
  const store = await ConveyorStore.open(path.join(repo.root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: repo.work, configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "T", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  const enrollment = store.activateEnrollment("i1");
  store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: repo.work, branch: "item", status: "active" });
  store.upsertPullRequest({ issueId: "i1", id: "github:o/r#pr-5", number: 5, url: "https://x/pull/5", state: "open" });
  store.createRun({ id: "run1", issueId: "i1", stageId: "review", attempt: 1, kind: "agent", status: "running", configHash: "h", startedAt: "2026-01-01T00:00:00Z" });
  const state = { head: await repo.head(), created: [] as unknown[], afterDelivery: null as (() => void) | null };
  const unused = async (): Promise<never> => { throw new Error("not used by these tests"); };
  const delivery = async (): Promise<ChangeDelivery> => ({
    change: { id: "github:o/r#pr-5", number: 5, url: "https://x/pull/5", state: "open", headSha: state.head, draft: false, mergeable: true },
    checks: [],
    pullRequest: { number: 5, url: "https://x/pull/5", state: "open", merged: false, mergedAt: null, mergeCommitSha: null, draft: false, mergeState: null, headBranch: "item", headSha: state.head, baseBranch: "main" },
  });
  const host: CodeHost = {
    pushBranch: unused, ensureChange: unused, readFileAtRevision: unused, listChangedPaths: unused, mergeChange: unused,
    setChangeChecklist: unused, setChangeDescription: unused, resolveFindingProjection: unused, projectAdvisoryFinding: unused,
    resolveNativeFinding: unused, deleteBranch: unused,
    sourceFileUrl: (input) => `https://x/${input.headSha}/${input.path}`,
    getChange: async () => (await delivery()).change,
    getChangeDelivery: delivery,
    async createFinding(input) {
      state.created.push(input);
      return { url: `https://x/finding/${input.findingId}`, projection: input.path ? "inline:11" : "comment:12" };
    },
    listReviewArtifacts: async () => [],
    listReviewThreadStates: async () => [],
  };
  const deps: TaskDeps = {
    store, config: {
      // The stage that reviews is the one with the review decision gate; the tests call it `review`.
      pipelines: { p: { stages: [{ id: "review", actions: [], exitGate: [{ task: "change.findingsResolved" }] }] } },
      repositories: { repo: { extraTrustedLogins: [], pipeline: "p" } },
    } as never, items: {} as never,
    repository: { id: "repo", address: "o/r", folder: repo.work, baseBranch: "main" },
    issueId: "i1", sourceGuidance: "", git: cliGit, workspaces: {} as never, codeHost: host,
    delivery: async () => {
      // The head as this read saw it; a push can land right after.
      const read = { ...(await delivery()), pullRequest: null };
      state.afterDelivery?.();
      return read;
    },
  };
  const dispatch = (name: string, input: Record<string, unknown>, stageId = "review") =>
    dispatchTool(
      { name, input, actor: actor as never, grant: { runId: "run1", stageId, issueScoped: true, actor: null, tasks: new Set([name]) } },
      { registry, deps: () => deps, liveHeadSha: async () => state.head, store },
    );
  const comment = (input: Record<string, unknown>, stageId = "review") => dispatch("change.comment", { body: "A problem", headSha: state.head, priority: "P1", ...input }, stageId);
  const eventCount = () => (store.sqlite().query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
  const findings = new ReviewFindings(store.sqlite());
  const scope = async () => ((await dispatch("change.get", {})) as { reviewScope: ReviewScope }).reviewScope;
  const rangeScope = async () => {
    const found = await scope();
    if (found.kind !== "range") throw new Error(`expected a range scope, got ${found.kind}`);
    return found;
  };
  const wholeScope = async () => {
    const found = await scope();
    if (found.kind !== "whole-change") throw new Error(`expected a whole-change scope, got ${found.kind}`);
    return found;
  };
  return { store, state, dispatch, comment, eventCount, findings, scope, rangeScope, wholeScope, baseline: (sha: string) => store.reviewBaselines().record("i1", sha) };
}
const outside = (path: string, line: number) => `${path}:${line} is outside the re-review scope`;

/** Item commit I1 (src/old.ts, 30-line src/c.ts) is the baseline; commit I2 adds src/b.ts and edits lines 10-12 of src/c.ts. */
async function plain() {
  const repo = await scenario();
  await repo.write("src/old.ts", lines("old", 5));
  await repo.write("src/c.ts", lines("c", 30));
  const a = await repo.commit("first");
  await repo.write("src/b.ts", lines("b", 4));
  await repo.write("src/c.ts", lines("c", 9) + "c-10x\nc-11x\nc-12x\n" + Array.from({ length: 18 }, (_, i) => `c-${i + 13}`).join("\n") + "\n");
  const b = await repo.commit("second");
  const w = await world(repo);
  return { repo, w, a, b };
}

describe("a first review", () => {
  test("AC-1.2: change.get reports the whole change against the base branch, with no start and no range", async () => {
    const { w, b } = await plain();
    expect(await w.scope()).toEqual({ kind: "whole-change", base: "main", head: b });
  });

  test("AC-2.1: a finding is recorded as an open agent finding and projected to the code host", async () => {
    const { w, b } = await plain();
    const output = await w.comment({ path: "src/old.ts", line: 3 }) as { findingId: string; url: string };
    expect(w.findings.list("i1")).toHaveLength(1);
    expect(w.findings.get("i1", output.findingId)).toMatchObject({ state: "open", source: "agent", path: "src/old.ts", line: 3, headSha: b, projection: "inline:11", url: output.url });
    expect(w.state.created).toHaveLength(1);
    expect(w.state.created[0]).toMatchObject({ findingId: output.findingId, path: "src/old.ts", line: 3, headSha: b });
  });

  test("AC-2.2: a line of a file the item did not change is recorded too: no baseline, no scope refusal", async () => {
    const { w } = await plain();
    await w.comment({ path: "src/base-only.ts", line: 1, type: "general" });
    expect(w.findings.list("i1")).toHaveLength(1);
  });
});

describe("a re-review in a straight line of commits", () => {
  test("AC-11.1: change.get names the last reviewed commit as the start and the live head as the end", async () => {
    const { w, a, b } = await plain();
    w.baseline(a);
    const scope = await w.rangeScope();
    expect(scope).toMatchObject({ kind: "range", start: a, end: b, crossesRebase: false });
    expect(scope.changedLines).toEqual([{ path: "src/b.ts", ranges: [[1, 4]] }, { path: "src/c.ts", ranges: [[10, 12]] }]);
  });

  test("AC-11.2: the end follows the live head, the start stays", async () => {
    const { repo, w, a, b } = await plain();
    w.baseline(a);
    expect(await w.scope()).toMatchObject({ start: a, end: b });
    await repo.write("src/d.ts", lines("d", 2));
    const c = await repo.commit("third");
    w.state.head = c;
    const scope = await w.rangeScope();
    expect(scope).toMatchObject({ kind: "range", start: a, end: c });
    expect(scope.changedLines.map((file) => file.path)).toEqual(["src/b.ts", "src/c.ts", "src/d.ts"]);
  });

  test("AC-16.1: when the head equals the last reviewed head nothing is in scope, and a comment on an item line is refused", async () => {
    const { w, b } = await plain();
    w.baseline(b);
    expect(await w.scope()).toEqual({ kind: "range", start: b, end: b, crossesRebase: false, changedLines: [] });
    await expect(w.comment({ path: "src/b.ts", line: 2, type: "general" })).rejects.toThrow(outside("src/b.ts", 2));
    expect(w.findings.list("i1")).toEqual([]);
  });

  test("AC-17.1: a finding on a line the range changed is recorded and projected once", async () => {
    const { w, a, b } = await plain();
    w.baseline(a);
    await w.comment({ path: "src/b.ts", line: 2 });
    expect(w.findings.list("i1")).toHaveLength(1);
    expect(w.findings.list("i1")[0]).toMatchObject({ state: "open", path: "src/b.ts", line: 2, headSha: b });
    expect(w.state.created).toHaveLength(1);
  });

  test("AC-17.2: the boundary is the line: the first and last changed lines are accepted, the adjacent ones refused", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await w.comment({ path: "src/c.ts", line: 10 });
    await w.comment({ path: "src/c.ts", line: 12 });
    await expect(w.comment({ path: "src/c.ts", line: 9 })).rejects.toThrow(outside("src/c.ts", 9));
    await expect(w.comment({ path: "src/c.ts", line: 13 })).rejects.toThrow(outside("src/c.ts", 13));
    expect(w.findings.list("i1").map((finding) => finding.line)).toEqual([10, 12]);
  });

  test("AC-18.1: a finding on a line outside the range is refused, naming the location, the reason and the range", async () => {
    const { w, a, b } = await plain();
    w.baseline(a);
    const refused = w.comment({ path: "src/old.ts", line: 3, type: "bug" });
    await expect(refused).rejects.toThrow(outside("src/old.ts", 3));
    await expect(refused).rejects.toThrow(`${a}..${b}`);
    expect(w.state.created).toEqual([]);
  });

  test("AC-18.2: every type except security is refused out of scope, and so is an omitted type", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    for (const type of FINDING_TYPES.filter((candidate) => candidate !== "security")) {
      await expect(w.comment({ path: "src/old.ts", line: 3, type })).rejects.toThrow("outside the re-review scope");
    }
    await expect(w.comment({ path: "src/old.ts", line: 3 })).rejects.toThrow("outside the re-review scope");
    expect(w.findings.list("i1")).toEqual([]);
  });

  test("AC-18.3: a file that is not part of the item's change at all is outside the scope", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await expect(w.comment({ path: "src/base-only.ts", line: 1, type: "general" })).rejects.toThrow(outside("src/base-only.ts", 1));
  });

  test("AC-19.1: a refusal leaves the findings, the event log and the code host as they were", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await w.comment({ path: "src/b.ts", line: 1 });
    const before = { findings: JSON.stringify(w.findings.list("i1")), events: w.eventCount(), created: w.state.created.length, listed: JSON.stringify(await w.dispatch("change.listFindings", {})) };
    await expect(w.comment({ path: "src/old.ts", line: 3, type: "bug" })).rejects.toThrow("outside the re-review scope");
    expect(JSON.stringify(w.findings.list("i1"))).toBe(before.findings);
    expect(w.eventCount()).toBe(before.events);
    expect(w.state.created).toHaveLength(before.created);
    expect(JSON.stringify(await w.dispatch("change.listFindings", {}))).toBe(before.listed);
  });

  test("AC-20.1: a security finding outside the range is recorded and projected", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await w.comment({ path: "src/old.ts", line: 3, type: "security" });
    expect(w.findings.list("i1")[0]).toMatchObject({ type: "security", path: "src/old.ts", line: 3, state: "open" });
    expect(w.state.created).toHaveLength(1);
  });

  test("AC-20.2: the exception follows the type: general is refused, security recorded, one finding in the end", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await expect(w.comment({ path: "src/old.ts", line: 3, type: "general" })).rejects.toThrow("outside the re-review scope");
    expect(w.findings.list("i1")).toEqual([]);
    await w.comment({ path: "src/old.ts", line: 3, type: "security" });
    expect(w.findings.list("i1")).toHaveLength(1);
  });

  test("AC-21.1: a change-level finding is recorded whatever its type", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await w.comment({});
    await w.comment({ type: "criterion-not-met", criteria: ["AC-1"] });
    const recorded = w.findings.list("i1");
    expect(recorded).toHaveLength(2);
    expect(recorded.map((finding) => [finding.path, finding.line, String(finding.projection).startsWith("comment:")])).toEqual([[null, null, true], [null, null, true]]);
    expect(recorded.find((finding) => finding.type === "criterion-not-met")?.criterionIds).toEqual(["AC-1"]);
  });

  test("AC-21.2: a line without a path is still invalid input and records nothing", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await expect(w.comment({ line: 4 })).rejects.toThrow("line needs a path");
    expect(w.findings.list("i1")).toEqual([]);
  });
});

describe("a re-review after a rebase", () => {
  async function rebased(options: { itemEdit: (repo: Scenario) => Promise<void>; main: Record<string, string>; resolve?: (repo: Scenario) => Promise<void> }) {
    const repo = await scenario();
    await options.itemEdit(repo);
    const a = await repo.commit("item");
    const w = await world(repo);
    w.baseline(a);
    await repo.advanceMain(options.main);
    try { await repo.git("rebase", "origin/main"); } catch (error) {
      if (!options.resolve) throw error;
      await options.resolve(repo);
      await repo.git("add", ".");
      await repo.git("rebase", "--continue");
    }
    w.state.head = await repo.head();
    return { repo, w, a };
  }

  test("AC-12.1: a rebase that only brings in base commits leaves nothing in scope, and a raw A..head diff would not", async () => {
    const { repo, w, a } = await rebased({
      itemEdit: (repo) => repo.write("src/f.txt", lines("base", 8) + "item-a\nitem-b\n"),
      main: { "src/other.txt": "other\n", "src/f.txt": lines("main-top", 3) + lines("base", 8) },
    });
    const head = await repo.head();
    expect(head).not.toBe(a);
    expect(await repo.git("diff", "--name-only", `${a}..${head}`)).toContain("src/other.txt");
    expect(await w.scope()).toEqual({ kind: "range", start: a, end: head, crossesRebase: true, changedLines: [] });
    for (const [file, line] of [["src/f.txt", 12], ["src/f.txt", 1], ["src/other.txt", 1]] as const) {
      await expect(w.comment({ path: file, line, type: "general" })).rejects.toThrow(outside(file, line));
    }
    expect(w.findings.list("i1")).toEqual([]);
  });

  test("AC-13.1: a line the rebase itself modified is in scope at its current-head line number", async () => {
    const { w } = await rebased({
      itemEdit: (repo) => repo.write("src/f.txt", lines("base", 4) + "item-5\n" + Array.from({ length: 3 }, (_, i) => `base-${i + 6}`).join("\n") + "\n"),
      main: { "src/f.txt": lines("main-top", 3) + lines("base", 4) + "main-5\n" + Array.from({ length: 3 }, (_, i) => `base-${i + 6}`).join("\n") + "\n" },
      resolve: (repo) => repo.write("src/f.txt", lines("main-top", 3) + lines("base", 4) + "item-5 + base\n" + Array.from({ length: 3 }, (_, i) => `base-${i + 6}`).join("\n") + "\n"),
    });
    await w.comment({ path: "src/f.txt", line: 8 });
    await expect(w.comment({ path: "src/f.txt", line: 5 })).rejects.toThrow(outside("src/f.txt", 5));
    await expect(w.comment({ path: "src/f.txt", line: 1 })).rejects.toThrow(outside("src/f.txt", 1));
    expect(w.findings.list("i1").map((finding) => finding.line)).toEqual([8]);
  });

  async function amendedAfterRebase() {
    const made = await rebased({
      itemEdit: (repo) => repo.write("src/f.txt", lines("base", 2) + "item-3\n" + Array.from({ length: 5 }, (_, i) => `base-${i + 4}`).join("\n") + "\n"),
      main: { "src/other.txt": "other\n", "src/f.txt": "base-only\n" + lines("base", 8) },
    });
    // After the rebase the item edits line 6 of the file (7 with the base line on top): its own change in the range.
    const text = await Bun.file(path.join(made.repo.work, "src/f.txt")).text();
    await made.repo.write("src/f.txt", text.replace("base-6\n", "item-6\n"));
    await made.repo.commit("edit after rebase");
    made.w.state.head = await made.repo.head();
    return made;
  }

  test("AC-14.1: a base-only line is outside the scope, the item's own edit is inside", async () => {
    const { w } = await amendedAfterRebase();
    await expect(w.comment({ path: "src/f.txt", line: 1, type: "general" })).rejects.toThrow(outside("src/f.txt", 1));
    await w.comment({ path: "src/f.txt", line: 7, type: "general" });
    expect(w.findings.list("i1").map((finding) => finding.line)).toEqual([7]);
  });

  test("AC-14.2: change.get lists only the item's own changed line", async () => {
    const { w, a } = await amendedAfterRebase();
    const scope = await w.rangeScope();
    expect(scope).toMatchObject({ kind: "range", start: a, crossesRebase: true });
    expect(scope.changedLines).toEqual([{ path: "src/f.txt", ranges: [[7, 7]] }]);
  });
});

describe("a previous review head that cannot be resolved", () => {
  const MISSING = "1234567890123456789012345678901234567890";

  test("AC-24.1: change.get reports the whole change with the reason and does not throw", async () => {
    const { w, b } = await plain();
    w.baseline(MISSING);
    const scope = await w.wholeScope();
    expect(scope).toMatchObject({ kind: "whole-change", base: "main", head: b });
    expect(scope.reason).toContain(MISSING);
    expect(scope.reason).toContain("unavailable");
    expect(scope).not.toHaveProperty("start");
  });

  test("AC-25.1: a finding anywhere in the item's change is recorded as on a first review", async () => {
    const { w } = await plain();
    w.baseline(MISSING);
    await w.comment({ path: "src/old.ts", line: 3, type: "general" });
    expect(w.findings.list("i1")).toHaveLength(1);
  });

  test("AC-25.2: a line outside the item's change behaves as on a first review, never with the re-review message", async () => {
    const { w } = await plain();
    w.baseline(MISSING);
    await w.comment({ path: "src/base-only.ts", line: 1, type: "general" });
    expect(w.findings.list("i1")).toHaveLength(1);
  });
});


describe("what the scope depends on", () => {
  test("change.get ends the scope at the head of the change it returns, even when a push lands during the read", async () => {
    const { repo, w, a, b } = await plain();
    w.baseline(a);
    await repo.write("src/d.ts", lines("d", 2));
    const c = await repo.commit("third");
    w.state.afterDelivery = () => { w.state.head = c; };
    const view = (await w.dispatch("change.get", {})) as { change: { headSha: string }; reviewScope: ReviewScope };
    expect(view.change.headSha).toBe(b);
    expect(view.reviewScope).toMatchObject({ kind: "range", start: a, end: b });
  });

  test("a stage other than the review is never held to the re-review scope", async () => {
    const { w, a } = await plain();
    w.baseline(a);
    await expect(w.comment({ path: "src/old.ts", line: 3, type: "bug" })).rejects.toThrow(outside("src/old.ts", 3));
    await w.comment({ path: "src/old.ts", line: 3, type: "bug" }, "implementation");
    expect(w.findings.list("i1").map((finding) => finding.path)).toEqual(["src/old.ts"]);
  });

  test("a path git quotes (a tab in its name) is in scope on its changed line", async () => {
    const repo = await scenario();
    await repo.write("src/old.ts", lines("old", 5));
    const a = await repo.commit("first");
    await repo.write("src/tab\there.ts", lines("t", 3));
    await repo.commit("second");
    const w = await world(repo);
    w.baseline(a);
    expect((await w.rangeScope()).changedLines).toEqual([{ path: "src/tab\there.ts", ranges: [[1, 3]] }]);
    await w.comment({ path: "src/tab\there.ts", line: 2 });
    expect(w.findings.list("i1").map((finding) => finding.path)).toEqual(["src/tab\there.ts"]);
  });

  test("a live head this clone has not fetched yet is fetched, and the valid baseline still scopes the review", async () => {
    const { repo, w, a } = await plain();
    w.baseline(a);
    const other = path.join(repo.root, "second");
    await sh(repo.root, "clone", "-b", "main", path.join(repo.root, "origin.git"), other);
    await sh(other, "checkout", "-b", "item", "main");
    await sh(other, "fetch", repo.work, "item");
    await sh(other, "reset", "--hard", "FETCH_HEAD");
    await writeFile(path.join(other, "src/pushed.ts"), lines("p", 3));
    await sh(other, "add", ".");
    await sh(other, "commit", "-m", "from another clone");
    await sh(other, "push", "origin", "item");
    w.state.head = await sh(other, "rev-parse", "HEAD");
    await expect(repo.git("cat-file", "-e", w.state.head)).rejects.toThrow();
    expect(await w.rangeScope()).toMatchObject({ start: a, end: w.state.head });
    await w.comment({ path: "src/pushed.ts", line: 2 });
    await expect(w.comment({ path: "src/old.ts", line: 3 })).rejects.toThrow(outside("src/old.ts", 3));
  });

  test("a base branch git cannot find is not a missing review head: nothing is recorded on a guess", async () => {
    const { repo, w, a } = await plain();
    w.baseline(a);
    await repo.git("update-ref", "-d", "refs/remotes/origin/main");
    await repo.git("remote", "set-url", "origin", path.join(repo.root, "gone.git"));
    await expect(w.comment({ path: "src/old.ts", line: 3 })).rejects.toThrow("scope could not be determined");
    // change.get still answers (head, CI, criteria); its scope degrades to the whole change with the reason.
    expect(await w.dispatch("change.get", {})).toMatchObject({ reviewScope: { kind: "whole-change", reason: expect.stringContaining("scope could not be determined") } });
    expect(w.findings.list("i1")).toEqual([]);
    expect(w.state.created).toEqual([]);
  });
});
