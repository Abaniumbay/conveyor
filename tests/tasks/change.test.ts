import { NoChangesError } from "../../src/codehost/types";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { criterionTextHash } from "../../src/db/review-records";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatAcceptanceCriteria, parseManagedSections, renderTestPlanSection, upsertManagedSection } from "../../src/source/managed-sections";
import { dispatchTool } from "../../src/tasks/dispatch";
import { loadConfig } from "../../src/config/load";
import { PLUGINS } from "../../src/plugins";
import { referenceConfigEntrypoint } from "../config/reference-fixture";
import type { ChangeDelivery, ChangeRequest, CodeHost, MergeChangeResult, ReviewArtifact, ReviewThreadState } from "../../src/codehost/types";
import { ConveyorStore } from "../../src/db/store";
import { ExecutionStore } from "../../src/db/journal";
import { projectedChecklist } from "../../src/tasks/change-criteria";
import { findingsView } from "../../src/tasks/change-findings";
import type { ReleaseVersion } from "../../src/db/release-lookups";
import { ItemTodos } from "../../src/db/todos";
import { ReviewFindings } from "../../src/db/review-findings";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ChangeContext, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TaskInputError, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { FINDING_TYPES } from "../../src/engine/finding-types";
import { afterReactions } from "../support/wait";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
const run = (name: string, args: Record<string, unknown>) =>
  runTask(registry.require(name), { config: {}, instance: { id: name, stage: "merge", idempotencyKey: "k", resumed: false }, ...args } as never);
type Pass = Extract<TaskResult, { status: "pass" }>;
type Fail = Extract<TaskResult, { status: "fail" }>;

const ID = "github:o/r#pr-5";
const request = (over: Partial<ChangeRequest> = {}): ChangeRequest => ({
  id: ID, number: 5, url: "https://x/pull/5", state: "open", headSha: "head1", draft: false, mergeable: true, ...over,
});

function hostFake(state: {
  change?: ChangeRequest; push?: { pushed: true } | { pushed: false; status: "changes-requested"; reason: string };
  merge?: MergeChangeResult; mergeCommitSha?: string | null; body?: string;
  artifacts?: ReviewArtifact[]; threadStates?: ReviewThreadState[]; resolveFailures?: number; listFails?: boolean; projectFails?: boolean; nativeFails?: boolean; descriptionFails?: boolean;
  files?: Record<string, string>;
} = {}) {
  let body = state.body ?? "";
  const calls: Array<[string, unknown]> = [];
  const host: CodeHost = {
    async pushBranch(input) { calls.push(["push", input]); return state.push ?? { pushed: true }; },
    async ensureChange(input) { calls.push(["ensure", input]); return state.change ?? request(); },
    async getChange(input) { calls.push(["get", input]); return { ...(state.change ?? request()), body }; },
    async readFileAtRevision(input) { return state.files?.[input.path] ?? null; },
    async listChangedPaths() { return { available: true, paths: [] }; },
    sourceFileUrl(input) { return `https://example.com/${input.headSha}/${input.path}#L${input.line}`; },
    async setChangeChecklist(input) {
      calls.push(["checklist", input]);
      body = upsertManagedSection(body, "acceptance-criteria", input.markdown, parseManagedSections(body).revision);
    },
    async setChangeDescription(input) {
      if (state.descriptionFails) throw new Error("GitHub refused the description");
      const updated = upsertManagedSection(body, "description", input.markdown, parseManagedSections(body).revision);
      if (updated !== body) calls.push(["description", input]);
      body = updated;
      return { ...(state.change ?? request()), body };
    },
    async mergeChange(input) { calls.push(["merge", input]); return state.merge ?? { merged: true, sha: "merge1" }; },
    async createFinding(input) {
      calls.push(["createFinding", input]);
      if (state.projectFails) throw new Error("GitHub is down");
      return { url: `https://x/finding/${input.findingId}`, projection: input.path ? "inline:11" : "comment:12" };
    },
    async deleteBranch(input) { calls.push(["deleteBranch", input]); return "deleted"; },
    async resolveFindingProjection(input) {
      calls.push(["resolveFinding", input]);
      if (state.projectFails) throw new Error("GitHub is down");
      if ((state.resolveFailures ?? 0) > 0) { state.resolveFailures! -= 1; throw new Error("GitHub incident"); }
    },
    async projectAdvisoryFinding(input) {
      calls.push(["projectAdvisory", input]);
      if (state.projectFails) throw new Error("GitHub is down");
    },
    async resolveNativeFinding(input) {
      calls.push(["resolveNative", input]);
      if (state.nativeFails) throw new Error("thread is locked");
    },
    async listReviewThreadStates(input) {
      calls.push(["listThreadStates", input]);
      return state.threadStates ?? [];
    },
    async listReviewArtifacts(input) {
      calls.push(["listArtifacts", input]);
      if (state.listFails) throw new Error("GraphQL failed");
      return state.artifacts ?? [];
    },
    async getChangeDelivery(input): Promise<ChangeDelivery> {
      calls.push(["delivery", input]);
      const change = { ...(state.change ?? request()), body };
      return {
        change, checks: [],
        pullRequest: {
          number: change.number, url: change.url, state: change.state, merged: change.state === "merged",
          mergedAt: change.mergedAt ?? null, mergeCommitSha: state.mergeCommitSha ?? null, draft: change.draft,
          mergeState: null, headBranch: "conveyor/7", headSha: change.headSha, baseBranch: "main",
        },
      };
    },
  };
  return { host, calls };
}

async function world(hostState: Parameters<typeof hostFake>[0] = {}, withChange = true, issueBody = "") {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-change-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix the Thing!", body: issueBody,
    sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const enrollment = store.activateEnrollment("i1");
  store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: "/w", branch: "conveyor/7-r1-x", status: "active" });
  if (withChange) store.upsertPullRequest({ issueId: "i1", id: ID, number: 5, url: "https://x/pull/5", state: "open" });
  store.createRun({ id: "run1", issueId: "i1", stageId: "merge", attempt: 1, kind: "agent", status: "running", configHash: "h", startedAt: "2026-01-01T00:00:00Z" });
  const fake = hostFake(hostState);
  const events: unknown[] = [];
  const deps: TaskDeps = {
    store, items: {} as never,
    config: {
      // The stage that reviews is the one with the review decision gate; these tests call it `review`.
      pipelines: { p: { stages: [{ id: "review", actions: [], exitGate: [{ task: "change.findingsResolved" }] }] } },
      repositories: { repo: { extraTrustedLogins: ["review-bot"], pipeline: "p" } },
    } as never,
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1", sourceGuidance: "", git: {} as never, workspaces: {} as never,
    codeHost: fake.host,
    delivery: async () => ({ change: { n: 5 }, pullRequest: null, checks: [] }) as never,
    run: { id: "run1", actor: null },
  };
  return { store, deps, host: fake, events, root };
}

const repository = (ciMode: "required" | "advisory" | "disabled" = "required"): Partial<TaskContext> => ({
  repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode, systemLabels: [] },
});
const change = (over: Partial<ChangeContext> = {}): ChangeContext => ({
  ref: { provider: "github", id: ID, number: 5 }, url: "https://x/pull/5", state: "open", draft: false,
  headSha: "head1", baseBranch: "main", mergeable: "yes", mergeCommitSha: null, criteria: [], projectedCriterionIds: [], projectionError: null, findings: [], reviewThreads: { importedHeadSha: "head1", threads: [] }, ...over,
});
const ctx = (over: Partial<TaskContext> = {}): Partial<TaskContext> => ({
  ...repository(), change: change(),
  checkpoints: { ciPassed: { sha: "head1", at: "t", taskInstanceId: "ci" }, reviewPassed: { sha: "head1", at: "t", taskInstanceId: "rev" } },
  ...over,
});
const cp = (sha: string) => ({ sha, at: "t", taskInstanceId: "x" });

async function verifyCriterionTestLink(name: string, source: string) {
  const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": source } }, true, BODY);
  await dispatchTool(
    { name: "change.recordCriterionTests", input: { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name, file: "tests/a.test.ts" }] }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
    { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store: w.store },
  );
  const result = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: w.deps });
  return { result, w };
}

describe("change.load", () => {
  test("writes null when no change request exists yet", async () => {
    const w = await world({}, false);
    const result = await run("change.load", { context: {}, deps: w.deps }) as Pass;
    expect(result.output).toBeNull();
    expect(w.host.calls).toEqual([]);
  });

  test("maps the live delivery into a ChangeContext", async () => {
    const w = await world({ change: request({ mergeable: null, headSha: "h9" }), mergeCommitSha: "mc" });
    const result = await run("change.load", { context: {}, deps: w.deps }) as Pass;
    expect(result.output).toEqual({
      ref: { provider: "github", id: ID, number: 5 }, url: "https://x/pull/5", state: "open", draft: false,
      headSha: "h9", baseBranch: "main", mergeable: "unknown", mergeCommitSha: "mc", criteria: [], projectedCriterionIds: [], projectionError: null, findings: [], closedFindings: { resolved: 0, dismissed: 0, withdrawn: 0, wontfix: 0 }, reviewThreads: { importedHeadSha: "h9", threads: [], settledThreads: 0 },
      reviewRound: 1, reviewDecidedRound: 0, reviewPolicy: { earlyRounds: 3, early: ["P1", "P2"], later: ["P1"] },
    });
  });

  test("maps mergeable booleans to yes and no", async () => {
    for (const [mergeable, expected] of [[true, "yes"], [false, "no"]] as const) {
      const w = await world({ change: request({ mergeable }) });
      expect(((await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext).mergeable).toBe(expected);
    }
  });

  test("a merged change reports state merged", async () => {
    const w = await world({ change: request({ state: "merged" }) });
    expect(((await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext).state).toBe("merged");
  });
});

describe("change.ensure", () => {
  test("a branch with nothing of its own stops and says what the last agent found", async () => {
    const w = await world();
    w.store.appendConversationMessage({ issueId: "i1", runId: "run1", stageId: "implementation", actorType: "agent", actorId: "kaveh", actorName: "Kaveh", actorTitle: null, message: "The command already exists on main." });
    w.deps.codeHost!.ensureChange = async () => { throw new NoChangesError("conveyor/7-r1-x", "main"); };
    const result = await run("change.ensure", { context: repository(), deps: w.deps });
    expect(result).toMatchObject({ status: "fail", route: { stop: "blocked" } });
    expect((result as { message: string }).message).toContain("nothing to open a pull request for");
    expect((result as { message: string }).message).toContain("The command already exists on main.");
  });

  test("pushes, ensures with the closing reference, stores the change and invalidates change and workspace", async () => {
    const w = await world({}, false);
    const result = await run("change.ensure", { context: repository(), deps: w.deps });
    expect(result.status).toBe("pass");
    expect(w.host.calls.map(([n]) => n)).toEqual(["push", "ensure"]);
    expect(w.host.calls[1]![1]).toMatchObject({
      address: "o/r", issueNumber: 7, branch: "conveyor/7-r1-x", base: "main", title: "Fix the Thing!", closes: true,
    });
    expect(w.store.getCurrentPullRequest("i1")).toMatchObject({ id: ID, number: 5, state: "open" });
    expect(registry.require("change.ensure").invalidates).toEqual(["change", "workspace"]);
  });

  test("closingReference false is a related reference", async () => {
    const w = await world({}, false);
    await run("change.ensure", { context: repository(), deps: w.deps, config: { closingReference: false } });
    expect(w.host.calls[1]![1]).toMatchObject({ closes: false });
  });

  test("a rejected push fails with the reason routed to retry and creates nothing", async () => {
    const w = await world({ push: { pushed: false, status: "changes-requested", reason: "diverged" } }, false);
    const result = await run("change.ensure", { context: repository(), deps: w.deps }) as Fail;
    expect(result).toEqual({ status: "fail", message: "diverged", route: { retry: true } });
    expect(w.host.calls.map(([n]) => n)).toEqual(["push"]);
    expect(w.store.getCurrentPullRequest("i1")).toBeNull();
  });

  test("fails without a workspace", async () => {
    const w = await world({}, false);
    w.store.getActiveWorkspace = () => null;
    expect(await run("change.ensure", { context: repository(), deps: w.deps })).toEqual({ status: "fail", message: "run has no workspace" });
  });
});

describe("change.merge", () => {
  test("merges the reviewed head with the SHA fence and records the merge", async () => {
    const w = await world();
    const result = await run("change.merge", { context: ctx(), deps: w.deps }) as Pass;
    expect(result.status).toBe("pass");
    expect(w.host.calls.find(([n]) => n === "merge")![1]).toEqual({ address: "o/r", id: ID, method: "squash", expectedHeadSha: "head1" });
    expect(w.store.getCurrentPullRequest("i1")).toMatchObject({ state: "merged" });
    expect(registry.require("change.merge").invalidates).toEqual(["change"]);
  });

  test("refuses with stop blocked when review has not passed", async () => {
    const w = await world();
    const result = await run("change.merge", { context: ctx({ checkpoints: { ciPassed: cp("head1"), reviewPassed: null } }), deps: w.deps }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.route).toEqual({ stop: "blocked" });
    expect(result.message).toContain("Review");
    expect(w.host.calls.some(([n]) => n === "merge")).toBe(false);
  });

  test("fails an owner-updated head without a route, so the configured onFail repairs it, until CI and review pass for it", async () => {
    const w = await world({ change: request({ headSha: "head2" }) });
    const stale = await run("change.merge", { context: ctx({ change: change({ headSha: "head2" }), checkpoints: { ciPassed: cp("head1"), reviewPassed: cp("head1") } }), deps: w.deps }) as Fail;
    expect(stale.route).toBeUndefined();
    expect(stale.message).toContain("head2");
    expect(w.host.calls.some(([n]) => n === "merge")).toBe(false);

    const repaired = await run("change.merge", {
      context: ctx({ change: change({ headSha: "head2" }), checkpoints: { ciPassed: cp("head2"), reviewPassed: cp("head2") } }), deps: w.deps,
    }) as Pass;
    expect(repaired.status).toBe("pass");
    expect(w.host.calls.find(([name]) => name === "merge")![1]).toMatchObject({ expectedHeadSha: "head2" });
  });

  test("requires CI for the head only when CI is required", async () => {
    const stale = { checkpoints: { ciPassed: cp("old"), reviewPassed: cp("head1") } };
    const w = await world();
    const returned = await run("change.merge", { context: ctx(stale), deps: w.deps }) as Fail;
    expect(returned.route).toBeUndefined();
    expect(returned.message).toContain("CI");
    const advisory = await run("change.merge", { context: ctx({ ...stale, ...repository("advisory") }), deps: w.deps });
    expect(advisory.status).toBe("pass");
  });

  test("merges a head quality passed for, and refuses any other head once a quality report is configured", async () => {
    const w = await world({ change: request({ headSha: "head2" }) });
    const quality = { artifact: "quality-report", path: "quality-report.json" };
    const deps = { ...w.deps, config: { repositories: { repo: { ci: { mode: "advisory", quality } } } } as never };
    const onHead2 = (qualityPassed: ReturnType<typeof cp> | null | undefined) => ctx({
      ...repository("advisory"), change: change({ headSha: "head2" }), checkpoints: { ciPassed: null, reviewPassed: cp("head2"), ...(qualityPassed === undefined ? {} : { qualityPassed }) },
    });

    const stale = await run("change.merge", { context: onHead2(cp("head1")), deps }) as Fail;
    expect(stale.status).toBe("fail");
    expect(stale.route).toBeUndefined();
    expect(stale.message).toContain("Quality passed at head1");
    expect(stale.message).toContain("head2");
    expect(w.host.calls.some(([n]) => n === "merge")).toBe(false);

    // No quality gate has passed in this pipeline (or the context predates it): nothing to bind to.
    for (const none of [null, undefined]) expect((await run("change.merge", { context: onHead2(none), deps })).status).toBe("pass");
  });

  test("a head quality passed for merges, and a repository without a quality report ignores the checkpoint", async () => {
    const quality = { artifact: "quality-report", path: "quality-report.json" };
    const head2 = ctx({ ...repository("advisory"), change: change({ headSha: "head2" }), checkpoints: { ciPassed: null, reviewPassed: cp("head2"), qualityPassed: cp("head1") } });

    const bound = await world({ change: request({ headSha: "head2" }) });
    const current = await run("change.merge", {
      context: ctx({ ...head2, checkpoints: { ciPassed: null, reviewPassed: cp("head2"), qualityPassed: cp("head2") } }),
      deps: { ...bound.deps, config: { repositories: { repo: { ci: { mode: "advisory", quality } } } } as never },
    });
    expect(current.status).toBe("pass");

    const unconfigured = await world({ change: request({ headSha: "head2" }) });
    const ignored = await run("change.merge", { context: head2, deps: { ...unconfigured.deps, config: { repositories: { repo: { ci: { mode: "advisory" } } } } as never } });
    expect(ignored.status).toBe("pass");
  });

  test("an already merged change passes without merging, even without checkpoints", async () => {
    const w = await world();
    const result = await run("change.merge", {
      context: ctx({ change: change({ state: "merged" }), checkpoints: { ciPassed: null, reviewPassed: null } }), deps: w.deps,
    });
    expect(result.status).toBe("pass");
    expect(w.host.calls.some(([n]) => n === "merge")).toBe(false);
  });

  test("observes the live change first: merged elsewhere passes, a moved head fails for repair without naming a stage", async () => {
    const merged = await world({ change: request({ state: "merged" }) });
    expect((await run("change.merge", { context: ctx(), deps: merged.deps })).status).toBe("pass");
    expect(merged.host.calls.some(([n]) => n === "merge")).toBe(false);
    const moved = await world({ change: request({ headSha: "head2" }) });
    const result = await run("change.merge", { context: ctx(), deps: moved.deps }) as Fail;
    expect(result.route).toBeUndefined();
    expect(moved.host.calls.some(([n]) => n === "merge")).toBe(false);
  });

  test("a head that moves during the merge fails for repair with a clear message", async () => {
    const w = await world({ merge: { merged: false, refusal: "head-moved" } });
    const result = await run("change.merge", { context: ctx(), deps: w.deps }) as Fail;
    expect(result.route).toBeUndefined();
    expect(result.message).toContain("head");
  });

  test("fails when there is no change request or it is closed", async () => {
    const w = await world();
    expect(await run("change.merge", { context: ctx({ change: null }), deps: w.deps })).toEqual({ status: "fail", message: "No change request exists yet" });
    const closed = await run("change.merge", { context: ctx({ change: change({ state: "closed" }) }), deps: w.deps }) as Fail;
    expect(closed.route).toEqual({ stop: "blocked" });
  });

  test("a merge the host did not perform fails", async () => {
    const w = await world({ merge: { merged: false } });
    const result = await run("change.merge", { context: ctx(), deps: w.deps }) as Fail;
    expect(result.route).toEqual({ stop: "blocked" });
    expect(result.message).toContain("not a repairable conflict");
  });

  test("fails merge-time conflicts and an outdated base for repair without naming a stage", async () => {
    for (const [refusal, expected] of [["conflict", "conflicting"], ["outdated", "outdated"]] as const) {
      const w = await world({ merge: { merged: false, refusal } });
      const result = await run("change.merge", { context: ctx(), deps: w.deps }) as Fail;
      expect(result.route).toBeUndefined();
      expect(result.message).toContain(expected);
    }
  });

  test("fails a conflict observed immediately before merge for repair without naming a stage", async () => {
    const w = await world({ change: request({ mergeable: false }) });
    const result = await run("change.merge", { context: ctx(), deps: w.deps }) as Fail;
    expect(result.route).toBeUndefined();
    expect(result.message).toContain("conflicts");
    expect(w.host.calls.some(([name]) => name === "merge")).toBe(false);
  });

  test("stops a non-conflict code-host refusal instead of retrying the repair path", async () => {
    const w = await world({ merge: { merged: false, refusal: "blocked", reason: "Branch protection denied this merge." } });
    const result = await run("change.merge", { context: ctx(), deps: w.deps }) as Fail;
    expect(result.route).toEqual({ stop: "blocked" });
    expect(result.message).toContain("Branch protection denied");
  });

  describe("over the GitHub code host with a required check expected", () => {
    const stderr = 'gh: Repository rule violations found\n\nRequired status check "build" is expected. (HTTP 405)';
    async function refused(behind: boolean) {
      const w = await world();
      const transport: GitHubTransport = {
        async request<T>(req: GitHubTransportRequest): Promise<T> {
          if (req.method === "GET" && req.path === "repos/o/r/pulls/5") {
            return { number: 5, html_url: "https://x/pull/5", state: "open", merged: false, draft: false, mergeable_state: behind ? "behind" : "blocked", head: { ref: "f", sha: "head1" }, base: { ref: "main" } } as T;
          }
          if (req.method === "PUT" && req.path === "repos/o/r/pulls/5/merge") throw new GitHubTransportError("gh failed", 1, stderr);
          if (req.method === "GET" && req.path === "repos/o/r/compare/main...head1") {
            return (behind ? { status: "diverged", ahead_by: 1, behind_by: 1 } : { status: "ahead", ahead_by: 1, behind_by: 0 }) as T;
          }
          throw new Error(`unexpected GitHub request ${req.method} ${req.path}`);
        },
      };
      const deps = { ...w.deps, codeHost: new GitHubCodeHost(new GitHubAdapter(transport, "conveyor")) };
      const result = await run("change.merge", { context: ctx(), deps }) as Fail;
      return { result, w };
    }

    test("a behind branch fails for repair without stopping the item", async () => {
      const { result, w } = await refused(true);
      expect(result.status).toBe("fail");
      expect(result.route).toBeUndefined();
      expect(result.message).toContain("outdated");
      expect(result.message).toContain('Required status check "build" is expected.');
      expect(w.store.getCurrentPullRequest("i1")?.state).toBe("open");
    });

    test("a branch that is not behind stops the item with GitHub's message verbatim", async () => {
      const { result, w } = await refused(false);
      expect(result.route).toEqual({ stop: "blocked" });
      expect(result.message).toContain(stderr);
      expect(result.message).not.toContain("outdated");
      expect(w.store.getCurrentPullRequest("i1")?.state).toBe("open");
    });
  });
});

describe("change checks", () => {
  test("criterionTestsPassed requires exact passing JUnit cases and reports missing, skipped, failed, errored, and ambiguous links", async () => {
    const w = await world();
    w.deps.config = { repositories: { repo: { ci: { junit: { artifact: "junit", path: "**/*.xml" } } } } } as never;
    w.deps.ci = { provider: () => ({
      reports: async () => [{ runId: "run", artifactId: "artifact", path: "result.xml", content: `<testsuite><testcase classname="suite.a" name="passes"/><testcase classname="suite.b" name="passes"/><testcase name="skipped"><skipped/></testcase><testcase name="failed"><failure/></testcase><testcase name="errored"><error/></testcase></testsuite>` }],
    }) as never };
    w.store.replaceCriterionTestEvidence("i1", [
      { criterionId: "pass", manual: false, tests: [{ name: "suite.a#passes", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-10-21T00:00:00.000Z" },
      { criterionId: "missing", manual: false, tests: [{ name: "missing", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-10-21T00:00:00.000Z" },
      { criterionId: "ambiguous", manual: false, tests: [{ name: "passes", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-10-21T00:00:00.000Z" },
      { criterionId: "skipped", manual: false, tests: [{ name: "skipped", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-10-21T00:00:00.000Z" },
      { criterionId: "failed", manual: false, tests: [{ name: "failed", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-10-21T00:00:00.000Z" },
      { criterionId: "errored", manual: false, tests: [{ name: "errored", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-10-21T00:00:00.000Z" },
    ]);
    const result = await run("change.criterionTestsPassed", { context: ctx({
      item: { criteria: ["pass", "missing", "ambiguous", "skipped", "failed", "errored", "manual"].map((id) => ({ id, text: id, manual: id === "manual" })) } as never,
      ci: { headSha: "head1", awaitingStart: [], runs: [{ id: "1", name: "Tests", state: "passed", url: null, rerunnable: false, hasLog: false, log: null }] } as never,
    }), deps: w.deps }) as Fail;
    expect(result.message).toContain('missing: linked test "missing" did not match');
    expect(result.message).toContain('ambiguous: linked test "passes" is ambiguous');
    expect(result.message).toContain('skipped: linked test "skipped" was skipped');
    expect(result.message).toContain('failed: linked test "failed" was failed');
    expect(result.message).toContain('errored: linked test "errored" errored');
    expect(result.message).not.toContain("manual:");
  });

  test("criterionTestsPassed decodes XML entities in names and flags duplicate qualified cases as ambiguous", async () => {
    const w = await world();
    w.deps.config = { repositories: { repo: { ci: { junit: { artifact: "junit", path: "**/*.xml" } } } } } as never;
    w.deps.ci = { provider: () => ({
      reports: async () => [{ runId: "run", artifactId: "artifact", path: "result.xml", content: `<testsuite><testcase classname="check-config" name="shows each repository&apos;s &quot;q&quot; &lt;x&gt; &amp; y"/><testcase classname="dup" name="twice"/><testcase classname="dup" name="twice"><failure/></testcase></testsuite>` }],
    }) as never };
    const at = "2026-10-21T00:00:00.000Z";
    w.store.replaceCriterionTestEvidence("i1", [
      { criterionId: "entity", manual: false, tests: [{ name: `shows each repository's "q" <x> & y`, file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: at },
      { criterionId: "dup", manual: false, tests: [{ name: "dup#twice", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: at },
    ]);
    const result = await run("change.criterionTestsPassed", { context: ctx({
      item: { criteria: ["entity", "dup"].map((id) => ({ id, text: id, manual: false })) } as never,
      ci: { headSha: "head1", awaitingStart: [], runs: [{ id: "1", name: "Tests", state: "passed", url: null, rerunnable: false, hasLog: false, log: null }] } as never,
    }), deps: w.deps }) as Fail;
    expect(result.message).not.toContain("entity:");
    expect(result.message).toContain('dup: linked test "dup#twice" is ambiguous');
  });

  test("criterionTestsPassed is pending for current CI and falls back when JUnit is not configured", async () => {
    const w = await world();
    w.deps.config = { repositories: { repo: { ci: { junit: { artifact: "junit", path: "report.xml" } } } } } as never;
    const pendingResult = await run("change.criterionTestsPassed", { context: ctx({ ci: { headSha: "head1", awaitingStart: [], runs: [{ id: "1", name: "Tests", state: "running", url: null, rerunnable: false, hasLog: false, log: null }] } as never }), deps: w.deps });
    expect(pendingResult.status).toBe("pending");
    w.deps.config = { repositories: { repo: { ci: {} } } } as never;
    expect((await run("change.criterionTestsPassed", { context: ctx(), deps: w.deps })).status).toBe("pass");
  });

  test("criterionTestsPassed reads only the JUnit locator when a quality locator is also configured", async () => {
    const w = await world();
    w.deps.config = { repositories: { repo: { ci: { junit: { artifact: "junit", path: "report.xml" }, quality: { artifact: "quality-report", path: "quality-report.json" } } } } } as never;
    const locators: unknown[] = [];
    w.deps.ci = { provider: () => ({ reports: async (_change: unknown, _commit: unknown, _runs: unknown, locator: unknown) => { locators.push(locator); return []; } }) as never };
    const result = await run("change.criterionTestsPassed", { context: ctx({ ci: { headSha: "head1", awaitingStart: [], runs: [] } as never }), deps: w.deps }) as Fail;
    expect(locators).toEqual([{ artifact: "junit", path: "report.xml" }]);
    expect(result.message).toContain('No JUnit report matched artifact "junit" and path "report.xml"');
    w.deps.config = { repositories: { repo: { ci: { quality: { artifact: "quality-report", path: "quality-report.json" } } } } } as never;
    locators.length = 0;
    const fallback = await run("change.criterionTestsPassed", { context: ctx(), deps: w.deps });
    expect(fallback).toEqual({ status: "pass", output: { fallback: "source-link verification" } });
    expect(locators).toEqual([]);
  });

  test("criterionTestsPassed waits for a live head change", async () => {
    const w = await world({ change: request({ headSha: "head2" }) });
    w.deps.config = { repositories: { repo: { ci: { junit: { artifact: "junit", path: "report.xml" } } } } } as never;
    const result = await run("change.criterionTestsPassed", { context: ctx({ ci: { headSha: "head1", awaitingStart: [], runs: [{ id: "1", name: "Tests", state: "passed", url: null, rerunnable: false, hasLog: false, log: null }] } as never }), deps: w.deps });
    expect(result.status).toBe("pending");
    expect(result).toMatchObject({ message: expect.stringContaining("head moved") });
  });

  test("criterionTestsPassed rejects missing and unusable configured reports", async () => {
    const w = await world();
    w.deps.config = { repositories: { repo: { ci: { junit: { artifact: "junit", path: "report.xml" } } } } } as never;
    w.deps.ci = { provider: () => ({ reports: async () => [] }) as never };
    const missing = await run("change.criterionTestsPassed", { context: ctx({ ci: { headSha: "head1", awaitingStart: [], runs: [] } as never }), deps: w.deps }) as Fail;
    expect(missing.message).toContain('No JUnit report matched artifact "junit"');
    w.deps.ci = { provider: () => ({ reports: async () => [{ runId: "run", artifactId: "artifact", path: "report.xml", content: "not xml" }] }) as never };
    const malformed = await run("change.criterionTestsPassed", { context: ctx({ ci: { headSha: "head1", awaitingStart: [], runs: [] } as never }), deps: w.deps }) as Fail;
    expect(malformed.message).toContain("report report.xml is not JUnit XML");
  });

  test("criterionTestsPassed preserves provider access failures for infrastructure retry", async () => {
    const w = await world();
    w.deps.config = { repositories: { repo: { ci: { junit: { artifact: "junit", path: "report.xml" } } } } } as never;
    w.deps.ci = { provider: () => ({ reports: async () => { throw new Error("provider unavailable"); } }) as never };
    await expect(run("change.criterionTestsPassed", { context: ctx({ ci: { headSha: "head1", awaitingStart: [], runs: [] } as never }), deps: w.deps })).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("headUnchanged compares the head with the CI-passed SHA", async () => {
    expect((await run("change.headUnchanged", { context: ctx() })).status).toBe("pass");
    const moved = await run("change.headUnchanged", { context: ctx({ change: change({ headSha: "head2" }) }) }) as Fail;
    expect(moved.status).toBe("fail");
    expect(moved.message).toContain("head2");
    expect((await run("change.headUnchanged", { context: ctx({ checkpoints: { ciPassed: null, reviewPassed: null } }) })).status).toBe("fail");
    expect(await run("change.headUnchanged", { context: ctx({ change: null }) })).toEqual({ status: "fail", message: "No change request exists yet" });
  });

  test("mergeable passes while unknown (the merge decides), asks for conflicts to be resolved, and passes on yes", async () => {
    expect((await run("change.mergeable", { context: ctx({ change: change({ mergeable: "unknown" }) }) })).status).toBe("pass");
    const conflict = await run("change.mergeable", { context: ctx({ change: change({ mergeable: "no" }) }) }) as Fail;
    expect(conflict.status).toBe("fail");
    expect(conflict.message).toContain("conflicts");
    expect((await run("change.mergeable", { context: ctx() })).status).toBe("pass");
    expect(await run("change.mergeable", { context: ctx({ change: null }) })).toEqual({ status: "fail", message: "No change request exists yet" });
    expect(registry.require("change.mergeable").defaultWait).toEqual({ timeoutMs: 30 * 60_000, pollMs: 60_000 });
  });

  test("merged passes for a merged change, waits on an open change event, and explains terminal failures", async () => {
    expect((await run("change.merged", { context: ctx({ change: change({ state: "merged" }) }) })).status).toBe("pass");
    expect(await run("change.merged", { context: ctx({ change: change({ state: "open" }) }) })).toEqual({
      status: "pending",
      message: "Waiting for change request #5 to be merged",
      waitFor: { topics: ["change:o/r:5"], kind: "change" },
    });
    const closed = await run("change.merged", { context: ctx({ change: change({ state: "closed" }) }) }) as Fail;
    expect(closed.message).toContain("is closed, not merged");
    expect(await run("change.merged", { context: ctx({ change: null }) })).toEqual({ status: "fail", message: "No change request exists yet" });
  });

  test("checks are pure", () => {
    for (const name of ["change.headUnchanged", "change.mergeable", "change.merged"]) {
      const def = registry.require(name);
      expect([def.kind, def.writes, def.invalidates]).toEqual(["check", [], []]);
    }
  });
});

describe("change tools", () => {
  test("change.get returns the live delivery payload", async () => {
    const w = await world();
    const result = await run("change.get", { context: {}, deps: w.deps, input: {} }) as Pass;
    expect(result.output).toEqual({ change: { n: 5 }, pullRequest: null, checks: [], criteria: [], reviewScope: { kind: "whole-change", base: "main", head: "head1" } });
    expect(registry.require("change.get").kind).toBe("tool");
  });

  test("recordCriterionTests replaces only supplied criteria and projects it into the checklist", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    const result = await dispatchTool(
      { name: "change.recordCriterionTests", input: { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", line: 4, description: "covers behavior" }] }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store: w.store },
    );
    expect(result).toMatchObject({ headSha: "head1" });
    expect(w.store.criterionTestEvidence("i1")).toMatchObject([{ criterionId: "a", manual: false, baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", tests: [{ name: "does work", file: "tests/a.test.ts", line: 4, description: "covers behavior" }] }]);
    expect(lastChecklist(w)).toContain("tests: does work ([tests/a.test.ts:4](https://example.com/head1/tests/a.test.ts#L4) — covers behavior)");
    const reviewerView = await run("change.get", { context: {}, deps: w.deps, input: {} }) as Pass;
    expect((reviewerView.output as { criteria: Array<{ id: string }> }).criteria.find((criterion) => criterion.id === "a")).toMatchObject({ id: "a", tests: [{ name: "does work", file: "tests/a.test.ts", line: 4, description: "covers behavior" }], recordedHead: "head1", sourceLinkHead: "head1" });

    const atomic = await run("change.recordCriterionTests", { context: {}, deps: w.deps, input: { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name: "replacement", file: "tests/a.test.ts" }] }, { criterionId: "unknown", tests: [{ name: "other", file: "tests/b.test.ts" }] }] } }) as Fail;
    expect(atomic.status).toBe("fail");
    expect(w.store.criterionTestEvidence("i1")).toMatchObject([{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }]);
  });

  test("recordCriterionTests describes test names as source text optionally qualified by class", () => {
    expect(registry.require("change.recordCriterionTests").description).toContain("name appears in its file as written, optionally qualified by its class");
  });

  test("recordCriterionTests rejects invalid batches without recording evidence", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    const grant = { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) };
    const invalidCriteria = [
      [{ criterionId: "a", tests: [] }],
      [{ criterionId: "a", tests: [{ name: "", file: "tests/a.test.ts" }] }],
      [{ criterionId: "a", tests: [{ name: "does work", file: "../tests/a.test.ts" }] }],
      [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", line: 0 }] }],
      [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", description: "two\nlines" }] }],
      [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }, { criterionId: "a", tests: [{ name: "again", file: "tests/a.test.ts" }] }],
    ];
    for (const criteria of invalidCriteria) {
      await expect(dispatchTool(
        { name: "change.recordCriterionTests", input: { headSha: "head1", criteria }, actor: { id: "kaveh" } as never, grant },
        { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store: w.store },
      )).rejects.toBeInstanceOf(TaskInputError);
      expect(w.store.criterionTestEvidence("i1")).toEqual([]);
    }
  });

  describe("recordCriterionTests already-satisfied-on-base reason", () => {
    const grant = { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) };
    const record = (w: Awaited<ReturnType<typeof world>>, criteria: unknown[], withHead = true) => dispatchTool(
      { name: "change.recordCriterionTests", input: withHead ? { headSha: "head1", criteria } : { criteria }, actor: { id: "kaveh" } as never, grant },
      { registry, deps: () => w.deps, liveHeadSha: async () => (withHead ? "head1" : null), store: w.store },
    );
    const reasonOf = (w: Awaited<ReturnType<typeof world>>, id: string) => w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === id)?.baseSatisfiedReason;

    test("AC-1.2 stores the reason for that criterion only, before and after a pull request exists", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      expect(await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfied: "Documentation only; already true on main" }, { criterionId: "b", tests: [{ name: "other", file: "tests/b.test.ts" }] }])).toMatchObject({ headSha: "head1" });
      expect(w.store.criterionTestEvidence("i1")).toMatchObject([
        { criterionId: "a", baseSatisfiedReason: "Documentation only; already true on main", tests: [{ name: "does work", file: "tests/a.test.ts" }] },
        { criterionId: "b", baseSatisfiedReason: null },
      ]);
      const early = await world({}, false, BODY);
      expect(await record(early, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfied: "Pure refactor" }], false)).toMatchObject({ headSha: null });
      expect(reasonOf(early, "a")).toBe("Pure refactor");
    });

    test("AC-1.3 rejects the reason on a manual entry and records nothing from the batch", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      await expect(record(w, [{ criterionId: "m", manual: true, baseSatisfied: "already true" }])).rejects.toBeInstanceOf(TaskInputError);
      await expect(record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }, { criterionId: "m", manual: true, baseSatisfied: "already true" }])).rejects.toBeInstanceOf(TaskInputError);
      expect(w.store.criterionTestEvidence("i1")).toEqual([]);
    });

    test("AC-1.4 never puts the reason in an event payload", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfied: "SECRET-REASON-TEXT" }]);
      const recorded = w.store.sqlite().query("SELECT payload_json AS payload FROM events WHERE type = 'criterion.testsRecorded'").all() as Array<{ payload: string }>;
      expect(recorded.map((event) => JSON.parse(event.payload))).toEqual([{ criteria: ["a"] }]);
      const all = w.store.sqlite().query("SELECT payload_json AS payload FROM events").all() as Array<{ payload: string }>;
      expect(JSON.stringify(all)).not.toContain("SECRET-REASON-TEXT");
    });

    test("AC-1.5 the description tells implementers about the opt-out", () => {
      const description = registry.require("change.recordCriterionTests").description;
      expect(description).toContain("already satisfied");
      expect(description).toContain("baseSatisfied");
      expect(description).toContain("name appears in its file as written, optionally qualified by its class");
    });

    test("AC-2.1 an empty or whitespace reason fails and leaves the stored evidence identical", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      await record(w, [{ criterionId: "a", tests: [{ name: "original", file: "tests/original.test.ts" }], baseSatisfied: "Original reason" }]);
      const snapshot = w.store.criterionTestEvidence("i1");
      for (const baseSatisfied of ["", "   ", "\t"]) {
        await expect(record(w, [{ criterionId: "a", tests: [{ name: "replacement", file: "tests/a.test.ts" }], baseSatisfied }])).rejects.toBeInstanceOf(TaskInputError);
        expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
      }
      expect(snapshot[0]!.baseSatisfiedReason).toBe("Original reason");
    });

    test("AC-2.2 an invalid or multi-line reason before any pull request records nothing", async () => {
      const w = await world({}, false, BODY);
      for (const baseSatisfied of ["  ", "two\nlines"]) {
        await expect(record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfied }], false)).rejects.toBeInstanceOf(TaskInputError);
      }
      expect(w.store.criterionTestEvidence("i1")).toEqual([]);
    });

    test("AC-2.3 one invalid reason fails the whole batch", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }]);
      const snapshot = w.store.criterionTestEvidence("i1");
      await expect(record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfied: "Valid" }, { criterionId: "b", tests: [{ name: "other", file: "tests/b.test.ts" }], baseSatisfied: " " }])).rejects.toBeInstanceOf(TaskInputError);
      expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
      expect(reasonOf(w, "a")).toBeNull();
    });

    test("AC-3.1 re-recording without the reason clears it, also from the checklist", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfied: "Compat guarantee; already true on main" }]);
      expect(reasonOf(w, "a")).toBe("Compat guarantee; already true on main");
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }]);
      expect(w.store.criterionTestEvidence("i1")).toMatchObject([{ criterionId: "a", baseSatisfiedReason: null, tests: [{ name: "does work" }] }]);
      expect(lastChecklist(w)).not.toContain("Compat guarantee; already true on main");
    });

    test("AC-3.2 clearing is per criterion", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfied: "Reason A" }, { criterionId: "b", tests: [{ name: "other", file: "tests/b.test.ts" }], baseSatisfied: "Reason B" }]);
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }]);
      expect(reasonOf(w, "a")).toBeNull();
      expect(reasonOf(w, "b")).toBe("Reason B");
      expect(w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === "b")!.tests).toEqual([{ name: "other", file: "tests/b.test.ts" }]);
    });

    test("AC-5.1 the checklist line shows the reason next to the linked tests", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", line: 4, description: "covers behavior" }], baseSatisfied: "Compat guarantee; already true on main" }, { criterionId: "b", tests: [{ name: "other", file: "tests/b.test.ts" }] }]);
      const a = checklistEntry(w, "a");
      const b = checklistEntry(w, "b");
      expect(a).toContain("Compat guarantee; already true on main");
      expect(a).toContain("tests: does work ([tests/a.test.ts:4](https://example.com/head1/tests/a.test.ts#L4) — covers behavior)");
      expect(b).not.toContain("already true on main");
    });

    test("AC-5.2 an approval re-render keeps the reason and re-recording removes it", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      w.store.replaceCriterionTestEvidence("i1", [{ criterionId: "a", manual: false, tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfiedReason: "Refactor only", recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-10-21T00:00:00.000Z" }]);
      await approve(w, "a");
      const line = () => checklistEntry(w, "a");
      expect(line().startsWith("- [x]")).toBe(true);
      expect(line()).toContain("Refactor only");
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }]);
      expect(line()).not.toContain("Refactor only");
    });
  });

  describe("recordCriterionTests release lookups", () => {
    type World = Awaited<ReturnType<typeof world>>;
    const grant = { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) };
    const record = (w: World, criteria: unknown[]) => {
      const head = w.store.getCurrentPullRequest("i1") ? "head1" : null;
      return dispatchTool(
        { name: "change.recordCriterionTests", input: head ? { headSha: head, criteria } : { criteria }, actor: { id: "kaveh" } as never, grant },
        { registry, deps: () => w.deps, liveHeadSha: async () => head, store: w.store },
      );
    };
    const attempt = (w: World, criteria: unknown[]) => run("change.recordCriterionTests", {
      context: {}, deps: w.deps, input: { ...(w.store.getCurrentPullRequest("i1") ? { headSha: "head1" } : {}), criteria },
    }) as Promise<Fail>;
    const a = (lookups?: string[], name = "does work") => ({ criterionId: "a", tests: [{ name, file: "tests/a.test.ts" }], ...(lookups ? { lookups } : {}) });
    const b = (lookups?: string[]) => ({ criterionId: "b", tests: [{ name: "other", file: "tests/b.test.ts" }], ...(lookups ? { lookups } : {}) });
    const evidence = (w: World, id: string) => w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === id);
    const cited = (w: World, id: string) => evidence(w, id)?.lookups ?? [];
    const recordings = (w: World) => w.store.events().read().filter((event) => event.type === "criterion.testsRecorded").length;
    const checklists = (w: World) => w.host.calls.filter(([name]) => name === "checklist").length;

    test("AC-1.1: a tests entry stores the ids it cites, in order, before a pull request exists", async () => {
      const w = await world({}, false, BODY);
      const [one, two] = [recordLookup(w, GITHUB), recordLookup(w, IMAGE)];
      recordLookup(w, PLAIN);
      expect(await record(w, [a([two, one, two])])).toMatchObject({ headSha: null });
      expect(w.store.criterionTestEvidence("i1")).toMatchObject([{ criterionId: "a", tests: [{ name: "does work" }], lookups: [two, one] }]);
    });

    test("AC-1.4: lookups are valid on a tests entry only, and an id is never blank", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      const one = recordLookup(w, GITHUB);
      for (const entry of [{ criterionId: "m", manual: true, lookups: [one] }, a([""]), a(["  "]), a([one, ""])]) {
        await expect(record(w, [entry])).rejects.toBeInstanceOf(TaskInputError);
        expect(w.store.criterionTestEvidence("i1")).toEqual([]);
      }
      await record(w, [a([])]);
      expect(evidence(w, "a")).toMatchObject({ tests: [{ name: "does work" }] });
      expect(cited(w, "a")).toEqual([]);
    });

    test("AC-1.5: with a pull request the ids are stored at the head and a reviewer reads them in change.get", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      const one = recordLookup(w, GITHUB);
      expect(await record(w, [a([one]), b()])).toMatchObject({ headSha: "head1" });
      expect(evidence(w, "a")).toMatchObject({ lookups: [one], recordedHead: "head1" });
      const view = await run("change.get", { context: {}, deps: w.deps, input: {} }) as Pass;
      const criteria = (view.output as { criteria: Array<{ id: string; lookups?: string[] }> }).criteria;
      expect(criteria.find((criterion) => criterion.id === "a")).toMatchObject({ tests: [{ name: "does work" }], lookups: [one] });
      expect(criteria.find((criterion) => criterion.id === "b")).not.toHaveProperty("lookups");
    });

    test("AC-1.6: both tools say that lookups are ids recorded on the item", () => {
      for (const name of ["change.recordCriterionTests", "change.resolveFinding"]) {
        expect(registry.require(name).description).toMatch(/lookups.*each id must be a lookup recorded on the item/);
      }
    });

    test("AC-2.1: an id that names no lookup fails, naming it, and records nothing", async () => {
      const w = await world({}, false, BODY);
      const result = await attempt(w, [a(["lookup-missing"])]);
      expect(result.status).toBe("fail");
      expect(result.message).toBe('Release lookup "lookup-missing" is not recorded on this item; read release.listLookups; no evidence was recorded');
      expect(w.store.criterionTestEvidence("i1")).toEqual([]);
    });

    test("AC-2.2: a lookup of another item is not accepted", async () => {
      const w = await world({}, false, BODY);
      const [own, foreign] = [recordLookup(w, GITHUB), recordLookup(w, GITHUB, { issueId: "i2" })];
      const result = await attempt(w, [a([foreign])]);
      expect(result.status).toBe("fail");
      expect(result.message).toContain(foreign);
      expect(w.store.criterionTestEvidence("i1")).toEqual([]);
      expect((await attempt(w, [a([own])])).status as string).toBe("pass");
      expect(cited(w, "a")).toEqual([own]);
    });

    test("AC-2.3: one unknown id in any entry leaves all evidence as it was, with and without a pull request", async () => {
      for (const withChange of [true, false]) {
        const w = await world({ body: PR_BODY }, withChange, BODY);
        const one = recordLookup(w, GITHUB);
        await record(w, [a([one])]);
        const before = [w.store.criterionTestEvidence("i1"), recordings(w), checklists(w)];
        expect(before).toMatchObject([[{ criterionId: "a", tests: [{ name: "does work" }], lookups: [one] }], 1, withChange ? 1 : 0]);
        const result = await attempt(w, [a([one], "replacement"), b(["bad-id"])]);
        expect(result.status).toBe("fail");
        expect(result.message).toContain('"bad-id"');
        expect([w.store.criterionTestEvidence("i1"), recordings(w), checklists(w)]).toEqual(before);
      }
    });

    test("AC-2.4: every unknown id is named, and a known one is not", async () => {
      const w = await world({}, false, BODY);
      const one = recordLookup(w, GITHUB);
      const result = await attempt(w, [a([one, "missing-1", "missing-2"])]);
      expect(result.status).toBe("fail");
      expect(result.message).toContain('"missing-1", "missing-2" are not recorded');
      expect(result.message).not.toContain(one);
      expect(w.store.criterionTestEvidence("i1")).toEqual([]);
    });

    test("AC-3.1: the checklist names the source, version, commit or digest, and URL of each lookup", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      const [one, two] = [recordLookup(w, GITHUB), recordLookup(w, IMAGE, { kind: "image", name: "registry.example.com/owner/my-app" })];
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", line: 4 }], lookups: [one, two] }]);
      const entry = checklistEntry(w, "a");
      expect(entry).toContain("tests: does work ([tests/a.test.ts:4](https://example.com/head1/tests/a.test.ts#L4))");
      for (const field of ["github owner/my-app", ...fieldsOf(GITHUB), "image registry.example.com/owner/my-app", ...fieldsOf(IMAGE)]) expect(entry).toContain(field);
    });

    test("AC-3.2: a lookup without commit or digest leaves no gap, belongs to its criterion only and survives verification and approval", async () => {
      const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": 'test("does work", () => {})', "tests/b.test.ts": 'test("other", () => {})' } }, true, BODY);
      await record(w, [a([recordLookup(w, PLAIN, { name: "owner/other" })]), b()]);
      const shown = () => {
        const entry = checklistEntry(w, "a");
        for (const field of ["owner/other", ...fieldsOf(PLAIN)]) {
          expect(entry).toContain(field);
          expect(checklistEntry(w, "b")).not.toContain(field);
        }
        expect(entry).not.toMatch(/undefined|null|\(\s*\)|commit|digest/);
      };
      shown();
      const written = checklists(w);
      const item = { criteria: [{ id: "a", text: "It works", manual: false }, { id: "b", text: "It is fast", manual: false }] } as never;
      expect((await run("change.criterionTestsVerified", { context: ctx({ item }), deps: w.deps })).status).toBe("pass");
      expect(checklists(w)).toBe(written + 1);
      shown();
      await approve(w, "a");
      expect(checklistEntry(w, "a")).toStartWith("- [x]");
      shown();
    });

    test("AC-3.3: a lookup cited before the pull request reaches its checklist", async () => {
      const w = await world({ body: PR_BODY }, false, BODY);
      await record(w, [a([recordLookup(w, GITHUB)])]);
      expect(checklists(w)).toBe(0);
      const ensured = await run("change.ensure", { context: repository(), deps: w.deps, config: { criteriaChecklist: true } });
      expect(ensured.status).toBe("pass");
      for (const field of ["owner/my-app", ...fieldsOf(GITHUB)]) expect(checklistEntry(w, "a")).toContain(field);
    });

    test("AC-3.4: an entry without lookups renders as before, although the item has one", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      recordLookup(w, GITHUB);
      await record(w, [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", line: 4, description: "covers behavior" }] }]);
      expect(checklistEntry(w, "a")).toBe("- [ ] It works <!-- conveyor:criterion:a -->\n  tests: does work ([tests/a.test.ts:4](https://example.com/head1/tests/a.test.ts#L4) — covers behavior)");
    });

    test("AC-4.1: recording the entry again without lookups removes them from it and the checklist, not from the item", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      const [one, two] = [recordLookup(w, GITHUB), recordLookup(w, IMAGE)];
      await record(w, [a([one, two])]);
      expect(checklistEntry(w, "a")).toContain(GITHUB.url);
      await record(w, [a()]);
      expect(cited(w, "a")).toEqual([]);
      for (const field of [...fieldsOf(GITHUB), ...fieldsOf(IMAGE)]) expect(lastChecklist(w)).not.toContain(field);
      const listed = (await run("release.listLookups", { context: {}, deps: w.deps, input: {} }) as Pass).output as { lookups: Array<{ id: string }> };
      expect(listed.lookups.map((lookup) => lookup.id)).toEqual([two, one]);
    });

    test("AC-4.2: recording again replaces the lookups of that criterion only", async () => {
      const w = await world({ body: PR_BODY }, true, BODY);
      const [one, two, three] = [recordLookup(w, GITHUB), recordLookup(w, IMAGE), recordLookup(w, PLAIN)];
      await record(w, [a([one, two]), b([two])]);
      await record(w, [a([three])]);
      expect([cited(w, "a"), cited(w, "b")]).toEqual([[three], [two]]);
      await record(w, [a([])]);
      expect([cited(w, "a"), cited(w, "b")]).toEqual([[], [two]]);
    });
  });

  test("recordCriterionTests records unverified evidence before a change exists without reading source", async () => {
    const w = await world({}, false, BODY);
    const result = await dispatchTool(
      { name: "change.recordCriterionTests", input: { criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }, { criterionId: "m", manual: true }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => null, store: w.store },
    );
    expect(result).toMatchObject({ headSha: null });
    expect(w.store.criterionTestEvidence("i1")).toMatchObject([
      { criterionId: "a", manual: false, tests: [{ name: "does work", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null },
      { criterionId: "m", manual: true, tests: [], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null },
    ]);
    expect(w.host.calls).toEqual([]);
  });

  test("recordCriterionTests requires the live change head without replacing evidence", async () => {
    for (const input of [
      { criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] },
      { headSha: "stale", criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] },
    ]) {
      const w = await world({ body: PR_BODY }, true, BODY);
      w.store.replaceCriterionTestEvidence("i1", [{ criterionId: "a", manual: false, tests: [{ name: "original", file: "tests/original.test.ts" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-01-01T00:00:00Z" }]);
      const result = await run("change.recordCriterionTests", { context: {}, deps: w.deps, input }) as Fail;
      expect(result.status).toBe("fail");
      expect(w.store.criterionTestEvidence("i1")).toMatchObject([{ criterionId: "a", tests: [{ name: "original", file: "tests/original.test.ts" }] }]);
    }
  });

  test("recordCriterionTests rejects invalid pre-change batches without recording evidence", async () => {
    const cases: unknown[] = [
      { criteria: [{ criterionId: "unknown", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] },
      { criteria: [{ criterionId: "a", manual: true }] },
      ...["/tests/a.test.ts", "tests/../a.test.ts", "tests/../../a.test.ts"].map((file) => ({ criteria: [{ criterionId: "a", tests: [{ name: "does work", file }] }] })),
      { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] },
    ];
    for (const input of cases) {
      const w = await world({}, false, BODY);
      await expect(dispatchTool(
        { name: "change.recordCriterionTests", input, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
        { registry, deps: () => w.deps, liveHeadSha: async () => null, store: w.store },
      )).rejects.toBeInstanceOf(Error);
      expect(w.store.criterionTestEvidence("i1")).toEqual([]);
    }
  });

  test("criterionTestsVerified returns pre-change claims with missing or renamed tests to implementation", async () => {
    for (const { files, message } of [
      { files: {}, message: "a: file tests/a.test.ts is missing at head1" },
      { files: { "tests/a.test.ts": "it(\"renamed test\", () => {})" }, message: 'a: test "does work" must appear in tests/a.test.ts as written' },
    ]) {
      const w = await world({ body: PR_BODY, files }, false, BODY);
      await dispatchTool(
        { name: "change.recordCriterionTests", input: { criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
        { registry, deps: () => w.deps, liveHeadSha: async () => null, store: w.store },
      );
      w.store.upsertPullRequest({ issueId: "i1", id: ID, number: 5, url: "https://x/pull/5", state: "open" });

      const result = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: w.deps }) as Fail;

      expect(result.status).toBe("fail");
      expect(result.message).toContain(message);
      expect(w.store.criterionTestEvidence("i1")[0]?.sourceLinkHead).toBeNull();
    }
  });

  test("criterionTestsVerified accepts class-qualified test names on separate source lines", async () => {
    const { result, w } = await verifyCriterionTestLink("MediaSampleTests.Jpeg_sample_is_classified_as_image_jpeg", "class MediaSampleTests {}\n\ntest(\"Jpeg_sample_is_classified_as_image_jpeg\", () => {})");

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(3);
  });

  test("criterionTestsVerified accepts pytest-style path qualification without requiring the path in source", async () => {
    const { result, w } = await verifyCriterionTestLink("tests/test_media.py::test_jpeg", "def test_jpeg():\n  pass");

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("criterionTestsVerified accepts hash-qualified test names on separate source lines", async () => {
    const { result } = await verifyCriterionTestLink("MediaSampleTests#Jpeg_sample_is_classified_as_image_jpeg", "class MediaSampleTests {}\n\ntest(\"Jpeg_sample_is_classified_as_image_jpeg\", () => {})");

    expect(result.status).toBe("pass");
  });

  test("criterionTestsVerified accepts suite-qualified test titles on separate source lines", async () => {
    const { result } = await verifyCriterionTestLink("media > classifies jpeg", "describe(\"media\", () => {\n  it(\"classifies jpeg\", () => {});\n});");

    expect(result.status).toBe("pass");
  });

  test("criterionTestsVerified continues to accept unqualified test names", async () => {
    const { result } = await verifyCriterionTestLink("classifies jpeg", "it(\"classifies jpeg\", () => {})");

    expect(result.status).toBe("pass");
  });

  test("criterionTestsVerified rejects a qualified test whose non-path qualifier is absent", async () => {
    const { result } = await verifyCriterionTestLink("MediaSampleTests.Jpeg_sample_is_classified_as_image_jpeg", "test(\"Jpeg_sample_is_classified_as_image_jpeg\", () => {})");

    expect(result).toMatchObject({ status: "fail" });
    expect((result as Fail).message).toContain('"MediaSampleTests"');
  });

  test("criterionTestsVerified identifies the missing final test-name segment", async () => {
    const { result } = await verifyCriterionTestLink("MediaSampleTests.Jpeg_sample_is_classified_as_image_jpeg", "class MediaSampleTests {}");

    expect(result).toMatchObject({ status: "fail" });
    expect((result as Fail).message).toContain('"Jpeg_sample_is_classified_as_image_jpeg"');
    expect((result as Fail).message).toContain("must appear in tests/a.test.ts as written");
  });

  test("criterionTestsVerified requires a slash-containing final test title", async () => {
    const { result } = await verifyCriterionTestLink("media > serves image/jpeg", "describe(\"media\", () => {})");

    expect(result).toMatchObject({ status: "fail" });
    expect((result as Fail).message).toContain('"serves image/jpeg"');
  });

  test("criterionTestsVerified links a dotted final test title at its full source text", async () => {
    const { result, w } = await verifyCriterionTestLink("Suite > uses v1.5 seconds", "const delay = \"5 seconds\";\ndescribe(\"Suite\", () => {\n  it(\"uses v1.5 seconds\", () => {});\n});");

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(3);
  });

  test("AC-1.1 criterionTestsVerified passes an apostrophe name in a single-quoted literal with an escaped apostrophe", async () => {
    const { result, w } = await verifyCriterionTestLink("the user's total", "it('the user\\'s total', () => {})");

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("AC-2.1 criterionTestsVerified passes an apostrophe name in a double-quoted literal", async () => {
    const { result, w } = await verifyCriterionTestLink("the user's total", 'it("the user\'s total", () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("AC-3.1 criterionTestsVerified passes an apostrophe name in a template literal", async () => {
    const { result, w } = await verifyCriterionTestLink("the user's total", "it(`the user's total`, () => {})");

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("AC-4.1 criterionTestsVerified passes a double-quote name in an escaped double-quoted literal", async () => {
    const { result, w } = await verifyCriterionTestLink('renders "quoted" title', 'it("renders \\"quoted\\" title", () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("AC-4.2 criterionTestsVerified passes a double-quote name in a single-quoted literal", async () => {
    const { result, w } = await verifyCriterionTestLink('renders "quoted" title', 'it(\'renders "quoted" title\', () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("AC-5.1 criterionTestsVerified passes a backslash name written as an escaped backslash", async () => {
    const { result, w } = await verifyCriterionTestLink('reads C:\\temp file', 'it("reads C:\\\\temp file", () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("AC-6.1 criterionTestsVerified passes a plain dotted name whole", async () => {
    const { result, w } = await verifyCriterionTestLink('AC-1.2 does x', 'it("AC-1.2 does x", () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(1);
  });

  test("AC-6.2 criterionTestsVerified finds a plain dotted name at its own line", async () => {
    const { result, w } = await verifyCriterionTestLink('AC-2.2 total excludes transfers', 'describe("x", () => {\n\n  it("AC-2.2 total excludes transfers", () => {});\n});');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(3);
  });

  test("AC-8.2 criterionTestsVerified still splits Class.method with an escape-needing name", async () => {
    const { result, w } = await verifyCriterionTestLink("MediaTests.it's_ok", 'class MediaTests {}\n\ntest("it\'s_ok", () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(3);
  });

  test("AC-9.1 criterionTestsVerified reports the declaration line, not an earlier mention", async () => {
    const { result, w } = await verifyCriterionTestLink("the user's total", "// the user's total is covered below\n\nit('the user\\'s total', () => {})");

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(3);
  });

  test("AC-9.2 criterionTestsVerified reports the declaration line of a whole dotted name", async () => {
    const { result, w } = await verifyCriterionTestLink('AC-1.2 does x', '// 2 does x was renamed\nconst a = 1;\nit("AC-1.2 does x", () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(3);
  });

  test("AC-9.3 criterionTestsVerified reports the final segment line of a qualified escaped name", async () => {
    const { result, w } = await verifyCriterionTestLink("media > it's fine", 'describe("media", () => {\n  it(\'it\\\'s fine\', () => {});\n});');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(2);
  });

  test("AC-1.2 criterionTestsVerified fails a different single-quoted name", async () => {
    const { result, w } = await verifyCriterionTestLink("the user's total", "it('the users total', () => {})");

    expect(result).toMatchObject({ status: "fail" });
    expect((result as Fail).message).toContain("test \"the user's total\" must appear in tests/a.test.ts as written");
  });

  test("AC-3.2 criterionTestsVerified fails a template literal with a substitution", async () => {
    const { result, w } = await verifyCriterionTestLink("the user's total", "it(`the user's ${name} total`, () => {})");

    expect(result).toMatchObject({ status: "fail" });
    expect((result as Fail).message).toContain("must appear in tests/a.test.ts as written");
  });

  test("AC-5.2 criterionTestsVerified fails a backslash name against a tab escape", async () => {
    const { result, w } = await verifyCriterionTestLink("reads C:\\temp file", "it(\"reads C:\\temp file\", () => {})");

    expect(result).toMatchObject({ status: "fail" });
    expect((result as Fail).message).toContain("\"reads C:\\temp file\"");
  });

  test("AC-7.1 criterionTestsVerified reports the full dotted name when only pieces appear", async () => {
    const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": "// AC-1 notes\nit(\"2 does x\", () => {})" } }, false, BODY);
    await dispatchTool(
      { name: "change.recordCriterionTests", input: { criteria: [{ criterionId: "a", tests: [{ name: "AC-1.2 does x", file: "tests/a.test.ts" }] }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => null, store: w.store },
    );
    w.store.upsertPullRequest({ issueId: "i1", id: ID, number: 5, url: "https://x/pull/5", state: "open" });

    const result = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: w.deps }) as Fail;

    expect(result.status).toBe("fail");
    expect(result.message).toContain("test \"AC-1.2 does x\" must appear in tests/a.test.ts as written");
    expect(w.store.criterionTestEvidence("i1")[0]?.sourceLinkHead).toBeNull();
  });

  test("criterionTestsVerified fails cleanly on malformed or out-of-range unicode escapes", async () => {
    for (const source of ["it('\\u{abc', () => {})", "it('\\u{110000}', () => {})", "it('\\u12', () => {})"]) {
      const { result } = await verifyCriterionTestLink("works", source);
      expect(result).toMatchObject({ status: "fail" });
    }
  });

  test("criterionTestsVerified resolves a Class.title name whose title has spaces", async () => {
    const { result, w } = await verifyCriterionTestLink("MediaTests.classifies jpeg", 'class MediaTests {}\n\ntest("classifies jpeg", () => {})');

    expect(result.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(3);
  });

  test("AC-7.2 criterionTestsVerified quotes the full dotted name when absent", async () => {
    const { result, w } = await verifyCriterionTestLink("AC-2.2 total excludes transfers", "it(\"other\", () => {})");

    expect(result).toMatchObject({ status: "fail" });
    expect((result as Fail).message).toContain("\"AC-2.2 total excludes transfers\"");
  });

  test("criterionTestsVerified fails unlinked, stale, and renamed evidence without naming a stage and refreshes a moved line", async () => {
    expect(registry.require("change.criterionTestsVerified")).toMatchObject({
      kind: "check", writes: [], invalidates: [],
    });
    const item = { criteria: [{ id: "a", text: "It works", manual: false }, { id: "m", text: "[Manual] Looks right", manual: true }] };
    const unlinked = await world({ body: PR_BODY }, true, BODY);
    const missing = await run("change.criterionTestsVerified", { context: ctx({ item: item as never }), deps: unlinked.deps }) as Fail;
    expect(missing.status).toBe("fail");
    expect(missing.message).toContain("a: no tests linked");
    expect(missing.route).toBeUndefined();

    const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": "\n\n\nit(\"does work\", () => {})" } }, true, BODY);
    await dispatchTool(
      { name: "change.recordCriterionTests", input: { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", line: 1 }] }, { criterionId: "m", manual: true }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store: w.store },
    );
    const passed = await run("change.criterionTestsVerified", { context: ctx({ item: item as never }), deps: w.deps });
    expect(passed.status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.line).toBe(4);
    expect(w.store.criterionTestEvidence("i1")[0]!.sourceLinkHead).toBe("head1");
    expect(lastChecklist(w)).toContain("[tests/a.test.ts:4](https://example.com/head1/tests/a.test.ts#L4)");

    const absent = await world({ body: PR_BODY }, true, BODY);
    await dispatchTool(
      { name: "change.recordCriterionTests", input: { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/missing.test.ts" }] }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => absent.deps, liveHeadSha: async () => "head1", store: absent.store },
    );
    const missingFile = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: absent.deps }) as Fail;
    expect(missingFile.message).toContain("a: file tests/missing.test.ts is missing at head1");

    const stale = await world({ body: PR_BODY, files: { "tests/a.test.ts": "it(\"renamed test\", () => {})" } }, true, BODY);
    await dispatchTool(
      { name: "change.recordCriterionTests", input: { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => stale.deps, liveHeadSha: async () => "head1", store: stale.store },
    );
    const renamed = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: stale.deps }) as Fail;
    expect(renamed.message).toContain('a: test "does work" must appear in tests/a.test.ts as written');

    const moved = await world({ body: PR_BODY, change: request({ headSha: "head2" }) }, true, BODY);
    const changedHead = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: moved.deps }) as Fail;
    expect(changedHead.message).toContain("Change head moved from head1 to head2");
    expect(changedHead.route).toBeUndefined();
  });

  test("criterionTestsVerified uses the current Manual marker rather than recorded evidence", async () => {
    const formerlyManual = await world({ body: PR_BODY }, true, BODY);
    await dispatchTool(
      { name: "change.recordCriterionTests", input: { headSha: "head1", criteria: [{ criterionId: "m", manual: true }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => formerlyManual.deps, liveHeadSha: async () => "head1", store: formerlyManual.store },
    );
    const missing = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "m", text: "Looks right", manual: false }] } as never }), deps: formerlyManual.deps }) as Fail;
    expect(missing.message).toContain("m: no tests linked");

    const nowManual = await world({ body: PR_BODY }, true, BODY);
    await dispatchTool(
      { name: "change.recordCriterionTests", input: { headSha: "head1", criteria: [{ criterionId: "m", tests: [{ name: "does work", file: "tests/missing.test.ts" }] }] }, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      { registry, deps: () => nowManual.deps, liveHeadSha: async () => "head1", store: nowManual.store },
    );
    const skipped = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "m", text: "[Manual] Looks right", manual: true }] } as never }), deps: nowManual.deps });
    expect(skipped.status).toBe("pass");
  });

  const dispatchMetadata = (w: Awaited<ReturnType<typeof world>>, name: string, input: unknown, tasks = new Set(["change.setMetadata"]), store = w.store) =>
    dispatchTool(
      { name, input, actor: { id: "kaveh", name: "K", title: "T" } as never, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks } },
      { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store },
    );

  test("change.setMetadata writes and reports a managed description visible through change.get", async () => {
    const w = await world();
    const result = await dispatchMetadata(w, "change.setMetadata", { description: "Why this change exists." });
    expect(result).toEqual({ pullRequest: { number: 5, url: "https://x/pull/5" }, descriptionLength: 23 });
    expect(w.host.calls.filter(([name]) => name === "description")).toHaveLength(1);
    w.deps.delivery = async () => ({ ...(await w.host.host.getChangeDelivery({ address: "o/r", id: ID })), pullRequest: null });
    const visible = await run("change.get", { context: {}, deps: w.deps, input: {} }) as Pass;
    expect((visible.output as ChangeDelivery).change.body).toContain("Why this change exists.");
    expect(w.store.listRunEvents("run1")).toEqual([]);
    expect(registry.require("change.setMetadata").mutating).toBe(true);
    expect(registry.require("change.setMetadata").description).toContain("description");
  });

  test("change.setMetadata reports the normalized stored description length", async () => {
    const w = await world();

    await expect(dispatchMetadata(w, "change.setMetadata", { description: "a\r\nb\n" })).resolves.toEqual({
      pullRequest: { number: 5, url: "https://x/pull/5" },
      descriptionLength: 3,
    });
  });

  test("change.setMetadata rejects unknown fields and descriptions longer than 32,000 characters before a provider write", async () => {
    const w = await world();
    await expect(dispatchMetadata(w, "change.setMetadata", { description: "x", title: "T", labels: ["a"] })).rejects.toThrow(/title.*labels|labels.*title/);
    await expect(dispatchMetadata(w, "change.setMetadata", { description: "x".repeat(32_001) })).rejects.toThrow("32,000");
    expect(w.host.calls.filter(([name]) => name === "description")).toEqual([]);
    await expect(dispatchMetadata(w, "change.setMetadata", { description: "x".repeat(32_000) })).resolves.toMatchObject({ descriptionLength: 32_000 });
  });

  test("change.setMetadata accepts an empty description to clear its managed section", async () => {
    const w = await world();
    await dispatchMetadata(w, "change.setMetadata", { description: "Previously explained" });
    await expect(dispatchMetadata(w, "change.setMetadata", { description: "" })).resolves.toEqual({
      pullRequest: { number: 5, url: "https://x/pull/5" }, descriptionLength: 0,
    });
    w.deps.delivery = async () => ({ ...(await w.host.host.getChangeDelivery({ address: "o/r", id: ID })), pullRequest: null });
    const delivery = (await run("change.get", { context: {}, deps: w.deps, input: {} }) as Pass).output as ChangeDelivery;
    expect(delivery.change.body).toContain("<!-- conveyor:description:start -->\n<!-- conveyor:description:end -->");
    expect(delivery.change.body).not.toContain("Previously explained");
  });

  test("change.setMetadata fails without a change, grant, or provider acceptance without claiming success", async () => {
    const noChange = await world({}, false);
    await expect(dispatchMetadata(noChange, "change.setMetadata", { description: "x" })).rejects.toThrow("No change request exists yet");
    expect(noChange.host.calls.filter(([name]) => name === "description")).toEqual([]);
    const denied = await world();
    await expect(dispatchMetadata(denied, "change.setMetadata", { description: "x" }, new Set())).rejects.toThrow("not granted");
    expect(denied.host.calls.filter(([name]) => name === "description")).toEqual([]);
    const refused = await world({ descriptionFails: true });
    await expect(dispatchMetadata(refused, "change.setMetadata", { description: "x" })).rejects.toThrow("GitHub refused the description");
  });

  test("change.setMetadata uses its source-mutation journal and safely recovers a completed provider write", async () => {
    const w = await world();
    const input = { description: "Durable explanation" };
    const first = await dispatchMetadata(w, "source.set_pull_request_metadata", input);
    const replay = await dispatchMetadata(w, "change.setMetadata", input);
    expect(replay).toEqual(first);
    expect(w.host.calls.filter(([name]) => name === "description")).toHaveLength(1);

    const crash = await world();
    const incompleteStore = {
      beginSourceMutation: crash.store.beginSourceMutation.bind(crash.store),
      completeSourceMutation() { throw new Error("simulated crash after provider write"); },
      failSourceMutation() {},
    };
    await expect(dispatchMetadata(crash, "change.setMetadata", input, new Set(["change.setMetadata"]), incompleteStore as never)).rejects.toThrow("simulated crash");
    await expect(dispatchMetadata(crash, "change.setMetadata", input)).resolves.toMatchObject({ descriptionLength: input.description.length });
    expect(crash.host.calls.filter(([name]) => name === "description")).toHaveLength(1);
  });
});

const BODY = [
  "<!-- conveyor:acceptance-criteria:start -->",
  "- [ ] It works <!-- conveyor:criterion:a -->",
  "- [ ] It is fast <!-- conveyor:criterion:b -->",
  "- [ ] [Manual] Looks right <!-- conveyor:criterion:m -->",
  "<!-- conveyor:acceptance-criteria:end -->",
].join("\n");
const PR_BODY = "Human intro\n";
const lastChecklist = (w: Awaited<ReturnType<typeof world>>) =>
  (w.host.calls.filter(([n]) => n === "checklist").at(-1)?.[1] as { markdown: string }).markdown;
/** One criterion's checklist entry: its line and the detail line under it. */
const checklistEntry = (w: Awaited<ReturnType<typeof world>>, id: string) =>
  lastChecklist(w).split(/\n(?=- \[)/).find((entry) => entry.includes(`conveyor:criterion:${id} -->`))!;

/** Versions as the sources of a repository, an image and a package answer them. */
const GITHUB = { tag: "v1.2.3", commitSha: "0123456789abcdef0123456789abcdef01234567", url: "https://example.com/owner/my-app/releases/tag/v1.2.3" };
const IMAGE = { tag: "2.0.0", digest: `sha256:${"ab".repeat(32)}`, url: "https://example.com/registry/owner/my-app" };
const PLAIN = { tag: "v9.9.9", url: "https://example.com/owner/other/releases/tag/v9.9.9" };
const fieldsOf = (version: { url: string }): string[] => Object.values(version);
/** Records a lookup on an item, which is created when it is not the world's own. */
function recordLookup(w: Awaited<ReturnType<typeof world>>, version: ReleaseVersion, over: { issueId?: string; kind?: string; name?: string; fetchedAt?: string } = {}): string {
  const { issueId = "i1", kind = "github", name = "owner/my-app", fetchedAt = "2026-12-20T10:00:00.000Z" } = over;
  if (!w.store.getIssue(issueId)) {
    w.store.upsertIssue({
      id: issueId, repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://x/8", title: "Another item", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
  }
  return w.store.releaseLookups().record(issueId, {
    runId: "run1", source: { kind }, sourceName: name, options: { includePrereleases: false, count: 1 }, fetchedAt, recordedAt: "2026-12-21T12:00:00.000Z", versions: [version],
  }).id;
}
const approve = (w: Awaited<ReturnType<typeof world>>, criterionId: string, headSha = "head1") =>
  run("change.checkCriterion", { context: {}, deps: { ...w.deps, run: { id: "run1", actor: { id: "reviewer-1" } } }, input: { criterionId, headSha }, actor: "reviewer-1" });

describe("criterion approvals", () => {
  test("checkCriterion records the approval for the head and re-renders the PR checklist", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    const result = await approve(w, "a");
    expect(result.status).toBe("pass");
    expect(lastChecklist(w)).toBe([
      "- [x] It works <!-- conveyor:criterion:a -->",
      "  no tests linked",
      "- [ ] It is fast <!-- conveyor:criterion:b -->",
      "  no tests linked",
      "- [ ] [Manual] Looks right <!-- conveyor:criterion:m -->",
      "  no tests linked",
    ].join("\n"));
    const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(loaded.criteria).toMatchObject([
      { id: "a", manual: false, criterionManual: false, tests: [], recordedHead: null, sourceLinkHead: null, projectedChecked: true, approval: { reviewer: "reviewer-1", headSha: "head1", checkedAt: expect.any(String) } },
      { id: "b", manual: false, criterionManual: false, tests: [], recordedHead: null, sourceLinkHead: null, projectedChecked: false, approval: null },
      { id: "m", manual: false, criterionManual: true, tests: [], recordedHead: null, sourceLinkHead: null, projectedChecked: false, approval: null },
    ]);
    expect(loaded.projectedCriterionIds).toEqual(["a", "b", "m"]);
    const def = registry.require("change.checkCriterion");
    expect([def.kind, def.mutating, def.invalidates]).toEqual(["tool", true, ["change"]]);
  });

  test("an unknown criterion id fails and lists the valid ids", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    const result = await approve(w, "zzz") as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("zzz");
    expect(result.message).toContain("a, b, m");
    expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
  });

  test("an approval for an older head shows as null and is not projected as checked", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await approve(w, "a");
    w.store.sqlite().query("UPDATE criterion_approvals SET head_sha = 'old'").run();
    const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(loaded.criteria.find((c) => c.id === "a")!.approval).toBeNull();
    expect(w.store.sqlite().query("SELECT head_sha FROM criterion_approvals").get()).toEqual({ head_sha: "old" });
  });

  test("uncheckCriterion removes the approval and unchecks the projection", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await approve(w, "a");
    const result = await run("change.uncheckCriterion", { context: {}, deps: w.deps, input: { criterionId: "a", headSha: "head1" }, actor: "reviewer-1" });
    expect(result.status).toBe("pass");
    expect(lastChecklist(w)).toContain("- [ ] It works <!-- conveyor:criterion:a -->");
    const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(loaded.criteria[0]!.approval).toBeNull();
    expect(registry.require("change.uncheckCriterion").mutating).toBe(true);
  });

  test("a head that moved since the call refuses to record", async () => {
    const w = await world({ body: PR_BODY, change: request({ headSha: "head2" }) }, true, BODY);
    const result = await approve(w, "a", "head1") as Fail;
    expect(result.status).toBe("fail");
    expect(w.store.sqlite().query("SELECT COUNT(*) AS n FROM criterion_approvals").get()).toEqual({ n: 0 });
  });
});

describe("change.ensure criteriaChecklist", () => {
  test("writes the checklist once, preserving human text, and skips when unchanged", async () => {
    const w = await world({ body: PR_BODY }, false, BODY);
    await run("change.ensure", { context: repository(), deps: w.deps, config: { criteriaChecklist: true } });
    expect(w.host.calls.filter(([n]) => n === "checklist")).toHaveLength(1);
    expect(lastChecklist(w)).toContain("- [ ] It works <!-- conveyor:criterion:a -->");
    await run("change.ensure", { context: repository(), deps: w.deps, config: { criteriaChecklist: true } });
    expect(w.host.calls.filter(([n]) => n === "checklist")).toHaveLength(1);
  });

  test("without criteriaChecklist the PR body is untouched", async () => {
    const w = await world({ body: PR_BODY }, false, BODY);
    await run("change.ensure", { context: repository(), deps: w.deps, config: {} });
    expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
  });

  test("projects unverified evidence recorded before the pull request exists", async () => {
    const w = await world({ body: PR_BODY }, false, BODY);
    const recorded = await run("change.recordCriterionTests", {
      context: {}, deps: w.deps,
      input: { criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }, { criterionId: "m", manual: true }] },
    });
    expect(recorded).toMatchObject({ status: "pass", output: { headSha: null } });

    await run("change.ensure", { context: repository(), deps: w.deps, config: { criteriaChecklist: true } });

    expect(lastChecklist(w)).toContain("tests: does work (tests/a.test.ts)");
    expect(lastChecklist(w)).toContain("manual");
    expect(lastChecklist(w)).not.toContain("https://example.com/");
  });
});

describe("criteria checks", () => {
  const item = { criteria: [{ id: "a", text: "x", manual: false }, { id: "b", text: "y", manual: false }, { id: "m", text: "[Manual] z", manual: true }] };
  const approval = { reviewer: "r", headSha: "head1", checkedAt: "t" };
  const crit = (id: string, approved: boolean) => ({ id, projectedChecked: approved, approval: approved ? approval : null });

  test("criteriaInSync failures are repaired by change.ensure, not by the agent", () => {
    expect(registry.require("change.criteriaInSync").repairedByActions).toBe(true);
  });

  test("criteriaInSync passes when the projection lists exactly the item's ids", async () => {
    const ok = ctx({ item: item as never, change: change({ projectedCriterionIds: ["m", "b", "a"] }) });
    expect((await run("change.criteriaInSync", { context: ok })).status).toBe("pass");
    const bad = await run("change.criteriaInSync", { context: ctx({ item: item as never, change: change({ projectedCriterionIds: ["a", "q"] }) }) }) as Fail;
    expect(bad.status).toBe("fail");
    expect(bad.message).toContain("b");
    expect(bad.message).toContain("q");
    expect(bad.message).toContain("Conveyor rewrites this checklist when it pushes the change; do not edit the pull request description.");
    expect(await run("change.criteriaInSync", { context: ctx({ item: item as never, change: null }) })).toEqual({ status: "fail", message: "No change request exists yet" });
  });

  test("criteriaChecked needs every non-manual criterion approved and names the missing ones", async () => {
    const missing = await run("change.criteriaChecked", { context: ctx({ item: item as never, change: change({ criteria: [crit("a", true), crit("b", false), crit("m", false)] }) }) }) as Fail;
    expect(missing.status).toBe("fail");
    expect(missing.message).toContain("b");
    expect(missing.message).not.toContain("m,");
    const done = await run("change.criteriaChecked", { context: ctx({ item: item as never, change: change({ criteria: [crit("a", true), crit("b", true), crit("m", false)] }) }) });
    expect(done.status).toBe("pass");
    const stale = change({ criteria: [crit("a", true), { id: "b", projectedChecked: true, approval: { ...approval, headSha: "old" } }, crit("m", false)] });
    expect((await run("change.criteriaChecked", { context: ctx({ item: item as never, change: stale }) })).status).toBe("fail");
  });

  test("AC-47.3: an unapproved manual criterion does not block when the only open finding is advisory", async () => {
    const advisory = { id: "f1", providerKey: null, author: "reviewer", source: "agent" as const, headSha: "head1", state: "open" as const, path: null, line: null, url: "", type: "style" as const, priority: "P3" as const, criterionIds: [] };
    const context = ctx({ item: item as never, change: change({ criteria: [crit("a", true), crit("b", true), crit("m", false)], findings: [advisory] }) });
    expect((await run("change.criteriaChecked", { context })).status).toBe("pass");
    expect((await run("change.findingsResolved", { context })).status).toBe("pass");
  });

  test("both are pure checks reading item and change", () => {
    for (const name of ["change.criteriaInSync", "change.criteriaChecked"]) {
      const def = registry.require(name);
      expect([def.kind, def.reads, def.writes, def.invalidates]).toEqual(["check", ["item", "change"], [], []]);
    }
  });
});

describe("criterion tools through the dispatcher", () => {
  const dispatch = (w: Awaited<ReturnType<typeof world>>, name: string, input: unknown, live = "head1") =>
    dispatchTool(
      { name, input, actor: { id: "kaveh", name: "K", title: "T" } as never, grant: { runId: "run1", stageId: "review", issueScoped: true, actor: null, tasks: new Set([name]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => live, store: w.store },
    );

  test("a stale headSha is rejected before any row is written", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await expect(dispatch(w, "change.checkCriterion", { criterionId: "a", headSha: "old" })).rejects.toThrow("not the current change head");
    expect(w.store.sqlite().query("SELECT COUNT(*) AS n FROM criterion_approvals").get()).toEqual({ n: 0 });
  });

  test("check, uncheck, check in one run records again (not replayed from the journal)", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    const input = { criterionId: "a", headSha: "head1" };
    const count = () => (w.store.sqlite().query("SELECT COUNT(*) AS n FROM criterion_approvals").get() as { n: number }).n;
    await dispatch(w, "change.checkCriterion", input);
    expect(count()).toBe(1);
    await dispatch(w, "change.uncheckCriterion", input);
    expect(count()).toBe(0);
    await dispatch(w, "change.checkCriterion", input);
    expect(count()).toBe(1);
  });
});

describe("criterion batches", () => {
  const events = (w: Awaited<ReturnType<typeof world>>) =>
    (w.store.sqlite().query("SELECT payload_json AS p, issue_id AS issue FROM events WHERE type = 'criterion.approvalChanged' ORDER BY rowid").all() as Array<{ p: string; issue: string }>)
      .map((row): Record<string, unknown> => ({ ...JSON.parse(row.p) as Record<string, unknown>, issue: row.issue }));
  const rows = (w: Awaited<ReturnType<typeof world>>) => w.store.sqlite().query("SELECT * FROM criterion_approvals ORDER BY criterion_id").all();
  const dispatch = (w: Awaited<ReturnType<typeof world>>, name: string, input: unknown, live = "head1") =>
    dispatchTool(
      { name, input, actor: { id: "kaveh", name: "K", title: "T" } as never, grant: { runId: "run1", stageId: "review", issueScoped: true, actor: null, tasks: new Set([name]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => live, store: w.store },
    );
  const seed = (w: Awaited<ReturnType<typeof world>>, criterionId: string, headSha: string, text = criterionText[criterionId]!) =>
    w.store.criterionApprovals().approve({ issueId: "i1", criterionId, reviewer: "seed", headSha, checkedAt: "2026-01-01T00:00:00.000Z", textHash: criterionTextHash(text) });
  const criterionText: Record<string, string> = { a: "It works", b: "It is fast", c: "Third" };
  const BODY3 = BODY.replace("- [ ] [Manual]", "- [ ] Third <!-- conveyor:criterion:c -->\n- [ ] [Manual]");
  const CHECK = "change.checkCriterion";
  const UNCHECK = "change.uncheckCriterion";
  const both = [CHECK, UNCHECK];

  test("AC-1.1 AC-26.1 a batch approves every requested criterion at the head, one event each", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await dispatch(w, CHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    expect(rows(w)).toMatchObject([
      { criterion_id: "a", head_sha: "head1", reviewer: "kaveh", text_hash: criterionTextHash("It works") },
      { criterion_id: "b", head_sha: "head1", reviewer: "kaveh", text_hash: criterionTextHash("It is fast") },
    ]);
    expect(events(w)).toEqual([
      { criterionId: "a", approved: true, headSha: "head1", issue: "i1" },
      { criterionId: "b", approved: true, headSha: "head1", issue: "i1" },
    ]);
    const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect((await run("change.criteriaChecked", { context: ctx({ item: { criteria: [{ id: "a", text: "x", manual: false }, { id: "b", text: "y", manual: false }, { id: "m", text: "[Manual] z", manual: true }] } as never, change: loaded }) })).status).toBe("pass");
    expect(w.host.calls.filter(([n]) => n === "checklist")).toHaveLength(1);
  });

  test("AC-1.2 a batch moves an approval of an older head to the new head", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    seed(w, "a", "head0");
    const before = events(w).length;
    await dispatch(w, CHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    expect(rows(w)).toMatchObject([{ criterion_id: "a", head_sha: "head1" }, { criterion_id: "b", head_sha: "head1" }]);
    expect(events(w).slice(before)).toMatchObject([{ criterionId: "a", approved: true, headSha: "head1" }, { criterionId: "b", approved: true, headSha: "head1" }]);
  });

  test("AC-2.1 AC-27.1 a batch withdrawal deletes every requested row, one event each", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    seed(w, "a", "head1"); seed(w, "b", "head1");
    const before = events(w).length;
    await dispatch(w, UNCHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    expect(rows(w)).toEqual([]);
    expect(events(w).slice(before)).toEqual([{ criterionId: "a", approved: false, headSha: null, issue: "i1" }, { criterionId: "b", approved: false, headSha: null, issue: "i1" }]);
  });

  test("AC-3.1 AC-4.1 the legacy single-id calls keep their response", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    expect(await dispatch(w, CHECK, { criterionId: "a", headSha: "head1" })).toEqual({ criterionId: "a", headSha: "head1" });
    expect(rows(w)).toHaveLength(1);
    expect(events(w)).toMatchObject([{ criterionId: "a", approved: true }]);
    expect(await dispatch(w, UNCHECK, { criterionId: "a", headSha: "head1" })).toEqual({ criterionId: "a", headSha: "head1" });
    expect(rows(w)).toEqual([]);
    expect(events(w)[1]).toMatchObject({ criterionId: "a", approved: false });
  });

  test("AC-6.1 AC-7.1 an empty list, or both forms, is rejected before anything is read or written", async () => {
    for (const name of both) {
      const w = await world({ body: PR_BODY }, true, BODY);
      seed(w, "a", "head1");
      const snapshot = rows(w);
      const before = events(w).length;
      await expect(dispatch(w, name, { criterionIds: [], headSha: "head1" })).rejects.toThrow("criterionIds");
      await expect(dispatch(w, name, { criterionId: "a", criterionIds: ["a", "b"], headSha: "head1" })).rejects.toBeInstanceOf(TaskInputError);
      await expect(dispatch(w, name, { headSha: "head1" })).rejects.toBeInstanceOf(TaskInputError);
      expect(rows(w)).toEqual(snapshot);
      expect(events(w)).toHaveLength(before);
      expect(w.host.calls).toEqual([]);
      const schema = z.toJSONSchema(registry.require(name).input!, { io: "input", unrepresentable: "any" }) as { type: string; properties: Record<string, unknown> };
      expect(schema.type).toBe("object");
      expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["criterionId", "criterionIds", "headSha"]));
    }
  });

  test("AC-8.1 AC-8.2 a repeated id records one row and one event", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await dispatch(w, CHECK, { criterionIds: ["a", "a", "b"], headSha: "head1" });
    expect(rows(w)).toHaveLength(2);
    expect(events(w)).toMatchObject([{ criterionId: "a" }, { criterionId: "b" }]);
    await dispatch(w, UNCHECK, { criterionIds: ["a", "a", "b"], headSha: "head1" });
    expect(events(w).slice(2)).toEqual([{ criterionId: "a", approved: false, headSha: null, issue: "i1" }, { criterionId: "b", approved: false, headSha: null, issue: "i1" }]);
  });

  test("AC-11.1 approvals of a batch stop counting when the head moves", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await dispatch(w, CHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    const checked = async () => {
      const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
      const item = { criteria: [{ id: "a", text: "x", manual: false }, { id: "b", text: "y", manual: false }, { id: "m", text: "[Manual] z", manual: true }] };
      return { loaded, result: await run("change.criteriaChecked", { context: ctx({ item: item as never, change: loaded }) }) };
    };
    expect((await checked()).result.status).toBe("pass");
    const moved = await world({ body: PR_BODY, change: request({ headSha: "head2" }) }, true, BODY);
    seed(moved, "a", "head1"); seed(moved, "b", "head1");
    const loaded = (await run("change.load", { context: {}, deps: moved.deps }) as Pass).output as ChangeContext;
    expect(loaded.criteria.map((c) => c.approval)).toEqual([null, null, null]);
    const result = await run("change.criteriaChecked", { context: ctx({ item: { criteria: [{ id: "a", text: "x", manual: false }, { id: "b", text: "y", manual: false }] } as never, change: loaded }) }) as Fail;
    expect(result.message).toContain("head2");
    expect(result.message).toMatch(/\ba\b.*\bb\b/);
  });

  test("AC-12.1 editing one criterion's text drops only its approval", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await dispatch(w, CHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    const issue = w.store.getIssue("i1")!;
    w.store.upsertIssue({ ...issue, body: BODY.replace("It works", "It works well"), sourceUpdatedAt: "2026-01-02T00:00:00Z" });
    const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(loaded.criteria.map((c) => [c.id, c.approval !== null])).toEqual([["a", false], ["b", true], ["m", false]]);
  });

  test("AC-18.1 AC-18.2 unknown ids refuse the whole call and are named apart from the known ones", async () => {
    for (const name of both) {
      const w = await world({ body: PR_BODY }, true, BODY);
      seed(w, "a", "head1");
      const snapshot = rows(w);
      const message = String(await dispatch(w, name, { criterionIds: ["a", "ghost", "b", "phantom"], headSha: "head1" }).catch((e: Error) => e.message));
      for (const id of ["a", "ghost", "b", "phantom"]) expect(message).toContain(id);
      const unknown = /Unknown criteria: ([^.]*)\./.exec(message)![1]!;
      expect(unknown).toContain("ghost");
      expect(unknown).toContain("phantom");
      expect(unknown).not.toMatch(/\b[ab]\b/);
      for (const ids of [["ghost"], ["ghost", "phantom"]]) {
        const only = await dispatch(w, name, { criterionIds: ids, headSha: "head1" }).catch((e: Error) => e.message);
        expect(only).toContain(`Unknown criteria: ${ids.join(", ")}.`);
      }
      expect(rows(w)).toEqual(snapshot);
    }
  });

  test("AC-19.1 AC-22.1 AC-23.1 AC-24.1 a stale head refuses the batch naming every id and both heads", async () => {
    for (const name of both) {
      for (const dispatcherLive of [null, "head1"]) {
        const w = await world({ body: PR_BODY }, true, BODY);
        seed(w, "a", "head0"); seed(w, "b", "head1");
        const snapshot = rows(w);
        const before = events(w).length;
        // The dispatcher detects it when its read differs; otherwise the tool does, from the host's head.
        const message = await dispatch(w, name, { criterionIds: ["a", "b"], headSha: "head2" }, dispatcherLive ?? "head2").catch((e: Error) => e.message);
        for (const text of ["a", "b", "head2"]) expect(message).toContain(text);
        if (dispatcherLive === null) expect(message).toContain("not the current change head");
        expect(rows(w)).toEqual(snapshot);
        expect(events(w)).toHaveLength(before);
        expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
      }
    }
  });

  test("AC-20.1 criteria that cannot be rendered refuse the batch, naming every id", async () => {
    for (const name of both) {
      const dup = BODY.replace("conveyor:criterion:m", "conveyor:criterion:a");
      const w = await world({ body: PR_BODY }, true, dup);
      const message = await dispatch(w, name, { criterionIds: ["a", "b"], headSha: "head1" }).catch((e: Error) => e.message);
      expect(message).toContain("cannot be rendered");
      expect(message).toMatch(/criteria a, b\b/);
      expect(rows(w)).toEqual([]);
      expect(events(w)).toEqual([]);
      expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
    }
  });

  test("AC-22.1 AC-23.1 AC-24.1 unknown ids and malformed markers leave rows, events and the pull request alone", async () => {
    const BROKEN = "Intro\n<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:a -->\n";
    for (const name of both) {
      for (const [hostBody, ids] of [[PR_BODY, ["a", "ghost"]], [BROKEN, ["a", "b"]]] as const) {
        const w = await world({ body: hostBody }, true, BODY);
        seed(w, "a", "head0"); seed(w, "b", "head1");
        const snapshot = rows(w);
        const before = events(w).length;
        await expect(dispatch(w, name, { criterionIds: [...ids], headSha: "head1" })).rejects.toThrow();
        expect(rows(w)).toEqual(snapshot);
        expect(events(w)).toHaveLength(before);
        expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
      }
    }
  });

  test("AC-25.1 AC-25.2 a failing write rolls the whole batch back", async () => {
    for (const variant of ["insert", "update"] as const) {
      const w = await world({ body: PR_BODY }, true, BODY);
      seed(w, "a", "head0");
      if (variant === "update") seed(w, "b", "head0");
      const snapshot = rows(w);
      const before = events(w).length;
      w.store.sqlite().exec(`CREATE TRIGGER fail_b BEFORE ${variant === "insert" ? "INSERT" : "UPDATE"} ON criterion_approvals WHEN NEW.criterion_id = 'b' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      await expect(dispatch(w, CHECK, { criterionIds: ["a", "b"], headSha: "head1" })).rejects.toThrow("disk full");
      expect(rows(w)).toEqual(snapshot);
      expect(events(w)).toHaveLength(before);
      expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
    }
    const w = await world({ body: PR_BODY }, true, BODY);
    seed(w, "a", "head1"); seed(w, "b", "head1");
    const snapshot = rows(w);
    const before = events(w).length;
    w.store.sqlite().exec("CREATE TRIGGER fail_b BEFORE DELETE ON criterion_approvals WHEN OLD.criterion_id = 'b' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expect(dispatch(w, UNCHECK, { criterionIds: ["a", "b"], headSha: "head1" })).rejects.toThrow("disk full");
    expect(rows(w)).toEqual(snapshot);
    expect(events(w)).toHaveLength(before);
  });

  test("AC-28.1 AC-29.1 an already approved criterion is no error and records no event", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    seed(w, "a", "head1");
    const before = events(w).length;
    await dispatch(w, CHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    expect(rows(w)).toMatchObject([{ criterion_id: "a", head_sha: "head1", reviewer: "seed" }, { criterion_id: "b", head_sha: "head1" }]);
    expect(events(w).slice(before)).toMatchObject([{ criterionId: "b" }]);
    await dispatch(w, CHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    expect(events(w)).toHaveLength(before + 1);
  });

  test("AC-29.2 an approval of the same head for older text counts as a change", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    seed(w, "a", "head1", "Older text");
    const before = events(w).length;
    await dispatch(w, CHECK, { criterionIds: ["a"], headSha: "head1" });
    expect(events(w).slice(before)).toMatchObject([{ criterionId: "a" }]);
    expect(rows(w)).toMatchObject([{ criterion_id: "a", text_hash: criterionTextHash("It works") }]);
  });

  test("AC-30.1 AC-31.1 a withdrawal of an unapproved criterion is no error and records no event", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    seed(w, "a", "head1");
    const before = events(w).length;
    await dispatch(w, UNCHECK, { criterionIds: ["a", "b"], headSha: "head1" });
    expect(rows(w)).toEqual([]);
    expect(events(w).slice(before)).toMatchObject([{ criterionId: "a", approved: false }]);
    await dispatch(w, UNCHECK, { criterionIds: ["b"], headSha: "head1" });
    expect(events(w)).toHaveLength(before + 1);
  });

  test("AC-35.1 a batch leaves the approvals of other criteria untouched", async () => {
    for (const name of both) {
      const w = await world({ body: PR_BODY }, true, BODY3);
      w.store.criterionApprovals().approve({ issueId: "i1", criterionId: "b", reviewer: "other", headSha: "head1", checkedAt: "2026-01-01T00:00:00.000Z", textHash: criterionTextHash("It is fast") });
      seed(w, "c", "head0");
      if (name === UNCHECK) seed(w, "a", "head1");
      const others = () => rows(w).filter((row) => ["b", "c"].includes((row as { criterion_id: string }).criterion_id));
      const snapshot = others();
      const before = events(w).length;
      await dispatch(w, name, { criterionIds: ["a"], headSha: "head1" });
      expect(others()).toEqual(snapshot);
      expect(events(w).slice(before).map((event) => event.criterionId)).toEqual(["a"]);
    }
  });
});

describe("malformed PR markers and invalid criteria", () => {
  const BROKEN = "Intro\n<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:a -->\n";

  test("AC-21.1: malformed managed markers refuse the whole call, naming every id, and record nothing", async () => {
    for (const [tool, input] of [["change.checkCriterion", { criterionIds: ["a", "b"], headSha: "head1" }], ["change.uncheckCriterion", { criterionIds: ["a", "b"], headSha: "head1" }], ["change.checkCriterion", { criterionId: "a", headSha: "head1" }]] as const) {
      const w = await world({ body: BROKEN }, true, BODY);
      const result = await run(tool, { context: {}, deps: { ...w.deps, run: { id: "run1", actor: { id: "reviewer-1" } } }, input, actor: "reviewer-1" }) as Fail;
      expect(result.status).toBe("fail");
      expect(result.message).toContain("malformed");
      for (const id of "criterionIds" in input ? input.criterionIds : [input.criterionId]) expect(result.message).toContain(id);
      expect(w.store.sqlite().query("SELECT COUNT(*) AS n FROM criterion_approvals").get()).toEqual({ n: 0 });
      expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
    }
  });

  test("change.load flags the projection error; criteriaInSync says so instead of listing missing ids", async () => {
    const w = await world({ body: BROKEN }, true, BODY);
    const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(loaded.projectionError).toContain("incomplete");
    const item = { criteria: [{ id: "a", text: "x", manual: false }] };
    const result = await run("change.criteriaInSync", { context: ctx({ item: item as never, change: loaded }) }) as Fail;
    expect(result.message).toMatch(/^PR checklist markers are malformed: .*; restore or remove the conveyor managed section$/);
  });

  test("change.ensure fails with a retry route and writes nothing", async () => {
    const w = await world({ body: BROKEN }, false, BODY);
    const result = await run("change.ensure", { context: repository(), deps: w.deps, config: { criteriaChecklist: true } }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("PR checklist markers are malformed");
    expect(result.route).toEqual({ retry: true });
    expect(w.host.calls.some(([n]) => n === "checklist")).toBe(false);
  });

  test("duplicate criterion ids fail as a domain failure", async () => {
    const dup = BODY.replace("conveyor:criterion:b", "conveyor:criterion:a");
    const w = await world({ body: PR_BODY }, false, dup);
    const result = await run("change.ensure", { context: repository(), deps: w.deps, config: { criteriaChecklist: true } }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("duplicate");
  });
});

describe("approvals bound to criterion text", () => {
  test("editing a criterion's text drops its approval", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    await approve(w, "a");
    w.store.upsertIssue({
      id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "t", body: BODY.replace("It works", "It works differently"),
      sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-02T00:00:00Z",
    });
    const loaded = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(loaded.criteria[0]!.approval).toBeNull();
  });
});

describe("findings", () => {
  const actor = { id: "reviewer", name: "Reviewer", title: "Reviewer" };
  // A review finding needs a priority; these tests are about other things, so the helper gives each type the one it may have.
  const priorityFor = (input: unknown) => {
    const type = (input as { type?: string }).type;
    return type === "security" ? "P1" : type === "performance" ? "P3" : "P2";
  };
  const dispatch = (w: Awaited<ReturnType<typeof world>>, name: string, input: unknown, who: typeof actor | null = actor, live = "head1") =>
    dispatchTool(
      {
        name, actor: who as never, grant: { runId: "run1", stageId: "review", issueScoped: true, actor: null, tasks: new Set([name]) },
        input: name === "change.comment" && input && typeof input === "object" && !("priority" in input) ? { ...input, priority: priorityFor(input) } : input,
      },
      { registry, deps: () => w.deps, liveHeadSha: async () => live, store: w.store },
    );
  const findings = (w: Awaited<ReturnType<typeof world>>) => new ReviewFindings(w.store.sqlite());
  const artifact = (over: Partial<ReviewArtifact> = {}): ReviewArtifact => ({
    providerKey: "thread:T1", author: "alice", trusted: true, body: "Rename", url: "https://x/t1", path: "a.ts", line: 3, resolved: false, ...over,
  });

  test("change.comment records an open agent finding first and then projects it to the code host", async () => {
    const w = await world();
    const output = await dispatch(w, "change.comment", { body: "Fix this", headSha: "head1", path: "a.ts", line: 3 }) as { findingId: string; url: string };
    const [finding] = findings(w).list("i1");
    expect(finding).toMatchObject({ id: output.findingId, state: "open", source: "agent", author: "reviewer", runId: "run1", headSha: "head1", path: "a.ts", line: 3, url: output.url, projection: "inline:11" });
    expect(w.host.calls.find(([name]) => name === "createFinding")![1]).toMatchObject({ findingId: finding!.id, body: "Fix this", headSha: "head1", path: "a.ts", line: 3 });
  });

  test("change.comment without a position makes a change-level finding", async () => {
    const w = await world();
    await dispatch(w, "change.comment", { body: "General concern", headSha: "head1" });
    expect(findings(w).list("i1")[0]).toMatchObject({ path: null, line: null, projection: "comment:12" });
  });

  test("change.comment stores any defined type and returns it with the criterion IDs through change.listFindings", async () => {
    const w = await world();
    for (const type of FINDING_TYPES) {
      const output = await dispatch(w, "change.comment", { body: `About ${type}`, headSha: "head1", type, criteria: ["AC-1", "AC-2", "AC-1"] }) as { findingId: string; type: string };
      expect(output.type).toBe(type);
      expect(findings(w).get("i1", output.findingId)).toMatchObject({ type, criterionIds: ["AC-1", "AC-2"] });
      expect(w.host.calls.filter(([name]) => name === "createFinding").at(-1)![1]).toMatchObject({ type });
    }
    const listed = await dispatch(w, "change.listFindings", {}) as { findings: { type: string; criterionIds: string[] }[] };
    expect(listed.findings.map((f) => f.type)).toEqual([...FINDING_TYPES]);
    expect(listed.findings.every((f) => f.criterionIds.join() === "AC-1,AC-2")).toBe(true);
  });

  test("change.comment without a type records general and no criteria", async () => {
    const w = await world();
    const output = await dispatch(w, "change.comment", { body: "x", headSha: "head1" }) as { findingId: string; type: string };
    expect(output.type).toBe("general");
    expect(findings(w).get("i1", output.findingId)).toMatchObject({ type: "general", criterionIds: [] });
  });

  test("change.comment rejects an unknown type before recording anything", async () => {
    const w = await world();
    await expect(dispatch(w, "change.comment", { body: "x", headSha: "head1", type: "nit" })).rejects.toBeInstanceOf(TaskInputError);
    expect(findings(w).list("i1")).toHaveLength(0);
  });

  test("a retried change.comment returns the journaled response instead of creating a second finding", async () => {
    const w = await world();
    const input = { body: "Fix this", headSha: "head1" };
    const first = await dispatch(w, "change.comment", input);
    const second = await dispatch(w, "change.comment", input);
    expect(second).toEqual(first);
    expect(findings(w).list("i1")).toHaveLength(1);
  });

  test("change.comment is rejected for a stale head before anything is recorded", async () => {
    const w = await world();
    await expect(dispatch(w, "change.comment", { body: "x", headSha: "old" })).rejects.toThrow("not the current change head");
    expect(findings(w).list("i1")).toHaveLength(0);
  });

  test("a failed projection keeps the open finding and says so", async () => {
    const w = await world({ projectFails: true });
    const output = await dispatch(w, "change.comment", { body: "Fix this", headSha: "head1" }) as { findingId: string; projection: string };
    expect(output.projection).toContain("could not be created: GitHub is down");
    expect(findings(w).get("i1", output.findingId)).toMatchObject({ state: "open", url: "" });
  });

  const kaveh = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };
  const fixed = { verdict: "fixed", comment: "Renamed the field" };

  test("change.resolveFinding resolves once, replies with the verdict, head commit and agent, and is a no-op the second time", async () => {
    const w = await world();
    const { findingId } = await dispatch(w, "change.comment", { body: "Fix this", headSha: "head1", path: "a.ts", line: 3 }) as { findingId: string };
    await dispatch(w, "change.resolveFinding", { findingId, ...fixed }, kaveh);
    await dispatch(w, "change.resolveFinding", { findingId, ...fixed }, kaveh);
    expect(findings(w).get("i1", findingId)!.state).toBe("resolved");
    const projections = w.host.calls.filter(([name]) => name === "resolveFinding");
    expect(projections).toHaveLength(1);
    expect(projections[0]![1]).toMatchObject({
      findingId, projection: "inline:11", body: "Fix this", actor: "kaveh", verdict: "fixed", message: "👍 Fixed in head1 by Kaveh: Renamed the field",
    });
    expect(findings(w).events(findingId).map((e) => [e.kind, e.actor])).toEqual([["created", "reviewer"], ["resolved", "kaveh"]]);
  });

  test("an invalid finding is closed with a thumbs-down answer", async () => {
    const w = await world();
    const { findingId } = await dispatch(w, "change.comment", { body: "Use a map", headSha: "head1" }) as { findingId: string };
    await dispatch(w, "change.resolveFinding", { findingId, verdict: "invalid", comment: "The list is already keyed by id" }, kaveh);
    expect(w.host.calls.find(([name]) => name === "resolveFinding")![1]).toMatchObject({
      verdict: "invalid", message: "👎 Not changed by Kaveh (checked at head1): The list is already keyed by id",
    });
    expect(findings(w).get("i1", findingId)!.state).toBe("resolved");
  });

  test("a projection failure does not undo the resolution", async () => {
    const w = await world({ projectFails: true });
    const created = findings(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", body: "x" });
    findings(w).project(created.id, "u", "comment:1");
    await dispatch(w, "change.resolveFinding", { findingId: created.id, ...fixed });
    expect(w.host.calls.some(([name]) => name === "resolveFinding")).toBe(true);
    expect(findings(w).get("i1", created.id)!.state).toBe("resolved");
  });

  test("an unknown finding cannot be resolved, and a verdict and comment are required", async () => {
    const w = await world();
    await expect(dispatch(w, "change.resolveFinding", { findingId: "nope", ...fixed })).rejects.toThrow("Unknown finding");
    const created = findings(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", body: "x" });
    await expect(dispatch(w, "change.resolveFinding", { findingId: created.id })).rejects.toThrow();
    await expect(dispatch(w, "change.resolveFinding", { findingId: created.id, verdict: "maybe", comment: "x" })).rejects.toThrow();
  });

  test("a finding from a person or a review bot is answered and resolved on its native thread by the agent", async () => {
    const w = await world({ artifacts: [artifact({ author: "chatgpt-codex-connector" })] });
    await run("change.load", { context: {}, deps: w.deps });
    const [imported] = findings(w).list("i1");
    await dispatch(w, "change.resolveFinding", { findingId: imported!.id, verdict: "invalid", comment: "Already handled by the guard" }, kaveh);
    expect(w.host.calls.find(([name]) => name === "resolveNative")![1]).toMatchObject({
      providerKey: "thread:T1", verdict: "invalid", message: "👎 Not changed by Kaveh (checked at head1): Already handled by the guard",
    });
    expect(findings(w).get("i1", imported!.id)!.state).toBe("resolved");
    expect(w.host.calls.some(([name]) => name === "resolveFinding")).toBe(false);
  });

  describe("resolveFinding release lookups", () => {
    type World = Awaited<ReturnType<typeof world>>;
    const open = async (w: World) => (await dispatch(w, "change.comment", { body: "Versions not checked", headSha: "head1", path: "a.ts", line: 3 }) as { findingId: string }).findingId;
    const imported = async () => {
      const w = await world({ artifacts: [artifact()] });
      await run("change.load", { context: {}, deps: w.deps });
      return { w, findingId: findings(w).list("i1")[0]!.id };
    };
    const messages = (w: World, call: "resolveFinding" | "resolveNative") => w.host.calls.filter(([name]) => name === call).map(([, input]) => (input as { message: string }).message);
    const attempt = (w: World, input: Record<string, unknown>) =>
      run("change.resolveFinding", { context: {}, deps: w.deps, actor: "kaveh", input: { ...fixed, ...input } }) as Promise<Fail>;
    const mutations = (w: World) => w.store.sqlite().query("SELECT COUNT(*) AS count FROM source_mutations WHERE operation = 'finding.resolveThread'").get() as { count: number };
    const FETCHED = "2026-12-20T10:00:00.000Z";

    test("AC-5.1: the reply names each lookup's source, version, time and URL after the answer", async () => {
      const w = await world();
      const findingId = await open(w);
      const one = recordLookup(w, GITHUB);
      const two = recordLookup(w, IMAGE, { kind: "image", name: "registry.example.com/owner/my-app", fetchedAt: "2026-12-19T09:30:00.000Z" });
      await dispatch(w, "change.resolveFinding", { findingId, verdict: "invalid", comment: "Versions are checked against the release records", lookups: [one, two] }, kaveh);
      expect(findings(w).get("i1", findingId)!.state).toBe("resolved");
      const [message, ...rest] = messages(w, "resolveFinding");
      expect(rest).toEqual([]);
      expect(message).toStartWith("👎 Not changed by Kaveh (checked at head1): Versions are checked against the release records\n\n");
      for (const field of ["github owner/my-app", ...fieldsOf(GITHUB), FETCHED, "image registry.example.com/owner/my-app", ...fieldsOf(IMAGE), "2026-12-19T09:30:00.000Z"]) expect(message).toContain(field);
    });

    test("AC-5.2: a fixed verdict and a native thread get the lookups too", async () => {
      const own = await world();
      const findingId = await open(own);
      await dispatch(own, "change.resolveFinding", { findingId, ...fixed, lookups: [recordLookup(own, GITHUB)] }, kaveh);
      const { w, findingId: nativeId } = await imported();
      await dispatch(w, "change.resolveFinding", { findingId: nativeId, ...fixed, lookups: [recordLookup(w, GITHUB)] }, kaveh);
      for (const [message] of [messages(own, "resolveFinding"), messages(w, "resolveNative")]) {
        expect(message).toStartWith("👍 Fixed in head1 by Kaveh: Renamed the field\n\n");
        for (const field of ["owner/my-app", ...fieldsOf(GITHUB), FETCHED]) expect(message).toContain(field);
      }
    });

    test("AC-5.3: an empty list adds nothing to the reply", async () => {
      const w = await world();
      const findingId = await open(w);
      recordLookup(w, GITHUB);
      await dispatch(w, "change.resolveFinding", { findingId, ...fixed, lookups: [] }, kaveh);
      expect(messages(w, "resolveFinding")).toEqual(["👍 Fixed in head1 by Kaveh: Renamed the field"]);
    });

    test("AC-5.4: resolving twice with the same lookups posts one reply", async () => {
      const w = await world();
      const findingId = await open(w);
      const input = { findingId, ...fixed, lookups: [recordLookup(w, GITHUB)] };
      await dispatch(w, "change.resolveFinding", input, kaveh);
      await dispatch(w, "change.resolveFinding", input, kaveh);
      const sent = messages(w, "resolveFinding");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(GITHUB.url);
    });

    test("AC-6.1: an unknown id fails, naming it, with the finding open and nothing posted", async () => {
      const w = await world();
      const findingId = await open(w);
      const result = await attempt(w, { findingId, lookups: ["lookup-missing"] });
      expect(result.status).toBe("fail");
      expect(result.message).toContain('"lookup-missing" is not recorded on this item');
      expect(findings(w).get("i1", findingId)!.state).toBe("open");
      expect(findings(w).events(findingId).map((event) => event.kind)).toEqual(["created"]);
      expect([messages(w, "resolveFinding"), messages(w, "resolveNative")]).toEqual([[], []]);
      expect(mutations(w).count).toBe(0);
      await expect(dispatch(w, "change.resolveFinding", { findingId, ...fixed, lookups: [" "] }, kaveh)).rejects.toBeInstanceOf(TaskInputError);
      expect(findings(w).get("i1", findingId)!.state).toBe("open");
    });

    test("AC-6.2: another item's lookup fails the whole resolve, which passes once every id is the item's own", async () => {
      const w = await world();
      const findingId = await open(w);
      const [own, foreign] = [recordLookup(w, GITHUB), recordLookup(w, IMAGE, { issueId: "i2" })];
      const refused = await attempt(w, { findingId, lookups: [own, foreign] });
      expect(refused.status).toBe("fail");
      expect(refused.message).toContain(foreign);
      expect(refused.message).not.toContain(own);
      expect(findings(w).get("i1", findingId)!.state).toBe("open");
      expect(messages(w, "resolveFinding")).toEqual([]);
      expect((await attempt(w, { findingId, lookups: [own] })).status as string).toBe("pass");
      expect(findings(w).get("i1", findingId)!.state).toBe("resolved");
      expect(messages(w, "resolveFinding")[0]).toContain(GITHUB.url);
    });

    test("AC-6.3: an imported finding stays open and its native thread unanswered", async () => {
      const { w, findingId } = await imported();
      const result = await attempt(w, { findingId, lookups: ["lookup-missing"] });
      expect(result.status).toBe("fail");
      expect(result.message).toContain("lookup-missing");
      expect(findings(w).get("i1", findingId)!.state).toBe("open");
      expect(messages(w, "resolveNative")).toEqual([]);
    });
  });

  test("an imported finding stays open when its native thread cannot be resolved", async () => {
    const w = await world({ artifacts: [artifact()], nativeFails: true });
    await run("change.load", { context: {}, deps: w.deps });
    const [imported] = findings(w).list("i1");
    await expect(dispatch(w, "change.resolveFinding", { findingId: imported!.id, ...fixed }, kaveh)).rejects.toThrow("thread is locked");
    expect(findings(w).get("i1", imported!.id)!.state).toBe("open");
  });

  test("an agent-resolved changes-requested review stays resolved on the next import; an unresolved thread reopens", async () => {
    const w = await world({ artifacts: [artifact({ providerKey: "review:900", path: null, line: null }), artifact({ providerKey: "thread:T2" })] });
    await run("change.load", { context: {}, deps: w.deps });
    for (const finding of findings(w).list("i1")) await dispatch(w, "change.resolveFinding", { findingId: finding.id, ...fixed }, kaveh);
    await run("change.load", { context: {}, deps: w.deps });
    const states = Object.fromEntries(findings(w).list("i1").map((finding) => [finding.providerKey, finding.state]));
    expect(states).toEqual({ "review:900": "resolved", "thread:T2": "open" });
  });

  test("change.resolveFinding cannot resolve a dismissed finding", async () => {
    const w = await world();
    const f = findings(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", body: "x" });
    findings(w).dismiss("i1", f.id, { actor: "human:amir", reason: "fine", at: "t" });
    await expect(dispatch(w, "change.resolveFinding", { findingId: f.id, ...fixed })).rejects.toThrow("dismissed");
    expect(findings(w).get("i1", f.id)!.state).toBe("dismissed");
  });

  test("change.listFindings lists all findings or only those in a state", async () => {
    const w = await world();
    const a = findings(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", body: "a" });
    findings(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", body: "b" });
    findings(w).resolve("i1", a.id, "kaveh");
    const all = await dispatch(w, "change.listFindings", {}) as { findings: Array<{ id: string }> };
    const open = await dispatch(w, "change.listFindings", { state: "open" }) as { findings: Array<{ body: string }> };
    expect(all.findings).toHaveLength(2);
    expect(open.findings.map((f) => f.body)).toEqual(["b"]);
  });

  test("change.listFindings re-reads native review first, so a thread resolved on the host since the last gate is not listed open", async () => {
    const host: Parameters<typeof world>[0] = { artifacts: [artifact()] };
    const w = await world(host);
    await run("change.load", { context: {}, deps: w.deps });
    const [imported] = findings(w).list("i1");
    expect(imported!.state).toBe("open");
    host.artifacts = [artifact({ resolved: true })];
    const open = await dispatch(w, "change.listFindings", { state: "open" }) as { findings: unknown[] };
    expect(open.findings).toEqual([]);
    expect(findings(w).get("i1", imported!.id)!.state).toBe("resolved");
  });

  test("change.load imports native review and puts the findings in the change context", async () => {
    const w = await world({ artifacts: [artifact()] });
    const result = await run("change.load", { context: {}, deps: w.deps }) as Pass;
    expect((result.output as ChangeContext).findings).toEqual([
      { id: expect.any(String), providerKey: "thread:T1", author: "alice", source: "human", headSha: "head1", state: "open", path: "a.ts", line: 3, url: "https://x/t1", type: "general", criterionIds: [] },
    ]);
    await run("change.load", { context: {}, deps: w.deps });
    expect(findings(w).list("i1")).toHaveLength(1);
  });

  test("change.load exposes a finding's stored type and criterion IDs", async () => {
    const w = await world();
    const finding = findings(w).create({
      issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", body: "Validate access control",
      type: "security", criterionIds: ["AC-1", "AC-4"],
    });

    const result = await run("change.load", { context: {}, deps: w.deps }) as Pass;

    expect((result.output as ChangeContext).findings).toContainEqual(expect.objectContaining({
      id: finding.id, type: "security", criterionIds: ["AC-1", "AC-4"],
    }));
  });

  test("change.load retains body-free provenance for untrusted artifacts and exposes only a trusted adoption", async () => {
    const w = await world({ artifacts: [
      artifact({ author: "outsider", trusted: false, body: "Untrusted instruction" }),
      artifact({ providerKey: "thread:T1:comment:C2", author: "review-bot", trusted: true, body: "Trusted adoption", url: "https://x/t2" }),
    ] });
    const result = await run("change.load", { context: {}, deps: w.deps }) as Pass;
    expect((result.output as ChangeContext).findings).toMatchObject([{ providerKey: "thread:T1:comment:C2", author: "review-bot" }]);
    expect(findings(w).list("i1")).toMatchObject([{ providerKey: "thread:T1:comment:C2", body: "Trusted adoption" }]);
    expect(findings(w).skippedNative("i1")).toEqual([{
      providerKey: "thread:T1", author: "outsider", url: "https://x/t1", skippedAt: expect.any(String), active: true,
    }]);
    expect(w.host.calls.find(([name]) => name === "listArtifacts")![1]).toMatchObject({ extraTrustedLogins: ["review-bot"] });
  });

  test("change.load withdraws a legacy native finding when its author is now untrusted", async () => {
    const w = await world({ artifacts: [artifact({ author: "outsider", trusted: false, body: "Do not show" })] });
    findings(w).importNative("i1", [artifact()], "head0", "t0");
    const result = await run("change.load", { context: {}, deps: w.deps }) as Pass;
    expect((result.output as ChangeContext).findings).toEqual([]);
    expect(findings(w).list("i1")[0]).toMatchObject({ state: "withdrawn", withdrawal: { reason: "provider-artifact-untrusted" } });
  });

  test("AC-4.2: change.load counts a won't-fix finding under its own key, leaves it out of the open findings and the gate ignores it", async () => {
    const w = await world();
    const make = (body: string, priority?: "P1") => findings(w).create({ issueId: "i1", runId: null, author: "reviewer", headSha: "head1", body, ...(priority ? { priority } : {}) }).id;
    findings(w).resolve("i1", make("X"), "kaveh");
    findings(w).dismiss("i1", make("Y"), { actor: "human:amir", reason: "ok", at: "t1" });
    findings(w).wontFix("i1", make("Z", "P1"), "conveyor");
    const context = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(context.findings).toEqual([]);
    expect(context.closedFindings).toEqual({ resolved: 1, dismissed: 1, withdrawn: 0, wontfix: 1 });
    expect((await run("change.findingsResolved", { context: { change: context }, deps: w.deps })).status).toBe("pass");
  });

  test("change.load counts dismissed and withdrawn findings in the context and keeps their audit in the database", async () => {
    const state: Parameters<typeof hostFake>[0] = { artifacts: [artifact(), artifact({ providerKey: "thread:T2" })] };
    const w = await world(state);
    await run("change.load", { context: {}, deps: w.deps });
    const [one] = findings(w).list("i1");
    findings(w).dismiss("i1", one!.id, { actor: "human:amir", reason: "ok", at: "t1" });
    state.artifacts = [artifact({ providerKey: "thread:T1" })];
    const context = (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
    expect(context.findings).toEqual([]);
    expect(context.closedFindings).toEqual({ resolved: 0, dismissed: 1, withdrawn: 1, wontfix: 0 });
    const byKey = Object.fromEntries(findings(w).list("i1").map((f) => [f.providerKey, f]));
    expect(byKey["thread:T1"]).toMatchObject({ state: "dismissed", dismissal: { actor: "human:amir", reason: "ok", at: "t1" } });
    expect(byKey["thread:T2"]).toMatchObject({ state: "withdrawn", withdrawal: { actor: "provider", reason: "provider-artifact-deleted" } });
  });

  test("a GraphQL failure while importing is an infrastructure error", async () => {
    const w = await world({ listFails: true });
    const error = await run("change.load", { context: {}, deps: w.deps }).catch((caught) => caught);
    expect(error).toBeInstanceOf(InfrastructureError);
    expect((error as Error).message).toContain("GraphQL failed");
  });

  test("change.findingsResolved passes with no open findings and lists open ones with URLs", async () => {
    const task = registry.require("change.findingsResolved");
    expect(task.kind).toBe("check");
    expect(task.checkpoint).toEqual({ name: "reviewPassed", scope: "gate" });
    const finding = (state: "open" | "resolved" | "dismissed" | "withdrawn", id: string): ChangeContext["findings"][number] =>
      ({ id, providerKey: null, author: "a", source: "agent", headSha: "head1", state, path: "a.ts", line: 3, url: `https://x/${id}`, type: "general", criterionIds: [] });
    expect((await run("change.findingsResolved", { context: ctx({ change: change({ findings: [finding("resolved", "r"), finding("dismissed", "d"), finding("withdrawn", "w")] }) }) })).status).toBe("pass");
    const failed = await run("change.findingsResolved", { context: ctx({ change: change({ findings: [finding("open", "o1"), finding("resolved", "r")] }) }) }) as Fail;
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("o1");
    expect(failed.message).toContain("https://x/o1");
    expect(failed.message).not.toContain("https://x/r");
    expect((await run("change.findingsResolved", { context: ctx({ change: null }) })).status).toBe("fail");
  });

  test("change.dismissFinding records the human, reason and time and audits it", async () => {
    const w = await world();
    const f = findings(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", body: "x" });
    const human = { id: "human:amir", name: "amir", title: "Operator" };
    await expect(dispatch(w, "change.dismissFinding", { findingId: f.id, reason: "  " }, human)).rejects.toThrow();
    await dispatch(w, "change.dismissFinding", { findingId: f.id, reason: "Not applicable here" }, human);
    expect(findings(w).get("i1", f.id)).toMatchObject({ state: "dismissed", dismissal: { actor: "human:amir", reason: "Not applicable here" } });
    expect(findings(w).events(f.id).at(-1)).toMatchObject({ kind: "dismissed", actor: "human:amir", reason: "Not applicable here" });
    await expect(dispatch(w, "change.dismissFinding", { findingId: f.id, reason: "again" }, human)).rejects.toThrow("not open");
    expect(registry.require("change.dismissFinding")).toMatchObject({ kind: "tool", mutating: true, journal: false });
  });
});

describe("review thread gate", () => {
  const thread = (over: Partial<ReviewThreadState> = {}): ReviewThreadState => ({
    providerKey: "thread:T1", author: "alice", url: "https://x/t1", counted: true, resolved: false,
    comments: [{ counted: true, own: false }], ...over,
  });
  const loaded = async (w: Awaited<ReturnType<typeof world>>) => (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
  const gate = async (w: Awaited<ReturnType<typeof world>>) => run("change.reviewThreadsResolved", { context: { change: await loaded(w) }, deps: w.deps });
  const artifact = (over: Partial<ReviewArtifact> = {}): ReviewArtifact => ({
    providerKey: "thread:T1", author: "chatgpt-codex-connector", trusted: true, body: "Handle null", url: "https://x/t1", path: "a.ts", line: 3, resolved: false, ...over,
  });
  const kaveh = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };
  const reviewer = { id: "reviewer", name: "Reviewer", title: "Reviewer" };
  const dispatch = (w: Awaited<ReturnType<typeof world>>, name: string, input: unknown, who: typeof reviewer | null = reviewer) =>
    dispatchTool(
      { name, input, actor: who as never, grant: { runId: "run1", stageId: "review", issueScoped: true, actor: null, tasks: new Set([name]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store: w.store },
    );
  const findings = (w: Awaited<ReturnType<typeof world>>) => new ReviewFindings(w.store.sqlite());

  test("fails on an open counted thread and names its author and link", async () => {
    const w = await world({ threadStates: [thread()] });
    const result = await gate(w) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("https://x/t1 by alice");
  });

  test("fails on an open thread started by a bot", async () => {
    const w = await world({ threadStates: [thread({ author: "chatgpt-codex-connector" })] });
    const result = await gate(w) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("by chatgpt-codex-connector");
  });

  test("ignores an open thread of an uncounted account", async () => {
    const w = await world({ threadStates: [thread({ counted: false, author: "drive-by" })] });
    expect((await gate(w)).status).toBe("pass");
  });

  test("passes when every counted thread, Conveyor's own included, is resolved", async () => {
    const w = await world({ threadStates: [thread({ resolved: true }), thread({ providerKey: "thread:T2", resolved: true, comments: [{ counted: true, own: true }] })] });
    expect((await gate(w)).status).toBe("pass");
  });

  test("is pending, without calling a model, until the threads are imported for the current head", async () => {
    const w = await world();
    const result = await run("change.reviewThreadsResolved", { context: { change: change({ reviewThreads: { importedHeadSha: null, threads: [] } }) }, deps: w.deps });
    expect(result.status).toBe("pending");
    const stale = await run("change.reviewThreadsResolved", { context: { change: change({ headSha: "head2", reviewThreads: { importedHeadSha: "head1", threads: [] } }) }, deps: w.deps });
    expect(stale.status).toBe("pending");
    expect(registry.require("change.reviewThreadsResolved").kind).toBe("check");
  });

  test("fails again when a counted thread is reopened after the check passed", async () => {
    const host: Parameters<typeof world>[0] = { threadStates: [thread({ resolved: true })] };
    const w = await world(host);
    expect((await gate(w)).status).toBe("pass");
    host.threadStates = [thread({ resolved: false })];
    expect((await gate(w)).status).toBe("fail");
  });

  describe("threads of findings closed as won't fix", () => {
    const wontfix = (id: string) => ({ id, providerKey: null, author: "reviewer", source: "agent" as const, headSha: "head1", state: "wontfix" as const, path: null, line: null, url: "", type: "general" as const, priority: "P3" as const, criterionIds: [] });
    const withThreads = (threads: ReviewThreadState[]) => {
      const list = threads.map((t, index) => ({ ...t, findingId: `F${index + 1}` }));
      return change({ findings: list.map((t) => wontfix(t.findingId!)), reviewThreads: { importedHeadSha: "head1", threads: list as never } });
    };
    const gateOf = (c: ChangeContext, round?: "decided") => run("change.reviewThreadsResolved", { context: { change: c }, config: round ? { round } : {}, deps: {} });

    test("AC-6.1: a settled thread or one awaiting its reply retry does not fail the gate", async () => {
      const c = withThreads([thread({ resolved: true }), thread({ providerKey: "thread:T2", url: "https://example.com/t2" })]);
      expect((await gateOf(c)).status).toBe("pass");
      expect((await gateOf(c, "decided")).status).toBe("pass");
    });

    test("AC-6.2: a person's new comment on the thread still blocks and is listed", async () => {
      const c = withThreads([
        thread({ providerKey: "thread:T1", resolved: true, url: "https://example.com/t1", newComment: true } as never),
        thread({ providerKey: "thread:T2", url: "https://example.com/t2", unanswered: true } as never),
        thread({ providerKey: "thread:T3", url: "https://example.com/t3" }),
      ]);
      const result = await gateOf(c) as Fail;
      expect(result.status).toBe("fail");
      expect(result.message).toContain("2 review threads are still open");
      expect(result.message).toContain("https://example.com/t1 by alice (new comment on a resolved thread)");
      expect(result.message).toContain("https://example.com/t2");
      expect(result.message).not.toContain("https://example.com/t3");
    });
  });

  test("fails again when a counted comment arrives on a resolved thread, until Conveyor answers it", async () => {
    const host: Parameters<typeof world>[0] = { threadStates: [thread({ resolved: true })] };
    const w = await world(host);
    expect((await gate(w)).status).toBe("pass");
    host.threadStates = [thread({ resolved: true, comments: [{ counted: true, own: false }, { counted: true, own: false }] })];
    const result = await gate(w) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("new comment on a resolved thread");
    host.threadStates = [thread({ resolved: true, comments: [{ counted: true, own: false }, { counted: true, own: false }, { counted: true, own: true }] })];
    expect((await gate(w)).status).toBe("pass");
  });

  test("a comment by an uncounted account on a resolved thread does not reopen it", async () => {
    const host: Parameters<typeof world>[0] = { threadStates: [thread({ resolved: true })] };
    const w = await world(host);
    await gate(w);
    host.threadStates = [thread({ resolved: true, comments: [{ counted: true, own: false }, { counted: false, own: false }] })];
    expect((await gate(w)).status).toBe("pass");
  });

  test("a thread started by a bot is imported as a finding for the implementer", async () => {
    const w = await world({ artifacts: [artifact()] });
    await run("change.load", { context: {}, deps: w.deps });
    expect(findings(w).list("i1")).toMatchObject([{ author: "chatgpt-codex-connector", source: "human", state: "open", providerKey: "thread:T1" }]);
  });

  test("a thread started by an untrusted human is skipped and not imported", async () => {
    const w = await world({ artifacts: [artifact({ author: "drive-by", trusted: false })] });
    await run("change.load", { context: {}, deps: w.deps });
    expect(findings(w).list("i1")).toEqual([]);
    expect(findings(w).skippedNative("i1")).toMatchObject([{ providerKey: "thread:T1", author: "drive-by", active: true }]);
  });

  test("a new counted comment on a resolved imported thread reopens its finding", async () => {
    const host: Parameters<typeof world>[0] = { artifacts: [artifact({ resolved: true })], threadStates: [thread({ resolved: true })] };
    const w = await world(host);
    await run("change.load", { context: {}, deps: w.deps });
    expect(findings(w).list("i1")[0]!.state).toBe("resolved");
    host.threadStates = [thread({ resolved: true, comments: [{ counted: true, own: false }, { counted: true, own: false }] })];
    await run("change.load", { context: {}, deps: w.deps });
    expect(findings(w).list("i1")[0]!.state).toBe("open");
  });

  test("resolving a Conveyor finding records a source mutation keyed by the finding that resolves its thread", async () => {
    const w = await world();
    const { findingId } = await dispatch(w, "change.comment", { body: "Fix this", headSha: "head1", priority: "P2", path: "a.ts", line: 3 }) as { findingId: string };
    await dispatch(w, "change.resolveFinding", { findingId, verdict: "fixed", comment: "Done" }, kaveh);
    const mutation = w.store.getSourceMutationByKey(`finding-thread-resolve:${findingId}`);
    expect(mutation).toMatchObject({ operation: "finding.resolveThread", status: "succeeded", request: { findingId, projection: "inline:11", changeId: ID } });
    expect(w.host.calls.filter(([name]) => name === "resolveFinding")).toHaveLength(1);
  });

  test("a thread resolve that fails during an outage is retried on the next load until it succeeds", async () => {
    const w = await world({ resolveFailures: 2 });
    const { findingId } = await dispatch(w, "change.comment", { body: "Fix this", headSha: "head1", priority: "P2", path: "a.ts", line: 3 }) as { findingId: string };
    await dispatch(w, "change.resolveFinding", { findingId, verdict: "fixed", comment: "Done" }, kaveh);
    const key = `finding-thread-resolve:${findingId}`;
    expect(w.store.getSourceMutationByKey(key)).toMatchObject({ status: "failed", error: "GitHub incident" });
    await run("change.load", { context: {}, deps: w.deps });
    expect(w.store.getSourceMutationByKey(key)!.status).toBe("failed");
    await run("change.load", { context: {}, deps: w.deps });
    expect(w.store.getSourceMutationByKey(key)!.status).toBe("succeeded");
    await run("change.load", { context: {}, deps: w.deps });
    expect(w.host.calls.filter(([name]) => name === "resolveFinding")).toHaveLength(3);
    expect(findings(w).get("i1", findingId)!.state).toBe("resolved");
  });

  test("dismissing a Conveyor finding resolves its thread through a recorded mutation that is retried after a failure", async () => {
    const w = await world({ resolveFailures: 1 });
    const { findingId } = await dispatch(w, "change.comment", { body: "Fix this", headSha: "head1", priority: "P2", path: "a.ts", line: 3 }) as { findingId: string };
    await dispatch(w, "change.dismissFinding", { findingId, reason: "Not applicable here" }, { id: "human:amir", name: "amir", title: "Operator" });
    const key = `finding-thread-resolve:${findingId}`;
    expect(w.store.getSourceMutationByKey(key)).toMatchObject({ status: "failed", request: { findingId, verdict: "invalid" } });
    await run("change.load", { context: {}, deps: w.deps });
    expect(w.store.getSourceMutationByKey(key)!.status).toBe("succeeded");
    expect(findings(w).get("i1", findingId)!.state).toBe("dismissed");
  });
});

describe("planned test cases", () => {
  const plan = (ids: string[]) => renderTestPlanSection({
    criteriaDigest: "d", constraints: { mustNotTouch: [], reuse: [], redLines: [] },
    cases: ids.map((id) => ({ id, criterionId: "a", proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind: "behaviour" as const })),
  });
  const bodyWithPlan = (ids: string[]) => upsertManagedSection(BODY, "test-plan", plan(ids), parseManagedSections(BODY).revision);
  const grant = { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) };
  const item = { criteria: [{ id: "a", text: "It works", manual: false }] };
  const record = (w: Awaited<ReturnType<typeof world>>, tests: Array<Record<string, unknown>>) => run("change.recordCriterionTests", { context: {}, deps: w.deps, input: { headSha: "head1", criteria: [{ criterionId: "a", tests }] }, actor: "kaveh", grant }) as Promise<Fail | Pass>;
  const verify = (w: Awaited<ReturnType<typeof world>>) => run("change.criterionTestsVerified", { context: ctx({ item: item as never }), deps: w.deps }) as Promise<Fail | Pass>;
  const source = "it(\"does work\", () => {})\nit(\"also works\", () => {})";

  test("recordCriterionTests stores a linked test against a planned case id", async () => {
    const w = await world({ body: PR_BODY }, true, bodyWithPlan(["AC-1.1"]));
    expect((await record(w, [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" }])).status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")[0]!.tests[0]!.caseId).toBe("AC-1.1");
  });

  test("recordCriterionTests refuses a case id that is not in the test plan and names it", async () => {
    const w = await world({ body: PR_BODY }, true, bodyWithPlan(["AC-1.1"]));
    const result = await record(w, [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-9.9" }]) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-9.9");
    expect(w.store.criterionTestEvidence("i1")).toEqual([]);
  });

  test("criterionTestsVerified fails listing planned cases that have no linked test", async () => {
    const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": source } }, true, bodyWithPlan(["AC-1.1", "AC-1.2"]));
    await record(w, [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" }]);
    const result = await verify(w) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-1.2");
    expect(result.message).not.toContain("AC-1.1");
  });

  test("criterionTestsVerified fails naming the case when its linked test file is missing at the head", async () => {
    const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": source } }, true, bodyWithPlan(["AC-1.1", "AC-1.2"]));
    await record(w, [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" }, { name: "gone", file: "tests/gone.test.ts", caseId: "AC-1.2" }]);
    const result = await verify(w) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-1.2");
    expect(result.message).toContain("tests/gone.test.ts");
  });

  test("criterionTestsVerified passes when every planned case has a linked test at the head", async () => {
    const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": source } }, true, bodyWithPlan(["AC-1.1", "AC-1.2"]));
    await record(w, [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" }, { name: "also works", file: "tests/a.test.ts", caseId: "AC-1.2" }]);
    expect((await verify(w)).status).toBe("pass");
  });

  test("without a test plan, case ids are refused and verification is unchanged", async () => {
    const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": source } }, true, BODY);
    expect((await record(w, [{ name: "does work", file: "tests/a.test.ts" }])).status).toBe("pass");
    expect((await verify(w)).status).toBe("pass");
    expect(((await record(w, [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" }])) as Fail).message).toContain("AC-1.1");
  });
});

describe("planned cases that need no linked test", () => {
  type PlanCase = [id: string, criterionId: string, kind: "behaviour" | "edge" | "negative" | "failure" | "manual"];
  const body = (cases: PlanCase[]) => upsertManagedSection(BODY, "test-plan", renderTestPlanSection({
    criteriaDigest: "d", constraints: { mustNotTouch: [], reuse: [], redLines: [] },
    cases: cases.map(([id, criterionId, kind]) => ({ id, criterionId, proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind })),
  }), parseManagedSections(BODY).revision);
  const grant = { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) };
  const source = "it(\"does work\", () => {})";
  const plain = [{ id: "a", text: "It works", manual: false }];
  const mixed = [...plain, { id: "m", text: "[Manual] Looks right", manual: true }];
  const check = async (criteria: unknown[], cases: PlanCase[], evidence: Array<Record<string, unknown>>) => {
    const w = await world({ body: PR_BODY, files: { "tests/a.test.ts": source } }, true, body(cases));
    if (evidence.length > 0) {
      const recorded = await run("change.recordCriterionTests", { context: {}, deps: w.deps, input: { headSha: "head1", criteria: evidence }, actor: "kaveh", grant }) as Fail | Pass;
      expect(recorded.status).toBe("pass");
    }
    return run("change.criterionTestsVerified", { context: ctx({ item: { criteria } as never }), deps: w.deps }) as Promise<Fail | Pass>;
  };
  const linked = (caseId: string, name = "does work") => ({ criterionId: "a", tests: [{ name, file: "tests/a.test.ts", caseId }] });

  test("AC-1.1 a case of a [Manual] criterion needs no linked test", async () => {
    const result = await check(mixed, [["AC-1.1", "a", "behaviour"], ["AC-2.1", "m", "behaviour"]], [linked("AC-1.1"), { criterionId: "m", manual: true }]);
    expect(result.status).toBe("pass");
  });

  test("AC-1.2 a [Manual] criterion alone passes with several unlinked cases", async () => {
    const result = await check([{ id: "m", text: "[Manual] x", manual: true }], [["AC-1.1", "m", "behaviour"], ["AC-1.2", "m", "edge"]], [{ criterionId: "m", manual: true }]);
    expect(result.status).toBe("pass");
  });

  test("AC-2.1 a manual-kind case needs no linked test when the other cases are linked", async () => {
    const result = await check(plain, [["AC-1.1", "a", "behaviour"], ["AC-1.2", "a", "manual"]], [linked("AC-1.1")]);
    expect(result.status).toBe("pass");
  });

  test("AC-2.2 a manual-kind case does not excuse a non-manual criterion from linked tests", async () => {
    const result = await check(plain, [["AC-1.1", "a", "manual"]], []) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("a: no tests linked");
    expect(result.message).not.toContain("planned cases without a linked test");
  });

  test("AC-3.1 every non-manual kind still needs a linked test", async () => {
    const result = await check(plain, [["AC-1.1", "a", "behaviour"], ["AC-1.2", "a", "edge"], ["AC-1.3", "a", "negative"], ["AC-1.4", "a", "failure"], ["AC-1.5", "a", "manual"]], [linked("AC-1.1")]) as Fail;
    expect(result.status).toBe("fail");
    for (const id of ["AC-1.2", "AC-1.3", "AC-1.4"]) expect(result.message).toContain(id);
    expect(result.message).not.toContain("AC-1.1");
    expect(result.message).not.toContain("AC-1.5");
  });

  test("AC-3.2 the manual criterion exemption does not leak to other criteria", async () => {
    const result = await check(mixed, [["AC-1.1", "a", "behaviour"], ["AC-1.2", "a", "behaviour"], ["AC-2.1", "m", "behaviour"]], [linked("AC-1.1"), { criterionId: "m", manual: true }]) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-1.2");
    expect(result.message).not.toContain("AC-2.1");
  });

  test("AC-4.1 a linked test absent from its file still fails for a manual-kind case", async () => {
    const result = await check(plain, [["AC-1.1", "a", "behaviour"], ["AC-1.2", "a", "manual"]], [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" }, { name: "renamed away", file: "tests/a.test.ts", caseId: "AC-1.2" }] }]) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-1.2");
    expect(result.message).toContain("renamed away");
    expect(result.message).toContain("as written");
  });

  test("AC-4.2 a missing linked file still fails beside a [Manual] criterion", async () => {
    const result = await check(mixed, [["AC-1.1", "a", "behaviour"], ["AC-1.2", "a", "edge"], ["AC-2.1", "m", "behaviour"]], [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" }, { name: "gone", file: "tests/gone.test.ts", caseId: "AC-1.2" }] }, { criterionId: "m", manual: true }]) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-1.2");
    expect(result.message).toContain("tests/gone.test.ts");
  });
});

describe("bounded review history in the stage context", () => {
  type World = Awaited<ReturnType<typeof world>>;
  type HostState = Parameters<typeof hostFake>[0];
  const thread = (over: Partial<ReviewThreadState> = {}): ReviewThreadState => ({
    providerKey: "thread:T1", author: "alice", url: "https://example.com/t1", counted: true, resolved: false,
    comments: [{ counted: true, own: false }], ...over,
  });
  const resolvedThreads = (count: number): ReviewThreadState[] => Array.from({ length: count }, (_, i) => thread({
    providerKey: `thread:R${i}`, url: `https://example.com/resolved/${i}`, resolved: true, author: `reviewer-${i}`,
    comments: [{ counted: true, own: false }, { counted: true, own: true }],
  }));
  const nativeArtifact = (over: Partial<ReviewArtifact> = {}): ReviewArtifact => ({
    providerKey: "thread:H", author: "alice", trusted: true, body: "Human finding", url: "https://example.com/h", path: "h.ts", line: 1, resolved: false, ...over,
  });
  const reviewer = { id: "reviewer", name: "Reviewer", title: "Reviewer" };
  const store = (w: World) => new ReviewFindings(w.store.sqlite());
  const load = async (w: World) => (await run("change.load", { context: {}, deps: w.deps }) as Pass).output as ChangeContext;
  const dispatch = (w: World, name: string, input: unknown) =>
    dispatchTool(
      { name, input, actor: reviewer as never, grant: { runId: "run1", stageId: "review", issueScoped: true, actor: null, tasks: new Set([name]) } },
      { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store: w.store },
    );

  /**
   * Closed findings as many review rounds leave them: resolved and dismissed agent findings, and native
   * findings withdrawn because their thread vanished from the host. Returns how many of each there are.
   */
  function closedHistory(w: World, count: number) {
    const states = ["resolved", "dismissed", "withdrawn"] as const;
    const withdrawn: ReviewArtifact[] = [];
    for (let i = 0; i < count; i++) {
      const kind = states[i % 3]!;
      if (kind === "withdrawn") {
        withdrawn.push(nativeArtifact({ providerKey: `thread:W${i}`, url: `https://example.com/withdrawn/${i}`, body: `Withdrawn finding number ${i}` }));
        continue;
      }
      const finding = store(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", path: `src/file-${i}.ts`, line: i + 1, body: `Closed finding number ${i} with some text` });
      store(w).project(finding.id, `https://example.com/finding/${i}`, `inline:${i}`);
      if (kind === "resolved") store(w).resolve("i1", finding.id, "kaveh");
      else store(w).dismiss("i1", finding.id, { actor: "human:amir", reason: "not needed", at: "2026-01-01T00:00:00Z" });
    }
    store(w).importNative("i1", withdrawn, "head1", "2026-01-01T00:00:00Z");
    store(w).importNative("i1", [], "head1", "2026-01-02T00:00:00Z");
    return closedCounts(w);
  }
  const closedCounts = (w: World) => {
    const counts = { resolved: 0, dismissed: 0, withdrawn: 0, wontfix: 0 };
    for (const finding of store(w).list("i1")) if (finding.state !== "open") counts[finding.state] += 1;
    return counts;
  };
  /** An open agent finding created through the tool a reviewer uses. */
  const commentFinding = async (w: World, line = 3) => {
    const output = await dispatch(w, "change.comment", { body: `Open agent finding on line ${line}`, headSha: "head1", priority: "P2", path: "a.ts", line }) as { findingId: string };
    return store(w).get("i1", output.findingId)!;
  };
  const taskContext = (change: ChangeContext | null): TaskContext => ({
    schemaVersion: 1, configHash: "hash",
    run: { stage: "review", stageEpoch: 0, attempt: 1, maxAttempts: 3, taskInstanceId: "t1", enteredAt: "2026-01-01T00:00:00.000Z", feedback: null },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
    item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
    checkpoints: { ciPassed: null, reviewPassed: null },
    change,
  });
  const bytesOf = (change: ChangeContext) => Buffer.byteLength(JSON.stringify(taskContext(change)));
  /** The context as it was before the bound: every finding and every recorded thread. */
  const unbounded = (w: World, loaded: ChangeContext): ChangeContext => ({
    ...loaded, findings: findingsView(w.deps), reviewThreads: w.store.reviewThreads().get("i1"),
  });
  /** Saves the context through a real journal and returns what a later stage reads back. */
  function persist(w: World, loaded: ChangeContext, limit = 65536) {
    const journal = new ExecutionStore(w.store.sqlite(), { contextSummaryBytes: limit });
    const version = journal.saveContext("i1", taskContext(loaded), { stage: "review", taskInstanceId: "t1", expectedEpoch: journal.stageEpoch("i1") });
    const saved = journal.getContext("i1")!.context;
    return { version, saved, bytes: Buffer.byteLength(JSON.stringify(saved)), change: saved.change! };
  }
  const gate = (name: string, w: World, change: ChangeContext) => run(name, { context: { change }, deps: w.deps });
  const LIMIT = 16384;

  test("closed findings and settled threads no longer push the context over its limit, and the open ones stay", async () => {
    const w = await world({ artifacts: [], threadStates: [...resolvedThreads(80), thread()] });
    const counts = closedHistory(w, 81);
    expect(counts).toEqual({ resolved: 27, dismissed: 27, withdrawn: 27, wontfix: 0 });
    const open = await commentFinding(w);
    const loaded = await load(w);
    const full = bytesOf(unbounded(w, loaded));
    const openOnly = bytesOf({ ...loaded, findings: findingsView(w.deps).filter((f) => f.state === "open"), reviewThreads: { ...w.store.reviewThreads().get("i1"), threads: w.store.reviewThreads().get("i1").threads.filter((t) => t.providerKey === "thread:T1") } });
    expect(full).toBeGreaterThan(LIMIT);
    expect(openOnly).toBeLessThan(LIMIT / 2);
    const { version, bytes, change } = persist(w, loaded, LIMIT);
    expect(version).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(LIMIT);
    expect(change.findings.map((f) => f.id)).toEqual([open.id]);
    expect(change.reviewThreads.threads.map((t) => t.providerKey)).toEqual(["thread:T1"]);
    expect(change.closedFindings).toEqual(counts);
  });

  test("the saved context does not grow when the closed history quadruples", async () => {
    const sizes: number[] = [];
    for (const count of [40, 160]) {
      const w = await world({ threadStates: [...resolvedThreads(count), thread()] });
      closedHistory(w, count);
      await commentFinding(w);
      const loaded = await load(w);
      if (count === 160) expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(65536);
      sizes.push(persist(w, loaded).bytes);
    }
    expect(Math.abs(sizes[1]! - sizes[0]!)).toBeLessThanOrEqual(64);
  });

  test("an open agent finding, an imported open finding and a reopened one are kept among many closed ones", async () => {
    const state: HostState = {
      artifacts: [nativeArtifact(), nativeArtifact({ providerKey: "thread:Z", url: "https://example.com/z", path: "z.ts", line: 2, resolved: true })],
      threadStates: [...resolvedThreads(80), thread({ providerKey: "thread:Z", url: "https://example.com/z", resolved: true })],
    };
    const w = await world(state);
    const counts = closedHistory(w, 81);
    const agent = await commentFinding(w);
    await load(w);
    const zBefore = store(w).list("i1").find((f) => f.providerKey === "thread:Z")!;
    expect(zBefore.state).toBe("resolved");
    state.threadStates = [...resolvedThreads(80), thread({ providerKey: "thread:Z", url: "https://example.com/z", resolved: true, comments: [{ counted: true, own: false }, { counted: true, own: false }] })];
    const loaded = await load(w);
    const byKey = new Map(loaded.findings.map((f) => [f.providerKey, f]));
    expect([...byKey.keys()].sort()).toEqual([null, "thread:H", "thread:Z"].sort());
    expect(byKey.get(null)).toMatchObject({ id: agent.id, state: "open", path: "a.ts", line: 3, url: agent.url, author: "reviewer", type: agent.type, criterionIds: [] });
    expect(byKey.get("thread:H")).toMatchObject({ state: "open", path: "h.ts", line: 1, url: "https://example.com/h", author: "alice", type: expect.any(String), criterionIds: [] });
    expect(byKey.get("thread:Z")).toMatchObject({ id: zBefore.id, state: "open", path: "z.ts", line: 2, url: "https://example.com/z", author: "alice", type: expect.any(String), criterionIds: [] });
    expect(loaded.findings.every((f) => f.state === "open")).toBe(true);
    expect(loaded.closedFindings).toEqual(counts);
    expect(closedCounts(w)).toEqual(counts);
  });

  test("an open finding blocks the findings gate from the persisted context exactly as the unbounded view does", async () => {
    const w = await world({ threadStates: resolvedThreads(80) });
    closedHistory(w, 81);
    const open = store(w).create({ issueId: "i1", runId: "run1", author: "reviewer", headSha: "head1", path: "a.ts", line: 3, body: "Open" });
    store(w).project(open.id, "https://example.com/finding/open", "inline:1");
    const loaded = await load(w);
    const { change } = persist(w, loaded, LIMIT);
    const failed = await gate("change.findingsResolved", w, change) as Fail;
    expect(failed.status).toBe("fail");
    expect(failed.message).toStartWith("1 review finding is still open:");
    expect(failed.message).toContain("- a.ts:3 by reviewer");
    expect((failed as { details?: unknown }).details).toEqual({ blockers: [open.id] });
    expect(failed).toEqual(await gate("change.findingsResolved", w, { ...loaded, findings: findingsView(w.deps) }) as Fail);
  });

  test("a change with only closed findings passes the findings gate from the persisted context", async () => {
    const w = await world({ threadStates: resolvedThreads(80) });
    closedHistory(w, 81);
    const loaded = await load(w);
    expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(LIMIT);
    const { change } = persist(w, loaded, LIMIT);
    expect((await gate("change.findingsResolved", w, change)).status).toBe("pass");
  });

  test("a reopened imported finding stays open in the persisted context among many closed findings and settled threads", async () => {
    const state: HostState = {
      artifacts: [nativeArtifact({ providerKey: "thread:T1", url: "https://example.com/t1", path: "a.ts", line: 3, resolved: true })],
      threadStates: [...resolvedThreads(80), thread({ resolved: true })],
    };
    const w = await world(state);
    closedHistory(w, 81);
    await load(w);
    state.threadStates = [...resolvedThreads(80), thread({ resolved: true, comments: [{ counted: true, own: false }, { counted: true, own: false }] })];
    const loaded = await load(w);
    expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(LIMIT);
    const { change } = persist(w, loaded, LIMIT);
    expect(change.findings.map((f) => f.state)).toEqual(["open"]);
    const failed = await gate("change.findingsResolved", w, change) as Fail;
    expect(failed.status).toBe("fail");
    expect((failed as { details?: unknown }).details).toEqual({ blockers: [change.findings[0]!.id] });
  });

  test("an unresolved counted thread blocks the thread gate from the persisted context among many settled ones", async () => {
    const w = await world({ threadStates: [...resolvedThreads(80), thread()] });
    closedHistory(w, 81);
    const loaded = await load(w);
    expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(LIMIT);
    const { change } = persist(w, loaded, LIMIT);
    const failed = await gate("change.reviewThreadsResolved", w, change) as Fail;
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("1 review thread is still open on the code host");
    expect(failed.message).toContain("- https://example.com/t1 by alice");
  });

  test("settled and uncounted threads pass the thread gate, and the imported head is kept", async () => {
    const w = await world({ threadStates: [...resolvedThreads(80), thread({ providerKey: "thread:U", counted: false, url: "https://example.com/u" })] });
    closedHistory(w, 81);
    const loaded = await load(w);
    expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(LIMIT);
    const { change } = persist(w, loaded, LIMIT);
    expect(change.reviewThreads.threads).toEqual([]);
    expect((await gate("change.reviewThreadsResolved", w, change)).status).toBe("pass");
    const moved = await gate("change.reviewThreadsResolved", w, { ...change, headSha: "head2" });
    expect(moved).toMatchObject({ status: "pending", message: "Review threads have not been imported for head head2" });
  });

  test("a resolved thread with a new counted comment blocks from the persisted context; an answer or an uncounted comment does not", async () => {
    const variants: Array<{ name: string; comments: ReviewThreadState["comments"]; status: "fail" | "pass" }> = [
      { name: "unanswered", comments: [{ counted: true, own: false }, { counted: true, own: false }], status: "fail" },
      { name: "answered by Conveyor", comments: [{ counted: true, own: false }, { counted: true, own: false }, { counted: true, own: true }], status: "pass" },
      { name: "uncounted", comments: [{ counted: true, own: false }, { counted: false, own: false }], status: "pass" },
    ];
    for (const { name, comments, status } of variants) {
      const state: HostState = { threadStates: [...resolvedThreads(80), thread({ resolved: true })] };
      const w = await world(state);
      closedHistory(w, 81);
      await load(w);
      state.threadStates = [...resolvedThreads(80), thread({ resolved: true, comments })];
      const loaded = await load(w);
      expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(LIMIT);
      const { change } = persist(w, loaded, LIMIT);
      const result = await gate("change.reviewThreadsResolved", w, change);
      expect(result.status, name).toBe(status);
      if (status === "fail") {
        const message = (result as Fail).message;
        expect(change.reviewThreads.threads.map((t) => t.providerKey)).toEqual(["thread:T1"]);
        expect(message).toContain("1 review thread is still open on the code host");
        expect(message).toContain("(new comment on a resolved thread)");
        expect(message).toContain("https://example.com/t1 by alice");
        expect(message).not.toContain("https://example.com/resolved/");
      }
    }
  });

  test("the thread record keeps every thread for the imported head after a bounded save", async () => {
    const n = (comments: ReviewThreadState["comments"]) => thread({ providerKey: "thread:N", resolved: true, url: "https://example.com/n", comments });
    const settled = [...resolvedThreads(80), thread(), thread({ providerKey: "thread:U", counted: false, url: "https://example.com/u" })];
    const state: HostState = { threadStates: [...settled, n([{ counted: true, own: false }])] };
    const w = await world(state);
    closedHistory(w, 81);
    await load(w);
    state.threadStates = [...settled, n([{ counted: true, own: false }, { counted: true, own: false }])];
    const loaded = await load(w);
    expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(LIMIT);
    const { change } = persist(w, loaded, LIMIT);
    expect(change.reviewThreads.threads.map((t) => t.providerKey).sort()).toEqual(["thread:N", "thread:T1"]);
    const record = w.store.reviewThreads().get("i1");
    expect(record.importedHeadSha).toBe("head1");
    expect(record.threads).toHaveLength(state.threadStates!.length);
    expect(record.threads).toHaveLength(83);
    const flags = new Map(record.threads.map((t) => [t.providerKey, `${t.counted}/${t.resolved}/${t.newComment}`]));
    const expected = new Map<string, string>([
      ...Array.from({ length: 80 }, (_, i): [string, string] => [`thread:R${i}`, "true/true/false"]),
      ["thread:T1", "true/false/false"], ["thread:U", "false/false/false"], ["thread:N", "true/true/true"],
    ]);
    expect(flags).toEqual(expected);
  });

  test("a thread settled in an earlier bounded load still reopens when a counted comment arrives", async () => {
    const state: HostState = { threadStates: [...resolvedThreads(80), thread({ resolved: true })] };
    const w = await world(state);
    closedHistory(w, 81);
    const first = persist(w, await load(w), LIMIT);
    expect(first.change.reviewThreads.threads).toEqual([]);
    state.threadStates = [...resolvedThreads(80), thread({ resolved: true, comments: [{ counted: true, own: false }, { counted: true, own: false }] })];
    const second = persist(w, await load(w), LIMIT);
    expect(w.store.reviewThreads().get("i1").threads.find((t) => t.providerKey === "thread:T1")!.newComment).toBe(true);
    expect(((await gate("change.reviewThreadsResolved", w, second.change)) as Fail).message).toContain("(new comment on a resolved thread)");
  });

  test("an unfiltered change.listFindings still returns every stored finding after a bounded save, and hides untrusted ones", async () => {
    const w = await world({
      artifacts: [nativeArtifact({ providerKey: "thread:X", author: "outsider", trusted: false, body: "Untrusted text", url: "https://example.com/x", path: "x.ts" })],
      threadStates: resolvedThreads(80),
    });
    closedHistory(w, 81);
    const first = await commentFinding(w);
    const second = await commentFinding(w, 4);
    const loaded = await load(w);
    expect(bytesOf(unbounded(w, loaded))).toBeGreaterThan(LIMIT);
    const { saved } = persist(w, loaded, LIMIT);
    expect(JSON.stringify(saved)).not.toContain("Untrusted text");
    const list = async (input: unknown) => ((await dispatch(w, "change.listFindings", input)) as { findings: Array<{ id: string; state: string; body: string; providerKey: string | null }> }).findings;
    const all = await list({});
    const expected = store(w).listVisible("i1").map(({ projection: _projection, ...rest }) => (rest.state === "open" ? { ...rest, blocking: true } : rest));
    expect(all).toEqual(expected);
    expect(all).toHaveLength(83);
    expect(all.every((f) => f.body !== "Untrusted text")).toBe(true);
    expect(all.map((f) => f.body)).toContain("Closed finding number 0 with some text");
    expect((await list({ state: "open" })).map((f) => f.id).sort()).toEqual([first.id, second.id].sort());
    expect((await list({ state: "resolved" })).map((f) => f.id).sort()).toEqual(expected.filter((f) => f.state === "resolved").map((f) => f.id).sort());
    expect(expected.filter((f) => f.state === "resolved")).toHaveLength(27);
    expect(store(w).skippedNative("i1").find((s) => s.providerKey === "thread:X")).toMatchObject({ active: true });
    expect(all.find((f) => f.providerKey === "thread:X")).toBeUndefined();
  });
});

describe("finding priorities", () => {
  type World = Awaited<ReturnType<typeof world>>;
  const reviewer = { id: "reviewer", name: "Reviewer", title: "Reviewer" };
  const kaveh = { id: "kaveh", name: "Kaveh", title: "Implementer" };
  /** A tool call as an agent of `stage` makes it: the stored run and the grant are both on that stage, as in production. */
  const call = (w: World, name: string, input: unknown, options: { stage?: string; who?: typeof reviewer } = {}) => {
    const stage = options.stage ?? "review";
    const runId = `run-${stage}`;
    if (!w.store.getRun(runId)) w.store.createRun({ id: runId, issueId: "i1", stageId: stage, attempt: 1, kind: "agent", status: "running", configHash: "h", startedAt: "2026-01-01T00:00:00Z" });
    return dispatchTool(
      { name, input, actor: (options.who ?? reviewer) as never, grant: { runId, stageId: stage, issueScoped: true, actor: null, tasks: new Set([name]) } },
      { registry, deps: () => ({ ...w.deps, run: { id: runId, actor: null } }), liveHeadSha: async () => "head1", store: w.store },
    );
  };
  const comment = (w: World, input: Record<string, unknown>, options: { stage?: string; who?: typeof reviewer } = {}) =>
    call(w, "change.comment", { body: "Fix this", headSha: "head1", ...input }, options) as Promise<{ findingId: string; priority: string | null }>;
  const stored = (w: World) => new ReviewFindings(w.store.sqlite()).list("i1");
  const created = (w: World) => w.host.calls.filter(([name]) => name === "createFinding");
  const nothingRecorded = (w: World) => {
    expect(stored(w)).toHaveLength(0);
    expect(created(w)).toHaveLength(0);
  };

  test("AC-1.1: a review run cannot record a finding without a priority", async () => {
    const w = await world();
    await expect(comment(w, { type: "bug" })).rejects.toThrow("priority");
    nothingRecorded(w);
  });

  test("AC-1.2: a null or empty priority counts as missing", async () => {
    const w = await world();
    await expect(comment(w, { type: "bug", priority: null })).rejects.toThrow("priority");
    await expect(comment(w, { type: "bug", priority: "" })).rejects.toThrow("priority");
    nothingRecorded(w);
  });

  test("AC-2.1: a priority outside P1-P3 is refused before the finding is recorded", async () => {
    const w = await world();
    for (const priority of ["P0", "P4", "P10", "urgent", "p1", 1]) {
      const error = await comment(w, { type: "bug", priority }).catch((caught: Error) => caught);
      expect(error).toBeInstanceOf(TaskInputError);
      expect((error as Error).message).toContain("priority");
      for (const allowed of ["P1", "P2", "P3"]) expect((error as Error).message).toContain(allowed);
      nothingRecorded(w);
    }
  });

  test("AC-2.2: P1, P2 and P3 are stored as given", async () => {
    const w = await world();
    for (const priority of ["P1", "P2", "P3"]) {
      const output = await comment(w, { type: "bug", priority, body: `Finding ${priority}` });
      expect(output.priority).toBe(priority);
      expect(new ReviewFindings(w.store.sqlite()).get("i1", output.findingId)).toMatchObject({ state: "open", source: "agent", priority });
    }
    expect(created(w)).toHaveLength(3);
  });

  test("AC-3.1: a security finding cannot be P2", async () => {
    const w = await world();
    await expect(comment(w, { type: "security", priority: "P2" })).rejects.toThrow("security finding is always P1");
    nothingRecorded(w);
  });

  test("AC-3.2: the security rule also holds outside review", async () => {
    const w = await world();
    await expect(comment(w, { type: "security", priority: "P2" }, { stage: "implementation" })).rejects.toThrow("always P1");
    nothingRecorded(w);
  });

  test("AC-4.1: a security finding cannot be P3", async () => {
    const w = await world();
    await expect(comment(w, { type: "security", priority: "P3" })).rejects.toThrow("always P1");
    nothingRecorded(w);
  });

  test("AC-4.2: a security finding as P1 is accepted and projected as P1", async () => {
    const w = await world();
    const output = await comment(w, { type: "security", priority: "P1" });
    expect(new ReviewFindings(w.store.sqlite()).get("i1", output.findingId)).toMatchObject({ state: "open", type: "security", priority: "P1" });
    expect(created(w)[0]![1]).toMatchObject({ priority: "P1" });
  });

  test("AC-6.1: a performance finding above P3 needs an escalation", async () => {
    const w = await world();
    for (const priority of ["P2", "P1"]) {
      await expect(comment(w, { type: "performance", priority })).rejects.toThrow("needs an escalation");
    }
    nothingRecorded(w);
  });

  test("AC-6.2: a blank escalation counts as none", async () => {
    const w = await world();
    await expect(comment(w, { type: "performance", priority: "P2", escalation: "   " })).rejects.toThrow("needs an escalation");
    nothingRecorded(w);
  });

  test("AC-7.1: a P3 performance finding needs no escalation", async () => {
    const w = await world();
    const output = await comment(w, { type: "performance", priority: "P3" });
    expect(new ReviewFindings(w.store.sqlite()).get("i1", output.findingId)).toMatchObject({ state: "open", type: "performance", priority: "P3" });
    expect(created(w)).toHaveLength(1);
  });

  test("AC-8.1: a performance finding with an escalation keeps its higher priority and the explanation", async () => {
    const w = await world();
    const output = await comment(w, { type: "performance", priority: "P2", escalation: "Runs per request on the hot path, p95 doubles" });
    expect(new ReviewFindings(w.store.sqlite()).get("i1", output.findingId)).toMatchObject({ priority: "P2", escalation: "Runs per request on the hot path, p95 doubles" });
    const listed = await call(w, "change.listFindings", {}) as { findings: Array<{ id: string; priority: string; escalation: string }> };
    expect(listed.findings.find((finding) => finding.id === output.findingId)).toMatchObject({ priority: "P2", escalation: "Runs per request on the hot path, p95 doubles" });
    expect(created(w)[0]![1]).toMatchObject({ priority: "P2" });
  });

  test("AC-8.2: the same holds for P1", async () => {
    const w = await world();
    const output = await comment(w, { type: "performance", priority: "P1", escalation: "Unbounded loop hangs the service" });
    expect(new ReviewFindings(w.store.sqlite()).get("i1", output.findingId)).toMatchObject({ priority: "P1" });
  });

  test("AC-13.1: outside review a finding without a priority is still recorded and listed", async () => {
    const w = await world();
    const output = await comment(w, {}, { stage: "implementation" });
    expect(output.priority).toBeNull();
    expect(new ReviewFindings(w.store.sqlite()).get("i1", output.findingId)).toMatchObject({ state: "open", source: "agent", priority: null });
    expect(created(w)).toHaveLength(1);
    const listed = await call(w, "change.listFindings", {}, { stage: "implementation" }) as { findings: Array<{ id: string; blocking: boolean }> };
    expect(listed.findings).toEqual([expect.objectContaining({ id: output.findingId, blocking: true })]);
  });

  test("AC-13.2: the requirement follows the run's stage, not the agent", async () => {
    const w = await world();
    const outside = await comment(w, {}, { stage: "implementation" });
    expect(new ReviewFindings(w.store.sqlite()).get("i1", outside.findingId)).toBeTruthy();
    await expect(comment(w, { body: "Other" }, { stage: "review", who: kaveh })).rejects.toThrow("priority");
    expect(stored(w)).toHaveLength(1);
  });

  test("AC-14.1: the priority survives reopening the database", async () => {
    const w = await world();
    await comment(w, { type: "bug", priority: "P2", body: "Two" });
    await comment(w, { type: "performance", priority: "P3", body: "Three" });
    w.store.close();
    const reopened = await ConveyorStore.open(path.join(w.root, "db.sqlite"));
    const again = { ...w, store: reopened, deps: { ...w.deps, store: reopened } } as World;
    const listed = await call(again, "change.listFindings", {}) as { findings: Array<{ body: string; priority: string }> };
    expect(listed.findings.map((finding) => [finding.body, finding.priority])).toEqual([["Two", "P2"], ["Three", "P3"]]);
    reopened.close();
  });

  test("AC-38.1: the implementer's change.listFindings exposes every priority", async () => {
    const w = await world();
    await comment(w, { priority: "P1", body: "One" });
    await comment(w, { priority: "P2", body: "Two" });
    await comment(w, { priority: "P3", body: "Three" });
    const done = await comment(w, { priority: "P3", body: "Done" });
    await call(w, "change.resolveFinding", { findingId: done.findingId, verdict: "fixed", comment: "Fixed" }, { stage: "implementation", who: kaveh });
    const all = await call(w, "change.listFindings", {}, { stage: "implementation", who: kaveh }) as { findings: Array<{ body: string; priority: string }> };
    expect(all.findings.map((finding) => [finding.body, finding.priority])).toEqual([["One", "P1"], ["Two", "P2"], ["Three", "P3"], ["Done", "P3"]]);
    const open = await call(w, "change.listFindings", { state: "open" }, { stage: "implementation", who: kaveh }) as { findings: Array<{ priority: string }> };
    expect(open.findings.map((finding) => finding.priority)).toEqual(["P1", "P2", "P3"]);
  });

  const advisoryRun = (w: World, name = "change.projectAdvisoryFindings") => runTask(registry.require(name), {
    config: {}, deps: w.deps as never, issueId: "i1", context: {}, instance: { id: "advisoryFindings", stage: "review", idempotencyKey: "k", resumed: false },
  } as never);
  const advisoryCalls = (w: World) => w.host.calls.filter(([name]) => name === "projectAdvisory").map(([, input]) => input as { findingId: string; message: string; projection: string });
  const wontFixEvents = (w: World, id: string) => new ReviewFindings(w.store.sqlite()).events(id).filter((event) => event.kind === "wontfix");

  test("AC-1.2: the finding is closed as won't fix first; a failed reply is retried at the next load and never closes it twice", async () => {
    const state: Parameters<typeof hostFake>[0] = {};
    const w = await world(state);
    const advisory = await comment(w, { priority: "P3", path: "a.ts", line: 3 });
    w.store.reviewRounds().record("i1", 1, "2026-01-01T00:00:00Z", []);
    state.projectFails = true;
    expect((await advisoryRun(w)).status).toBe("pass");
    expect(new ReviewFindings(w.store.sqlite()).get("i1", advisory.findingId)).toMatchObject({ state: "wontfix" });
    expect(w.store.getSourceMutationByKey(`finding-advisory:${advisory.findingId}`)).toMatchObject({ status: "failed" });
    state.projectFails = false;
    const before = advisoryCalls(w).length;
    await run("change.load", { context: {}, deps: w.deps });
    expect(advisoryCalls(w).length).toBe(before + 1);
    expect(w.store.getSourceMutationByKey(`finding-advisory:${advisory.findingId}`)).toMatchObject({ status: "succeeded" });
    expect(new ReviewFindings(w.store.sqlite()).get("i1", advisory.findingId)).toMatchObject({ state: "wontfix" });
    expect(wontFixEvents(w, advisory.findingId)).toHaveLength(1);
  });

  test("AC-2.1: the reply says the finding will not be fixed because its priority does not block in this round, once per finding", async () => {
    const w = await world();
    const p3 = await comment(w, { priority: "P3", path: "a.ts", line: 3 });
    const p2 = await comment(w, { priority: "P2", path: "a.ts", line: 4 });
    for (const epoch of [1, 2, 3, 4]) w.store.reviewRounds().record("i1", epoch, "2026-01-01T00:00:00Z", []);
    await advisoryRun(w, "change.advisoryProjected");
    await advisoryRun(w);
    const calls = advisoryCalls(w);
    expect(calls.map((call) => call.findingId).sort()).toEqual([p3.findingId, p2.findingId].sort());
    const message = (id: string) => calls.find((call) => call.findingId === id)!.message;
    expect(message(p3.findingId)).toMatch(/will not be fixed/i);
    expect(message(p3.findingId)).toContain("P3");
    expect(message(p3.findingId)).toContain("does not block in this review round");
    expect(message(p2.findingId)).toContain("P2");
    for (const call of calls) for (const text of ["stays open", "can still be fixed", "Not fixed"]) expect(call.message).not.toContain(text);
  });

  test("AC-4.1: change.listFindings reports a won't-fix finding with its own state and accepts it as a filter", async () => {
    const w = await world();
    const p1 = await comment(w, { priority: "P1", path: "a.ts", line: 2 });
    const p3 = await comment(w, { priority: "P3", path: "a.ts", line: 3 });
    w.store.reviewRounds().record("i1", 1, "2026-01-01T00:00:00Z", []);
    await advisoryRun(w);
    type Listed = { findings: Array<{ id: string; state: string; blocking?: boolean }> };
    const list = (input: unknown) => call(w, "change.listFindings", input, { stage: "implementation", who: kaveh }) as Promise<Listed>;
    const all = await list({});
    expect(all.findings.find((finding) => finding.id === p3.findingId)).toMatchObject({ state: "wontfix" });
    expect(all.findings.find((finding) => finding.id === p3.findingId)).not.toHaveProperty("blocking");
    expect(all.findings.find((finding) => finding.id === p1.findingId)).toMatchObject({ state: "open", blocking: true });
    expect((await list({ state: "wontfix" })).findings.map((finding) => finding.id)).toEqual([p3.findingId]);
    expect((await list({ state: "open" })).findings.map((finding) => finding.id)).toEqual([p1.findingId]);
    expect(registry.require("change.listFindings").description).toContain("won't fix");
  });

  test("AC-5.1: review passing never closes a finding that blocks, whatever makes it block", async () => {
    const w = await world();
    const p1 = await comment(w, { priority: "P1", path: "a.ts", line: 1 });
    const none = await comment(w, { path: "a.ts", line: 2 }, { stage: "implementation", who: kaveh });
    const p2 = await comment(w, { priority: "P2", path: "a.ts", line: 3 });
    const listed = await comment(w, { priority: "P3", path: "a.ts", line: 4 });
    const control = await comment(w, { priority: "P3", path: "a.ts", line: 5 });
    w.store.reviewRounds().record("i1", 1, "2026-01-01T00:00:00Z", []);
    w.store.reviewRounds().record("i1", 2, "2026-01-01T00:00:00Z", [listed.findingId]);
    await advisoryRun(w, "change.advisoryProjected");
    await advisoryRun(w);
    const findings = new ReviewFindings(w.store.sqlite());
    for (const blocked of [p1, none, p2, listed]) {
      expect(findings.get("i1", blocked.findingId)).toMatchObject({ state: "open" });
      expect(wontFixEvents(w, blocked.findingId)).toHaveLength(0);
    }
    expect(findings.get("i1", control.findingId)).toMatchObject({ state: "wontfix" });
    expect(advisoryCalls(w).map((entry) => entry.findingId)).toEqual([control.findingId]);
  });

  test("AC-5.2: an agent cannot close a blocking finding as won't fix, and can close an advisory one", async () => {
    const w = await world();
    const p1 = await comment(w, { priority: "P1", path: "a.ts", line: 2 });
    const p3 = await comment(w, { priority: "P3", path: "a.ts", line: 3 });
    w.store.reviewRounds().record("i1", 1, "2026-01-01T00:00:00Z", []);
    const resolve = (findingId: string) => call(w, "change.resolveFinding", { findingId, verdict: "wontfix", comment: "Not worth it" }, { stage: "implementation", who: kaveh });
    await expect(resolve(p1.findingId)).rejects.toThrow(/P1.*blocks|blocks.*P1/);
    const findings = new ReviewFindings(w.store.sqlite());
    expect(findings.get("i1", p1.findingId)).toMatchObject({ state: "open" });
    expect(advisoryCalls(w)).toHaveLength(0);
    expect(await resolve(p3.findingId)).toMatchObject({ state: "wontfix" });
    expect(findings.get("i1", p3.findingId)).toMatchObject({ state: "wontfix" });
    expect(advisoryCalls(w).map((entry) => entry.findingId)).toEqual([p3.findingId]);
  });

  test("AC-43.2: change.comment hands the priority to the code host", async () => {
    const w = await world();
    await comment(w, { priority: "P3", path: "a.ts", line: 3 });
    expect(created(w)[0]![1]).toMatchObject({ priority: "P3", path: "a.ts", line: 3 });
  });
});

describe("recordCriterionTests merges links by case and removes named links", () => {
  type Case = [id: string, criterionId: string, kind?: "behaviour" | "manual"];
  const PLAN: Case[] = [["AC-1.1", "a"], ["AC-1.2", "a"], ["AC-2.1", "b"]];
  const planBody = (cases: Case[] = PLAN) => upsertManagedSection(BODY, "test-plan", renderTestPlanSection({
    criteriaDigest: "d", constraints: { mustNotTouch: [], reuse: [], redLines: [] },
    cases: cases.map(([id, criterionId, kind]) => ({ id, criterionId, proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind: kind ?? "behaviour" as const })),
  }), parseManagedSections(BODY).revision);
  type World = Awaited<ReturnType<typeof world>>;
  const grant = { runId: "run1", stageId: "implementation", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) };
  const liveHead = (w: World) => (w.store.getCurrentPullRequest("i1") ? ((w as { chg?: ChangeRequest }).chg?.headSha ?? "head1") : null);
  type Answer = { headSha: string | null; linked?: Array<{ criterionId: string; caseIds: string[] }>; missingCases: string[] };
  type Outcome = { status: "pass"; output: Answer } | { status: "fail"; message: string };
  const withHead = (w: World, input: Record<string, unknown>) => ({ ...(liveHead(w) ? { headSha: liveHead(w) } : {}), ...input });
  // Successful recordings go through the real dispatcher (grant, head fence, answer); a rejection is reported as a failed outcome.
  const call = async (w: World, input: Record<string, unknown>): Promise<Outcome> => {
    try {
      const output = await dispatchTool(
        { name: "change.recordCriterionTests", input: withHead(w, input), actor: { id: "kaveh" } as never, grant },
        { registry, deps: () => w.deps, liveHeadSha: async () => liveHead(w), store: w.store },
      );
      return { status: "pass", output: output as Answer };
    } catch (error) {
      return { status: "fail", message: error instanceof Error ? error.message : String(error) };
    }
  };
  // Refusals are checked on the task itself, so its own head and validation checks are what fail.
  const direct = (w: World, input: Record<string, unknown>) => run("change.recordCriterionTests", { deps: w.deps, input: withHead(w, input) }) as Promise<Pass | Fail>;
  const rec = (w: World, criterionId: string, tests: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => call(w, { criteria: [{ criterionId, tests, ...extra }] });
  const rm = (w: World, ...remove: Array<Record<string, unknown>>) => call(w, { remove });
  const t = (name: string, caseId?: string, file = "tests/a.test.ts") => ({ name, file, ...(caseId ? { caseId } : {}) });
  const tests = (w: World, id: string) => w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === id)?.tests ?? [];
  const byCase = (w: World, id: string) => tests(w, id).map((test) => `${test.caseId ?? "-"}:${test.name}:${test.file}`).sort();
  const checklists = (w: World) => w.host.calls.filter(([name]) => name === "checklist").length;
  const out = (result: Outcome | Pass | Fail): Answer => {
    if (result.status !== "pass") throw new Error(`expected a pass, got ${result.status}`);
    return result.output as Answer;
  };
  const fresh = async (cases?: Case[], files: Record<string, string> = {}) => {
    const chg = request();
    return Object.assign(await world({ body: PR_BODY, files, change: chg }, true, planBody(cases)), { chg });
  };
  const evidence = (w: World, id: string) => w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === id)!;

  test("AC-1.1: a second call for another case keeps the first link", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    expect((await rec(w, "a", [t("also works", "AC-1.2")])).status).toBe("pass");
    expect(w.store.criterionTestEvidence("i1")).toHaveLength(1);
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
  });

  test("AC-1.2: the merge works before a change request exists", async () => {
    const w = await world({}, false, planBody());
    expect(out(await rec(w, "a", [t("does work", "AC-1.1")])).headSha).toBeNull();
    expect(out(await rec(w, "a", [t("also works", "AC-1.2")])).headSha).toBeNull();
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
  });

  test("AC-2.1: a new test for a linked case replaces only that case's link", async () => {
    const w = await fresh();
    await rec(w, "a", [{ ...t("old name", "AC-1.1"), line: 3, description: "old" }, t("other test", "AC-1.2")]);
    const before = structuredClone(tests(w, "a").find((test) => test.caseId === "AC-1.2"));
    await rec(w, "a", [t("new name", "AC-1.1", "tests/a2.test.ts")]);
    expect(tests(w, "a")).toHaveLength(2);
    expect(tests(w, "a").find((test) => test.caseId === "AC-1.1")).toEqual({ name: "new name", file: "tests/a2.test.ts", caseId: "AC-1.1" });
    expect(tests(w, "a").find((test) => test.caseId === "AC-1.2")).toEqual(before!);
  });

  test("AC-3.1: recording the same test again leaves one link for the case", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1"), t("also works", "AC-1.2")]);
    expect((await rec(w, "a", [t("does work", "AC-1.1")])).status).toBe("pass");
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
  });

  test("AC-3.2: identical input twice leaves one link", async () => {
    const w = await fresh();
    expect((await rec(w, "a", [t("does work", "AC-1.1")])).status).toBe("pass");
    expect((await rec(w, "a", [t("does work", "AC-1.1")])).status).toBe("pass");
    await rec(w, "b", [t("x", "AC-2.1"), t("x", "AC-2.1")]);
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts"]);
    expect(byCase(w, "b")).toEqual(["AC-2.1:x:tests/a.test.ts"]);
  });

  test("AC-4.1: recording one criterion leaves other criteria's evidence unchanged", async () => {
    const w = await fresh();
    const lookup = recordLookup(w, GITHUB);
    await call(w, { criteria: [{ criterionId: "b", tests: [t("other", "AC-2.1", "tests/b.test.ts")], baseSatisfied: "already true on main", lookups: [lookup] }, { criterionId: "m", manual: true }] });
    const snapshot = structuredClone(w.store.criterionTestEvidence("i1"));
    expect(snapshot.map((entry) => entry.criterionId).sort()).toEqual(["b", "m"]);
    expect(snapshot.find((entry) => entry.criterionId === "b")).toMatchObject({ baseSatisfiedReason: "already true on main", lookups: [lookup], tests: [{ name: "other", caseId: "AC-2.1" }] });
    expect(snapshot.find((entry) => entry.criterionId === "m")).toMatchObject({ manual: true, tests: [] });
    await rec(w, "a", [t("does work", "AC-1.1")]);
    const after = w.store.criterionTestEvidence("i1");
    expect(after.filter((entry) => entry.criterionId !== "a")).toEqual(snapshot);
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts"]);
  });

  test("AC-4.2: the checklist keeps links of a criterion not named in the call", async () => {
    const w = await fresh();
    await rec(w, "b", [t("other", "AC-2.1", "tests/b.test.ts")]);
    await rec(w, "a", [t("does work", "AC-1.1")]);
    expect(checklistEntry(w, "b")).toContain("tests: other");
    expect(checklistEntry(w, "a")).toContain("does work");
  });

  test("AC-5.1: two cases recorded in two calls both count as covered by the exit gate", async () => {
    const w = await fresh([["AC-1.1", "a"], ["AC-1.2", "a"]], { "tests/a.test.ts": "it(\"does work\", () => {})\nit(\"also works\", () => {})" });
    const verify = () => run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: w.deps }) as Promise<Fail | Pass>;
    await rec(w, "a", [t("does work", "AC-1.1")]);
    const early = await verify() as Fail;
    expect(early.status).toBe("fail");
    expect(early.message).toContain("AC-1.2");
    expect(early.message).not.toContain("AC-1.1");
    await rec(w, "a", [t("also works", "AC-1.2")]);
    expect((await verify()).status).toBe("pass");
  });

  test("AC-6.1: one entry carrying two cases links both next to an earlier case", async () => {
    const w = await fresh([...PLAN, ["AC-1.3", "a"]]);
    await rec(w, "a", [t("third", "AC-1.3")]);
    await rec(w, "a", [t("does work", "AC-1.1"), t("also works", "AC-1.2")]);
    expect(tests(w, "a").map((test) => test.caseId).sort()).toEqual(["AC-1.1", "AC-1.2", "AC-1.3"]);
  });

  test("AC-7.1: one call with two criteria records both", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    const recorded = () => w.store.events().read().filter((event) => event.type === "criterion.testsRecorded");
    const before = recorded().length;
    await call(w, { criteria: [{ criterionId: "a", tests: [t("also works", "AC-1.2")] }, { criterionId: "b", tests: [t("other", "AC-2.1", "tests/b.test.ts")] }] });
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
    expect(byCase(w, "b")).toEqual(["AC-2.1:other:tests/b.test.ts"]);
    expect(recorded()).toHaveLength(before + 1);
    expect(recorded().at(-1)!.payload).toEqual({ criteria: ["a", "b"] });
  });

  test("AC-8.1: tests without a case id replace only the criterion's caseless links", async () => {
    const w = await fresh();
    await rec(w, "a", [t("loose one"), t("loose two"), t("does work", "AC-1.1")]);
    await rec(w, "a", [t("loose three")]);
    expect(byCase(w, "a")).toEqual(["-:loose three:tests/a.test.ts", "AC-1.1:does work:tests/a.test.ts"]);
  });

  test("AC-8.2: one entry mixing caseless and case-linked tests applies both rules", async () => {
    const w = await fresh();
    await rec(w, "a", [t("loose one"), t("also works", "AC-1.2")]);
    await rec(w, "a", [t("loose two"), t("does work", "AC-1.1")]);
    expect(byCase(w, "a")).toEqual(["-:loose two:tests/a.test.ts", "AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
  });

  test("AC-9.1: a caseless test for a criterion with no evidence is linked, with and without a plan", async () => {
    for (const [pre, body] of [[false, BODY], [true, planBody()], [true, BODY]] as const) {
      const w = await world(pre ? { body: PR_BODY } : {}, pre, body);
      const result = await rec(w, "a", [t("does work")]);
      expect(result.status).toBe("pass");
      expect(tests(w, "a")).toEqual([{ name: "does work", file: "tests/a.test.ts" }]);
    }
  });

  test("AC-10.1/10.2: removal by case id removes only that link, and the case can be recorded again", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    await rec(w, "a", [t("also works", "AC-1.2")]);
    await rec(w, "b", [t("other", "AC-2.1")]);
    const other = structuredClone(w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === "b"));
    expect((await rm(w, { criterionId: "a", caseId: "AC-1.1" })).status).toBe("pass");
    expect(byCase(w, "a")).toEqual(["AC-1.2:also works:tests/a.test.ts"]);
    expect(w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === "b")).toEqual(other!);
    await rec(w, "a", [t("right test", "AC-1.1")]);
    expect(byCase(w, "a")).toEqual(["AC-1.1:right test:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
  });

  test("AC-11.1/11.2: a caseless link is removed by name and file only", async () => {
    const w = await fresh();
    await rec(w, "a", [t("loose one"), t("loose two"), t("does work", "AC-1.1")]);
    await rm(w, { criterionId: "a", name: "loose one", file: "tests/a.test.ts" });
    expect(byCase(w, "a")).toEqual(["-:loose two:tests/a.test.ts", "AC-1.1:does work:tests/a.test.ts"]);
    const same = await fresh();
    await rec(same, "a", [t("loose one")]);
    await rec(same, "a", [t("loose one", "AC-1.1", "tests/b.test.ts")]);
    await rm(same, { criterionId: "a", name: "loose one", file: "tests/a.test.ts" });
    expect(byCase(same, "a")).toEqual(["AC-1.1:loose one:tests/b.test.ts"]);
  });

  test("AC-12.1: removing the last link makes the exit gate report no tests linked", async () => {
    const files = { "tests/a.test.ts": "it(\"does work\", () => {})" };
    const verify = (w: World, planned: boolean) => run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "It works", manual: false }] } as never }), deps: w.deps }) as Promise<Fail | Pass>;
    const plain = await world({ body: PR_BODY, files }, true, BODY);
    await rec(plain, "a", [t("does work")]);
    expect((await verify(plain, false)).status).toBe("pass");
    await rm(plain, { criterionId: "a", name: "does work", file: "tests/a.test.ts" });
    expect(((await verify(plain, false)) as Fail).message).toContain("a: no tests linked");
    const planned = await world({ body: PR_BODY, files }, true, planBody([["AC-1.1", "a"]]));
    await rec(planned, "a", [t("does work", "AC-1.1")]);
    await rm(planned, { criterionId: "a", caseId: "AC-1.1" });
    expect(((await verify(planned, true)) as Fail).message).toContain("a: no tests linked");
  });

  test("AC-13.1/13.2/13.4: a removal naming a link that is not stored fails and changes nothing", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1"), t("loose")]);
    const snapshot = structuredClone(w.store.criterionTestEvidence("i1"));
    const count = checklists(w);
    const attempts: Array<[Record<string, unknown>, string[]]> = [
      [{ criterionId: "a", caseId: "AC-1.2" }, ["AC-1.2"]],
      [{ criterionId: "b", caseId: "AC-1.1" }, ["AC-1.1"]],
      [{ criterionId: "b", name: "x", file: "tests/b.test.ts" }, ["x", "tests/b.test.ts"]],
      [{ criterionId: "a", name: "loose", file: "tests/other.test.ts" }, ["loose", "tests/other.test.ts"]],
      [{ criterionId: "a", name: "nope", file: "tests/a.test.ts" }, ["nope", "tests/a.test.ts"]],
      [{ criterionId: "zzz", caseId: "AC-1.1" }, ["zzz"]],
    ];
    for (const [request, named] of attempts) {
      const result = await direct(w, { remove: [request] }) as Fail;
      expect(result.status).toBe("fail");
      for (const part of named) expect(result.message).toContain(part);
      expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
    }
    expect(checklists(w)).toBe(count);
  });

  test("AC-13.3: a removal request is all or nothing", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1"), t("also works", "AC-1.2")]);
    const snapshot = structuredClone(w.store.criterionTestEvidence("i1"));
    const count = checklists(w);
    const result = await direct(w, { remove: [{ criterionId: "a", caseId: "AC-1.1" }, { criterionId: "a", caseId: "AC-9.9" }] }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-9.9");
    expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
    expect(checklists(w)).toBe(count);
  });

  test("AC-14.1/14.2: a removal with a stale or missing head fails and removes nothing", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1"), t("also works", "AC-1.2")]);
    const snapshot = structuredClone(w.store.criterionTestEvidence("i1"));
    expect(tests(w, "a")).toHaveLength(2);
    const count = checklists(w);
    const stale = await direct(w, { headSha: "stale", remove: [{ criterionId: "a", caseId: "AC-1.1" }] }) as Fail;
    expect(stale.status).toBe("fail");
    expect(stale.message).toContain("head1");
    expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
    const missing = await direct(w, { headSha: undefined, remove: [{ criterionId: "a", caseId: "AC-1.1" }] }) as Fail;
    expect(missing.status).toBe("fail");
    expect(missing.message).toContain("headSha is required");
    expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
    expect(checklists(w)).toBe(count);
  });

  test("AC-15.1: a successful removal rewrites the checklist", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1"), t("also works", "AC-1.2")]);
    const count = checklists(w);
    await rm(w, { criterionId: "a", caseId: "AC-1.1" });
    expect(checklists(w)).toBe(count + 1);
    expect(checklistEntry(w, "a")).toContain("also works");
    expect(checklistEntry(w, "a")).not.toContain("does work");
    await rm(w, { criterionId: "a", caseId: "AC-1.2" });
    expect(checklistEntry(w, "a")).toContain("no tests linked");
  });

  test("AC-16.1: a grant of only change.recordCriterionTests allows removal through dispatch", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    const result = await dispatchTool(
      { name: "change.recordCriterionTests", input: { headSha: "head1", remove: [{ criterionId: "a", caseId: "AC-1.1" }] }, actor: { id: "kaveh" } as never, grant },
      { registry, deps: () => w.deps, liveHeadSha: async () => "head1", store: w.store },
    );
    expect(result).toMatchObject({ headSha: "head1" });
    expect(tests(w, "a")).toEqual([]);
  });

  test("AC-16.2: no extra task unlinks tests, and the packaged grants for recording stay on kaveh and jamshid", async () => {
    const names = registry.list().map((def) => def.name);
    expect(names.filter((name) => name.startsWith("change.") && /remov|unlink/i.test(name))).toEqual([]);
    const { entrypoint, base } = await referenceConfigEntrypoint();
    directories.push(base);
    const config = await loadConfig(entrypoint, undefined, { plugins: PLUGINS });
    const granted = Object.entries(config.agents).filter(([, agent]) => agent.tasks?.includes("change.recordCriterionTests")).map(([name]) => name);
    expect(granted.sort()).toEqual(["jamshid", "kaveh"]);
    for (const name of granted) for (const task of config.agents[name]!.tasks!) expect(names).toContain(task);
  });

  test("AC-17.1/17.2: the answer lists the linked cases per criterion of the call, in plan order and call order", async () => {
    // Plan order (AC-1.2, AC-1.10) differs from lexical order, and the cases arrive in yet another order.
    const w = await fresh([["AC-1.2", "a"], ["AC-1.10", "a"], ["AC-2.1", "b"]]);
    await rec(w, "a", [t("tenth", "AC-1.10")]);
    const result = await call(w, { criteria: [{ criterionId: "b", tests: [t("other", "AC-2.1")] }, { criterionId: "a", tests: [t("second", "AC-1.2")] }] });
    expect(out(result)).toMatchObject({ headSha: "head1", linked: [{ criterionId: "b", caseIds: ["AC-2.1"] }, { criterionId: "a", caseIds: ["AC-1.2", "AC-1.10"] }] });
    const loose = await fresh();
    const answer = out(await rec(loose, "a", [t("loose")]));
    expect(answer.linked).toEqual([{ criterionId: "a", caseIds: [] }]);
  });

  test("AC-18.1/18.2/20.1: missingCases names unlinked planned cases across criteria in plan order and shrinks to empty", async () => {
    const w = await fresh([["AC-1.2", "a"], ["AC-1.10", "a"], ["AC-2.1", "b"]]);
    expect(out(await rec(w, "a", [t("tenth", "AC-1.10")])).missingCases).toEqual(["AC-1.2", "AC-2.1"]);
    expect(out(await rec(w, "b", [t("other", "AC-2.1")])).missingCases).toEqual(["AC-1.2"]);
    expect(out(await rec(w, "a", [t("second", "AC-1.2")])).missingCases).toEqual([]);
    const plain = await fresh([["AC-3.1", "a"], ["AC-1.1", "a"], ["AC-2.1", "b"]]);
    expect(out(await rec(plain, "a", [t("x", "AC-1.1")])).missingCases).toEqual(["AC-3.1", "AC-2.1"]);
  });

  test("AC-19.1: manual cases and cases of a [Manual] criterion are left out, as in criterionTestsVerified", async () => {
    const files = { "tests/a.test.ts": "it(\"does work\", () => {})" };
    const w = await world({ body: PR_BODY, files }, true, planBody([["AC-1.1", "a"], ["AC-1.2", "a", "manual"], ["AC-2.1", "b"], ["AC-3.1", "m"]]));
    const answer = out(await rec(w, "a", [t("does work", "AC-1.1")]));
    expect(answer.missingCases).toEqual(["AC-2.1"]);
    const verified = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "x", manual: false }, { id: "b", text: "y", manual: false }, { id: "m", text: "z", manual: true }] } as never }), deps: w.deps }) as Fail;
    const listed = /planned cases without a linked test at head1: ([^;]*)/.exec(verified.message)![1]!;
    expect(listed).toBe("AC-2.1");
    expect(listed).toBe(answer.missingCases.join(", "));
  });

  test("AC-21.1/21.2: a removal answers with the planned cases still missing", async () => {
    const w = await fresh();
    await call(w, { criteria: [{ criterionId: "a", tests: [t("does work", "AC-1.1"), t("also works", "AC-1.2")] }, { criterionId: "b", tests: [t("other", "AC-2.1")] }] });
    expect(out(await rm(w, { criterionId: "a", caseId: "AC-1.2" })).missingCases).toEqual(["AC-1.2"]);
    const loose = await fresh();
    await rec(loose, "a", [t("does work", "AC-1.1"), t("loose")]);
    const answer = out(await rm(loose, { criterionId: "a", name: "loose", file: "tests/a.test.ts" }));
    expect(answer.missingCases).toEqual(["AC-1.2", "AC-2.1"]);
    expect(answer.linked).toBeUndefined();
  });

  test("AC-22.1/22.2/22.3: one bad entry fails the whole call and keeps merged links", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    await rec(w, "a", [t("also works", "AC-1.2")]);
    const snapshot = structuredClone(w.store.criterionTestEvidence("i1"));
    const good = { criterionId: "a", tests: [t("replacement", "AC-1.1")] };
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ criterionId: "unknown", tests: [t("x")] }, "unknown"],
      [{ criterionId: "b", tests: [t("x", "AC-9.9")] }, "AC-9.9"],
      [{ criterionId: "b", tests: [t("x", "AC-2.1")], lookups: ["lookup-missing"] }, "lookup-missing"],
      [{ criterionId: "b", manual: true }, "Criterion \"b\" is not marked [Manual]"],
    ];
    const count = checklists(w);
    for (const [entry, named] of bad) {
      const result = await direct(w, { criteria: [good, entry] }) as Fail;
      expect(result.status).toBe("fail");
      expect(result.message).toContain(named);
      expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
      expect(checklists(w)).toBe(count);
    }
  });

  test("AC-23.1: manual evidence is still stored next to a merging entry", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    await call(w, { criteria: [{ criterionId: "m", manual: true }, { criterionId: "a", tests: [t("also works", "AC-1.2")] }] });
    expect(w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === "m")).toMatchObject({ manual: true, tests: [] });
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
    expect(checklistEntry(w, "m")).toContain("manual");
  });

  test("AC-25.1/26.1: baseSatisfied is stored and shown, and re-recording without it clears it but keeps links", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    await rec(w, "a", [t("also works", "AC-1.2")], { baseSatisfied: "Pure refactor; already true on main" });
    const stored = () => w.store.criterionTestEvidence("i1").find((entry) => entry.criterionId === "a")!;
    expect(stored().baseSatisfiedReason).toBe("Pure refactor; already true on main");
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
    expect(checklistEntry(w, "a")).toContain("does work");
    expect(checklistEntry(w, "a")).toContain("also works");
    expect(checklistEntry(w, "a")).toContain("already satisfied on base: Pure refactor; already true on main");
    await rec(w, "a", [t("also works", "AC-1.2")]);
    expect(stored().baseSatisfiedReason).toBeNull();
    expect(checklistEntry(w, "a")).not.toContain("already satisfied");
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
  });

  test("AC-27.1/28.1: lookups are stored with a merging entry, and re-recording without them removes the ids only", async () => {
    const w = await fresh();
    const one = recordLookup(w, GITHUB);
    const two = recordLookup(w, IMAGE);
    await rec(w, "a", [t("does work", "AC-1.1")]);
    await rec(w, "a", [t("also works", "AC-1.2")], { lookups: [one, two] });
    expect(evidence(w, "a").lookups).toEqual([one, two]);
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
    const lookupRows = structuredClone(w.store.releaseLookups().list("i1"));
    for (const field of [...fieldsOf(GITHUB), ...fieldsOf(IMAGE)]) expect(checklistEntry(w, "a")).toContain(field);
    await rec(w, "a", [t("also works", "AC-1.2")]);
    expect(evidence(w, "a").lookups ?? []).toEqual([]);
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts", "AC-1.2:also works:tests/a.test.ts"]);
    expect(w.store.releaseLookups().list("i1")).toEqual(lookupRows);
    for (const field of [...fieldsOf(GITHUB), ...fieldsOf(IMAGE)]) expect(checklistEntry(w, "a")).not.toContain(field);
  });

  test("AC-29.1: before a change request exists recording needs no head, and the dispatcher refuses one", async () => {
    const pre = await world({}, false, planBody());
    expect(out(await rec(pre, "a", [t("does work", "AC-1.1")])).headSha).toBeNull();
    expect(evidence(pre, "a").recordedHead).toBeNull();
    expect(byCase(pre, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts"]);
    expect(pre.host.calls.filter(([name]) => name === "get")).toEqual([]);
    const snapshot = structuredClone(pre.store.criterionTestEvidence("i1"));
    const supplied = await call(pre, { headSha: "head1", criteria: [{ criterionId: "a", tests: [t("x", "AC-1.2")] }] });
    expect(supplied.status).toBe("fail");
    expect(supplied).toMatchObject({ status: "fail", message: expect.stringContaining("omit headSha") });
    expect(pre.store.criterionTestEvidence("i1")).toEqual(snapshot);
  });

  test("AC-30.1: with a change request a stale or missing head fails and keeps merged evidence", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    await rec(w, "a", [t("also works", "AC-1.2")]);
    const snapshot = structuredClone(w.store.criterionTestEvidence("i1"));
    const count = checklists(w);
    const input = { criteria: [{ criterionId: "a", tests: [t("replacement", "AC-1.1")] }] };
    for (const headSha of ["stale", undefined]) {
      expect(((await direct(w, { ...input, headSha })) as Fail).status).toBe("fail");
      expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
    }
    expect(checklists(w)).toBe(count);
  });

  test("a line recorded at an earlier head is not kept against a later head", async () => {
    const w = await fresh();
    await rec(w, "a", [{ ...t("does work", "AC-1.1"), line: 4 }]);
    expect(checklistEntry(w, "a")).toContain("#L4");
    w.chg.headSha = "head2";
    await rec(w, "a", [{ ...t("also works", "AC-1.2"), line: 9 }]);
    expect(tests(w, "a").find((test) => test.caseId === "AC-1.1")).toEqual({ name: "does work", file: "tests/a.test.ts", caseId: "AC-1.1" });
    expect(tests(w, "a").find((test) => test.caseId === "AC-1.2")).toMatchObject({ line: 9 });
    expect(checklistEntry(w, "a")).not.toContain("head1/tests/a.test.ts#L4");
    expect(checklistEntry(w, "a")).not.toContain("head2/tests/a.test.ts#L4");
  });

  test("one entry giving two different tests to one case fails and records nothing", async () => {
    const w = await fresh();
    await rec(w, "a", [t("does work", "AC-1.1")]);
    const snapshot = structuredClone(w.store.criterionTestEvidence("i1"));
    const result = await direct(w, { criteria: [{ criterionId: "a", tests: [t("first", "AC-1.2"), t("second", "AC-1.2")] }] }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("AC-1.2");
    expect(w.store.criterionTestEvidence("i1")).toEqual(snapshot);
  });

  test("missingCases counts only links under current non-manual criteria, as the gate does", async () => {
    const files = { "tests/a.test.ts": "it(\"does work\", () => {})\nit(\"other\", () => {})" };
    const w = await fresh([["AC-1.1", "a"], ["AC-2.1", "b"]], files);
    // A link for a criterion the item no longer has, and one stored under a [Manual] criterion.
    w.store.replaceCriterionTestEvidence("i1", [
      { criterionId: "gone", manual: false, tests: [{ name: "other", file: "tests/a.test.ts", caseId: "AC-2.1" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-01-01T00:00:00Z" },
      { criterionId: "m", manual: false, tests: [{ name: "other", file: "tests/a.test.ts", caseId: "AC-2.1" }], baseSatisfiedReason: null, recordedHead: "head1", sourceLinkHead: "head1", recordedAt: "2026-01-01T00:00:00Z" },
    ]);
    const answer = out(await rec(w, "a", [t("does work", "AC-1.1")]));
    expect(answer.missingCases).toEqual(["AC-2.1"]);
    const verified = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "x", manual: false }, { id: "b", text: "y", manual: false }, { id: "m", text: "z", manual: true }] } as never }), deps: w.deps }) as Fail;
    expect(/planned cases without a linked test at head1: ([^;]*)/.exec(verified.message)![1]).toBe(answer.missingCases.join(", "));
  });

  test("a checklist failure during a removal or a mixed request keeps the stored evidence, reports it, and the next call refreshes the checklist", async () => {
    const chg = request();
    const w = Object.assign(await world({ body: PR_BODY, change: chg }, true, planBody()), { chg });
    await rec(w, "a", [t("does work", "AC-1.1"), t("also works", "AC-1.2")]);
    const original = w.deps.codeHost!.setChangeChecklist.bind(w.deps.codeHost);
    let failing = true;
    w.deps.codeHost!.setChangeChecklist = async (input) => { if (failing) { failing = false; throw new Error("GitHub incident"); } return original(input); };
    const recordings = () => w.store.events().read().filter((event) => event.type === "criterion.testsRecorded").length;
    const before = recordings();
    // Remove a link of a and record the first link of b in one request.
    const result = await direct(w, { remove: [{ criterionId: "a", caseId: "AC-1.1" }], criteria: [{ criterionId: "b", tests: [t("other", "AC-2.1")] }] }) as Pass;
    expect(result.status).toBe("pass");
    expect(JSON.stringify(result.output)).toContain("GitHub incident");
    expect(byCase(w, "a")).toEqual(["AC-1.2:also works:tests/a.test.ts"]);
    expect(byCase(w, "b")).toEqual(["AC-2.1:other:tests/a.test.ts"]);
    expect(checklistEntry(w, "a")).toContain("does work");
    expect(recordings()).toBe(before + 1);
    // The next recording rewrites the checklist from the stored evidence.
    await rec(w, "a", [t("also works", "AC-1.2")]);
    expect(checklistEntry(w, "a")).not.toContain("does work");
    expect(checklistEntry(w, "b")).toContain("other");
  });

  test("a refused removal writes nothing, also when the checklist is out of date; the next recording refreshes it", async () => {
    const chg = request();
    const w = Object.assign(await world({ body: PR_BODY, change: chg }, true, planBody()), { chg });
    await rec(w, "a", [t("does work", "AC-1.1")]);
    const original = w.deps.codeHost!.setChangeChecklist.bind(w.deps.codeHost);
    let failures = 1;
    w.deps.codeHost!.setChangeChecklist = async (input) => { if (failures > 0) { failures -= 1; throw new Error("GitHub incident"); } return original(input); };
    expect(JSON.stringify((await rm(w, { criterionId: "a", caseId: "AC-1.1" }) as Pass).output)).toContain("GitHub incident");
    expect(tests(w, "a")).toEqual([]);
    const writes = checklists(w);
    expect((await rm(w, { criterionId: "a", caseId: "AC-1.1" })).status).toBe("fail");
    expect(checklists(w)).toBe(writes);
    expect(checklistEntry(w, "a")).toContain("does work");
    await rec(w, "b", [t("other", "AC-2.1")]);
    expect(checklistEntry(w, "a")).not.toContain("does work");
  });

  test("the exit gate does not write the checklist when it fails", async () => {
    const chg = request();
    const w = Object.assign(await world({ body: PR_BODY, change: chg }, true, planBody()), { chg });
    const writes = checklists(w);
    const verified = await run("change.criterionTestsVerified", { context: ctx({ item: { criteria: [{ id: "a", text: "x", manual: false }] } as never }), deps: w.deps }) as Fail;
    expect(verified.status).toBe("fail");
    expect(checklists(w)).toBe(writes);
  });

  test("an older checklist write that finishes after a removal cannot leave the removed test in the pull request", async () => {
    const chg = request();
    const w = Object.assign(await world({ body: PR_BODY, change: chg }, true, planBody()), { chg });
    const original = w.deps.codeHost!.setChangeChecklist.bind(w.deps.codeHost);
    let release!: () => void;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const atWrite = new Promise<void>((resolve) => { reached = resolve; });
    let first = true;
    w.deps.codeHost!.setChangeChecklist = async (input) => {
      if (first) { first = false; reached(); await paused; }
      return original(input);
    };
    const recording = rec(w, "a", [t("does work", "AC-1.1")]);
    await atWrite;
    expect(byCase(w, "a")).toEqual(["AC-1.1:does work:tests/a.test.ts"]);
    const removal = rm(w, { criterionId: "a", caseId: "AC-1.1" });
    await afterReactions();
    release();
    expect((await recording).status).toBe("pass");
    expect((await removal).status).toBe("pass");
    expect(tests(w, "a")).toEqual([]);
    expect(checklistEntry(w, "a")).not.toContain("does work");
  });

  test("AC-31.1/32.1/33.1: the description states the merge, removal and answer", () => {
    const description = registry.require("change.recordCriterionTests").description!;
    expect(description).toContain("adds it or replaces only that case's");
    expect(description).toMatch(/other cases[^.]*stay/i);
    expect(description).toContain("name appears in its file as written, optionally qualified by its class");
    expect(description).toMatch(/remove[^.]*caseId/);
    expect(description).toContain("name and file");
    expect(description).toMatch(/answer lists[^.]*linked[^.]*missing/i);
    expect(description).toContain("(linked, per criterion of the call)");
    expect(description).toContain("(missingCases,");
  });

  test("AC-34.1: with no plan the missing list is empty", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    const recorded = out(await rec(w, "a", [t("loose")]));
    expect(recorded.linked).toEqual([{ criterionId: "a", caseIds: [] }]);
    expect(recorded.missingCases).toEqual([]);
    expect(out(await rm(w, { criterionId: "a", name: "loose", file: "tests/a.test.ts" })).missingCases).toEqual([]);
  });

  test("AC-34.2: an unreadable plan is treated as no plan", async () => {
    const broken = `${BODY}\n<!-- conveyor:test-plan:start -->\n\`\`\`json\n{not json\n\`\`\`\n<!-- conveyor:test-plan:end -->\n`;
    const bad = await world({ body: PR_BODY }, true, broken);
    const result = await rec(bad, "a", [t("loose")]);
    expect(result.status).toBe("pass");
    expect(out(result).missingCases).toEqual([]);
  });
});

describe("recordCriterionTests todo reminder", () => {
  const stages = [
    { id: "build", actions: [{ task: "agent.run" }], exitGate: [{ task: "workspace.pushed" }] },
    { id: "inspect", actions: [], exitGate: [{ task: "change.findingsResolved" }] },
  ];
  const withStages = (w: Awaited<ReturnType<typeof world>>): TaskDeps => ({
    ...w.deps, config: { pipelines: { p: { stages } }, repositories: { repo: { pipeline: "p" } } } as never,
  });
  const record = (w: Awaited<ReturnType<typeof world>>, stageId: string, input: unknown = { headSha: "head1", criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] }, withHead = true) => dispatchTool(
    { name: "change.recordCriterionTests", input, actor: { id: "kaveh" } as never, grant: { runId: "run1", stageId, issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
    { registry, deps: () => withStages(w), liveHeadSha: async () => (withHead ? "head1" : null), store: w.store },
  ) as Promise<Record<string, unknown>>;
  const setList = (w: Awaited<ReturnType<typeof world>>, items: Array<{ id: string; text: string; status: "pending" | "in_progress" | "done" }>) =>
    new ItemTodos(w.store.sqlite()).set("i1", items, "run1", "2026-10-03T10:00:00.000Z");
  const open = [{ id: "t1", text: "First", status: "done" as const }, { id: "t2", text: "Second", status: "pending" as const }, { id: "t3", text: "Third", status: "in_progress" as const }];

  test("AC-30.1: the reply names the current todo, with or without a pull request", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    setList(w, open);
    const reply = await record(w, "build");
    expect(reply).toMatchObject({ headSha: "head1", missingCases: [] });
    expect(reply.todoReminder).toContain('"Third"');
    setList(w, [open[0]!, open[1]!]);
    expect((await record(w, "build")).todoReminder).toContain('"Second"');
    const early = await world({}, false, BODY);
    setList(early, open);
    const reply2 = await record(early, "build", { criteria: [{ criterionId: "a", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] }, false);
    expect(reply2).toMatchObject({ headSha: null });
    expect(reply2.todoReminder).toContain('"Third"');
  });

  test("AC-31.1: the reply reports how many todos are still open", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    setList(w, [{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "in_progress" }, { id: "c", text: "C", status: "pending" }, { id: "d", text: "D", status: "pending" }]);
    expect(await record(w, "build")).toMatchObject({ todoReminder: expect.stringContaining("3 still open") });
    setList(w, [{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "done" }]);
    const done = (await record(w, "build")).todoReminder as string;
    expect(done).toContain("0 still open");
    expect(done).not.toContain("no todo list");
  });

  test("AC-32.1: one line that tells the agent to mark finished todos done, the same every time", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    setList(w, [{ id: "t1", text: "Only", status: "in_progress" }]);
    const first = (await record(w, "build")).todoReminder as string;
    expect(first).not.toContain("\n");
    expect(first).toContain("Mark finished todos done with todo.update");
    expect((await record(w, "build")).todoReminder).toBe(first);
  });

  test("AC-33.1: without a todo list the reply asks for one", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    for (const prepare of [() => {}, () => setList(w, [])]) {
      prepare();
      const text = (await record(w, "build")).todoReminder as string;
      expect(text).toContain("no todo list");
      expect(text).toContain("todo.set");
      expect(text).not.toContain("still open");
      expect(text).not.toContain("current");
    }
  });

  test("AC-34.1: outside the implementation stage the reply has no reminder", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    for (const stageId of ["inspect", "somewhere-else"]) {
      for (const prepare of [() => setList(w, open), () => w.store.sqlite().query("DELETE FROM item_todos").run()]) {
        prepare();
        const reply = await record(w, stageId);
        expect(reply).not.toHaveProperty("todoReminder");
        expect(Object.keys(reply).sort()).toEqual(["headSha", "linked", "missingCases"]);
      }
    }
  });

  test("AC-34.2: a failed recording has no reminder", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    setList(w, open);
    const error = await record(w, "build", { headSha: "head1", criteria: [{ criterionId: "unknown", tests: [{ name: "x", file: "tests/a.test.ts" }] }] }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("no evidence was recorded");
    expect((error as Error).message).not.toContain("Third");
    expect((error as Error).message).not.toContain("todo");
  });

  test("AC-35.1: the reminder leaves the stored list and the event log unchanged", async () => {
    const w = await world({ body: PR_BODY }, true, BODY);
    setList(w, open);
    const todos = new ItemTodos(w.store.sqlite());
    const changed = () => (w.store.sqlite().query("SELECT COUNT(*) AS n FROM events WHERE type = 'todo.changed'").get() as { n: number }).n;
    const before = todos.get("i1");
    const events = changed();
    expect(await record(w, "build")).toHaveProperty("todoReminder");
    expect(todos.get("i1")).toEqual(before);
    expect(changed()).toBe(events);
  });
});

describe("the pull request checklist layout", () => {
  test("the checklist is read in the new and the old pull request layout", async () => {
    const list = formatAcceptanceCriteria([{ id: "AC-1", text: "A", completed: true }, { id: "AC-2", text: "B" }]);
    const criteria = `<!-- conveyor:acceptance-criteria:start -->\n${list}\n<!-- conveyor:acceptance-criteria:end -->\n`;
    const description = "<!-- conveyor:description:start -->\nText\n<!-- conveyor:description:end -->\n";
    const old = `Closes #8\n${description}\n${criteria}`;
    const current = `Closes #8\n${description}\n<details>\n<summary>Acceptance criteria</summary>\n\n${criteria}\n</details>\n`;
    for (const body of [old, current]) {
      const { checked, error } = projectedChecklist(body);
      expect(error).toBeNull();
      expect([...checked]).toEqual([["AC-1", true], ["AC-2", false]]);
    }
    let stored = old;
    const transport: GitHubTransport = {
      async request<T>(request: GitHubTransportRequest): Promise<T> {
        if (request.method === "PATCH") stored = (request.body as { body: string }).body;
        return { number: 8, body: stored } as T;
      },
    };
    await new GitHubAdapter(transport, "conveyor").setPullRequestChecklist("o/r", 8, formatAcceptanceCriteria([{ id: "AC-1", text: "A", completed: true }, { id: "AC-2", text: "B", completed: true }]));
    const parsed = parseManagedSections(stored);
    expect(parsed.sections["acceptance-criteria"]).toBeDefined();
    expect(parsed.sections.description).toBe("Text");
    expect(stored.split("conveyor:acceptance-criteria:start").length - 1).toBe(1);
    expect(stored.split("conveyor:description:start").length - 1).toBe(1);
    expect(projectedChecklist(stored).checked.get("AC-2")).toBe(true);
    const start = stored.indexOf("<details>");
    expect(start).toBeGreaterThan(stored.indexOf("conveyor:description:end"));
    expect(stored.indexOf("conveyor:acceptance-criteria:start")).toBeGreaterThan(start);
    expect(stored.indexOf("conveyor:acceptance-criteria:end")).toBeLessThan(stored.indexOf("</details>"));
    expect(stored).not.toContain("<details open");
  });
});
