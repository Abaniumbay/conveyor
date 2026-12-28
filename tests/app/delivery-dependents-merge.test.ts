import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
// The clock is the test's: it stands still, so how far ahead a parked wake-up is does not depend on how long the test took.
const FROZEN_MS = Date.parse("2030-01-01T00:00:00.000Z");
afterEach(async () => {
  setSystemTime();
  await world?.close();
  world = null;
});

/** The packaged pipeline in the delivery world; blockers are other open issues of the same repository. */
async function setup() {
  setSystemTime(new Date(FROZEN_MS));
  world = await deliveryWorld();
  const w = world;
  const stages = w.config.plans!.find((plan) => plan.repositoryId === "conveyor")!.stages.map((stage) => stage.id);
  const blocker = (id: string, number: number, stage: string, repositoryId = "conveyor") => {
    w.store.upsertIssue({ id, repositoryId, sourceNumber: number, sourceUrl: "u", title: id, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    w.store.setIssueProjection(id, { stage, state: "active", warning: null });
  };
  const move = (id: string, stage: string) => w.store.setIssueProjection(id, { stage, state: "active", warning: null });
  const cursor = () => w.store.executions().getCursor("issue");
  const stageId = () => w.store.getStageState("issue")?.stageId;
  return { w, stages, blocker, move, cursor, stageId, block: (...ids: string[]) => w.store.replaceRelationships("issue", null, ids) };
}

describe("the packaged dependencies gate releases at merge", () => {
  test("AC-2.1 a blocker still at verify and open passes the gate", async () => {
    const t = await setup();
    t.blocker("b1", 7, "verify");
    t.block("b1");
    await t.w.step();
    expect(t.cursor()).toBeNull();
    expect(t.stageId()).not.toBe("refinement");
    expect(t.w.agentRuns.filter((stage) => stage === "refinement")).toHaveLength(1);
    expect(t.w.store.getIssue("b1")?.sourceState).toBe("open");
  });

  test("AC-2.2 with several blockers the gate passes only when every one is past merge", async () => {
    const t = await setup();
    t.blocker("b1", 7, "verify");
    t.blocker("b2", 8, "merge");
    t.block("b1", "b2");
    await t.w.step();
    expect(t.cursor()).toMatchObject({ taskInstanceId: "dependencies", state: "pending" });
    expect(t.stageId()).toBe("refinement");
    t.move("b2", "deploy");
    await t.w.step();
    expect(t.cursor()).toBeNull();
    expect(t.stageId()).not.toBe("refinement");
  });

  test("AC-2.3a a closed blocker still counts", async () => {
    const t = await setup();
    t.blocker("b1", 7, "planning");
    t.w.store.upsertIssue({ ...t.w.store.getIssue("b1")!, sourceState: "closed" });
    t.block("b1");
    await t.w.step();
    expect(t.cursor()).toBeNull();
    expect(t.stageId()).not.toBe("refinement");
  });

  test("AC-2.3b a blocker whose pipeline is unknown or has no merge stage counts only when closed", async () => {
    const t = await setup();
    t.w.store.upsertRepository({ id: "other", configName: "other", source: "github", address: "owner/other", folder: t.w.root, configHash: t.w.config.hash });
    t.blocker("b1", 7, "verify", "other");
    t.block("b1");
    await t.w.step();
    expect(t.cursor()).toMatchObject({ taskInstanceId: "dependencies", state: "pending" });
    expect(t.stageId()).toBe("refinement");
    t.w.store.upsertIssue({ ...t.w.store.getIssue("b1")!, sourceState: "closed" });
    await t.w.step();
    expect(t.cursor()).toBeNull();
    expect(t.stageId()).not.toBe("refinement");
  });
});

describe("a parked packaged dependencies gate wakes when its blocker moves", () => {
  async function parked(...blockers: Array<[string, string]>) {
    const t = await setup();
    blockers.forEach(([id, stage], index) => t.blocker(id, 7 + index, stage));
    t.block(...blockers.map(([id]) => id));
    await t.w.step();
    expect(t.cursor()).toMatchObject({ taskInstanceId: "dependencies", state: "pending" });
    expect(Date.parse(t.cursor()!.wakeAt!) - FROZEN_MS).toBeGreaterThan(60_000);
    return t;
  }

  test("AC-5.1 the last unmet blocker passing merge makes the item due, and the rerun advances it", async () => {
    const t = await parked(["b1", "merge"]);
    t.move("b1", "deploy");
    await t.w.service.eventsSettled();
    expect(Date.parse(t.cursor()!.wakeAt!)).toBeLessThanOrEqual(FROZEN_MS);
    await t.w.step();
    expect(t.cursor()).toBeNull();
    expect(t.stageId()).not.toBe("refinement");
    expect(t.w.store.getIssue("b1")?.sourceState).toBe("open");
  });

  test("AC-5.2 a blocker still at merge parks the gate again with a fresh fallback", async () => {
    const t = await parked(["b1", "review"]);
    t.move("b1", "merge");
    await t.w.service.eventsSettled();
    await t.w.step();
    expect(t.stageId()).toBe("refinement");
    expect(t.cursor()).toMatchObject({ taskInstanceId: "dependencies", state: "pending" });
    expect(Date.parse(t.cursor()!.wakeAt!) - FROZEN_MS).toBeGreaterThan(60_000);
  });

  test("AC-5.3 with several blockers the gate passes when the last unmet one passes merge", async () => {
    const t = await parked(["b1", "verify"], ["b2", "review"]);
    t.move("b2", "deploy");
    await t.w.service.eventsSettled();
    expect(Date.parse(t.cursor()!.wakeAt!)).toBeLessThanOrEqual(FROZEN_MS);
    await t.w.step();
    expect(t.cursor()).toBeNull();
    expect(t.stageId()).not.toBe("refinement");
  });
});
