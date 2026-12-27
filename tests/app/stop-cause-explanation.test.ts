// What an owner is told about a stop Conveyor or an agent made, with no Operator (#1091): a whole delivery through the real service,
// executor and store, read back through explainStop and the dashboard. Only the agent, CI and GitHub edges are fake.
import { afterAll, afterEach, describe, expect, test as bunTest } from "bun:test";

import { explainStop, fallbackSentence, type StopExplanationView } from "../../src/core/stop-explanation";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { dispatchTool } from "../../src/tasks/dispatch";
import { cliGit } from "../../src/workspace/git";
import type { CiRun } from "../../src/app/ci-provider";
import type { CommandActor } from "../../src/commands/bus";
import { MAX_RETRY_LATER_MINUTES } from "../../src/core/stop-explanation";
import { deliveryWorld, type DeliveryWorld, type HookEvent } from "../support/delivery-world";
import { dashboardViews } from "../support/dashboard";

const test = (name: string, body: () => Promise<void>) => bunTest(name, body, 120_000);

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });
// A delivery that is only read, never changed, is built once and shared by the cases that read it.
const shared = new Map<string, Promise<DeliveryWorld>>();
const once = (key: string, make: () => Promise<DeliveryWorld>) => { if (!shared.has(key)) shared.set(key, make()); return shared.get(key)!; };
afterAll(async () => { for (const pending of shared.values()) await (await pending.catch(() => null))?.close(); });

const OWNER: CommandActor = { kind: "user", id: "owner", name: "owner", role: "superuser" };
const recommendedOf = (view: StopExplanationView) => view.options.filter((option) => option.recommended);
const hasNoUnknown = (view: StopExplanationView) => { expect(view.certainty).not.toBe("unknown"); expect(view.why).not.toMatch(/not known/i); };
/** Every kind of stop offers a list to choose from: two to four options, exactly one recommended with its reason. */
function expectValidChoices(view: StopExplanationView): void {
  expect(view.options.length).toBeGreaterThanOrEqual(2);
  expect(view.options.length).toBeLessThanOrEqual(4);
  expect(recommendedOf(view)).toHaveLength(1);
  expect(recommendedOf(view)[0]!.recommendedReason?.trim()).toBeTruthy();
  for (const option of view.options) for (const text of [option.label, option.action, option.cost]) expect(text.trim()).not.toBe("");
}

const registry = createTaskRegistry();
const reviewer = { id: "shaghayegh", name: "Shaghayegh", title: "Reviewer" };

/** A review agent's finding through the real change.comment tool. */
async function comment(w: DeliveryWorld, body: string): Promise<void> {
  const run = w.store.listRunsForStage("issue", "review", "producer")[0]!;
  const deps = {
    store: w.store, config: w.config, items: {} as never,
    repository: { id: "conveyor", address: "owner/conveyor", folder: `${w.root}/repos/conveyor`, baseBranch: "main" },
    issueId: "issue", sourceGuidance: "", git: cliGit, workspaces: {} as never, codeHost: w.host,
  };
  await dispatchTool(
    { name: "change.comment", input: { body, headSha: w.host.headSha, type: "bug", priority: "P1" }, actor: reviewer, grant: { runId: run.id, stageId: "review", issueScoped: true, actor: reviewer, tasks: new Set(["change.comment"]) } },
    { registry, deps: () => deps as never, liveHeadSha: async () => w.host.headSha, store: w.store },
  );
}

/** A delivery whose review sends the item back every round, with a failure text per round, until the return limit stops it. */
async function returnLimitWorld(maxReturns: number): Promise<DeliveryWorld> {
  let w!: DeliveryWorld;
  w = await deliveryWorld({
    pushOnReturn: true, settings: { maxReturns },
    onAgent: async (event: HookEvent) => {
      if (event.stage === "review") await comment(w, `round ${event.count} problem`);
    },
  });
  try {
    await w.drive(400, () => w.store.getStageState("issue")?.status === "blocked");
  } catch (error) {
    await w.close();
    throw error;
  }
  return settled(w);
}

/** The reconciler's part after a stop: the item's projection and labels show it stopped, as the service reads it. */
function settled(w: DeliveryWorld): DeliveryWorld {
  const state = w.store.getStageState("issue")!;
  w.store.setIssueProjection("issue", { stage: state.stageId, state: state.status, warning: null });
  return w;
}

const explain = (w: DeliveryWorld): StopExplanationView => explainStop(w.store, "issue")!;
const returnLimit = (maxReturns: number) => once(`return-limit-${maxReturns}`, () => returnLimitWorld(maxReturns));

describe("a return-limit stop", () => {
  test("AC-1.1: says the item was sent back the maximum number of times and gives the number, on the dashboard too", async () => {
    const w = await returnLimit(3);
    const view = explain(w);
    expect(view.whatHappened).not.toBe(fallbackSentence("blocked"));
    expect(view.whatHappened).toContain("sent back");
    expect(view.whatHappened).toMatch(/\b3\b/);
    expect(dashboardViews(w.service).issueDetails("csrf", "issue")?.stopExplanation?.whatHappened).toBe(view.whatHappened);
  });

  test("AC-1.2: the number is the configured maxReturns, not a fixed one", async () => {
    const one = explain(await returnLimit(1)).whatHappened;
    expect(one).toMatch(/\b1\b/);
    expect(one).not.toMatch(/\b[2-9]\b/);
    const four = explain(await returnLimit(4)).whatHappened;
    expect(four).toMatch(/\b4\b/);
    expect(four).not.toMatch(/\b5\b/);
  });

  test("AC-2.1: the why states the last failure that sent the item back, with certainty certain", async () => {
    const view = explain(await returnLimit(3));
    expect(view.certainty).toBe("certain");
    expect(view.why.startsWith("Cause (certain)")).toBe(true);
    expect(view.why).toContain("4 review findings are still open");
    expect(view.why).not.toContain("not known");
    expect(view.cause).toContain("4 review findings are still open");
    expect(view.source).not.toBe("operator");
  });

  test("AC-2.2: the why shows the most recent failure, not an earlier one", async () => {
    const view = explain(await returnLimit(3));
    expect(view.why).toContain("4 review findings are still open");
    for (const earlier of ["1 review finding is still open", "2 review findings are still open", "3 review findings are still open"]) expect(view.why).not.toContain(earlier);
  });

  test("AC-3.1: the recommended option is not retry now, and the options are a valid choice list", async () => {
    const view = explain(await returnLimit(3));
    expectValidChoices(view);
    expect(recommendedOf(view)[0]!.kind).not.toBe("retry-now");
  });

  test("AC-31.1: the explanation is the same after the service restarted over the same database", async () => {
    const w = await returnLimit(3);
    const before = explain(w);
    await w.restart();
    const after = explain(w);
    expect(after).toEqual(before);
    expect(after.why).toContain("4 review findings are still open");
    expect(after.whatHappened).not.toBe(fallbackSentence("blocked"));
  });
});
