import { describe, expect, test } from "bun:test";

import { load, rejection } from "./run-access-fixture";

const REASON = "every run now goes to a worker";

describe("settings.placement was removed", () => {
  test("AC-1.1 a root placement in any form is refused with its path and the new rule, not a schema error", async () => {
    for (const placement of ["local", "remote", "prefer-remote", { where: "remote" }, { where: "prefer-remote", labels: ["fast"] }]) {
      const message = await rejection({ root: { placement } });
      expect(message).toContain("settings.placement");
      expect(message).toContain(REASON);
      expect(message).not.toContain("Invalid input");
      expect(message).not.toContain("placement labels were removed");
    }
  });

  test("AC-1.2 every level that can carry settings names its own path", async () => {
    const step = { id: "check", task: "script.run", with: { script: "/opt/check.ts", recovery: "replay-safe", settings: { placement: "remote" } } };
    const messages = [
      await rejection({ repositories: { repo: { settings: { placement: "remote" } } } }),
      await rejection({ stages: { implementation: { placement: "remote" } } }),
      await rejection({ actions: [step] }, { compile: true }),
      await rejection({ root: { placement: "remote" } }),
    ];
    for (const message of messages) {
      expect(message).toContain(REASON);
      expect(message).toContain("placement");
    }
    expect(messages[0]).toContain("repositories.repo.settings.placement");
    expect(messages[1]).toContain("pipelines.repo.stages.0.settings.placement");
    expect(messages[2]).toContain("pipelines.repo.stages[0].actions[0]: invalid with for script.run: settings.placement:");
    expect(messages[3]).toContain("- settings.placement:");
    expect(new Set(messages.map((message) => message.split("\n")[1])).size).toBe(4);
  });

  test("AC-1.2 a pipeline-mode stage of another repository names its own path", async () => {
    const message = await rejection({ repositories: { repo: {}, other: {} }, stagesOf: { other: { review: { placement: "local" } } } });
    expect(message).toContain("pipelines.other.stages.1.settings.placement");
    expect(message).toContain(REASON);
  });

  test("AC-1.3 a configuration without placement loads, and a key called placement outside a settings block is kept", async () => {
    expect((await load({})).settings.environment).toBeDefined();
    const config = await load({ root: { environment: { placement: "x" } } });
    expect(config.settings.environment).toMatchObject({ placement: "x" });
  });
});
