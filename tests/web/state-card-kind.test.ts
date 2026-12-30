import { describe, expect, test } from "bun:test";

import { stateCardKind } from "../../src/web/state-card-kind";

const base = {
  state: "active", blocked: false, stopExplanation: null, paused: false, repositoryPaused: false, working: false, dependencies: [], waiting: null, approval: null, manualGates: [],
} as const;
const approval = { kind: "entry" as const, stageId: "review", gateId: "entry", reason: "Approve", paths: [], changeUrl: null };
const followUps = [{ stageId: "cleanup", gateId: "f", kind: "follow-up" as const, required: true, waiting: true, approvedBy: null, approvedAt: null }];
const dependency = (satisfied: boolean) => ({ id: "dep", repository: "sample", number: 9, title: "Before", url: null, satisfied });
const waiting = { kind: "waiting" as const, reason: "Waiting for CI", since: "2026-12-30T10:00:00Z", nextCheckAt: null, deadline: null };

describe("the state card an item page shows", () => {
  test("a stopped item shows its stop, whatever else holds", () => {
    expect(stateCardKind({ ...base, blocked: true, paused: true, waiting })).toBe("stopped");
  });

  test("a paused item, or one whose repository is paused, shows that it is paused", () => {
    expect(stateCardKind({ ...base, paused: true, waiting })).toBe("paused");
    expect(stateCardKind({ ...base, repositoryPaused: true })).toBe("paused");
  });

  test("an item that waits on an open dependency shows what blocks it, unless it is worked on", () => {
    expect(stateCardKind({ ...base, dependencies: [dependency(true), dependency(false)], waiting })).toBe("blocked");
    expect(stateCardKind({ ...base, working: true, dependencies: [dependency(false)] })).toBe("working");
  });

  test("an item that waits shows its wait", () => {
    expect(stateCardKind({ ...base, waiting })).toBe("waiting");
  });

  test("a finished item shows no card, and nor does one that neither runs nor waits", () => {
    expect(stateCardKind({ ...base, state: "done", blocked: true }, true)).toBeNull();
    expect(stateCardKind(base)).toBeNull();
  });

  test("a running item shows its run, unless something holds it", () => {
    expect(stateCardKind({ ...base, working: true, waiting })).toBe("working");
    expect(stateCardKind({ ...base, working: true, paused: true })).toBe("paused");
  });

  test("what a person must do comes first: a question, then an approval, then follow-ups, then a stop", () => {
    expect(stateCardKind({ ...base, blocked: true, approval, manualGates: followUps }, true)).toBe("question");
    expect(stateCardKind({ ...base, blocked: true, approval, manualGates: followUps })).toBe("approval");
    expect(stateCardKind({ ...base, blocked: true, manualGates: followUps })).toBe("follow-up");
    expect(stateCardKind({ ...base, blocked: true, manualGates: [{ ...followUps[0]!, waiting: false }] })).toBe("stopped");
  });
});
