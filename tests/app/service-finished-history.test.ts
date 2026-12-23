// The service's routine reconcile and tick over a large finished backlog (#966): the helpers on the tick
// path read live work by index, a reopened historical issue is picked up and run, and an awaiting-source
// item is released within one tick. SQLite is real; only the item source, code host, CI and agent are fakes.

import { afterEach, describe, expect, test } from "bun:test";

import { isEventOf } from "../../src/events/catalogue";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";
import { finishedIdsRead, plansOf, recordStatements, seedFinishedHistory, unindexedScans } from "../support/finished-history";

import { log } from "../../src/log/logger";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function backlogWorld(options: NonNullable<Parameters<typeof deliveryWorld>[0]>, count = 2000) {
  const w = await deliveryWorld({ publicLifecycle: true, ...options });
  world = w;
  const finished = seedFinishedHistory(w.store, { count, repositoryId: "conveyor", stageId: "merge", configHash: w.config.hash });
  return { w, finished };
}

const record = async (w: DeliveryWorld, run: () => Promise<unknown>) => {
  const recorder = recordStatements(w.store);
  try { await run(); } finally { recorder.stop(); }
  return recorder.statements;
};
const planned = (w: DeliveryWorld, stage: string) => w.store.events().read({ type: "task.planned" }).filter((event) => isEventOf(event, "task.planned") && event.payload.stage === stage);

/** Keeps the live item from starting, so a recorded tick reads only what the tick itself reads. */
const hold = (w: DeliveryWorld) => w.store.setStageState({ issueId: "issue", stageId: "refinement", status: "error", feedbackCycle: 0, configHash: w.config.hash });

describe("the routine reconcile and tick over a large finished backlog", () => {
  test("AC-2.3 AC-8.2 a startup incremental pass and a webhook pass read no unrelated finished record, every read indexed", async () => {
    const { w, finished } = await backlogWorld({ managedWebhook: true });
    hold(w);
    // A parked item with a pending message and an open pull request indicator are live work too.
    w.store.setIssueProjection("issue", { stage: "refinement", state: "active", warning: null });
    w.editLabelsOnGitHub((labels) => [...labels, "backend"]);
    const statements = await record(w, async () => {
      await w.service.reconcileAll();
      await w.deliverIssueEvent("labeled", "d-1");
    });
    expect(finishedIdsRead(statements, finished)).toEqual([]);
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "refinement", projectedState: "active" });
    expect(w.store.getIssue("issue")?.labels).toContain("backend");
    expect(unindexedScans(plansOf(w.store, statements))).toEqual([]);
  });

  test("AC-5.2 a historical issue reopened at the source is picked up by the next incremental pass and started", async () => {
    const { w, finished } = await backlogWorld({ managedWebhook: true });
    const stored = w.store.getIssue("issue")!;
    w.store.upsertIssue({ ...stored, sourceState: "closed", labels: ["conveyor", "conveyor:done"] });
    w.store.setIssueProjection("issue", { stage: "merge", state: "done", warning: null });
    w.store.setStageState({ issueId: "issue", stageId: "merge", status: "done", feedbackCycle: 0, configHash: w.config.hash });
    w.editLabelsOnGitHub(() => ["conveyor", "conveyor:implementation"]);
    const statements = await record(w, () => w.service.reconcileAll());
    expect(w.store.getIssue("issue")).toMatchObject({ sourceState: "open", projectedStage: "implementation", projectedState: "active" });
    expect(finishedIdsRead(statements, finished)).toEqual([]);
    await w.service.tick();
    await until(() => planned(w, "implementation").length > 0, "the reopened item to run at implementation");
    expect(w.store.getIssue("issue")?.projectedState).toBe("active");
  });

  test("AC-6.4 the routine tick releases a source-complete awaiting-source item and starts it, polling or managed", async () => {
    for (const managedWebhook of [false, true]) {
      const { w } = await backlogWorld({ managedWebhook });
      w.editLabelsOnGitHub(() => ["conveyor", "conveyor:refinement-review"]);
      w.store.setIssueProjection("issue", { stage: "refinement-review", state: "active", warning: null });
      w.store.setStageState({ issueId: "issue", stageId: "refinement-review", status: "awaiting-source", feedbackCycle: 0, configHash: w.config.hash });
      await w.service.tick();
      await until(() => planned(w, "refinement-review").length > 0, "the awaiting item to start in the tick");
      expect(w.store.getStageState("issue")?.status).not.toBe("awaiting-source");
      await world?.close();
      world = null;
    }
  });

  test("AC-8.1 every read of a managed repository's tick is indexed and recovery reads only its candidates", async () => {
    const { w, finished } = await backlogWorld({ managedWebhook: true });
    hold(w);
    const candidates = finished.slice(0, 3);
    for (const [index, state] of (["closed", "needs-intervention", "error"] as const).entries()) {
      w.store.sqlite().query("UPDATE issues SET projected_state = ?, projection_changed_at = '2025-01-01T00:00:00Z' WHERE id = ?").run(state, candidates[index]!);
    }
    const statements = await record(w, () => w.service.tick());
    const plans = plansOf(w.store, statements);
    expect(finishedIdsRead(statements, finished.slice(3))).toEqual([]);
    const recovery = plans.find((plan) => plan.sql.includes("projection_changed_at <= ?"));
    expect(recovery?.details.some((detail) => detail.startsWith("SEARCH") && detail.includes("issues_recovery_candidates_idx"))).toBe(true);
    for (const table of ["FROM issues", "FROM stage_states"]) expect(plans.some((plan) => plan.sql.includes(table))).toBe(true);
    expect(unindexedScans(plans)).toEqual([]);
  });

  test("AC-8.3 the tick of a polling repository lists in full and plans every read with an index", async () => {
    const { w } = await backlogWorld({});
    hold(w);
    const statements = await record(w, () => w.service.tick());
    const plans = plansOf(w.store, statements);
    const all = plans.find((plan) => /FROM issues WHERE repository_id = \?\s+ORDER BY/.test(plan.sql));
    expect(all?.details.some((detail) => detail.startsWith("SEARCH issues USING INDEX") && detail.includes("repository_id=?"))).toBe(true);
    expect(unindexedScans(plans)).toEqual([]);
  });
});
