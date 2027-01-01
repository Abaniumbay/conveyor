import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "../..");

describe("required-CI repeated failure documentation", () => {
  test("SPEC.md and the task catalogue state that a repeat requires a new head", async () => {
    const [specification, tasks] = await Promise.all([
      readFile(path.join(root, "SPEC.md"), "utf8"),
      readFile(path.join(root, "docs/tasks.md"), "utf8"),
    ]);

    expect(specification).toMatch(/counts as repeated only when an earlier correction of this item named/);
    expect(tasks).toMatch(/same head observed again never counts as a repeat/);
  });

  test("SPEC.md and the task catalogue describe the wait for every check, the full correction and what repeats", async () => {
    const [specification, tasks] = await Promise.all([
      readFile(path.join(root, "SPEC.md"), "utf8"),
      readFile(path.join(root, "docs/tasks.md"), "utf8"),
    ]);

    for (const text of [specification, tasks]) {
      expect(text).toMatch(/every check of the head/i);
      expect(text).toMatch(/names every failed check/i);
      expect(text).toMatch(/an earlier correction (?:of this item )?named/i);
    }
  });

  test("the dashboard documentation shows a stopped item's wait apart from its stage time", async () => {
    const dashboard = await readFile(path.join(root, "docs/dashboard.md"), "utf8");

    expect(dashboard).toContain("Waiting for you");
    expect(dashboard).toMatch(/shown apart from the stage's own time/);
  });
});
