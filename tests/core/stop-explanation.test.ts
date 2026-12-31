import { describe, expect, test } from "bun:test";

import type { StopFacts } from "../../src/core/stop-facts";
import { explainStop, type ExplainStore } from "../../src/core/stop-explanation";

/** A stopped item with these facts, as the store would give it. `handoff` records a stage the failure was handed to. */
function stopped(facts: StopFacts, options: { handoff?: boolean; repeated?: boolean } = {}): ExplainStore {
  const transition = {
    id: "stop", kind: "stop", fromStage: "ci-gate", toStage: "ci-gate", reason: "reason", stopFacts: facts,
    ...(options.handoff ? { retryTargetStage: "implementation", retryFeedback: "the failing checks" } : {}),
  };
  return {
    getIssue: () => ({ projectedState: "error", projectedStage: "ci-gate" }),
    listDependents: () => [],
    currentStopId: () => "stop",
    listStageTransitions: () => [transition],
    stopExplanations: () => ({ get: () => null, pendingRetry: () => null, repeated: () => options.repeated ?? false, summaryFailed: () => false }),
  } as unknown as ExplainStore;
}

const explain = (facts: StopFacts, options?: { handoff?: boolean; repeated?: boolean }) => explainStop(stopped(facts, options), "issue")!;

describe("the words of a stop Conveyor made", () => {
  test("names the checks that failed again and recommends handing them to the stage that can fix them", () => {
    const view = explain({ kind: "ci-rerun-failed", checks: ["build", "lint"] }, { handoff: true });
    expect(view.cause).toContain("checks build, lint failed again");
    expect(view.options.map((option) => [option.label, option.recommended])).toEqual([["Retry: hand the failure to the implementation stage", true], ["Pause", false]]);
  });

  test("recommends a pause when there is nothing to hand over, or the same stop came back", () => {
    for (const view of [explain({ kind: "flaky-tests", tests: ["a > b"] }), explain({ kind: "flaky-tests", tests: ["a > b"] }, { handoff: true, repeated: true })]) {
      expect(view.cause).toContain("a > b is a known flaky test");
      expect(view.options.find((option) => option.recommended)!.label).toBe("Pause");
    }
  });

  test("names the memory limit of a step that was killed", () => {
    const view = explain({ kind: "out-of-memory", memory: "2g", peak: null });
    expect(view.cause).toContain("limit 2g");
    expect(view.options.map((option) => option.label)).toEqual(["Pause", "Retry now"]);
  });

  test("says how often the item was sent back", () => {
    expect(explain({ kind: "return-limit", maxReturns: 5, lastFailure: "tests failed" }).whatHappened).toContain("(5)");
  });
});
