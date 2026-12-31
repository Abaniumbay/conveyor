import { afterEach, expect, test } from "bun:test";

import { deliveryWorld, REQUIRED_DESCRIPTION, type DeliveryWorld } from "../support/delivery-world";
import { dashboardViews } from "../support/dashboard";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

test("a fresh item runs the whole reference delivery pipeline and ends done", async () => {
  world = await deliveryWorld();
  const w = world;
  await w.drive();

  expect([...new Set(w.executed)]).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation", "quality", "review", "merge", "deploy", "verify", "cleanup"]);
  expect(w.agentRuns).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation", "review"]);
  expect(w.scriptRuns).toEqual(["deploy", "verify"]);
  expect(w.store.getStageState("issue")?.status).toBe("done");
  expect(w.store.getActiveWorkspace("issue")).toBeNull();

  const { checkpoints } = w.store.executions().getContext("issue")!.context;
  expect(w.host.headSha).toMatch(/^[0-9a-f]{40}$/);
  expect(checkpoints.ciPassed?.sha).toBe(w.host.headSha);
  expect(checkpoints.reviewPassed?.sha).toBe(w.host.headSha);
  expect(w.host.merges).toHaveLength(1);
  expect(w.host.merges[0]!.expectedHeadSha).toBe(w.host.headSha);
  expect(w.store.criterionTestEvidence("issue")).toMatchObject([{
    criterionId: "works", baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: w.host.headSha,
    tests: [{ name: "feature", file: "feature.txt", line: 1 }],
  }]);
});

test("a repository pause defers a completed in-flight transition and resumes it once", async () => {
  world = await deliveryWorld();
  const w = world;
  const originalHash = w.store.getStageState("issue")!.configHash;

  w.store.pauseRepository("conveyor", "operator", "Conserve CI time");
  await expect(w.drive(1)).rejects.toThrow("item did not finish");

  const transition = w.store.listStageTransitions("issue")[0]!;
  expect(w.store.getStageState("issue")).toMatchObject({
    stageId: "refinement",
    status: "ready",
    configHash: originalHash,
  });
  expect(transition).toMatchObject({ fromStage: "refinement", status: "pending" });
  expect(w.store.getSourceMutation(transition.sourceMutationId!)).toMatchObject({ status: "pending" });
  expect(w.store.getIssue("issue")?.warning).toContain("Repository is paused");
  expect(w.agentRuns).toEqual(["refinement"]);
  expect(w.labelWrites).toEqual([]);

  w.store.resumeRepository("conveyor");
  await w.drive();

  expect(w.agentRuns.filter((stage) => stage === "refinement")).toEqual(["refinement"]);
  expect(w.labelWrites.filter((labels) => labels.includes("conveyor:refinement-review"))).toHaveLength(1);
  expect(w.store.listStageTransitions("issue")).toContainEqual(expect.objectContaining({ id: transition.id, status: "completed" }));
});

test("a required-CI failure returns to implementation once and the item passes the gate on the new head", async () => {
  world = await deliveryWorld({ ciFailsFirstHead: "not ok 1 - feature fails" });
  const w = world;
  await w.drive();

  expect(w.agentRuns.filter((stage) => stage === "implementation")).toEqual(["implementation", "implementation"]);
  expect(w.store.getStageState("issue")?.status).toBe("done");
  expect(w.store.listStageTransitions("issue").filter((transition) => transition.kind === "stopped")).toEqual([]);
  expect(w.labelWrites.flat()).not.toContain("conveyor:needs-intervention");
  expect(w.store.executions().getContext("issue")!.context.checkpoints.ciPassed?.sha).toBe(w.host.headSha);
  expect([...new Set(w.executed)]).toContain("review");
});
