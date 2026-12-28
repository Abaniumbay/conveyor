import { environmentWait } from "../../src/tasks/environment-wait";
import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import path from "node:path";

import { Scheduler, type RunningStage } from "../../src/app/scheduler";
import { ConveyorStore } from "../../src/db/store";
import type { SchedulerCandidate } from "../../src/core/scheduler";
import { compileRepositories } from "../../src/tasks/plan";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { recordTimerDelays } from "../support/wait";
import { itemWorld, type ItemWorld } from "../support/item-world";
import { finishedIdsRead, plansOf, recordStatements, rowsRead, seedFinishedHistory, unindexedScans } from "../support/finished-history";

let opened: { world: ItemWorld; scheduler: Scheduler } | null = null;
afterEach(async () => {
  jest.useRealTimers();
  setSystemTime();
  opened?.scheduler.close();
  await opened?.world.close();
  opened = null;
});

async function setup(options: { runners?: number; onWorkers?: ReadonlySet<string>; extra?: (root: string) => Record<string, unknown> } = {}) {
  const world = await itemWorld(options.extra);
  if (options.runners !== undefined) {
    world.config.settings.runners = options.runners;
    for (const pipeline of Object.values(world.config.pipelines)) for (const stage of pipeline.stages) stage.concurrency = options.runners;
    for (const repository of Object.values(world.config.repositories)) repository.concurrency = options.runners;
  }
  const running = new Map<string, RunningStage>();
  const state = { draining: false, shuttingDown: false, unready: new Set<string>() };
  const calls = { launched: [] as string[], refreshed: [] as string[][], passes: 0, timers: 0 };
  const hooks: { duringPass?: () => void } = {};
  const scheduler: Scheduler = new Scheduler({
    config: world.config,
    store: world.store,
    running: () => running,
    shuttingDown: () => state.shuttingDown,
    draining: () => state.draining,
    repositoryReady: (repositoryId) => !state.unready.has(repositoryId),
    isLightweightStage: () => false,
    isSkippedStage: () => false,
    isGateOnlyExecution: () => false, isRemoteExecution: () => false, itemsOnWorkers: () => options.onWorkers ?? new Set(),
    hasResumableQuestionExecution: () => false,
    childCreationRetryQueued: () => false,
    schedulePass: () => { calls.passes += 1; scheduler.schedule(); },
    launch: (issue, candidate: SchedulerCandidate) => {
      calls.launched.push(issue.id);
      running.set(issue.id, { repositoryId: issue.repositoryId, stageId: candidate.stageId, lightweight: false, gateOnly: false });
    },
    refreshStatusComments: (issueIds) => { calls.refreshed.push([...issueIds]); hooks.duringPass?.(); },
    timerFired: () => { calls.timers += 1; },
  });
  opened = { world, scheduler };
  /** An enrolled item queued and ready at the implementation stage. */
  const ready = (number: number) => {
    world.items.add(number, ["conveyor", "conveyor:implementation"]);
    const id = world.seed(number, { stage: "implementation", state: "active" });
    world.store.setQueueRank(id, world.store.nextQueueRank());
    world.store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
    return id;
  };
  /** Parks the item's current execution, due at `wakeAt` (null: only an event wakes it), on an exit gate. */
  const park = (issueId: string, wakeAt: string | null) => {
    const journal = world.store.executions();
    const epoch = journal.stageEpoch(issueId);
    journal.saveCursor({
      issueId, stage: "implementation", stageEpoch: epoch, attempt: 1, returns: 0, list: "exit-gate",
      taskInstanceId: "review", state: "pending", feedback: null, pendingSince: new Date().toISOString(), wakeAt, deadlineAt: null,
    }, epoch);
  };
  return { world, scheduler, running, state, calls, hooks, ready, park };
}

describe("a scheduling pass", () => {
  test("starts ready items in queue order up to the limits and refreshes the rest's status", async () => {
    const { world, scheduler, calls, ready } = await setup();
    const first = ready(1);
    const second = ready(2);
    scheduler.schedule();
    expect(calls.launched).toEqual([first]);
    expect(calls.refreshed).toEqual([[first, second]]);
    expect(world.store.events().read({ type: "scheduler.decided" }).map((event) => event.payload)).toEqual([{ started: 1, waiting: 1, running: 0 }]);
  });

  test("a run whose step is on a worker takes none of this host's runners", async () => {
    for (const [onWorkers, launched] of [[new Set(["holder"]), 1], [new Set<string>(), 0]] as const) {
      const { world, scheduler, running, calls, ready } = await setup({ runners: 1, onWorkers });
      for (const repository of Object.values(world.config.repositories)) repository.concurrency = 2;
      for (const pipeline of Object.values(world.config.pipelines)) for (const stage of pipeline.stages) stage.concurrency = 2;
      running.set("holder", { repositoryId: Object.keys(world.config.repositories)[0]!, stageId: "implementation", lightweight: false, gateOnly: false });
      ready(1);
      scheduler.schedule();
      expect(calls.launched).toHaveLength(launched);
      scheduler.close();
      await world.close();
      opened = null;
    }
  });

  test("records a decision only when it changed", async () => {
    const { world, scheduler, ready } = await setup();
    ready(1);
    ready(2);
    scheduler.schedule();
    scheduler.schedule();
    scheduler.schedule();
    expect(world.store.events().read({ type: "scheduler.decided" }).map((event) => event.payload)).toEqual([
      { started: 1, waiting: 1, running: 0 },
      { started: 0, waiting: 1, running: 1 },
    ]);
  });

  test("starts nothing while draining or shutting down", async () => {
    const { scheduler, state, calls, ready } = await setup();
    ready(1);
    state.draining = true;
    scheduler.schedule();
    state.draining = false;
    state.shuttingDown = true;
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    expect(calls.refreshed).toEqual([]);
  });

  test("starts nothing in a paused repository or one that is not ready", async () => {
    const { world, scheduler, state, calls, ready } = await setup();
    ready(1);
    state.unready.add("repo");
    scheduler.schedule();
    state.unready.clear();
    world.store.pauseRepository("repo", "maintainer", null);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
  });

  test("a retry-ready item becomes ready as it starts", async () => {
    const { world, scheduler, calls, ready } = await setup();
    const id = ready(1);
    world.store.setStageState({ issueId: id, stageId: "implementation", status: "retry-ready", feedbackCycle: 0, configHash: world.config.hash });
    scheduler.schedule();
    expect(calls.launched).toEqual([id]);
    expect(world.store.getStageState(id)?.status).toBe("ready");
  });
});

describe("wake-ups", () => {
  test("a parked item waits for its wake-up time", async () => {
    const { scheduler, calls, ready, park } = await setup();
    const id = ready(1);
    park(id, new Date(Date.now() + 60_000).toISOString());
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    park(id, new Date(Date.now() - 1_000).toISOString());
    scheduler.schedule();
    expect(calls.launched).toEqual([id]);
  });

  test("a gate parked without a wake-up time starts only once an event wakes it, and the run says why", async () => {
    const { scheduler, calls, ready, park } = await setup();
    const id = ready(1);
    park(id, null);
    expect(scheduler.candidates().find((candidate) => candidate.id === id)?.eligible).toBe(false);
    expect(scheduler.wakeParked(id)).toBe(true);
    scheduler.schedule();
    expect(calls.launched).toEqual([id]);
    expect(scheduler.callSource(id)).toBe("wait");
    expect(scheduler.callSource(id)).toBe("fallback");
  });

  test("a parked item of a paused repository is not woken", async () => {
    const { world, scheduler, ready, park } = await setup();
    const id = ready(1);
    park(id, null);
    world.store.pauseRepository("repo", "maintainer", null);
    expect(scheduler.wakeParked(id)).toBe(false);
  });

  test("a run with no parked step is stage work", async () => {
    const { scheduler, ready } = await setup();
    expect(scheduler.callSource(ready(1))).toBe("stage");
  });

  /** The wake timer and the clock are the test's: the scheduler's timer fires when the test moves the clock. */
  const T0 = Date.parse("2030-01-01T00:00:00.000Z");
  const control = () => { jest.useFakeTimers(); setSystemTime(T0); };
  const WAKE_MARGIN_MS = 50;

  test("a pass launches nothing while the earliest wake-up is in the future", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    park(ready(1), new Date(T0 + 60_000).toISOString());
    scheduler.schedule();
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    jest.advanceTimersByTime(59_000);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
  });

  test("the wake timer runs a pass once the clock reaches the earliest wake-up", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    const id = ready(1);
    park(id, new Date(T0 + 60_000).toISOString());
    scheduler.schedule();
    jest.advanceTimersByTime(60_000 + WAKE_MARGIN_MS);
    expect(calls.timers).toBe(1);
    expect(calls.launched).toEqual([id]);
  });

  test("an item that comes due while the pass runs is woken by the timer, not left for a later pass", async () => {
    const { scheduler, calls, hooks, ready, park } = await setup();
    control();
    const id = ready(1);
    const due = T0 + 300;
    park(id, new Date(due).toISOString());
    // The first pass looks at the item before it is due and ends after it is.
    hooks.duringPass = () => setSystemTime(due);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    jest.advanceTimersByTime(WAKE_MARGIN_MS);
    expect(calls).toMatchObject({ launched: [id], timers: 1 });
  });

  test("closing stops the wake timer", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    park(ready(1), new Date(T0 + 60_000).toISOString());
    scheduler.schedule();
    scheduler.close();
    jest.advanceTimersByTime(61_000);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
  });

  /** The longest delay the timer API takes; a longer one overflows and fires after 1 ms. */
  const MAX_DELAY_MS = 2_147_483_647;
  /** Records every delay given to the test's timers; the real function is back after each test. */
  const delaysGiven = (): number[] => {
    const recording = recordTimerDelays();
    restoreTimers = recording.restore;
    return recording.delays;
  };
  let restoreTimers = () => {};
  afterEach(() => { restoreTimers(); restoreTimers = () => {}; });

  test("a wake-up further away than the timer limit does not fire early, and no delay beyond the limit is given", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    const due = T0 + MAX_DELAY_MS + 1_000;
    park(ready(1), new Date(due).toISOString());
    const delays = delaysGiven();
    scheduler.schedule();
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    jest.advanceTimersByTime(MAX_DELAY_MS);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    jest.advanceTimersByTime(1_000 - 1);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    expect(delays.length).toBeGreaterThan(0);
    expect(Math.max(...delays)).toBeLessThanOrEqual(MAX_DELAY_MS);
  });

  test("a wake-up in 2099 does not fire within 30 days and no delay beyond the limit is given", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    park(ready(1), "2099-09-29T03:12:00Z");
    const delays = delaysGiven();
    scheduler.schedule();
    jest.advanceTimersByTime(30 * 24 * 3_600_000);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    expect(Math.max(...delays)).toBeLessThanOrEqual(MAX_DELAY_MS);
  });

  test("a wake-up exactly at the timer limit does not fire early", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    park(ready(1), new Date(T0 + MAX_DELAY_MS).toISOString());
    const delays = delaysGiven();
    scheduler.schedule();
    jest.advanceTimersByTime(MAX_DELAY_MS - 1);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    expect(Math.max(...delays)).toBeLessThanOrEqual(MAX_DELAY_MS);
  });

  test("a wake-up further away than the timer limit runs a pass, once, when the clock reaches it", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    const id = ready(1);
    park(id, new Date(T0 + MAX_DELAY_MS + 1_000).toISOString());
    scheduler.schedule();
    jest.advanceTimersByTime(MAX_DELAY_MS);
    expect(calls.timers).toBe(0);
    jest.advanceTimersByTime(1_000 + WAKE_MARGIN_MS);
    expect(calls).toMatchObject({ launched: [id], timers: 1 });
    jest.advanceTimersByTime(60_000);
    expect(calls.timers).toBe(1);
  });

  test("a wake-up more than two timer limits away runs a pass only when the clock reaches it", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    const id = ready(1);
    park(id, new Date(T0 + 2 * MAX_DELAY_MS + 5_000).toISOString());
    scheduler.schedule();
    jest.advanceTimersByTime(MAX_DELAY_MS);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    jest.advanceTimersByTime(MAX_DELAY_MS);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
    jest.advanceTimersByTime(5_000 + WAKE_MARGIN_MS);
    expect(calls).toMatchObject({ launched: [id], timers: 1 });
  });

  test("closing while a wake-up beyond the timer limit is armed leaves no timer that fires later", async () => {
    const { scheduler, calls, ready, park } = await setup();
    control();
    park(ready(1), new Date(T0 + MAX_DELAY_MS + 1_000).toISOString());
    scheduler.schedule();
    scheduler.close();
    jest.advanceTimersByTime(61_000);
    jest.advanceTimersByTime(MAX_DELAY_MS);
    expect(calls).toMatchObject({ launched: [], timers: 0 });
  });

  test("requests within one burst run one pass", async () => {
    const { scheduler, calls } = await setup();
    scheduler.requestSchedule();
    scheduler.requestSchedule();
    scheduler.requestSchedule();
    await Promise.resolve();
    expect(calls.passes).toBe(1);
    scheduler.flushSchedule();
    expect(calls.passes).toBe(1);
  });
});

describe("live status", () => {
  test("a queued item names the busy slots and their holders", async () => {
    const { world, scheduler, running, ready } = await setup();
    const holder = ready(2);
    running.set(holder, { repositoryId: "repo", stageId: "implementation", lightweight: false, gateOnly: false });
    const id = ready(1);
    expect(scheduler.liveIssueStatus(id)).toEqual({
      kind: "queued",
      reason: "global runner slots 1/1 busy: #2; implementation slots 1/1 busy: #2; repo slots 1/1 busy: #2",
      since: world.store.getStageState(id)!.updatedAt,
      nextCheckAt: null,
      deadline: null,
    });
    expect(scheduler.itemNow(id)).toMatchObject({ stage: "implementation", state: "queued", reason: expect.stringContaining("busy: #2") });
  });

  test("an item waits for its unfinished dependencies", async () => {
    const { world, scheduler, ready } = await setup();
    const blocker = ready(2);
    const id = ready(1);
    world.store.replaceRelationships(id, null, [blocker]);
    expect(scheduler.liveStatusReader()(world.store.getIssue(id)!)).toMatchObject({ kind: "waiting", reason: "Waiting for dependencies: #2" });
  });

  test("a parked item shows its pending message until its wake-up", async () => {
    const { scheduler, ready, park } = await setup();
    const id = ready(1);
    const wakeAt = new Date(Date.now() + 60_000).toISOString();
    park(id, wakeAt);
    expect(scheduler.liveIssueStatus(id)).toMatchObject({ kind: "waiting", nextCheckAt: wakeAt });
    expect(scheduler.liveIssueStatus("missing")).toBeNull();
    expect(scheduler.itemNow("missing")).toBeNull();
  });

  test("AC-35.1 AC-35.2 AC-36.2 an item waiting for its environment names the failed prerequisite, follows its change and records no stop", async () => {
    const { world, scheduler, ready } = await setup();
    const id = ready(1);
    const checks = world.store.environmentChecks();
    const check = (prerequisite: string, detail: string) => checks.record({
      repositoryId: "repo", environment: "script", workerId: "w1", fingerprint: "f", imageId: "", startedAt: new Date().toISOString(),
      result: "failed", prerequisites: [{ id: prerequisite, status: "failed", detail }],
    });
    /** What the task does when its environment has a confirmed failure: it parks the execution with the wait's message. */
    const park = () => {
      const wait = environmentWait(world.store, { repositoryId: "repo", issueId: id, needs: { environment: "script", services: [] } }) as { message: string } | null;
      const journal = world.store.executions();
      const epoch = journal.stageEpoch(id);
      const { record } = journal.planExecution({ itemId: id, stage: "implementation", stageEpoch: epoch, attempt: 1, list: "exit-gate", taskInstanceId: "check" });
      journal.markRunning(record.id, epoch);
      const wakeAt = new Date(Date.now() + 60_000).toISOString();
      journal.markPending(record.id, { wakeAt, deadlineAt: null, message: wait!.message }, epoch);
      journal.saveCursor({ issueId: id, stage: "implementation", stageEpoch: epoch, attempt: 1, returns: 0, list: "exit-gate", taskInstanceId: "check", state: "pending", feedback: null, pendingSince: new Date().toISOString(), wakeAt, deadlineAt: null }, epoch);
    };
    check("command:dart", "the command dart is missing");
    park();
    expect(scheduler.liveIssueStatus(id)).toMatchObject({ kind: "waiting", reason: "Waiting for the environment: the command dart is missing" });
    expect(scheduler.itemNow(id)).toMatchObject({ state: "waiting", reason: expect.stringContaining("dart") });
    // The failure changes: the status names the new one and no longer the old.
    checks.record({ repositoryId: "repo", environment: "script", workerId: "w1", fingerprint: "f", imageId: "", startedAt: new Date().toISOString(), result: "healthy", prerequisites: [{ id: "command:dart", status: "passed", detail: "ok" }] });
    check("host:registry.example.com", "the host registry.example.com is unreachable");
    park();
    const reason = scheduler.itemNow(id)!.reason!;
    expect(reason).toContain("registry.example.com");
    expect(reason).not.toContain("dart");
    // Waiting is no stop: no stop event, and the item stays active.
    expect(world.store.events().read({}).filter((event) => /stop/i.test(event.type)).map((event) => event.type)).toEqual([]);
    expect(world.store.getIssue(id)?.projectedState).not.toBe("blocked");
  });

  test("a stopped item shows its stop", async () => {
    const { world, scheduler } = await setup();
    world.items.add(1, ["conveyor", "conveyor:implementation", "conveyor:blocked"]);
    const id = world.seed(1, { stage: "implementation", state: "blocked" });
    expect(scheduler.itemNow(id)).toMatchObject({ stage: "implementation", state: "stopped" });
  });
});

/** Records an execution of a step at a stage, left in `state`, as the stage executor does. */
function recordStep(world: ItemWorld, issueId: string, options: { stage?: string; step?: string; state?: "planned" | "running" | "pending" | "failed" | "completed" } = {}) {
  const { stage = "implementation", step = "dependencies", state = "completed" } = options;
  const journal = world.store.executions();
  const epoch = journal.stageEpoch(issueId);
  const { record } = journal.planExecution({ itemId: issueId, stage, stageEpoch: epoch, attempt: 1, list: "exit-gate", taskInstanceId: step });
  if (state === "planned") return;
  journal.markRunning(record.id, epoch);
  if (state === "pending") journal.markPending(record.id, { wakeAt: null, deadlineAt: null, message: "Waiting for dependencies" }, epoch);
  if (state === "failed") journal.failExecution(record.id, { status: "fail", message: "failed" }, epoch);
  if (state === "completed") journal.completeExecution(record.id, { status: "pass" }, epoch);
}

/** Records a move between stages, left in `status`. */
function recordMove(world: ItemWorld, issueId: string, fromStage: string, toStage: string, status: "pending" | "failed" | "completed" = "completed") {
  const id = `${issueId}:${fromStage}>${toStage}`;
  world.store.beginStageTransition({
    id, issueId, fromStage, toStage, kind: "advance", sourceMutationId: null,
    detail: { reason: `Completed ${fromStage}`, requiredFixes: [], resultStatus: null, actor: null },
  });
  if (status === "completed") world.store.completeStageTransition(id);
  if (status === "failed") world.store.failStageTransition(id);
}

describe("an ancestor's unmet dependencies hold back its descendants", () => {
  /** A child queued under `parent` with no dependencies of its own; the parent is a roll-up, so it never starts itself. */
  async function family() {
    const context = await setup({ runners: 10 });
    context.world.items.add(10, ["conveyor", "conveyor:implementation"]);
    const blocker = context.world.seed(10, { stage: "implementation", state: "active" });
    const parent = context.ready(1);
    const leaf = context.ready(4);
    const child = context.ready(2);
    context.world.store.replaceRelationships(parent, null, [blocker]);
    context.world.store.replaceRelationships(leaf, { parentId: parent, siblingOrder: null }, []);
    context.world.store.replaceRelationships(child, { parentId: parent, siblingOrder: null }, []);
    const grandchild = context.ready(3);
    context.world.store.replaceRelationships(grandchild, { parentId: child, siblingOrder: null }, []);
    const close = (id: string) => context.world.store.upsertIssue({ ...context.world.store.getIssue(id)!, sourceState: "closed" });
    const candidate = (id: string) => context.scheduler.candidates().find((entry) => entry.id === id)!;
    return { ...context, blocker, parent, leaf, child, grandchild, close, candidate };
  }

  test("a child of a parent with an open dependency is not selected, and starts once it closes", async () => {
    const { scheduler, calls, blocker, leaf, close, candidate } = await family();
    expect(candidate(leaf).dependenciesSatisfied).toBe(false);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    close(blocker);
    expect(candidate(leaf).dependenciesSatisfied).toBe(true);
    scheduler.schedule();
    expect(calls.launched).toContain(leaf);
  });

  test("a child is released when the parent's dependency is marked done", async () => {
    const { blocker, leaf, candidate, world } = await family();
    expect(candidate(leaf).dependenciesSatisfied).toBe(false);
    world.store.setIssueProjection(blocker, { stage: "implementation", state: "done", warning: null });
    expect(candidate(leaf).dependenciesSatisfied).toBe(true);
  });

  test("AC-4.2 a grandchild waits for a dependency of its parent and of its grandparent, each released on its own", async () => {
    const { world, scheduler, calls, ready, child, grandchild, blocker, close } = await family();
    const own = ready(20);
    world.store.replaceRelationships(child, { parentId: world.store.getIssue(child)!.parentId!, siblingOrder: null }, [own]);
    // The nearest waiting ancestor is named: the parent, not the grandparent.
    expect(scheduler.status(world.store.getIssue(grandchild)!)?.reason).toBe("Waiting: parent #2 is blocked by #20");
    scheduler.schedule();
    expect(calls.launched).not.toContain(grandchild);
    close(own);
    // The grandparent's dependency still holds it back.
    scheduler.schedule();
    expect(calls.launched).not.toContain(grandchild);
    expect(scheduler.status(world.store.getIssue(grandchild)!)?.reason).toBe("Waiting: ancestor #1 is blocked by #10");
    close(blocker);
    scheduler.schedule();
    expect(calls.launched).toContain(grandchild);
  });

  test("AC-4.1 a grandchild waits for a dependency of its grandparent and starts once it is met", async () => {
    const { grandchild, child, leaf, blocker, close, scheduler, calls, world } = await family();
    expect(world.store.listDependencies(child)).toEqual([]);
    scheduler.schedule();
    expect(calls.launched).not.toContain(grandchild);
    expect(calls.launched).not.toContain(leaf);
    close(blocker);
    scheduler.schedule();
    expect(calls.launched).toContain(grandchild);
  });

  test("a dependency added to the parent after the child exists applies at the next pass", async () => {
    const { world, scheduler, calls, parent, leaf, blocker, close, candidate } = await family();
    close(blocker);
    expect(candidate(leaf).dependenciesSatisfied).toBe(true);
    world.items.add(30, ["conveyor", "conveyor:implementation"]);
    const later = world.seed(30, { stage: "implementation", state: "active" });
    world.store.replaceRelationships(parent, null, [blocker, later]);
    scheduler.schedule();
    expect(calls.launched).not.toContain(leaf);
    expect(scheduler.status(world.store.getIssue(leaf)!)?.reason).toBe("Waiting: parent #1 is blocked by #30");
    close(later);
    scheduler.schedule();
    expect(calls.launched).toContain(leaf);
  });

  test("an item's own dependencies still hold it back and release it when met", async () => {
    const { world, scheduler, ready } = await setup();
    const blocker = ready(2);
    const id = ready(1);
    world.store.replaceRelationships(id, null, [blocker]);
    expect(scheduler.candidates().find((entry) => entry.id === id)!.dependenciesSatisfied).toBe(false);
    world.store.upsertIssue({ ...world.store.getIssue(blocker)!, sourceState: "closed" });
    expect(scheduler.candidates().find((entry) => entry.id === id)!.dependenciesSatisfied).toBe(true);
  });

  test("AC-6.1 the status line names the parent and lists every unmet blocker", async () => {
    const { world, scheduler, ready, parent, leaf, blocker } = await family();
    expect(scheduler.status(world.store.getIssue(leaf)!)).toMatchObject({ kind: "waiting", reason: "Waiting: parent #1 is blocked by #10" });
    const second = ready(30);
    world.store.replaceRelationships(parent, null, [blocker, second]);
    expect(scheduler.status(world.store.getIssue(leaf)!)?.reason).toBe("Waiting: parent #1 is blocked by #10, #30");
  });

  test("AC-6.2 a grandchild is held by the grandparent until a nearer ancestor has an unmet dependency", async () => {
    const { world, scheduler, ready, child, grandchild, parent, blocker } = await family();
    expect(scheduler.status(world.store.getIssue(grandchild)!)?.reason).toBe("Waiting: ancestor #1 is blocked by #10");
    world.store.replaceRelationships(child, { parentId: parent, siblingOrder: null }, [ready(20)]);
    expect(world.store.listDependencies(parent)).toEqual([blocker]);
    expect(scheduler.status(world.store.getIssue(grandchild)!)?.reason).toBe("Waiting: parent #2 is blocked by #20");
  });

  test("AC-3.4 a child's own dependency holds it independently of its parent", async () => {
    const { world, scheduler, calls, ready } = await setup({ runners: 10 });
    const parent = ready(1);
    const child = ready(2);
    const blocker = ready(3);
    world.store.replaceRelationships(child, { parentId: parent, siblingOrder: null }, [blocker]);
    scheduler.schedule();
    expect(calls.launched).not.toContain(child);
    world.store.upsertIssue({ ...world.store.getIssue(blocker)!, sourceState: "closed" });
    scheduler.schedule();
    expect(calls.launched).toContain(child);
  });

  test("AC-5.1 AC-5.3 a child blocked by its sibling starts after the sibling is done, behind an unmet parent dependency too", async () => {
    const { world, scheduler, calls, ready, parent, blocker, close } = await family();
    const first = ready(7);
    const second = ready(8);
    world.store.replaceRelationships(first, { parentId: parent, siblingOrder: 1 }, []);
    world.store.replaceRelationships(second, { parentId: parent, siblingOrder: 2 }, [first]);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    close(blocker);
    scheduler.schedule();
    expect(calls.launched).toContain(first);
    expect(calls.launched).not.toContain(second);
    expect(scheduler.status(world.store.getIssue(second)!)?.reason).toBe("Waiting for dependencies: #7");
    world.store.setIssueProjection(first, { stage: "implementation", state: "done", warning: null });
    scheduler.schedule();
    expect(calls.launched).toContain(second);
  });

  test("AC-4.3 a parent-link cycle in stored data does not hang selection", async () => {
    const { world, scheduler, ready } = await setup();
    const a = ready(1);
    const b = ready(2);
    world.store.upsertIssue({ ...world.store.getIssue(a)!, parentId: b });
    world.store.upsertIssue({ ...world.store.getIssue(b)!, parentId: a });
    expect(() => scheduler.schedule()).not.toThrow();
  });

  test("a parent link recorded without a plan or tool applies the same way", async () => {
    // A sub-issue added on GitHub reaches the store as the issue's parent link and nothing else.
    const { world, ready, scheduler, parent } = await family();
    const added = ready(5);
    world.store.upsertIssue({ ...world.store.getIssue(added)!, parentId: parent });
    expect(scheduler.candidates().find((entry) => entry.id === added)!.dependenciesSatisfied).toBe(false);
  });

  test("admission leaves an item waiting, not stopped, when the parent's dependency is unmet", async () => {
    const { world, scheduler, calls, ready, parent } = await family();
    const racing = ready(6);
    // The parent link lands after the candidates are built: the recheck at admission still holds the item.
    const original = world.store.listChildren.bind(world.store);
    let linked = false;
    world.store.listChildren = (id: string) => {
      if (!linked && id === racing) {
        linked = true;
        world.store.upsertIssue({ ...world.store.getIssue(racing)!, parentId: parent });
      }
      return original(id);
    };
    scheduler.schedule();
    expect(calls.launched).not.toContain(racing);
    expect(world.store.getIssue(racing)!.projectedState).toBe("active");
    expect(world.store.getStageState(racing)?.status).toBe("ready");
  });
});

describe("dependencies released at a configured stage", () => {
  const native = (id: string, gate: Array<Record<string, unknown>> = [{ id: "criteria", task: "item.criteriaDefined" }]) => ({ id, actions: [], "exit-gate": gate, concurrency: 3 });
  const extra = (after?: string) => (root: string) => ({
    pipelines: {
      default: {
        stages: [
          native("implementation", [{ id: "dependencies", task: "item.dependenciesMet", ...(after ? { with: { after } } : {}) }]),
          native("review"), native("merge"), native("verify"),
        ],
      },
      other: { stages: [native("plan"), native("build"), native("ship")] },
    },
    repositories: {
      repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default", concurrency: 3 },
      elsewhere: { source: "github", address: "owner/other", folder: root, pipeline: "other" },
    },
  });
  const blockerAt = (world: Awaited<ReturnType<typeof setup>>["world"], number: number, stage: string | null, repositoryId = "repo") => {
    if (repositoryId !== "repo") world.store.upsertRepository({ id: repositoryId, configName: repositoryId, source: "github", address: "owner/other", folder: world.root, configHash: world.config.hash });
    world.store.upsertIssue({
      id: `issue-${number}`, repositoryId, sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: `Issue ${number}`, body: "",
      sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z",
    });
    world.store.setIssueProjection(`issue-${number}`, { stage, state: "active", warning: null });
    return `issue-${number}`;
  };
  const satisfied = (scheduler: Scheduler, id: string) => scheduler.candidates().find((candidate) => candidate.id === id)!.dependenciesSatisfied;

  test("AC-7.1 starts a dependent whose blocker is past the threshold", async () => {
    const { world, scheduler, calls, ready } = await setup({ extra: extra("merge") });
    const id = ready(1);
    world.store.replaceRelationships(id, null, [blockerAt(world, 2, "verify")]);
    expect(satisfied(scheduler, id)).toBe(true);
    scheduler.schedule();
    expect(calls.launched).toEqual([id]);
    expect(scheduler.liveStatusReader()(world.store.getIssue(id)!)?.reason ?? "").not.toContain("Waiting for dependencies");
  });

  test("AC-7.2 holds a dependent whose blocker is at or before the threshold and says so", async () => {
    const { world, scheduler, calls, ready } = await setup({ extra: extra("merge") });
    const id = ready(1);
    world.store.replaceRelationships(id, null, [blockerAt(world, 2, "merge")]);
    expect(satisfied(scheduler, id)).toBe(false);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    expect(scheduler.liveStatusReader()(world.store.getIssue(id)!)).toMatchObject({ kind: "waiting", reason: "Waiting for dependencies: #2" });
    world.store.setIssueProjection("issue-2", { stage: "implementation", state: "active", warning: null });
    expect(satisfied(scheduler, id)).toBe(false);
  });

  test("AC-7.3 without after a blocker waits for closed or done whatever its stage", async () => {
    const { world, scheduler, ready } = await setup({ extra: extra() });
    const id = ready(1);
    const blocker = blockerAt(world, 2, "verify");
    world.store.replaceRelationships(id, null, [blocker]);
    expect(satisfied(scheduler, id)).toBe(false);
    world.store.setIssueProjection(blocker, { stage: "verify", state: "done", warning: null });
    expect(satisfied(scheduler, id)).toBe(true);
    world.store.setIssueProjection(blocker, { stage: "verify", state: "active", warning: null });
    world.store.upsertIssue({ ...world.store.getIssue(blocker)!, sourceState: "closed" });
    expect(satisfied(scheduler, id)).toBe(true);
  });

  test("AC-7.4 the admission recheck and an ancestor's dependency use the same threshold", async () => {
    const { world, scheduler, calls, ready } = await setup({ extra: extra("merge"), runners: 3 });
    const direct = ready(1);
    const child = ready(3);
    const parent = ready(4);
    const blocker = blockerAt(world, 2, "verify");
    world.store.replaceRelationships(direct, null, [blocker]);
    world.store.replaceRelationships(parent, null, [blocker]);
    world.store.replaceRelationships(child, { parentId: parent, siblingOrder: 1 }, []);
    scheduler.schedule();
    expect(calls.launched).toContain(direct);
    expect(calls.launched).toContain(child);
    expect(calls.launched).not.toContain(parent);
  });

  test("AC-7.4 neither starts while the blocker is still in implementation", async () => {
    const { world, scheduler, calls, ready } = await setup({ extra: extra("merge"), runners: 3 });
    const direct = ready(1);
    const child = ready(3);
    const parent = ready(4);
    const blocker = blockerAt(world, 2, "implementation");
    world.store.replaceRelationships(direct, null, [blocker]);
    world.store.replaceRelationships(parent, null, [blocker]);
    world.store.replaceRelationships(child, { parentId: parent, siblingOrder: 1 }, []);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
  });

  test("AC-7.5 a blocker of a pipeline without the stage counts only when closed or done", async () => {
    const { world, scheduler, ready } = await setup({ extra: extra("merge") });
    const id = ready(1);
    const blocker = blockerAt(world, 20, "ship", "elsewhere");
    world.store.replaceRelationships(id, null, [blocker]);
    expect(satisfied(scheduler, id)).toBe(false);
    world.store.setIssueProjection(blocker, { stage: "ship", state: "done", warning: null });
    expect(satisfied(scheduler, id)).toBe(true);
  });
});

describe("dependencies released at a configured stage, on a compiled plan", () => {
  const native = (id: string, gate: Array<Record<string, unknown>> = [{ id: "criteria", task: "item.criteriaDefined" }]) => ({ id, actions: [], "exit-gate": gate, concurrency: 3 });
  const extra = (override: boolean) => (root: string) => ({
    pipelines: {
      default: {
        stages: [
          native("implementation", [{ id: "dependencies", task: "item.dependenciesMet", ...(override ? {} : { with: { after: "merge" } }) }]),
          native("review"), native("merge"), native("verify"),
        ],
      },
    },
    repositories: {
      repo: {
        source: "github", address: "owner/my-app", folder: root, pipeline: "default", concurrency: 3,
        ...(override ? { overrides: { stages: { implementation: { "exit-gate": { dependencies: { with: { after: "merge" } } } } } } } : {}),
      },
    },
  });
  const compiled = async (override: boolean) => {
    const opened = await setup({ extra: extra(override) });
    opened.world.config.plans = compileRepositories(opened.world.config, createTaskRegistry());
    return opened;
  };
  const blocker = (world: ItemWorld, stage: string) => {
    world.store.upsertIssue({
      id: "issue-2", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.com/2", title: "Issue 2", body: "",
      sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z",
    });
    world.store.setIssueProjection("issue-2", { stage, state: "active", warning: null });
    return "issue-2";
  };
  const satisfied = (scheduler: Scheduler, id: string) => scheduler.candidates().find((candidate) => candidate.id === id)!.dependenciesSatisfied;

  for (const override of [false, true]) {
    const where = override ? "set by a repository override" : "set in the pipeline";
    test(`AC-7.1 a compiled plan's after, ${where}, releases a dependent past the threshold`, async () => {
      const { world, scheduler, calls, ready } = await compiled(override);
      expect(world.config.plans!.length).toBeGreaterThan(0);
      const id = ready(1);
      world.store.replaceRelationships(id, null, [blocker(world, "verify")]);
      expect(satisfied(scheduler, id)).toBe(true);
      scheduler.schedule();
      expect(calls.launched).toEqual([id]);
    });

    test(`AC-7.2 a compiled plan's after, ${where}, holds a dependent at the threshold`, async () => {
      const { world, scheduler, calls, ready } = await compiled(override);
      const id = ready(1);
      world.store.replaceRelationships(id, null, [blocker(world, "merge")]);
      expect(satisfied(scheduler, id)).toBe(false);
      scheduler.schedule();
      expect(calls.launched).toEqual([]);
    });
  }

  test("AC-6.2 a dependent already past the dependenciesMet stage is still started when its blocker is sent back", async () => {
    const { world, scheduler, calls, ready } = await compiled(false);
    const id = ready(1);
    const dependency = blocker(world, "verify");
    world.store.replaceRelationships(id, null, [dependency]);
    // The dependent passed the check, moved on to review, and then the blocker was sent back.
    recordStep(world, id);
    recordMove(world, id, "implementation", "review");
    world.store.setStageState({ issueId: id, stageId: "review", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
    world.store.setIssueProjection(dependency, { stage: "implementation", state: "active", warning: null });
    const before = { stage: world.store.getStageState(id), issue: world.store.getIssue(id) };
    expect(satisfied(scheduler, id)).toBe(true);
    scheduler.schedule();
    expect(calls.launched).toEqual([id]);
    expect(scheduler.liveStatusReader()(world.store.getIssue(id)!)?.reason ?? "").not.toContain("Waiting for dependencies");
    expect(world.store.getStageState(id)).toEqual(before.stage);
    expect(world.store.getIssue(id)).toEqual(before.issue);
  });

  test("AC-6.2 a dependent still at the dependenciesMet stage waits again when its blocker is sent back", async () => {
    const { world, scheduler, calls, ready } = await compiled(false);
    const id = ready(1);
    const dependency = blocker(world, "verify");
    world.store.replaceRelationships(id, null, [dependency]);
    world.store.setIssueProjection(dependency, { stage: "implementation", state: "active", warning: null });
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
  });
});

describe("an item after the dependenciesMet stage that did not pass the check waits for its blockers", () => {
  const native = (id: string, gate: Array<Record<string, unknown>> = [{ id: "criteria", task: "item.criteriaDefined" }]) => ({ id, actions: [], "exit-gate": gate, concurrency: 3 });
  type After = "pipeline" | "override" | "none";
  /** `after: merge` set in the pipeline, by a repository override, or not at all. */
  const extra = (after: After) => (root: string) => ({
    pipelines: {
      default: {
        stages: [
          native("implementation", [
            { id: "criteria", task: "item.criteriaDefined" },
            { id: "dependencies", task: "item.dependenciesMet", ...(after === "pipeline" ? { with: { after: "merge" } } : {}) },
          ]),
          native("review"), native("merge"), native("verify"),
        ],
      },
      other: { stages: [native("plan"), native("build"), native("ship")] },
    },
    repositories: {
      repo: {
        source: "github", address: "owner/my-app", folder: root, pipeline: "default", concurrency: 3,
        ...(after === "override" ? { overrides: { stages: { implementation: { "exit-gate": { dependencies: { with: { after: "merge" } } } } } } } : {}),
      },
      elsewhere: { source: "github", address: "owner/other", folder: root, pipeline: "other" },
    },
  });

  /** Issue 1 is ready at review with no history, as a child created there is; issue 2 blocks it. */
  async function child(blockerStage: string, options: { after?: After; compiled?: boolean } = {}) {
    const context = await setup({ extra: extra(options.after ?? "pipeline"), runners: 3 });
    const { world, scheduler, ready } = context;
    if (options.compiled) world.config.plans = compileRepositories(world.config, createTaskRegistry());
    const at = (issueId: string, stage: string) => {
      world.store.setIssueProjection(issueId, { stage, state: "active", warning: null });
      world.store.setStageState({ issueId, stageId: stage, status: "ready", feedbackCycle: 0, configHash: world.config.hash });
    };
    const open = (number: number, stage: string, repositoryId = "repo") => {
      world.store.upsertIssue({
        id: `issue-${number}`, repositoryId, sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: `Issue ${number}`, body: "",
        sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z",
      });
      world.store.setIssueProjection(`issue-${number}`, { stage, state: "active", warning: null });
      return `issue-${number}`;
    };
    const id = ready(1);
    at(id, "review");
    const blocker = open(2, blockerStage);
    world.store.replaceRelationships(id, null, [blocker]);
    const move = (issueId: string, stage: string, state = "active") => world.store.setIssueProjection(issueId, { stage, state, warning: null });
    const satisfied = (issueId = id) => scheduler.candidates().find((candidate) => candidate.id === issueId)!.dependenciesSatisfied;
    const status = () => scheduler.liveStatusReader()(world.store.getIssue(id)!);
    return { ...context, id, blocker, at, open, move, satisfied, status };
  }
  type Child = Awaited<ReturnType<typeof child>>;

  function expectHeld({ world, scheduler, calls, id, satisfied }: Child, stage = "review") {
    expect(satisfied()).toBe(false);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    expect(world.store.getStageState(id)).toMatchObject({ stageId: stage, status: "ready" });
    expect(world.store.getIssue(id)).toMatchObject({ projectedStage: stage, projectedState: "active" });
  }

  function expectLaunched({ world, scheduler, calls, id, satisfied, status }: Child) {
    const before = { stage: world.store.getStageState(id), issue: world.store.getIssue(id) };
    expect(satisfied()).toBe(true);
    expect(status()?.reason ?? "").not.toContain("Waiting for dependencies");
    scheduler.schedule();
    expect(calls.launched).toEqual([id]);
    expect({ stage: world.store.getStageState(id), issue: world.store.getIssue(id) }).toEqual(before);
  }

  test("AC-1.1: a child created after the check's stage is held while its blocker is before the after stage", async () => {
    expectHeld(await child("implementation"));
  });

  test.each(["review", "merge"])("AC-1.2: a blocker at %s still holds the child", async (stage) => {
    expectHeld(await child(stage));
  });

  test.each(["pipeline", "override"] as const)("AC-1.3: a compiled plan's after, set by the %s, holds the child", async (after) => {
    expectHeld(await child("merge", { after, compiled: true }));
  });

  test("AC-1.4: a child is held by its parent's unmet dependency, and released once that blocker is past after", async () => {
    const context = await child("merge");
    const { world, scheduler, calls, ready, at, move, satisfied, blocker, id: parent } = context;
    const inheriting = ready(3);
    at(inheriting, "review");
    world.store.replaceRelationships(inheriting, { parentId: parent, siblingOrder: 1 }, []);
    expect(satisfied(inheriting)).toBe(false);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    move(blocker, "verify");
    expect(satisfied(inheriting)).toBe(true);
    scheduler.schedule();
    expect(calls.launched).toEqual([inheriting]);
  });

  const notAPass: Array<[string, (world: ItemWorld, id: string) => void]> = [
    ["a planned check", (world, id) => recordStep(world, id, { state: "planned" })],
    ["a running check", (world, id) => recordStep(world, id, { state: "running" })],
    ["a pending check", (world, id) => recordStep(world, id, { state: "pending" })],
    ["a failed check", (world, id) => recordStep(world, id, { state: "failed" })],
    ["a pass of another step", (world, id) => recordStep(world, id, { step: "criteria" })],
    ["a pass of the step's id at another stage", (world, id) => recordStep(world, id, { stage: "review" })],
    ["a pending move out of the check's stage", (world, id) => recordMove(world, id, "implementation", "review", "pending")],
    ["a failed move out of the check's stage", (world, id) => recordMove(world, id, "implementation", "review", "failed")],
    ["a journey event at the check's stage", (world, id) => world.store.recordJourneyEvent({ issueId: id, stage: "implementation", kind: "resumed", reason: "Resumed" })],
    ["a move into the check's stage", (world, id) => recordMove(world, id, "review", "implementation")],
    ["a move between later stages", (world, id) => recordMove(world, id, "review", "merge")],
  ];
  test.each(notAPass)("AC-1.5: %s does not release the child", async (_name, record) => {
    const context = await child("implementation");
    record(context.world, context.id);
    expectHeld(context);
  });

  test("AC-1.5: another item's pass does not release the child", async () => {
    const context = await child("implementation");
    recordStep(context.world, context.blocker);
    recordMove(context.world, context.blocker, "implementation", "review");
    expectHeld(context);
  });

  test("AC-2.1: the status of a held child names the unmet blockers only, and stops waiting once they are past after", async () => {
    const { world, id, blocker, open, move, status } = await child("implementation");
    expect(status()).toMatchObject({ kind: "waiting", reason: "Waiting for dependencies: #2" });
    world.store.replaceRelationships(id, null, [blocker, open(3, "verify")]);
    expect(status()).toMatchObject({ kind: "waiting", reason: "Waiting for dependencies: #2" });
    move(blocker, "verify");
    expect(status()?.reason ?? "").not.toContain("Waiting for dependencies");
  });

  test("AC-3.1: the next pass launches a held child once its open blocker is past after", async () => {
    const context = await child("merge");
    expectHeld(context);
    context.move(context.blocker, "verify");
    expectLaunched(context);
    expect(context.world.store.getIssue(context.blocker)).toMatchObject({ sourceState: "open", projectedState: "active" });
  });

  test("AC-3.2: a blocker of a pipeline without the after stage holds the child until it is done", async () => {
    const context = await child("verify");
    const { world, id, open, move, satisfied } = context;
    world.store.upsertRepository({ id: "elsewhere", configName: "elsewhere", source: "github", address: "owner/other", folder: world.root, configHash: world.config.hash });
    const foreign = open(20, "ship", "elsewhere");
    world.store.replaceRelationships(id, null, [foreign]);
    expect(satisfied()).toBe(false);
    move(foreign, "ship", "done");
    expect(satisfied()).toBe(true);
  });

  test.each(["done", "closed"])("AC-4.1: without after the child waits whatever its blocker's stage, until it is %s", async (end) => {
    const context = await child("verify", { after: "none" });
    const { world, blocker, move } = context;
    expectHeld(context);
    move(blocker, "implementation");
    expectHeld(context);
    if (end === "done") move(blocker, "verify", "done");
    else world.store.upsertIssue({ ...world.store.getIssue(blocker)!, sourceState: "closed" });
    expectLaunched(context);
  });

  test("AC-4.2: without after in a compiled plan the child waits whatever its blocker's stage", async () => {
    expectHeld(await child("verify", { after: "none", compiled: true }));
  });

  test.each(["implementation", "merge"])("AC-5.1: a dependent with a recorded pass is launched though its blocker was sent back to %s", async (stage) => {
    const context = await child(stage);
    recordStep(context.world, context.id);
    expect(context.world.store.listStageTransitions(context.id)).toEqual([]);
    expectLaunched(context);
  });

  test.each([
    ["the pipeline's step", {}],
    ["a compiled step with a repository override", { after: "override", compiled: true }],
  ] as const)("AC-5.2: a recorded pass of %s still counts after the stage epoch moved on", async (_name, options) => {
    const context = await child("implementation", options);
    recordStep(context.world, context.id);
    context.world.store.executions().onStageChange(context.id);
    expectLaunched(context);
  });

  test("AC-6.1: a dependent that moved out of the check's stage is launched though its blocker was sent back", async () => {
    const context = await child("implementation");
    recordMove(context.world, context.id, "implementation", "review");
    expectLaunched(context);
  });

  test("AC-6.2: a move out of the check's stage to any later stage counts, whatever moves follow", async () => {
    const context = await child("implementation");
    const { world, id, at } = context;
    recordMove(world, id, "implementation", "merge");
    recordMove(world, id, "merge", "review");
    recordMove(world, id, "review", "merge");
    at(id, "merge");
    expectLaunched(context);
  });

  test("AC-6.3: a dependent at the check's stage without a pass waits when its blocker is sent back", async () => {
    const context = await child("implementation", { compiled: true });
    context.at(context.id, "implementation");
    expectHeld(context, "implementation");
  });

  test("AC-6.3: a dependent back at the check's stage waits again, though it passed before", async () => {
    const context = await child("implementation");
    recordStep(context.world, context.id);
    recordMove(context.world, context.id, "implementation", "review");
    context.at(context.id, "implementation");
    expectHeld(context, "implementation");
  });
});

const touchedPlans = (store: Parameters<typeof plansOf>[0], statements: Parameters<typeof plansOf>[1]): string =>
  plansOf(store, statements).flatMap((plan) => plan.details).join("\n");

describe("a scheduling pass over a large finished backlog (#966)", () => {
  const FINISHED = 2000;
  async function backlog(options: Parameters<typeof setup>[0] = {}, count = FINISHED) {
    const context = await setup(options);
    const finished = seedFinishedHistory(context.world.store, { count });
    /** Runs one pass and returns what it read. */
    const recorded = (run: () => void) => {
      const recorder = recordStatements(context.world.store);
      try { run(); } finally { recorder.stop(); }
      return recorder.statements;
    };
    return { ...context, finished, recorded };
  }

  test("AC-1.1 starts the first live item and never reads an unrelated finished item", async () => {
    const { world, scheduler, calls, ready, finished, recorded } = await backlog();
    const live = [ready(1), ready(2), ready(3)];
    const statements = recorded(() => scheduler.schedule());
    expect(calls.launched).toEqual([live[0]!]);
    expect(world.store.events().read({ type: "scheduler.decided" }).map((event) => event.payload)).toEqual([{ started: 1, waiting: 2, running: 0 }]);
    expect(calls.refreshed.flat().every((id) => live.includes(id))).toBe(true);
    expect(finishedIdsRead(statements, finished)).toEqual([]);
  });

  test("AC-1.2 the work of a pass is the same with 50 or 2000 finished items", async () => {
    const counts: Array<{ rows: number; statements: number }> = [];
    for (const count of [50, FINISHED]) {
      const { world, scheduler, ready, recorded } = await backlog({}, count);
      ready(1); ready(2); ready(3);
      const statements = recorded(() => scheduler.schedule());
      counts.push({ rows: rowsRead(statements), statements: statements.length });
      scheduler.close();
      await world.close();
      opened = null;
    }
    expect(counts[1]).toEqual(counts[0]!);
  });

  test("AC-1.3 every kind of live item is decided as without a backlog", async () => {
    const outcomes: Array<{ launched: string[]; decided: unknown }> = [];
    for (const count of [0, FINISHED]) {
      const { world, scheduler, calls, running, ready, park } = await backlog({
        runners: 10,
        extra: (root) => ({
          repositories: {
            repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" },
            elsewhere: { source: "github", address: "owner/other", folder: root, pipeline: "default" },
          },
        }),
      }, count);
      const a = ready(1);
      const b = ready(2);
      world.store.setStageState({ issueId: b, stageId: "implementation", status: "retry-ready", feedbackCycle: 0, configHash: world.config.hash });
      const c = ready(3); park(c, new Date(Date.now() + 3_600_000).toISOString());
      const d = ready(4); park(d, new Date(Date.now() - 60_000).toISOString());
      const e = ready(5); park(e, null);
      const f = ready(6);
      const child = ready(7);
      world.store.replaceRelationships(child, { parentId: f, siblingOrder: null }, []);
      // The child and the blocker are live but have no step due, so only the items under test can start.
      world.store.setStageState({ issueId: child, stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: world.config.hash });
      const g = ready(8);
      const blocker = ready(9);
      world.store.replaceRelationships(g, null, [blocker]);
      world.store.setStageState({ issueId: blocker, stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: world.config.hash });
      const i = ready(10);
      running.set(i, { repositoryId: "repo", stageId: "implementation", lightweight: false, gateOnly: false });
      // H: ready, but in a second repository that is paused.
      world.store.upsertRepository({ id: "elsewhere", configName: "elsewhere", source: "github", address: "owner/other", folder: world.root, configHash: world.config.hash });
      world.store.upsertIssue({
        id: "issue-11", repositoryId: "elsewhere", sourceNumber: 11, sourceUrl: "https://example.com/11", title: "Issue 11", body: "",
        sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-17T00:00:00Z",
      });
      world.store.setIssueProjection("issue-11", { stage: "implementation", state: "active", warning: null });
      world.store.setQueueRank("issue-11", world.store.nextQueueRank());
      world.store.setStageState({ issueId: "issue-11", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
      world.store.pauseRepository("elsewhere", "maintainer", null);
      scheduler.schedule();
      outcomes.push({
        launched: calls.launched.map((id) => id.replace("issue-", "")),
        decided: world.store.events().read({ type: "scheduler.decided" }).map((event) => event.payload),
      });
      
      scheduler.close();
      await world.close();
      opened = null;
    }
    // Hand-written: A, B and D start in queue order; C, E, F, G, H and I do not.
    for (const outcome of outcomes) {
      expect(outcome.launched).toEqual(["1", "2", "4"]);
      expect(outcome.decided).toEqual([{ started: 3, waiting: 0, running: 1 }]);
    }
    expect(outcomes[1]).toEqual(outcomes[0]!);
  });

  test("AC-1.4 a finished item with a stale ready stage state and a rank is neither a candidate nor launched", async () => {
    const { scheduler, calls, ready, finished } = await backlog({}, 100);
    const live = ready(1);
    const candidates = scheduler.candidates();
    expect(candidates.map((candidate) => candidate.id)).toEqual([live]);
    expect(candidates[0]).toMatchObject({ id: live, repositoryId: "repo", stageId: "implementation", eligible: true, dependenciesSatisfied: true, rollupOnly: false });
    expect(candidates[0]!.queueRank).not.toBeNull();
    scheduler.schedule();
    expect(calls.launched).toEqual([live]);
    expect(calls.launched.some((id) => finished.includes(id))).toBe(false);
  });

  test("AC-3.1 AC-3.2 an item closed at the source with a post-merge step due starts; finished and prematurely closed ones do not", async () => {
    const { world, scheduler, calls, finished, recorded } = await backlog();
    world.items.add(1, ["conveyor", "conveyor:review"], "closed");
    const control = world.seed(1, { stage: "review", state: "active" });
    world.store.setQueueRank(control, world.store.nextQueueRank());
    world.store.activateEnrollment(control);
    world.store.upsertPullRequest({ issueId: control, id: "pr-1", number: 1, url: "https://example.com/pr/1", state: "merged", mergedAt: "2026-10-17T00:00:00Z" });
    world.store.setStageState({ issueId: control, stageId: "review", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
    world.items.add(2, ["conveyor", "conveyor:done"], "closed");
    const done = world.seed(2, { stage: "review", state: "done" });
    world.items.add(3, ["conveyor", "conveyor:review"], "closed");
    const early = world.seed(3, { stage: "review", state: "closed" });
    for (const id of [done, early]) {
      world.store.setQueueRank(id, world.store.nextQueueRank());
      world.store.setStageState({ issueId: id, stageId: "review", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
    }
    const statements = recorded(() => scheduler.schedule());
    expect(calls.launched).toEqual([control]);
    expect(finishedIdsRead(statements, finished)).toEqual([]);
  });

  test("AC-4.1 AC-4.2 a dependent whose blocker finished long ago starts, reading only that blocker", async () => {
    const { world, scheduler, calls, ready, finished, recorded } = await backlog({ runners: 10 });
    const blocker = finished[0]!;
    const d = ready(1);
    world.store.replaceRelationships(d, null, [blocker]);
    const statements = recorded(() => scheduler.schedule());
    expect(calls.launched).toEqual([d]);
    expect(finishedIdsRead(statements, finished)).toEqual([blocker]);
  });

  test("AC-4.2 both stored completion forms release a dependent", async () => {
    const { world, scheduler, calls, ready } = await backlog({ runners: 10 }, 10);
    world.items.add(500, ["conveyor", "conveyor:review"], "open");
    const b1 = world.seed(500, { stage: "review", state: "done" });
    world.items.add(501, ["conveyor", "conveyor:review"], "closed");
    const b2 = world.seed(501, { stage: "review", state: "closed" });
    const d1 = ready(1);
    const d2 = ready(2);
    world.store.replaceRelationships(d1, null, [b1]);
    world.store.replaceRelationships(d2, null, [b2]);
    scheduler.schedule();
    expect(calls.launched).toEqual([d1, d2]);
  });

  test("AC-4.3 a dependent whose blocker is live is held and told so", async () => {
    const { world, scheduler, calls, ready } = await backlog({ runners: 10 });
    const blocker = ready(9);
    const dependent = ready(1);
    world.store.replaceRelationships(dependent, null, [blocker]);
    world.store.setStageState({ issueId: blocker, stageId: "implementation", status: "running", feedbackCycle: 0, configHash: world.config.hash });
    scheduler.schedule();
    expect(calls.launched).not.toContain(dependent);
    expect(world.store.events().read({ type: "scheduler.decided" }).map((event) => event.payload)).toEqual([{ started: 0, waiting: 0, running: 0 }]);
    expect(scheduler.liveIssueStatus(dependent)).toMatchObject({ kind: "waiting", reason: "Waiting for dependencies: #9" });
  });

  test("AC-4.4 an ancestor's dependency on a long-finished blocker releases the descendant by targeted reads", async () => {
    const { world, scheduler, calls, ready, finished, recorded } = await backlog({ runners: 10 });
    const blocker = finished[0]!;
    const parent = ready(1);
    const child = ready(2);
    const grandchild = ready(3);
    world.store.replaceRelationships(parent, null, [blocker]);
    world.store.replaceRelationships(child, { parentId: parent, siblingOrder: null }, []);
    world.store.replaceRelationships(grandchild, { parentId: child, siblingOrder: null }, []);
    const statements = recorded(() => scheduler.schedule());
    expect(calls.launched).toEqual([grandchild]);
    expect(finishedIdsRead(statements, finished)).toEqual([blocker]);
  });

  test("AC-4.5 a dependency whose row is not stored holds the dependent and breaks nothing", async () => {
    const { world, scheduler, calls, ready } = await backlog({ runners: 2 }, 10);
    const dependent = ready(1);
    const other = ready(2);
    // A blocker row that was removed leaves its edge behind.
    world.store.sqlite().exec("PRAGMA foreign_keys = OFF");
    world.store.sqlite().query("INSERT INTO dependencies(issue_id, blocker_id) VALUES (?, ?)").run(dependent, "issue-removed");
    world.store.sqlite().exec("PRAGMA foreign_keys = ON");
    expect(() => scheduler.schedule()).not.toThrow();
    expect(calls.launched).toEqual([other]);
  });

  test("AC-1.5 in-progress waiters are promoted and holders counted without reading finished history", async () => {
    const { world, scheduler, calls, finished, recorded } = await backlog({ runners: 10, extra: () => ({
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["error"], stages: [
        { id: "refinement", run: { agent: "worker" }, concurrency: 5 },
        { id: "implementation", run: { agent: "worker" }, concurrency: 5 },
        { id: "review", run: { agent: "worker" }, concurrency: 5 },
        { id: "merge", concurrency: 5, actions: [{ id: "merge", task: "change.merge" }], "exit-gate": [{ task: "item.criteriaDefined" }] },
      ] } },
    }) });
    world.config.repositories.repo!.inFlight = { limit: 1, from: "implementation" };
    // Closed finished items that kept an active enrollment must not hold a slot.
    expect(finished.length).toBe(FINISHED);
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    const holder = world.seed(1, { stage: "implementation", state: "active" });
    world.store.setQueueRank(holder, world.store.nextQueueRank());
    world.store.activateEnrollment(holder);
    world.store.setStageState({ issueId: holder, stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: world.config.hash });
    world.items.add(2, ["conveyor", "conveyor:refinement"]);
    const waiter = world.seed(2, { stage: "refinement", state: "active" });
    world.store.setQueueRank(waiter, world.store.nextQueueRank());
    world.store.setStageState({ issueId: waiter, stageId: "refinement", status: "waiting-in-flight", feedbackCycle: 0, configHash: world.config.hash });
    const first = recorded(() => scheduler.schedule());
    expect(world.store.getStageState(waiter)?.status).toBe("waiting-in-flight");
    expect(scheduler.inFlightAdmission(world.store.getIssue(waiter)!, "implementation")).toBe("Waiting for an in-progress slot in repo: #1");
    expect(finishedIdsRead(first, finished)).toEqual([]);
    world.store.setIssueProjection(holder, { stage: "review", state: "done", warning: null });
    const second = recorded(() => scheduler.schedule());
    expect(world.store.getStageState(waiter)?.status).toBe("ready");
    expect(world.store.getIssue(waiter)?.warning).toBeNull();
    expect(finishedIdsRead(second, finished)).toEqual([]);
    expect(calls.launched).not.toContain(holder);
  });

  test("AC-7.1 AC-7.2 every read of a pass is index-backed, in-progress limits included", async () => {
    const { world, scheduler, ready, park, running, recorded } = await backlog({ runners: 10 });
    world.config.repositories.repo!.inFlight = { limit: 1, from: "implementation" };
    const a = ready(1);
    const b = ready(2); park(b, new Date(Date.now() + 3_600_000).toISOString());
    const parent = ready(3);
    const child = ready(4);
    world.store.replaceRelationships(child, { parentId: parent, siblingOrder: null }, []);
    world.store.replaceRelationships(a, null, ["issue-1000"]);
    world.store.activateEnrollment(b);
    world.store.createRun({ id: "run-live", issueId: b, stageId: "implementation", attempt: 1, kind: "agent", status: "running", configHash: "config-hash", startedAt: new Date().toISOString() });
    running.set("x", { repositoryId: "repo", stageId: "review", lightweight: false, gateOnly: false });
    const statements = recorded(() => scheduler.schedule());
    const plans = plansOf(world.store, statements);
    const touched = (table: string) => plans.some((plan) => plan.details.some((detail) => detail.includes(table)));
    for (const table of ["issues", "stage_states", "stage_cursors", "runs", "dependencies", "issue_relationships"]) expect(touched(table)).toBe(true);
    expect(unindexedScans(plans)).toEqual([]);
  });

  test("AC-42.2 reading the promotions costs no unindexed scan and no read of finished history", async () => {
    const { world, scheduler, calls, ready, finished, recorded } = await backlog({ runners: 10 });
    const plain = ready(1);
    const promoted = ready(2);
    world.store.promoteIssue(promoted);
    const statements = recorded(() => scheduler.schedule());
    expect(calls.launched).toEqual([promoted, plain]);
    expect(touchedPlans(world.store, statements)).toContain("item_promotions");
    expect(unindexedScans(plansOf(world.store, statements))).toEqual([]);
    expect(finishedIdsRead(statements, finished)).toEqual([]);
  });
});

describe("an operator's promotion decides who gets a freed slot", () => {
  /** Limits of the one pipeline and repository, so a test makes exactly one permit scarce. */
  async function limited(limits: { runners: number; stage: number; repository: number }, options: Parameters<typeof setup>[0] = {}) {
    const context = await setup(options);
    context.world.config.settings.runners = limits.runners;
    for (const stage of context.world.config.pipelines.default!.stages) stage.concurrency = limits.stage;
    context.world.config.repositories.repo!.concurrency = limits.repository;
    /** An enrolled item queued and ready at `stage`. */
    const readyAt = (number: number, stage: string) => {
      context.world.items.add(number, ["conveyor", `conveyor:${stage}`]);
      const id = context.world.seed(number, { stage, state: "active" });
      context.world.store.setQueueRank(id, context.world.store.nextQueueRank());
      context.world.store.setStageState({ issueId: id, stageId: stage, status: "ready", feedbackCycle: 0, configHash: context.world.config.hash });
      return id;
    };
    const hold = (stageId = "implementation") => context.running.set("holder", { repositoryId: "repo", stageId, lightweight: false, gateOnly: false });
    const release = () => context.running.delete("holder");
    /** An item that is not a candidate: it holds nothing and nothing waits for it to start. */
    const aside = (number: number) => {
      context.world.items.add(number, ["conveyor", "conveyor:implementation"]);
      return context.world.seed(number, { stage: "implementation", state: "active" });
    };
    const close = (id: string) => context.world.store.upsertIssue({ ...context.world.store.getIssue(id)!, sourceState: "closed" });
    return { ...context, readyAt, hold, release, aside, close };
  }

  test("AC-17.1 a freed runner permit goes to the promoted item, not the one earlier in the queue", async () => {
    for (const promote of [false, true]) {
      const { world, scheduler, calls, ready, hold, release } = await limited({ runners: 1, stage: 5, repository: 5 });
      const earlier = ready(1);
      const later = ready(2);
      if (promote) world.store.promoteIssue(later);
      hold();
      scheduler.schedule();
      expect(calls.launched).toEqual([]);
      release();
      scheduler.schedule();
      expect(calls.launched).toEqual([promote ? later : earlier]);
      scheduler.close();
      await world.close();
      opened = null;
    }
  });

  test("AC-18.1 a freed stage permit goes to the promoted item and another stage keeps its own limit", async () => {
    const { world, scheduler, calls, ready, readyAt, hold, release } = await limited({ runners: 5, stage: 5, repository: 5 });
    world.config.pipelines.default!.stages[0]!.concurrency = 1;
    const earlier = ready(1);
    const later = ready(2);
    const other = readyAt(3, "review");
    world.store.promoteIssue(later);
    hold("implementation");
    scheduler.schedule();
    expect(calls.launched).toEqual([other]);
    release();
    scheduler.schedule();
    expect(calls.launched).toEqual([other, later]);
    expect(calls.launched).not.toContain(earlier);
  });

  test("AC-19.1 a freed repository permit goes to the promoted item", async () => {
    const { world, scheduler, calls, readyAt, hold, release } = await limited({ runners: 5, stage: 5, repository: 1 });
    const earlier = readyAt(1, "implementation");
    const later = readyAt(2, "review");
    world.store.promoteIssue(later);
    hold("implementation");
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    release();
    scheduler.schedule();
    expect(calls.launched).toEqual([later]);
    expect(calls.launched).not.toContain(earlier);
  });

  test("AC-23.1 AC-24.1 AC-25.1 among promoted items the one promoted first gets the permit, whatever the queue says", async () => {
    for (const limits of [{ runners: 1, stage: 5, repository: 5 }, { runners: 5, stage: 1, repository: 5 }, { runners: 5, stage: 5, repository: 1 }]) {
      const { world, scheduler, calls, ready, hold, release } = await limited(limits);
      const x = ready(1);
      const y = ready(2);
      // Both promotions happen in the same millisecond: only the order of the calls tells them apart.
      world.store.promoteIssue(y);
      world.store.promoteIssue(x);
      hold();
      scheduler.schedule();
      expect(calls.launched).toEqual([]);
      release();
      scheduler.schedule();
      expect(calls.launched).toEqual([y]);
      scheduler.close();
      await world.close();
      opened = null;
    }
  });

  test("AC-14.1 promoting an item again keeps its place, and the repeat records no event", async () => {
    const { world, scheduler, calls, ready } = await limited({ runners: 1, stage: 5, repository: 5 });
    const b = ready(1);
    const a = ready(2);
    expect(world.store.promoteIssue(a)).toBe(true);
    expect(world.store.promoteIssue(b)).toBe(true);
    expect(world.store.promoteIssue(a)).toBe(false);
    expect(world.store.events().read({ type: "item.promoted" })).toHaveLength(2);
    expect(world.store.listPromotions().map((entry) => entry.issueId)).toEqual([a, b]);
    scheduler.schedule();
    expect(calls.launched).toEqual([a]);
  });

  test("AC-15.1 promoting again after undoing joins behind the promoted items", async () => {
    const { world, scheduler, calls, ready } = await limited({ runners: 1, stage: 5, repository: 5 });
    const a = ready(1);
    const b = ready(2);
    world.store.promoteIssue(a);
    world.store.promoteIssue(b);
    world.store.unpromoteIssue(a);
    world.store.promoteIssue(a);
    expect(world.store.listPromotions().map((entry) => entry.issueId)).toEqual([b, a]);
    scheduler.schedule();
    expect(calls.launched).toEqual([b]);
  });

  test("AC-16.1 a cleared promotion competes by the queue position at the next pass", async () => {
    const { world, scheduler, calls, ready } = await limited({ runners: 1, stage: 5, repository: 5 });
    const earlier = ready(1);
    const later = ready(2);
    world.store.promoteIssue(later);
    expect(scheduler.candidates().map((candidate) => [candidate.id, candidate.promotedSeq])).toEqual([[earlier, null], [later, 1]]);
    world.store.unpromoteIssue(later);
    scheduler.schedule();
    expect(calls.launched).toEqual([earlier]);
  });

  test("AC-10.2 a promotion read back from the database file after a restart still decides the pass", async () => {
    const { world, calls, running, ready } = await limited({ runners: 1, stage: 5, repository: 5 });
    const earlier = ready(1);
    const later = ready(2);
    world.store.promoteIssue(later);
    const restarted = await ConveyorStore.open(path.join(world.root, "conveyor.sqlite"));
    try {
      const scheduler = new Scheduler({
        config: world.config, store: restarted, running: () => running, shuttingDown: () => false, draining: () => false, repositoryReady: () => true,
        isLightweightStage: () => false, isSkippedStage: () => false, isGateOnlyExecution: () => false, isRemoteExecution: () => false, itemsOnWorkers: () => new Set(),
        hasResumableQuestionExecution: () => false, childCreationRetryQueued: () => false, schedulePass: () => {},
        launch: (issue, candidate) => { calls.launched.push(issue.id); running.set(issue.id, { repositoryId: issue.repositoryId, stageId: candidate.stageId, lightweight: false, gateOnly: false }); },
        refreshStatusComments: () => {}, timerFired: () => {},
      });
      expect(restarted.promotionOf(later)).toBe(1);
      scheduler.schedule();
      scheduler.close();
      expect(calls.launched).toEqual([later]);
      expect(calls.launched).not.toContain(earlier);
    } finally {
      restarted.close();
    }
  });

  test("AC-12.2 a promoted item keeps its precedence in the stage it moves to", async () => {
    const { world, scheduler, calls, ready, readyAt } = await limited({ runners: 5, stage: 1, repository: 5 });
    const earlier = readyAt(1, "review");
    const promoted = ready(2);
    world.store.promoteIssue(promoted);
    world.store.setIssueProjection(promoted, { stage: "review", state: "active", warning: null });
    world.store.setStageState({ issueId: promoted, stageId: "review", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
    expect(world.store.promotionOf(promoted)).toBe(1);
    scheduler.schedule();
    expect(calls.launched).toEqual([promoted]);
    expect(calls.launched).not.toContain(earlier);
  });

  test("AC-13.2 a finished item that returns to work is not promoted any more", async () => {
    const { world, scheduler, calls, ready } = await limited({ runners: 1, stage: 5, repository: 5 });
    const earlier = ready(1);
    const returning = ready(2);
    world.store.promoteIssue(returning);
    world.store.setIssueProjection(returning, { stage: "implementation", state: "done", warning: null });
    world.store.setIssueProjection(returning, { stage: "implementation", state: "active", warning: null });
    expect(world.store.promotionOf(returning)).toBeNull();
    scheduler.schedule();
    expect(calls.launched).toEqual([earlier]);
  });

  test("AC-29.1 a promoted item still waits at the runner limit, and is queued with the holder named", async () => {
    const { world, scheduler, calls, running, ready, release } = await limited({ runners: 1, stage: 5, repository: 5 });
    const holderItem = ready(9);
    running.set(holderItem, { repositoryId: "repo", stageId: "implementation", lightweight: false, gateOnly: false });
    const promoted = ready(1);
    world.store.promoteIssue(promoted);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    expect(running.size).toBe(1);
    expect(scheduler.liveIssueStatus(promoted)).toMatchObject({ kind: "queued", reason: expect.stringContaining("global runner slots 1/1 busy: #9") });
    running.delete(holderItem);
    release();
    scheduler.schedule();
    expect(calls.launched).toEqual([promoted]);
  });

  test("AC-29.1 with two runners and three waiting items, exactly two launch and the last-ranked promoted one is among them", async () => {
    const { world, scheduler, calls, ready } = await limited({ runners: 2, stage: 5, repository: 5 });
    ready(1);
    ready(2);
    const promoted = ready(3);
    world.store.promoteIssue(promoted);
    scheduler.schedule();
    expect(calls.launched).toHaveLength(2);
    expect(calls.launched).toContain(promoted);
  });

  test("AC-30.1 a promoted item waits at a full stage limit and is queued naming the stage slots", async () => {
    const { world, scheduler, calls, running, ready } = await limited({ runners: 5, stage: 1, repository: 5 });
    const holderItem = ready(9);
    running.set(holderItem, { repositoryId: "repo", stageId: "implementation", lightweight: false, gateOnly: false });
    const promoted = ready(1);
    world.store.promoteIssue(promoted);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    expect(scheduler.liveIssueStatus(promoted)).toMatchObject({ kind: "queued", reason: expect.stringContaining("implementation slots 1/1 busy: #9") });
    running.delete(holderItem);
    scheduler.schedule();
    expect(calls.launched).toEqual([promoted]);
  });

  test("AC-31.1 a promoted item waits at a full repository permit limit and is queued naming the repository slots", async () => {
    const { world, scheduler, calls, running, ready, readyAt } = await limited({ runners: 5, stage: 5, repository: 1 });
    const holderItem = ready(9);
    running.set(holderItem, { repositoryId: "repo", stageId: "implementation", lightweight: false, gateOnly: false });
    const promoted = readyAt(1, "review");
    world.store.promoteIssue(promoted);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    expect(scheduler.liveIssueStatus(promoted)).toMatchObject({ kind: "queued", reason: expect.stringContaining("repo slots 1/1 busy: #9") });
    running.delete(holderItem);
    scheduler.schedule();
    expect(calls.launched).toEqual([promoted]);
  });

  test("AC-35.1 promotion does not make an item with an unmet dependency eligible", async () => {
    const { world, scheduler, calls, ready, aside, close } = await limited({ runners: 5, stage: 5, repository: 5 });
    const blocker = aside(10);
    const promoted = ready(1);
    const unblocked = ready(2);
    world.store.replaceRelationships(promoted, null, [blocker]);
    world.store.promoteIssue(promoted);
    scheduler.schedule();
    expect(calls.launched).toEqual([unblocked]);
    expect(scheduler.liveIssueStatus(promoted)).toMatchObject({ kind: "waiting", reason: "Waiting for dependencies: #10" });
    close(blocker);
    scheduler.schedule();
    expect(calls.launched).toEqual([unblocked, promoted]);
  });

  test("AC-35.2 an ancestor's unmet dependency holds a promoted child back and the status names it", async () => {
    const { world, scheduler, calls, ready, aside } = await limited({ runners: 5, stage: 5, repository: 5 });
    const blocker = aside(10);
    const parent = ready(1);
    const child = ready(2);
    world.store.replaceRelationships(parent, null, [blocker]);
    world.store.replaceRelationships(child, { parentId: parent, siblingOrder: null }, []);
    world.store.promoteIssue(child);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    expect(scheduler.liveIssueStatus(child)).toMatchObject({ kind: "waiting", reason: expect.stringContaining("#10") });
  });

  test("AC-38.1 once its last blocker is done a promoted item goes ahead of an item earlier in the queue", async () => {
    const { world, scheduler, calls, ready, aside, hold, release, close } = await limited({ runners: 1, stage: 5, repository: 5 });
    const blocker = aside(10);
    const earlier = ready(1);
    const promoted = ready(2);
    world.store.replaceRelationships(promoted, null, [blocker]);
    world.store.promoteIssue(promoted);
    hold();
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    close(blocker);
    expect(world.store.promotionOf(promoted)).toBe(1);
    release();
    scheduler.schedule();
    expect(calls.launched).toEqual([promoted]);
    expect(calls.launched).not.toContain(earlier);
  });

  test("AC-38.2 two promoted items released by the same blocker keep the order of their promotion", async () => {
    const { world, scheduler, calls, ready, aside, close } = await limited({ runners: 1, stage: 5, repository: 5 });
    const blocker = aside(10);
    const x = ready(1);
    const y = ready(2);
    world.store.replaceRelationships(x, null, [blocker]);
    world.store.replaceRelationships(y, null, [blocker]);
    world.store.promoteIssue(y);
    world.store.promoteIssue(x);
    scheduler.schedule();
    expect(calls.launched).toEqual([]);
    close(blocker);
    scheduler.schedule();
    expect(calls.launched).toEqual([y]);
  });

  test("AC-42.1 with nothing promoted items start in queue order, and a roll-up's children by id", async () => {
    const { world, scheduler, running, calls, ready } = await limited({ runners: 2, stage: 5, repository: 5 });
    const ids = [ready(1), ready(2), ready(3), ready(4), ready(5)];
    for (const [id, rank] of [[ids[0]!, 50], [ids[1]!, 10], [ids[2]!, 40], [ids[3]!, 20], [ids[4]!, 30]] as const) world.store.setQueueRank(id, rank);
    const parent = ready(6);
    const childB = ready(8);
    const childA = ready(7);
    world.store.setQueueRank(parent, 60);
    world.store.setQueueRank(childA, 60);
    world.store.setQueueRank(childB, 60);
    world.store.replaceRelationships(childA, { parentId: parent, siblingOrder: null }, []);
    world.store.replaceRelationships(childB, { parentId: parent, siblingOrder: null }, []);
    const launchNext = () => {
      const before = calls.launched.length;
      scheduler.schedule();
      const started = calls.launched.slice(before);
      for (const id of started) {
        running.delete(id);
        world.store.setStageState({ issueId: id, stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: world.config.hash });
      }
      return started;
    };
    expect(launchNext()).toEqual([ids[1]!, ids[3]!]);
    expect(launchNext()).toEqual([ids[4]!, ids[2]!]);
    expect(launchNext()).toEqual([ids[0]!, childA]);
    expect(launchNext()).toEqual([childB]);
    expect(world.store.events().read({ type: "scheduler.decided" }).map((event) => event.payload)).toEqual([
      { started: 2, waiting: 5, running: 0 }, { started: 2, waiting: 3, running: 0 }, { started: 2, waiting: 1, running: 0 }, { started: 1, waiting: 0, running: 0 },
    ]);
  });
});

describe("an operator's promotion decides who leaves the in-progress waiters", () => {
  const stages = () => ({
    pipelines: { default: { successStatuses: ["done"], failureStatuses: ["error"], stages: [
      { id: "refinement", run: { agent: "worker" }, concurrency: 5 },
      { id: "implementation", run: { agent: "worker" }, concurrency: 5 },
      { id: "review", run: { agent: "worker" }, concurrency: 5 },
      { id: "merge", concurrency: 5, actions: [{ id: "merge", task: "change.merge" }], "exit-gate": [{ task: "item.criteriaDefined" }] },
    ] } },
  });
  /** One in-progress slot held by an item in implementation, and two waiters in refinement. */
  async function waiters() {
    const context = await setup({ runners: 10, extra: stages });
    const { world } = context;
    world.config.repositories.repo!.inFlight = { limit: 1, from: "implementation" };
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    const holder = world.seed(1, { stage: "implementation", state: "active" });
    world.store.setQueueRank(holder, world.store.nextQueueRank());
    world.store.activateEnrollment(holder);
    world.store.setStageState({ issueId: holder, stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: world.config.hash });
    const waiter = (number: number) => {
      world.items.add(number, ["conveyor", "conveyor:refinement"]);
      const id = world.seed(number, { stage: "refinement", state: "active" });
      world.store.setQueueRank(id, world.store.nextQueueRank());
      world.store.setStageState({ issueId: id, stageId: "refinement", status: "waiting-in-flight", feedbackCycle: 0, configHash: world.config.hash });
      return id;
    };
    const first = waiter(2);
    const second = waiter(3);
    const status = (id: string) => world.store.getStageState(id)?.status;
    const finish = () => world.store.setIssueProjection(holder, { stage: "review", state: "done", warning: null });
    return { ...context, holder, first, second, status, finish };
  }

  test("AC-43.1 with nothing promoted the first waiter in queue order gets the slot", async () => {
    const { scheduler, first, second, status, finish } = await waiters();
    finish();
    scheduler.schedule();
    expect(status(first)).toBe("ready");
    expect(status(second)).toBe("waiting-in-flight");
  });

  test("AC-20.1 a freed in-progress slot goes to the promoted waiter, and the other waits for the new holder", async () => {
    const { world, scheduler, first, second, status, finish } = await waiters();
    world.store.promoteIssue(second);
    finish();
    scheduler.schedule();
    expect(status(second)).toBe("ready");
    expect(world.store.getIssue(second)?.warning).toBeNull();
    expect(status(first)).toBe("waiting-in-flight");
  });

  test("AC-26.1 of two promoted waiters the one promoted first gets the slot", async () => {
    const { world, scheduler, first, second, status, finish } = await waiters();
    world.store.promoteIssue(second);
    world.store.promoteIssue(first);
    finish();
    scheduler.schedule();
    expect(status(second)).toBe("ready");
    expect(status(first)).toBe("waiting-in-flight");
  });

  test("AC-32.1 a promoted waiter does not take a slot while the limit is full", async () => {
    const { world, scheduler, holder, second, status, finish } = await waiters();
    world.store.promoteIssue(second);
    scheduler.schedule();
    expect(status(second)).toBe("waiting-in-flight");
    expect(scheduler.inFlightAdmission(world.store.getIssue(second)!, "implementation")).toBe("Waiting for an in-progress slot in repo: #1");
    expect(world.store.getStageState(holder)?.status).toBe("awaiting-source");
    finish();
    scheduler.schedule();
    expect(status(second)).toBe("ready");
  });
});
