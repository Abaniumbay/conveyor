// Runs one compiled stage for one item as a durable task chain (D2, D4, D5): implicit
// loads, journaled acts that reconcile on resume, pending with persisted deadlines,
// exit-gate routing, the maxReturns guard, checkpoints and epoch fencing.
//
// Durable state: the cursor (where we are), the execution journal (what each task did,
// including its result so a completed act is replayed rather than re-run), and the
// context (engine-owned `engine.stale` and `engine.returns`). `engine.returns` counts
// `return` routes; the next stage to start seeds its cursor from it, and it resets when
// the item leaves the pipeline (a reset on every normal advance would let an
// implementation -> review -> implementation loop defeat the guard).

import type { StageExecutionResult } from "../core/pipeline";
import type { StopCause } from "../core/stop-cause";
import type { StopFacts } from "../core/stop-facts";
import type { CompiledPipeline, CompiledStage, CompiledTask } from "../tasks/plan";
import type { EngineState, Feedback, TaskContext } from "../tasks/context";
import { pass, pending, runTask, type Route, type TaskDefinition, type TaskRegistry, type TaskResult } from "../tasks/contract";
import { StaleEpochError, type ExecutionStore, type StageCursor } from "../db/journal";
import { RepositoryPausedError } from "../core/repository-pause";
import {
  captureOutput, detailLists, engineState, formatDuration, keysToLoad, markLoaded, markStale, recordCheckpoint,
  snapshotReads, validAfter,
} from "./stage-context";
import { resolveRoute } from "./stage-routing";
import { displayName } from "../config/stage-name";
import { ENTRY_APPROVAL_TASK_ID, remainingWorkStartsProcess } from "./remaining-work";

export { ENTRY_APPROVAL_TASK_ID };
import type { WaitKind } from "../events/topics";
import type { GateResult } from "../gates/runtime";

export type StageOutcome =
  | StageExecutionResult
  | { kind: "parked"; stageId: string; reason: "pending" | "superseded" | "aborted"; wakeAt: string | null };

export interface StageExecutorOptions {
  registry: TaskRegistry;
  journal: ExecutionStore;
  clock: () => Date;
  /** Posts a conversation message. */
  notify: (message: string) => void | Promise<void>;
  /** The name the board shows for a stage; absent, the id in words. */
  stageName?: (stageId: string) => string;
  /** Sets (or clears with null) the board status line. */
  setStatus: (message: string | null) => void | Promise<void>;
  /** Reads the human-approval state before native actions and after exit checks. */
  manualGate?: ManualGateResolver;
  /** Records that a configured manual gate began waiting after its cursor is durable. */
  manualGateWaiting?: ManualGateWaitingNotifier;
  /** Reads the item-specific board approval after every configured exit gate has passed. */
  boardApproval?: BoardApprovalResolver;
  /**
   * How long a task that waits for events sleeps when none comes; null when the repository's
   * webhooks cannot be trusted to deliver them, and the task polls as before.
   */
  fallbackMs?: (kind: WaitKind) => number | null;
  settings: { maxReturns: number };
  /**
   * Evaluates one function gate on the item's current state and records the evaluation. It runs in the
   * service, never as a job. Absent: a stage with function gates cannot pass them.
   */
  gates?: GateEvaluator;
}

export interface GateCall {
  issueId: string;
  stageId: string;
  list: "enter-gate" | "exit-gate";
  /** The entry's id, `<file>#<function>` and effective `with`. */
  id: string;
  gate: string;
  with: Record<string, unknown>;
}

export type GateEvaluator = (call: GateCall) => Promise<GateResult>;

export interface ManualGateState {
  required: boolean;
  approved: boolean;
  message: string;
}

export type ManualGateResolver = (input: {
  issueId: string;
  stageId: string;
  gateId: string;
  stageEpoch: number;
  attempt: number;
  configured: boolean;
  task: string;
  /** Set for a gate that waits on one change head: the receipt must be for this head. */
  headSha?: string;
}) => ManualGateState;

export type ManualGateWaitingNotifier = (input: {
  issueId: string;
  stageId: string;
  gateId: string;
  stageEpoch: number;
  attempt: number;
  task: string;
}) => void | Promise<void>;

export const BOARD_APPROVAL_TASK_ID = "board-approval";

export type BoardApprovalResolver = (input: {
  issueId: string;
  stageId: string;
  stageEpoch: number;
  attempt: number;
}) => ManualGateState;

export interface ExecuteInput {
  issueId: string;
  pipeline: CompiledPipeline;
  stageId: string;
  baseContext: TaskContext;
  deps: unknown;
  /** Identifies the item's recorded test plan; a stage that starts under a different one starts with no used returns. */
  testPlanId?: string;
  signal?: AbortSignal;
  /**
   * The scheduler admitted this execution without a repository permit because only checks were
   * left. It parks, ready, as soon as the remaining work would start an agent or script process.
   */
  gateOnly?: boolean;
}

/** The gates that stop an item for want of acceptance-criterion evidence. */
const MISSING_EVIDENCE_TASKS = new Set(["change.criterionTestsVerified", "change.criterionTestsPassed", "change.criteriaChecked"]);

/** What a stop is recorded as when its task names no cause: a dependency and missing evidence have their own, anything else is Other. */
function causeOfTask(task: string): StopCause {
  if (task === "item.dependenciesMet") return "Dependency";
  if (MISSING_EVIDENCE_TASKS.has(task)) return "Missing evidence";
  return "Other";
}

/** The gate or step that fails an item: a script step by its own id, any other task by its name. */
function gateOf(task: CompiledTask): string {
  return task.gate !== undefined || task.task === "script.run" ? `${task.task}:${task.id}` : task.task;
}

const returnGate = (failure: { gate?: string | undefined }, task: CompiledTask): string => failure.gate ?? task.task;

const stopCause = (named: StopCause | undefined, failure: { cause?: StopCause | undefined }, task: CompiledTask): StopCause =>
  named ?? failure.cause ?? causeOfTask(task.task);

/** A passing step; an exit-gate check's own note, when it gives one, goes to the stage's history line. */
function passStep(list: List, output: unknown): Step {
  const note = list === "exit-gate" ? (output as { note?: unknown } | null | undefined)?.note : undefined;
  return typeof note === "string" && note !== "" ? { kind: "pass", note } : { kind: "pass" };
}

type List = "actions" | "exit-gate";
type Step =
  | { kind: "pass"; /** What a passing exit-gate check says about itself, for the stage's history line. */ note?: string }
  | { kind: "aborted" }
  | { kind: "pending"; wakeAt: string | null }
  | { kind: "fail"; message: string; details?: unknown; route?: Route | undefined; cause?: StopCause | undefined; gate?: string | undefined; facts?: StopFacts | undefined; plain?: string | undefined };

interface Run {
  input: ExecuteInput;
  stage: CompiledStage;
  epoch: number;
  enteredAt: string;
  context: TaskContext;
  cursor: StageCursor;
}

function resetReturns(engine: EngineState): void {
  engine.returns = 0;
  delete engine.returnsByStage;
}

/** A stage that starts under a different test plan than the one the count belongs to starts with no used returns. */
function adoptPlan(engine: EngineState, planId: string | undefined): void {
  if (planId === undefined) return;
  if (engine.plan !== undefined && engine.plan !== planId) resetReturns(engine);
  engine.plan = planId;
}

/** Counts one more return sent by `stageId`. */
function recordReturn(engine: EngineState, stageId: string, used: number): void {
  engine.returns = used + 1;
  engine.returnsByStage = { ...engine.returnsByStage, [stageId]: (engine.returnsByStage?.[stageId] ?? 0) + 1 };
}

/** The used returns of the current plan by the stage that sent them; returns saved without a stage are counted as unattributed. */
function returnsSummary(engine: EngineState, total: number): string {
  const byStage = Object.entries(engine.returnsByStage ?? {});
  const unattributed = total - byStage.reduce((sum, [, count]) => sum + count, 0);
  const parts = byStage.map(([stage, count]) => `${stage} ${count}`);
  if (unattributed > 0) parts.push(`earlier stage not recorded ${unattributed}`);
  return `${total} returns used (${parts.join(", ")})`;
}

export class StageExecutor {
  readonly #o: StageExecutorOptions;

  constructor(options: StageExecutorOptions) {
    this.#o = options;
  }

  async execute(input: ExecuteInput): Promise<StageOutcome> {
    const epoch = this.#o.journal.stageEpoch(input.issueId);
    try {
      return await this.#drive(input, epoch);
    } catch (error) {
      if (error instanceof StaleEpochError) return { kind: "parked", stageId: input.stageId, reason: "superseded", wakeAt: null };
      throw error;
    }
  }

  async #drive(input: ExecuteInput, epoch: number): Promise<StageOutcome> {
    const stage = input.pipeline.stages.find((candidate) => candidate.id === input.stageId);
    if (!stage) throw new Error(`Unknown stage ${input.stageId}`);
    if (stage.skipped) {
      // The repository skips this stage: no action, gate, agent or approval runs, and the item moves on at once.
      const next = input.pipeline.stages[input.pipeline.stages.findIndex((s) => s.id === stage.id) + 1];
      return { kind: "advance", stageId: stage.id, nextStageId: next?.id ?? null, result: null, feedbackCycles: 0 };
    }
    const run = this.#start(input, stage, epoch);
    const refused = await this.#enter(run);
    if (refused) return refused;

    for (;;) {
      if (input.gateOnly && remainingWorkStartsProcess(stage, run.cursor)) {
        return { kind: "parked", stageId: stage.id, reason: "pending", wakeAt: null };
      }
      const outcome = run.cursor.list === "actions" ? await this.#actions(run) : await this.#gate(run);
      if (outcome) return outcome;
    }
  }

  /** The run of a stage: its stored context and cursor, or fresh ones when the item enters the stage. */
  #start(input: ExecuteInput, stage: CompiledStage, epoch: number): Run {
    const { journal, clock } = this.#o;
    const stored = journal.getContext(input.issueId);
    const context: TaskContext = stored
      ? {
          ...stored.context,
          repository: input.baseContext.repository,
          configHash: input.baseContext.configHash,
          ...(input.baseContext.stagePlanHash !== undefined ? { stagePlanHash: input.baseContext.stagePlanHash } : {}),
        }
      : structuredClone(input.baseContext);
    const existing = journal.getCursor(input.issueId);
    adoptPlan(engineState(context), input.testPlanId);
    const resuming = existing !== null && existing.stage === stage.id && existing.stageEpoch === epoch;
    const cursor: StageCursor = resuming
      ? existing
      : {
          issueId: input.issueId, stage: stage.id, stageEpoch: epoch, attempt: 1,
          returns: engineState(context).returns, list: "actions", taskInstanceId: null, state: "planned",
          feedback: null, pendingSince: null, wakeAt: null, deadlineAt: null,
        };
    // A legacy envelope belongs to the stage that produced it.
    if (!resuming) delete context.legacy;
    const sameRun = context.run?.stage === stage.id && context.run.stageEpoch === epoch;
    const run: Run = {
      input, stage, epoch, context, cursor,
      enteredAt: resuming && sameRun ? context.run.enteredAt : clock().toISOString(),
    };
    return run;
  }

  /** Evaluates the stage's enter gates once per entry into the stage; an outcome ends the execution, null lets the actions run. */
  async #enter(run: Run): Promise<StageOutcome | null> {
    const { stage, epoch, context } = run;
    const entered = engineState(context).entered;
    if (!stage.enterGate || (entered?.stage === stage.id && entered.epoch === epoch)) return null;
    const refused = await this.#evaluateGates(run, "enter-gate", stage.enterGate);
    // An enter gate never retries, so a failure always ends the execution.
    if (refused !== "passed") return refused;
    engineState(context).entered = { stage: stage.id, epoch };
    this.#persist(run, stage.enterGate[0]!.id);
    return null;
  }

  /** Runs the remaining actions; returns an outcome to end execution, or null to continue (gate or retry). */
  async #actions(run: Run): Promise<StageOutcome | null> {
    const entry = this.#o.manualGate?.({
      issueId: run.input.issueId, stageId: run.stage.id, gateId: ENTRY_APPROVAL_TASK_ID, stageEpoch: run.epoch,
      attempt: run.cursor.attempt, configured: run.stage.approval === "manual", task: ENTRY_APPROVAL_TASK_ID,
    });
    if (entry?.required && !entry.approved) {
      return this.#waitForApproval(run, "actions", ENTRY_APPROVAL_TASK_ID, entry.message);
    }
    const tasks = run.stage.actions;
    const start = run.cursor.taskInstanceId === null || run.cursor.taskInstanceId === ENTRY_APPROVAL_TASK_ID
      ? 0
      : tasks.findIndex((t) => t.id === run.cursor.taskInstanceId);
    if (start < 0) throw new Error(`Cursor task ${run.cursor.taskInstanceId} is not in ${run.stage.id} actions`);
    for (const task of tasks.slice(start)) {
      const step = await this.#runTask(run, task, "actions");
      if (step.kind === "aborted") return { kind: "parked", stageId: run.stage.id, reason: "aborted", wakeAt: null };
      if (step.kind === "pending") return { kind: "parked", stageId: run.stage.id, reason: "pending", wakeAt: step.wakeAt };
      if (step.kind === "fail") return this.#route(run, task, "actions", step);
    }
    await this.#moveTo(run, { list: "exit-gate", taskInstanceId: null });
    return null;
  }

  async #gate(run: Run): Promise<StageOutcome | null> {
    const { journal } = this.#o;
    const tasks = run.stage.exitGate;
    const notes: string[] = [];
    // Entering (or re-entering after a park) the gate: nothing it reads is trusted.
    markStale(run.context, tasks.flatMap((task) => snapshotReads(task.reads)));
    this.#persist(run, tasks[0]?.id ?? run.stage.id);
    const firstFunction = tasks.find((task) => task.gate !== undefined);
    for (const task of tasks) {
      const outcome = task.gate === undefined ? await this.#check(run, task, notes) : task === firstFunction ? await this.#functionGates(run, tasks, task) : "next";
      // A null outcome is a route: the stage runs again.
      if (outcome !== "next") return outcome;
    }
    // The board requirement belongs to the stage and is always its final gate.
    const board = this.#o.boardApproval?.({
      issueId: run.input.issueId, stageId: run.stage.id, stageEpoch: run.epoch, attempt: run.cursor.attempt,
    });
    if (board?.required && !board.approved) return this.#waitForApproval(run, "exit-gate", BOARD_APPROVAL_TASK_ID, board.message);
    const at = this.#o.clock().toISOString();
    for (const task of tasks.filter((candidate) => candidate.gate === undefined)) {
      const definition = this.#o.registry.require(task.task);
      if (definition.checkpoint?.scope === "gate") recordCheckpoint(run.context, definition, task.id, at);
    }
    const next = run.input.pipeline.stages[run.input.pipeline.stages.findIndex((s) => s.id === run.stage.id) + 1];
    if (!next) resetReturns(engineState(run.context));
    this.#persist(run, tasks.at(-1)?.id ?? run.stage.id);
    // Keep the cursor until the final awaited status update has completed. A board
    // request that makes this gate manual uses the live cursor to fence this epoch;
    // clearing it first would leave an unfenced window before IssueExecutor records
    // the stage transition.
    await this.#o.setStatus(null);
    journal.clearCursor(run.input.issueId, run.epoch);
    return {
      kind: "advance", stageId: run.stage.id, nextStageId: next?.id ?? null, result: run.context.legacy ?? null,
      feedbackCycles: run.cursor.attempt - 1,
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
  }

  /** Runs one built-in check of the exit gate and waits for its manual approval; an outcome (or null, to run the stage again) ends this pass, "next" lets the next check run. */
  async #check(run: Run, task: CompiledTask, notes: string[]): Promise<StageOutcome | "next" | null> {
    const wasWaitingForApproval = run.cursor.list === "exit-gate" && run.cursor.taskInstanceId === task.id
      && run.cursor.state === "pending" && run.cursor.wakeAt === null;
    const step = await this.#runTask(run, task, "exit-gate");
    if (step.kind === "aborted") return { kind: "parked", stageId: run.stage.id, reason: "aborted", wakeAt: null };
    if (step.kind === "pending") return { kind: "parked", stageId: run.stage.id, reason: "pending", wakeAt: step.wakeAt };
    if (step.kind === "fail") return this.#route(run, task, "exit-gate", step);
    if (step.note) notes.push(step.note);
    const manual = this.#o.manualGate?.({
      issueId: run.input.issueId, stageId: run.stage.id, gateId: task.id, stageEpoch: run.epoch,
      attempt: run.cursor.attempt, configured: task.manual === true, task: task.task,
    });
    if (!manual?.required || manual.approved) return "next";
    const outcome = await this.#waitForApproval(run, "exit-gate", task.id, manual.message);
    if (!wasWaitingForApproval) {
      await this.#o.manualGateWaiting?.({
        issueId: run.input.issueId, stageId: run.stage.id, gateId: task.id, stageEpoch: run.epoch,
        attempt: run.cursor.attempt, task: task.task,
      });
    }
    return outcome;
  }

  /**
   * Evaluates every function gate of the exit list on the same state, at the first one, so one round reports all failures.
   * An outcome ends the execution, null lets the next check run.
   */
  async #functionGates(run: Run, tasks: readonly CompiledTask[], first: CompiledTask): Promise<StageOutcome | "next" | null> {
    const passedBefore = engineState(run.context).gatesPassed;
    // A wake-up of an attempt whose function gates passed (a check further down the list was waiting) does not evaluate them again.
    if (passedBefore?.stage === run.stage.id && passedBefore.epoch === run.epoch && passedBefore.attempt === run.cursor.attempt) return "next";
    if (run.input.signal?.aborted) return { kind: "parked", stageId: run.stage.id, reason: "aborted", wakeAt: null };
    const refused = await this.#evaluateGates(run, "exit-gate", tasks);
    if (refused !== "passed") return refused;
    engineState(run.context).gatesPassed = { stage: run.stage.id, epoch: run.epoch, attempt: run.cursor.attempt };
    this.#persist(run, first.id);
    return "next";
  }

  /**
   * Evaluates the function gates among `tasks`, all on the same state. Returns "passed" when every one
   * passed; otherwise what routing the failure gives (an outcome that ends the execution, or null to run the stage again). The failure messages of
   * all of them go into one report; the first failed entry in list order decides the route, except that
   * an error always stops the item as blocked.
   */
  async #evaluateGates(run: Run, list: "enter-gate" | "exit-gate", tasks: readonly CompiledTask[]): Promise<StageOutcome | "passed" | null> {
    const gates = tasks.filter((task) => task.gate !== undefined);
    const results: Array<{ task: CompiledTask; result: GateResult }> = [];
    for (const task of gates) {
      const call: GateCall = { issueId: run.input.issueId, stageId: run.stage.id, list, id: task.id, gate: task.gate!, with: task.with };
      const result: GateResult = this.#o.gates
        ? await this.#o.gates(call)
        : { kind: "error", message: "function gates are not available in this service" };
      results.push({ task, result });
    }
    const unmet = results.filter(({ result }) => result.kind !== "passed");
    if (unmet.length === 0) return "passed";
    const errored = unmet.some(({ result }) => result.kind === "error");
    const message = unmet
      .map(({ task, result }) => `${task.id} (${task.gate}) ${result.kind === "error" ? "errored" : "failed"}: ${result.message}`)
      .join("\n");
    const first = unmet[0]!.task;
    // The next agent gets the full message; the conversation gets the failures without task and gate ids.
    const plain = unmet.map(({ result }) => result.kind === "error" ? `The check could not run: ${result.message}` : result.message).join("\n");
    return this.#route(run, first, list, { kind: "fail", message, plain, gate: gateOf(first), ...(errored ? { route: { stop: "blocked" } as Route } : {}) });
  }

  async #waitForApproval(run: Run, list: List, taskId: string, message: string): Promise<StageOutcome> {
    const now = this.#o.clock().toISOString();
    await this.#save(run, {
      list, taskInstanceId: taskId, state: "pending", pendingSince: now, wakeAt: null, deadlineAt: null,
    });
    this.#persist(run, taskId);
    await this.#o.setStatus(message);
    return { kind: "parked", stageId: run.stage.id, reason: "pending", wakeAt: null };
  }

  /** Stores a finished task's outcome; the finding gate's outcome and its review round are stored together, so a decision is never without its round. */
  #settle(run: Run, list: List, definition: TaskDefinition, recordId: string, result: TaskResult): void {
    const { journal } = this.#o;
    const decides = list === "exit-gate" && definition.reviewDecision === true;
    if (result.status === "pass") journal.completeExecution(recordId, result, run.epoch, decides ? { blockers: [] } : undefined, result.reviewedHead);
    else if (result.status === "fail") {
      const blockers = (result.details as { blockers?: unknown } | null | undefined)?.blockers;
      journal.failExecution(recordId, result, run.epoch, decides ? { blockers: Array.isArray(blockers) ? blockers.map(String) : [] } : undefined);
    }
  }

  async #runTask(run: Run, task: CompiledTask, list: List): Promise<Step> {
    if (run.input.signal?.aborted) return { kind: "aborted" };
    const { journal, registry, clock } = this.#o;
    const { issueId, deps } = run.input;
    const definition = registry.require(task.task);
    await this.#moveTo(run, { list, taskInstanceId: task.id });
    this.#setRun(run, task.id);
    await this.#loadSnapshots(run, task);

    const planned = journal.planExecution({
      itemId: issueId, stage: run.stage.id, stageEpoch: run.epoch, attempt: run.cursor.attempt,
      list, taskInstanceId: task.id,
    });
    const { record } = planned;
    let result: TaskResult;
    if (list === "actions" && (record.state === "completed" || record.state === "failed")) {
      // Crashed after the journal write but before the cursor advanced: replay, never re-run.
      result = record.result as TaskResult;
    } else {
      const timeoutFail = (message: string): TaskResult => ({
        status: "fail",
        message: `${task.id} did not finish within ${formatDuration(task.wait.timeoutMs ?? 0)}: ${message}`,
      });
      const expired = (deadlineAt: string | null) => deadlineAt !== null && clock().getTime() >= Date.parse(deadlineAt);
      if (list === "actions" && record.state === "pending" && expired(record.deadlineAt)) {
        // An act past its deadline is not invoked again; it fails with its last pending message.
        result = timeoutFail((record.result as { message?: string } | null)?.message ?? "no progress");
      } else {
        const running = journal.markRunning(record.id, run.epoch);
        await this.#save(run, { state: "running" });
        try {
          result = await runTask(definition, {
            context: run.context, config: task.with, deps, issueId, journal,
            instance: { id: task.id, stage: run.stage.id, idempotencyKey: record.idempotencyKey, resumed: planned.resumed },
          });
        } catch (error) {
          if (!(error instanceof RepositoryPausedError)) throw error;
          result = pending(error.message, { after: 60_000 });
        }
        if (result.status === "pending" && result.approval && list === "exit-gate") {
          // A person's receipt for exactly this head ends the wait; a receipt for another head never does.
          const receipt = this.#o.manualGate?.({
            issueId, stageId: run.stage.id, gateId: task.id, stageEpoch: run.epoch, attempt: run.cursor.attempt,
            configured: true, task: task.task, headSha: result.approval.headSha,
          });
          if (receipt?.approved) result = pass();
        }
        if (result.status === "pending" && !result.approval && expired(running.deadlineAt)) result = timeoutFail(result.message);
      }
      this.#settle(run, list, definition, record.id, result);
    }

    if (result.status === "pass") {
      if (list === "actions") {
        captureOutput(run.context, task, result.output);
        markStale(run.context, task.invalidates);
      }
      if (definition.checkpoint?.scope === "task") {
        recordCheckpoint(run.context, definition, task.id, clock().toISOString());
      }
      this.#persist(run, task.id);
      if (list === "actions") {
        const tasks = run.stage.actions;
        const next = tasks[tasks.findIndex((t) => t.id === task.id) + 1];
        await this.#moveTo(run, { list: next ? "actions" : "exit-gate", taskInstanceId: next?.id ?? null });
      }
      return passStep(list, result.output);
    }
    if (result.status === "fail") {
      // A failing act may still have produced the envelope its outcome reports.
      const produced = (result.details as { legacy?: unknown } | null | undefined)?.legacy;
      if (list === "actions" && produced !== undefined) {
        captureOutput(run.context, task, produced);
        this.#persist(run, task.id);
      }
      return { kind: "fail", message: result.message, details: result.details, route: result.route, cause: result.cause, gate: gateOf(task), facts: result.facts };
    }
    if (result.approval) {
      // Waiting for a person has no wake time and no deadline: the receipt's event wakes the item.
      const waiting = journal.markPending(record.id, { wakeAt: null, deadlineAt: null, message: result.message, approval: result.approval }, run.epoch);
      await this.#save(run, { state: "pending", pendingSince: waiting.pendingSince, wakeAt: null, deadlineAt: null });
      this.#persist(run, task.id);
      await this.#o.setStatus(result.message);
      return { kind: "pending", wakeAt: null };
    }
    const now = clock().getTime();
    // A task that names the events it waits for sleeps until one of them, at most until its fallback.
    const after = validAfter(result.after);
    const fallback = result.waitFor ? this.#o.fallbackMs?.(result.waitFor.kind) ?? null : null;
    const delay = fallback !== null ? Math.min(after ?? Number.POSITIVE_INFINITY, fallback) : (after ?? task.wait.pollMs);
    const wakeAt = new Date(now + delay).toISOString();
    const deadlineAt = task.wait.timeoutMs === null || result.unlimited ? null : new Date(now + task.wait.timeoutMs).toISOString();
    const pendingRecord = journal.markPending(record.id, { wakeAt, deadlineAt, message: result.message, waitFor: result.waitFor ?? null }, run.epoch);
    await this.#save(run, {
      state: "pending", pendingSince: pendingRecord.pendingSince, wakeAt, deadlineAt: pendingRecord.deadlineAt,
    });
    // A parked stage must carry its context (and the config hash it started under) across a restart.
    this.#persist(run, task.id);
    await this.#o.setStatus(result.message);
    return { kind: "pending", wakeAt };
  }

  async #route(
    run: Run,
    task: CompiledTask,
    list: List | "enter-gate",
    failure: Extract<Step, { kind: "fail" }>,
  ): Promise<StageOutcome | null> {
    const { journal, settings } = this.#o;
    const { stage, cursor } = run;
    const route = resolveRoute(failure.route, task.onFail, list, this.#o.registry.get(task.task)?.defaultOnFail);
    const name = (id: string) => this.#o.stageName?.(id) ?? displayName(id);
    const where = `${name(stage.id)} check failed`;
    const said = failure.plain ?? failure.message;
    const finish = async (outcome: StageOutcome, note: string): Promise<StageOutcome> => {
      journal.clearCursor(run.input.issueId, run.epoch);
      await this.#o.setStatus(null);
      await this.#o.notify(note);
      return outcome;
    };
    const { requiredFixes, evidence } = detailLists(failure.details);
    const result = run.context.legacy ?? null;
    const retryTargetStage = task.task === "ci.passed" &&
      failure.route !== undefined && "stop" in failure.route &&
      task.onFail !== null && "return" in task.onFail && task.onFail.return !== stage.id
      ? task.onFail.return
      : null;
    const retry = retryTargetStage === null ? null : {
      targetStage: retryTargetStage,
      feedback: {
        from: { stage: stage.id, taskInstanceId: task.id },
        message: failure.message,
        ...(failure.details === undefined ? {} : { details: failure.details }),
      } satisfies Feedback,
    };
    const stop = (state: string, reason: string, note: string, cause?: StopCause, facts?: StopFacts) => {
      // A human unblock after a stop starts with a fresh loop budget.
      resetReturns(engineState(run.context));
      this.#persist(run, task.id);
      return finish(
        {
          kind: "stopped", stageId: stage.id, state, reason, requiredFixes, feedbackCycles: cursor.attempt - 1, result, cause: stopCause(cause, failure, task),
          ...(facts ?? failure.facts ? { facts: (facts ?? failure.facts)! } : {}),
          ...(retry === null ? {} : { retryTargetStage: retry.targetStage, retryFeedback: retry.feedback }),
        },
        note,
      );
    };

    if ("retry" in route) {
      if (cursor.attempt <= stage.retries) {
        const feedback: Feedback = { from: { stage: stage.id, taskInstanceId: task.id }, message: failure.message };
        if (failure.details !== undefined) feedback.details = failure.details;
        run.cursor = {
          ...cursor, attempt: cursor.attempt + 1, list: "actions", taskInstanceId: null, state: "planned",
          feedback, pendingSince: null, wakeAt: null, deadlineAt: null,
        };
        journal.saveCursor(run.cursor, run.epoch);
        await this.#o.setStatus(null);
        await this.#o.notify(`${where} (attempt ${cursor.attempt} of ${stage.retries + 1}), retrying: ${said}`);
        return null;
      }
      return stop("blocked", failure.message, `${where} and retries are exhausted, stopping as blocked: ${said}`);
    }
    if ("stop" in route) return stop(route.stop, failure.message, `${where}, stopping as ${route.stop}: ${said}`);

    if (cursor.returns >= settings.maxReturns) {
      const reason = `Return loop guard tripped: ${returnsSummary(engineState(run.context), cursor.returns)} (maxReturns ${settings.maxReturns}); last failure: ${failure.message}`;
      return stop("blocked", reason, `${where}; ${reason}`, "Return limit", { kind: "return-limit", maxReturns: settings.maxReturns, lastFailure: failure.message });
    }
    recordReturn(engineState(run.context), stage.id, cursor.returns);
    this.#persist(run, task.id);
    return finish(
      {
        kind: "correction", stageId: stage.id, targetStageId: route.return, reason: failure.message,
        requiredFixes, evidence, result, gate: returnGate(failure, task),
      },
      `${where}, returning to ${name(route.return)}: ${said}`,
    );
  }

  async #loadSnapshots(run: Run, task: CompiledTask): Promise<void> {
    const keys = keysToLoad(run.context, task);
    for (const key of keys) {
      const loader = this.#o.registry.loaderFor(key);
      if (!loader) throw new Error(`No loader registered for ${key}`);
      const result = await runTask(loader, {
        context: run.context, config: {}, deps: run.input.deps,
        instance: { id: loader.name, stage: run.stage.id, idempotencyKey: "", resumed: false },
      });
      if (result.status !== "pass") throw new Error(`Load ${loader.name} did not pass: ${result.status}`);
      (run.context as unknown as Record<string, unknown>)[key] = result.output;
      markLoaded(run.context, key);
    }
    if (keys.length > 0) this.#persist(run, task.id);
  }

  #setRun(run: Run, taskInstanceId: string): void {
    run.context.run = {
      stage: run.stage.id, stageEpoch: run.epoch, attempt: run.cursor.attempt,
      maxAttempts: run.stage.retries + 1, taskInstanceId, enteredAt: run.enteredAt,
      feedback: this.#feedback(run),
    };
  }

  /** The cursor's feedback, marked when its source check is repaired by the stage's actions (also for feedback saved earlier). */
  #feedback(run: Run): Feedback | null {
    const feedback = run.cursor.feedback;
    if (!feedback || feedback.from.stage !== run.stage.id) return feedback;
    const source = [...run.stage.actions, ...run.stage.exitGate].find((task) => task.id === feedback.from.taskInstanceId);
    return source && this.#o.registry.get(source.task)?.repairedByActions ? { ...feedback, repairedByActions: true } : feedback;
  }

  #persist(run: Run, taskInstanceId: string): void {
    this.#o.journal.saveContext(run.input.issueId, run.context, {
      stage: run.stage.id, taskInstanceId, expectedEpoch: run.epoch,
    });
  }

  /** Points the cursor at a task (or list boundary) in a fresh `planned` state. */
  async #moveTo(run: Run, to: { list: List; taskInstanceId: string | null }): Promise<void> {
    if (run.cursor.list === to.list && run.cursor.taskInstanceId === to.taskInstanceId) return;
    await this.#save(run, { ...to, state: "planned", pendingSince: null, wakeAt: null, deadlineAt: null });
  }

  async #save(run: Run, patch: Partial<StageCursor>): Promise<void> {
    run.cursor = { ...run.cursor, ...patch };
    this.#o.journal.saveCursor(run.cursor, run.epoch);
  }
}
