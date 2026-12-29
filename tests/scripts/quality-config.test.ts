// quality/config.toml is what this repository owns of the shared quality gate: its limits, its coverage suite with
// the two exclusions it has always had, and the architecture check. Key names are those of quality-gate v1.1.0.
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dir, "../..");

interface Config {
  version: number;
  limits: Record<string, number>;
  coverage: Array<{ name: string; report: string; format: string; include: string[]; exclude?: string[] }>;
  architecture: Array<{ name: string; command: string[]; format: string }>;
  suppressions?: unknown;
  complexity?: unknown;
}

const config = async () => Bun.TOML.parse(await readFile(path.join(root, "quality/config.toml"), "utf8")) as unknown as Config;
const text = () => readFile(path.join(root, "quality/config.toml"), "utf8");

describe("quality/config.toml", () => {
  test("sets the cyclomatic complexity limit to 15", async () => {
    expect((await config()).limits["cyclomatic-complexity"]).toBe(15);
  });

  test("sets the function length limit to 80 lines", async () => {
    expect((await config()).limits["function-lines"]).toBe(80);
  });

  test("sets the parameter count limit to 6", async () => {
    expect((await config()).limits.parameters).toBe(6);
  });

  test("sets the changed-line coverage minimum to 80 percent", async () => {
    expect((await config()).limits["changed-line-coverage"]).toBe(80);
  });

  test("declares exactly one coverage suite: Bun's LCOV, production files src/**", async () => {
    const { coverage } = await config();
    expect(coverage).toHaveLength(1);
    expect(coverage[0]!.format).toBe("lcov");
    expect(coverage[0]!.report).toBe("coverage/lcov.info");
    expect(coverage[0]!.include).toEqual(["src/**"]);
  });

  /** The reason of an exclusion: the comment lines right above it. */
  async function reasonOf(entry: string): Promise<string> {
    const lines = (await text()).split("\n");
    const at = lines.findIndex((line) => line.trim() === `"${entry}",`);
    expect(at, `${entry} is not listed`).toBeGreaterThan(0);
    const reason: string[] = [];
    for (let i = at - 1; i >= 0 && lines[i]!.trim().startsWith("#"); i--) reason.unshift(lines[i]!.trim().replace(/^#\s*/, ""));
    return reason.join(" ");
  }

  test("excludes src/db/migrations.ts with a written reason", async () => {
    expect((await config()).coverage[0]!.exclude).toContain("src/db/migrations.ts");
    expect((await reasonOf("src/db/migrations.ts")).split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(3);
  });

  test("excludes src/web/app/** because the dashboard runs only in a browser, under Playwright", async () => {
    expect((await config()).coverage[0]!.exclude).toContain("src/web/app/**");
    const reason = await reasonOf("src/web/app/**");
    expect(reason).toMatch(/browser/i);
    expect(reason).toMatch(/playwright/i);
  });

  test("adds no exclusion or allowance beyond those two and loosens no limit", async () => {
    const parsed = await config();
    expect(parsed.coverage[0]!.exclude).toEqual(["src/db/migrations.ts", "src/web/app/**"]);
    expect(parsed.suppressions).toBeUndefined();
    expect(parsed.complexity).toBeUndefined();
    expect(Object.keys(parsed.architecture[0]!).sort()).toEqual(["command", "format", "name"]);
    expect(parsed.limits["cyclomatic-complexity"]!).toBeLessThanOrEqual(15);
    expect(parsed.limits["function-lines"]!).toBeLessThanOrEqual(80);
    expect(parsed.limits.parameters!).toBeLessThanOrEqual(6);
    expect(parsed.limits["changed-line-coverage"]!).toBeGreaterThanOrEqual(80);
    expect(Object.keys(parsed.limits).sort()).toEqual(["changed-line-coverage", "cyclomatic-complexity", "function-lines", "parameters"]);
    expect(JSON.parse(await readFile(path.join(root, "scripts/architecture-allowlist.json"), "utf8"))).toEqual([]);
  });

  test("reads the architecture check from scripts/architecture-boundaries.ts in the lines format", async () => {
    const { architecture } = await config();
    expect(architecture).toHaveLength(1);
    expect(architecture[0]!.format).toBe("lines");
    expect(architecture[0]!.command).toEqual(["bun", "run", "scripts/architecture-boundaries.ts", "--check"]);
  });

  test("the action's baseline artifact is named after the Bun version the job installs", async () => {
    const workflow = parse(await readFile(path.join(root, ".github/workflows/check.yml"), "utf8")) as {
      jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, string> }> }>;
    };
    const job = Object.values(workflow.jobs).find((candidate) => candidate.steps.some((step) => step.uses?.startsWith("Abaniumbay/quality-gate")))!;
    const bun = job.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun"))!.with!["bun-version"];
    const gate = job.steps.find((step) => step.uses?.startsWith("Abaniumbay/quality-gate"))!;
    expect(gate.with?.["baseline-artifact"]).toBe(`quality-baseline-bun-${bun}`);
  });
});
