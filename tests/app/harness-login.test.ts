import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import { HARNESS_LOGIN_CHECK_INTERVAL_MS as INTERVAL, HarnessLogins, type HarnessLoginAnswer } from "../../src/app/harness-login";
import { advance } from "../support/wait";

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function fixture(initial: HarnessLoginAnswer = "expired") {
  const state = { answer: initial, checks: 0, notified: [] as string[], woken: [] as { harness: string; items: readonly string[] }[] };
  const logins = new HarnessLogins({
    check: async () => { state.checks += 1; return state.answer; },
    notify: (harness) => { state.notified.push(harness); },
    wake: (harness, items) => { state.woken.push({ harness, items }); },
  });
  return { state, logins };
}

describe("harness logins", () => {
  test("checks at the interval, keeps waiting while expired, and wakes the waiting items once when the login works", async () => {
    const { state, logins } = fixture();
    logins.markFailed("codex", "a");
    logins.markFailed("codex", "b");
    await advance(INTERVAL - 1);
    expect(state.checks).toBe(0);
    await advance(1);
    expect(state.checks).toBe(1);
    expect(logins.unavailable("codex")).toBe(true);
    await advance(INTERVAL - 1);
    expect(state.checks).toBe(1);
    await advance(1);
    expect(state.checks).toBe(2);
    state.answer = "valid";
    await advance(INTERVAL);
    expect(state.checks).toBe(3);
    expect(logins.unavailable("codex")).toBe(false);
    expect(state.woken).toEqual([{ harness: "codex", items: ["a", "b"] }]);
    await advance(INTERVAL * 3);
    expect(state.checks).toBe(3);
    expect(logins.snapshot()).toEqual([]);
  });

  test("a harness that cannot be asked is tried once after the interval, keeping its start and its single notification", async () => {
    const { state, logins } = fixture("unknown");
    logins.markFailed("claude-code", "a");
    const since = logins.snapshot()[0]!.since;
    await advance(INTERVAL);
    expect(logins.unavailable("claude-code")).toBe(false);
    expect(state.woken).toEqual([{ harness: "claude-code", items: ["a"] }]);
    logins.markFailed("claude-code", "a");
    expect(logins.unavailable("claude-code")).toBe(true);
    expect(logins.snapshot()[0]!.since).toBe(since);
    expect(state.notified).toEqual(["claude-code"]);
    await advance(INTERVAL);
    expect(logins.unavailable("claude-code")).toBe(false);
    logins.recovered("claude-code");
    expect(logins.snapshot()).toEqual([]);
  });

  test("notifies once per harness failure however many items report it, and again after the login worked", async () => {
    const { state, logins } = fixture();
    for (const item of ["a", "b", "c", "a"]) logins.markFailed("codex", item);
    logins.markFailed("claude-code", "e");
    expect(state.notified).toEqual(["codex", "claude-code"]);
    state.answer = "valid";
    await advance(INTERVAL);
    logins.markFailed("codex", "d");
    expect(state.notified).toEqual(["codex", "claude-code", "codex"]);
  });

  test("counts an item once and not after it is released or no longer waits", () => {
    const { logins } = fixture();
    logins.markFailed("codex", "a");
    logins.markFailed("codex", "b");
    logins.markFailed("codex", "b");
    expect(logins.snapshot()[0]!.waiting).toBe(2);
    logins.release("a");
    expect(logins.snapshot()[0]!.waiting).toBe(1);
    expect(logins.snapshot((id) => id !== "b")[0]!.waiting).toBe(0);
    logins.markFailed("codex", null);
    expect(logins.snapshot()[0]!.waiting).toBe(1);
  });
});
