import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "../..");

describe("context history retention documentation", () => {
  test("documents settings.retention.contextHistory, its 30d default and the eligibility rules", async () => {
    const configuration = await readFile(path.join(root, "docs/configuration.md"), "utf8");
    expect(configuration).toContain("contextHistory");
    expect(configuration).toMatch(/default\s+`30d`/);
    expect(configuration).toMatch(/highest stored version/);
    expect(configuration).toMatch(/closed at the source/);
    expect(configuration).toMatch(/open pull request/);
    expect(configuration).toMatch(/pending question/);
    expect(configuration).toMatch(/execution journals, the stage epochs/);
  });
});
