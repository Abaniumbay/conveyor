import { describe, expect, test } from "bun:test";

import { stateCardKind } from "../../src/web/state-card-kind";

const base = {
  state: "active", blocked: false, stopExplanation: null, paused: false, repositoryPaused: false, working: false, dependencies: [], waiting: null,
} as const;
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
    expect(stateCardKind({ ...base, working: true, dependencies: [dependency(false)] })).toBeNull();
  });

  test("an item that waits shows its wait", () => {
    expect(stateCardKind({ ...base, waiting })).toBe("waiting");
  });

  test("a finished item and one simply worked on show no card", () => {
    expect(stateCardKind({ ...base, state: "done", blocked: true })).toBeNull();
    expect(stateCardKind({ ...base, working: true })).toBeNull();
  });
});
