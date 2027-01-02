import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");

describe("the environment checks documentation", () => {
  test("operations.md says the Repositories page shows the engine's full message with secrets removed and everything else the short phrase", async () => {
    const doc = (await readFile(path.join(ROOT, "docs/operations.md"), "utf8")).replace(/\s+/g, " ");
    const start = doc.indexOf("## Environment checks");
    const rest = doc.slice(start + 1);
    const next = rest.indexOf("## ");
    const section = next === -1 ? rest : rest.slice(0, next);
    expect(start).toBeGreaterThan(-1);
    expect(section).toContain("Repositories page shows the engine's full message");
    expect(section).toContain("secrets removed");
    expect(section).toContain("The item's status, the text posted on GitHub and push notifications show only the short phrase");
  });
});
