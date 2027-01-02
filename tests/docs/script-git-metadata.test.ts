import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "../..");

describe("script step Git metadata documentation", () => {
  test("AC-5.1: the script-step container description and the confinement name the linked worktree's Git paths", async () => {
    const configuration = await readFile(path.join(root, "docs/configuration.md"), "utf8");
    const spec = await readFile(path.join(root, "SPEC.md"), "utf8");
    const start = configuration.indexOf("is bind-mounted read-write at\n  `/workspace`");
    const container = configuration.slice(start, configuration.indexOf("- The process runs as the service user", start));
    const confinement = spec.split("\n").find((paragraph) => paragraph.includes("The confinement of the step"))!;
    for (const text of [container, confinement]) {
      expect(text).toMatch(/linked Git worktree/);
      expect(text).toMatch(/read-only/);
      expect(text).toContain("`hooks`");
      expect(text).toContain("`commondir`");
      expect(text).toMatch(/fails the step's setup/);
    }
  });
});
