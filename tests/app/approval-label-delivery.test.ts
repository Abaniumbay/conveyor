import { afterEach, describe, expect, test } from "bun:test";

import { evaluateIssueState, preservedLabels } from "../../src/core/issue-state";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const label = (stage: string) => `conveyor:${stage}:approval-required`;
const PERSON = { id: "u1", username: "person" };

/** Whether the item waits at the board-approval gate of `stage` (any stage when omitted). */
const parked = (w: DeliveryWorld, stage?: string) => () => {
  const cursor = w.store.executions().getCursor("issue");
  return cursor?.list === "exit-gate" && cursor.taskInstanceId === "board-approval" && cursor.state === "pending" && (stage === undefined || cursor.stage === stage);
};
const transitions = (w: DeliveryWorld, from: string, to: string) =>
  w.store.listStageTransitions("issue").filter((transition) => transition.fromStage === from && transition.toStage === to && transition.status === "completed");
const approvalOf = (w: DeliveryWorld, stage: string) => {
  const cursor = w.store.executions().getCursor("issue")!;
  return w.store.manualGates().getBoardApproval("issue", stage, cursor.stageEpoch, cursor.attempt);
};

/** A world whose source item carries `labels` besides the enrollment and refinement labels, read by a sync. */
async function labelled(labels: string[], options: Parameters<typeof deliveryWorld>[0] = {}): Promise<DeliveryWorld> {
  world = await deliveryWorld(options);
  const w = world;
  w.editLabelsOnGitHub((current) => [...current, ...labels]);
  await w.service.syncRepository("conveyor");
  return w;
}

describe("AC-1: the label makes review wait for a board approval", () => {
  test("AC-1.1 the item parks at review's board approval and does not reach merge", async () => {
    const w = await labelled([label("review")]);
    await w.drive(80, parked(w));

    expect(w.store.executions().getCursor("issue")).toMatchObject({ stage: "review", list: "exit-gate", taskInstanceId: "board-approval", state: "pending" });
    expect(w.store.getIssue("issue")!.projectedStage).toBe("review");
    expect(transitions(w, "review", "merge")).toEqual([]);
    expect(approvalOf(w, "review")).toBeNull();
    expect(w.sourceLabels()).toContain(label("review"));
  });

  test("AC-1.2 only a person's approval from the dashboard command ends the wait", async () => {
    const w = await labelled([label("review")]);
    await w.drive(80, parked(w));
    for (let step = 0; step < 3; step++) await w.step();
    expect(parked(w, "review")()).toBe(true);
    expect(transitions(w, "review", "merge")).toEqual([]);

    const cursor = w.store.executions().getCursor("issue")!;
    w.service.approveManualGate("issue", "review", null, PERSON);
    await w.service.eventsSettled();
    await w.drive(80, () => w.store.getIssue("issue")!.projectedStage === "merge");

    expect(w.store.manualGates().getBoardApproval("issue", "review", cursor.stageEpoch, cursor.attempt)).toMatchObject({ accountName: "person" });
    expect(transitions(w, "review", "merge")).toHaveLength(1);
  });
});

describe("AC-9: each visit needs its own approval", () => {
  test("AC-9.1 a return to review waits for a new approval", async () => {
    // Merge finds an unresolved review thread of a person and returns the item; the thread is settled before the re-review.
    const thread = { providerKey: "thread:H1", author: "maintainer", url: "https://example.test/thread/h1", counted: true, resolved: false, comments: [{ counted: true, own: false }] };
    const w = await labelled([label("review")], {
      onExecute: async (event) => {
        if (event.stage === "merge" && event.count === 1) event.host.extraThreads.push(thread);
        if (event.stage === "implementation" && event.count >= 3) event.host.extraThreads.length = 0;
      },
    });
    await w.drive(80, parked(w));
    const first = w.store.executions().getCursor("issue")!;
    w.service.approveManualGate("issue", "review", null, PERSON);
    await w.service.eventsSettled();
    await w.drive(80, () => w.store.getIssue("issue")!.projectedStage === "merge");

    await w.drive(120, () => { const cursor = w.store.executions().getCursor("issue"); return parked(w, "review")() && cursor!.stageEpoch !== first.stageEpoch; });

    const second = w.store.executions().getCursor("issue")!;
    expect(`${second.stageEpoch}:${second.attempt}`).not.toBe(`${first.stageEpoch}:${first.attempt}`);
    expect(w.store.manualGates().getBoardApproval("issue", "review", second.stageEpoch, second.attempt)).toBeNull();
    expect(w.host.merges).toEqual([]);
  });
});

describe("AC-14 to AC-16: Conveyor's label writes keep approval labels", () => {

  test("AC-16.1 stopping with a state label keeps every approval label", async () => {
    const approvals = [label("review"), label("merge")];
    world = await deliveryWorld({ review: () => ({ blocked: "needs a person" }) });
    const w = world;
    w.editLabelsOnGitHub((labels) => [...labels, ...approvals]);
    await w.service.syncRepository("conveyor");
    await w.drive(80, () => w.sourceLabels().includes("conveyor:blocked"));

    expect(w.sourceLabels()).toEqual(expect.arrayContaining(["conveyor:blocked", "conveyor:review", ...approvals]));
  });
});

describe("AC-18: an approval label naming no stage", () => {
  const unknown = "conveyor:nonesuch:approval-required";

  test("AC-18.1 the item stays active and runs on", async () => {
    const w = await labelled([unknown]);
    expect(w.store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "refinement" });
    await w.drive(80, () => w.store.getIssue("issue")!.projectedStage === "implementation");

    expect(w.store.getIssue("issue")!.projectedState).toBe("active");
    expect(w.store.listStageTransitions("issue").filter((transition) => transition.kind === "stopped")).toEqual([]);
    expect(w.sourceLabels()).toContain(unknown);
  });

  test("AC-18.2 evaluateIssueState is eligible with one warning naming the label; another unknown conveyor label is still inconsistent", () => {
    const labels = {
      enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" },
      metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
    };
    const evaluate = (sourceLabels: string[]) => evaluateIssueState({ sourceState: "open", sourceLabels, labels, stages: ["implementation", "review"], expectedPostMergeClosure: false });

    const approval = evaluate(["conveyor", "conveyor:implementation", unknown]);
    expect(approval).toMatchObject({ mode: "active", eligible: true, stage: "implementation" });
    expect(approval.warnings).toEqual([expect.stringContaining(unknown)]);
    expect(evaluate(["conveyor", "conveyor:implementation", "conveyor:nonesuch"]).mode).toBe("inconsistent");
  });

  test("a workflow label of the approval form gives no unknown-approval warning", () => {
    const labels = {
      enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" },
      metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      approvals: { gate: "conveyor:gate-signoff", "gate:approval-required": "conveyor:gate-signoff-2" },
    };
    const state = evaluateIssueState({ sourceState: "open", sourceLabels: ["conveyor", "conveyor:gate:approval-required"], labels, stages: ["gate", "gate:approval-required"], expectedPostMergeClosure: false });
    expect(state).toMatchObject({ mode: "active", eligible: true, stage: "gate:approval-required", warnings: [] });
  });
});

describe("an approval-form label that is another pipeline's workflow label", () => {
  const labels = {
    enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" },
    metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
    approvals: { work: "conveyor:work:approval-required", "gate:approval-required": "conveyor:signoff-gate" },
  };
  const foreign = "conveyor:gate:approval-required";

  test("the item stays active with a warning, and a write keeps the label", () => {
    const state = evaluateIssueState({ sourceState: "open", sourceLabels: ["conveyor", "conveyor:work", foreign], labels, stages: ["work"], expectedPostMergeClosure: false });
    expect(state).toMatchObject({ mode: "active", eligible: true, stage: "work" });
    expect(state.warnings).toEqual([expect.stringContaining(foreign)]);
    expect(preservedLabels(labels, ["conveyor", "conveyor:work", foreign], "work")).toContain(foreign);
  });

  test("an item at its implicit first stage keeps the label, and an item at its own approval-form stage keeps only the foreign one", () => {
    expect(preservedLabels(labels, ["conveyor", foreign], null)).toContain(foreign);
    const two = ["conveyor", "conveyor:local:approval-required", foreign];
    const kept = preservedLabels(labels, two, "local:approval-required");
    expect(kept).toContain(foreign);
    expect(kept).not.toContain("conveyor:local:approval-required");
  });

  test("a label of another pipeline's approval gives a warning on an item of this pipeline", () => {
    const other = "conveyor:work:approval-required";
    const state = evaluateIssueState({ sourceState: "open", sourceLabels: ["conveyor", "conveyor:ship", other], labels, stages: ["ship"], expectedPostMergeClosure: false });
    expect(state).toMatchObject({ mode: "active", eligible: true, stage: "ship" });
    expect(state.warnings).toEqual([expect.stringContaining(other)]);
  });

  test("the item's own workflow label of the approval form is still dropped by a write", () => {
    expect(preservedLabels(labels, ["conveyor", foreign], "gate:approval-required")).not.toContain(foreign);
  });
});
