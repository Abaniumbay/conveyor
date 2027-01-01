import { describe, expect, test } from "bun:test";

import { stageTimes, type TimedTransition } from "../../src/web/stage-time";

const T = Date.parse("2026-10-10T10:00:00.000Z");
const at = (seconds: number) => new Date(T + seconds * 1000).toISOString();
const move = (kind: string, toStage: string, seconds: number): TimedTransition => ({ kind, toStage, createdAt: at(seconds) });

describe("stage times", () => {
  test("AC-5.1: a stopped item's wait is reported apart and left out of its stage time", () => {
    const transitions = [move("advance", "implementation", -600), move("advance", "ci-gate", 0), move("stopped", "ci-gate", 240)];
    const times = stageTimes(transitions, { state: "needs-intervention" }, T + 8_820_000);
    expect(times.seconds.get("ci-gate")).toBe(240);
    expect(times.seconds.get("implementation")).toBe(600);
    expect(times.waited).toEqual({ stage: "ci-gate", seconds: 8_580 });
  });

  test("AC-5.1: a running item has no wait, and its stage time runs to now", () => {
    const times = stageTimes([move("advance", "ci-gate", 0)], { state: "active" }, T + 240_000);
    expect(times.seconds.get("ci-gate")).toBe(240);
    expect(times.waited).toBeNull();
  });

  test("AC-5.1: a stage visited twice sums its working time, and only the open stop is a wait", () => {
    const transitions = [
      move("advance", "ci-gate", 0), move("correction", "implementation", 100),
      move("advance", "ci-gate", 400), move("stopped", "ci-gate", 460),
    ];
    const times = stageTimes(transitions, { state: "needs-intervention" }, T + 1_000_000);
    expect(times.seconds.get("ci-gate")).toBe(100 + 60);
    expect(times.seconds.get("implementation")).toBe(300);
    expect(times.waited).toEqual({ stage: "ci-gate", seconds: 540 });
  });

  test("AC-5.1: an item resumed after a stop no longer waits, and the stop's hours are not its stage time", () => {
    const transitions = [move("advance", "ci-gate", 0), move("stopped", "ci-gate", 60), move("resumed", "ci-gate", 7_260)];
    const times = stageTimes(transitions, { state: "active" }, T + 7_320_000);
    expect(times.seconds.get("ci-gate")).toBe(120);
    expect(times.waited).toBeNull();
  });
});
