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

test("AC-1.2 each child is enrolled when it is created: ranked in plan order, linked to its parent", async () => {
  const w = await start({ planningConcurrency: 1, runners: 1 });
  await w.until(() => w.planningRuns.length >= 1, "a child to start planning");
  const [first, second] = [child(w, 101), child(w, 102)];
  expect(first.parentId).toBe("issue-1");
  expect(second.parentId).toBe("issue-1");
  expect(first.queueRank).not.toBeNull();
  expect(second.queueRank).not.toBeNull();
  expect(first.queueRank!).toBeLessThan(second.queueRank!);
  expect([first.projectedStage, second.projectedStage]).toEqual(["planning", "planning"]);
  expect(w.store.getStageState("issue-101")?.status).toBe("running");
  expect(w.store.getStageState("issue-102")?.status).toBe("ready");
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

test("AC-1.4 a full planning stage holds the other child, names the holder, and releases it when the run ends", async () => {
  const w = await start({ planningConcurrency: 1 });
  await w.until(() => w.planningRuns.length === 1, "one child to start planning");
  expect(w.planningRuns).toEqual([101]);
  expect(status(w, 102)).toMatchObject({ kind: "queued", reason: "planning slots 1/1 busy: #101" });
  w.releaseNextPlanning();
  await w.until(() => w.planningRuns.length === 2, "the second child to start planning");
  expect(w.planningRuns).toEqual([101, 102]);
});

test("AC-1.5 settings.runners holds the other child and releases it when the run ends", async () => {
  const w = await start({ runners: 1 });
  await w.until(() => w.planningRuns.length === 1, "one child to start planning");
  expect(status(w, 102)).toMatchObject({ kind: "queued", reason: "global runner slots 1/1 busy: #101" });
  w.releaseNextPlanning();
  await w.until(() => w.planningRuns.length === 2, "the second child to start planning");
});

test("AC-1.6 the repository's concurrency holds the other child and releases it when the run ends", async () => {
  const w = await start({ repositoryConcurrency: 1 });
  await w.until(() => w.planningRuns.length === 1, "one child to start planning");
  expect(status(w, 102)).toMatchObject({ kind: "queued", reason: "conveyor slots 1/1 busy: #101" });
  w.releaseNextPlanning();
  await w.until(() => w.planningRuns.length === 2, "the second child to start planning");
});

test("AC-1.7 a blocker of the parent holds a child at planning, the board names it, and the child starts once it is done", async () => {
  const w = await start({ planningConcurrency: 1 });
  await w.until(() => w.planningRuns.length === 1, "one child to start planning");
  // Someone makes #9 a blocker of the parent while its second child waits for a planning slot.
  w.blockParent(9);
  expect(child(w, 102).queueRank).not.toBeNull();
  expect(status(w, 102)).toMatchObject({ kind: "waiting", reason: "Waiting: parent #1 is blocked by #9" });
  w.releaseNextPlanning();
  await w.until(() => w.store.getIssue("issue-101")?.projectedStage !== "planning", "the first child to leave planning");
  expect(w.planningRuns).toEqual([101]);
  w.store.setIssueProjection("issue-9", { stage: "implementation", state: "done", warning: null });
  w.store.events().append("item.requeued", { reason: "retry" }, { issueId: "issue-102" });
  await w.until(() => w.planningRuns.includes(102), "the second child to start planning");
});

test("AC-1.8 running work breakdown again creates no second child, keeps the ranks and starts no child twice", async () => {
  const w = await start();
  await w.until(() => w.planningRuns.length >= 2, "both children to start planning");
  const ranks = [child(w, 101).queueRank, child(w, 102).queueRank];
  const onboarded = () => (w.store.sqlite().query("SELECT COUNT(*) AS n FROM stage_transitions WHERE issue_id IN ('issue-101', 'issue-102') AND kind = 'onboarded'").get() as { n: number }).n;
  const before = onboarded();
  await w.runBreakdownAgain();
  expect(w.created).toEqual([101, 102]);
  expect([child(w, 101).queueRank, child(w, 102).queueRank]).toEqual(ranks);
  expect(w.planningRuns.length).toBe(2);
  expect(onboarded()).toBe(before);
}, 20_000);
