// The `ci` task group. `ci.load` reads the head's runs, the definition and the durable gate
// facts (first sight of the head, started checks, reruns) into the `ci` snapshot. `ci.start` is
// the only task that changes CI state: it starts label-triggered runs, reruns a cancelled run
// once per (head, run name) and announces CI once per head. `ci.defined` and `ci.passed` are
// checks over the snapshot. `ci.passed` also records each completed required-CI outcome so it can
// stop a repeat deterministically; the gate logic it shares with the legacy `ci.await` source
// action lives in src/app/ci-gate.ts.

import { z } from "zod";

import { RepositoryPausedError } from "../core/repository-pause";
import { observeCi, observeCiError } from "../app/indicators";
import { boundLog, boundSnapshotLogs, ciFailureFingerprint, classifyRuns, ciAnnouncement, describeCiFailure, describeNeverStartedCi, readRunLog } from "../app/ci-gate";
import { compareExecutions, errorSignature, nameFailedRuns, passedInReports, REPORT_READ, testKeyOf } from "../app/flaky";
import { ciFlakyPolicy } from "../config/schema";
import { displayFlakyTest, flakyTestKey, type FailedTest, type FlakyTest } from "../db/flaky";
import { log, Redactor } from "../log/logger";
import { LinkedLogError, readLinkedLogs } from "../app/ci-linked-log";
import { CiRerunDeferredError, CiRerunRejectedError, type CiChange, type CiProvider, type CiTestReport } from "../app/ci-provider";
import type { CodeHost } from "../codehost/types";
import { changeTopic, ciTopic } from "../events/topics";
import { StaleEpochError, type CiGateObservation, type CiMarkKind, type ExecutionStore } from "../db/journal";
import type { ChangeContext, CiContext } from "./context";
import { defineGroup, fail, InfrastructureError, pass, pending, type TaskArgs, type TaskDefinition, type TaskResult } from "./contract";
import type { EvidenceStore, JournalStore } from "../db/ports";
import type { TaskDeps, TaskStore } from "./deps";

/** What the ci group uses: the CI provider, the gate's journal marks and indicators, the stored change and the code host's change reads. */
export interface CiTaskDeps extends Pick<TaskDeps, "config" | "repository" | "issueId" | "ci" | "notify" | "clock" | "flakyIssues"> {
  store: JournalStore & EvidenceStore & Pick<TaskStore, "getCurrentPullRequest">;
  codeHost?: Pick<CodeHost, "getChangeDelivery"> | null;
}

type Deps = CiTaskDeps;
type Args<C = unknown, I = unknown> = TaskArgs<C, I, Deps>;

const NO_CHANGE = "No change request exists yet";
const SETTLE_SECONDS = 30;
const LOG_LINES = 60;
/**
 * Logs are read once at load time with this bound; `ci.passed` keeps their failing-test blocks and
 * the last `with.logLines` lines of their tail.
 */
const LOAD_LOG_LINES = 200;
/** All failed runs' logs together stay within this, so a red suite cannot outgrow the item context. */
const LOAD_LOG_BYTES = 24 * 1024;
const blocked = (message: string) => fail(message, { route: { stop: "blocked" } });

const startConfig = z.object({ retriggerMinutes: z.number().positive().default(10) });
const passedConfig = z.object({
  settleSeconds: z.number().positive().default(SETTLE_SECONDS),
  logLines: z.number().int().positive().max(LOAD_LOG_LINES).default(LOG_LINES),
});
const logsInput = z.object({
  checkName: z.string().optional(),
  lines: z.number().optional(),
  /** A CI job or run of the item's repository, by URL or id, whichever change it belongs to. */
  job: z.string().min(1).optional(),
  /** Return the part of the log around this text instead of the last lines. */
  find: z.string().min(1).optional(),
});

function providerOf(deps: Deps): CiProvider {
  if (!deps.ci) throw new Error(`no CI provider configured for ${deps.issueId}`);
  return deps.ci.provider();
}

const ignoredChecks = (deps: Deps): ReadonlySet<string> => new Set(deps.config.repositories[deps.repository.id]?.ci.ignoreChecks ?? []);
const now = (deps: Deps): Date => (deps.clock ?? (() => new Date()))();
const short = (sha: string) => sha.slice(0, 7);

function ciChange(change: ChangeContext): CiChange {
  return { repository: "", changeId: String(change.ref.number ?? change.ref.id), url: change.url };
}

/** The results of requested reruns that sit behind a newer same-name run of another invocation, which the provider's list leaves out. */
async function hiddenRerunResults(deps: Deps, target: CiChange, head: string, seen: { all: CiRun[]; listed: CiRun[]; ignored: Set<string> }): Promise<CiRun[]> {
  const provider = providerOf(deps);
  const wanted = readMarks<OriginalFailure>(deps.store.executions(), deps.issueId, head, "failed-rerun")
    .filter((request) => request.group !== undefined && !seen.ignored.has(request.name)
      && !seen.all.some((run) => run.name === request.name && run.group === request.group && run.id !== request.id))
    .map((request) => ({ name: request.name, group: request.group! }));
  if (wanted.length === 0 || !provider.invocations) return [];
  const added: CiRun[] = [];
  for (const run of await provider.invocations(target, head, wanted)) {
    if (![...seen.listed, ...added].some((candidate) => candidate.id === run.id)) added.push(run);
  }
  return added;
}

type CiRun = Awaited<ReturnType<CiProvider["list"]>>[number];
type PassedArgs = Args<z.output<typeof passedConfig>>;

/** The start and finish time of a run, when the provider reports them. */
function runTimes(run: { startedAt?: string | null | undefined; completedAt?: string | null | undefined }): { startedAt?: string | null; completedAt?: string | null } {
  return {
    ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
    ...(run.completedAt === undefined ? {} : { completedAt: run.completedAt }),
  };
}

/** The snapshot's run entries, with the logs of the failed runs that are not about to be rerun. */
async function readRuns({ provider, target, listed, rerunIds, reruns }: { provider: CiProvider; target: CiChange; listed: Awaited<ReturnType<CiProvider["list"]>>; rerunIds: ReadonlySet<string>; reruns: readonly string[] }): Promise<{ runs: CiContext["runs"]; logs: Map<string, string | null> }> {
  const runs: CiContext["runs"] = [];
  const logs = new Map<string, string | null>();
  for (const run of listed) {
    const state = run.state === "cancelled" && rerunIds.has(run.id) ? "running" : run.state;
    const wantsRerun = state === "cancelled" && run.canRerun && !reruns.includes(run.name);
    const log = (state === "failed" || state === "cancelled") && !wantsRerun && run.neverStarted === undefined
      ? await readRunLog(provider, target, run, LOAD_LOG_LINES) : null;
    logs.set(run.id, log);
    runs.push({
      id: run.id,
      name: run.name,
      state,
      url: run.url,
      rerunnable: run.canRerun,
      hasLog: run.hasLog,
      ...(run.neverStarted === undefined ? {} : { neverStarted: run.neverStarted }),
      ...(run.invocationOpen ? { invocationOpen: true } : {}),
      ...(run.group === undefined ? {} : { group: run.group }),
      ...(run.attempt === undefined ? {} : { attempt: run.attempt }),
      ...runTimes(run),
      log,
    });
  }
  return { runs, logs };
}

const load: TaskDefinition<unknown, unknown, Deps> = {
  name: "ci.load",
  kind: "load",
  description: "Loads the CI runs of the change's current head from the provider (ignoring `ci.ignoreChecks`), whether CI is defined for it, and the durable gate facts; null until a change request exists. A failed run's failing tests are named from the repository's `ci.junit` report, else from its log.",
  reads: ["change"],
  writes: ["ci"],
  invalidates: [],
  async run({ context, deps }: Args) {
    const change = context.change;
    if (!change) return pass(null);
    const provider = providerOf(deps);
    const target: CiChange = { ...ciChange(change), repository: deps.repository.address };
    const head = change.headSha;
    const observedAt = now(deps).toISOString();
    const marks = deps.store.executions();
    const firstSeenAt = marks.markCi(deps.issueId, head, "first-seen", "", observedAt).at;
    const ignored = new Set(deps.config.repositories[deps.repository.id]?.ci.ignoreChecks ?? []);
    const ignoreChecks = [...ignored];
    const indicator = { issueId: deps.issueId, headSha: head, changeUrl: change.url, ignoreChecks, now: now(deps), authoritative: true };
    let all: Awaited<ReturnType<CiProvider["list"]>>;
    try { all = await provider.list(target, head); }
    catch (error) { observeCiError(deps.store, { ...indicator, error }); throw error; }
    observeCi(deps.store, { ...indicator, runs: all });
    const listed = all.filter((run) => !ignored.has(run.name));
    listed.push(...await hiddenRerunResults(deps, target, head, { all, listed, ignored }));
    const definition = await provider.definitions(target, head);
    const reruns = marks.ciMarks(deps.issueId, head, "rerun");
    const started = marks.ciMarks(deps.issueId, head, "started");
    // The provider may keep reporting the rerun run as cancelled for a while: that same id is still running.
    const rerunIds = new Set(marks.ciMarks(deps.issueId, head, "rerun-id"));
    const { runs, logs } = await readRuns({ provider, target, listed, rerunIds, reruns });
    // The failed tests are named from the unbounded-by-focus logs read above, before they are bounded for the snapshot.
    const failedRuns = listed.filter((run) => (run.state === "failed") && run.neverStarted === undefined && runs.some((entry) => entry.id === run.id && entry.state === "failed"));
    const named = await nameFailedRuns({
      provider, change: target, commit: head, listed, failed: failedRuns,
      locator: deps.config.repositories[deps.repository.id]?.ci.junit, log: async (run) => logs.get(run.id) ?? null,
      // A run named from its report is named for good: its artifact is immutable and is not downloaded again on every poll.
      stored: (run) => {
        const earlier = deps.store.flakyTests().execution(deps.repository.id, `ci:${run.id}`);
        return earlier?.testsFrom === "report" && earlier.tests ? earlier.tests : null;
      },
    });
    for (const entry of runs) {
      const found = named.get(entry.id);
      if (found) { entry.tests = found.tests; entry.testsFrom = found.from; }
    }
    const snapshot: CiContext = {
      headSha: head,
      defined: definition.defined,
      definitionProvable: definition.provable,
      definitionSummary: definition.summary,
      observedAt, firstSeenAt, reruns,
      awaitingStart: started.filter((name) => !runs.some((run) => run.name === name && run.state !== "skipped")),
      runs,
    };
    return pass(boundSnapshotLogs(snapshot, LOAD_LOG_BYTES));
  },
};

/**
 * Reruns each cancelled rerunnable run once per head and name.
 * Marked before the rerun so a crash in between loses one rerun rather than repeating it.
 * A repository pause is different: its fence runs before the provider write,
 * so release these provisional marks and preserve the rerun intent for resume.
 */
async function rerunCancelled(deps: Deps, target: CiChange, head: string, candidates: CiContext["runs"], at: Date): Promise<FailedRun[]> {
  const held: FailedRun[] = [];
  const marks = deps.store.executions();
  const provider = providerOf(deps);
  const { rerun } = classifyRuns(candidates, () => true);
  for (const run of rerun) {
    if (marks.markCi(deps.issueId, head, "rerun", run.name, at.toISOString()).fresh) {
      marks.markCi(deps.issueId, head, "rerun-id", run.id, at.toISOString());
      try {
        await provider.rerun(target, run.id);
      } catch (error) {
        if (error instanceof RepositoryPausedError) {
          marks.unmarkCi(deps.issueId, head, "rerun", run.name);
          marks.unmarkCi(deps.issueId, head, "rerun-id", run.id);
        }
        // A refusal before anything happened releases the marks so the next attempt sends it: a run still going is waited for, a rate limit retried.
        if (error instanceof CiRerunDeferredError) {
          marks.unmarkCi(deps.issueId, head, "rerun", run.name);
          marks.unmarkCi(deps.issueId, head, "rerun-id", run.id);
          if (error.invocationOpen) { held.push(run); continue; }
          throw new InfrastructureError(`Rerunning ${run.name} was deferred: ${error.message}`);
        }
        throw error;
      }
    }
  }
  return held;
}

const start: TaskDefinition<z.output<typeof startConfig>, unknown, Deps> = {
  name: "ci.start",
  kind: "act",
  description: "Starts label-triggered CI runs for the change head, reruns a cancelled run once per head, announces CI once per head and, in advisory mode, starts the durable watch.",
  reads: ["repository", "change", "ci"],
  writes: [],
  invalidates: ["ci"],
  config: startConfig,
  async run({ context, deps, config, instance }: Args<z.output<typeof startConfig>>) {
    const change = context.change;
    const snapshot = context.ci;
    if (!change || !snapshot) return fail(NO_CHANGE);
    const provider = providerOf(deps);
    const target: CiChange = { ...ciChange(change), repository: deps.repository.address };
    const head = change.headSha;
    const at = now(deps);
    const marks = deps.store.executions();

    const waiting = await provider.start(target, head, config.retriggerMinutes * 60_000, at.getTime());
    for (const name of waiting) marks.markCi(deps.issueId, head, "started", name, at.toISOString());

    await rerunCancelled(deps, target, head, snapshot.runs.filter((run) => run.rerunnable && !run.invocationOpen), at);

    const announced = snapshot.defined || snapshot.runs.length > 0 || waiting.length > 0;
    if (announced && marks.markCi(deps.issueId, head, "announced", "", at.toISOString()).fresh) {
      await deps.notify?.(ciAnnouncement(change.url, short(head), snapshot.runs, waiting), instance.stage);
    }
    // The runs a start created are visible now; the board need not wait for the next load.
    try {
      const ignoreChecks = deps.config.repositories[deps.repository.id]?.ci.ignoreChecks ?? [];
      observeCi(deps.store, { issueId: deps.issueId, headSha: head, changeUrl: change.url, ignoreChecks, now: now(deps), authoritative: true, runs: await provider.list(target, head) });
    } catch { /* the next load records the error */ }
    if (context.repository?.ciMode === "advisory") {
      await deps.ci?.watchAdvisory?.({ itemId: deps.issueId, headSha: head, stage: instance.stage, changeId: target.changeId, changeUrl: target.url });
    }
    return pass();
  },
};

const defined: TaskDefinition<unknown, unknown, Deps> = {
  name: "ci.defined",
  kind: "check",
  description: "Passes when CI is defined for the change head. Fails as blocked when no workflow applies or the provider cannot tell, so required CI never passes by having nothing to run.",
  reads: ["change", "ci"],
  writes: [],
  invalidates: [],
  run({ context }) {
    const snapshot = context.ci;
    if (!context.change || !snapshot) return fail(NO_CHANGE);
    if (!snapshot.definitionProvable) {
      return blocked(`Required CI could not be verified at ${short(snapshot.headSha)}: ${snapshot.definitionSummary}`);
    }
    if (!snapshot.defined) {
      return blocked(`Required CI has no applicable CI definition at ${short(snapshot.headSha)}: ${snapshot.definitionSummary}`);
    }
    return pass();
  },
};

const evaluated: PassedDefinition = {
  name: "ci.passed",
  kind: "check",
  description: "Passes when every CI run of the change head passed. A failed or cancelled run whose own workflow run has not finished counts as still running: the gate waits, and neither judges nor reruns it until that run has finished. The gate waits for every check of the head: while any non-ignored check is queued, running or yet to register, in whichever workflow run, a failed check is neither routed nor recorded, and the correction it then sends back names every failed check with its link and, where its log or report names them, its failing tests (a check that only sums up others is never the only one named). Pending during the settle window (default 30 s) and while runs are queued or running, until the head's CI finishes or the change gets a new head; reruns a cancelled run once per head without failing the gate; stops blocked when that rerun was used or impossible; fails with focused logs when a run failed. When the same head comes back with those failures still current, reruns each failed check once and waits; a check that fails again on its rerun stops for intervention, one that cannot be rerun or whose rerun the provider rejects stops blocked, and a pass after the rerun is recorded as flaky CI. A failure counts as repeated only when an earlier correction named that check or test and a new head was pushed after it: the same head observed again never counts as a repeat, and a check no earlier correction named is an ordinary correction. A repeat stops for intervention, and its reason names every failed check of the current head with its link and says which repeated. Failures whose tests are all named (by the `ci.junit` report, else the runner's log) follow the repository's flaky-test policy instead: each execution is recorded and a test that failed in one execution and not in another of the same check at the same commit is recorded as flaky; a first named failure with no evidence is rerun once on the same head before it is routed, and when it persists the base branch's result for the same check is compared; a test that fails at the base with the same error is flaky. Only known flaky tests: the failed check is rerun while `ci.flaky.maxReruns` (default 1, counting the diagnostic rerun) allows and the item then stops for intervention naming each test and its tracking issue; a failure the change may have caused goes the gate's normal route.",
  reads: ["change", "ci", "repository", "run"],
  writes: [],
  invalidates: [],
  requestsRerun: true,
  config: passedConfig,
  checkpoint: { name: "ciPassed", scope: "task" },
  defaultWait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 },
  async run(args: PassedArgs) {
    const { context, config, instance, issueId, journal, deps } = args;
    const change = context.change;
    const snapshot = context.ci;
    if (!change || !snapshot) return fail(NO_CHANGE);
    const sha = short(snapshot.headSha);
    // A failed or cancelled check whose invocation has not finished is still running: nothing of it is judged, recorded or rerun yet.
    const held: CiContext = { ...snapshot, runs: snapshot.runs.map((run) => run.invocationOpen && (run.state === "failed" || run.state === "cancelled") ? { ...run, state: "running" as const } : run) };
    // Writes made for this visit belong to the stage that runs it: a stage that moved on meanwhile publishes nothing.
    if (context.run) {
      const current = deps.store.executions().stageEpoch(deps.issueId);
      if (current !== context.run.stageEpoch) throw new StaleEpochError(deps.issueId, context.run.stageEpoch, current);
    }
    const observed = await observeFlaky({ deps, snapshot: held, sha, target: { ...ciChange(change), repository: deps.repository.address }, run: context.run });
    const result = await gate({ ...args, context: { ...context, ci: held } }, observed);
    // A detection is told once: with the gate's own message when it passes after a rerun, else on its own.
    if (!observed.told && observed.fresh.length > 0) { fenceEpoch(deps, context.run); await announceFlaky({ deps, instance, sha, head: snapshot.headSha }, observed.fresh); }
    return result;
  },
};

async function gate({ context, config, instance, issueId, journal, deps }: PassedArgs, observed: Observed): Promise<TaskResult> {
    const change = context.change;
    const snapshot = context.ci;
    if (!change || !snapshot) return fail(NO_CHANGE);
    const sha = short(snapshot.headSha);
    const reran = new Set(snapshot.reruns);
    const { running, failed, rerun } = classifyRuns(snapshot.runs, (run) => run.rerunnable && !reran.has(run.name));

    const allOrdinary = failed.filter((run) => run.neverStarted === undefined);
    const marks = deps.store.executions();
    const requests = readMarks<OriginalFailure>(marks, deps.issueId, snapshot.headSha, "failed-rerun");
    // A failed run whose failing tests are all named is judged by the flaky-test policy, run by run; every other failure goes the way it always did.
    const answered = new Set(requests.map((request) => request.id));
    const namedCurrent = allOrdinary.filter((run) => run.state === "failed" && !answered.has(run.id) && run.tests !== undefined);
    const handled = new Set(namedCurrent.map((run) => run.id));
    const ordinaryFailures = allOrdinary.filter((run) => !handled.has(run.id));
    // A cancelled run is not a failure of the work: with nothing else wrong it never routes back to the agent.
    const cancelledOnly = ordinaryFailures.length > 0 && ordinaryFailures.every((run) => run.state === "cancelled");
    // Every failed check of the head, whichever path judges it: one correction names them all.
    const everyFailure = allOrdinary.filter((run) => !answered.has(run.id));
    const scope: GateScope = { deps, context, change, snapshot, running, sha, instance, issueId, journal, logLines: config.logLines, everyFailure };
    // A failure is sent back only once every check of the head has finished: a check still queued, running or yet to start is waited for first, and nothing is recorded.
    const ignored = ignoredChecks(deps);
    if (failed.length > 0 && (running.length > 0 || snapshot.awaitingStart.some((name) => !ignored.has(name)))) return waitForCi(scope, [], config.settleSeconds)!;
    const unchanged = unchangedFailure(scope, failed);
    if (unchanged) return unchanged;
    if (requests.length > 0) {
      const followed = await followRerun({ ...scope, requests, failures: ordinaryFailures });
      if (followed) return followed;
    }
    const namedResult = namedCurrent.length > 0 ? await namedGate(scope, requests, namedCurrent) : null;
    const legacy = await legacyGate({ scope, requests, ordinaryFailures, cancelledOnly, failed: failed.filter((run) => !handled.has(run.id)), rerun, reran, config, hasNamed: namedResult !== null, observed });
    if (!namedResult) return legacy;
    if (legacy.status === "pass") return namedResult;
    return combineRoutes(namedResult, legacy);
}

/** Two routes for different checks of one head: the one a person must act on first wins; a wait never hides a failure. */
function combineRoutes(named: TaskResult, legacy: TaskResult): TaskResult {
  const waits = (result: TaskResult) => result.status === "pending";
  if (waits(legacy)) return named;
  if (waits(named)) return legacy;
  const stops = (result: TaskResult) => result.status === "fail" && result.route !== undefined && "stop" in result.route;
  return stops(legacy) || !stops(named) ? legacy : named;
}

/** The wait on checks that have not started, are running or are being rerun, or while the checks may still register; null when nothing is awaited. */
function waitForCi(scope: GateScope, rerun: FailedRun[], settleSeconds: number): TaskResult | null {
  const { context, change, snapshot, running, sha } = scope;
  const waitingOn = [...snapshot.awaitingStart.map((name) => `${name} to start`), ...rerun.map((run) => `${run.name} (rerun requested)`), ...running.map((run) => run.name)];
  const elapsedMs = Date.parse(snapshot.observedAt) - Date.parse(snapshot.firstSeenAt);
  if (waitingOn.length === 0 && elapsedMs >= settleSeconds * 1_000) return null;
  return pending(`Waiting for CI at ${sha}: ${waitingOn.join(", ") || "checks to register"}.`, ciWait(context.repository!.address, change, snapshot.headSha, waitingOn.length, settleSeconds * 1_000 - elapsedMs));
}

/** A failed run's log at its error: the lines up to the last `##[error]`, else its last lines. The whole log stays in the evidence. */
function errorLines(run: FailedRun): string {
  const lines = (run.log ?? "").split("\n").filter((line) => line.trim() !== "");
  const at = lines.findLastIndex((line) => line.includes("##[error]"));
  const end = at < 0 ? lines.length : at + 1;
  const tests = run.tests && run.tests.length > 0 ? [`Failing tests: ${run.tests.map(displayFlakyTest).join(", ")}.`] : [];
  return [`${run.name}${run.url ? ` (${run.url})` : ""}:`, ...tests, ...lines.slice(Math.max(0, end - 12), end)].join("\n");
}

/**
 * With no automatic rerun, a later visit that finds the same head with the very same failed runs can only fail again:
 * the item came back without a new commit. It stops at once, showing what CI wrote, instead of being sent round until
 * the return limit.
 */
function unchangedFailure({ deps, change, snapshot, sha, instance, logLines }: GateScope, failed: FailedRun[]): TaskResult | null {
  const failures = failed.filter((run) => run.state === "failed" && run.neverStarted === undefined);
  if (flakyPolicy(deps).maxReruns > 0 || failures.length === 0) return null;
  const marks = deps.store.executions();
  const runs = `${failures.map((run) => run.id).sort().join(",")}|`;
  const earlier = marks.ciMarks(deps.issueId, snapshot.headSha, "failed-seen").some((entry) => entry.startsWith(runs) && entry !== `${runs}${instance.idempotencyKey}`);
  marks.markCi(deps.issueId, snapshot.headSha, "failed-seen", `${runs}${instance.idempotencyKey}`, now(deps).toISOString());
  if (!earlier) return null;
  const report = describeCiFailure(change.url, sha, boundedFailureRuns(failures, logLines));
  return fail(
    [`${report.reason} No new commit was made since, so the same code would fail the same way.`, ...failures.map(errorLines)].join("\n"),
    { route: { stop: "needs-intervention" }, details: { requiredFixes: report.requiredFixes, evidence: report.sections } },
  );
}

/** Records that the gate saw every check of the head pass. */
function recordGatePass(scope: GateScope): void {
  const { context, change, snapshot, instance, issueId, journal } = scope;
  if (!(context.run && issueId && journal)) return;
  journal.recordCiGateObservation({
    issueId,
    stage: context.run.stage,
    expectedEpoch: context.run.stageEpoch,
    taskKey: instance.idempotencyKey,
    headSha: snapshot.headSha,
    outcome: "passed",
    fingerprint: null,
    checkNames: snapshot.runs.map((run) => run.name).sort(),
    evidence: [],
    changeUrl: change.url,
  });
}

async function legacyGate(input: {
  scope: GateScope; requests: OriginalFailure[]; ordinaryFailures: FailedRun[]; cancelledOnly: boolean; failed: FailedRun[]; rerun: FailedRun[];
  reran: ReadonlySet<string>; config: PassedArgs["config"]; hasNamed: boolean; observed: Observed;
}): Promise<TaskResult> {
    const { scope, requests, ordinaryFailures, cancelledOnly, failed, rerun, reran, config, hasNamed, observed } = input;
    const { deps, context, change, snapshot, running, sha, instance, issueId, journal } = scope;
    if (requests.length === 0 && ordinaryFailures.length > 0 && !cancelledOnly) {
      return firstRerunOrFail(scope, ordinaryFailures);
    }
    // The exact originals of the requested reruns are retired: their reruns are terminal and settled above.
    // What remains is the head's own current evidence, whichever workflow it came from.
    const retired = new Set(requests.map((request) => request.id));
    const current = failed.filter((run) => !retired.has(run.id));
    const currentOrdinary = current.filter((run) => run.neverStarted === undefined);
    const currentFailures = currentOrdinary.filter((run) => run.state === "failed");
    if (requests.length > 0 && currentFailures.length > 0) return failureBesideRerun(scope, currentFailures);
    // Cancellation is judged on the current evidence, after the retired originals are removed.
    if (currentOrdinary.length > 0 && currentOrdinary.every((run) => run.state === "cancelled")) return blocked(cancelledReason(currentOrdinary, reran, sha));
    if (current.length > 0) throw new InfrastructureError(describeNeverStartedCi(current));
    // A cancelled run is not a failure of the work: its one rerun per head is requested here, so it
    // costs no feedback cycle and does not restart the agent, and the gate keeps waiting for it.
    if (rerun.length > 0) {
      const held = await rerunCancelled(deps, { ...ciChange(change), repository: deps.repository.address }, snapshot.headSha, rerun, now(deps));
      // The provider says the run is still going: wait for it, with its rerun still to come.
      if (held.length > 0) return waitForCi({ ...scope, running: [...running, ...held] }, rerun.filter((run) => !held.includes(run)), config.settleSeconds)!;
    }
    // A cancelled run whose one rerun was just requested: the gate waits for it.
    const waiting = waitForCi(scope, rerun, config.settleSeconds);
    if (waiting) return waiting;
    // A named failure judged beside the other checks decides the answer; only a gate with nothing failing records a pass.
    if (hasNamed) return pass();
    recordGatePass(scope);
    await recordFlakyPass(scope, requests, observed);
    return pass();
}

type PassedDefinition = TaskDefinition<z.output<typeof passedConfig>, unknown, Deps>;

/** Records every finished CI run once and names the cause of a stop for failing CI. */
function withCiCause(definition: PassedDefinition): PassedDefinition {
  return {
    ...definition,
    async run(args) {
      const snapshot = args.context.ci;
      const marks = args.deps.store.executions();
      if (snapshot) {
        // Every finished run is kept once, for the Reports' time spent on checks that reran on unchanged code.
        marks.recordCheckRuns(args.deps.issueId, snapshot.headSha, snapshot.runs.filter((run) => run.completedAt && (run.state === "passed" || run.state === "failed")));
      }
      const result = await definition.run(args);
      if (result.status !== "fail" || !snapshot) return result;
      // A stop for failing CI is a flaky test when every failing check already has a recorded flaky failure.
      const names = snapshot.runs.filter((run) => run.state === "failed").map((run) => run.name);
      const flaky = new Set(marks.flakyChecks(args.deps.issueId));
      // A named gate's flaky verdict holds when every failing check either has failing tests it judged flaky or already has a recorded flaky failure; any other failing check makes it a CI failure.
      if (result.cause) {
        const known = (run: { name: string; tests?: unknown[] }) => (run.tests?.length ?? 0) > 0 || flaky.has(run.name);
        return result.cause === "Flaky test" && !snapshot.runs.filter((run) => run.state === "failed").every(known) ? { ...result, cause: "CI failure" } : result;
      }
      // A rerun stop never reaches the named gate: judge every failing run by its check's recorded flaky failure or by its failing tests being known flaky.
      const tests = args.deps.store.flakyTests();
      const judged = snapshot.runs.filter((run) => run.state === "failed").every((run) => flaky.has(run.name) || (run.tests !== undefined && run.tests.length > 0 && run.tests.every((test) => tests.isKnown(args.deps.repository.id, test))));
      return { ...result, cause: names.length > 0 && judged ? "Flaky test" : "CI failure" };
    },
  };
}

const passed = withCiCause(evaluated);

interface OriginalFailure { id: string; name: string; url: string | null; group?: string }
type FailedRun = CiContext["runs"][number];

const originalOf = (run: FailedRun, url: string | null): OriginalFailure => ({ id: run.id, name: run.name, url, ...(run.group === undefined ? {} : { group: run.group }) });

/**
 * The result of the rerun requested for a check: the provider's current run of that name when it is a
 * different run of the original run's own invocation (or, where the provider reports none, any different run).
 * A same-name run of another invocation is unrelated and is not the answer to the request.
 */
function rerunResult(request: OriginalFailure, snapshot: CiContext): FailedRun | null {
  const candidates = snapshot.runs.filter((run) => run.name === request.name && run.id !== request.id
    && (request.group === undefined || run.group === request.group));
  return candidates.sort((a, b) => (Number(b.id) - Number(a.id)) || 0)[0] ?? null;
}

function readMarks<T>(marks: ExecutionStore, issueId: string, head: string, kind: CiMarkKind): T[] {
  return marks.ciMarks(issueId, head, kind).map((value) => JSON.parse(value) as T);
}

interface RerunScope {
  deps: Deps;
  context: { run?: { stageEpoch: number } | null };
  change: ChangeContext;
  snapshot: CiContext;
  running: FailedRun[];
  sha: string;
}

const cannotRerunReason = (runs: FailedRun[], sha: string, why: string) =>
  `${runs.map((run) => run.name).join(", ")} failed at ${sha} again on the same head and could not be rerun: ${why}. Rerun ${runs.length === 1 ? "it" : "them"} from the pull request's checks page, or push a new head, then retry the item.`;

const providerCannotRerun = (stuck: FailedRun[], sha: string) => blocked(cannotRerunReason(stuck, sha, `the provider cannot rerun ${stuck.length === 1 ? "it" : "them"}`));

interface GateScope extends RerunScope {
  context: PassedArgs["context"];
  instance: PassedArgs["instance"];
  issueId: PassedArgs["issueId"] | undefined;
  journal: PassedArgs["journal"] | undefined;
  logLines: number;
  /** Every failed check of the head not yet answered by a rerun, whichever path of the gate judges it. */
  everyFailure: FailedRun[];
}

/** What a failed check puts on record: each failing test when the check names them, else its own diagnostics; a check with neither cannot repeat. */
function namedFacts(run: FailedRun): Array<{ key: string; test?: FailedTest }> {
  if (run.tests !== undefined) return run.tests.map((test) => ({ key: `${run.name}\u0000test\u0000${testKeyOf(test)}`, test }));
  const fingerprint = ciFailureFingerprint([run]);
  return fingerprint === null ? [] : [{ key: `${run.name}\u0000log\u0000${fingerprint}` }];
}

/**
 * The stop for a failure that an earlier correction already named: one line for every failed check of this head with its link,
 * and which of them (or which of their tests) repeated.
 */
function repeatedCiFailureReason(input: { changeUrl: string; sha: string; runs: FailedRun[]; repeated: ReadonlySet<string>; earlier: CiGateObservation[] }): string {
  const { changeUrl, sha, runs, repeated, earlier } = input;
  const lines = runs.map((run) => {
    const facts = namedFacts(run);
    const where = `- ${run.name} (${run.url ?? "no link"}):`;
    if (run.tests !== undefined) {
      const tests = facts.map(({ key, test }) => `${displayFlakyTest(test!)}${repeated.has(key) ? " (repeated)" : ""}`);
      return `${where} failing tests: ${tests.join(", ")}`;
    }
    return facts.some(({ key }) => repeated.has(key)) ? `${where} repeated, an earlier correction named it` : `${where} failed, no earlier correction named it`;
  });
  const corrections = earlier.filter((entry) => entry.named.some((key) => repeated.has(key))).map((entry) => `An earlier correction at ${short(entry.headSha)} (${entry.changeUrl}) named: ${entry.checkNames.join(", ") || "unknown"}.`);
  return [
    "The same required CI failure repeated. Another automatic retry will not fix it.",
    `Failed checks at ${sha} (${changeUrl}):`,
    ...lines,
    ...corrections,
    ...runs.map(errorLines),
  ].join("\n");
}

/**
 * Records the head's failed checks, and stops for intervention when an earlier correction of this item, on another head, already
 * named one of them (or one of their failing tests) and the failure is back. What is sent back is every failed check of the head.
 */
function observeFailure({ context, change, snapshot, sha, instance, issueId, journal, everyFailure, logLines }: GateScope) {
  const bounded = boundedFailureRuns(everyFailure, logLines);
  const report = describeCiFailure(change.url, sha, bounded);
  const fingerprint = ciFailureFingerprint(bounded);
  const named = bounded.flatMap((run) => namedFacts(run).map(({ key }) => key));
  const observation = context.run && issueId && journal ? journal.recordCiGateObservation({
    issueId,
    stage: context.run.stage,
    expectedEpoch: context.run.stageEpoch,
    taskKey: instance.idempotencyKey,
    headSha: snapshot.headSha,
    outcome: "failed",
    fingerprint,
    checkNames: bounded.map((run) => run.name).sort(),
    named,
    evidence: report.sections,
    changeUrl: change.url,
  }) : null;
  if (!observation) return null;
  const earlier = observation.earlierFailures.filter((entry) => entry.headSha !== snapshot.headSha);
  const before = new Set(earlier.flatMap((entry) => entry.named));
  const repeated = new Set(named.filter((key) => before.has(key)));
  if (repeated.size === 0) return null;
  return fail(repeatedCiFailureReason({ changeUrl: change.url, sha, runs: bounded, repeated, earlier }), {
    route: { stop: "needs-intervention" },
    details: { requiredFixes: report.requiredFixes, evidence: report.sections },
  });
}

/** Failures on a head without a requested rerun: the first visit fails the gate, a later visit with the same failed runs reruns them. */
async function firstRerunOrFail(scope: GateScope, failures: FailedRun[]) {
  const { deps, change, snapshot, sha, instance } = scope;
  const marks = deps.store.executions();
  const head = snapshot.headSha;
  const report = describeCiFailure(change.url, sha, boundedFailureRuns(scope.everyFailure, scope.logLines));
  // A return to the same head with the very failed runs recorded by an earlier visit reruns them. Such a
  // visit records no failure observation: that one belongs to the first visit and a rerun is no new failure.
  const originals = readMarks<OriginalFailure>(marks, deps.issueId, head, "failed-first");
  const visit = marks.ciMarks(deps.issueId, head, "failed-visit")[0] ?? null;
  const candidates = failures.filter((run) => run.state === "failed");
  const sameSet = originals.length > 0 && originals.length === candidates.length && candidates.every((run) => originals.some((original) => original.id === run.id));
  if (sameSet && visit !== null && visit !== instance.idempotencyKey && flakyPolicy(deps).maxReruns > 0) return requestReruns({ ...scope, targets: candidates, requested: [] });
  const repeated = observeFailure(scope);
  if (repeated) return repeated;
  // The first sight of this failed set, or of a different one: remember it, and which visit saw it, so a later visit may rerun.
  if (!sameSet) {
    for (const stale of marks.ciMarks(deps.issueId, head, "failed-first")) marks.unmarkCi(deps.issueId, head, "failed-first", stale);
    for (const stale of marks.ciMarks(deps.issueId, head, "failed-visit")) marks.unmarkCi(deps.issueId, head, "failed-visit", stale);
    const at = now(deps).toISOString();
    for (const run of candidates) marks.markCi(deps.issueId, head, "failed-first", JSON.stringify(originalOf(run, run.url)), at);
    marks.markCi(deps.issueId, head, "failed-visit", instance.idempotencyKey, at);
  }
  // No route of its own: the gate's configured `onFail` (normally a return to implementation) decides.
  return fail([report.reason, ...scope.everyFailure.map(errorLines)].join("\n"), { details: { requiredFixes: report.requiredFixes, evidence: report.sections } });
}

/** A current failure that no requested rerun answers, on a head whose one automatic rerun is spent. */
function failureBesideRerun(scope: GateScope, failures: FailedRun[]) {
  const stuck = failures.filter((run) => !run.rerunnable);
  if (stuck.length > 0) return providerCannotRerun(stuck, scope.sha);
  // Observed for cross-head comparison. Another trip through implementation would only meet the same failure again.
  return observeFailure(scope)
    ?? blocked(cannotRerunReason(failures, scope.sha, "this head's one automatic rerun was already used"));
}

/**
 * CI passed after the rerun of failed checks: the first failure was random. Recorded once per head.
 * Only a check whose rerun verifiably passed counts, and none when an operator had to rerun a refused request.
 * The message names the flaky tests, or says the failing test is not known.
 */
async function recordFlakyPass({ deps, snapshot, sha, instance }: GateScope, requests: OriginalFailure[], observed: Observed): Promise<void> {
  const marks = deps.store.executions();
  const ignored = ignoredChecks(deps);
  if (readMarks<{ name: string }>(marks, deps.issueId, snapshot.headSha, "failed-rejected").some((entry) => !ignored.has(entry.name))) return;
  const names = requests.filter((request) => !ignored.has(request.name) && rerunResult(request, snapshot)?.state === "passed").map((request) => request.name);
  if (names.length > 0 && marks.recordFlakyCi(deps.issueId, snapshot.headSha, names, now(deps).toISOString())) {
    // The wording comes from what is stored, so a detection told while another check was pending reads the same when the gate passes.
    const told = toldKeys(deps, snapshot.headSha);
    const detections = flakyStore(deps).detections(deps.repository.id).filter((entry) => entry.evidence.some((item) => item.commit === snapshot.headSha) && !told.has(entry.key));
    for (const entry of detections) marks.markCi(deps.issueId, snapshot.headSha, "flaky-told", JSON.stringify(entry.key), now(deps).toISOString());
    const unknown = detections.filter((entry) => entry.test === null && names.includes(entry.check)).map((entry) => entry.check);
    const tests = detections.filter((entry) => entry.test !== null).map((entry) => displayFlakyTest(entry.test!));
    const detail = [tests.length > 0 ? ` Flaky tests: ${[...new Set(tests)].sort().join(", ")}.` : "", unknown.length > 0 ? ` The failing test is not known for ${[...new Set(unknown)].sort().join(", ")}.` : ""].join("");
    observed.told = true;
    await deps.notify?.(`Flaky CI at ${sha}: ${names.sort().join(", ")} failed first and passed on one automatic rerun.${detail}`, instance.stage);
  }
}

/** The stop for checks that failed again on their one automatic rerun. */
function failedAgain(again: Array<{ request: OriginalFailure; run: FailedRun }>, sha: string) {
  const lines = again.map(({ request, run }) => {
    const links = [request.url ? `original run: ${request.url}` : null, run.url ? `rerun: ${run.url}` : null].filter(Boolean).join("; ");
    return `- ${request.name}${links ? ` (${links})` : ""}`;
  });
  return fail(
    [`Required CI failed again after its one automatic rerun at ${sha}: ${again.map(({ request }) => request.name).join(", ")}. It is not a random failure, and another automatic retry will not fix it.`, ...lines].join("\n"),
    {
      route: { stop: "needs-intervention" }, details: { requiredFixes: again.map(({ request }) => `Fix the failing CI check ${request.name}.`), evidence: lines },
      facts: { kind: "ci-rerun-failed", checks: again.map(({ request }) => request.name) },
    },
  );
}

/** The refused rerun requests that still stand: one is lifted when the check has since passed on a run that is not the original, an operator rerun. */
function standingRejections({ deps, snapshot }: RerunScope, requests: OriginalFailure[]) {
  const ignored = ignoredChecks(deps);
  return readMarks<{ name: string; reason: string }>(deps.store.executions(), deps.issueId, snapshot.headSha, "failed-rejected").filter((entry) => !ignored.has(entry.name)).filter((entry) => {
    const request = requests.find((candidate) => candidate.name === entry.name);
    const current = request ? rerunResult(request, snapshot) : null;
    return !(current && (current.state === "passed" || current.state === "skipped"));
  });
}

/** Sorts the requested checks by their rerun's own result; a passed or skipped one needs nothing more. */
function settleRequests({ deps, snapshot, running }: RerunScope, requests: OriginalFailure[]) {
  const ignored = ignoredChecks(deps);
  const waiting: string[] = [];
  const again: Array<{ request: OriginalFailure; run: FailedRun }> = [];
  const cancelled: FailedRun[] = [];
  const neverStarted: FailedRun[] = [];
  for (const request of requests) {
    if (ignored.has(request.name)) continue;
    const result = rerunResult(request, snapshot);
    if (!result || running.includes(result)) { waiting.push(`${request.name} (rerun requested)`); continue; }
    if (result.neverStarted !== undefined) neverStarted.push(result);
    else if (result.state === "cancelled") cancelled.push(result);
    // A rerun whose failing tests are named is judged by the flaky-test policy, not as a repeat.
    else if (result.state === "failed" && result.tests === undefined) again.push({ request, run: result });
  }
  return { waiting, again, cancelled, neverStarted };
}

/**
 * Follows the one automatic rerun already requested for a head, check by check against the exact
 * original run it was requested for. A requested check is tracked until its own result is terminal:
 * the original failed result (or a check missing from the provider's list) keeps the gate waiting,
 * a fresh failure stops it, and the head's other failures cannot be rerun a second time. Returns
 * null when every requested check passed and nothing else failed.
 */
async function followRerun(scope: RerunScope & { requests: OriginalFailure[]; failures: FailedRun[] }) {
  const { deps, snapshot, requests, failures, running, sha } = scope;
  const marks = deps.store.executions();
  const head = snapshot.headSha;
  const rejected = standingRejections(scope, requests);
  if (rejected.length > 0) return blocked(rejectedRerunReason(rejected, sha));
  const { waiting, again, cancelled, neverStarted } = settleRequests(scope, requests);
  if (again.length === 0) {
    // Without an executed rerun failure, a rerun that never started is an infrastructure problem and a cancelled one stops blocked.
    if (neverStarted.length > 0) throw new InfrastructureError(describeNeverStartedCi(neverStarted));
    if (cancelled.length > 0) return blocked(cancelledReason(cancelled, new Set(cancelled.map((run) => run.name)), sha));
  }
  // A rerun still unfinished keeps the gate pending: another check's repeat does not end it early.
  if (again.length > 0 && waiting.length > 0) {
    return pending(`Waiting for CI at ${sha}: ${waiting.join(", ")}.`, ciWait(deps.repository.address, scope.change, head, waiting.length, 0));
  }
  if (again.length > 0) return failedAgain(again, sha);
  const originals = readMarks<OriginalFailure>(marks, deps.issueId, head, "failed-first");
  const requestedNames = new Set(requests.map((request) => request.name));
  const unrequested = failures.filter((run) => !requestedNames.has(run.name) && originals.some((original) => original.id === run.id));
  const fresh = failures.filter((run) => !requestedNames.has(run.name) && !unrequested.includes(run));
  if (fresh.length > 0) {
    const stuck = fresh.filter((run) => !run.rerunnable);
    return stuck.length > 0 ? providerCannotRerun(stuck, sha) : blocked(cannotRerunReason(fresh, sha, "this head's one automatic rerun was already used"));
  }
  if (unrequested.length > 0 && flakyPolicy(deps).maxReruns > 0) return requestReruns({ ...scope, targets: unrequested, requested: requests });
  if (waiting.length > 0) {
    const names = [...waiting, ...running.filter((run) => !requestedNames.has(run.name)).map((run) => run.name)];
    return pending(`Waiting for CI at ${sha}: ${names.join(", ")}.`, ciWait(deps.repository.address, scope.change, head, names.length, 0));
  }
  return null;
}

/**
 * Requests the one rerun of each target check, then waits. Each request is reserved durably before the
 * provider call, so a crash or a lost response never sends it twice: only a repository pause, which
 * defers the write before it happens, releases the reservation. A target that cannot be rerun stops
 * the item blocked before any request is sent; a permanent provider rejection does too.
 */
async function requestReruns(scope: RerunScope & { targets: FailedRun[]; requested: OriginalFailure[] }) {
  const { deps, context, change, snapshot, targets, requested, running, sha } = scope;
  const marks = deps.store.executions();
  const head = snapshot.headSha;
  const stuck = targets.filter((run) => !run.rerunnable);
  if (stuck.length > 0) return providerCannotRerun(stuck, sha);
  const target: CiChange = { ...ciChange(change), repository: deps.repository.address };
  const provider = providerOf(deps);
  const originals = readMarks<OriginalFailure>(marks, deps.issueId, head, "failed-first");
  const held: FailedRun[] = [];
  for (const run of targets) {
    // Fence every request against the stage the gate runs in: a pause or stage change in between sends nothing.
    if (context.run && marks.stageEpoch(deps.issueId) !== context.run.stageEpoch) throw new StaleEpochError(deps.issueId, context.run.stageEpoch, marks.stageEpoch(deps.issueId));
    const entry = JSON.stringify(originalOf(run, originals.find((original) => original.id === run.id)?.url ?? run.url));
    if (!marks.markCi(deps.issueId, head, "failed-rerun", entry, now(deps).toISOString()).fresh) continue;
    try {
      await provider.rerun(target, run.id);
    } catch (error) {
      if (error instanceof CiRerunRejectedError) {
        marks.markCi(deps.issueId, head, "failed-rejected", JSON.stringify({ name: run.name, reason: error.message }), now(deps).toISOString());
        return blocked(rejectedRerunReason([{ name: run.name, reason: error.message }], sha));
      }
      // A repository pause defers the write before it happens. Any other error may have followed an
      // accepted request, so the reservation stays: the gate waits for the rerun instead of sending it twice.
      if (error instanceof RepositoryPausedError) {
        marks.unmarkCi(deps.issueId, head, "failed-rerun", entry);
        throw error;
      }
      // A refusal that did nothing (a rate limit) leaves the check unrequested: release it so the next attempt sends it.
      if (error instanceof CiRerunDeferredError) {
        marks.unmarkCi(deps.issueId, head, "failed-rerun", entry);
        // The check's run is still going: nothing was recorded, and the next visit sends the request.
        if (error.invocationOpen) { held.push(run); continue; }
        throw new InfrastructureError(`Rerunning ${run.name} was deferred: ${error.message}`);
      }
      if (error instanceof InfrastructureError) throw error;
      throw new InfrastructureError(`Rerunning ${run.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const names = [...requested.map((request) => request.name), ...targets.filter((run) => !held.includes(run)).map((run) => run.name)];
  const waitingOn = [...names.map((name) => `${name} (rerun requested)`), ...held.map((run) => run.name), ...running.filter((run) => !names.includes(run.name)).map((run) => run.name)];
  return pending(`Waiting for CI at ${sha}: ${waitingOn.join(", ")}.`, ciWait(deps.repository.address, change, head, waitingOn.length, 0));
}

const toCiRun = (run: FailedRun): CiRun => ({
  id: run.id, name: run.name, url: run.url, state: run.state, canRerun: run.rerunnable, hasLog: run.hasLog,
  ...(run.group === undefined ? {} : { group: run.group }), ...(run.attempt === undefined ? {} : { attempt: run.attempt }),
  ...(run.startedAt == null ? {} : { startedAt: run.startedAt }),
});

interface Observed {
  /** Detections this visit recorded for the first time. */
  fresh: Array<{ check: string; test: FlakyTest | null; key: string; /** Set when the evidence is a base-branch commit's result. */ base?: string }>;
  /** Detections to hand to the repair filing. */
  filing: string[];
  /** Whether a message already told them. */
  told: boolean;
}

/** CI executions are comparable within one commit and one workflow invocation: a same-named job of another workflow is another check. */
const groupOf = (head: string, run: { group?: string }) => run.group === undefined ? head : `${head}|${run.group}`;

/** Writes made after an await belong to the stage that started them: a stage that moved on meanwhile publishes nothing. */
function fenceEpoch(deps: Deps, run: { stageEpoch: number } | null | undefined): void {
  if (!run) return;
  const current = deps.store.executions().stageEpoch(deps.issueId);
  if (current !== run.stageEpoch) throw new StaleEpochError(deps.issueId, run.stageEpoch, current);
}

const flakyStore = (deps: Deps) => deps.store.flakyTests();
const flakyPolicy = (deps: Deps) => ciFlakyPolicy(deps.config.repositories[deps.repository.id]?.ci);
const errorOf = (execution: { tests: FailedTest[] | null }, test: FlakyTest): string | null => execution.tests?.find((candidate) => testKeyOf(candidate) === testKeyOf(test))?.error ?? null;

/**
 * Records every terminal execution of the head's checks (idempotently, by run) and concludes from them which tests are flaky:
 * the executions of one check at one commit, compared with each other, in whichever order they ended. A test already known to be
 * flaky that fails in an execution has that failure recorded as evidence of its own.
 */
async function observeFlaky({ deps, snapshot, sha, target, run: stageRun }: { deps: Deps; snapshot: CiContext; sha: string; target: CiChange; run?: { stageEpoch: number } | null | undefined }): Promise<Observed> {
  const observed: Observed = { fresh: [], told: false, filing: [] };
  const at = now(deps).toISOString();
  const fileKeys = new Set<string>();
  const checked = recordCiExecutions(deps, snapshot, at, fileKeys);
  const readReports = reportReader(deps, target, snapshot);
  const store = flakyStore(deps);
  const repositoryId = deps.repository.id;
  for (const { group, check } of checked.values()) {
    for (const flake of compareExecutions(store.executions(repositoryId, group, check))) {
      const testKey = flakyTestKey(check, flake.test);
      const recorded = store.detection(repositoryId, testKey)?.evidence.map((item) => item.executionKey) ?? [];
      const verdict = JSON.stringify([flake.failing.key, flake.other.key, testKey]);
      // A comparison already settled is not read again: its report would be downloaded at every poll while another check runs.
      if (recorded.includes(flake.failing.key) && recorded.includes(flake.other.key)) { if (flake.test !== null) fileKeys.add(testKey); continue; }
      if (deps.store.executions().ciMarks(deps.issueId, snapshot.headSha, "flaky-unproven").includes(verdict)) continue;
      const proven = await passProven({ deps, snapshot, stageRun, readReports }, flake);
      // The comparison suspended this visit: a stage that moved on meanwhile publishes nothing.
      fenceEpoch(deps, stageRun);
      if (!proven) { deps.store.executions().markCi(deps.issueId, snapshot.headSha, "flaky-unproven", verdict, at); continue; }
      const evidence = [
        { executionKey: flake.failing.key, role: "failing" as const, commit: flake.failing.commit, runRef: flake.failing.runRef, error: flake.test === null ? null : errorOf(flake.failing, flake.test) },
        { executionKey: flake.other.key, role: flake.other.outcome === "passed" ? "passing" as const : "absent" as const, commit: flake.other.commit, runRef: flake.other.runRef, error: null },
      ];
      const found = store.detect({ repositoryId, check, test: flake.test, evidence, at, issueId: deps.issueId, commit: snapshot.headSha });
      if (found.fresh) observed.fresh.push({ check, test: flake.test, key: found.key });
      if (flake.test !== null) fileKeys.add(found.key);
    }
  }
  // Every named detection of the head is handed on each visit: filing is idempotent and a filing that failed earlier is repeated.
  fenceEpoch(deps, stageRun);
  await fileFlaky(deps, [...fileKeys], sha);
  return observed;
}

/** A failure of a test known to be flaky is one more failing execution of it, wherever it is first seen. */
function recordKnownFailures(deps: Deps, seen: { run: FailedRun; key: string; head: string; at: string }, fileKeys: Set<string>): void {
  const store = flakyStore(deps);
  const { run, key, head, at } = seen;
  for (const test of run.tests ?? []) {
    if (!store.isKnown(deps.repository.id, test)) continue;
    const found = store.detect({ repositoryId: deps.repository.id, check: run.name, test, commit: head, at, issueId: deps.issueId, evidence: [{ executionKey: key, role: "failing", commit: head, runRef: run.url ?? run.id, error: test.error }] });
    fileKeys.add(found.key);
  }
}

/** Records each terminal execution of the head's checks, and the failures of tests already known to be flaky as evidence of their own. */
function recordCiExecutions(deps: Deps, snapshot: CiContext, at: string, fileKeys: Set<string>): Map<string, { group: string; check: string }> {
  const store = flakyStore(deps);
  const repositoryId = deps.repository.id;
  const head = snapshot.headSha;
  const checked = new Map<string, { group: string; check: string }>();
  for (const run of snapshot.runs) {
    if (run.neverStarted !== undefined || (run.state !== "failed" && run.state !== "passed")) continue;
    const key = `ci:${run.id}`;
    const group = groupOf(head, run);
    store.recordExecution({ repositoryId, key, group, commit: head, check: run.name, outcome: run.state, tests: run.state === "failed" ? run.tests ?? null : null, testsFrom: run.state === "failed" && run.tests ? run.testsFrom ?? "log" : null, runRef: run.url ?? run.id, at });
    checked.set(`${group}\u0000${run.name}`, { group, check: run.name });
    if (run.state === "failed") recordKnownFailures(deps, { run, key, head, at }, fileKeys);
  }
  return checked;
}

/** Reads the head's JUnit reports at most once; null when none is configured, supported or readable. */
function reportReader(deps: Deps, target: CiChange, snapshot: CiContext): () => Promise<CiTestReport[] | null> {
  const locator = deps.config.repositories[deps.repository.id]?.ci.junit;
  let reportsRead: CiTestReport[] | null | undefined;
  return async () => {
    if (reportsRead !== undefined) return reportsRead;
    const provider = providerOf(deps);
    if (!locator || !provider.reports) return reportsRead = null;
    try { return reportsRead = await provider.reports(target, snapshot.headSha, snapshot.runs.map(toCiRun), locator, REPORT_READ); }
    catch { return reportsRead = null; }
  };
}

/**
 * A test that failed in one execution and "passed" in a green one is flaky only when the green execution shows it ran and passed:
 * a usable report that skipped or omitted it proves nothing. Without a usable report nothing is known either way.
 */
async function passProven(read: { deps: Deps; snapshot: CiContext; stageRun: { stageEpoch: number } | null | undefined; readReports: () => Promise<CiTestReport[] | null> }, flake: { test: FlakyTest | null; other: { key: string; outcome: string } }): Promise<boolean> {
  if (flake.test === null || flake.other.outcome !== "passed") return true;
  const passedRun = read.snapshot.runs.find((run) => `ci:${run.id}` === flake.other.key);
  const reports = passedRun ? await read.readReports() : null;
  fenceEpoch(read.deps, read.stageRun);
  return !(passedRun && reports && passedInReports(reports, toCiRun(passedRun), flake.test) === "not-passed");
}

/** Hands the repair-issue filing the tests whose evidence changed. A filing that fails is logged; it never changes the gate's answer. */
async function fileFlaky(deps: Deps, keys: string[], sha: string): Promise<void> {
  if (keys.length === 0 || !deps.flakyIssues || !flakyPolicy(deps).fileIssues) return;
  try {
    await deps.flakyIssues.file(deps.repository.id, [...new Set(keys)]);
  } catch (error) {
    log.warn("Filing a flaky-test issue failed; the gate goes on", { item: deps.issueId, head: sha }, error);
  }
}

/** The detections of a head a history message already told, across visits and restarts. */
const toldKeys = (deps: Deps, head: string) => new Set(readMarks<string>(deps.store.executions(), deps.issueId, head, "flaky-told"));

async function announceFlaky({ deps, instance, sha, head }: { deps: Deps; instance: { stage: string }; sha: string; head: string }, all: Observed["fresh"]): Promise<void> {
  const marks = deps.store.executions();
  // Each detection is told once: the mark is made first, so a message lost after it is not repeated.
  const fresh = all.filter((entry) => marks.markCi(deps.issueId, head, "flaky-told", JSON.stringify(entry.key), now(deps).toISOString()).fresh);
  const named = fresh.filter((entry) => entry.test !== null);
  const unknown = fresh.filter((entry) => entry.test === null);
  const fromBase = named.filter((entry) => entry.base !== undefined);
  const sameCommit = named.filter((entry) => entry.base === undefined);
  const list = (entries: typeof named) => entries.map((entry) => `${displayFlakyTest(entry.test!)} (${entry.check})`).sort().join(", ");
  if (sameCommit.length > 0) {
    await deps.notify?.(`Flaky ${sameCommit.length === 1 ? "test" : "tests"} at ${sha}: ${list(sameCommit)} failed in one execution and not in another at the same commit.`, instance.stage);
  }
  if (fromBase.length > 0) {
    await deps.notify?.(`Flaky ${fromBase.length === 1 ? "test" : "tests"} at ${sha}: ${list(fromBase)} failed on this head and also on the base branch (${[...new Set(fromBase.map((entry) => short(entry.base!)))].join(", ")}) with the same error.`, instance.stage);
  }
  if (unknown.length > 0) {
    await deps.notify?.(`Flaky CI at ${sha}: ${[...new Set(unknown.map((entry) => entry.check))].sort().join(", ")} failed and passed at the same commit; the failing test is not known.`, instance.stage);
  }
}

interface Row { run: FailedRun; tests: FailedTest[]; unconfirmed: FailedTest[] }

/** What a base-branch comparison of one failing run concluded: the tests that fail on the head and do not at the base, or not as they did. */
interface BaseVerdict { run: string; check: string; regressed: string[] }

const baseVerdicts = (deps: Deps, head: string) => readMarks<BaseVerdict>(deps.store.executions(), deps.issueId, head, "base-checked");

/** A known flaky test whose error on the head matches none of the errors it was recorded with: the record does not vouch for this failure. */
function contraryToRecord(deps: Deps, test: FailedTest, head: string): boolean {
  // Occurrences at the head being judged are not history: this head's own failures cannot vouch for themselves.
  const recorded = flakyStore(deps).detection(deps.repository.id, flakyTestKey("", test))?.evidence.filter((item) => item.role !== "passing" && item.role !== "absent" && item.commit !== head).map((item) => item.error).filter((error): error is string => !!error?.trim()) ?? [];
  const current = errorSignature(test.error);
  return recorded.length > 0 && current !== "" && !recorded.some((error) => errorSignature(error) === current);
}

/**
 * The base-branch result of a check whose test keeps failing on the head. The same test failing there with the same (nonempty) error is
 * flaky; a test that passes there, or fails differently, is what the change may have caused. A comparison that cannot be made changes
 * nothing, and is not remembered, so a later visit tries again.
 */
async function lookUpBase(scope: GateScope, row: Row, persisting: FailedTest[], observed: Observed): Promise<void> {
  const { deps, change, snapshot } = scope;
  const provider = providerOf(deps);
  const head = snapshot.headSha;
  if (!provider.baseCommit || baseVerdicts(deps, head).some((entry) => entry.run === row.run.id)) return;
  const target: CiChange = { ...ciChange(change), repository: deps.repository.address };
  try {
    const base = await provider.baseCommit(target, head);
    if (!base) return;
    const runs = await provider.list(target, base);
    const baseRun = comparableBaseRun(snapshot, row, runs);
    if (!baseRun) return;
    // Equal labels are not enough: the same job of the same workflow is what the base result must come from.
    if (provider.checkIdentity) {
      const [mine, theirs] = await Promise.all([provider.checkIdentity(target, toCiRun(row.run)), provider.checkIdentity(target, baseRun)]);
      if (mine === null || theirs === null || mine !== theirs) return;
    }
    const onBase = await baseFailures({ deps, provider, target, base, runs, baseRun });
    fenceEpoch(deps, scope.context.run);
    // A red base job whose failing tests cannot be named is no result: nothing is concluded or remembered, so a later visit reads it again.
    if (onBase === null) return;
    const regressed = recordBaseFlakes({ deps, head, row, base, baseRun, onBase }, persisting, observed);
    deps.store.executions().markCi(deps.issueId, head, "base-checked", JSON.stringify({ run: row.run.id, check: row.run.name, regressed } satisfies BaseVerdict), now(deps).toISOString());
  } catch (error) {
    if (error instanceof StaleEpochError) throw error;
    // A comparison that cannot be made is no evidence either way: the failure takes its normal route.
    log.warn("The base branch's CI result could not be read; the failure is routed without it", { item: deps.issueId, check: row.run.name }, error);
  }
}

/** The base run of the same check, when it is the only one of its name on both commits and has finished; a shared name does not say which job to compare with. */
function comparableBaseRun(snapshot: CiContext, row: Row, baseRuns: Awaited<ReturnType<CiProvider["list"]>>) {
  const sameName = baseRuns.filter((run) => run.name === row.run.name);
  if (sameName.length !== 1 || snapshot.runs.filter((run) => run.name === row.run.name).length !== 1) return null;
  const baseRun = sameName[0];
  if (!baseRun || baseRun.neverStarted !== undefined || (baseRun.state !== "failed" && baseRun.state !== "passed")) return null;
  return baseRun;
}

type BaseRun = NonNullable<ReturnType<typeof comparableBaseRun>>;

/** The tests that failed in the base run. A passing base run is read through its report too: the test ran there and passed, or it is not shown to have. */
async function baseFailures({ deps, provider, target, base, runs, baseRun }: { deps: Deps; provider: CiProvider; target: CiChange; base: string; runs: Awaited<ReturnType<CiProvider["list"]>>; baseRun: BaseRun }): Promise<FailedTest[] | null> {
  const locator = deps.config.repositories[deps.repository.id]?.ci.junit;
  if (baseRun.state === "failed") {
    const baseLog = await readRunLog(provider, target, baseRun, LOAD_LOG_LINES);
    return (await nameFailedRuns({ provider, change: target, commit: base, listed: runs, failed: [baseRun], locator, log: async () => baseLog })).get(baseRun.id)?.tests ?? null;
  }
  if (locator && provider.reports) await provider.reports(target, base, runs, locator, REPORT_READ);
  return [];
}

/** Records the persisting tests that fail at the base with the same error as flaky; returns the keys of those that do not. */
function recordBaseFlakes(at: { deps: Deps; head: string; row: Row; base: string; baseRun: BaseRun; onBase: FailedTest[] }, persisting: FailedTest[], observed: Observed): string[] {
  const { deps, head, row, base, baseRun, onBase } = at;
  const store = flakyStore(deps);
  const regressed: string[] = [];
  for (const test of persisting) {
    const there = onBase.find((candidate) => testKeyOf(candidate) === testKeyOf(test));
    const sameError = there !== undefined && errorSignature(there.error) !== "" && errorSignature(there.error) === errorSignature(test.error);
    if (!sameError) { regressed.push(testKeyOf(test)); continue; }
    const found = store.detect({
      repositoryId: deps.repository.id, check: row.run.name, test, commit: head, at: now(deps).toISOString(), issueId: deps.issueId,
      evidence: [
        { executionKey: `ci:${row.run.id}`, role: "failing", commit: head, runRef: row.run.url ?? row.run.id, error: test.error },
        { executionKey: `ci:${baseRun.id}`, role: "base", commit: base, runRef: baseRun.url ?? baseRun.id, error: there.error },
      ],
    });
    if (found.fresh) observed.fresh.push({ check: row.run.name, test, key: found.key, base });
    observed.filing.push(found.key);
  }
  return regressed;
}

/**
 * A failure whose failing tests are all named. A test with flaky evidence is known flaky; the rest are unconfirmed. An unconfirmed
 * first failure is rerun once on the same head (the diagnostic rerun) before it is routed; one that persists is compared with the
 * base branch. What the change may have caused goes the gate's normal way; a failure that is only known flaky tests is rerun while the
 * budget lasts and stops the item for intervention when it is spent.
 */
async function namedGate(scope: GateScope, requests: OriginalFailure[], current: FailedRun[]): Promise<TaskResult> {
  const { deps, snapshot, sha } = scope;
  const store = flakyStore(deps);
  const repositoryId = deps.repository.id;
  const head = snapshot.headSha;
  const limit = flakyPolicy(deps).maxReruns;
  const attempts = (name: string) => requests.filter((request) => request.name === name).length;
  const classify = (): Row[] => {
    const verdicts = baseVerdicts(deps, head);
    return current.map((run) => {
      const regressed = new Set(verdicts.filter((entry) => entry.run === run.id).flatMap((entry) => entry.regressed));
      return { run, tests: run.tests!, unconfirmed: run.tests!.filter((test) => !store.isKnown(repositoryId, test) || regressed.has(testKeyOf(test))) };
    });
  };
  const observed: Observed = { fresh: [], told: false, filing: [] };
  for (const row of classify()) {
    if (attempts(row.run.name) === 0) continue;
    // Failing here and in an earlier execution of the head: it persists after the rerun.
    const earlier = store.executions(repositoryId, groupOf(head, row.run), row.run.name).filter((execution) => execution.key !== `ci:${row.run.id}` && execution.outcome === "failed");
    const persisting = row.tests.filter((test) => (row.unconfirmed.includes(test) || contraryToRecord(deps, test, head))
      && earlier.some((execution) => execution.tests?.some((candidate) => testKeyOf(candidate) === testKeyOf(test))));
    if (persisting.length > 0) await lookUpBase(scope, row, persisting, observed);
  }
  fenceEpoch(deps, scope.context.run);
  await fileFlaky(deps, observed.filing, sha);
  if (observed.fresh.length > 0) await announceFlaky({ deps, instance: scope.instance, sha, head: snapshot.headSha }, observed.fresh);
  const rows = classify();
  const unconfirmed = rows.filter((row) => row.unconfirmed.length > 0);
  const rerunnable = (row: Row) => row.run.rerunnable && attempts(row.run.name) < limit;
  // The diagnostic rerun: the first named failure with nothing to classify it by is looked at once more before it is routed.
  const diagnostic = unconfirmed.some((row) => rerunnable(row) && attempts(row.run.name) === 0);
  if (diagnostic) {
    const targets = rows.filter((row) => rerunnable(row) && (row.unconfirmed.length === 0 || attempts(row.run.name) === 0)).map((row) => row.run);
    return requestReruns({ ...scope, targets, requested: requests });
  }
  if (unconfirmed.length > 0) return changeMayHaveCaused(scope, rows);
  const withBudget = rows.filter((row) => attempts(row.run.name) < limit);
  if (withBudget.length > 0) return requestReruns({ ...scope, targets: withBudget.map((row) => row.run), requested: requests });
  return knownFlakyStop(scope, rows, limit);
}

/** The normal failure route for tests the change may have caused; known flaky tests beside them are not what it asks to fix. */
function changeMayHaveCaused(scope: GateScope, rows: Row[]) {
  const { change, sha } = scope;
  const report = describeCiFailure(change.url, sha, boundedFailureRuns(scope.everyFailure, scope.logLines));
  const causes = rows.flatMap((row) => row.unconfirmed.map((test) => ({ run: row.run, test })));
  const requiredFixes = causes.map(({ run, test }) => `Fix the failing test ${displayFlakyTest(test)} in the "${run.name}" check (${run.url ?? "no URL"}); it is not known to be flaky. Read the log with ci.getLogs.`);
  const reason = `${report.reason} Failing tests the change may have caused: ${causes.map(({ test, run }) => `${displayFlakyTest(test)} (${run.name})`).join(", ")}.`;
  const result = observeFailure(scope) ?? fail(reason, { details: { requiredFixes, evidence: report.sections } });
  // The gate has judged a failing test unconfirmed, so this stop is a CI failure whatever the tests' record says.
  return result.status === "fail" ? { ...result, cause: "CI failure" as const } : result;
}

/** The stop for a failure of known flaky tests only, when the rerun budget is used up (or off). */
function knownFlakyStop(scope: GateScope, rows: Row[], limit: number) {
  const { deps, sha } = scope;
  const store = flakyStore(deps);
  const tracked = (check: string, test: FlakyTest) => {
    const issue = store.tracking(deps.repository.id, flakyTestKey(check, test))?.issueUrl;
    return issue ? `tracked in ${issue}` : "untracked (no repair issue)";
  };
  const lines = rows.flatMap((row) => {
    const now = new Set(row.tests.map(testKeyOf));
    // The tests that failed in this head's earlier runs of the check and not in this one are flaky too.
    const earlier = store.executions(deps.repository.id, groupOf(scope.snapshot.headSha, row.run), row.run.name)
      .flatMap((execution) => execution.key === `ci:${row.run.id}` ? [] : execution.tests ?? [])
      .filter((test, index, all) => !now.has(testKeyOf(test)) && all.findIndex((other) => testKeyOf(other) === testKeyOf(test)) === index);
    return [
      ...row.tests.map((test) => `- ${displayFlakyTest(test)} in ${row.run.name}: ${tracked(row.run.name, test)}`),
      ...earlier.map((test) => `- ${displayFlakyTest(test)} in ${row.run.name}, failed in an earlier run of this head: ${tracked(row.run.name, test)}`),
    ];
  });
  const spent = limit === 0 ? "automatic reruns are off for this repository" : `the rerun budget of ${limit} per check is used up`;
  // The gate has already judged every failing test known flaky, so the stop's cause is the flaky test, not a general CI failure.
  return flakyCause(fail(
    [`Required CI still fails at ${sha} in known flaky tests, and ${spent}:`, ...lines].join("\n"),
    {
      route: { stop: "needs-intervention" }, details: { requiredFixes: rows.map((row) => `Repair the flaky tests of the CI check ${row.run.name}.`), evidence: lines },
      facts: { kind: "flaky-tests", tests: [...new Set(rows.flatMap((row) => row.tests.map(displayFlakyTest)))] },
    },
  ));
}

function flakyCause(result: TaskResult): TaskResult {
  return result.status === "fail" ? { ...result, cause: "Flaky test" } : result;
}

function rejectedRerunReason(rejected: Array<{ name: string; reason: string }>, sha: string): string {
  const lines = rejected.map((entry) => `CI check ${entry.name} failed at ${sha} and could not be rerun: the provider rejected the rerun (${entry.reason}).`);
  return [...lines, "Rerun the check from the pull request's checks page, or push a new head, then retry the item."].join(" ");
}

/** Why an item stops on cancelled runs that will not be rerun: the rerun for this head is used up or the provider cannot rerun. */
function cancelledReason(runs: CiContext["runs"], reran: ReadonlySet<string>, sha: string): string {
  const lines = runs.map((run) => reran.has(run.name)
    ? `CI run ${run.name} was cancelled at ${sha}, and the one rerun for this head was already used.`
    : `CI run ${run.name} was cancelled at ${sha}, and the provider could not rerun it.`);
  return [...lines, "Rerun the check from the pull request's checks page, or push a new head, then retry the item."].join(" ");
}

function boundedFailureRuns(failed: CiContext["runs"], lines: number) {
  return failed.map((run) => {
    const failingTests = run.tests?.map(displayFlakyTest);
    const named = failingTests === undefined ? run : { ...run, failingTests };
    if (run.log === null) return named;
    const log = boundLog(run.log, { lines });
    return { ...named, log: log === run.log ? log : `${log}\n[Excerpt truncated by Conveyor.]` };
  });
}

/**
 * What a CI wait waits for: the head's CI finishing, or the change moving to another head. While
 * nothing runs, only the settle window remains, so it looks again when that ends.
 */
function ciWait(address: string, change: ChangeContext, head: string, unfinished: number, settleRemainingMs: number) {
  const topics = [ciTopic(address, head), ...(change.ref.number !== null ? [changeTopic(address, change.ref.number)] : [])];
  return {
    waitFor: { topics, kind: "ci" as const },
    ...(unfinished === 0 && settleRemainingMs > 0 ? { after: Math.ceil(settleRemainingMs) } : {}),
  };
}

const settled: TaskDefinition<z.output<typeof passedConfig>, unknown, Deps> = {
  name: "ci.settled",
  kind: "act",
  description: "Waits for the current change head's CI checks to register and settle before a later action runs. A settled failure still passes so the reviewer can judge it.",
  // Settlement only needs each check's state.  Do not implicitly load the full CI snapshot here:
  // its diagnostics include failed-job logs, which would otherwise be downloaded on every poll.
  reads: ["change"],
  writes: [],
  invalidates: [],
  config: passedConfig,
  defaultWait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 },
  async run({ context, deps, config }: Args<z.output<typeof passedConfig>>) {
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    const provider = providerOf(deps);
    const target: CiChange = { ...ciChange(change), repository: deps.repository.address };
    const head = change.headSha;
    const observedAt = now(deps).toISOString();
    const marks = deps.store.executions();
    const firstSeenAt = marks.markCi(deps.issueId, head, "first-seen", "", observedAt).at;
    const ignored = new Set(deps.config.repositories[deps.repository.id]?.ci.ignoreChecks ?? []);
    const indicator = { issueId: deps.issueId, headSha: head, changeUrl: change.url, ignoreChecks: [...ignored], now: now(deps), authoritative: true };
    let all: Awaited<ReturnType<CiProvider["list"]>>;
    try { all = await provider.list(target, head); }
    catch (error) { observeCiError(deps.store, { ...indicator, error }); throw error; }
    observeCi(deps.store, { ...indicator, runs: all });

    const rerunIds = new Set(marks.ciMarks(deps.issueId, head, "rerun-id"));
    const runs = all
      .filter((run) => !ignored.has(run.name))
      .map((run) => ({ name: run.name, state: run.state === "cancelled" && rerunIds.has(run.id) ? "running" : run.state }));
    const started = marks.ciMarks(deps.issueId, head, "started");
    const awaitingStart = started.filter((name) => !runs.some((run) => run.name === name && run.state !== "skipped"));
    const { running } = classifyRuns(runs, () => false);
    const waitingOn = [...awaitingStart.map((name) => `${name} to start`), ...running.map((run) => run.name)];
    const elapsedMs = Date.parse(observedAt) - Date.parse(firstSeenAt);
    if (waitingOn.length > 0 || elapsedMs < config.settleSeconds * 1_000) {
      return pending(`Waiting for CI at ${short(head)}: ${waitingOn.join(", ") || "checks to register"}.`, ciWait(deps.repository.address, change, head, waitingOn.length, config.settleSeconds * 1_000 - elapsedMs));
    }
    return pass();
  },
};

async function logs(
  { deps, input }: Args<unknown, z.output<typeof logsInput>>,
) {
  const redactor = new Redactor(deps.config.secrets ?? []);
  if (input?.job !== undefined) {
    const lines = Math.min(Math.max(typeof input.lines === "number" ? Math.floor(input.lines) : 200, 20), 1_000);
    try {
      const checks = await readLinkedLogs(providerOf(deps), deps.repository.address, { job: input.job, checkName: input.checkName, lines, find: input.find }, (text) => redactor.text(text));
      return pass({ change: null, pullRequest: null, checks });
    } catch (error) {
      if (error instanceof LinkedLogError) return fail(error.message);
      throw error;
    }
  }
  const stored = deps.store.getCurrentPullRequest(deps.issueId);
  if (!stored) {
    return pass({ change: null, pullRequest: null, checks: [], note: "No pull request exists yet; CI runs after implementation opens it." });
  }
  const host = deps.codeHost;
  if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
  const address = deps.repository.address;
  const delivery = await host.getChangeDelivery({ address, id: stored.id });
  const requested = input?.checkName ?? null;
  const lines = Math.min(Math.max(typeof input?.lines === "number" ? Math.floor(input.lines) : 200, 20), 1_000);
  const target: CiChange = { repository: address, changeId: String(delivery.change.number), url: delivery.change.url };
  const provider = providerOf(deps);
  const runs = await provider.list(target, delivery.change.headSha);
  const selected = runs.filter((run) => requested ? run.name === requested : run.state === "failed" || run.state === "cancelled");
  const checks = [];
  for (const run of selected.slice(0, 5)) {
    const text = await readRunLog(provider, target, run, lines);
    checks.push({ ...run, log: text === null ? null : redactor.text(text) });
  }
  return pass({
    change: delivery.change,
    pullRequest: delivery.pullRequest
      ? { number: delivery.pullRequest.number, url: delivery.pullRequest.url, headSha: delivery.pullRequest.headSha }
      : null,
    checks,
  });
}

const getLogs: TaskDefinition<unknown, z.output<typeof logsInput>, Deps> = {
  name: "ci.getLogs",
  kind: "tool",
  description: "Read the failing (or named) CI job logs for the change head, bounded to 20-1000 lines (default 200). With `job` (a URL or id of a CI job or run of the item's repository, whichever pull request, branch or commit it belongs to) it reads that job, or a run's failed jobs (or the job named by `checkName`), at the attempt the link names; a job of another repository is refused. With `find` it returns the lines around that text instead of the last lines. Secrets are masked.",
  reads: [], writes: [], invalidates: [],
  input: logsInput,
  run: logs,
};

export const ciGroup = defineGroup<CiTaskDeps>("ci", [load, start, defined, passed, settled, getLogs]);
