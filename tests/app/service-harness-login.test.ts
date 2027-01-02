import { afterEach, beforeEach, expect, jest, test } from "bun:test";

import { HARNESS_LOGIN_CHECK_INTERVAL_MS as INTERVAL } from "../../src/app/harness-login";
import type { LoginState } from "../../src/core/plugins";
import { deliveryWorld } from "../support/delivery-world";
import { dashboardViews } from "../support/dashboard";
import { advance } from "../support/wait";

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

const LINE = /^codex login failing since \S+, (\d+) items? waiting$/;

test("an expired harness login makes the item wait, notifies once, shows on the dashboard and resumes when the login works", async () => {
  let answer: LoginState = "expired";
  let checks = 0;
  const loginError = Object.assign(new Error("Failed to refresh token status=401"), { kind: "login" });
  const world = await deliveryWorld({
    failAgent: ({ count }) => (count === 1 ? loginError : undefined),
    loginState: async () => { checks += 1; return answer; },
    settings: { retries: { infrastructureAttempts: 0, usageLimitAttempts: "unlimited", minBackoff: "1s", maxBackoff: "4s" } },
  });
  try {
    const account = world.store.createDashboardUser("owner", "hash");
    world.store.putPushSubscription(account.id, "https://push.example/a", { p256dh: "k", auth: "s" });
    const pushes = () => world.store.pendingPushEvents().filter((event) => event.id.startsWith("harness-login:"));
    const warnings = () => dashboardViews(world.service).dashboard("csrf").systemWarnings.filter((line) => LINE.test(line));

    // AC-2.3: the failure is a wait, not an error and not a retry.
    await world.step();
    const stage = world.store.getStageState("issue")!;
    expect(world.labelWrites.flat()).not.toContain("conveyor:error");
    expect(stage.status).not.toBe("error");
    expect(world.store.getIssue("issue")!.projectedState).toBe("active");
    expect(world.service.controlSources().waitingReason("issue")).toContain("codex login");
    expect(world.store.listConversationMessages("issue").map((m) => m.message).join("\n")).not.toContain("stopped after");
    const runs = world.agentRuns.length;

    // AC-4.2 and AC-5.1: one notification naming the harness; one dashboard line with the count.
    expect(pushes()).toHaveLength(1);
    expect(world.store.pushEventText(pushes()[0]!)).toContain("codex");
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/1 item waiting$/);

    // A check that still says expired neither starts the agent nor notifies again.
    await advance(INTERVAL);
    expect(checks).toBe(2); // the confirmation of the failure, then the timed recheck
    await world.step();
    expect(world.agentRuns).toHaveLength(runs);
    expect(pushes()).toHaveLength(1);

    // AC-3.4 and AC-5.2: once the check says valid the item continues on its own and the line is gone.
    answer = "valid";
    await advance(INTERVAL);
    expect(checks).toBe(3);
    await world.step();
    expect(world.agentRuns.length).toBeGreaterThan(runs);
    expect(world.store.getStageState("issue")!.status).not.toBe("error");
    expect(world.labelWrites.flat()).not.toContain("conveyor:error");
    expect(warnings()).toEqual([]);
  } finally {
    await world.close();
  }
});
