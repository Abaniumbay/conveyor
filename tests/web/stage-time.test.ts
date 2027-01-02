import { describe, expect, test } from "bun:test";

import { stageRounds, stageTimes, wholeTime, type RoundTransition, type TimedTransition } from "../../src/web/stage-time";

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

describe("card time", () => {
  test("a paused item's stage time stops at the pause and continues after it resumes", () => {
    const open = [move("advance", "implementation", 0), move("paused", "implementation", 100)];
    expect(stageTimes(open, { state: "paused" }, T + 7_000_000).seconds.get("implementation")).toBe(100);
    expect(stageTimes(open, { state: "paused" }, T + 9_000_000).seconds.get("implementation")).toBe(100);
    const resumed = [...open, move("resumed", "implementation", 7_300)];
    expect(stageTimes(resumed, { state: "active" }, T + 7_400_000).seconds.get("implementation")).toBe(200);
    const rounds = stageRounds(resumed, { state: "active" }, T + 7_400_000).get("implementation")!;
    expect(rounds.reduce((sum, round) => sum + round.seconds, 0)).toBe(200);
  });

  test("a finished item's whole time runs from its first stage entry to Done and ignores the clock", () => {
    const transitions: TimedTransition[] = [
      { kind: "onboard", toStage: null, createdAt: at(-50) },
      move("advance", "refinement", 0), move("advance", "implementation", 600), move("stopped", "implementation", 900),
      move("resumed", "implementation", 4_500), move("advance", "review", 5_000), { kind: "advance", toStage: null, createdAt: at(6_000) },
    ];
    expect(wholeTime(transitions, { state: "done" })).toBe(6_000);
    expect(wholeTime(transitions, { state: "active" })).toBeNull();
  });
});

describe("stage rounds", () => {
  const entry = (kind: string, toStage: string, seconds: number, extra: Partial<RoundTransition> = {}): RoundTransition => ({ kind, toStage, createdAt: at(seconds), ...extra });

  test("AC-7.1: a stage has a round per entry, each with its own time and what sent the item back", () => {
    const transitions = [
      entry("advance", "implementation", 0), entry("advance", "review", 100),
      entry("correction", "implementation", 300, { reason: "Blocking finding: missing test", requiredFixes: ["add test"], gate: "review-findings" }),
      entry("advance", "ci-gate", 500),
      entry("correction", "implementation", 600, { reason: "Required check lint failed", gate: "ci-gate" }),
      entry("correction", "implementation", 900, { actor: "Amir · dashboard" }),
    ];
    const rounds = stageRounds(transitions, { state: "active" }, T + 1_200_000);
    expect(rounds.get("implementation")!.map((round) => round.seconds)).toEqual([100, 200, 300, 300]);
    expect(rounds.get("implementation")!.map((round) => round.cause?.kind)).toEqual([undefined, "review-finding", "failed-gate", "person"]);
    expect(rounds.get("implementation")![1]!.cause).toEqual({ kind: "review-finding", text: "Blocking finding: missing test", fixes: ["add test"] });
    expect(rounds.get("implementation")![2]!.cause).toMatchObject({ kind: "failed-gate", gate: "ci-gate", text: "Required check lint failed" });
    expect(rounds.get("implementation")![3]!.cause).toMatchObject({ kind: "person", actor: "Amir · dashboard" });
    expect(rounds.get("review")).toEqual([{ seconds: 200 }]);
    expect(rounds.get("ci-gate")).toEqual([{ seconds: 100 }]);
    const total = stageTimes(transitions, { state: "active" }, T + 1_200_000).seconds.get("implementation");
    expect(rounds.get("implementation")!.reduce((sum, round) => sum + round.seconds, 0)).toBe(total!);
  });

  test("AC-7.1: a stop and a resume inside a stay add no round, and the wait adds no seconds", () => {
    const rounds = stageRounds([entry("advance", "ci-gate", 0), entry("stopped", "ci-gate", 60), entry("resumed", "ci-gate", 7_260)], { state: "active" }, T + 7_320_000);
    expect(rounds.get("ci-gate")).toEqual([{ seconds: 120 }]);
  });
});
