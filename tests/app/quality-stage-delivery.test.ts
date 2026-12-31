// The packaged `quality` stage through the whole delivery pipeline: real stage executor, compiled
// packaged plan and gate, with fakes only for CI, the code host and the harness.
import { afterEach, describe, expect, test } from "bun:test";

import type { CiRun } from "../../src/app/ci-provider";
import { dashboardViews } from "../support/dashboard";
import { deliveryWorld, type DeliveryWorld, type HookEvent } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const LOCATOR = { artifact: "quality-report", path: "quality-report.json" };
type Violation = { file: string; line?: number; message: string };
const check = (id: string, status: "pass" | "fail", extra: { title?: string; summary?: string; violations?: Violation[] } = {}) =>
  ({ id, title: extra.title ?? id, status, summary: extra.summary ?? `${id} summary`, violations: extra.violations ?? [] });
const report = (...checks: ReturnType<typeof check>[]) => JSON.stringify({ version: 1, checks });
const PASSING = report(check("lint", "pass"), check("size", "pass"));
const NO_TODO = report(check("no-todo", "fail", { title: "No TODO markers", summary: "TODOs remain", violations: [{ file: "src/a.ts", line: 3, message: "TODO left" }] }));
const RUN = (name: string, state: CiRun["state"], id = "1"): CiRun => ({ id, name, url: `https://ci.test/${id}`, state, canRerun: false, hasLog: true });
const required = { quality: LOCATOR } as const;
const advisory = { mode: "advisory", quality: LOCATOR } as const;
/** The report for the head the n-th time it is read, by head order: `byHead[0]` is the first head. */
const byHead = (...reports: string[]) => (head: string, heads: readonly string[]) => reports[Math.min(heads.indexOf(head), reports.length - 1)]!;

/** Runs the item one driver step at a time until `done` holds. */
async function until(w: DeliveryWorld, done: () => boolean, limit = 80): Promise<void> {
  for (let step = 0; step < limit; step++) {
    if (done()) return;
    try { await w.drive(1); } catch (error) { if (!/did not finish/.test(String(error))) throw error; }
  }
  throw new Error(`condition not reached; at ${JSON.stringify(w.store.getStageState("issue"))}`);
}
const stageNow = (w: DeliveryWorld) => w.store.getStageState("issue")!;

const transitions = (w: DeliveryWorld) => w.store.listStageTransitions("issue");
const fromQuality = (w: DeliveryWorld) => transitions(w).filter((transition) => transition.fromStage === "quality");
const MERGES = (w: DeliveryWorld) => w.host.merges.map((merge) => merge.expectedHeadSha);

describe("the packaged quality stage in a whole delivery", () => {
  test("AC-1.3: a default delivery runs quality between implementation and review without an agent run for it", async () => {
    world = await deliveryWorld();
    const w = world;
    await w.drive();
    expect([...new Set(w.executed)]).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation", "quality", "review", "merge", "deploy", "verify", "cleanup"]);
    expect(w.agentRuns).not.toContain("quality");
    expect(w.store.getStageState("issue")?.status).toBe("done");
  });

  test("AC-5.1: a failing report returns to implementation, not a stop", async () => {
    world = await deliveryWorld({ ci: required, qualityReport: byHead(NO_TODO) });
    const w = world;
    await until(w, () => fromQuality(w).length > 0);
    expect(fromQuality(w).map((transition) => [transition.kind, transition.toStage])).toEqual([["correction", "implementation"]]);
    expect(transitions(w).some((transition) => transition.kind === "stopped")).toBe(false);
    await until(w, () => stageNow(w).stageId === "implementation" && stageNow(w).status === "ready");
    expect(stageNow(w).stageId).toBe("implementation");
    expect(w.labelWrites.at(-1)).toContain("conveyor:implementation");
    expect(w.labelWrites.flat()).not.toContain("conveyor:needs-intervention");
    expect(w.executed).not.toContain("review");
    expect(w.executed).not.toContain("merge");
    expect(w.host.merges).toEqual([]);
  });
});

describe("a head replaced after quality passed", () => {
  /** The review agent's run is when the replacement head is pushed. */
  const replaceInReview = () => async ({ stage, count, pushCommit }: HookEvent) => { if (stage === "review" && count === 1) await pushCommit("replacement"); };
  const reportsOf = (...reports: string[]) => byHead(...reports);

  test("AC-8.1: with required CI the replacement head passes CI and quality again before it merges", async () => {
    world = await deliveryWorld({ ci: required, pushOnReturn: true, onAgent: replaceInReview(), qualityReport: reportsOf(PASSING, NO_TODO, PASSING) });
    const w = world;
    await w.drive();
    expect(w.heads).toHaveLength(3);
        const review = w.store.listStageTransitions("issue").find((transition) => transition.fromStage === "review");
    expect(review).toMatchObject({ kind: "correction", toStage: "implementation" });
    expect(MERGES(w)).toEqual([w.heads[2]]);
    expect(w.qualityReads.lastIndexOf(w.heads[2]!)).toBeGreaterThan(-1);
    expect(w.store.executions().getContext("issue")!.context.checkpoints.reviewPassed?.sha).toBe(w.heads[2]!);
  });
});
