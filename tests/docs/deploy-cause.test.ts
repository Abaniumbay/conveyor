import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");
const text = async (file: string) => (await readFile(path.join(ROOT, file), "utf8")).replace(/\s+/g, " ");

describe("the Deploy stop cause", () => {
  test.each(["SPEC.md", "docs/dashboard.md", "docs/operator-mcp.md"])("AC-16.1: %s says Conveyor never gives a stop the cause Deploy and only a person or the Operator sets it", async (file) => {
    const doc = await text(file);
    expect(doc).toContain("Conveyor never gives a stop the cause Deploy itself");
    expect(doc).toMatch(/only a person .*or the Operator sets it/);
    expect(doc).not.toMatch(/deployment stage (is|being) (guessed|inferred)/i);
  });

  test("AC-13.2: no code in src infers a deployment stage or assigns the cause Deploy", async () => {
    const files = (await readdir(path.join(ROOT, "src"), { recursive: true })).filter((file) => file.endsWith(".ts"));
    const allowed = new Set(["core/stop-cause.ts", "db/migrations.ts"]);
    const found: string[] = [];
    for (const file of files) {
      const source = await readFile(path.join(ROOT, "src", file), "utf8");
      if (/deploymentStage|PACKAGED_DEPLOY_STEP|runsPackagedDeployStep|"deployment"/.test(source)) found.push(`${file}: deployment inference`);
      if (!allowed.has(file) && /["']Deploy["']/.test(source)) found.push(`${file}: the cause Deploy`);
    }
    expect(found).toEqual([]);
  });
});
