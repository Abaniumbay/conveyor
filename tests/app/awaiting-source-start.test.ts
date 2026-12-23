// An item that advanced waits for the source to show its new stage (`awaiting-source`). These tests
// drive the real service, its tick and its scheduler, and assert that the next stage was claimed and
// ran, in every order the label delivery and the local stage write can happen in.

import { afterEach, describe, expect, test } from "bun:test";

import { isEventOf } from "../../src/events/catalogue";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

type WorldOptions = NonNullable<Parameters<typeof deliveryWorld>[0]>;

let world: DeliveryWorld | null = null;
/** Lets go of whatever a test still holds, so closing the service does not wait for it. */
let releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases) release();
  releases = [];
  await world?.close();
  world = null;
});

/** A point the service stops at until the test lets it go. */
function hold() {
  let release = () => {};
  let arrive = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<true>((resolve) => { arrive = () => resolve(true); });
  releases.push(release);
  return {
    release,
    wait: () => { arrive(); return gate; },
    /** Resolves once the service stops here; fails when it does not come. */
    arrived: async (what: string) => {
      if (!await Promise.race([reached, Bun.sleep(5_000).then(() => false)])) throw new Error(`Timed out waiting for ${what}`);
    },
  };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const stageState = (w: DeliveryWorld) => w.store.getStageState("issue");
const executionEpoch = (w: DeliveryWorld) =>
  (w.store.sqlite().query("SELECT execution_epoch AS epoch FROM stage_states WHERE issue_id = 'issue'").get() as { epoch: number | null }).epoch;
const runsOf = (w: DeliveryWorld, stage: string) => w.store.listIssueRuns("issue").filter((run) => run.stageId === stage);
/** The tasks an executor planned at a stage: only a claimed execution plans any. */
const plannedAt = (w: DeliveryWorld, stage: string) => w.store.events().read({ type: "task.planned" }).filter((event) => isEventOf(event, "task.planned") && event.payload.stage === stage);
const idle = (w: DeliveryWorld) => w.service.activeWork().items.length === 0;

/** Where a test interferes with an advance. */
interface Setup extends WorldOptions {
  /** GitHub does not answer the first issue read after the label write, which is the one the finished run makes. */
  readAfterWriteFails?: boolean;
  /** Runs as the label write returns, before the engine commits the advance. */
  onAdvance?: () => void | Promise<void>;
  /** Holds the next stage's agent, so the stage keeps running. */
  holdNext?: boolean;
}

/** An item at refinement, whose agent the public scheduler starts; the next stage is refinement-review. */
async function refinementWorld(setup: Setup) {
  const { readAfterWriteFails, onAdvance, holdNext, ...options } = setup;
  const next = hold();
  let failRead = false;
  const created = await deliveryWorld({
    publicLifecycle: true,
    ...options,
    afterLabelWrite: async (labels) => {
      if (!labels.includes("conveyor:refinement-review")) return;
      await onAdvance?.();
      failRead = readAfterWriteFails === true;
    },
    onGithubCall: (method) => {
      if (method === "getIssue" && failRead) {
        failRead = false;
        throw new Error("HTTP 502: Bad Gateway");
      }
      return options.onGithubCall?.(method);
    },
    onAgent: ({ stage }) => stage === "refinement" ? undefined : holdNext ? next.wait() : undefined,
  });
  world = created;
  return { w: created, next };
}

/** Starts refinement through the scheduler, without a tick. */
const start = (w: DeliveryWorld) => w.service.syncRepository("conveyor");

function expectAwaiting(w: DeliveryWorld, stage: string): void {
  expect(stageState(w)).toMatchObject({ stageId: stage, status: "awaiting-source" });
  expect(executionEpoch(w)).toBeNull();
  expect(plannedAt(w, stage)).toEqual([]);
  expect(runsOf(w, stage)).toEqual([]);
}

/** Runs refinement to its committed advance while GitHub fails the read that would have started the next stage. */
async function advancedAndWaiting(setup: Setup) {
  const result = await refinementWorld({ readAfterWriteFails: true, ...setup });
  await start(result.w);
  await until(() => stageState(result.w)?.status === "awaiting-source" && idle(result.w), "the advance to commit");
  expectAwaiting(result.w, "refinement-review");
  return result;
}

/** The label delivery of the advance is handled while the previous stage still runs, and then the advance commits. */
async function advancedAfterItsDelivery(setup: Setup) {
  const write = hold();
  const result = await refinementWorld({ managedWebhook: true, ...setup, onAdvance: write.wait });
  const { w } = result;
  await start(w);
  await write.arrived("the label write");
  // The delivery stops the run it finds at the wrong stage and waits for it, so it settles only once the write returned.
  const delivered = w.deliverIssueEvent("labeled", "adv-1");
  await until(() => w.store.getIssue("issue")?.projectedStage === "refinement-review", "the delivery to reach the projection");
  expect(stageState(w)).toMatchObject({ stageId: "refinement", status: "running" });
  write.release();
  await delivered;
  await until(() => idle(w), "the refinement run to end");
  expectAwaiting(w, "refinement-review");
  return result;
}

describe("an advance whose label delivery was handled while the previous stage still ran", () => {
  test("AC-1.1: the first tick after the advance runs the next stage", async () => {
    const { w, next } = await advancedAfterItsDelivery({ holdNext: true });

    await w.service.tick();
    await next.arrived("refinement-review to run");

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
    expect(stageState(w)).toMatchObject({ stageId: "refinement-review", status: "running" });
    expect(executionEpoch(w)).not.toBeNull();
  });

  test("AC-1.2: later ticks do not start the next stage again", async () => {
    const { w, next } = await advancedAfterItsDelivery({ holdNext: true });
    await w.service.tick();
    await next.arrived("refinement-review to run");
    const epoch = executionEpoch(w);

    await w.service.tick();
    await w.service.tick();
    await Bun.sleep(100);

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
    expect(stageState(w)).toMatchObject({ stageId: "refinement-review", status: "running" });
    expect(executionEpoch(w)).toBe(epoch);
  });

  test.each(["review", "ci-gate", "merge"])("AC-1.3: the first tick after the advance into %s runs it", async (stage) => {
    const write = hold();
    world = await deliveryWorld({
      publicLifecycle: true, managedWebhook: true, ciGateStage: true, checkOnlyStageBefore: [stage],
      afterLabelWrite: (labels) => labels.includes(`conveyor:${stage}`) ? write.wait() : undefined,
    });
    const w = world;
    const before = `before-${stage}`;
    w.editLabelsOnGitHub(() => ["conveyor", `conveyor:${before}`]);
    await start(w);
    await write.arrived("the label write");
    const delivered = w.deliverIssueEvent("labeled", "adv-1");
    await until(() => w.store.getIssue("issue")?.projectedStage === stage, "the delivery to reach the projection");
    expect(stageState(w)).toMatchObject({ stageId: before, status: "running" });
    write.release();
    await delivered;
    await until(() => idle(w), `the ${before} run to end`);
    expectAwaiting(w, stage);

    await w.service.tick();
    await until(() => plannedAt(w, stage).length > 0, `${stage} to run`);

    // Without a change to act on the stage stops or returns, so only its own wait is asserted over.
    expect(stageState(w)).not.toMatchObject({ stageId: stage, status: "awaiting-source" });
    expect(w.store.listStageTransitions("issue").filter((entry) => entry.toStage === stage && entry.kind === "advance")).toHaveLength(1);
  });
});

describe("an advance whose label delivery is handled after it committed", () => {
  test("AC-2.1: the delivery runs the next stage, with no tick", async () => {
    const { w, next } = await advancedAndWaiting({ managedWebhook: true, holdNext: true });

    await w.deliverIssueEvent("labeled", "adv-1");
    await next.arrived("refinement-review to run");

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
    expect(stageState(w)).toMatchObject({ stageId: "refinement-review", status: "running" });
    expect(executionEpoch(w)).not.toBeNull();
  });

  test("AC-2.2: a repeated delivery does not start the running stage again", async () => {
    const { w, next } = await advancedAndWaiting({ managedWebhook: true, holdNext: true });
    await w.deliverIssueEvent("labeled", "adv-1");
    await next.arrived("refinement-review to run");
    const epoch = executionEpoch(w);

    await w.deliverIssueEvent("labeled", "adv-2");
    await Bun.sleep(100);

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
    expect(stageState(w)).toMatchObject({ stageId: "refinement-review", status: "running" });
    expect(executionEpoch(w)).toBe(epoch);
  });
});

describe("an advance whose label delivery never arrives", () => {
  test("AC-3.1: the first tick after the advance runs the next stage and writes no labels", async () => {
    const { w, next } = await advancedAndWaiting({ managedWebhook: true, holdNext: true });
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "refinement" });
    const writes = w.labelWrites.length;
    expect(w.store.sqlite().query("SELECT status FROM source_mutations WHERE operation = 'issue.labels.replace'").all()).toEqual([{ status: "succeeded" }]);

    await w.service.tick();
    await next.arrived("refinement-review to run");

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
    expect(stageState(w)).toMatchObject({ stageId: "refinement-review", status: "running" });
    expect(executionEpoch(w)).not.toBeNull();
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "refinement-review", projectedState: "active" });
    expect(w.labelWrites).toHaveLength(writes);
  });

  test("AC-3.2: an item whose source labels do not show its target stage is not started", async () => {
    world = await deliveryWorld({ publicLifecycle: true, managedWebhook: true });
    const w = world;
    w.store.setStageState({ issueId: "issue", stageId: "review", status: "awaiting-source", feedbackCycle: 0, configHash: w.config.hash });

    await w.service.tick();
    await Bun.sleep(100);

    expectAwaiting(w, "review");
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "refinement", projectedState: "active" });
    expect(w.agentRuns).toEqual([]);
  });

  test("AC-3.3: a failed label write starts nothing", async () => {
    let failed = 0;
    const { w } = await refinementWorld({
      managedWebhook: true,
      onGithubCall: (method) => {
        if (method !== "replaceConveyorLabels") return;
        failed += 1;
        throw new Error("HTTP 502: Bad Gateway");
      },
    });
    await start(w);
    await until(() => failed > 0 && idle(w), "the label write to fail");

    await w.service.tick();
    await Bun.sleep(100);

    expect(w.store.sqlite().query("SELECT DISTINCT status FROM source_mutations WHERE operation = 'issue.labels.replace'").all()).toEqual([{ status: "failed" }]);
    expect(w.agentRuns).not.toContain("refinement-review");
    expect(plannedAt(w, "refinement-review")).toEqual([]);
    expect(stageState(w)).toMatchObject({ stageId: "refinement" });
  });
});

describe("an advance in a polling repository", () => {
  test("AC-4.1: the first tick after the advance runs the next stage", async () => {
    const { w, next } = await advancedAndWaiting({ holdNext: true });

    await w.service.tick();
    await next.arrived("refinement-review to run");

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
    expect(stageState(w)).toMatchObject({ stageId: "refinement-review", status: "running" });
    expect(executionEpoch(w)).not.toBeNull();
  });

  test("AC-4.2: a tick that reads the new labels before the advance committed starts nothing; the next one runs the stage", async () => {
    const write = hold();
    const { w, next } = await refinementWorld({ onAdvance: write.wait, holdNext: true });
    await start(w);
    await write.arrived("the label write");

    await w.service.tick();
    expect(stageState(w)).toMatchObject({ stageId: "refinement", status: "running" });
    expect(plannedAt(w, "refinement-review")).toEqual([]);
    write.release();
    await until(() => idle(w), "the refinement run to end");
    expectAwaiting(w, "refinement-review");

    await w.service.tick();
    await next.arrived("refinement-review to run");

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
  });
});

describe("a paused item that waits for its new stage", () => {
  const pause = (labels: string[]) => [...labels, "conveyor:paused"];

  async function expectNotStarted(w: DeliveryWorld): Promise<void> {
    await w.service.tick();
    await Bun.sleep(100);
    expectAwaiting(w, "refinement-review");
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "refinement-review", projectedState: "paused" });
    expect(w.agentRuns).toEqual(["refinement"]);
    expect(w.scriptRuns).toEqual([]);
    expect(w.service.activeWork().items).toEqual([]);
  }

  test("AC-5.1: a tick does not start it in a webhook-managed repository", async () => {
    const { w } = await advancedAndWaiting({ managedWebhook: true });
    w.editLabelsOnGitHub(pause);
    await w.deliverIssueEvent("labeled", "pause-1");

    await expectNotStarted(w);
  });

  test("AC-5.2: a tick does not start it in a polling repository", async () => {
    const { w } = await advancedAndWaiting({ onAdvance: () => world!.editLabelsOnGitHub(pause) });

    await expectNotStarted(w);
  });

  test("AC-5.3: a tick does not start it when the delivery of the paused label never arrived", async () => {
    const { w } = await advancedAndWaiting({ managedWebhook: true });
    w.editLabelsOnGitHub(pause);
    expect(w.store.getIssue("issue")).toMatchObject({ projectedState: "active" });

    await expectNotStarted(w);
  });

  test("AC-5.4: it starts once the paused label is removed", async () => {
    const { w, next } = await advancedAndWaiting({ holdNext: true, onAdvance: () => world!.editLabelsOnGitHub(pause) });
    await expectNotStarted(w);

    w.editLabelsOnGitHub((labels) => labels.filter((label) => label !== "conveyor:paused"));
    await w.service.syncRepository("conveyor");
    await next.arrived("refinement-review to run");

    expect(w.agentRuns).toEqual(["refinement", "refinement-review"]);
    expect(runsOf(w, "refinement-review")).toHaveLength(1);
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "refinement-review", projectedState: "active" });
  });
});
