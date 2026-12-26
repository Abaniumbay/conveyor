import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "../..");

/** The paragraphs that define `settings.resources` and explain what happens when its memory limit is hit. */
async function resourcesSection(): Promise<string> {
  const configuration = await readFile(path.join(root, "docs/configuration.md"), "utf8");
  const start = configuration.indexOf("`settings.resources` is `{ memory?");
  return configuration.slice(start, configuration.indexOf("`settings.containerRuntime`", start));
}

describe("out-of-memory documentation", () => {
  test("AC-23.1: the resources documentation says when an out-of-memory warning appears in the item's history", async () => {
    const section = await resourcesSection();
    expect(section).toMatch(/out[- ]of[- ]memory/i);
    expect(section).toMatch(/history/i);
    expect(section).toMatch(/warning/i);
    expect(section).toMatch(/script step that succeeds in spite of a kill/i);
    expect(section).toMatch(/agent run in which a process was killed/i);
  });

  test("AC-24.1: it names settings.resources.memory as the setting to raise after the stop, and says the agent is not sent back", async () => {
    const section = await resourcesSection();
    expect(section).toContain("raise `settings.resources.memory`");
    expect(section).toContain("needs-intervention");
    expect(section).toMatch(/agent is not sent back/i);
  });
});
