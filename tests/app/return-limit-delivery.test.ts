// The return limit through the whole delivery (#1098): a replacement plan accepted by the real item.setTestPlan tool restarts the count,
// read back through the executor and the stop recorded in the store. Only the agent, CI and GitHub edges are fake.
import { afterEach, expect, test as bunTest } from "bun:test";

import { parseManagedSections, upsertManagedSection } from "../../src/source/managed-sections";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { dispatchTool } from "../../src/tasks/dispatch";
import { deliveryWorld, type DeliveryWorld, type HookEvent } from "../support/delivery-world";

const test = (name: string, body: () => Promise<void>) => bunTest(name, body, 120_000);

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const registry = createTaskRegistry();
const planner = { id: "keykhosro", name: "Keykhosro", title: "Test Planner" };
const kase = (id: string) => ({ id, criterionId: "works", proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind: "behaviour" });
const constraints = { mustNotTouch: [], reuse: [], redLines: [] };

/** The source host's edge for a managed-section write: the stored item body with the section replaced, as the adapter returns it. */
function sourceEdge(w: DeliveryWorld) {
  return {
    managedRevision: (body: string) => parseManagedSections(body).revision,
    updateManagedSection: async (input: { section: "test-plan"; markdown: string; expectedRevision: string; baseBody: string }) => {
      const stored = w.store.getIssue("issue")!;
      return {
        id: stored.id, number: stored.sourceNumber, url: stored.sourceUrl, title: stored.title, state: "open", labels: stored.labels,
        updatedAt: new Date().toISOString(), body: upsertManagedSection(input.baseBody, input.section, input.markdown, input.expectedRevision),
      };
    },
  };
}

async function setTestPlan(w: DeliveryWorld, cases: unknown[]): Promise<void> {
  const grant = { runId: "run", stageId: "planning", issueScoped: true, actor: planner, tasks: new Set(["item.setTestPlan"]) };
  await dispatchTool(
    { name: "item.setTestPlan", input: { cases, constraints }, actor: planner, grant },
    {
      registry,
      deps: () => ({
        store: w.store, config: w.config, items: sourceEdge(w) as never,
        repository: { id: "conveyor", address: "owner/conveyor", folder: `${w.root}/repos/conveyor`, baseBranch: "main" },
        issueId: "issue", sourceGuidance: "", git: {} as never, workspaces: {} as never, codeHost: w.host,
      }) as never,
      liveHeadSha: async () => w.host.headSha,
      store: w.store,
    },
  );
}

/** A delivery whose review sends the item back every round until the limit stops it; `onReview` runs inside each review round. */
async function stoppedWorld(maxReturns: number, onReview: (w: DeliveryWorld, count: number) => Promise<void>): Promise<DeliveryWorld> {
  let w!: DeliveryWorld;
  w = await deliveryWorld({
    pushOnReturn: true, settings: { maxReturns },
    onAgent: async (event: HookEvent) => {
      if (event.stage !== "review") return;
      await onReview(w, event.count);
      const run = w.store.listRunsForStage("issue", "review", "producer")[0]!;
      const reviewer = { id: "shaghayegh", name: "Shaghayegh", title: "Reviewer" };
      await dispatchTool(
        { name: "change.comment", input: { body: `round ${event.count} problem`, headSha: w.host.headSha, type: "bug", priority: "P1" }, actor: reviewer, grant: { runId: run.id, stageId: "review", issueScoped: true, actor: reviewer, tasks: new Set(["change.comment"]) } },
        {
          registry,
          deps: () => ({
            store: w.store, config: w.config, items: {} as never,
            repository: { id: "conveyor", address: "owner/conveyor", folder: `${w.root}/repos/conveyor`, baseBranch: "main" },
            issueId: "issue", sourceGuidance: "", git: {} as never, workspaces: {} as never, codeHost: w.host,
          }) as never,
          liveHeadSha: async () => w.host.headSha,
          store: w.store,
        },
      );
    },
  });
  world = w;
  await w.drive(400, () => w.store.getStageState("issue")?.status === "blocked");
  return w;
}

const stopReasons = (w: DeliveryWorld) => w.store.listStageTransitions("issue").flatMap((transition) => transition.reason?.includes("Return loop guard") ? [transition.reason] : []);

test("AC-1.1 AC-1.2 AC-3.3 a plan replaced through item.setTestPlan restarts the count, and the recorded stop names only the new plan's returns", async () => {
  // Two returns are used under the first plan; the replacement is accepted during the second review.
  const w = await stoppedWorld(3, async (world, count) => { if (count === 2) await setTestPlan(world, [{ ...kase("works.1"), proves: "a replacement plan" }]); });
  const reviews = w.agentRuns.filter((stage) => stage === "review").length;
  // Without the restart the limit trips on the 4th review; with it, the new plan gets its own three returns (reviews 3, 4 and 5 return, 6 stops).
  expect(reviews).toBe(6);
  const [recorded] = stopReasons(w);
  expect(recorded).toContain("3 returns used (review 3)");
});

test("AC-2.1 AC-3.1 with no replacement plan the same returns trip the limit sooner, and the recorded stop counts them", async () => {
  const w = await stoppedWorld(3, async () => {});
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(4);
  expect(stopReasons(w)[0]).toContain("3 returns used (review 3)");
});

test("AC-1.3 a refused setTestPlan leaves the count, so the limit trips as without it", async () => {
  const w = await stoppedWorld(3, async (world, count) => {
    if (count === 2) await expect(setTestPlan(world, [{ ...kase("works.1"), criterionId: "unknown" }])).rejects.toThrow();
  });
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(4);
});
