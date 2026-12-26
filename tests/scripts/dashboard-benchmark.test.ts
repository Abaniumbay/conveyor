import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const REPO = path.resolve(import.meta.dir, "../..");

test("AC-74.1 the benchmark seeds 633,000 events and requests the delivery figures over a merged cohort", async () => {
  const run = Bun.spawn(["bun", "run", "scripts/benchmark-dashboard.ts"], { cwd: REPO, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  expect(code).toBe(0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!) as { events: number; delivery: { cohort: number; deliveryMs: number } };
  expect(result.events).toBe(633_000);
  expect(result.delivery.cohort).toBeGreaterThan(0);
  expect(result.delivery.deliveryMs).toBeGreaterThan(0);
  // The script fails, rather than reporting, when the figures cannot be requested or the history is not the size it claims.
  const source = await readFile(path.join(REPO, "scripts/benchmark-dashboard.ts"), "utf8");
  expect(source).toContain("buildDelivery(");
  expect(source).toContain("the history was not seeded");
}, 300_000);

test("AC-74.2 the Check workflow runs the benchmark script that seeds 633,000 events", async () => {
  const workflow = parse(await readFile(path.join(REPO, ".github/workflows/check.yml"), "utf8")) as { jobs: Record<string, { steps: Array<{ run?: string }> }> };
  const commands = Object.values(workflow.jobs).flatMap((job) => job.steps.map((step) => step.run ?? ""));
  expect(commands).toContain("bun run benchmark:dashboard");
  const scripts = (JSON.parse(await readFile(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
  expect(scripts["benchmark:dashboard"]).toBe("bun run scripts/benchmark-dashboard.ts");
  expect(await readFile(path.join(REPO, "scripts/benchmark-dashboard.ts"), "utf8")).toContain("633_000");
});
