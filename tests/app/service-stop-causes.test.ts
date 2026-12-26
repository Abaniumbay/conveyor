import { describe, expect, test } from "bun:test";

import { causeOfFailure } from "../../src/app/stop-cause";
import { ContainerSetupError } from "../../src/isolation/agent-container";
import { ExecutionLostError } from "../../src/execution/types";
import { CodexRunnerError } from "../../src/plugins/codex/codex";
import { WorkspaceError } from "../../src/workspace/manager";
import { deliveryWorld } from "../support/delivery-world";

describe("the cause of a failure outside the stage's own tasks", () => {
  test("AC-34.1 AC-35.1 AC-36.1 AC-43.1 classifies environment, usage-limit, login and other failures", () => {
    expect(causeOfFailure(new ContainerSetupError("the container image is missing"))).toBe("Environment");
    expect(causeOfFailure(new ExecutionLostError("the worker went away"))).toBe("Environment");
    expect(causeOfFailure(new WorkspaceError("git worktree add failed"))).toBe("Environment");
    expect(causeOfFailure(new Error("bubblewrap could not be started"))).toBe("Environment");
    expect(causeOfFailure(new Error("spawn git ENOENT"))).toBe("Environment");
    expect(causeOfFailure(new CodexRunnerError("You've hit your usage limit.", "usage-limit", 1, ""))).toBe("Usage limit or login");
    expect(causeOfFailure(new Error("Claude Code login has expired; run claude login"))).toBe("Usage limit or login");
    expect(causeOfFailure(new Error("Codex login is missing"))).toBe("Usage limit or login");
    expect(causeOfFailure(new Error("runner crashed"))).toBe("Other");
    expect(causeOfFailure("plain text")).toBe("Other");
  });

  test("AC-34.2 AC-36.2 a stop after exhausted infrastructure attempts is recorded with the failure's cause", async () => {
    const cases: Array<[Error, string]> = [
      [new ContainerSetupError("the container image is missing"), "Environment"],
      [new Error("runner crashed"), "Other"],
      [new CodexRunnerError("Codex exited with code 1: WARNING: This thread is configured to ask a human for approval.", "process", 1, ""), "Other"],
    ];
    for (const [failure, cause] of cases) {
      const world = await deliveryWorld({ agentFailure: failure, settings: { retries: { infrastructureAttempts: 0, usageLimitAttempts: 0, minBackoff: "1s", maxBackoff: "4s" } } });
      try {
        await world.step();
        const stops = world.store.sqlite().query("SELECT cause FROM stage_transitions WHERE kind = 'stopped' AND status = 'completed'").all();
        expect(stops).toEqual([{ cause }]);
      } finally {
        await world.close();
      }
    }
  });
});
