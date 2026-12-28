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
    const files = (await readdir(path.join(ROOT, "src"), { recursive: true })).filter((file) => /\.tsx?$/.test(file));
    const allowed = new Set(["core/stop-cause.ts", "db/migrations.ts"]);
    const found: string[] = [];
    for (const file of files) {
      const source = await readFile(path.join(ROOT, "src", file), "utf8");
      if (/deploymentStage|PACKAGED_DEPLOY_STEP|runsPackagedDeployStep|["']deployment["']/.test(source)) found.push(`${file}: deployment inference`);
      if (!allowed.has(file) && /["']Deploy["']/.test(source)) found.push(`${file}: the cause Deploy`);
    }
    expect(found).toEqual([]);
  });
  test("AC-14.1: only tests that store, correct or name the cause Deploy mention it", async () => {
    const files = (await readdir(path.join(ROOT, "tests"), { recursive: true })).filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"));
    const allowed = new Set([
      "db/stop-causes.test.ts",
      "tasks/stop-cause.test.ts",
      "control/control.test.ts",
      "web/render.test.ts",
      "web/app/derive.test.ts",
      "app/delivery-report.test.ts",
      "web/delivery-report.test.ts",
      "docs/deploy-cause.test.ts",
    ]);
    const found: string[] = [];
    for (const file of files) {
      const source = await readFile(path.join(ROOT, "tests", file), "utf8");
      if (!allowed.has(file) && /cause[^\n]{0,40}["']Deploy["']|toBe\(["']Deploy["']\)|toEqual\(["']Deploy["']\)/.test(source)) found.push(file);
    }
    expect(found).toEqual([]);
  });

  test("AC-15.1: the configuration schema and packaged configuration have no deploy setting", async () => {
    const files = [...(await readdir(path.join(ROOT, "src/config"), { recursive: true })).map((f) => `src/config/${f}`), ...(await readdir(path.join(ROOT, "examples/config"))).map((f) => `examples/config/${f}`)].filter((f) => /\.(ts|ya?ml)$/.test(f));
    const found: string[] = [];
    for (const file of files) if (/deployStage|deploymentStage|deployCause|stopCauseDeploy/i.test(await readFile(path.join(ROOT, file), "utf8"))) found.push(file);
    expect(found).toEqual([]);
  });
});
