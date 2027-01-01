import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { CiRerunDeferredError, CiRerunRejectedError, type CiChange, type CiLinkedTarget, CiLinkNotFoundError, type CiDefinition, type CiProvider, type CiRun } from "../../src/app/ci-provider";
import type { ChangeDelivery, ChangeRequest, CodeHost } from "../../src/codehost/types";
import { configSchema } from "../../src/config/schema";
import { RepositoryPausedError } from "../../src/core/repository-pause";
import { StaleEpochError } from "../../src/db/journal";
import { AdvisoryCiWatches } from "../../src/app/advisory-ci";
import { GitHubActionsCiProvider } from "../../src/plugins/github/ci/actions";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { ConveyorStore } from "../../src/db/store";
import { StageExecutor } from "../../src/engine/stage-executor";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ChangeContext, CiContext, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { compilePipeline } from "../../src/tasks/plan";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
// ci.passed keeps its gate facts in the store: a call that brings neither dependencies nor a journal gets a fresh world's.
// A caller that supplies a journal must supply the dependencies of the same world.
const run = async (name: string, args: Record<string, unknown>) =>
  runTask(registry.require(name), {
    config: {}, instance: { id: name, stage: "impl", idempotencyKey: "k", resumed: false },
    ...(name === "ci.passed" && !args.deps && !args.journal ? { deps: (await world()).deps } : {}), ...args,
  } as never);
type Pass = Extract<TaskResult, { status: "pass" }>;
type Fail = Extract<TaskResult, { status: "fail" }>;
type Pending = Extract<TaskResult, { status: "pending" }>;

const ID = "github:o/r#pr-5";
const PR_URL = "https://x/pull/5";
const T0 = Date.parse("2026-01-01T00:10:00.000Z");

class FakeCi implements CiProvider {
  runs: CiRun[] = [];
  waiting: string[] = [];
  definition: CiDefinition = { defined: true, provable: true, summary: "workflow ci.yml (pull_request)" };
  logs: Record<string, string> = {};
  calls: string[] = [];
  onRerun: (run: CiRun) => void = () => {};
  /** Errors the next rerun calls throw, in order; null lets that call succeed. */
  rerunErrors: Array<Error | null> = [];
  /** Errors thrown after the provider accepted the rerun: the response was lost. */
  lostResponses: Error[] = [];
  /** Runs reported for a commit, instead of `runs`. */
  byCommit: Record<string, CiRun[]> = {};
  /** Called with the run id when a rerun is requested, before the provider reacts. */
  beforeRerun: (runId: string) => void = () => {};
  async start(change: CiChange, commit: string, retryWindowMs: number, now: number) {
    this.calls.push(`start ${change.changeId}@${commit} ${retryWindowMs} ${now}`);
    return this.waiting;
  }
  async list(_change: CiChange, commit: string) { this.calls.push(`list@${commit}`); return this.byCommit[commit] ?? this.runs; }
  async rerun(_change: CiChange, runId: string) {
    this.calls.push(`rerun ${runId}`);
    this.beforeRerun(runId);
    const failure = this.rerunErrors.shift();
    if (failure) throw failure;
    const target = this.runs.find((candidate) => candidate.id === runId);
    if (target) this.onRerun(target);
    const lost = this.lostResponses.shift();
    if (lost) throw lost;
  }
  async definitions(_change: CiChange, commit: string) { this.calls.push(`definitions@${commit}`); return this.definition; }
  async log(_change: CiChange, runId: string, lines?: number) {
    this.calls.push(`log ${runId} ${lines}`);
    const failure = this.logErrors[runId];
    if (failure) throw failure;
    return this.logs[runId] ?? "";
  }
  /** Jobs and runs a link or an id can name, by the text that names them, and the repository they belong to. */
  targets: Array<{ repository: string; references: string[]; target: CiLinkedTarget }> = [];
  fullLogs: Record<string, string> = {};
  logErrors: Record<string, Error> = {};
  async fullLog(_change: CiChange, runId: string) { this.calls.push(`full ${runId}`); return this.fullLogs[runId] ?? this.logs[runId] ?? ""; }
  async linked(repository: string, reference: string): Promise<CiLinkedTarget> {
    this.calls.push(`linked ${repository} ${reference}`);
    const found = this.targets.find((entry) => entry.repository === repository && entry.references.includes(reference));
    if (!found) throw new CiLinkNotFoundError(`${reference} is not a job or run of ${repository}`);
    return found.target;
  }
}

const ciRun = (name: string, state: CiRun["state"], over: Partial<CiRun> = {}): CiRun => ({
  id: `id-${name}`, name, state, url: `https://ci/${name}`, canRerun: false, hasLog: true, ...over,
});

const request = (over: Partial<ChangeRequest> = {}): ChangeRequest => ({
  id: ID, number: 5, url: PR_URL, state: "open", headSha: "head1", draft: false, mergeable: true, ...over,
});

function host(state: { change: ChangeRequest }): CodeHost {
  return {
    async getChange() { return state.change; },
    async listReviewArtifacts() { return []; },
    async listReviewThreadStates() { return []; },
    async getChangeDelivery(): Promise<ChangeDelivery> {
      const change = state.change;
      return {
        change, checks: [],
        pullRequest: {
          number: change.number, url: change.url, state: change.state, merged: false, mergedAt: null, mergeCommitSha: null,
          draft: false, mergeState: null, headBranch: "conveyor/7", headSha: change.headSha, baseBranch: "main",
        },
      };
    },
  } as unknown as CodeHost;
}

async function world(options: { ignoreChecks?: string[]; withChange?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-ci-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "T", body: "",
    sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.activateEnrollment("i1");
  if (options.withChange !== false) store.upsertPullRequest({ issueId: "i1", id: ID, number: 5, url: PR_URL, state: "open" });
  const provider = new FakeCi();
  const changeState = { change: request() };
  const notes: Array<[string, string]> = [];
  const watches: unknown[] = [];
  const clock = { now: T0 };
  const deps: TaskDeps = {
    store, config: { repositories: { repo: { ci: { ignoreChecks: options.ignoreChecks ?? [], flaky: { maxReruns: 1, fileIssues: true } } } } } as never, items: {} as never,
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1", sourceGuidance: "", git: {} as never, workspaces: {} as never,
    codeHost: host(changeState),
    ci: { provider: () => provider, watchAdvisory: (input) => { watches.push(input); } },
    notify: (message, stage) => { notes.push([stage, message]); },
    clock: () => new Date(clock.now),
  };
  return { store, deps, provider, changeState, notes, watches, clock, dbPath: path.join(root, "db.sqlite") };
}

/** A restart: the same SQLite file reopened with a fresh provider that reports what the test sets. */
async function restarted(w: Awaited<ReturnType<typeof world>>) {
  w.store.close();
  const store = await ConveyorStore.open(w.dbPath);
  const provider = new FakeCi();
  return { ...w, store, provider, deps: { ...w.deps, store, ci: { provider: () => provider, watchAdvisory: () => {} } } as TaskDeps };
}

const change = (over: Partial<ChangeContext> = {}): ChangeContext => ({
  ref: { provider: "github", id: ID, number: 5 }, url: PR_URL, state: "open", draft: false,
  headSha: "head1", baseBranch: "main", mergeable: "yes", mergeCommitSha: null, criteria: [], projectedCriterionIds: [], projectionError: null, findings: [], reviewThreads: { importedHeadSha: "head1", threads: [] }, ...over,
});
const repository = (ciMode: "required" | "advisory" | "disabled" = "required"): Partial<TaskContext> => ({
  repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode, systemLabels: [] },
});
const ci = (over: Partial<CiContext> = {}): CiContext => ({
  headSha: "head1", defined: true, definitionProvable: true, definitionSummary: "workflow ci.yml", runs: [],
  observedAt: new Date(T0).toISOString(), firstSeenAt: new Date(T0 - 300_000).toISOString(), reruns: [], awaitingStart: [], ...over,
});
const crun = (name: string, state: CiContext["runs"][number]["state"], over: Partial<CiContext["runs"][number]> = {}): CiContext["runs"][number] => ({
  id: `id-${name}`, name, state, url: `https://ci/${name}`, rerunnable: false, hasLog: true, log: null, ...over,
});
const gateCtx = (snapshot: CiContext | null, over: Partial<TaskContext> = {}): Partial<TaskContext> => ({
  ...repository(), change: change(), ci: snapshot as never, ...over,
});

describe("ci.load", () => {
  test("loads nothing without a change request", async () => {
    const w = await world({ withChange: false });
    const out = (await run("ci.load", { context: {}, deps: w.deps }) as Pass).output;
    expect(out).toBeNull();
    expect(w.provider.calls).toEqual([]);
  });

  test("lists the runs of the current head, excluding ignored checks, with the definition", async () => {
    const w = await world({ ignoreChecks: ["Lint"] });
    w.provider.runs = [ciRun("Tests", "running"), ciRun("Lint", "failed"), ciRun("Cancelled", "cancelled", { canRerun: true, hasLog: false })];
    const out = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
    expect(out.headSha).toBe("head1");
    expect(out.runs.map((r) => r.name)).toEqual(["Tests", "Cancelled"]);
    expect(out.runs[1]).toMatchObject({ state: "cancelled", rerunnable: true, hasLog: false, log: null });
    expect(out).toMatchObject({ defined: true, definitionProvable: true, definitionSummary: "workflow ci.yml (pull_request)", reruns: [], awaitingStart: [] });
    expect(w.provider.calls).toContain("list@head1");
    expect(w.provider.calls).toContain("definitions@head1");
    expect(w.provider.calls.some((call) => call.startsWith("start") || call.startsWith("rerun"))).toBe(false);
  });

  test("first-seen is durable per head; observedAt is the load time", async () => {
    const w = await world();
    const load = async (head = "head1") => (await run("ci.load", { context: { change: change({ headSha: head }) }, deps: w.deps }) as Pass).output as CiContext;
    const first = await load();
    expect(first.firstSeenAt).toBe(new Date(T0).toISOString());
    expect(first.observedAt).toBe(new Date(T0).toISOString());
    w.clock.now += 90_000;
    const again = await load();
    expect(again.firstSeenAt).toBe(new Date(T0).toISOString());
    expect(again.observedAt).toBe(new Date(T0 + 90_000).toISOString());
    expect((await load("head2")).firstSeenAt).toBe(new Date(T0 + 90_000).toISOString());
  });

  test("reads bounded focused logs only for failed or cancelled runs that have one", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed"), ciRun("Ok", "passed"), ciRun("Ext", "failed", { hasLog: false })];
    w.provider.logs["id-Tests"] = "##[error]boom";
    const out = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
    expect(out.runs.map((r) => [r.name, r.log])).toEqual([["Tests", "##[error]boom"], ["Ok", null], ["Ext", null]]);
    expect(w.provider.calls.filter((call) => call.startsWith("log"))).toEqual(["log id-Tests 200"]);
  });

  test("keeps all failed runs' logs within one budget, failing blocks first", async () => {
    const w = await world();
    w.provider.runs = ["Tests", "Full suite", "Android"].map((name) => ciRun(name, "failed"));
    const log = ["❌ a_test.dart: hides the button (failed)", "Expected: nothing", "…", ...Array.from({ length: 200 }, (_, i) => `✅ ${"passing ".repeat(25)}${i}`)].join("\n");
    for (const run of w.provider.runs) w.provider.logs[run.id] = log;
    const out = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
    const total = out.runs.reduce((sum, r) => sum + Buffer.byteLength(r.log ?? ""), 0);
    expect(total).toBeLessThanOrEqual(24 * 1024);
    for (const r of out.runs) expect(r.log).toContain("Expected: nothing");
  });

  test("a log that cannot be read does not fail the load", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed")];
    w.provider.log = async () => { throw new Error("gone"); };
    const out = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
    expect(out.runs[0]!.log).toBe("(log unavailable: gone)");
  });

  test("preserves a never-started failure without reading its unavailable log", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed", { neverStarted: { annotation: "Account billing stopped this job." } })];
    w.provider.log = async () => { throw new Error("HTTP 404"); };

    const out = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;

    expect(out.runs[0]).toMatchObject({ neverStarted: { annotation: "Account billing stopped this job." }, log: null });
    expect(w.provider.calls.filter((call) => call.startsWith("log"))).toEqual([]);
  });

  test("exposes started label-triggered checks that have not registered a run yet", async () => {
    const w = await world();
    w.provider.waiting = ["Web", "Android"];
    w.provider.runs = [ciRun("Android", "running")];
    await run("ci.start", { context: gateCtx(ci({ runs: [] })), deps: w.deps });
    const out = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
    expect(out.awaitingStart).toEqual(["Web"]);
  });
});

describe("ci.start", () => {
  test("starts label-triggered runs for the head, announces once per head and invalidates ci", async () => {
    const w = await world();
    const context = gateCtx(ci({ runs: [crun("Tests", "running")] }));
    expect(registry.require("ci.start").invalidates).toEqual(["ci"]);
    expect((await run("ci.start", { context, deps: w.deps })).status).toBe("pass");
    expect(w.provider.calls).toContain(`start 5@head1 600000 ${T0}`);
    expect(w.notes).toEqual([["impl", `CI started for head1: ${PR_URL}/checks\n- Tests: https://ci/Tests`]]);
    await run("ci.start", { context, deps: w.deps });
    expect(w.notes).toHaveLength(1);
    const moved = gateCtx(ci({ headSha: "head2", runs: [] }), { change: change({ headSha: "head2" }) });
    w.provider.waiting = ["Web"];
    await run("ci.start", { context: moved, deps: w.deps });
    expect(w.notes).toHaveLength(2);
    expect(w.notes[1]![1]).toContain("- Web: starting");
  });

  test("reruns a cancelled rerunnable run once per head and name, across a restart", async () => {
    const w = await world();
    const cancelled = gateCtx(ci({ runs: [crun("Tests", "cancelled", { rerunnable: true }), crun("Fixed", "cancelled", { rerunnable: false })] }));
    await run("ci.start", { context: cancelled, deps: w.deps });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual(["rerun id-Tests"]);
    // A restart is a new process over the same database.
    await run("ci.start", { context: cancelled, deps: w.deps });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual(["rerun id-Tests"]);
    const next = gateCtx(ci({ headSha: "head2", runs: [crun("Tests", "cancelled", { rerunnable: true })] }), { change: change({ headSha: "head2" }) });
    await run("ci.start", { context: next, deps: w.deps });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toHaveLength(2);
  });

  test("keeps a cancelled rerun eligible when its write is deferred by a repository pause", async () => {
    const w = await world();
    const cancelled = gateCtx(ci({ runs: [crun("Tests", "cancelled", { rerunnable: true })] }));
    w.provider.runs = [ciRun("Tests", "cancelled", { canRerun: true })];
    w.provider.onRerun = () => { throw new RepositoryPausedError(); };

    await expect(run("ci.start", { context: cancelled, deps: w.deps })).rejects.toBeInstanceOf(RepositoryPausedError);
    expect(w.store.executions().ciMarks("i1", "head1", "rerun")).toEqual([]);
    expect(w.store.executions().ciMarks("i1", "head1", "rerun-id")).toEqual([]);

    w.provider.onRerun = () => {};
    await expect(run("ci.start", { context: cancelled, deps: w.deps })).resolves.toMatchObject({ status: "pass" });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual(["rerun id-Tests", "rerun id-Tests"]);
  });

  test("advisory mode also starts the durable watch; required mode does not", async () => {
    const w = await world();
    await run("ci.start", { context: gateCtx(ci(), repository("advisory")), deps: w.deps });
    expect(w.watches).toEqual([{ itemId: "i1", headSha: "head1", stage: "impl", changeId: "5", changeUrl: PR_URL }]);
    await run("ci.start", { context: gateCtx(ci(), repository("required")), deps: w.deps });
    expect(w.watches).toHaveLength(1);
  });

  test("fails without a change request", async () => {
    const w = await world();
    const result = await run("ci.start", { context: { ...repository(), change: null, ci: null }, deps: w.deps }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("No change request");
  });
});

describe("ci.defined", () => {
  test("passes when CI is defined for the head", async () => {
    expect((await run("ci.defined", { context: gateCtx(ci()) })).status).toBe("pass");
  });
  test("fails blocked when no definition applies", async () => {
    const result = await run("ci.defined", { context: gateCtx(ci({ defined: false, definitionSummary: "No workflow runs for pull requests or pushes" })) }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("no applicable CI definition");
    expect(result.message).toContain("No workflow runs");
    expect(result.route).toEqual({ stop: "blocked" });
  });
  test("an unprovable definition also fails blocked", async () => {
    const result = await run("ci.defined", { context: gateCtx(ci({ defined: false, definitionProvable: false, definitionSummary: "HTTP 502" })) }) as Fail;
    expect(result.message).toContain("could not be verified");
    expect(result.route).toEqual({ stop: "blocked" });
  });
  test("is a pure check", () => {
    const definition = registry.require("ci.defined");
    expect(definition).toMatchObject({ kind: "check", reads: ["change", "ci"], writes: [], invalidates: [] });
  });
});

describe("ci.passed", () => {
  const SETTLED = new Date(T0 - 300_000).toISOString();
  test("declares the ciPassed task checkpoint and a 3h wait polled each minute", () => {
    expect(registry.require("ci.passed")).toMatchObject({
      kind: "check", checkpoint: { name: "ciPassed", scope: "task" }, defaultWait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 },
    });
  });

  test("is pending during the settle window (30 s by default) even with no runs, then passes", async () => {
    const early = ci({ firstSeenAt: new Date(T0 - 10_000).toISOString() });
    const result = await run("ci.passed", { context: gateCtx(early) }) as Pending;
    expect(result.status).toBe("pending");
    expect(result.message).toContain("head1");
    expect((await run("ci.passed", { context: gateCtx(ci({ firstSeenAt: SETTLED })) })).status).toBe("pass");
  });

  test("the settle window is configurable with settleSeconds", async () => {
    const snapshot = ci({ firstSeenAt: new Date(T0 - 30_000).toISOString() });
    expect((await run("ci.passed", { context: gateCtx(snapshot), config: { settleSeconds: 10 } })).status).toBe("pass");
    expect((await run("ci.passed", { context: gateCtx(snapshot), config: { settleSeconds: 60 } })).status).toBe("pending");
  });

  test("is pending while runs are queued or running, or a started check has not registered", async () => {
    const running = await run("ci.passed", { context: gateCtx(ci({ runs: [crun("Tests", "running"), crun("Lint", "queued"), crun("Done", "passed")] })) }) as Pending;
    expect(running.status).toBe("pending");
    expect(running.message).toContain("Tests");
    expect(running.message).toContain("Lint");
    expect(running.message).not.toContain("Done");
    const awaiting = await run("ci.passed", { context: gateCtx(ci({ awaitingStart: ["Web"] })) }) as Pending;
    expect(awaiting.status).toBe("pending");
    expect(awaiting.message).toContain("Web to start");
  });

  test("while runs are unfinished, waits for the head's CI to finish or the change to move", async () => {
    const running = await run("ci.passed", { context: gateCtx(ci({ runs: [crun("Tests", "running")] })) }) as Pending;
    expect({ waitFor: running.waitFor, after: running.after }).toEqual({ waitFor: { kind: "ci", topics: ["ci:o/r:head1", "change:o/r:5"] }, after: undefined });
  });

  test("with nothing unfinished, only the settle window remains and it looks again when that ends", async () => {
    const settling = await run("ci.passed", { context: gateCtx(ci({ firstSeenAt: new Date(T0 - 10_000).toISOString(), runs: [crun("Tests", "passed")] })) }) as Pending;
    expect({ waitFor: settling.waitFor, after: settling.after }).toEqual({ waitFor: { kind: "ci", topics: ["ci:o/r:head1", "change:o/r:5"] }, after: 20_000 });
  });

  test("fails with focused logs and a retry route when a run failed", async () => {
    const snapshot = ci({ runs: [crun("Tests", "failed", { log: "##[error]boom" }), crun("Lint", "passed"), crun("Ext", "failed", { hasLog: false, url: null })] });
    const result = await run("ci.passed", { context: gateCtx(snapshot) }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.route).toBeUndefined();
    expect(result.message).toContain("Tests (failed)");
    expect(result.message).toContain("Ext (failed)");
    const details = result.details as { requiredFixes: string[]; evidence: string[] };
    expect(details.requiredFixes[0]).toContain('"Tests"');
    expect(details.requiredFixes[0]).toContain("ci.getLogs");
    expect(details.evidence[0]).toContain("### Tests — failed");
    expect(details.evidence[0]).toContain("##[error]boom");
  });

  test("raises infrastructure retry for a never-started required check with its annotation", async () => {
    const snapshot = ci({ runs: [crun("Tests", "failed", { neverStarted: { annotation: "Account billing stopped this job." } })] });

    await expect(run("ci.passed", { context: gateCtx(snapshot) })).rejects.toMatchObject({
      name: "InfrastructureError",
      message: expect.stringContaining("Account billing stopped this job."),
    });
  });

  test("uses a check name instead of an unavailable log when a never-started check has no annotation", async () => {
    const snapshot = ci({ runs: [crun("Tests", "failed", { neverStarted: { annotation: null }, log: "(log unavailable: GitHub API GET repos/o/r/actions/jobs/1/logs failed: gh: Not Found (HTTP 404))" })] });

    await expect(run("ci.passed", { context: gateCtx(snapshot) })).rejects.toThrow('CI check "Tests" never started.');
  });

  test("does not record a never-started check as a repeated required-CI failure", async () => {
    const w = await world();
    const normal = ci({ runs: [crun("Tests", "failed", { log: "##[error] creates a widget" })] });
    const neverStarted = ci({ runs: [crun("Tests", "failed", { neverStarted: { annotation: null } })] });
    const context = (snapshot: CiContext) => gateCtx(snapshot, {
      run: {
        stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3,
        taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null,
      },
    });
    // Each attempt is a new head: a changed, missing or interrupted diagnosis is a first failure there.
    const attempt = (id: string, snapshot: CiContext) => run("ci.passed", {
      context: context({ ...snapshot, headSha: `head-${id}` }), issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
    });

    expect((await attempt("ordinary", normal)) as Fail).not.toHaveProperty("route");
    await expect(attempt("unstarted", neverStarted)).rejects.toBeInstanceOf(InfrastructureError);
    expect((await attempt("ordinary-again", { ...normal, headSha: "head2" })) as Fail).toMatchObject({ route: { stop: "needs-intervention" } });
  });

  test("passes after a never-started infrastructure wait when a later run passes", async () => {
    const w = await world();
    const context = (snapshot: CiContext) => gateCtx(snapshot, {
      run: {
        stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3,
        taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null,
      },
    });
    // Each attempt is a new head: a changed, missing or interrupted diagnosis is a first failure there.
    const attempt = (id: string, snapshot: CiContext) => run("ci.passed", {
      context: context({ ...snapshot, headSha: `head-${id}` }), issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
    });

    await expect(attempt("unstarted", ci({ runs: [crun("Tests", "failed", { neverStarted: { annotation: null } })] }))).rejects.toBeInstanceOf(InfrastructureError);
    expect((await attempt("passed", ci({ runs: [crun("Tests", "passed")] })) as Pass).status).toBe("pass");
  });

  test("keeps an executed failed check on the required-CI failure route when its log is unavailable", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed")];
    w.provider.log = async () => { throw new Error("HTTP 404"); };
    const snapshot = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;

    const result = await run("ci.passed", { context: gateCtx(snapshot) }) as Fail;

    expect(result).toMatchObject({ status: "fail" });
    expect(result.route).toBeUndefined();
    expect(result.message).toContain("Tests (failed)");
    expect((result.details as { evidence: string[] }).evidence[0]).toContain("log unavailable: HTTP 404");
  });

  test("a failed check beside a queued or not-yet-registered check is pending and records nothing", async () => {
    const w = await world();
    const attempt = (id: string, snapshot: CiContext) => run("ci.passed", {
      context: gateCtx(snapshot, {
        run: { stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3, taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null },
      }),
      issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
    });
    const probe = () => w.store.executions().recordCiGateObservation({
      issueId: "i1", stage: "implementation", expectedEpoch: w.store.executions().stageEpoch("i1"), taskKey: "probe",
      headSha: "probe", outcome: "passed", fingerprint: null, checkNames: [], evidence: [], changeUrl: "u",
    }).previous;
    const failed = crun("Tests", "failed", { log: "##[error]boom" });
    const queued = await attempt("a", ci({ runs: [failed, crun("Lint", "queued")] })) as Pending;
    expect(queued.status).toBe("pending");
    expect(queued.message).toContain("Waiting for CI at head1");
    expect(queued.message).toContain("Lint");
    const unregistered = await attempt("b", ci({ awaitingStart: ["Deploy"], runs: [failed] })) as Pending;
    expect(unregistered.status).toBe("pending");
    expect(unregistered.message).toContain("Deploy to start");
    expect(probe()).toBeNull();
    const done = await attempt("c", ci({ runs: [failed, crun("Lint", "passed")] })) as Fail;
    expect(done.status).toBe("fail");
    expect(done.message).toContain("Tests");
  });

  test("an ignored check that has yet to register does not hold a failed check", async () => {
    const w = await world({ ignoreChecks: ["Deploy"] });
    const result = await run("ci.passed", {
      context: gateCtx(ci({ awaitingStart: ["Deploy"], runs: [crun("Tests", "failed", { log: "##[error]boom" })] }), {
        run: { stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3, taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null },
      }),
      issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: "ignored", resumed: false },
    }) as Fail;
    expect(result.status).toBe("fail");
    expect(result.message).toContain("Tests");
  });

  describe("a failure repeats only when an earlier correction named it", () => {
    const sequence = async () => {
      const w = await world();
      const runFor = (name: string, state: "failed" | "passed", log: string, head: string) => crun(name, state, { log, url: `https://ci/${name}/${head}` });
      const attempt = (id: string, headSha: string, runs: ReturnType<typeof crun>[]) => run("ci.passed", {
        context: gateCtx(ci({ headSha, runs }), {
          run: { stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3, taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null },
        }),
        issueId: "i1", journal: w.store.executions(), deps: w.deps,
        instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
      }) as Promise<Fail>;
      return { attempt, runFor };
    };

    test("AC-3.1: a check named at head1 repeats at head2 although the failing set changed", async () => {
      const { attempt, runFor } = await sequence();
      const first = await attempt("first", "head1", [runFor("Tests", "failed", "##[error] creates a widget", "head1"), runFor("Lint", "failed", "##[error] renders a card", "head1")]);
      expect(first.status).toBe("fail");
      expect(first.route).toBeUndefined();
      expect(first.message).toContain("Tests");
      expect(first.message).toContain("Lint");
      const second = await attempt("second", "head2", [runFor("Tests", "failed", "##[error] creates a widget", "head2"), runFor("Lint", "passed", "", "head2")]);
      expect(second.route).toEqual({ stop: "needs-intervention" });
      expect(second.message).toContain("same required CI failure repeated");
      expect(second.message).toContain("https://ci/Tests/head2");
      expect((second.details as { evidence: string[] }).evidence.join("\n")).toContain("##[error] creates a widget");
    });

    test("AC-3.2: a check no earlier correction named is an ordinary correction, even with an earlier check's error text", async () => {
      const { attempt, runFor } = await sequence();
      const log = "##[error] creates a widget";
      await attempt("one", "head1", [runFor("Tests", "failed", log, "head1"), runFor("Lint", "passed", "", "head1")]);
      const second = await attempt("two", "head2", [runFor("Tests", "passed", "", "head2"), runFor("Lint", "failed", log, "head2")]);
      expect(second.status).toBe("fail");
      expect(second.route).toBeUndefined();
      expect(second.message).not.toContain("same required CI failure repeated");
      const third = await attempt("three", "head3", [runFor("Tests", "passed", "", "head3"), runFor("Lint", "failed", log, "head3")]);
      expect(third.route).toEqual({ stop: "needs-intervention" });
      expect(third.message).toContain("same required CI failure repeated");
    });

    test("AC-4.1: the stop names every failed check of the current head with its link and says which repeated", async () => {
      const { attempt, runFor } = await sequence();
      await attempt("first", "head1", [runFor("Tests", "failed", "##[error] creates a widget", "head1"), runFor("Lint", "failed", "##[error] renders a card", "head1")]);
      const stop = await attempt("second", "head2", [
        runFor("Tests", "failed", "##[error] creates a widget", "head2"),
        runFor("Lint", "failed", "##[error] renders a table", "head2"),
        runFor("Build", "failed", "##[error] packaging broke", "head2"),
      ]);
      expect(stop.route).toEqual({ stop: "needs-intervention" });
      const line = (name: string) => stop.message.split("\n").find((text) => text.startsWith(`- ${name} `))!;
      expect(line("Tests")).toContain("https://ci/Tests/head2");
      expect(line("Tests")).toContain("repeated");
      expect(line("Lint")).toContain("https://ci/Lint/head2");
      expect(line("Lint")).not.toContain("repeated");
      expect(line("Build")).toContain("https://ci/Build/head2");
      expect(line("Build")).not.toContain("repeated");
      const details = stop.details as { requiredFixes: string[]; evidence: string[] };
      expect(details.requiredFixes).toHaveLength(3);
      expect(details.evidence).toHaveLength(3);
    });

    test("AC-1.1: the stop then shows the current head's error block for every failed check", async () => {
      const { attempt, runFor } = await sequence();
      await attempt("first", "head1", [runFor("Tests", "failed", "EARLIER-ONLY context line\n##[error] creates a widget", "head1"), runFor("Lint", "failed", "##[error] renders a card", "head1")]);
      const stop = await attempt("second", "head2", [runFor("Tests", "failed", "CURRENT-ONLY context line\n##[error] creates a widget", "head2"), runFor("Lint", "failed", "##[error] renders a table", "head2")]);
      expect(stop.route).toEqual({ stop: "needs-intervention" });
      const message = stop.message;
      expect(message.startsWith("The same required CI failure repeated.")).toBe(true);
      const correction = message.indexOf("An earlier correction at head1");
      expect(correction).toBeGreaterThan(message.indexOf("- Tests (https://ci/Tests/head2):"));
      expect(message.slice(correction)).toContain("\nTests (https://ci/Tests/head2):\nCURRENT-ONLY context line\n##[error] creates a widget");
      expect(message.slice(correction)).toContain("\nLint (https://ci/Lint/head2):\n##[error] renders a table");
      expect(message).not.toContain("EARLIER-ONLY context line");
      expect(message).not.toContain("renders a card");
    });
  });

  test("does not stop as a repeat when only the printed error differs behind an identical echoed script", async () => {
    const w = await world();
    const logFor = (printed: string) => ["##[group]Run echo \"ERROR: round $ID\"", "echo \"ERROR: round $ID\"", "##[endgroup]", printed].join("\n");
    const context = (headSha: string, printed: string) => gateCtx(ci({ headSha, runs: [crun("Tests", "failed", { log: logFor(printed) })] }), {
      run: {
        stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3,
        taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null,
      },
    });
    const attempt = (id: string, headSha: string, printed: string) => run("ci.passed", {
      context: context(headSha, printed), issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
    });

    expect((await attempt("first", "head1", "ERROR: round 1")) as Fail).toMatchObject({ status: "fail" });
    const second = await attempt("second", "head2", "ERROR: round 2") as Fail;
    expect(second.status).toBe("fail");
    expect(second.route).not.toEqual({ stop: "needs-intervention" });
    expect(second.message).not.toContain("same required CI failure repeated");
  });

  test("routes changed, missing, and pass-interrupted diagnostics back to implementation", async () => {
    const w = await world();
    const context = (snapshot: CiContext) => gateCtx(snapshot, {
      run: {
        stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3,
        taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null,
      },
    });
    // Each attempt is a new head: a changed, missing or interrupted diagnosis is a first failure there.
    const attempt = (id: string, snapshot: CiContext) => run("ci.passed", {
      context: context({ ...snapshot, headSha: `head-${id}` }), issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
    });
    const failure = (log: string | null, name = "Tests") => ci({ runs: [crun(name, "failed", { log })] });

    expect((await attempt("one", failure("##[error] renders the first card")) as Fail).route).toBeUndefined();
    expect((await attempt("two", failure("##[error] renders the second card")) as Fail).route).toBeUndefined();
    expect((await attempt("three", failure(null)) as Fail).route).toBeUndefined();
    expect((await attempt("four", failure(null)) as Fail).route).toBeUndefined();
    expect((await attempt("five", ci({ runs: [crun("Tests", "passed")] })) as Pass).status).toBe("pass");
    expect((await attempt("six", failure("##[error] renders the second card")) as Fail).route).toBeUndefined();
    expect((await attempt("seven", failure("##[error] renders the second card", "Lint")) as Fail).route).toBeUndefined();
  });

  test("never stops an item for the same failed run observed twice at one head, whatever its diagnostics", async () => {
    const w = await world();
    const snapshot = ci({ runs: [crun("Tests", "failed", { rerunnable: true, log: "##[error] creates a widget" })] });
    const attempt = (id: string) => run("ci.passed", {
      context: gateCtx(snapshot, {
        run: {
          stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3,
          taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null,
        },
      }),
      issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
    });

    expect((await attempt("first") as Fail).route).toBeUndefined();
    // The same head observed again is a rerun of the unchanged failure, never a repeat that stops for a person.
    expect((await attempt("second")).status).toBe("pending");
  });

  test("never stops an item for the same log-less failed run observed twice at one head", async () => {
    const w = await world();
    const snapshot = ci({ runs: [crun("Tests", "failed", { rerunnable: true, log: "(log unavailable: GitHub API GET repos/o/r/actions/jobs/1/logs failed: gh: Not Found (HTTP 404))" })] });
    const attempt = (id: string) => run("ci.passed", {
      context: gateCtx(snapshot, {
        run: {
          stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3,
          taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null,
        },
      }),
      issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: id, resumed: false },
    });

    expect((await attempt("first") as Fail).route).toBeUndefined();
    // The same head observed again is a rerun of the unchanged failure, never a repeat that stops for a person.
    expect((await attempt("second")).status).toBe("pending");
  });

  test("a cancelled rerunnable run not yet rerun is rerun once and keeps the gate pending; once rerun and cancelled again it stops blocked without promising a rerun", async () => {
    const w = await world();
    const cancelled = crun("Tests", "cancelled", { rerunnable: true });
    const first = await run("ci.passed", { context: gateCtx(ci({ runs: [cancelled] })), deps: w.deps }) as Pending;
    expect(first.status).toBe("pending");
    expect(first.message).toContain("Tests (rerun requested)");
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual(["rerun id-Tests"]);
    const second = await run("ci.passed", { context: gateCtx(ci({ runs: [cancelled], reruns: ["Tests"] })), deps: w.deps }) as Fail;
    expect(second.route).toEqual({ stop: "blocked" });
    expect(second.message).toContain("CI run Tests was cancelled at head1");
    expect(second.message).toContain("one rerun for this head was already used");
    expect(second.message).toMatch(/Rerun the check .* or push a new head/);
    expect(second.message).not.toContain("will be rerun");
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toHaveLength(1);
  });

  test("a real failure of another run on the head still retries and consumes a feedback cycle", async () => {
    const result = await run("ci.passed", { context: gateCtx(ci({ runs: [crun("Tests", "cancelled", { rerunnable: true }), crun("Lint", "failed")] })) }) as Fail;
    expect(result.route).toBeUndefined();
    expect(result.message).toContain("Lint (failed)");
  });

  test("logLines keeps only the last lines of a failed run's log", async () => {
    const log = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    const snapshot = ci({ runs: [crun("Tests", "failed", { log })] });
    const keep = async (config: Record<string, unknown>) => {
      const result = await run("ci.passed", { context: gateCtx(snapshot), config }) as Fail;
      return (result.details as { evidence: string[] }).evidence[0]!;
    };
    const dflt = await keep({});
    expect(dflt).toContain("line 99");
    expect(dflt).toContain("line 40");
    expect(dflt).not.toContain("line 39\n");
    const few = await keep({ logLines: 2 });
    expect(few).toContain("line 98");
    expect(few).not.toContain("line 97");
    expect(few).toContain("[Excerpt truncated by Conveyor.]");
  });

  test("logLines trims only the tail; the failing-test blocks of a focused log stay", async () => {
    const log = ["❌ a_test.dart: hides the button (failed)", "Expected: nothing", "…", ...Array.from({ length: 100 }, (_, i) => `line ${i}`)].join("\n");
    const result = await run("ci.passed", { context: gateCtx(ci({ runs: [crun("Tests", "failed", { log })] })), config: { logLines: 2 } }) as Fail;
    const evidence = (result.details as { evidence: string[] }).evidence[0]!;
    expect(evidence).toContain("Expected: nothing");
    expect(evidence).toContain("line 99");
    expect(evidence).not.toContain("line 97");
  });

  test("a cancelled run the provider cannot rerun stops blocked and says no rerun was possible", async () => {
    const result = await run("ci.passed", { context: gateCtx(ci({ runs: [crun("Tests", "cancelled")] })) }) as Fail;
    expect(result.route).toEqual({ stop: "blocked" });
    expect(result.message).toContain("CI run Tests was cancelled at head1");
    expect(result.message).toContain("could not rerun");
    expect(result.message).not.toContain("will be rerun");
  });

  test("passes when every run passed or was skipped after the settle window", async () => {
    expect((await run("ci.passed", { context: gateCtx(ci({ runs: [crun("A", "passed"), crun("B", "skipped")] })) })).status).toBe("pass");
  });

  test("fails without a change request or CI snapshot", async () => {
    expect((await run("ci.passed", { context: gateCtx(null, { change: null }) })).status).toBe("fail");
  });
});

describe("ci.settled", () => {
  const SETTLED = new Date(T0 - 300_000).toISOString();

  test("declares a bounded action precondition", () => {
    expect(registry.require("ci.settled")).toMatchObject({
      kind: "act", defaultWait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 },
    });
  });

  test("waits for queued or running checks without reading their logs", async () => {
    const w = await world();
    w.store.executions().markCi("i1", "head1", "first-seen", "", SETTLED);
    w.provider.runs = [ciRun("Tests", "running"), ciRun("Lint", "queued")];
    const running = await run("ci.settled", {
      context: { change: change() }, deps: w.deps,
    }) as Pending;
    expect(running).toMatchObject({ status: "pending", message: expect.stringContaining("Tests, Lint") });
    expect(w.provider.calls.filter((call) => call.startsWith("log"))).toEqual([]);
  });

  test("waits for checks to register and for a late-running or started check", async () => {
    const w = await world();
    const registering = await run("ci.settled", {
      context: { change: change() }, deps: w.deps,
    }) as Pending;
    expect(registering).toMatchObject({ status: "pending", message: expect.stringContaining("checks to register") });

    w.clock.now += 10_000;
    w.provider.runs = [ciRun("Tests", "running")];
    const late = await run("ci.settled", {
      context: { change: change() }, deps: w.deps,
    }) as Pending;
    expect(late).toMatchObject({ status: "pending", message: expect.stringContaining("Tests") });

    w.provider.runs = [];
    w.clock.now += 110_000;
    const expired = await run("ci.settled", {
      context: { change: change() }, deps: w.deps,
    });
    expect(expired.status).toBe("pass");

    const started = await world();
    started.store.executions().markCi("i1", "head1", "first-seen", "", SETTLED);
    started.store.executions().markCi("i1", "head1", "started", "Web", SETTLED);
    const awaitingStart = await run("ci.settled", {
      context: { change: change() }, deps: started.deps,
    }) as Pending;
    expect(awaitingStart).toMatchObject({ status: "pending", message: expect.stringContaining("Web to start") });
  });

  test("releases review for both passing and failed settled CI", async () => {
    for (const state of ["passed", "failed"] as const) {
      const w = await world();
      w.store.executions().markCi("i1", "head1", "first-seen", "", SETTLED);
      w.provider.runs = [ciRun("Tests", state)];
      expect((await run("ci.settled", {
        context: { change: change() }, deps: w.deps,
      })).status).toBe("pass");
    }
  });
});

describe("ci.getLogs", () => {
  const logsTool = (w: Awaited<ReturnType<typeof world>>, input: Record<string, unknown> = {}) =>
    run("ci.getLogs", { context: {}, deps: w.deps, input }).then((result) => (result as Pass).output as { change: unknown; pullRequest: unknown; checks: Array<Record<string, unknown>>; note?: string });

  test("is a read-only tool", () => {
    expect(registry.require("ci.getLogs")).toMatchObject({ kind: "tool" });
    expect(registry.require("ci.getLogs").mutating).toBeFalsy();
  });
  test("explains when no pull request exists yet", async () => {
    const w = await world({ withChange: false });
    expect(await logsTool(w)).toMatchObject({ change: null, pullRequest: null, checks: [] });
  });
  test("returns the failing runs of the head with logs, or the named check, bounded", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed"), ciRun("Lint", "passed"), ciRun("Ext", "cancelled", { hasLog: false })];
    w.provider.logs["id-Tests"] = "test failed";
    const failing = await logsTool(w);
    expect(failing.checks.map((check) => [check.name, check.log])).toEqual([["Tests", "test failed"], ["Ext", null]]);
    expect(w.provider.calls).toContain("log id-Tests 200");
    const named = await logsTool(w, { checkName: "Lint", lines: 5000 });
    expect(named.checks.map((check) => check.name)).toEqual(["Lint"]);
    expect(w.provider.calls).toContain("log id-Lint 1000");
    await logsTool(w, { checkName: "Lint", lines: 3 });
    expect(w.provider.calls).toContain("log id-Lint 20");
    expect(failing.change).toMatchObject({ headSha: "head1" });
  });
});

describe("ci.getLogs of a linked job or run", () => {
  type W = Awaited<ReturnType<typeof world>>;
  const job = (id: string, name: string, state: CiRun["state"], over: Partial<CiLinkedTarget["jobs"][number]> = {}): CiLinkedTarget["jobs"][number] => ({
    id, name, state, url: `https://github.com/o/r/actions/runs/9/job/${id}`, canRerun: false, hasLog: true, attempt: "1", commit: "head-other", ...over,
  });
  const link = (w: W, references: string[], target: CiLinkedTarget, repository = "o/r") => { w.provider.targets.push({ repository, references, target }); };
  const call = (w: W, input: Record<string, unknown>) => run("ci.getLogs", { context: {}, deps: w.deps, input });
  const checksOf = async (w: W, input: Record<string, unknown>) => ((await call(w, input)) as Pass).output as { checks: Array<Record<string, unknown>> };

  async function foreign(options: { withChange?: boolean } = {}) {
    const w = await world(options);
    w.provider.runs = [ciRun("Tests", "failed")];
    w.provider.logs["id-Tests"] = "own failure";
    const unit = job("21", "Unit", "failed");
    const lint = job("22", "Lint", "failed");
    w.provider.logs["21"] = "unit boom";
    w.provider.logs["22"] = "lint boom";
    w.provider.logs["23"] = "build fine";
    link(w, ["21", "https://github.com/o/r/actions/runs/9/job/21"], { kind: "job", jobs: [unit] });
    link(w, ["https://github.com/o/r/actions/runs/9"], { kind: "run", jobs: [unit, lint, job("23", "Build", "passed")] });
    return w;
  }

  test("reads a job or run of another pull request by URL or id, with or without a pull request of its own, and is unchanged without a link", async () => {
    for (const withChange of [true, false]) {
      const w = await foreign({ withChange });
      for (const reference of ["https://github.com/o/r/actions/runs/9/job/21", "21"]) {
        const { checks } = await checksOf(w, { job: reference });
        expect(checks).toEqual([{ id: "21", name: "Unit", url: "https://github.com/o/r/actions/runs/9/job/21", attempt: "1", commit: "head-other", result: "failed", log: "unit boom", complete: false }]);
      }
      const run = await checksOf(w, { job: "https://github.com/o/r/actions/runs/9" });
      expect(run.checks.map((check) => [check.name, check.log])).toEqual([["Unit", "unit boom"], ["Lint", "lint boom"]]);
      const named = await checksOf(w, { job: "https://github.com/o/r/actions/runs/9", checkName: "Lint" });
      expect(named.checks.map((check) => check.name)).toEqual(["Lint"]);
    }
    const w = await foreign();
    const own = (await call(w, {})) as Pass;
    expect((own.output as { checks: Array<Record<string, unknown>> }).checks.map((check) => [check.name, check.log])).toEqual([["Tests", "own failure"]]);
  });

  test("returns the attempt that was asked for, never the later one of the same job", async () => {
    const w = await world();
    const first = job("job-1", "Tests", "failed", { attempt: "1", commit: "c1" });
    const second = job("job-2", "Tests", "passed", { attempt: "2", commit: "c1" });
    w.provider.logs["job-1"] = "FAIL expected 3 received 4";
    w.provider.logs["job-2"] = "all green";
    link(w, ["job-1", "https://github.com/o/r/actions/runs/77/job/1"], { kind: "job", jobs: [first] });
    link(w, ["job-2"], { kind: "job", jobs: [second] });
    link(w, ["https://github.com/o/r/actions/runs/77/attempts/1"], { kind: "run", jobs: [first] });
    for (const reference of ["job-1", "https://github.com/o/r/actions/runs/77/job/1", "https://github.com/o/r/actions/runs/77/attempts/1"]) {
      const { checks } = await checksOf(w, { job: reference });
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ id: "job-1", name: "Tests", attempt: "1", commit: "c1", result: "failed", log: "FAIL expected 3 received 4" });
    }
    expect((await checksOf(w, { job: "job-2" })).checks[0]).toMatchObject({ attempt: "2", result: "passed", log: "all green" });
  });

  test("returns the part around a text, or says it was not found and returns the last lines, within the limits", async () => {
    const w = await world();
    const text = Array.from({ length: 3000 }, (_, index) => index === 399 ? "line 400 Cart > totals" : index === 1999 ? `line 2000 ${"x".repeat(20_000)}` : `line ${index + 1}`).join("\n");
    w.provider.logs["31"] = text;
    w.provider.fullLogs["31"] = text;
    link(w, ["31"], { kind: "job", jobs: [job("31", "Unit", "failed")] });
    const small = (await checksOf(w, { job: "31", find: "Cart > totals", lines: 40 })).checks[0]!;
    const shown = (small.log as string).split("\n");
    expect(shown.length).toBeLessThanOrEqual(40);
    expect(shown).toContain("line 390");
    expect(shown).toContain("line 410");
    expect(small.log).not.toContain("line 3000");
    const big = (await checksOf(w, { job: "31", find: "line 2000", lines: 5000 })).checks[0]!;
    const bigLines = (big.log as string).split("\n");
    expect(bigLines.length).toBeLessThanOrEqual(1000);
    expect(Math.max(...bigLines.map((line) => line.length))).toBeLessThanOrEqual(401);
    const missing = (await checksOf(w, { job: "31", find: "no such test", lines: 40 })).checks[0]!;
    expect(missing.note).toContain("does not occur");
    expect(missing.log).toContain("line 3000");
    expect((missing.log as string).split("\n").length).toBeLessThanOrEqual(40);
    expect((await checksOf(w, { job: "31" })).checks[0]!.log).toContain("line 3000");
  });

  test("refuses a job or run of another repository, or an unknown id, naming the repository, and reads nothing of it", async () => {
    const w = await foreign();
    link(w, ["foreign-1"], { kind: "job", jobs: [job("foreign-1", "Secret", "failed")] }, "x/y");
    w.provider.logs["foreign-1"] = "secret of x/y";
    for (const reference of ["https://github.com/x/y/actions/runs/5/job/99", "https://github.com/x/y/actions/runs/5", "foreign-1", "999999"]) {
      const result = await call(w, { job: reference });
      expect(result.status).toBe("fail");
      expect(JSON.stringify(result)).toContain("o/r");
      expect(JSON.stringify(result)).not.toContain("secret of x/y");
    }
    expect(w.provider.calls.filter((entry) => /foreign-1|x\/y|full|log /.test(entry) && !entry.startsWith("linked o/r"))).toEqual([]);
    expect((await checksOf(w, { job: "21" })).checks[0]!.log).toBe("unit boom");
  });

  test("masks token-shaped secrets and the credential in the log, the window and the failure message", async () => {
    const credential = "credential-value-0123456789";
    const token = `ghp_${"a".repeat(36)}`;
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = credential;
    try {
      const w = await world();
      const text = `start\nAuthorization: Bearer abcdefghijklmnop12345\nFAIL Cart\ntoken ${token} and ${credential}\nend`;
      w.provider.logs["41"] = text;
      w.provider.fullLogs["41"] = text;
      w.provider.logErrors["42"] = new Error(`GET failed with ${token} and ${credential}`);
      link(w, ["41"], { kind: "job", jobs: [job("41", "A", "failed")] });
      link(w, ["42"], { kind: "job", jobs: [job("42", "B", "failed")] });
      const answers = [await call(w, { job: "41" }), await call(w, { job: "42" }), await call(w, { job: "41", find: "FAIL Cart" })];
      for (const answer of answers) for (const secret of [credential, token, "abcdefghijklmnop12345"]) expect(JSON.stringify(answer)).not.toContain(secret);
      expect(answers[1]!.status).toBe("fail");
      expect(JSON.stringify(answers[0])).toContain("FAIL Cart");
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = previous;
    }
  });

  test("through the real GitHub provider, reads the exact attempt from its own endpoints and refuses another repository or an unknown id", async () => {
    class Jobs implements GitHubTransport {
      paths: string[] = [];
      async request<T>(request: GitHubTransportRequest): Promise<T> {
        this.paths.push(request.path);
        const job = (id: number, attempt: number, conclusion: string) => ({ id, name: "Tests", run_id: 77, run_attempt: attempt, head_sha: "c1", status: "completed", conclusion, html_url: `https://github.com/o/r/actions/runs/77/job/${id}` });
        if (request.path === "repos/o/r/actions/jobs/11") return job(11, 1, "failure") as T;
        if (request.path === "repos/o/r/actions/jobs/12") return job(12, 2, "success") as T;
        if (request.path.startsWith("repos/o/r/actions/runs/77/attempts/1/jobs")) return { jobs: [job(11, 1, "failure"), { ...job(13, 1, "success"), name: "Lint" }] } as T;
        if (request.path === "repos/o/r/actions/jobs/11/logs") return "log of attempt 1" as T;
        if (request.path === "repos/o/r/actions/jobs/12/logs") return "log of attempt 2" as T;
        if (request.path === "repos/o/r/actions/jobs/404") throw new GitHubTransportError("GET failed (HTTP 404): Not Found", 1, "HTTP 404");
        throw new Error(`unexpected ${request.path}`);
      }
    }
    const w = await world();
    const sim = new Jobs();
    (w.deps as { ci: unknown }).ci = { provider: () => new GitHubActionsCiProvider(new GitHubAdapter(sim, "conveyor")), watchAdvisory: () => {} };
    expect((await checksOf(w, { job: "https://github.com/o/r/actions/runs/77/job/11" })).checks[0]).toMatchObject({ id: "11", attempt: "1", commit: "c1", result: "failed", log: "log of attempt 1" });
    expect((await checksOf(w, { job: "12" })).checks[0]).toMatchObject({ id: "12", attempt: "2", result: "passed", log: "log of attempt 2" });
    expect((await checksOf(w, { job: "https://github.com/o/r/actions/runs/77/attempts/1" })).checks.map((check) => [check.id, check.log])).toEqual([["11", "log of attempt 1"]]);
    expect(sim.paths.filter((path) => path.endsWith("/logs"))).toEqual(["repos/o/r/actions/jobs/11/logs", "repos/o/r/actions/jobs/12/logs", "repos/o/r/actions/jobs/11/logs"]);
    const before = sim.paths.length;
    for (const reference of ["https://github.com/x/y/actions/runs/5/job/99", "404"]) {
      const result = await call(w, { job: reference });
      expect(result.status).toBe("fail");
      expect(JSON.stringify(result)).toContain("o/r");
    }
    expect(sim.paths.slice(before).filter((path) => path.includes("x/y") || path.endsWith("/logs"))).toEqual([]);
  });
});

const baseConfig = (mode: "required" | "advisory" | "disabled") => configSchema.parse({
  settings: { database: "/d", logs: "/l", workspaces: "/w", artifacts: "/a" },
  labels: { stageTemplate: "c:{stage}", states: { blocked: "c:blocked", done: "c:done" }, metadata: { closable: "c:closable", orderTemplate: "c:order:{number}" } },
  sources: { github: { type: "github" } },
  pipelines: {
    delivery: {
      stages: [{
        id: "implementation", concurrency: 1, retries: 2,
        actions: [{ id: "startCi", task: "ci.start", when: "ci.enabled" }],
        "exit-gate": [
          { task: "ci.defined", when: "ci.required" },
          { task: "ci.passed", when: "ci.required", with: { settleSeconds: 1 } },
          { task: "change.mergeable" },
        ],
      }, {
        id: "review", concurrency: 1, retries: 0,
        actions: [
          { id: "ciSettled", task: "ci.settled", with: { settleSeconds: 1 }, wait: { timeout: "1m", poll: "10s" }, onFail: { stop: "blocked" } },
          { id: "startAfterSettlement", task: "ci.start" },
        ],
        "exit-gate": [{ task: "change.mergeable" }],
      }],
    },
  },
  repositories: { sample: { source: "github", address: "o/r", folder: "/r", pipeline: "delivery", ci: { mode, flaky: { maxReruns: 1, fileIssues: true } } } },
});

describe("ci modes", () => {
  const plan = (mode: "required" | "advisory" | "disabled") => compilePipeline({ config: baseConfig(mode), repositoryId: "sample", registry }).stages[0]!;
  test("required compiles start, defined and passed with settle config and the load order change before ci", () => {
    const stage = plan("required");
    expect(stage.actions.map((t) => t.task)).toEqual(["ci.start"]);
    expect(stage.exitGate.map((t) => t.task)).toEqual(["ci.defined", "ci.passed", "change.mergeable"]);
    expect(stage.exitGate[1]!.with).toEqual({ settleSeconds: 1 });
    expect(stage.exitGate[1]!.wait).toEqual({ timeoutMs: 3 * 3_600_000, pollMs: 60_000 });
    expect(stage.actions[0]!.implicitLoads).toEqual(["change", "ci"]);
    expect(stage.exitGate[0]!.implicitLoads).toEqual(["change", "ci"]);
  });
  test("advisory compiles ci.start but no definition or pass gate", () => {
    const stage = plan("advisory");
    expect(stage.actions.map((t) => t.task)).toEqual(["ci.start"]);
    expect(stage.exitGate.map((t) => t.task)).toEqual(["change.mergeable"]);
  });
  test("disabled omits implementation CI tasks", () => {
    const stage = plan("disabled");
    expect(stage.actions).toEqual([]);
    expect(stage.exitGate.map((t) => t.task)).toEqual(["change.mergeable"]);
  });

  test("review settles CI for every mode before its later action", () => {
    for (const mode of ["required", "advisory", "disabled"] as const) {
      const review = compilePipeline({ config: baseConfig(mode), repositoryId: "sample", registry }).stages[1]!;
      expect(review.actions.map((task) => task.task)).toEqual(["ci.settled", "ci.start"]);
      expect(review.actions[0]!.wait).toEqual({ timeoutMs: 60_000, pollMs: 10_000 });
    }
  });
});

describe("review CI settlement through the stage executor", () => {
  const baseContext = (mode: "required" | "advisory" | "disabled" = "disabled"): TaskContext => ({
    schemaVersion: 1, configHash: "h",
    run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: mode, systemLabels: [] },
    item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
    checkpoints: { ciPassed: null, reviewPassed: null },
  });

  const executorFor = (w: Awaited<ReturnType<typeof world>>) => new StageExecutor({
    registry, journal: w.store.executions(), clock: () => new Date(w.clock.now), notify: () => {}, setStatus: () => {}, settings: { maxReturns: 5 },
  });

  const review = (w: Awaited<ReturnType<typeof world>>) => executorFor(w).execute({
    issueId: "i1", pipeline: compilePipeline({ config: baseConfig("disabled"), repositoryId: "sample", registry }),
    stageId: "review", baseContext: baseContext(), deps: w.deps,
  });

  test("persists a parked current-head wait across a restart and resumes for a failed check", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "running")];
    expect(await review(w)).toMatchObject({ kind: "parked", reason: "pending" });
    const first = w.store.executions().getCursor("i1")!;
    expect(first).toMatchObject({ list: "actions", taskInstanceId: "ciSettled", state: "pending" });
    expect(w.provider.calls.some((call) => call.startsWith("start"))).toBe(false);

    w.clock.now += 10_000;
    w.provider.runs[0]!.state = "failed";
    expect(await review(w)).toMatchObject({ kind: "advance", stageId: "review" });
    expect(w.store.executions().getCursor("i1")).toBeNull();
    expect(w.provider.calls.some((call) => call.startsWith("start") && call.includes("@head1"))).toBe(true);
    expect(first.deadlineAt).toBe(new Date(T0 + 60_000).toISOString());
  });

  test("does not load failed-job logs while another check keeps settlement parked", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Failures", "failed"), ciRun("Tests", "running")];

    expect(await review(w)).toMatchObject({ kind: "parked", reason: "pending" });
    expect(w.provider.calls.filter((call) => call.startsWith("log"))).toEqual([]);
  });

  test("uses the latest head while parked and never lets the old head release review", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "running")];
    expect(await review(w)).toMatchObject({ kind: "parked", reason: "pending" });

    w.changeState.change = request({ headSha: "head2" });
    w.provider.runs = [ciRun("Tests", "passed")];
    w.clock.now += 10_000;
    expect(await review(w)).toMatchObject({ kind: "parked", reason: "pending" });
    w.clock.now += 10_000;
    expect(await review(w)).toMatchObject({ kind: "advance", stageId: "review" });
    expect(w.provider.calls).toContain("list@head2");
    expect(w.provider.calls.some((call) => call.startsWith("start") && call.includes("@head1"))).toBe(false);
    expect(w.provider.calls.some((call) => call.startsWith("start") && call.includes("@head2"))).toBe(true);
  });

  test("times out as blocked with the head and unfinished check named", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "running")];
    expect(await review(w)).toMatchObject({ kind: "parked", reason: "pending" });
    w.clock.now += 60_000;
    const outcome = await review(w);
    expect(outcome).toMatchObject({
      kind: "stopped", state: "blocked",
      reason: expect.stringMatching(/ciSettled did not finish within 1m: Waiting for CI at head1: Tests/),
    });
    expect(w.store.executions().getCursor("i1")).toBeNull();
  });
});

describe("a rerun run the provider still reports as cancelled", () => {
  test("is pending, not failed, until it changes; a new run id is classified normally", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "cancelled", { canRerun: true })];
    const load = async () => (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
    const before = await load();
    expect(before.runs[0]!.state).toBe("cancelled");
    await run("ci.start", { context: gateCtx(before), deps: w.deps });
    const stale = await load();
    expect(stale.runs[0]).toMatchObject({ state: "running", log: null });
    const result = await run("ci.passed", { context: gateCtx(stale) }) as Pending;
    expect(result.status).toBe("pending");
    expect(result.message).toContain("Tests");
    w.provider.runs = [ciRun("Tests", "passed", { canRerun: true })];
    w.clock.now += 300_000;
    expect((await run("ci.passed", { context: gateCtx(await load()) })).status).toBe("pass");
    // The rerun produced a new run id that was cancelled again: normal classification, now a failure.
    w.provider.runs = [ciRun("Tests", "cancelled", { id: "id-new", canRerun: true })];
    const again = await load();
    expect(again.runs[0]!.state).toBe("cancelled");
    expect((await run("ci.passed", { context: gateCtx(again) }) as Fail).message).toContain("CI run Tests was cancelled");
  });
});

describe("a cancelled run through the stage executor", () => {
  test("the gate reruns the cancelled run once without a retry, and the rerun passes", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "running", { canRerun: true })];
    w.provider.onRerun = (target) => { target.state = "running"; };
    const pipeline = compilePipeline({ config: baseConfig("required"), repositoryId: "sample", registry });
    const messages: string[] = [];
    const journal = w.store.executions();
    const executor = new StageExecutor({
      registry, journal, clock: () => new Date(w.clock.now),
      notify: (message) => { messages.push(message); }, setStatus: () => {}, settings: { maxReturns: 5 },
    });
    const baseContext: TaskContext = {
      schemaVersion: 1, configHash: "h",
      run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
      item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
      checkpoints: { ciPassed: null, reviewPassed: null },
    };
    const execute = () => executor.execute({ issueId: "i1", pipeline, stageId: "implementation", baseContext, deps: w.deps });

    // CI is running when the stage starts: ci.start has nothing to rerun and the gate parks.
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual([]);
    expect(w.notes).toHaveLength(1);

    // The run is cancelled while the stage is parked: the gate reruns it itself, without a retry.
    w.provider.runs[0]!.state = "cancelled";
    w.clock.now += 60_000;
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    expect(messages.some((m) => m.includes("retrying"))).toBe(false);
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual(["rerun id-Tests"]);
    expect(w.notes).toHaveLength(1);

    // The rerun finishes and the settle window has passed.
    w.provider.runs[0]!.state = "passed";
    w.clock.now += 5 * 60_000;
    expect(await execute()).toMatchObject({ kind: "advance", stageId: "implementation" });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toHaveLength(1);
    expect(journal.getContext("i1")!.context.checkpoints.ciPassed).toMatchObject({ sha: "head1", taskInstanceId: "ci.passed" });
  });

  async function exhausted(w: Awaited<ReturnType<typeof world>>) {
    const pipeline = compilePipeline({ config: baseConfig("required"), repositoryId: "sample", registry });
    const messages: string[] = [];
    const executor = new StageExecutor({
      registry, journal: w.store.executions(), clock: () => new Date(w.clock.now),
      notify: (message) => { messages.push(message); }, setStatus: () => {}, settings: { maxReturns: 5 },
    });
    const baseContext: TaskContext = {
      schemaVersion: 1, configHash: "h",
      run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
      item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
      checkpoints: { ciPassed: null, reviewPassed: null },
    };
    // Retries are 2: two real CI failures use every feedback cycle, then the third attempt's run is cancelled.
    const starts = { count: 0 };
    const start = w.provider.start.bind(w.provider);
    w.provider.start = async (...args: Parameters<FakeCi["start"]>) => {
      starts.count += 1;
      if (starts.count <= 2) {
        const name = starts.count === 1 ? "alpha" : "beta";
        w.provider.runs = [ciRun("Tests", "failed", { id: `id-${name}` })];
        w.provider.logs[`id-${name}`] = `##[error] ${name} broke`;
      } else {
        w.provider.runs = [ciRun("Tests", "cancelled", { id: "id-cancelled", canRerun: true })];
      }
      return start(...args);
    };
    w.provider.onRerun = (target) => { target.state = "running"; };
    return { messages, execute: () => executor.execute({ issueId: "i1", pipeline, stageId: "implementation", baseContext, deps: w.deps }) };
  }

  test("a feedback-exhausted item with a cancelled required run reruns it and is not stopped", async () => {
    const w = await world();
    const { execute, messages } = await exhausted(w);
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual(["rerun id-cancelled"]);
    expect(messages.filter((m) => m.includes("retrying"))).toHaveLength(2);
    expect(messages.some((m) => m.includes("stopping"))).toBe(false);
  });

  test("a feedback-exhausted item whose rerun was cancelled too stops with the truthful reason", async () => {
    const w = await world();
    const { execute } = await exhausted(w);
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    // The rerun produced a new run id, which was cancelled as well.
    w.provider.runs = [ciRun("Tests", "cancelled", { id: "id-rerun", canRerun: true })];
    w.clock.now += 60_000;
    const outcome = await execute();
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked" });
    const reason = (outcome as Extract<typeof outcome, { kind: "stopped" }>).reason;
    expect(reason).toContain("CI run Tests was cancelled");
    expect(reason).toContain("one rerun for this head was already used");
    expect(reason).toMatch(/Rerun the check .* or push a new head/);
    expect(reason).not.toContain("will be rerun");
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toHaveLength(1);
  });

  test("stops at needs-intervention after the second matching required-CI failure on a new head", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
    w.provider.logs["id-Tests"] = "##[error] preserves both failures";
    const pipeline = compilePipeline({ config: baseConfig("required"), repositoryId: "sample", registry });
    const notes: string[] = [];
    const executor = new StageExecutor({
      registry, journal: w.store.executions(), clock: () => new Date(w.clock.now),
      // Another attempt pushed new work: the retry of the gate sees a new head with the same failure.
      notify: (message) => { notes.push(message); if (message.includes("retrying")) w.changeState.change = request({ headSha: "head2" }); },
      setStatus: () => {}, settings: { maxReturns: 5 },
    });
    const baseContext: TaskContext = {
      schemaVersion: 1, configHash: "h",
      run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
      item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
      checkpoints: { ciPassed: null, reviewPassed: null },
    };

    const outcome = await executor.execute({ issueId: "i1", pipeline, stageId: "implementation", baseContext, deps: w.deps });
    const stopped = outcome as Extract<typeof outcome, { kind: "stopped" }>;
    // Once in the failed-checks list, once in the check's error block.
    expect(stopped.reason.match(/https:\/\/ci\/Tests/g)).toHaveLength(2);
    const stopReason = stopped.reason;
    expect(outcome).toMatchObject({
      kind: "stopped", state: "needs-intervention",
      reason: expect.stringContaining("The same required CI failure repeated"),
    });
    expect(notes.some((note) => note.includes(stopReason))).toBe(true);
    expect(w.provider.calls.filter((call) => call.startsWith("start"))).toHaveLength(2);
    expect(notes.filter((note) => note.includes("retrying"))).toHaveLength(1);
    // The repeat on a new head stops before any failed-check rerun, on either head.
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual([]);
  });
});

describe("CI indicator updates from the ci tasks", () => {
  const stored = (w: Awaited<ReturnType<typeof world>>) => w.store.listIndicators("i1").find((entry) => entry.id === "ci");

  test("ci.load stores the current head's indicator, counting runs like ci.passed (ignoreChecks)", async () => {
    const w = await world({ ignoreChecks: ["Lint"] });
    w.provider.runs = [ciRun("Tests", "passed"), ciRun("Lint", "failed")];
    await run("ci.load", { context: { change: change() }, deps: w.deps });
    expect(stored(w)).toMatchObject({ headSha: "head1", state: "passing", progress: "1/1", url: `${PR_URL}/checks` });
    expect(stored(w)!.entries.map((entry) => entry.name)).toEqual(["Tests"]);
  });

  test("ci.load on a new head replaces the old head's runs; the first load without runs says CI is starting", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed")];
    await run("ci.load", { context: { change: change() }, deps: w.deps });
    expect(stored(w)?.state).toBe("failed");
    w.provider.runs = [];
    w.clock.now += 10_000;
    await run("ci.load", { context: { change: change({ headSha: "head2" }) }, deps: w.deps });
    expect(stored(w)).toMatchObject({ headSha: "head2", state: "running", detail: "CI is starting", entries: [] });
  });

  test("ci.load records an unreadable provider as unknown and still fails", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "passed")];
    await run("ci.load", { context: { change: change() }, deps: w.deps });
    w.provider.list = async () => { throw new Error("rate limited"); };
    await expect(run("ci.load", { context: { change: change() }, deps: w.deps })).rejects.toThrow("rate limited");
    expect(stored(w)).toMatchObject({ state: "unknown", detail: "CI could not be read: rate limited" });
  });

  test("ci.start refreshes the indicator with the runs it started", async () => {
    const w = await world();
    w.provider.waiting = ["Web"];
    w.provider.runs = [ciRun("Tests", "passed")];
    await run("ci.start", { context: gateCtx(ci({ runs: [] })), deps: w.deps });
    expect(stored(w)).toMatchObject({ state: "running", detail: "1 running · 1/2 passed" });
  });
});

describe("the first required-CI failure follows the gate's route through the stage executor", () => {
  const gateConfig = (onFail?: Record<string, string>) => configSchema.parse({
    settings: { database: "/d", logs: "/l", workspaces: "/w", artifacts: "/a" },
    labels: { stageTemplate: "c:{stage}", states: { blocked: "c:blocked", done: "c:done" }, metadata: { closable: "c:closable", orderTemplate: "c:order:{number}" } },
    sources: { github: { type: "github" } },
    pipelines: {
      delivery: {
        stages: [
          { id: "implementation", concurrency: 1, retries: 0, actions: [], "exit-gate": [{ task: "change.mergeable" }] },
          {
            id: "ci-gate", concurrency: 1, retries: 2, actions: [],
            "exit-gate": [{ task: "ci.passed", with: { settleSeconds: 1 }, ...(onFail ? { onFail } : {}) }],
          },
        ],
      },
    },
    repositories: { sample: { source: "github", address: "o/r", folder: "/r", pipeline: "delivery", ci: { mode: "required", flaky: { maxReruns: 1, fileIssues: true } } } },
  });

  const runGate = async (onFail?: Record<string, string>) => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
    w.provider.onRerun = (target) => { target.state = "running"; };
    w.provider.logs["id-Tests"] = "##[error] first failure";
    const notes: string[] = [];
    /** How many reruns the provider had received when each note was posted. */
    const rerunsAtNote: number[] = [];
    const executor = new StageExecutor({
      registry, journal: w.store.executions(), clock: () => new Date(w.clock.now),
      notify: (message) => { notes.push(message); rerunsAtNote.push(w.provider.calls.filter((call) => call.startsWith("rerun")).length); }, setStatus: () => {}, settings: { maxReturns: 5 },
    });
    const baseContext: TaskContext = {
      schemaVersion: 1, configHash: "h",
      run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
      item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
      checkpoints: { ciPassed: null, reviewPassed: null },
    };
    const pipeline = compilePipeline({ config: gateConfig(onFail), repositoryId: "sample", registry });
    const outcome = await executor.execute({ issueId: "i1", pipeline, stageId: "ci-gate", baseContext, deps: w.deps });
    return { outcome, notes, rerunsAtNote, w };
  };

  test("AC-1.1: the first failure follows the configured route and the default route, with its report and no rerun before the first retry", async () => {
    const configured = await runGate({ return: "implementation" });
    expect(configured.outcome).toMatchObject({ kind: "correction", targetStageId: "implementation", reason: expect.stringContaining("Tests (failed)"), requiredFixes: [expect.stringContaining('"Tests"')] });
    expect(configured.w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual([]);
    const fallback = await runGate();
    const retry = fallback.notes.findIndex((note) => note.includes("retrying"));
    expect(fallback.notes[retry]).toContain("Tests (failed)");
    expect(fallback.rerunsAtNote[retry]).toBe(0);
  });

  test("with onFail return implementation, returns to implementation with the failure report and does not re-run ci-gate", async () => {
    const { outcome, notes, w } = await runGate({ return: "implementation" });
    expect(outcome).toMatchObject({
      kind: "correction", stageId: "ci-gate", targetStageId: "implementation",
      reason: expect.stringContaining("Tests (failed)"),
      requiredFixes: [expect.stringContaining('"Tests"')],
    });
    expect(JSON.stringify(outcome)).toContain("##[error] first failure");
    expect(notes.some((note) => note.includes("retrying"))).toBe(false);
    expect(w.provider.calls.filter((call) => call.startsWith("start"))).toEqual([]);
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual([]);
  });

  test("without onFail, the first failure takes the default gate-failure path; its in-place retry on the same head reruns the check once (AC-1.1)", async () => {
    const { outcome, notes, rerunsAtNote, w } = await runGate();
    // The first failure is retried with its failure report before any rerun was requested.
    const retry = notes.findIndex((note) => note.includes("retrying"));
    expect(notes[retry]).toContain("Tests (failed)");
    expect(rerunsAtNote[retry]).toBe(0);
    // The default exit-gate path retries the stage in place: that is the same head seen again, so the failed check is rerun once.
    expect(outcome).toMatchObject({ kind: "parked", reason: "pending" });
    expect(notes.filter((note) => note.includes("retrying"))).toHaveLength(1);
    expect(notes.some((note) => note.includes("repeated"))).toBe(false);
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual(["rerun id-Tests"]);
  });
});


describe("the one automatic rerun of failed required checks on an unchanged head", () => {
  type W = Awaited<ReturnType<typeof world>>;
  const visit = (w: W, key: string, snapshot: CiContext) => run("ci.passed", {
    context: gateCtx(snapshot, {
      run: {
        stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3,
        taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null,
      },
    }),
    issueId: "i1", journal: w.store.executions(), deps: w.deps,
    instance: { id: "ciPassed", stage: "implementation", idempotencyKey: key, resumed: false },
  }) as Promise<Pass | Fail | Pending>;
  const reruns = (w: W) => w.provider.calls.filter((call) => call.startsWith("rerun"));
  const failedRun = (name: string, over: Partial<CiContext["runs"][number]> = {}) =>
    crun(name, "failed", { rerunnable: true, log: `##[error] ${name} broke`, ...over });
  const both = () => ci({ runs: [failedRun("Tests"), failedRun("Lint")] });
  /** The stored outcome of the item's latest gate observation, read through a probe that adds a row of its own. */
  let probes = 0;
  // Each probe is a new observation, so it compares with everything recorded before it, and only what was recorded before it.
  const lastObservation = (w: W) => w.store.executions().recordCiGateObservation({
    issueId: "i1", stage: "implementation", expectedEpoch: w.store.executions().stageEpoch("i1"), taskKey: `probe-${probes++}`,
    headSha: "probe", outcome: "passed", fingerprint: null, checkNames: [], evidence: [], changeUrl: PR_URL,
  }).previous;

  test("AC-2.1 AC-17.3: the first visit that sees failed checks requests no rerun, follows the configured route and records the failure durably", async () => {
    const w = await world();
    const result = await visit(w, "first", both()) as Fail;
    expect(result.status).toBe("fail");
    expect(result.route).toBeUndefined();
    expect(result.message).toContain("Tests (failed)");
    expect(reruns(w)).toEqual([]);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-first")).toHaveLength(2);
    expect(lastObservation(w)).toMatchObject({ outcome: "failed", headSha: "head1" });
    const stuck = await world();
    const ordinary = await visit(stuck, "first", ci({ runs: [failedRun("Tests", { rerunnable: false })] })) as Fail;
    expect(ordinary.status).toBe("fail");
    expect(ordinary.route).toBeUndefined();
    expect(ordinary.message).toContain("Tests (failed)");
  });

  test("AC-2.2: ci.start requests no rerun for a failed rerunnable check", async () => {
    const w = await world();
    await run("ci.start", { context: gateCtx(ci({ runs: [failedRun("Tests")] })), deps: w.deps });
    expect(reruns(w)).toEqual([]);
  });

  test("AC-1.2: a failure on a new head with a different diagnosis is a first failure of that head", async () => {
    const w = await world();
    await visit(w, "first", ci({ headSha: "head1", runs: [failedRun("Tests", { log: "##[error] one test" })] }));
    const other = await visit(w, "second", ci({ headSha: "head2", runs: [failedRun("Tests", { log: "##[error] other test" })] })) as Fail;
    expect(other.status).toBe("fail");
    expect(other.route).toBeUndefined();
    expect(reruns(w)).toEqual([]);
    expect(w.store.executions().ciMarks("i1", "head2", "failed-first")).toHaveLength(1);
    expect(w.store.executions().ciMarks("i1", "head2", "failed-rerun")).toEqual([]);
  });

  test("AC-3.1: a same-head return reruns each failed check exactly once and keeps the gate pending", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true }), ciRun("Lint", "failed", { canRerun: true })];
    w.provider.onRerun = (target) => { target.state = "running"; };
    const first = await visit(w, "first", both()) as Fail;
    expect(first.status).toBe("fail");
    expect(first.route).toBeUndefined();
    expect(reruns(w)).toEqual([]);
    const second = await visit(w, "second", both()) as Pending;
    expect(second.status).toBe("pending");
    expect(second.message).toContain("Tests");
    expect(second.message).toContain("Lint");
    expect(reruns(w)).toEqual(["rerun id-Tests", "rerun id-Lint"]);
    expect(w.provider.runs.map((candidate) => candidate.state)).toEqual(["running", "running"]);
  });

  test("AC-3.3: a failed set that differs from the recorded one, or is only part of it, is not a rerun trigger; the replacement is", async () => {
    const w = await world();
    await visit(w, "first", both());
    // A strict subset of the recorded failures.
    const subset = await visit(w, "second", ci({ runs: [failedRun("Tests"), crun("Lint", "passed")] })) as Fail;
    expect(subset.status).toBe("fail");
    expect(subset.route).toBeUndefined();
    expect(reruns(w)).toEqual([]);
    // The same check failing under another run id (and link) replaces the record, link included.
    const replaced = () => ci({ runs: [failedRun("Tests", { id: "id-Tests-b", url: "https://ci/Tests/b" }), crun("Lint", "passed")] });
    expect(((await visit(w, "third", replaced())) as Fail).route).toBeUndefined();
    expect(reruns(w)).toEqual([]);
    expect((await visit(w, "fourth", replaced())).status).toBe("pending");
    expect(reruns(w)).toEqual(["rerun id-Tests-b"]);
    const stopped = await visit(w, "fifth", ci({ runs: [failedRun("Tests", { id: "id-Tests-c", url: "https://ci/Tests/c" }), crun("Lint", "passed")] })) as Fail;
    expect(stopped.route).toEqual({ stop: "needs-intervention" });
    expect(stopped.message).toContain("https://ci/Tests/b");
    expect(stopped.message).not.toContain("https://ci/Tests\n");
    expect(stopped.message).not.toContain("(original run: https://ci/Tests;");
  });

  test("a resumed first task key after a restart is still the first visit and requests no rerun", async () => {
    const w = await world();
    expect(((await visit(w, "first", both())) as Fail).route).toBeUndefined();
    // The service stopped before the executor journaled that result: the same task key runs again.
    const reopened = await restarted(w);
    const resumed = await visit(reopened, "first", both()) as Fail;
    expect(resumed.status).toBe("fail");
    expect(resumed.route).toBeUndefined();
    expect(reruns(reopened)).toEqual([]);
    expect((await visit(reopened, "second", both())).status).toBe("pending");
    expect(reruns(reopened)).toEqual(["rerun id-Tests", "rerun id-Lint"]);
    reopened.store.close();
  });

  test("AC-4.1: a passed or skipped check is never rerun", async () => {
    const w = await world();
    const snapshot = () => ci({ runs: [failedRun("Tests"), crun("Lint", "passed", { rerunnable: true }), crun("Build", "skipped", { rerunnable: true })] });
    await visit(w, "first", snapshot());
    await visit(w, "second", snapshot());
    expect(reruns(w)).toEqual(["rerun id-Tests"]);
  });

  test("AC-6.1 AC-7.1 AC-10.2: the original failed result, a queued or running rerun, and a missing check all keep the gate pending", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests")] }));
    await visit(w, "second", ci({ runs: [failedRun("Tests")] }));
    const stale = await visit(w, "third", ci({ runs: [failedRun("Tests")] })) as Pending;
    expect(stale.status).toBe("pending");
    expect(stale.message).toContain("Tests");
    for (const state of ["queued", "running"] as const) {
      const result = await visit(w, state, ci({ runs: [crun("Tests", state, { id: "id-Tests-2" })] })) as Pending;
      expect(result.status).toBe("pending");
      expect(result.message).toContain("Tests");
    }
    // The provider momentarily lists nothing for the requested check: never a pass, and never a flaky record.
    const missing = await visit(w, "missing", ci({ runs: [crun("Build", "passed")] })) as Pending;
    expect(missing.status).toBe("pending");
    expect(missing.message).toContain("Tests");
    expect(w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "ci.flakyFailure")).toEqual([]);
    expect(reruns(w)).toEqual(["rerun id-Tests"]);
  });

  test("AC-8.2: a check that fails for the first time beside a completed or pending rerun stops blocked, naming it", async () => {
    const snapshots = {
      completed: () => ci({ runs: [crun("Tests", "passed", { id: "id-Tests-2" }), failedRun("Lint", { rerunnable: false })] }),
    };
    for (const [label, snapshot] of Object.entries(snapshots)) {
      const w = await world();
      await visit(w, "first", ci({ runs: [failedRun("Tests"), crun("Lint", "passed")] }));
      await visit(w, "second", ci({ runs: [failedRun("Tests"), crun("Lint", "passed")] }));
      const stopped = await visit(w, label, snapshot()) as Fail;
      expect(stopped.status).toBe("fail");
      expect(stopped.route).toEqual({ stop: "blocked" });
      expect(stopped.message).toContain("Lint");
      expect(stopped.message).toContain("provider cannot rerun");
      expect(stopped.message).not.toContain("failed again after its one automatic rerun");
      expect(reruns(w)).toEqual(["rerun id-Tests"]);
    }
    // While the rerun is still going, the new failure waits for it: every check of the head finishes first.
    const pendingWorld = await world();
    await visit(pendingWorld, "first", ci({ runs: [failedRun("Tests"), crun("Lint", "passed")] }));
    await visit(pendingWorld, "second", ci({ runs: [failedRun("Tests"), crun("Lint", "passed")] }));
    const waiting = await visit(pendingWorld, "pending", ci({ runs: [crun("Tests", "running", { id: "id-Tests-2" }), failedRun("Lint", { rerunnable: false })] })) as Pending;
    expect(waiting.status).toBe("pending");
    // A rerunnable check that fails newly has no rerun left on this head either.
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests"), crun("Lint", "passed")] }));
    await visit(w, "second", ci({ runs: [failedRun("Tests"), crun("Lint", "passed")] }));
    const stopped = await visit(w, "third", ci({ runs: [crun("Tests", "passed", { id: "id-Tests-2" }), failedRun("Lint")] })) as Fail;
    expect(stopped.route).toEqual({ stop: "blocked" });
    expect(stopped.message).toContain("one automatic rerun was already used");
    expect(reruns(w)).toEqual(["rerun id-Tests"]);
  });

  test("AC-17.2 AC-19.1: a check the provider cannot rerun stops the same-head return blocked, without rerunning the others", async () => {
    const w = await world();
    const snapshot = () => ci({ runs: [failedRun("Tests"), failedRun("Lint", { rerunnable: false })] });
    await visit(w, "first", snapshot());
    const stopped = await visit(w, "second", snapshot()) as Fail;
    expect(stopped.status).toBe("fail");
    expect(stopped.route).toEqual({ stop: "blocked" });
    expect(stopped.message).toContain("Lint");
    expect(stopped.message).toContain("provider cannot rerun");
    expect(stopped.message).toContain("retry the item");
    expect(stopped.message).not.toContain("Tests failed");
    expect(reruns(w)).toEqual([]);
  });

  test("AC-10.3 AC-11.2 AC-13.2: a fresh failed rerun stops needs-intervention naming only the checks that failed again, with both links, and stays stopped", async () => {
    const w = await world();
    const original = () => ci({ runs: [failedRun("Tests", { url: "https://ci/Tests/orig" }), failedRun("Lint", { url: "https://ci/Lint/orig" })] });
    await visit(w, "first", original());
    await visit(w, "second", original());
    const after = () => ci({ runs: [
      crun("Tests", "passed", { id: "id-Tests-2", url: "https://ci/Tests/rerun" }),
      failedRun("Lint", { id: "id-Lint-2", url: "https://ci/Lint/rerun", log: "##[error] still broken" }),
    ] });
    for (const key of ["third", "fourth"]) {
      const stopped = await visit(w, key, after()) as Fail;
      expect(stopped.status).toBe("fail");
      expect(stopped.route).toEqual({ stop: "needs-intervention" });
      expect(stopped.message).toContain("failed again after its one automatic rerun at head1: Lint.");
      expect(stopped.message).toContain("- Lint (original run: https://ci/Lint/orig; rerun: https://ci/Lint/rerun)");
      expect(stopped.message).not.toContain("Tests");
      expect((stopped.details as { requiredFixes: string[] }).requiredFixes).toEqual(["Fix the failing CI check Lint."]);
    }
    const bothAgain = await visit(w, "fifth", ci({ runs: [failedRun("Tests", { id: "t2", url: "https://ci/Tests/rerun" }), failedRun("Lint", { id: "l2", url: "https://ci/Lint/rerun" })] })) as Fail;
    for (const link of ["https://ci/Tests/orig", "https://ci/Lint/orig", "https://ci/Tests/rerun", "https://ci/Lint/rerun"]) {
      expect(bothAgain.message.split(link)).toHaveLength(2);
    }
    expect(reruns(w)).toHaveLength(2);
  });

  test("AC-12.2: an original run without a link is still reported, without a broken link", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests", { url: null })] }));
    await visit(w, "second", ci({ runs: [failedRun("Tests", { url: null })] }));
    const stopped = await visit(w, "third", ci({ runs: [failedRun("Tests", { id: "t2", url: null })] })) as Fail;
    expect(stopped.message).toContain("Tests");
    expect(stopped.message).not.toMatch(/null|undefined/);
  });

  test("AC-14.1: across every later visit the failed checks are rerun exactly once each", async () => {
    const w = await world();
    w.provider.onRerun = (target) => { target.state = "running"; };
    await visit(w, "first", both());
    await visit(w, "second", both());
    const original = await visit(w, "third", both());
    const running = await visit(w, "fourth", ci({ runs: [crun("Tests", "running", { id: "id-Tests-2" }), crun("Lint", "running", { id: "id-Lint-2" })] }));
    const fresh = await visit(w, "fifth", ci({ runs: [failedRun("Tests", { id: "id-Tests-2" }), failedRun("Lint", { id: "id-Lint-2" })] })) as Fail;
    const again = await visit(w, "sixth", ci({ runs: [failedRun("Tests", { id: "id-Tests-2" }), failedRun("Lint", { id: "id-Lint-2" })] })) as Fail;
    expect([original.status, running.status, fresh.status, again.status]).toEqual(["pending", "pending", "fail", "fail"]);
    expect(fresh.route).toEqual({ stop: "needs-intervention" });
    expect(reruns(w)).toEqual(["rerun id-Tests", "rerun id-Lint"]);
  });

  test("AC-14.2 AC-20.2: a new head gets its own first failure then its own rerun", async () => {
    const w = await world();
    const at = (head: string, log: string) => ci({ headSha: head, runs: [failedRun("Tests", { log })] });
    await visit(w, "a", at("head1", "##[error] one"));
    await visit(w, "b", at("head1", "##[error] one"));
    expect(reruns(w)).toHaveLength(1);
    const first = await visit(w, "c", at("head2", "##[error] two")) as Fail;
    expect(first.route).toBeUndefined();
    expect(reruns(w)).toHaveLength(1);
    expect((await visit(w, "d", at("head2", "##[error] two"))).status).toBe("pending");
    expect(reruns(w)).toHaveLength(2);
  });

  test("AC-14.3: the rerun is reserved before the provider call, and a repository pause releases the reservation", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests")] }));
    const reservedAtCall: number[] = [];
    w.provider.beforeRerun = () => { reservedAtCall.push(w.store.executions().ciMarks("i1", "head1", "failed-rerun").length); };
    w.provider.rerunErrors = [new RepositoryPausedError()];
    await expect(visit(w, "second", ci({ runs: [failedRun("Tests")] }))).rejects.toBeInstanceOf(RepositoryPausedError);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-rerun")).toEqual([]);
    expect((await visit(w, "third", ci({ runs: [failedRun("Tests")] }))).status).toBe("pending");
    await visit(w, "fourth", ci({ runs: [failedRun("Tests")] }));
    expect(reservedAtCall).toEqual([1, 1]);
    expect(reruns(w)).toHaveLength(2);
  });

  test("a pause between two checks' requests defers the second, and a resumed gate that lost the capability stops blocked instead of sending it", async () => {
    const w = await world();
    await visit(w, "first", both());
    w.provider.rerunErrors = [null, new RepositoryPausedError()];
    await expect(visit(w, "second", both())).rejects.toBeInstanceOf(RepositoryPausedError);
    expect(reruns(w)).toEqual(["rerun id-Tests", "rerun id-Lint"]);
    const stopped = await visit(w, "third", ci({ runs: [failedRun("Tests"), failedRun("Lint", { rerunnable: false })] })) as Fail;
    expect(stopped.route).toEqual({ stop: "blocked" });
    expect(stopped.message).toContain("Lint");
    expect(stopped.message).toContain("provider cannot rerun");
    expect(reruns(w)).toEqual(["rerun id-Tests", "rerun id-Lint"]);
    // With the capability intact the resumed gate sends only the missing request.
    const fine = await world();
    await visit(fine, "first", both());
    fine.provider.rerunErrors = [null, new RepositoryPausedError()];
    await expect(visit(fine, "second", both())).rejects.toBeInstanceOf(RepositoryPausedError);
    expect((await visit(fine, "third", both())).status).toBe("pending");
    expect(reruns(fine)).toEqual(["rerun id-Tests", "rerun id-Lint", "rerun id-Lint"]);
  });

  test("a stage change while the first request is in flight stops the second request from being reserved or sent", async () => {
    const w = await world();
    await visit(w, "first", both());
    w.provider.beforeRerun = () => { w.store.executions().bumpStageEpoch("i1"); };
    const epoch = w.store.executions().stageEpoch("i1");
    await expect(run("ci.passed", {
      context: gateCtx(both(), { run: { stage: "implementation", stageEpoch: epoch, attempt: 1, maxAttempts: 3, taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null } }),
      issueId: "i1", journal: w.store.executions(), deps: w.deps,
      instance: { id: "ciPassed", stage: "implementation", idempotencyKey: "second", resumed: false },
    })).rejects.toBeInstanceOf(StaleEpochError);
    expect(reruns(w)).toEqual(["rerun id-Tests"]);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-rerun")).toHaveLength(1);
  });

  test("AC-18.1 AC-19.2: a permanently rejected rerun stops blocked with the provider's reason, and stays stopped without another attempt", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests")] }));
    w.provider.rerunErrors = [new CiRerunRejectedError("Resource not accessible by integration")];
    for (const key of ["second", "third"]) {
      const stopped = await visit(w, key, ci({ runs: [failedRun("Tests")] })) as Fail;
      expect(stopped.route).toEqual({ stop: "blocked" });
      expect(stopped.message).toContain("Tests");
      expect(stopped.message).toContain("Resource not accessible by integration");
    }
    // The check later disappearing from the provider's list does not let the gate pass.
    const gone = await visit(w, "gone", ci({ runs: [crun("Build", "passed")] })) as Fail;
    expect(gone.route).toEqual({ stop: "blocked" });
    expect(reruns(w)).toHaveLength(1);
  });

  test("AC-18.2: a transient rerun error is an infrastructure error, and the ambiguous request is never sent twice", async () => {
    // A known refusal and an accepted request whose response was lost look the same to the gate.
    for (const lost of [false, true]) {
      const w = await world();
      w.provider.onRerun = (target) => { target.state = "running"; };
      w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
      await visit(w, "first", ci({ runs: [failedRun("Tests")] }));
      if (lost) w.provider.lostResponses = [new Error("socket hang up")];
      else w.provider.rerunErrors = [new Error("socket hang up")];
      await expect(visit(w, "second", ci({ runs: [failedRun("Tests")] }))).rejects.toBeInstanceOf(InfrastructureError);
      expect(w.store.executions().ciMarks("i1", "head1", "failed-rerun")).toHaveLength(1);
      const next = await visit(w, "third", lost ? ci({ runs: [crun("Tests", "running", { id: "id-Tests-2" })] }) : ci({ runs: [failedRun("Tests")] }));
      expect(next.status).toBe("pending");
      expect(reruns(w)).toEqual(["rerun id-Tests"]);
    }
    // A request the provider refused without effect (a rate limit) is released and sent again.
    {
      const refused = await world();
      refused.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
      refused.provider.onRerun = (target) => { target.state = "running"; };
      await visit(refused, "first", ci({ runs: [failedRun("Tests")] }));
      refused.provider.rerunErrors = [new CiRerunDeferredError("GitHub rate-limited the rerun request")];
      await expect(visit(refused, "second", ci({ runs: [failedRun("Tests")] }))).rejects.toBeInstanceOf(InfrastructureError);
      expect(refused.store.executions().ciMarks("i1", "head1", "failed-rerun")).toEqual([]);
      const next = await visit(refused, "third", ci({ runs: [failedRun("Tests")] }));
      expect(next.status).toBe("pending");
      expect(reruns(refused)).toEqual(["rerun id-Tests", "rerun id-Tests"]);
      expect(refused.store.executions().ciMarks("i1", "head1", "failed-rerun")).toHaveLength(1);
    }
  });

  const flakyEvents = (w: W) => w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "ci.flakyFailure");

  test("a refused rerun that the operator then ran by hand to green passes without a flaky record, and a red manual rerun stays blocked", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests")] }));
    w.provider.rerunErrors = [new CiRerunRejectedError("the token cannot rerun checks")];
    expect(((await visit(w, "second", ci({ runs: [failedRun("Tests")] }))) as Fail).route).toEqual({ stop: "blocked" });
    expect(((await visit(w, "red", ci({ runs: [failedRun("Tests", { id: "id-Tests-manual" })] }))) as Fail).route).toEqual({ stop: "blocked" });
    expect(((await visit(w, "still-original", ci({ runs: [failedRun("Tests")] }))) as Fail).route).toEqual({ stop: "blocked" });
    const green = await visit(w, "green", ci({ runs: [crun("Tests", "passed", { id: "id-Tests-manual" })] }));
    expect(green.status).toBe("pass");
    expect(flakyEvents(w)).toEqual([]);
    expect(reruns(w)).toHaveLength(1);
  });

  test("a rerun that failed again keeps its needs-intervention stop and links when another requested rerun was cancelled or never started", async () => {
    for (const other of [crun("Lint", "cancelled", { id: "l2", url: "https://ci/Lint/rerun" }), crun("Lint", "failed", { id: "l2", neverStarted: { annotation: null } })]) {
      const w = await world();
      const original = () => ci({ runs: [failedRun("Tests", { url: "https://ci/Tests/orig" }), failedRun("Lint", { url: "https://ci/Lint/orig" })] });
      await visit(w, "first", original());
      await visit(w, "second", original());
      const stopped = await visit(w, "third", ci({ runs: [failedRun("Tests", { id: "t2", url: "https://ci/Tests/rerun" }), other] })) as Fail;
      expect(stopped.route).toEqual({ stop: "needs-intervention" });
      expect(stopped.message).toContain("- Tests (original run: https://ci/Tests/orig; rerun: https://ci/Tests/rerun)");
    }
    // Without an executed failure the cancellation and infrastructure paths are preserved.
    const w = await world();
    const original = () => ci({ runs: [failedRun("Tests"), failedRun("Lint")] });
    await visit(w, "first", original());
    await visit(w, "second", original());
    const cancelled = await visit(w, "third", ci({ runs: [crun("Tests", "passed", { id: "t2" }), crun("Lint", "cancelled", { id: "l2" })] })) as Fail;
    expect(cancelled.route).toEqual({ stop: "blocked" });
    expect(cancelled.message).toContain("Lint");
    await expect(visit(w, "fourth", ci({ runs: [crun("Tests", "passed", { id: "t2" }), crun("Lint", "failed", { id: "l2", neverStarted: { annotation: null } })] }))).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("a check that was refused and is now ignored neither holds the gate nor suppresses the flaky record of an applicable rerun", async () => {
    const w = await world();
    const original = () => ci({ runs: [failedRun("Build"), failedRun("Tests")] });
    await visit(w, "first", original());
    // Build's rerun is accepted; Tests' is refused for good.
    w.provider.rerunErrors = [null, new CiRerunRejectedError("the token cannot rerun checks")];
    expect(((await visit(w, "second", original())) as Fail).route).toEqual({ stop: "blocked" });
    (w.deps.config.repositories.repo as { ci: { ignoreChecks: string[] } }).ci.ignoreChecks = ["Tests"];
    const passed = await visit(w, "third", ci({ runs: [crun("Build", "passed", { id: "b2" })] }));
    expect(passed.status).toBe("pass");
    expect(flakyEvents(w)).toHaveLength(1);
    expect(JSON.stringify(flakyEvents(w))).toContain("Build");
    expect(JSON.stringify(flakyEvents(w))).not.toContain("Tests");
    expect(reruns(w)).toEqual(["rerun id-Build", "rerun id-Tests"]);
  });

  test("a cancelled rerun that a rate limit refused is released and sent again on the next visit", async () => {
    const w = await world();
    const cancelled = ci({ runs: [crun("Tests", "cancelled", { rerunnable: true })] });
    w.provider.rerunErrors = [new CiRerunDeferredError("GitHub rate-limited the rerun request")];
    await expect(visit(w, "first", cancelled)).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.store.executions().ciMarks("i1", "head1", "rerun")).toEqual([]);
    expect((await visit(w, "second", cancelled)).status).toBe("pending");
    expect(reruns(w)).toEqual(["rerun id-Tests", "rerun id-Tests"]);
  });

  test("through the real GitHub adapter, a rerun finished in its own workflow is found behind a newer same-name run of another workflow", async () => {
    class Sim implements GitHubTransport {
      runs: unknown[] = [];
      posts: string[] = [];
      async request<T>(request: GitHubTransportRequest): Promise<T> {
        if (request.method === "POST") { this.posts.push(request.path); return {} as T; }
        if (request.path.includes("/check-runs?")) return [{ check_runs: this.runs }] as T;
        if (request.path.includes("/actions/runs?")) return { workflow_runs: [] } as T;
        if (request.path.endsWith("/logs")) return "##[error] Tests broke" as T;
        if (request.path.includes("/actions/jobs/")) return { runner_name: "runner", steps: [{ status: "completed" }] } as T;
        throw new Error(`unexpected ${request.path}`);
      }
    }
    const at = (id: number, workflow: number, conclusion: string) => ({
      id, name: "Tests", status: "completed", conclusion, app: { slug: "github-actions" },
      details_url: `https://example.com/o/r/actions/runs/${workflow}/job/${id}`, started_at: null, completed_at: null,
    });
    for (const rerunConclusion of ["success", "failure"]) {
      const w = await world();
      const sim = new Sim();
      (w.deps as { ci: unknown }).ci = { provider: () => new GitHubActionsCiProvider(new GitHubAdapter(sim, "conveyor")), watchAdvisory: () => {} };
      const gate = async (key: string) => {
        const snapshot = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
        return visit(w, key, snapshot);
      };
      sim.runs = [at(11, 900, "failure")];
      expect((await gate("first")).status).toBe("fail");
      expect((await gate("second")).status).toBe("pending");
      expect(sim.posts).toHaveLength(1);
      // The rerun finished in workflow 900 while a newer workflow 901 reports its own Tests result.
      sim.runs = [at(11, 900, "failure"), at(12, 900, rerunConclusion), at(20, 901, "success")];
      w.clock.now += 600_000;
      const result = await gate("third");
      if (rerunConclusion === "success") expect(result.status).toBe("pass");
      else {
        expect((result as Fail).route).toEqual({ stop: "needs-intervention" });
        expect((result as Fail).message).toContain("rerun: https://example.com/o/r/actions/runs/900/job/12");
      }
      expect(sim.posts).toHaveLength(1);
    }
  });

  test("through the real GitHub adapter, a skipped rerun passes and a newer failure of another workflow stops blocked on every visit, never a never-started error", async () => {
    class Sim implements GitHubTransport {
      runs: unknown[] = [];
      posts: string[] = [];
      async request<T>(request: GitHubTransportRequest): Promise<T> {
        if (request.method === "POST") { this.posts.push(request.path); return {} as T; }
        if (request.path.includes("/check-runs?")) return [{ check_runs: this.runs }] as T;
        if (request.path.includes("/actions/runs?")) return { workflow_runs: [] } as T;
        if (request.path.endsWith("/logs")) return "##[error] Tests broke" as T;
        if (request.path.includes("/actions/jobs/")) return { runner_name: "runner", steps: [{ status: "completed" }] } as T;
        throw new Error(`unexpected ${request.path}`);
      }
    }
    const at = (id: number, workflow: number, conclusion: string) => ({
      id, name: "Tests", status: "completed", conclusion, app: { slug: "github-actions" },
      details_url: `https://example.com/o/r/actions/runs/${workflow}/job/${id}`, started_at: null, completed_at: null,
    });
    for (const scenario of ["skipped", "other-workflow-failure"] as const) {
      const w = await world();
      const sim = new Sim();
      (w.deps as { ci: unknown }).ci = { provider: () => new GitHubActionsCiProvider(new GitHubAdapter(sim, "conveyor")), watchAdvisory: () => {} };
      const gate = async (key: string) => {
        const snapshot = (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
        return visit(w, key, snapshot);
      };
      sim.runs = [at(11, 900, "failure")];
      expect((await gate("first")).status).toBe("fail");
      expect((await gate("second")).status).toBe("pending");
      w.clock.now += 600_000;
      if (scenario === "skipped") {
        sim.runs = [at(11, 900, "failure"), at(12, 900, "skipped")];
        expect((await gate("third")).status).toBe("pass");
      } else {
        sim.runs = [at(11, 900, "failure"), at(12, 900, "success"), at(20, 901, "failure")];
        // The provider could rerun it, but the head's one rerun is spent: implementation has nothing to change on this head.
        for (const key of ["third", "fourth"]) {
          const result = await gate(key) as Fail;
          expect(result.status).toBe("fail");
          expect(result.route).toEqual({ stop: "blocked" });
          expect(result.message).toContain("one automatic rerun was already used");
        }
        expect(sim.posts).toHaveLength(1);
      }
    }
  });

  test("a newer non-rerunnable failure with the name of a passed rerun stops blocked, and a cancelled one beside a skipped rerun stops blocked, never a never-started error", async () => {
    for (const newer of ["failed", "cancelled"] as const) {
      const w = await world();
      const original = failedRun("Tests", { id: "11", group: "900" });
      await visit(w, "first", ci({ runs: [original] }));
      expect((await visit(w, "second", ci({ runs: [original] }))).status).toBe("pending");
      const rerun = crun("Tests", newer === "failed" ? "passed" : "skipped", { id: "12", group: "900", rerunnable: true });
      const external = crun("Tests", newer, { id: "20", group: "901", rerunnable: false, log: "##[error] external" });
      const result = await visit(w, "third", ci({ runs: [original, rerun, external] })) as Fail;
      expect(result.status).toBe("fail");
      expect(result.route).toEqual({ stop: "blocked" });
      expect(result.message).toContain("Tests");
      expect(reruns(w)).toHaveLength(1);
    }
  });

  test("the current failure beside a passed rerun is observed, so the same diagnosis on the next head stops for intervention", async () => {
    const w = await world();
    const original = failedRun("Tests", { id: "11", group: "900" });
    await visit(w, "first", ci({ runs: [original] }));
    await visit(w, "second", ci({ runs: [original] }));
    const rerun = crun("Tests", "passed", { id: "12", group: "900", rerunnable: true });
    const lint = failedRun("Tests", { id: "20", group: "901", log: "##[error] lint broke" });
    const first = await visit(w, "third", ci({ runs: [original, rerun, lint] })) as Fail;
    expect(first.status).toBe("fail");
    expect(first.route).toEqual({ stop: "blocked" });
    const next = await visit(w, "fourth", ci({ headSha: "head2", runs: [failedRun("Tests", { id: "30", log: "##[error] lint broke" })] })) as Fail;
    expect(next.route).toEqual({ stop: "needs-intervention" });
    expect(next.message).toContain("same required CI failure repeated");
  });

  test("a same-name result of another invocation is not the answer to the rerun; only a run of the original invocation is", async () => {
    const w = await world();
    const original = (over: Partial<CiContext["runs"][number]> = {}) => failedRun("Tests", { group: "900", ...over });
    await visit(w, "first", ci({ runs: [original()] }));
    await visit(w, "second", ci({ runs: [original()] }));
    // A manual dispatch passes while the real rerun is pending: it must neither pass the gate nor be reported as the rerun.
    const unrelated = await visit(w, "dispatch", ci({ runs: [crun("Tests", "passed", { id: "id-Tests-manual", group: "901" })] })) as Pending;
    expect(unrelated.status).toBe("pending");
    expect(flakyEvents(w)).toEqual([]);
    const unrelatedFail = await visit(w, "dispatch-red", ci({ runs: [failedRun("Tests", { id: "id-Tests-manual", group: "901" })] }));
    expect(unrelatedFail.status).toBe("pending");
    const rerun = await visit(w, "rerun", ci({ runs: [crun("Tests", "passed", { id: "id-Tests-2", group: "900" })] }));
    expect(rerun.status).toBe("pass");
    expect(flakyEvents(w).map((event) => event.payload)).toEqual([{ checkNames: ["Tests"] }]);
  });

  test("a rerun result that never started is an infrastructure error and a cancelled one stops blocked, never a failed rerun", async () => {
    for (const result of ["never-started", "cancelled"] as const) {
      const w = await world();
      await visit(w, "first", ci({ runs: [failedRun("Tests")] }));
      await visit(w, "second", ci({ runs: [failedRun("Tests")] }));
      const snapshot = ci({ runs: [result === "cancelled"
        ? crun("Tests", "cancelled", { id: "id-Tests-2", rerunnable: true })
        : failedRun("Tests", { id: "id-Tests-2", neverStarted: { annotation: "No runner matched" } })] });
      if (result === "cancelled") {
        const stopped = await visit(w, "third", snapshot) as Fail;
        expect(stopped.route).toEqual({ stop: "blocked" });
        expect(stopped.message).toContain("cancelled");
      } else {
        await expect(visit(w, "third", snapshot)).rejects.toBeInstanceOf(InfrastructureError);
      }
      expect(reruns(w)).toHaveLength(1);
    }
  });

  test("a check added to ci.ignoreChecks while its rerun is pending no longer holds the gate or appears in the history", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests"), failedRun("Lint")] }));
    await visit(w, "second", ci({ runs: [failedRun("Tests"), failedRun("Lint")] }));
    (w.deps.config.repositories as Record<string, { ci: { ignoreChecks: string[] } }>).repo!.ci.ignoreChecks.push("Tests");
    // ci.load now drops Tests from the snapshot.
    const passed = await visit(w, "third", ci({ runs: [crun("Lint", "passed", { id: "id-Lint-2" })] }));
    expect(passed.status).toBe("pass");
    expect(flakyEvents(w).map((event) => event.payload)).toEqual([{ checkNames: ["Lint"] }]);
    expect(reruns(w)).toEqual(["rerun id-Tests", "rerun id-Lint"]);
  });

  test("a rerun that finishes skipped passes the gate as before but is not recorded as a verified flaky pass", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests"), failedRun("Lint")] }));
    await visit(w, "second", ci({ runs: [failedRun("Tests"), failedRun("Lint")] }));
    const done = await visit(w, "third", ci({ runs: [crun("Tests", "skipped", { id: "id-Tests-2" }), crun("Lint", "passed", { id: "id-Lint-2" })] }));
    expect(done.status).toBe("pass");
    expect(flakyEvents(w).map((event) => event.payload)).toEqual([{ checkNames: ["Lint"] }]);
  });

  test("AC-21.2: a new head with the same diagnosed failure stops needs-intervention instead of rerunning", async () => {
    const w = await world();
    await visit(w, "first", ci({ headSha: "head1", runs: [failedRun("Tests", { log: "##[error] same" })] }));
    const stopped = await visit(w, "second", ci({ headSha: "head2", runs: [failedRun("Tests", { log: "##[error] same" })] })) as Fail;
    expect(stopped.route).toEqual({ stop: "needs-intervention" });
    expect(stopped.message).toContain("same required CI failure repeated");
    expect(reruns(w)).toEqual([]);
  });

  test("AC-22.1: a cancelled rerunnable check alone is rerun on the first visit through the journal, without a failure observation", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "cancelled", { canRerun: true })];
    const load = async () => (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
    const first = await visit(w, "first", await load()) as Pending;
    expect(first.status).toBe("pending");
    expect(first.message).toContain("Tests (rerun requested)");
    // The provider still reports the rerun's own run as cancelled: it is running, not failed.
    expect((await visit(w, "second", await load())).status).toBe("pending");
    w.provider.runs = [ciRun("Tests", "cancelled", { id: "id-Tests-2", canRerun: true })];
    const third = await visit(w, "third", await load()) as Fail;
    expect(third.route).toEqual({ stop: "blocked" });
    expect(third.message).toContain("one rerun for this head was already used");
    expect(reruns(w)).toEqual(["rerun id-Tests"]);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-first")).toEqual([]);
    expect(lastObservation(w)).toBeNull();
  });

  test("AC-22.2: a cancelled check beside a real failure keeps the first-failure route and spends no failed-check rerun", async () => {
    const w = await world();
    const result = await visit(w, "first", ci({ runs: [crun("Tests", "cancelled", { rerunnable: true }), failedRun("Lint")] })) as Fail;
    expect(result.status).toBe("fail");
    expect(result.route).toBeUndefined();
    expect(result.message).toContain("Lint");
    expect(reruns(w)).toEqual([]);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-first")).toHaveLength(1);
  });

  test("a passing rerun is recorded as a passed gate observation under the polling task key", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests")] }));
    expect((await visit(w, "second", ci({ runs: [failedRun("Tests")] }))).status).toBe("pending");
    const passing = ci({ runs: [crun("Tests", "passed", { id: "id-Tests-2" })] });
    expect((await visit(w, "second", passing)).status).toBe("pass");
    expect(lastObservation(w)).toMatchObject({ outcome: "passed", taskKey: "second" });
  });

  test("AC-12.3 AC-15.1 AC-16.1 AC-16.2: the first failure, its link and the accepted rerun survive a restart", async () => {
    const w = await world();
    await visit(w, "first", ci({ runs: [failedRun("Tests", { url: "https://ci/Tests/orig" })] }));
    // A restart before any rerun still allows the single rerun. Later polls no longer carry the original link.
    const reopened = await restarted(w);
    reopened.provider.onRerun = (target) => { target.state = "running"; };
    expect((await visit(reopened, "second", ci({ runs: [failedRun("Tests", { url: null })] }))).status).toBe("pending");
    expect(reruns(reopened)).toEqual(["rerun id-Tests"]);
    // A restart after the accepted rerun: the original result is still pending and nothing is rerun again.
    const again = await restarted(reopened);
    expect((await visit(again, "third", ci({ runs: [failedRun("Tests", { url: null })] }))).status).toBe("pending");
    expect((await visit(again, "fourth", ci({ runs: [crun("Tests", "running", { id: "id-Tests-2" })] }))).status).toBe("pending");
    await run("ci.start", { context: gateCtx(ci({ runs: [failedRun("Tests")] })), deps: again.deps });
    expect(again.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual([]);
    // The original link was stored at the first observation: the failed rerun's stop still carries it.
    const final = await restarted(again);
    const stopped = await visit(final, "fifth", ci({ runs: [failedRun("Tests", { id: "id-Tests-2", url: "https://ci/Tests/rerun" })] })) as Fail;
    expect(stopped.route).toEqual({ stop: "needs-intervention" });
    expect(stopped.message).toContain("https://ci/Tests/orig");
    expect(stopped.message).toContain("https://ci/Tests/rerun");
    final.store.close();
  });
});

describe("a failed or cancelled check whose workflow run has not finished", () => {
  type W = Awaited<ReturnType<typeof world>>;
  /** GitHub as the real provider sees it: check runs, the workflow runs of the commit and by id, and job rerun requests. */
  class Sim implements GitHubTransport {
    runs: unknown[] = [];
    workflowStatus: Record<number, string> = {};
    posts: string[] = [];
    refusal: GitHubTransportError | null = null;
    async request<T>(request: GitHubTransportRequest): Promise<T> {
      if (request.method === "POST") {
        this.posts.push(request.path);
        if (this.refusal && request.path.endsWith("/rerun")) throw this.refusal;
        return {} as T;
      }
      const workflow = (id: number) => ({ id, head_sha: "head1", status: this.workflowStatus[id] ?? "completed" });
      if (request.path.includes("/check-runs?")) return [{ check_runs: this.runs }] as T;
      if (request.path.includes("/actions/runs?")) return { workflow_runs: Object.keys(this.workflowStatus).map((id) => workflow(Number(id))) } as T;
      const byId = /\/actions\/runs\/(\d+)$/.exec(request.path);
      if (byId) return workflow(Number(byId[1])) as T;
      if (request.path.endsWith("/logs")) return "##[error] Tests broke" as T;
      if (request.path.includes("/actions/jobs/")) return { runner_name: "runner", steps: [{ status: "completed" }] } as T;
      throw new Error(`unexpected ${request.path}`);
    }
  }
  const at = (id: number, name: string, workflow: number, status: string, conclusion: string | null) => ({
    id, name, status, conclusion, app: { slug: "github-actions" },
    details_url: `https://example.com/o/r/actions/runs/${workflow}/job/${id}`, started_at: null, completed_at: null,
  });
  const alreadyRunning = () => new GitHubTransportError("GitHub API POST repos/o/r/actions/jobs/11/rerun failed: The workflow run containing this job is already running (HTTP 403)", 1, "gh: The workflow run containing this job is already running (HTTP 403)");
  async function setup() {
    const w = await world();
    const sim = new Sim();
    (w.deps as { ci: unknown }).ci = { provider: () => new GitHubActionsCiProvider(new GitHubAdapter(sim, "conveyor")), watchAdvisory: () => {} };
    return { w, sim };
  }
  const load = async (w: W) => (await run("ci.load", { context: { change: change() }, deps: w.deps }) as Pass).output as CiContext;
  const visit = async (w: W, key: string) => run("ci.passed", {
    context: gateCtx(await load(w), {
      run: { stage: "implementation", stageEpoch: w.store.executions().stageEpoch("i1"), attempt: 1, maxAttempts: 3, taskInstanceId: "ciPassed", enteredAt: new Date(T0).toISOString(), feedback: null },
    }),
    issueId: "i1", journal: w.store.executions(), deps: w.deps,
    instance: { id: "ciPassed", stage: "implementation", idempotencyKey: key, resumed: false },
  }) as Promise<Pass | Fail | Pending>;
  const marks = (w: W, kind: Parameters<ReturnType<ConveyorStore["executions"]>["ciMarks"]>[2]) => w.store.executions().ciMarks("i1", "head1", kind);
  let probes = 0;
  // Each probe is a new observation, so it compares with everything recorded before it, and only what was recorded before it.
  const lastObservation = (w: W) => w.store.executions().recordCiGateObservation({
    issueId: "i1", stage: "implementation", expectedEpoch: w.store.executions().stageEpoch("i1"), taskKey: `probe-${probes++}`,
    headSha: "probe", outcome: "passed", fingerprint: null, checkNames: [], evidence: [], changeUrl: PR_URL,
  }).previous;
  const rerunPosts = (sim: Sim) => sim.posts.filter((path) => path.endsWith("/rerun"));

  test("AC-1.1: the first visit waits, and records nothing that would later count as the first failure", async () => {
    const { w, sim } = await setup();
    sim.runs = [at(11, "Tests", 900, "completed", "failure"), at(12, "Build", 900, "in_progress", null)];
    sim.workflowStatus = { 900: "in_progress" };
    const result = await visit(w, "first") as Pending;
    expect(result.status).toBe("pending");
    expect((result as { route?: unknown }).route).toBeUndefined();
    expect(sim.posts).toEqual([]);
    expect(marks(w, "failed-first")).toEqual([]);
    expect(marks(w, "failed-visit")).toEqual([]);
    expect(lastObservation(w)).toBeNull();
  });

  test("AC-1.1: a failed check waits for a check of another workflow run, then fails with it finished", async () => {
    const { w, sim } = await setup();
    sim.runs = [at(11, "Tests", 900, "completed", "failure"), at(20, "Other", 901, "in_progress", null)];
    sim.workflowStatus = { 900: "completed", 901: "in_progress" };
    const first = await visit(w, "first") as Pending;
    expect(first.status).toBe("pending");
    expect((first as { route?: unknown }).route).toBeUndefined();
    expect(sim.posts).toEqual([]);
    expect(marks(w, "failed-first")).toEqual([]);
    expect(marks(w, "failed-visit")).toEqual([]);
    expect(lastObservation(w)).toBeNull();
    sim.runs = [at(11, "Tests", 900, "completed", "failure"), at(20, "Other", 901, "completed", "success")];
    sim.workflowStatus = { 900: "completed", 901: "completed" };
    const second = await visit(w, "second") as Fail;
    expect(second.status).toBe("fail");
    expect(second.route).toBeUndefined();
    expect(second.message).toContain("Tests");
    expect(JSON.stringify(second)).toContain("Tests broke");
    expect(marks(w, "failed-first")).toHaveLength(1);
    expect(lastObservation(w)).not.toBeNull();
  });

  test("AC-3.1: once the run has completed, the first visit fails the gate; the rerun follows on the visit after", async () => {
    const { w, sim } = await setup();
    sim.runs = [at(11, "Tests", 900, "completed", "failure"), at(12, "Build", 900, "in_progress", null)];
    sim.workflowStatus = { 900: "in_progress" };
    expect((await visit(w, "first")).status).toBe("pending");
    sim.runs = [at(11, "Tests", 900, "completed", "failure"), at(12, "Build", 900, "completed", "success")];
    sim.workflowStatus = { 900: "completed" };
    const second = await visit(w, "second") as Fail;
    expect(second.status).toBe("fail");
    expect(second.route).toBeUndefined();
    expect(second.message).toContain("Tests");
    expect(JSON.stringify(second)).toContain("Tests broke");
    expect(sim.posts).toEqual([]);
    expect(marks(w, "failed-first")).toHaveLength(1);
    const third = await visit(w, "third") as Pending;
    expect(third.status).toBe("pending");
    expect(third.message).toContain("Tests (rerun requested)");
    expect(rerunPosts(sim)).toEqual(["repos/o/r/actions/jobs/11/rerun"]);
  });

  test("AC-4.1 AC-6.1: a rerun due while the run is open is held back, then sent once after the run completed", async () => {
    const { w, sim } = await setup();
    sim.runs = [at(11, "Tests", 900, "completed", "failure")];
    sim.workflowStatus = { 900: "completed" };
    expect((await visit(w, "first")).status).toBe("fail");
    sim.workflowStatus = { 900: "in_progress" };
    const held = await visit(w, "second") as Pending;
    expect(held.status).toBe("pending");
    expect((held as { route?: unknown }).route).toBeUndefined();
    expect(sim.posts).toEqual([]);
    expect(marks(w, "failed-rerun")).toEqual([]);
    expect(marks(w, "failed-rejected")).toEqual([]);
    sim.workflowStatus = { 900: "completed" };
    const sent = await visit(w, "third") as Pending;
    expect(sent.status).toBe("pending");
    expect(sent.message).toContain("Tests (rerun requested)");
    expect(rerunPosts(sim)).toHaveLength(1);
    await visit(w, "fourth");
    expect(rerunPosts(sim)).toHaveLength(1);
  });

  test("AC-7.1 AC-7.2: a cancelled check is not rerun while its run is open, and the one rerun is still sent once it completed", async () => {
    const { w, sim } = await setup();
    sim.runs = [at(11, "Tests", 900, "completed", "cancelled"), at(12, "Build", 900, "in_progress", null)];
    sim.workflowStatus = { 900: "in_progress" };
    await run("ci.start", { context: gateCtx(await load(w)), deps: w.deps });
    expect(rerunPosts(sim)).toEqual([]);
    const held = await visit(w, "first") as Pending;
    expect(held.status).toBe("pending");
    expect((held as { route?: unknown }).route).toBeUndefined();
    expect(rerunPosts(sim)).toEqual([]);
    expect(marks(w, "rerun")).toEqual([]);
    expect(marks(w, "rerun-id")).toEqual([]);
    sim.runs = [at(11, "Tests", 900, "completed", "cancelled"), at(12, "Build", 900, "completed", "success")];
    sim.workflowStatus = { 900: "completed" };
    await run("ci.start", { context: gateCtx(await load(w)), deps: w.deps });
    expect(rerunPosts(sim)).toHaveLength(1);
    expect((await visit(w, "second")).status).toBe("pending");
    expect((await visit(w, "third")).status).toBe("pending");
    expect(rerunPosts(sim)).toHaveLength(1);
  });

  test("AC-11.1 AC-12.1: a rerun refused because the run is still going leaves the gate pending with no record, and is sent again later", async () => {
    const { w, sim } = await setup();
    sim.runs = [at(11, "Tests", 900, "completed", "failure")];
    sim.workflowStatus = { 900: "completed" };
    expect((await visit(w, "first")).status).toBe("fail");
    sim.refusal = alreadyRunning();
    const refused = await visit(w, "second") as Pending;
    expect(refused.status).toBe("pending");
    expect((refused as { route?: unknown }).route).toBeUndefined();
    expect(refused.message).not.toContain("Actions write permission");
    expect(rerunPosts(sim)).toHaveLength(1);
    expect(marks(w, "failed-rejected")).toEqual([]);
    expect(marks(w, "failed-rerun")).toEqual([]);
    sim.refusal = null;
    const sent = await visit(w, "third") as Pending;
    expect(sent.status).toBe("pending");
    expect(sent.message).toContain("Tests (rerun requested)");
    expect(rerunPosts(sim)).toHaveLength(2);
    await visit(w, "fourth");
    expect(rerunPosts(sim)).toHaveLength(2);
    expect(marks(w, "failed-rejected")).toEqual([]);
  });

  test("AC-11.2: the same refusal of a cancelled check's rerun leaves the gate pending and releases the marks", async () => {
    const { w, sim } = await setup();
    sim.runs = [at(11, "Tests", 900, "completed", "cancelled")];
    sim.workflowStatus = { 900: "completed" };
    sim.refusal = alreadyRunning();
    const result = await visit(w, "first");
    expect(result.status).toBe("pending");
    expect(rerunPosts(sim)).toHaveLength(1);
    expect(marks(w, "rerun")).toEqual([]);
    expect(marks(w, "rerun-id")).toEqual([]);
  });
});

describe("the one automatic rerun through the stage executor", () => {
  const gateConfig = (onFail?: Record<string, string>) => configSchema.parse({
    settings: { database: "/d", logs: "/l", workspaces: "/w", artifacts: "/a" },
    labels: { stageTemplate: "c:{stage}", states: { blocked: "c:blocked", done: "c:done" }, metadata: { closable: "c:closable", orderTemplate: "c:order:{number}" } },
    sources: { github: { type: "github" } },
    pipelines: {
      delivery: {
        stages: [
          { id: "implementation", concurrency: 1, retries: 2, actions: [], "exit-gate": [{ task: "change.mergeable" }] },
          {
            id: "ci-gate", concurrency: 1, retries: 2, actions: [],
            "exit-gate": [{ task: "ci.passed", with: { settleSeconds: 1 }, ...(onFail ? { onFail } : {}) }],
          },
        ],
      },
    },
    repositories: { sample: { source: "github", address: "o/r", folder: "/r", pipeline: "delivery", ci: { mode: "required", flaky: { maxReruns: 1, fileIssues: true } } } },
  });

  async function gate(options: { ignoreChecks?: string[]; running?: boolean } = {}) {
    const w = await world(options);
    const notes: string[] = [];
    const executor = new StageExecutor({
      registry, journal: w.store.executions(), clock: () => new Date(w.clock.now),
      notify: (message) => { notes.push(message); }, setStatus: () => {}, settings: { maxReturns: 5 },
    });
    const baseContext: TaskContext = {
      schemaVersion: 1, configHash: "h",
      run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
      item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
      checkpoints: { ciPassed: null, reviewPassed: null },
    };
    const pipeline = compilePipeline({ config: gateConfig({ return: "implementation" }), repositoryId: "sample", registry });
    if (options.running !== false) w.provider.onRerun = (target) => { target.state = "running"; };
    const execute = () => executor.execute({ issueId: "i1", pipeline, stageId: "ci-gate", baseContext, deps: w.deps });
    /** The item went back to implementation and returned to the gate on the same head: the real transition bumps the stage epoch. */
    const project = (stage: string) => w.store.setIssueProjection("i1", { stage, state: "active", warning: null });
    project("ci-gate");
    const transit = (from: string, to: string, kind: string) => {
      const id = `t-${w.store.listStageTransitions("i1").length}-${to}`;
      w.store.beginStageTransition({ id, issueId: "i1", fromStage: from, toStage: to, kind, sourceMutationId: null, detail: { reason: null, requiredFixes: [], resultStatus: null } });
      w.store.completeStageTransition(id);
      project(to);
    };
    /** The item went back to implementation, which changed nothing, and returned to the gate: both moves are recorded. */
    const returnToGate = () => { transit("ci-gate", "implementation", "correction"); transit("implementation", "ci-gate", "advance"); return execute(); };
    const implementationReturns = () => w.store.listStageTransitions("i1").filter((transition) => transition.toStage === "implementation").length;
    const reruns = () => w.provider.calls.filter((call) => call.startsWith("rerun"));
    const flaky = () => w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "ci.flakyFailure");
    return { w, notes, execute, returnToGate, reruns, flaky, implementationReturns };
  }
  const reasonOf = (outcome: unknown) => (outcome as { reason: string }).reason;

  test("AC-3.2 AC-8.1 AC-9.1 AC-9.2: a same-head return reruns, waits, and a passing rerun advances with one flaky record", async () => {
    const { w, execute, returnToGate, reruns, flaky } = await gate();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true }), ciRun("Lint", "failed", { canRerun: true }), ciRun("Build", "passed")];
    w.provider.logs["id-Tests"] = "##[error] a";
    w.provider.logs["id-Lint"] = "##[error] b";
    expect(await execute()).toMatchObject({ kind: "correction", targetStageId: "implementation" });
    expect(reruns()).toEqual([]);
    expect(await returnToGate()).toMatchObject({ kind: "parked", reason: "pending" });
    expect(reruns()).toEqual(["rerun id-Tests", "rerun id-Lint"]);
    w.clock.now += 60_000;
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    w.provider.runs = [ciRun("Tests", "passed", { id: "id-Tests-2" }), ciRun("Lint", "passed", { id: "id-Lint-2" }), ciRun("Build", "passed")];
    w.clock.now += 5 * 60_000;
    expect(await execute()).toMatchObject({ kind: "advance", stageId: "ci-gate" });
    expect(w.store.executions().getContext("i1")!.context.checkpoints.ciPassed).toMatchObject({ sha: "head1" });
    // The executor's own evaluation recorded the pass for this head under its task key.
    const probe = w.store.executions().recordCiGateObservation({
      issueId: "i1", stage: "ci-gate", expectedEpoch: w.store.executions().stageEpoch("i1"), taskKey: "probe",
      headSha: "probe", outcome: "passed", fingerprint: null, checkNames: [], evidence: [], changeUrl: PR_URL,
    });
    expect(probe.previous).toMatchObject({ outcome: "passed", headSha: "head1", checkNames: ["Build", "Lint", "Tests"] });
    // The observation belongs to the very execution of ci.passed that the executor completed with the pass.
    const reader = new Database(w.dbPath, { readonly: true });
    const completed = reader.query("SELECT idempotency_key FROM task_executions WHERE issue_id = 'i1' AND stage = 'ci-gate' AND state = 'completed' AND task_instance_id LIKE '%assed%'").all() as Array<{ idempotency_key: string }>;
    reader.close();
    expect(completed.map((row) => row.idempotency_key)).toContain(probe.previous!.taskKey);
    expect(flaky().map((event) => event.payload)).toEqual([{ checkNames: ["Lint", "Tests"] }]);
    expect(w.notes.some(([, note]) => note.includes("Lint, Tests"))).toBe(true);
    // Evaluating the passed head again under a new task key records nothing more.
    expect(await returnToGate()).toMatchObject({ kind: "advance" });
    expect(flaky()).toHaveLength(1);
    expect(reruns()).toHaveLength(2);
  });

  test("AC-9.1 history: only a pass after a rerun records a flaky failure naming the checks that originally failed", async () => {
    const plain = await gate();
    plain.w.provider.runs = [ciRun("Tests", "passed")];
    await plain.execute();
    plain.w.clock.now += 5 * 60_000;
    expect(await plain.execute()).toMatchObject({ kind: "advance" });
    expect(plain.flaky()).toEqual([]);
    const flakyRun = await gate();
    flakyRun.w.provider.runs = [ciRun("Tests", "failed", { canRerun: true }), ciRun("Lint", "failed", { canRerun: true })];
    flakyRun.w.provider.logs["id-Tests"] = "##[error] a";
    flakyRun.w.provider.logs["id-Lint"] = "##[error] b";
    await flakyRun.execute();
    await flakyRun.returnToGate();
    flakyRun.w.provider.runs = [ciRun("Tests", "passed", { id: "id-Tests-2" }), ciRun("Lint", "passed", { id: "id-Lint-2" })];
    flakyRun.w.clock.now += 5 * 60_000;
    expect(await flakyRun.execute()).toMatchObject({ kind: "advance" });
    expect(flakyRun.flaky().map((event) => event.payload)).toEqual([{ checkNames: ["Lint", "Tests"] }]);
    expect(flakyRun.w.notes.some(([, note]) => note.includes("Lint, Tests"))).toBe(true);
  });

  test("AC-9.1: CI that passes without a rerun records no flaky failure", async () => {
    const { w, execute, flaky } = await gate();
    w.provider.runs = [ciRun("Tests", "passed")];
    await execute();
    w.clock.now += 5 * 60_000;
    expect(await execute()).toMatchObject({ kind: "advance" });
    expect(flaky()).toEqual([]);
  });

  test("AC-6.2: the provider still reporting the original failures parks the item without another correction", async () => {
    const { w, notes, execute, returnToGate, reruns } = await gate({ running: false });
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
    w.provider.logs["id-Tests"] = "##[error] a";
    expect(await execute()).toMatchObject({ kind: "correction" });
    expect(await returnToGate()).toMatchObject({ kind: "parked", reason: "pending" });
    w.clock.now += 60_000;
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    expect(notes.some((note) => note.includes("retrying"))).toBe(false);
    expect(reruns()).toEqual(["rerun id-Tests"]);
    expect(w.store.executions().getCursor("i1")).toMatchObject({ attempt: 1 });
  });

  test("AC-10.1 AC-11.1 AC-12.1 AC-13.1: a failed rerun stops needs-intervention with every original and rerun link once and schedules no implementation", async () => {
    const { w, notes, execute, returnToGate, reruns, implementationReturns } = await gate();
    w.provider.runs = [
      ciRun("Tests", "failed", { canRerun: true, url: "https://ci/Tests/orig" }),
      ciRun("Lint", "failed", { canRerun: true, url: "https://ci/Lint/orig" }),
    ];
    w.provider.logs["id-Tests"] = "##[error] first";
    w.provider.logs["id-Lint"] = "##[error] other";
    expect(await execute()).toMatchObject({ kind: "correction" });
    expect(await returnToGate()).toMatchObject({ kind: "parked" });
    const returnsBefore = implementationReturns();
    expect(returnsBefore).toBeGreaterThan(0);
    w.provider.runs = [
      ciRun("Tests", "failed", { id: "id-Tests-2", url: "https://ci/Tests/rerun" }),
      ciRun("Lint", "failed", { id: "id-Lint-2", url: "https://ci/Lint/rerun" }),
    ];
    w.provider.logs["id-Tests-2"] = "##[error] still broken";
    w.provider.logs["id-Lint-2"] = "##[error] also broken";
    const outcome = await execute();
    expect(outcome).toMatchObject({ kind: "stopped", state: "needs-intervention", feedbackCycles: 0 });
    const stopNote = notes.find((note) => note.includes("stopping as needs-intervention"))!;
    for (const link of ["https://ci/Tests/orig", "https://ci/Lint/orig", "https://ci/Tests/rerun", "https://ci/Lint/rerun"]) {
      expect(reasonOf(outcome).split(link)).toHaveLength(2);
      expect(stopNote.split(link)).toHaveLength(2);
    }
    expect(notes.filter((note) => note.includes("retrying"))).toHaveLength(0);
    // No further implementation attempt: the stop is no correction and consumes no feedback cycle.
    expect(outcome).not.toHaveProperty("targetStageId");
    expect(implementationReturns()).toBe(returnsBefore);
    expect(w.store.projectedStateOf("i1")).toBe("active");
    expect(reruns()).toEqual(["rerun id-Tests", "rerun id-Lint"]);
  });

  test("AC-17.1 AC-19.1: a same-head return with a check the provider cannot rerun stops blocked and says how to continue", async () => {
    const { w, execute, returnToGate, reruns } = await gate();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: false })];
    w.provider.logs["id-Tests"] = "##[error] first";
    expect(await execute()).toMatchObject({ kind: "correction", reason: expect.stringContaining("Tests (failed)") });
    const outcome = await returnToGate();
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked", reason: expect.stringContaining("Tests") });
    expect(reasonOf(outcome)).toContain("provider cannot rerun");
    expect(reasonOf(outcome)).toMatch(/Rerun it from the pull request's checks page, or push a new head, then retry the item/);
    expect(reruns()).toEqual([]);
  });

  test("AC-19.2: a permanent rejection stops blocked, naming the check and the provider's reason", async () => {
    const { w, execute, returnToGate } = await gate();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
    w.provider.logs["id-Tests"] = "##[error] first";
    await execute();
    w.provider.rerunErrors = [new CiRerunRejectedError("Resource not accessible by integration")];
    const outcome = await returnToGate();
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked" });
    expect(reasonOf(outcome)).toContain("Tests");
    expect(reasonOf(outcome)).toContain("Resource not accessible by integration");
  });

  test("AC-5.1 AC-5.2: an ignored check is never rerun and never named, in the report or the history", async () => {
    const { w, execute, returnToGate, reruns, flaky } = await gate({ ignoreChecks: ["Nightly"] });
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true }), ciRun("Nightly", "failed", { canRerun: true })];
    w.provider.logs["id-Tests"] = "##[error] first";
    const first = await execute();
    expect(JSON.stringify(first)).not.toContain("Nightly");
    expect(await returnToGate()).toMatchObject({ kind: "parked" });
    expect(reruns()).toEqual(["rerun id-Tests"]);
    // The rerun passes while the ignored failure is still there.
    w.provider.runs = [ciRun("Tests", "passed", { id: "id-Tests-2" }), ciRun("Nightly", "failed", { canRerun: true })];
    w.clock.now += 5 * 60_000;
    expect(await execute()).toMatchObject({ kind: "advance" });
    expect(flaky().map((event) => event.payload)).toEqual([{ checkNames: ["Tests"] }]);
    expect(w.notes.map(([, note]) => note).join("\n")).not.toContain("Nightly");
    expect(reruns()).toEqual(["rerun id-Tests"]);
    const only = await gate({ ignoreChecks: ["Nightly"] });
    only.w.provider.runs = [ciRun("Tests", "passed"), ciRun("Nightly", "failed", { canRerun: true })];
    await only.execute();
    only.w.clock.now += 5 * 60_000;
    expect(await only.execute()).toMatchObject({ kind: "advance" });
    expect(await only.returnToGate()).toMatchObject({ kind: "advance" });
    expect(only.reruns()).toEqual([]);
  });

  test("AC-20.1: a pass of the old head cannot satisfy the replacement head", async () => {
    const { w, execute, returnToGate } = await gate();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
    w.provider.logs["id-Tests"] = "##[error] first";
    await execute();
    await returnToGate();
    w.provider.byCommit = {
      head1: [ciRun("Tests", "passed", { id: "id-Tests-2" })],
      head2: [ciRun("Tests", "running", { id: "id-Tests-h2" })],
    };
    // Head1's settle window is long over, so only head1's own passing result could pass the gate now.
    w.clock.now += 10 * 60_000;
    w.changeState.change = { ...w.changeState.change, headSha: "head2" };
    const callsBefore = w.provider.calls.length;
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    w.provider.byCommit.head2 = [];
    // Head2 is still inside its own settle window and has no runs yet.
    expect(await execute()).toMatchObject({ kind: "parked", reason: "pending" });
    const lists = w.provider.calls.slice(callsBefore).filter((call) => call.startsWith("list@"));
    expect(lists).toEqual(["list@head2", "list@head2"]);
    expect(w.store.executions().getContext("i1")!.context.checkpoints.ciPassed).toBeNull();
    expect(w.store.executions().ciMarks("i1", "head2", "failed-rerun")).toEqual([]);
  });

  test("AC-23.2: the advisory pipeline starts CI on every visit and never reruns a failed check", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
    const pipeline = compilePipeline({ config: baseConfig("advisory"), repositoryId: "sample", registry });
    const executor = new StageExecutor({
      registry, journal: w.store.executions(), clock: () => new Date(w.clock.now),
      notify: () => {}, setStatus: () => {}, settings: { maxReturns: 5 },
    });
    const baseContext: TaskContext = {
      schemaVersion: 1, configHash: "h",
      run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "advisory", systemLabels: [] },
      item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
      checkpoints: { ciPassed: null, reviewPassed: null },
    };
    for (let index = 0; index < 2; index += 1) {
      const outcome = await executor.execute({ issueId: "i1", pipeline, stageId: "implementation", baseContext, deps: w.deps });
      expect(outcome.kind).toBe("advance");
      w.store.executions().bumpStageEpoch("i1");
    }
    expect(w.provider.calls.filter((call) => call.startsWith("start"))).toHaveLength(2);
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual([]);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-rerun")).toEqual([]);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-first")).toEqual([]);
  });

  test("AC-25.1: an advisory failure is reported by the watch and neither routes nor stops the item", async () => {
    const w = await world();
    w.provider.runs = [ciRun("Tests", "failed", { canRerun: true })];
    w.provider.logs["id-Tests"] = "not ok 1 - advisory";
    const posted: string[] = [];
    const watches = new AdvisoryCiWatches(w.store.advisoryWatchStore(), w.store.executions(), {
      resolve: () => ({ provider: w.provider, address: "o/r", ignoreChecks: [] }),
      post: (_item, _stage, message) => { posted.push(message); },
    });
    const deps: TaskDeps = {
      ...w.deps,
      ci: {
        provider: () => w.provider,
        watchAdvisory: (input) => { watches.ensureWatch({ repositoryId: "repo", itemId: input.itemId, headSha: input.headSha, stage: input.stage, change: { changeId: input.changeId, url: input.changeUrl }, now: T0, settleMs: 0 }); },
      },
    };
    const pipeline = compilePipeline({ config: baseConfig("advisory"), repositoryId: "sample", registry });
    const executor = new StageExecutor({
      registry, journal: w.store.executions(), clock: () => new Date(w.clock.now),
      notify: () => {}, setStatus: () => {}, settings: { maxReturns: 5 },
    });
    const baseContext: TaskContext = {
      schemaVersion: 1, configHash: "h",
      run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: new Date(T0).toISOString(), feedback: null },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "advisory", systemLabels: [] },
      item: { id: "i1", number: 7, title: "T", url: "u", labels: [], state: "open", criteria: [], children: [], dependencies: [], systemLabels: [] },
      checkpoints: { ciPassed: null, reviewPassed: null },
    };
    w.store.setIssueProjection("i1", { stage: "implementation", state: "active", warning: null });
    expect(w.store.projectedStateOf("i1")).toBe("active");
    expect(await executor.execute({ issueId: "i1", pipeline, stageId: "implementation", baseContext, deps })).toMatchObject({ kind: "advance" });
    expect(w.store.projectedStateOf("i1")).toBe("active");
    await watches.pollDueWatches(T0 + 10 * 60_000);
    expect(posted.filter((message) => message.includes("CI failed"))).toHaveLength(1);
    expect(watches.get("i1", "head1")!.state).toBe("failed");
    expect(w.store.projectedStateOf("i1")).toBe("active");
    expect(w.store.getIssue("i1")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
    expect(w.provider.calls.filter((call) => call.startsWith("rerun"))).toEqual([]);
    const probe = w.store.executions().recordCiGateObservation({
      issueId: "i1", stage: "implementation", expectedEpoch: w.store.executions().stageEpoch("i1"), taskKey: "probe",
      headSha: "probe", outcome: "passed", fingerprint: null, checkNames: [], evidence: [], changeUrl: PR_URL,
    });
    expect(probe.previous).toBeNull();
  });
});

describe("ci.passed stop causes and recorded check runs", () => {
  const finished = (name: string, state: "passed" | "failed", over: Partial<CiContext["runs"][number]> = {}) =>
    crun(name, state, { startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:05:00.000Z", ...over });

  test("AC-37.1 AC-37.2 AC-38.1 a failing gate names Flaky test only when every failing check has failed flakily before, otherwise CI failure", async () => {
    const w = await world();
    w.store.executions().recordFlakyCi("i1", "head0", ["Tests"], "2026-01-01T00:00:00.000Z");
    const flaky = await run("ci.passed", { deps: w.deps, context: gateCtx(ci({ runs: [finished("Tests", "failed")] })) }) as Fail;
    expect(flaky.status).toBe("fail");
    expect(flaky.cause).toBe("Flaky test");
    const mixed = await run("ci.passed", { deps: w.deps, context: gateCtx(ci({ headSha: "head2", runs: [finished("Tests", "failed"), finished("Lint", "failed")] })) }) as Fail;
    expect(mixed.cause).toBe("CI failure");
    const fresh = await world();
    const plain = await run("ci.passed", { deps: fresh.deps, context: gateCtx(ci({ runs: [finished("Tests", "failed")] })) }) as Fail;
    expect(plain.cause).toBe("CI failure");
  });

  test("AC-61.1 AC-65.1 finished runs are kept once by run id however often the gate observes them, and unfinished runs are not kept", async () => {
    const w = await world();
    const context = gateCtx(ci({ runs: [finished("Tests", "passed"), crun("Lint", "running", { startedAt: "2026-01-01T00:00:00.000Z" })] }));
    await run("ci.passed", { deps: w.deps, context });
    await run("ci.passed", { deps: w.deps, context });
    const rows = w.store.sqlite().query("SELECT item_id, run_id, name, head_sha, started_at, completed_at FROM check_executions").all();
    expect(rows).toEqual([{ item_id: "i1", run_id: "id-Tests", name: "Tests", head_sha: "head1", started_at: "2026-01-01T00:00:00.000Z", completed_at: "2026-01-01T00:05:00.000Z" }]);
  });
});
