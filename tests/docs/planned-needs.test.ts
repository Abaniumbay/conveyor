import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

describe("planned needs documentation", () => {
  test("AC-6.1 tasks.md and configuration.md explain recording, the check, the stop and the wait", async () => {
    const tasks = await readFile("docs/tasks.md", "utf8");
    const configuration = await readFile("docs/configuration.md", "utf8");
    for (const text of [tasks, configuration]) {
      for (const word of ["item.needsAvailable", "settings.httpsHosts", "settings.agentImage", "stops", "waits"]) expect(text).toContain(word);
      expect(text).toMatch(/waits[^.]*and is tried again/);
    }
    expect(tasks).toMatch(/\| `item.setTestPlan` \|[^\n]*needs/);
    expect(configuration).toContain("before the item enters implementation");
  });
});
