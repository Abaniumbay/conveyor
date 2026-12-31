import { afterEach, expect, test } from "bun:test";

import { childPlanningWorld, type ChildPlanningOptions, type ChildPlanningWorld } from "../support/child-planning-world";

let world: ChildPlanningWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const start = async (options: ChildPlanningOptions = {}): Promise<ChildPlanningWorld> => {
  world = await childPlanningWorld(options);
  await world.runBreakdown();
  return world;
};
const child = (w: ChildPlanningWorld, number: number) => w.store.getIssue(`issue-${number}`)!;
const status = (w: ChildPlanningWorld, number: number) => w.service.liveIssueStatus(`issue-${number}`);

test("AC-1.1 children created by work breakdown are enrolled and start planning without the reconcile timer", async () => {
  const w = await start();
  await w.until(() => w.planningRuns.length >= 2, "both children to start planning");
  expect([...w.planningRuns].sort()).toEqual([101, 102]);
  for (const number of [101, 102]) {
    expect(child(w, number)).toMatchObject({ projectedStage: "planning", projectedState: "active" });
    expect(child(w, number).queueRank).not.toBeNull();
    expect(w.store.getStageState(`issue-${number}`)?.stageId).toBe("planning");
  }
  // The parent is a roll-up and is not launched again.
  expect(w.store.getStageState("issue-1")?.stageId).toBe("planning");
  expect(w.planningRuns).not.toContain(1);
});

test("AC-1.3 only the child without a blocker starts; its dependent waits, is named on the board, and starts once the blocker is done", async () => {
  const w = await start({ entries: [{ id: "a", title: "Child A" }, { id: "b", title: "Child B", dependsOn: ["a"] }] });
  expect(w.store.listDependencies("issue-102")).toEqual(["issue-101"]);
  await w.until(() => w.planningRuns.length === 1, "child a to start planning");
  expect(w.planningRuns).toEqual([101]);
  expect(status(w, 102)).toMatchObject({ kind: "waiting", reason: "Waiting for dependencies: #101" });
  // The blocker is done (the dependency rule's `after` stage has passed); a requeue stands in for the event that wakes the dependent.
  w.store.setIssueProjection("issue-101", { stage: "planning", state: "done", warning: null });
  w.store.events().append("item.requeued", { reason: "retry" }, { issueId: "issue-102" });
  await w.until(() => w.planningRuns.length === 2, "child b to start planning");
  expect(w.planningRuns).toEqual([101, 102]);
});
