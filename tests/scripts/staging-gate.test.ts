import { describe, expect, test } from "bun:test";

import { SCENARIOS, type Outcome } from "../../scripts/staging-gate";

const scenario = (id: string) => SCENARIOS.find((entry) => entry.id === id)!;
const stopped = { kind: "stopped", fromStage: "implementation", toStage: "implementation", reason: "x" };
const sentBack = { kind: "correction", fromStage: "ci-gate", toStage: "implementation", reason: "CI failed" };
const outcome = (over: Partial<Outcome>): Outcome => ({ stage: "implementation", state: "blocked", why: "", transitions: [stopped], ciAttempts: 1, ...over });

describe("staging gate scenarios", () => {
  test("a missing command passes only when its error is shown and the item stopped once", () => {
    const check = scenario("missing-command").check;
    expect(check(outcome({ state: "stopped", why: "exited 127: npm: command not found" }))).toEqual([]);
    expect(check(outcome({ state: "stopped", why: "The cause is not known." }))).toHaveLength(2);
    expect(check(outcome({ state: "stopped", why: "127 command not found", transitions: [stopped, stopped] }))).toEqual(["it stopped 2 times"]);
  });

  test("an ordinary item passes only when it is done and never stopped", () => {
    const check = scenario("ordinary-item").check;
    expect(check(outcome({ state: "done", stage: "cleanup", transitions: [] }))).toEqual([]);
    expect(check(outcome({ state: "done", transitions: [stopped] }))).toEqual(["it stopped 1 times"]);
    expect(check(outcome({}))[0]).toContain("not done");
  });

  test("a failing CI check passes only with one send-back, its error line and one attempt", () => {
    const check = scenario("ci-fails").check;
    const good = outcome({ why: "It had been sent back with:\nERROR: staging scenario: x", transitions: [sentBack, stopped] });
    expect(check(good)).toEqual([]);
    expect(check({ ...good, ciAttempts: 2 })).toEqual(["the CI run has 2 attempts, not 1"]);
    expect(check({ ...good, transitions: [sentBack, sentBack, stopped] })).toEqual(["CI did not send it back exactly once"]);
    expect(check({ ...good, state: "done" })).toContain("the item was merged although its CI check fails");
  });
});
