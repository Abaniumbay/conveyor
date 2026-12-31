import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const REPO = path.resolve(import.meta.dir, "../..");

test("AC-74.2 the Check workflow runs the benchmark script that seeds 633,000 events", async () => {
  const workflow = parse(await readFile(path.join(REPO, ".github/workflows/check.yml"), "utf8")) as { jobs: Record<string, { steps: Array<{ run?: string }> }> };
  const commands = Object.values(workflow.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ""));
  expect(commands).toContain("bun run benchmark:dashboard");
  const scripts = (JSON.parse(await readFile(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
  expect(scripts["benchmark:dashboard"]).toBe("bun run scripts/benchmark-dashboard.ts");
  expect(await readFile(path.join(REPO, "scripts/benchmark-dashboard.ts"), "utf8")).toContain("633_000");
});
