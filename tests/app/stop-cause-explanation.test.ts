// What an owner is told about a stop Conveyor or an agent made, with no Operator (#1091): a whole delivery through the real service,
// executor and store, read back through explainStop and the dashboard. Only the agent, CI and GitHub edges are fake.
import { afterAll, afterEach, describe, expect, test as bunTest } from "bun:test";

import { explainStop, fallbackSentence, type StopExplanationView } from "../../src/core/stop-explanation";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { dispatchTool } from "../../src/tasks/dispatch";
import { cliGit } from "../../src/workspace/git";
import type { CiRun } from "../../src/app/ci-provider";
import type { CommandActor } from "../../src/commands/bus";
import { deliveryWorld, type DeliveryWorld, type HookEvent } from "../support/delivery-world";
import { ciRun, report } from "../support/ci-world";
import { dashboardViews } from "../support/dashboard";
import { renderDashboard } from "../support/render-dashboard";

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
async function returnLimitWorld(maxReturns: number, extra: Parameters<typeof deliveryWorld>[0] = {}): Promise<DeliveryWorld> {
  let w!: DeliveryWorld;
  w = await deliveryWorld({
    ...extra,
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
  const labels = w.labelWrites.at(-1)!;
  const stage = labels.find((label) => label.startsWith("conveyor:") && !["conveyor:blocked", "conveyor:error", "conveyor:needs-intervention", "conveyor:rejected"].includes(label))!.slice("conveyor:".length);
  const state = ["blocked", "error", "needs-intervention", "rejected"].find((candidate) => labels.includes(`conveyor:${candidate}`))!;
  w.editLabelsOnGitHub(() => labels);
  w.store.setIssueProjection("issue", { stage, state, warning: null });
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

// --- Required CI that failed again after its automatic rerun ---------------------------------------------------

const failedRun = (id: string, name: string): CiRun => ({ id, name, url: `https://ci.test/${id}`, state: "failed", canRerun: true, hasLog: true });

/** The item's required checks fail, the same head comes back and each check is rerun once; every rerun fails again, so the item stops. */
async function ciStopWorld(names: string[], handoff = true): Promise<DeliveryWorld> {
  let w!: DeliveryWorld;
  w = await deliveryWorld({
    ciReruns: 1,
    ...(handoff ? { ciGateOnFail: { return: "planning" } } : {}),
    ciRunsFor: () => w.ci.reruns === 0 ? names.map((name, index) => failedRun(String(index + 1), name)) : names.map((name, index) => failedRun(String(index + 1 + 10 * w.ci.reruns), name)),
  });
  try {
    await w.drive(300, () => w.store.getStageState("issue")?.status === "needs-intervention");
  } catch (error) {
    await w.close();
    throw error;
  }
  return settled(w);
}

describe("a stop after required CI failed again on its rerun", () => {
  test("AC-4.1: the why names the check and says it failed again after being rerun", async () => {
    const view = explain(await once("ci-1", () => ciStopWorld(["unit-tests"])));
    expect(view.certainty).toBe("certain");
    expect(view.why).toContain("unit-tests");
    expect(view.why).toContain("again");
    expect(view.why).toContain("rerun");
    expect(view.why).not.toContain("not known");
  });
});

const prompts = (w: DeliveryWorld, stage: string) => w.prompts.filter((entry) => entry.stage === stage).map((entry) => entry.prompt);
/** Runs an owner's command with the service's real reconciler (the world stubs it between stages), so the item is requeued from the source as it is in service. */
async function withRealReconcile<T>(w: DeliveryWorld, command: () => Promise<T>): Promise<T> {
  const stub = Object.getOwnPropertyDescriptor(w.service, "reconcileRepository");
  if (stub) delete (w.service as unknown as Record<string, unknown>).reconcileRepository;
  try { return await command(); } finally { if (stub) Object.defineProperty(w.service, "reconcileRepository", stub); }
}
const choose = (w: DeliveryWorld, optionId: string, note = "") => withRealReconcile(w, () => w.service.webSources().commands.dispatch("item.choose", { issueId: "issue", optionId, note }, OWNER));

describe("the options of a CI stop", () => {
  test("AC-4.2: every check that failed again is named", async () => {
    const view = explain(await once("ci-2", () => ciStopWorld(["unit-tests", "lint"])));
    expect(view.why).toContain("unit-tests");
    expect(view.why).toContain("lint");
  });

  test("AC-5.1: the first stop recommends the retry that hands the failure to the stage the handoff names, and choosing it starts that agent with the failure", async () => {
    const w = await ciStopWorld(["unit-tests"]);
    world = w;
    const view = explain(w);
    expect(recommendedOf(view)).toHaveLength(1);
    expect(recommendedOf(view)[0]).toMatchObject({ kind: "retry-now" });
    expect(recommendedOf(view)[0]!.action).toContain("the planning stage");
    expect(recommendedOf(view)[0]!.action).not.toContain("the quality stage");
    const stop = w.store.listStageTransitions("issue").find((transition) => transition.id === view.stopId)!;
    expect(JSON.stringify(stop.retryFeedback)).toContain("Fix the failing CI check unit-tests.");
    const before = prompts(w, "planning").length;
    await choose(w, recommendedOf(view)[0]!.id);
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "planning", projectedState: "active" });
    await w.drive(50, () => prompts(w, "planning").length > before);
    // The prompt carries the handoff's own required fix, which only the CI handoff holds (the failure also sits in the conversation).
    expect(prompts(w, "planning")[before]).toContain("Fix the failing CI check unit-tests.");
  });

  test("AC-5.2: on a repeated stop at the same head the recommendation is not that retry", async () => {
    const w = await ciStopWorld(["unit-tests"]);
    world = w;
    const first = explain(w);
    const stops = () => w.store.listStageTransitions("issue").filter((transition) => transition.kind === "stopped").length;
    await withRealReconcile(w, () => w.service.webSources().commands.dispatch("item.retry", { issueId: "issue", note: "" }, OWNER));
    await w.drive(40, () => stops() >= 2);
    settled(w);
    const second = explain(w);
    expect(second.stopId).not.toBe(first.stopId);
    expect(recommendedOf(second)).toHaveLength(1);
    expect(recommendedOf(second)[0]!.kind).not.toBe("retry-now");
  });
});

// --- Known flaky tests whose reruns are spent -----------------------------------------------------------------

describe("a stop for known flaky tests", () => {
  test("AC-6.1: the why names each test and says it is a known flaky test", async () => {
    const cases = [{ classname: "Cart", name: "totals" }, { classname: "Cart", name: "tax" }];
    const view = explain(await once("flaky", async () => {
      let w!: DeliveryWorld;
      w = await deliveryWorld({
        ciRunsFor: () => [ciRun("Tests", "failed", { id: String(w.ci.reruns + 1), group: "g", attempt: String(w.ci.reruns + 1), canRerun: true })],
        ciReports: () => [report("g", cases, { attempt: String(w.ci.reruns + 1) })],
      });
      for (const name of ["totals", "tax"]) w.store.flakyTests().detect({ repositoryId: "conveyor", check: "Tests", test: { suite: "Cart", file: null, name }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
      try {
        await w.drive(300, () => w.store.getStageState("issue")?.status === "needs-intervention");
      } catch (error) {
        await w.close();
        throw error;
      }
      return settled(w);
    }));
    expect(view.certainty).toBe("certain");
    expect(view.why).toContain("Cart#totals");
    expect(view.why).toContain("Cart#tax");
    expect(view.why).toContain("known flaky");
    expect(view.why).not.toContain("not known");
  });
});

// --- An agent that stops the item ------------------------------------------------------------------------------

const AGENT_CAUSE = "The database migration needs a decision.";
const agentOptions = [
  { label: "Option D", description: "Drops the old table (D).", recommended: false, recommendedReason: null },
  { label: "Option A", description: "Keeps the old table and adds a view (A).", recommended: false, recommendedReason: null },
  { label: "Option C", description: "Copies the rows to a new table (C).", recommended: false, recommendedReason: null },
  { label: "Option B", description: "Renames the table in place (B).", recommended: true, recommendedReason: "Least risky." },
];
const blockedResult = (extra: Record<string, unknown>) => ({ outcome: "failure" as const, status: "blocked", summary: "Stopped", reason: "The agent could not go on.", metrics: {}, ...extra });

/** A delivery whose implementation agent stops the item with the result `result`. */
async function agentStopWorld(result: ReturnType<typeof blockedResult>, extra: Parameters<typeof deliveryWorld>[0] = {}): Promise<DeliveryWorld> {
  const w = await deliveryWorld({ ...extra, agentResult: ({ stage, count }) => stage === "implementation" && count === 1 ? result : undefined });
  try {
    await w.drive(300, () => w.store.getStageState("issue")?.status === "blocked");
  } catch (error) {
    await w.close();
    throw error;
  }
  return settled(w);
}
const withOptions = () => agentStopWorld(blockedResult({ stopExplanation: { cause: AGENT_CAUSE, options: agentOptions } }));

describe("a stop an agent explains", () => {
  test("AC-21.1: the why shows the agent's cause", async () => {
    const view = explain(await once("agent-options", withOptions));
    expect(view.why).toContain(AGENT_CAUSE);
    expect(view.cause).toBe(AGENT_CAUSE);
    expect(view.source).not.toBe("operator");
    expect(view.why).not.toContain("not known");
    expect(view.certainty).not.toBe("unknown");
  });

  test("AC-22.1: the options are the agent's, in its order, with its recommendation and reason", async () => {
    const view = explain(await once("agent-options", withOptions));
    expect(view.options.map((option) => option.label)).toEqual(["Option D", "Option A", "Option C", "Option B"]);
    expect(view.options.filter((option) => option.recommended).map((option) => [option.label, option.recommendedReason])).toEqual([["Option B", "Least risky."]]);
    for (const [index, option] of view.options.entries()) expect(option.action).toContain(agentOptions[index]!.description);
    expect(view.options.map((option) => option.label)).not.toContain("Retry now");
    expect(view.options.map((option) => option.label)).not.toContain("Pause");
    expect(new Set(view.options.map((option) => option.id)).size).toBe(4);
  });

  test("AC-23.1: the item page shows each option as a choosable option, outside the technical reason", async () => {
    const w = await once("agent-options", withOptions);
    const view = explain(w);
    const views = dashboardViews(w.service);
    const html = renderDashboard({ ...views.dashboard("csrf"), selectedIssue: views.issueDetails("csrf", "issue")! });
    const page = html.slice(html.indexOf("data-selected-issue"));
    const form = page.match(/<form[^>]*data-choose-form[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
    expect(form).toContain("data-choose-url=");
    const choices = form.split("data-stop-option=").slice(1).map((block) => block.slice(0, block.indexOf("</label>")));
    const detail = (id: string) => form.match(new RegExp(`<p[^>]*data-stop-option-detail="${id}"[^>]*>[\\s\\S]*?</p>`))?.[0] ?? "";
    for (const [index, option] of view.options.entries()) {
      const block = choices.find((candidate) => candidate.startsWith(`"${option.id}"`)) ?? "";
      expect(block).toContain(`<strong>${option.label}</strong>`);
      expect(block).toContain(`<input type="radio" name="optionId" value="${option.id}"`);
      expect(block.includes("data-stop-recommended")).toBe(option.recommended);
      expect(detail(option.id)).toContain(agentOptions[index]!.description);
    }
    expect(detail(view.options.find((option) => option.recommended)!.id)).toContain("Least risky.");
    const technical = page.indexOf("Technical reason");
    const outside = technical < 0 ? page : page.slice(0, technical);
    for (const option of agentOptions) expect(outside).toContain(option.label);
  });

  test("AC-31.2: the cause and options survive a restart, and an option chosen with its old id still reaches the agent", async () => {
    const w = await agentStopWorld(blockedResult({ stopExplanation: { cause: AGENT_CAUSE, options: agentOptions } }));
    world = w;
    const before = explain(w);
    await w.restart();
    const after = explain(w);
    expect(after).toEqual(before);
    const before2 = prompts(w, "implementation").length;
    await choose(w, before.options[1]!.id);
    await w.drive(50, () => prompts(w, "implementation").length > before2);
    const prompt = prompts(w, "implementation")[before2]!;
    expect(prompt).toContain("Option A");
    expect(prompt).toContain(agentOptions[1]!.description);
  });

  test("AC-24.1: choosing an option runs the stage again with the option's label, description and the note, and no other option's text", async () => {
    const w = await withOptions();
    world = w;
    const view = explain(w);
    const before = prompts(w, "implementation").length;
    await choose(w, view.options.find((option) => option.label === "Option A")!.id, "Go on with A");
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
    expect(w.sourceLabels()).not.toContain("conveyor:blocked");
    await w.drive(50, () => prompts(w, "implementation").length > before);
    const fresh = prompts(w, "implementation").slice(before);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toContain("Option A");
    expect(fresh[0]).toContain(agentOptions[1]!.description);
    expect(fresh[0]).toContain("Go on with A");
    for (const other of [0, 2, 3]) expect(fresh[0]).not.toContain(agentOptions[other]!.description);
  });

  test("AC-25.1: a stop with no stop explanation shows the agent's reason, with a valid choice list", async () => {
    const w = await agentStopWorld(blockedResult({ reason: "The staging database password was rejected." }));
    world = w;
    const view = explain(w);
    expect(view.why).toContain("The staging database password was rejected.");
    hasNoUnknown(view);
    expectValidChoices(view);
  });
});

// --- Facts journaled directly: what the service cannot be made to produce, and the stops of before ---------------

/** Journals a stop of the item the way the executor does, with the detail given. */
async function journaled(detail: Record<string, unknown>): Promise<DeliveryWorld> {
  const w = await deliveryWorld({ publicLifecycle: true });
  world = w;
  w.store.setIssueProjection("issue", { stage: "implementation", state: "needs-intervention", warning: null });
  w.store.setStageState({ issueId: "issue", stageId: "implementation", status: "needs-intervention", feedbackCycle: 0, configHash: w.config.hash });
  w.store.beginStageTransition({ id: "s1", issueId: "issue", fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null, detail: { requiredFixes: [], resultStatus: "needs-intervention", ...detail } as never });
  w.store.completeStageTransition("s1");
  return w;
}

describe("stops that carry few or no facts", () => {
  test("AC-30.1: a stop with no recorded facts keeps saying the cause is not known, with the fallback options", async () => {
    const w = await journaled({ reason: "CI failed" });
    const view = explain(w);
    expect(view.certainty).toBe("unknown");
    expect(view.why).toBe("The cause is not known. Open the technical reason for the details.");
    expect(view.whatHappened).toBe(fallbackSentence("needs-intervention"));
    expect(view.options.map((option) => [option.kind, option.recommended])).toEqual([["retry-now", true], ["pause", false]]);
    expect(dashboardViews(w.service).issueDetails("csrf", "issue")?.stopExplanation?.why).toBe(view.why);
  });
});

// --- With the Operator configured and its run crashing, every stop keeps its real cause, through the real service ----------

/** The Operator's run is the agent run whose prompt names no stage: it crashes, every other agent run goes on. */
const operatorCrashes = (other?: (event: { stage: string; count: number }) => Error | undefined) =>
  ({ steering: true, failAgent: (event: { stage: string; count: number }) => event.stage === "unknown" ? new Error("agent crashed") : other?.(event) });
const operatorRuns = (w: DeliveryWorld) => w.prompts.filter((entry) => entry.stage === "unknown").length;
async function afterOperator(w: DeliveryWorld): Promise<StopExplanationView> {
  await w.store.events().settled();
  await w.service.waitForStopSummaryRuns();
  expect(operatorRuns(w)).toBeGreaterThan(0);
  return explain(w);
}
const operatorNotice = (view: StopExplanationView) => [view.whatHappened, view.why, view.holdsUp.summary, view.whoActs].join("\n");

describe("a stop whose Operator run crashed", () => {
  test("AC-13.5 AC-27.1 AC-28.1: a return-limit stop keeps its last failure, its options, and says the Operator could not write", async () => {
    const w = await returnLimitWorld(2, operatorCrashes());
    world = w;
    const view = await afterOperator(w);
    expect(view.source).not.toBe("operator");
    hasNoUnknown(view);
    expect(view.why).toContain("3 review findings are still open");
    expect(view.whatHappened).toContain("sent back");
    expect(recommendedOf(view)[0]!.kind).not.toBe("retry-now");
    expect(operatorNotice(view)).toMatch(/Operator.*could not write/s);
  });

  test("AC-13.5 AC-27.2: an infrastructure stop keeps the attempts and the last error, and says the Operator could not write", async () => {
    const w = await deliveryWorld({ ...operatorCrashes(({ stage, count }) => stage === "refinement" ? new Error(`boom ${count}`) : undefined), settings: { retries: { infrastructureAttempts: 1, usageLimitAttempts: "unlimited", minBackoff: "1s", maxBackoff: "4s" } } });
    world = w;
    for (let run = 0; run < 1; run += 1) {
      await w.step();
      w.store.setStageState({ issueId: "issue", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: w.config.hash });
    }
    await w.step();
    w.store.setIssueProjection("issue", { stage: "refinement", state: "error", warning: null });
    const view = await afterOperator(w);
    hasNoUnknown(view);
    expect(view.why).toContain("2 attempts");
    expect(view.why).toContain("boom 2");
    expect(operatorNotice(view)).toMatch(/Operator.*could not write/s);
  });

  test("AC-27.2 AC-28.2: an agent's stop keeps its cause and options, in order, and says the Operator could not write", async () => {
    const w = await agentStopWorld(blockedResult({ stopExplanation: { cause: AGENT_CAUSE, options: agentOptions } }), operatorCrashes());
    world = w;
    const view = await afterOperator(w);
    expect(view.why).toContain(AGENT_CAUSE);
    expect(view.options.map((option) => option.label)).toEqual(["Option D", "Option A", "Option C", "Option B"]);
    expect(operatorNotice(view)).toMatch(/Operator.*could not write/s);
  });
});

describe("an agent's options and account", () => {
  test("each option carries out what it says, and the account is called the agent's", async () => {
    const options = [
      { label: "Close it", description: "Close the issue on GitHub yourself.", recommended: false, recommendedReason: null, action: "pause", stage: null },
      { label: "Plan again", description: "The plan is wrong.", recommended: true, recommendedReason: "The plan misses it.", action: "return", stage: "planning" },
      { label: "Ship it", description: "Returns to a stage that is not earlier.", recommended: false, recommendedReason: null, action: "return", stage: "merge" },
    ];
    const w = await agentStopWorld(blockedResult({ stopExplanation: { cause: AGENT_CAUSE, options } }));
    try {
      const view = explain(w);
      expect(view.options.map((option) => [option.label, option.kind, option.stage])).toEqual([["Close it", "pause", null], ["Plan again", "return", "planning"], ["Ship it", "retry-now", null]]);
      expect(view.options[0]!.action).toContain("Pauses the item");
      expect(view.options[1]!.action).toContain("back to the planning stage");
      expect(view.certainty).toBe("reported");
      expect(view.why).toStartWith("The agent says: ");
    } finally {
      await w.close();
    }
  });
});

describe("a send-back beside an account", () => {
  test("a stop after a send-back shows the failure it was sent back with", async () => {
    const w = await deliveryWorld({ ciFailsFirstHead: "ERROR: expected greeting hello, got bye", agentResult: ({ stage, count }) => stage === "implementation" && count === 2 ? blockedResult({}) : undefined });
    try {
      await w.drive(300, () => w.store.getStageState("issue")?.status === "blocked");
      const view = explain(await settled(w));
      expect(view.why).toStartWith("The agent says: ");
      expect(view.why).toContain("It had been sent back with:");
      expect(view.why).toContain("CI failed on");
    } finally {
      await w.close();
    }
  });
});

test("a send-back from a later stage is read from the history, until the stage passes again", async () => {
  const stopped = { id: "s", kind: "stopped", fromStage: "implementation", toStage: "implementation", reason: "x", stopFacts: { kind: "agent-reason", cause: "I cannot fix it." } };
  const sent = { id: "c", kind: "correction", fromStage: "ci-gate", toStage: "implementation", reason: "CI failed:\nERROR: expected greeting hello, got bye" };
  const passed = { id: "a", kind: "advance", fromStage: "implementation", toStage: "review", reason: null };
  const why = (transitions: unknown[]) => explainStop({
    getIssue: () => ({ projectedState: "blocked", projectedStage: "implementation" }), listDependents: () => [], currentStopId: () => "s",
    listStageTransitions: () => transitions, stopExplanations: () => ({ get: () => null, pendingRetry: () => null, summaryFailed: () => false, repeated: () => false }),
  } as never, "issue")!.why;
  expect(why([sent, stopped])).toContain("ERROR: expected greeting hello, got bye");
  expect(why([sent, passed, stopped])).not.toContain("sent back");
});

test("the Operator's words never replace the error: it follows them word for word", async () => {
  const stopped = { id: "s", kind: "stopped", fromStage: "refinement", toStage: "refinement", reason: "x", stopFacts: { kind: "script-failed", output: "probe.sh exited 127\nnpm: command not found" } };
  const recorded = { whatHappened: "A check could not run.", cause: "A program is missing.", certainty: "certain", holdsUp: "Nothing finished is at risk.", whoActs: "You.", options: [{ label: "Pause", kind: "pause", cost: "None.", recommended: true, recommendedReason: "Fix it first." }, { label: "Retry", kind: "retry-now", cost: "A run.", recommended: false }] };
  const view = explainStop({
    getIssue: () => ({ projectedState: "error", projectedStage: "refinement" }), listDependents: () => [], currentStopId: () => "s",
    listStageTransitions: () => [stopped], stopExplanations: () => ({ get: () => recorded, pendingRetry: () => null, summaryFailed: () => false, repeated: () => false }),
  } as never, "issue")!;
  expect(view.why).toStartWith("The Operator says: A program is missing.");
  expect(view.why).toContain("The error, as it was recorded:\nprobe.sh exited 127\nnpm: command not found");
});

for (const [stopFacts, error] of [
  [{ kind: "failure", message: "the step said no" }, "the step said no"],
  [{ kind: "repeated-failures", attempts: 3, lastError: "socket closed" }, "socket closed"],
  [{ kind: "github-outage", since: "2026-01-01T00:00:00Z", lastError: "HTTP 502" }, "HTTP 502"],
  [{ kind: "script-temporary", since: "2026-01-01T00:00:00Z", lastError: "exit 75: busy" }, "exit 75: busy"],
] as const) {
  test(`the recorded error follows the Operator's account for ${stopFacts.kind}`, async () => {
  const recorded = { whatHappened: "It stopped.", cause: "Something failed.", certainty: "likely", holdsUp: "Nothing finished is at risk.", whoActs: "You.", options: [{ label: "Pause", kind: "pause", cost: "None.", recommended: true, recommendedReason: "Read it first." }, { label: "Retry", kind: "retry-now", cost: "A run.", recommended: false }] };
  const view = explainStop({
    getIssue: () => ({ projectedState: "error", projectedStage: "implementation" }), listDependents: () => [], currentStopId: () => "s",
    listStageTransitions: () => [{ id: "s", kind: "stopped", fromStage: "implementation", toStage: "implementation", reason: "x", stopFacts }], stopExplanations: () => ({ get: () => recorded, pendingRetry: () => null, summaryFailed: () => false, repeated: () => false }),
  } as never, "issue")!;
  expect(view.why).toContain(`The error, as it was recorded:\n${error}`);
  });
}
