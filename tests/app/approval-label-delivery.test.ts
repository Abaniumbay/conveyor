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

describe("AC-2: an issue first read with the label", () => {
  test("AC-2.1 waits at review on its first visit", async () => {
    world = await deliveryWorld({ firstRead: true, sourceLabels: ["conveyor", "conveyor:refinement", label("review")] });
    const w = world;
    await w.service.syncRepository("conveyor");
    expect(w.store.getIssue("issue")!.labels).toContain(label("review"));

    await w.drive(80, parked(w));

    expect(parked(w, "review")()).toBe(true);
    expect(transitions(w, "review", "merge")).toEqual([]);
  });
});

describe("AC-3, AC-4: labels of two stages", () => {
  test("AC-3.1 the item waits at the first of them", async () => {
    const w = await labelled([label("review"), label("merge")]);
    await w.drive(80, parked(w));

    expect(parked(w, "review")()).toBe(true);
    expect(w.store.listStageTransitions("issue").filter((transition) => transition.toStage === "merge")).toEqual([]);
  });

  test("AC-4.1 once approved at the first it waits again at the second, keeping both labels", async () => {
    const w = await labelled([label("review"), label("merge")]);
    await w.drive(80, parked(w));
    w.service.approveManualGate("issue", "review", null, PERSON);
    await w.service.eventsSettled();
    await w.drive(80, parked(w, "merge"));

    expect(w.store.executions().getCursor("issue")).toMatchObject({ stage: "merge", list: "exit-gate", state: "pending" });
    expect(w.sourceLabels()).toEqual(expect.arrayContaining([label("review"), label("merge")]));
    // The board approval is the last gate of the merge stage, after its merge action: the change is merged, the stage is not left.
    expect(w.host.merges).toHaveLength(1);
    expect(transitions(w, "merge", "deploy")).toEqual([]);

    w.service.approveManualGate("issue", "merge", null, PERSON);
    await w.service.eventsSettled();
    await w.drive(80, () => w.store.getIssue("issue")!.projectedStage === "deploy");
    expect(transitions(w, "merge", "deploy")).toHaveLength(1);
  });
});

describe("AC-5: no label, no wait", () => {
  test("AC-5.1 review is left when its exit gate passes", async () => {
    world = await deliveryWorld();
    const w = world;
    const seen: Array<string | null | undefined> = [];
    await w.drive(80, () => { seen.push(w.store.executions().getCursor("issue")?.taskInstanceId); return w.store.getIssue("issue")!.projectedStage === "merge"; });

    expect(transitions(w, "review", "merge")).toHaveLength(1);
    expect(seen).not.toContain("board-approval");
    expect(w.store.sqlite().query("SELECT COUNT(*) AS count FROM board_approvals").get()).toEqual({ count: 0 });
  });

  test("AC-5.2 the label of another stage does not hold this one", async () => {
    const w = await labelled([label("merge")]);
    await w.drive(80, parked(w));

    expect(transitions(w, "review", "merge")).toHaveLength(1);
    expect(parked(w, "merge")()).toBe(true);
    expect(transitions(w, "merge", "deploy")).toEqual([]);
  });
});

describe("AC-6: removing the label releases a waiting item", () => {
  test("AC-6.1 the item leaves review without an approval", async () => {
    const w = await labelled([label("review")]);
    await w.drive(80, parked(w));

    w.editLabelsOnGitHub((labels) => labels.filter((entry) => entry !== label("review")));
    await w.service.syncRepository("conveyor");
    await w.service.eventsSettled();
    await w.drive(80, () => w.store.getIssue("issue")!.projectedStage === "merge");

    expect(transitions(w, "review", "merge")).toHaveLength(1);
    expect(w.store.sqlite().query("SELECT COUNT(*) AS count FROM board_approvals").get()).toEqual({ count: 0 });
    expect(w.store.events().read({ type: "gate.boardApproved" })).toEqual([]);
  });
});

describe("AC-7, AC-8: a label that arrives while the item leaves the stage", () => {
  test("AC-7.1 a label first seen during review's exit gate is honoured, and the gate is read again", async () => {
    let epochAtLabel: number | null = null;
    world = await deliveryWorld({
      onHostCall: async (method) => {
        const cursor = world?.store.executions().getCursor("issue");
        if (epochAtLabel !== null || method !== "listReviewThreadStates" || cursor?.stage !== "review" || cursor.list !== "exit-gate") return;
        epochAtLabel = cursor.stageEpoch;
        world!.editLabelsOnGitHub((labels) => [...labels, label("review")]);
        await world!.service.syncRepository("conveyor");
      },
    });
    const w = world;
    await w.drive(80, () => parked(w)() || w.store.getIssue("issue")!.projectedStage === "merge");

    expect(epochAtLabel).not.toBeNull();
    expect(parked(w, "review")()).toBe(true);
    expect(w.store.executions().getCursor("issue")!.stageEpoch).toBeGreaterThan(epochAtLabel!);
    expect(transitions(w, "review", "merge")).toEqual([]);
  });

  test("AC-8.1 a label first seen after the move out of review was recorded does not undo it", async () => {
    let added = false;
    world = await deliveryWorld({
      // The window between the move being recorded as pending and its label write: the source still shows review.
      beforeLabelWrite: async (requested) => {
        if (added || !requested.includes("conveyor:merge")) return;
        added = true;
        world!.editLabelsOnGitHub((current) => [...current, label("review")]);
        await world!.service.syncRepository("conveyor");
      },
    });
    const w = world;
    await w.drive(80, () => added && w.store.getIssue("issue")!.projectedStage === "merge");

    expect(w.store.getIssue("issue")!.projectedStage).toBe("merge");
    expect(parked(w, "review")()).toBe(false);
    expect(w.store.sqlite().query("SELECT COUNT(*) AS count FROM board_approvals").get()).toEqual({ count: 0 });
  });

  test("AC-8.2 a label first seen while the move out of review is pending does not fence review's exit gate", async () => {
    let epochBefore: number | null = null;
    let epochAfter: number | null = null;
    world = await deliveryWorld({
      onHostCall: async (method) => {
        const cursor = world?.store.executions().getCursor("issue");
        if (epochBefore !== null || method !== "listReviewThreadStates" || cursor?.stage !== "review" || cursor.list !== "exit-gate") return;
        epochBefore = cursor.stageEpoch;
        // The move out of review is already recorded; its label write has not happened, so the source still shows review.
        world!.store.beginStageTransition({
          id: "pending-review-move", issueId: "issue", fromStage: "review", toStage: "merge", kind: "advance", sourceMutationId: null,
          detail: { reason: "advance", requiredFixes: [], resultStatus: null, actor: { name: "Conveyor", title: "Orchestrator" } },
        });
        world!.editLabelsOnGitHub((current) => [...current, label("review")]);
        await world!.service.syncRepository("conveyor");
        epochAfter = world!.store.executions().getCursor("issue")!.stageEpoch;
        world!.store.failStageTransition("pending-review-move");
      },
    });
    const w = world;
    await w.drive(80, () => epochAfter !== null);

    expect(epochBefore).not.toBeNull();
    expect(epochAfter).toBe(epochBefore);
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
  test("AC-14.1 every forward move keeps every approval label", async () => {
    const approvals = [label("review"), label("merge"), label("deploy")];
    const w = await labelled(approvals);
    await w.drive(80, parked(w));

    expect(w.labelWrites.length).toBeGreaterThan(3);
    for (const write of w.labelWrites) expect(write).toEqual(expect.arrayContaining(approvals));
    expect(w.sourceLabels()).toEqual(expect.arrayContaining(approvals));
  });

  test("AC-14.2 the move into the last stage and its done label keep them", async () => {
    const w = await labelled([label("merge")]);
    await w.drive(80, parked(w, "merge"));
    w.service.approveManualGate("issue", "merge", null, PERSON);
    await w.service.eventsSettled();
    await w.drive(120);

    expect(w.sourceLabels()).toEqual(expect.arrayContaining([label("merge"), "conveyor:done"]));
  });

  test("AC-15.1 a return to an earlier stage keeps every approval label", async () => {
    const approvals = [label("review"), label("merge")];
    world = await deliveryWorld({ review: ({ count }) => count === 1 ? { status: "changes-requested", finding: { path: "feature.txt", line: 1 } } : undefined });
    const w = world;
    w.editLabelsOnGitHub((labels) => [...labels, ...approvals]);
    await w.service.syncRepository("conveyor");
    await w.drive(80, () => w.agentRuns.filter((stage) => stage === "review").length >= 1 && w.store.getIssue("issue")!.projectedStage === "implementation");

    expect(w.labelWrites.at(-1)).toEqual(expect.arrayContaining([...approvals, "conveyor:implementation"]));
    expect(w.sourceLabels()).toEqual(expect.arrayContaining([...approvals, "conveyor:implementation"]));
  });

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

describe("AC-15.2: an operator's retry keeps approval labels", () => {
  test("a retry of a stopped item to its stage keeps the approval labels", async () => {
    const approvals = [label("review"), label("merge")];
    world = await deliveryWorld({ review: () => ({ blocked: "needs a person" }) });
    const w = world;
    w.editLabelsOnGitHub((labels) => [...labels, ...approvals]);
    await w.service.syncRepository("conveyor");
    await w.drive(80, () => w.sourceLabels().includes("conveyor:blocked"));
    w.readSourceAfterWrites();
    await w.service.syncRepository("conveyor");
    expect(w.store.getIssue("issue")!.projectedState).toBe("blocked");

    await w.service.retryIssue("issue", "try again", "operator");

    expect(w.sourceLabels()).toEqual(expect.arrayContaining([...approvals, "conveyor:review"]));
    expect(w.sourceLabels()).not.toContain("conveyor:blocked");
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

describe("AC-21, AC-37: stage ids and aliases come from the configuration", () => {
  test("AC-21.1 a stage id that is not a packaged one waits at its own approval", async () => {
    const w = await labelled([label("before-review")], { checkOnlyStageBefore: ["review"] });
    await w.drive(80, parked(w));

    expect(parked(w, "before-review")()).toBe(true);
    w.service.approveManualGate("issue", "before-review", null, PERSON);
    await w.service.eventsSettled();
    await w.drive(80, () => w.store.getIssue("issue")!.projectedStage === "review");
    expect(w.store.getIssue("issue")!.projectedStage).toBe("review");
  });

  test("AC-37.1 an alias label makes the stage wait", async () => {
    const w = await labelled(["conveyor:signoff-review"], { approvalAliases: { review: "conveyor:signoff-review" } });
    await w.drive(80, parked(w));

    expect(parked(w, "review")()).toBe(true);
  });

  test("AC-37.2 the alias belongs to its stage only", async () => {
    const w = await labelled(["conveyor:signoff-review"], { approvalAliases: { review: "conveyor:signoff-review" } });
    const stages = new Set<string>();
    await w.drive(80, () => { stages.add(w.store.executions().getCursor("issue")?.stage ?? ""); return parked(w)(); });

    expect(transitions(w, "implementation", "quality").length + transitions(w, "implementation", "review").length).toBeGreaterThan(0);
    expect(parked(w, "review")()).toBe(true);
    expect(stages.has("merge")).toBe(false);
  });
});

describe("a stage whose workflow label has the approval form", () => {
  test("a move out of it keeps no approval label for it, and the next sync keeps the item done", async () => {
    const last = "review:approval-required";
    world = await deliveryWorld({
      renameStages: { merge: last },
      approvalAliases: { [last]: "conveyor:signoff-last", review: "conveyor:signoff-review" },
    });
    const w = world;
    await w.drive(120, () => w.store.getIssue("issue")!.projectedStage === last);
    await w.drive(120);
    await w.service.syncRepository("conveyor");

    expect(w.store.getIssue("issue")!.projectedState).toBe("done");
    expect(w.sourceLabels()).not.toContain(`conveyor:${last}`);
  });
});
