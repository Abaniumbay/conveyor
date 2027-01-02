import { afterEach, describe, expect, test } from "bun:test";

import { ItemRetries } from "../../src/app/retry";
import { explainStop } from "../../src/core/stop-explanation";
import { EVENT_CATALOGUE } from "../../src/events/catalogue";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskDeps } from "../../src/tasks/deps";
import { dispatchTool } from "../../src/tasks/dispatch";
import { itemWorld, type ItemWorld } from "../support/item-world";

const TOOL = "operator.recordStopExplanation";
let opened: ItemWorld | null = null;
afterEach(async () => { await opened?.close(); opened = null; });

/** The valid explanation every case starts from. */
const V = {
  whatHappened: "The builder stopped before finishing the review comments.",
  cause: "The build ran out of memory.",
  certainty: "likely",
  finishedWork: "safe",
  whoActs: "You: pick an option below.",
  options: [
    { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "The memory limit was only hit once.", cost: "Uses another agent run." },
    { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." },
  ],
} as const;
type Input = Record<string, unknown>;
const clone = <T>(value: T): T => structuredClone(value);
const withOption = (index: number, change: Input): Input => {
  const input = clone(V) as unknown as Input & { options: Input[] };
  input.options[index] = { ...input.options[index]!, ...change };
  return input;
};

async function world(stage = "implementation") {
  const w = await itemWorld();
  opened = w;
  w.items.add(1, ["conveyor", `conveyor:${stage}`, "conveyor:blocked"]);
  const issueId = w.seed(1, { stage, state: "blocked" });
  let sequence = 0;
  const transition = (kind: string, to = stage) => {
    const id = `t${String(++sequence).padStart(4, "0")}`;
    w.store.beginStageTransition({ id, issueId, fromStage: to, toStage: to, kind, sourceMutationId: null, detail: { reason: "red", requiredFixes: [], resultStatus: null } });
    w.store.completeStageTransition(id);
    return id;
  };
  const call = (stopId: string, input: Input) => dispatchTool(
    { name: TOOL, input: { itemId: issueId, stopId, ...input }, actor: null, grant: { runId: "run-1", stageId: "steering", issueScoped: false, actor: null, tasks: new Set([TOOL]) } },
    {
      registry: createTaskRegistry(),
      deps: () => ({ store: w.store, config: w.config, operator: { stopExplanation: { itemId: issueId, stopId } } }) as unknown as TaskDeps,
      liveHeadSha: async () => null,
      store: w.store,
    },
  );
  /** The call is refused and nothing is stored or announced. */
  const refuses = async (stopId: string, input: Input) => {
    const seq = w.store.events().latestSeq();
    await expect(call(stopId, input)).rejects.toThrow();
    expect(w.store.stopExplanations().get(issueId, stopId)).toBeNull();
    expect(w.store.events().read({ afterSeq: seq }).filter((event) => event.type === "item.stopExplanationRecorded")).toEqual([]);
  };
  const stored = (stopId: string) => w.store.stopExplanations().get(issueId, stopId);
  return { w, issueId, transition, call, refuses, stored };
}

describe("operator.recordStopExplanation", () => {
  test("AC-12.1: any shown text containing a review finding id is refused, nothing stored", async () => {
    const { w, issueId, transition, call, refuses, stored } = await world();
    const stopId = transition("stopped");
    const finding = w.store.findings().create({ issueId, runId: null, author: "reviewer", headSha: "abc", body: "x" });
    const F = `Problem ${finding.id} is open.`;
    const cases: Input[] = [
      { ...V, whatHappened: F }, { ...V, cause: F }, { ...V, whoActs: F },
      withOption(1, { label: F }), withOption(1, { cost: F }), withOption(0, { recommendedReason: F }),
    ];
    for (const input of cases) await refuses(stopId, input);
    await call(stopId, V);
    expect(stored(stopId)).not.toBeNull();
  });

  test("AC-13.1: a criterion number in any shown text is refused", async () => {
    const { transition, refuses } = await world();
    const stopId = transition("stopped");
    const text = "Criterion AC-12 failed.";
    for (const input of [{ ...V, whatHappened: text }, { ...V, cause: text }, { ...V, cause: "AC-1 is not met." }, { ...V, whoActs: text },
      withOption(1, { label: text }), withOption(1, { cost: text }), withOption(0, { recommendedReason: text })]) await refuses(stopId, input);
  });

  test("AC-13.2: words that resemble a criterion number are accepted", async () => {
    const { transition, call, stored } = await world();
    const stopId = transition("stopped");
    await call(stopId, { ...V, cause: "The AC power test and the ABC-12 label are unrelated." });
    expect(stored(stopId)?.cause).toContain("ABC-12");
  });

  test("AC-14.1: a hexadecimal hash of 7 to 40 characters is refused", async () => {
    const { transition, refuses } = await world();
    const stopId = transition("stopped");
    for (const hash of ["abcdef1", "09b909bf3c", "1234567", "0123456789abcdef0123456789abcdef01234567"]) {
      await refuses(stopId, { ...V, cause: `It broke at ${hash} yesterday.` });
    }
    await refuses(stopId, withOption(1, { cost: "Undoes abcdef1." }));
    await refuses(stopId, withOption(0, { recommendedReason: "Fixed in 09b909bf3c." }));
  });

  test("AC-14.2: six-letter hex words and short numbers are accepted", async () => {
    const { transition, call, stored } = await world();
    const stopId = transition("stopped");
    await call(stopId, { ...V, cause: "The change was a decade old and added 3 files; facade is only six letters; it took 123456 ms." });
    expect(stored(stopId)).not.toBeNull();
  });

  test("AC-15.1: every task and tool name of the catalogue is refused in shown text", async () => {
    const { transition, refuses } = await world();
    const stopId = transition("stopped");
    const names = createTaskRegistry().list().map((task) => task.name);
    expect(names).toContain("operator.getItemHistory");
    expect(names).toContain("workspace.pushed");
    for (const name of names) await refuses(stopId, { ...V, cause: `The step ${name} failed.` });
    await refuses(stopId, withOption(1, { label: "Use operator.getItemHistory" }));
    // AC-30: the Operator gives no holds-up text, so it cannot invent a waiting item; only finishedWork is taken.
    await refuses(stopId, { ...V, holdsUp: "The export cannot proceed until this is fixed." });
    await refuses(stopId, { ...V, finishedWork: "The export cannot proceed until this is fixed." });
    await refuses(stopId, { ...V, finishedWork: "maybe" });
  });

  test("AC-30: finishedWork is worded by Conveyor, so no Operator text reaches the holds-up part", async () => {
    const { transition, call, stored } = await world();
    const stopId = transition("stopped");
    await call(stopId, { ...V, finishedWork: "at-risk" });
    expect(stored(stopId)?.holdsUp).toBe("Finished work may be at risk.");
    await call(stopId, V);
    expect(stored(stopId)?.holdsUp).toBe("Nothing finished is at risk.");
  });

  test("AC-15.2: the bare words of a name are accepted", async () => {
    const { transition, call, stored } = await world();
    const stopId = transition("stopped");
    await call(stopId, { ...V, cause: "The workspace was pushed twice and the operator history is long." });
    expect(stored(stopId)).not.toBeNull();
  });

  test("AC-16.1: fewer than two options are refused, two are stored with distinct ids", async () => {
    const { w, issueId, transition, call, refuses } = await world();
    const stopId = transition("stopped");
    await refuses(stopId, { ...V, options: [] });
    await refuses(stopId, { ...V, options: [V.options[0]] });
    await call(stopId, V);
    const { explainStop } = await import("../../src/core/stop-explanation");
    const view = explainStop(w.store, issueId)!;
    expect(view.options).toHaveLength(2);
    expect(new Set(view.options.map((option) => option.id)).size).toBe(2);
  });

  test("AC-17.1: more than four options are refused, four are stored", async () => {
    const { transition, call, refuses, stored } = await world("review");
    const stopId = transition("stopped");
    const four = [
      V.options[0], { label: "Wait a bit", kind: "retry-later", delayMinutes: 30, recommended: false, cost: "Slower." },
      { label: "Go back", kind: "return", stage: "implementation", recommended: false, cost: "Redoes work." }, V.options[1],
    ];
    await refuses(stopId, { ...V, options: [...four, V.options[1]] });
    await call(stopId, { ...V, options: four });
    expect(stored(stopId)?.options).toHaveLength(4);
  });

  test("AC-18.1: no recommended option is refused", async () => {
    const { transition, refuses } = await world();
    const stopId = transition("stopped");
    await refuses(stopId, { ...V, options: [{ ...V.options[0], recommended: false }, V.options[1]] });
  });

  test("AC-19.1: more than one recommended option is refused", async () => {
    const { transition, refuses } = await world();
    const stopId = transition("stopped");
    await refuses(stopId, { ...V, options: [V.options[0], { ...V.options[1], recommended: true, recommendedReason: "Also good." }] });
  });

  test("AC-20.1: an option without cost-or-risk text is refused", async () => {
    const { transition, refuses } = await world();
    const stopId = transition("stopped");
    const without = (index: number) => { const input = clone(V) as unknown as { options: Input[] }; delete input.options[index]!.cost; return input; };
    await refuses(stopId, without(1));
    await refuses(stopId, withOption(1, { cost: "" }));
    await refuses(stopId, withOption(1, { cost: "   " }));
    await refuses(stopId, without(0));
  });

  test("AC-21.1: a recommended option without a reason is refused", async () => {
    const { transition, call, refuses, stored } = await world();
    const stopId = transition("stopped");
    const input = clone(V) as unknown as { options: Input[] };
    delete input.options[0]!.recommendedReason;
    await refuses(stopId, input);
    await refuses(stopId, withOption(0, { recommendedReason: "" }));
    await refuses(stopId, withOption(0, { recommendedReason: "   " }));
    await call(stopId, V);
    expect(stored(stopId)).not.toBeNull();
  });

  test("AC-22.1: an option kind other than the eight is refused, so none can merge, deploy, close or delete", async () => {
    const { transition, call, refuses, stored } = await world("review");
    const stopId = transition("stopped");
    for (const kind of ["merge", "deploy", "close", "delete", "answer", "retry", ""]) await refuses(stopId, withOption(1, { kind }));
    await call(stopId, { ...V, options: [V.options[0], { label: "Later", kind: "retry-later", delayMinutes: 5, recommended: false, cost: "c" },
      { label: "Back", kind: "return", stage: "implementation", recommended: false, cost: "c" }, V.options[1]] });
    expect(stored(stopId)?.options.map((option) => option.kind)).toEqual(["retry-now", "retry-later", "return", "pause"]);
  });

  test("AC-10.1 the four step kinds are recordable", async () => {
    const { w, issueId, transition, call, refuses, stored } = await world("review");
    const stopId = transition("stopped");
    const steps: Array<[string, Input, RegExp]> = [
      ["rerun-deploy", {}, /rerun/i], ["start-check", { checkName: "e2e" }, /e2e/], ["update-branch", {}, /update/i], ["re-review", {}, /review/i],
    ];
    for (const [kind, extra, action] of steps) {
      await call(stopId, withOption(0, { kind, ...extra, recommendedReason: "Conveyor verifies it first." }));
      expect(stored(stopId)?.options.map((option) => String(option.kind))).toEqual([kind, "pause"]);
      const shown = explainStop(w.store, issueId)!.options[0]!;
      expect(String(shown.kind)).toBe(kind);
      expect(shown.action).toMatch(action);
      expect(shown.action).toContain("Conveyor checks");
    }
    expect(explainStop(w.store, issueId)!.options[0]).toMatchObject({ kind: "re-review", recommended: true });
    const other = transition("stopped");
    await refuses(other, withOption(0, { kind: "start-check" }));
    await refuses(other, withOption(0, { kind: "rerun-deploy", checkName: "e2e" }));
    await refuses(other, withOption(0, { kind: "update-branch", stage: "implementation" }));
    for (const kind of ["merge", "deploy", "close"]) await refuses(other, withOption(0, { kind }));
    const chosen = EVENT_CATALOGUE["item.optionChosen"].payload;
    for (const kind of ["rerun-deploy", "start-check", "update-branch", "re-review"]) expect(chosen.safeParse({ stopId, kind }).success).toBe(true);
  });

  test("AC-23.1: a return option must name a stage before the stopped one", async () => {
    const review = await world("review");
    const reviewStop = review.transition("stopped");
    const back = (stage?: string): Input => withOption(1, { kind: "return", cost: "Redoes work.", ...(stage === undefined ? {} : { stage }) });
    for (const stage of ["review", "qa", undefined]) await review.refuses(reviewStop, back(stage));
    await review.call(reviewStop, back("implementation"));
    expect(review.stored(reviewStop)).not.toBeNull();
    await opened?.close();
    const first = await world("implementation");
    const firstStop = first.transition("stopped");
    await first.refuses(firstStop, back("review"));
    await first.refuses(firstStop, back("implementation"));
  });

  test("AC-24.2: an option text of the Operator's own is refused and never shown", async () => {
    const { transition, refuses } = await world();
    const stopId = transition("stopped");
    await refuses(stopId, withOption(1, { effect: "Merges the pull request" }));
  });

  test("AC-29.1: an explanation without a certainty is refused; each of the three is stored", async () => {
    const { transition, call, refuses, stored } = await world();
    const stopId = transition("stopped");
    const input = clone(V) as unknown as Input;
    delete input.certainty;
    await refuses(stopId, input);
    await refuses(stopId, { ...V, certainty: "maybe" });
    await refuses(stopId, { ...V, certainty: "" });
    for (const certainty of (["certain", "likely", "unknown"] as const)) {
      await call(stopId, { ...V, certainty });
      expect(stored(stopId)?.certainty).toBe(certainty);
    }
  });

  test("a stop that is not the current one, or another item's stop, is refused; the event carries ids only", async () => {
    const { w, transition, call, stored } = await world();
    const first = transition("stopped");
    transition("resumed");
    const second = transition("stopped");
    await expect(call(first, V)).rejects.toThrow();
    const seq = w.store.events().latestSeq();
    await call(second, V);
    const events = w.store.events().read({ afterSeq: seq }).filter((event) => event.type === "item.stopExplanationRecorded");
    expect(events).toHaveLength(1);
    expect(Object.keys(EVENT_CATALOGUE)).toContain("item.stopExplanationRecorded");
    expect(events[0]!.payload).toEqual({ stopId: second });
    expect(stored(second)?.whatHappened).toBe(V.whatHappened);
  });
});

describe("a repeated stop", () => {
  /** Stop 1 with change head `first`, a real retry, stop 2 with change head `second`. */
  async function repeated(options: { first: string; second: string; secondStage?: string; retry?: boolean }) {
    const t = await world();
    const { w, issueId } = t;
    const indicator = (head: string) => w.store.saveIndicator(issueId, head, {
      id: "ci", label: "CI", state: "passing", detail: "", progress: "", url: null, observedAt: new Date().toISOString(), entries: [], reference: null,
    }, true);
    indicator(options.first);
    const stop1 = t.transition("stopped");
    if (options.retry !== false) {
      const retries = new ItemRetries({
        config: { ...w.config, labelPrefix: w.config.settings.labelPrefix }, store: w.store, source: w.items.client, fencedSource: () => w.items.client,
        hasLiveRun: () => false, isRunning: () => false, stageCreatesChildren: () => false,
        reconcile: async (_repository, number) => { await w.refresh(number); }, eventsSettled: async () => {}, scheduledCheck: () => undefined,
      });
      await retries.retry(issueId, "", "owner");
    }
    indicator(options.second);
    w.items.issues.get(1)!.labels = ["conveyor", `conveyor:${options.secondStage ?? "implementation"}`, "conveyor:blocked"];
    await w.refresh(1);
    const stop2 = t.transition("stopped", options.secondStage ?? "implementation");
    return { ...t, stop1, stop2 };
  }

  test("AC-26.1: retry now cannot be recommended when the same stage stopped again with the same head after a retry", async () => {
    const t = await repeated({ first: "H1", second: "H1" });
    await expect(t.call(t.stop2, V)).rejects.toThrow("repeated stop");
    expect(t.stored(t.stop2)).toBeNull();
  });

  test("AC-26.2: a different change head allows retry now", async () => {
    const t = await repeated({ first: "H1", second: "H2" });
    await t.call(t.stop2, V);
    expect(t.stored(t.stop2)).not.toBeNull();
  });

  test("AC-26.3: a different stage allows retry now", async () => {
    const t = await repeated({ first: "H1", second: "H1", secondStage: "review" });
    await t.call(t.stop2, V);
    expect(t.stored(t.stop2)).not.toBeNull();
  });

  test("AC-26.4: a previous stop that was not followed by a retry does not count", async () => {
    const t = await repeated({ first: "H1", second: "H1", retry: false });
    await t.call(t.stop2, V);
    expect(t.stored(t.stop2)).not.toBeNull();
  });

  test("AC-27.1: with no recorded explanation, a repeated stop's fallback recommends pause and not retry now", async () => {
    const t = await repeated({ first: "H1", second: "H1" });
    const view = explainStop(t.w.store, t.issueId)!;
    expect(view.source).toBe("fallback");
    expect(view.options.map((option) => [option.kind, option.recommended])).toEqual([["retry-now", false], ["pause", true]]);
    expect(view.options.find((option) => option.recommended)!.recommendedReason).toBeTruthy();
  });

  test("AC-27.2: without the repeated condition the fallback recommends retry now", async () => {
    const t = await repeated({ first: "H1", second: "H1", retry: false });
    const view = explainStop(t.w.store, t.issueId)!;
    expect(view.options.map((option) => [option.kind, option.recommended])).toEqual([["retry-now", true], ["pause", false]]);
  });

  test("AC-26.5: retry later may still be recommended after a repeated stop", async () => {
    const t = await repeated({ first: "H1", second: "H1" });
    await t.call(t.stop2, { ...V, options: [{ label: "Wait", kind: "retry-later", delayMinutes: 30, recommended: true, recommendedReason: "Load drops later.", cost: "Slower." }, V.options[1]] });
    expect(t.stored(t.stop2)?.options[0]?.kind).toBe("retry-later");
  });
});


describe("the store's explanation events", () => {
  const types = (w: ItemWorld, after: number) => w.store.events().read({ afterSeq: after }).map((event) => event.type).filter((type) => type.startsWith("item.stopExplanation"));

  test("a write that changes nothing announces nothing and a removal is announced with the stop id only", async () => {
    const { w, issueId, transition, call, stored } = await world();
    const stopId = transition("stopped");
    const seq = w.store.events().latestSeq();
    await call(stopId, clone(V));
    await call(stopId, clone(V));
    expect(types(w, seq)).toEqual(["item.stopExplanationRecorded"]);
    w.store.stopExplanations().clear(issueId, stopId);
    w.store.stopExplanations().clear(issueId, stopId);
    expect(stored(stopId)).toBeNull();
    const events = w.store.events().read({ afterSeq: seq }).filter((event) => event.type === "item.stopExplanationCleared");
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toEqual({ stopId });
  });

  test("an option id changes when the explanation of the stop is replaced, so a control shown before no longer selects an option", async () => {
    const { w, issueId, transition, call } = await world();
    const stopId = transition("stopped");
    const before = explainStop(w.store, issueId)!;
    expect(before.source).toBe("fallback");
    await call(stopId, clone(V));
    const after = explainStop(w.store, issueId)!;
    expect(after.source).toBe("operator");
    expect(after.options.map((option) => option.id).filter((id) => before.options.some((old) => old.id === id))).toEqual([]);
    expect(after.cause).toBe(V.cause);
  });

  test("a retry-now option names the stage a retry reaches, not only the stopped one", async () => {
    const { w, issueId } = await world("ci-gate");
    w.store.beginStageTransition({
      id: "ci-stop", issueId, fromStage: "ci-gate", toStage: "ci-gate", kind: "stopped", sourceMutationId: null,
      detail: { reason: "red", requiredFixes: [], resultStatus: null, retryTargetStage: "implementation", retryFeedback: { from: { stage: "ci-gate", taskInstanceId: "x" }, message: "red" } },
    });
    w.store.completeStageTransition("ci-stop");
    expect(explainStop(w.store, issueId)!.options[0]!.action).toContain("implementation");
  });

  test("a different head observed on the change, with no indicator at all, is not a repeated stop", async () => {
    const { w, issueId, transition } = await world();
    w.store.events().append("change.headObserved", { headSha: "a".repeat(40) }, { issueId });
    transition("stopped");
    w.store.stopExplanations().markRetried(issueId);
    w.store.events().append("change.headObserved", { headSha: "b".repeat(40) }, { issueId });
    const second = transition("stopped");
    expect(w.store.stopExplanations().repeated(issueId, second)).toBe(false);
  });

  test("the same head observed on the change at both stops, with no indicator, is a repeated stop", async () => {
    const { w, issueId, transition } = await world();
    w.store.events().append("change.headObserved", { headSha: "a".repeat(40) }, { issueId });
    transition("stopped");
    w.store.stopExplanations().markRetried(issueId);
    const second = transition("stopped");
    expect(w.store.stopExplanations().repeated(issueId, second)).toBe(true);
  });

  test("a stop whose change head was not observed is not a repeated stop", async () => {
    const { w, issueId, transition } = await world();
    const first = transition("stopped");
    w.store.stopExplanations().markRetried(issueId);
    const second = transition("stopped");
    expect(w.store.stopExplanations().repeated(issueId, second)).toBe(false);
    expect(first).not.toBe(second);
  });
});
