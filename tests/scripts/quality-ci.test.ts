import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const REPO = path.resolve(import.meta.dir, "../..");

interface Step { name?: string; run?: string; uses?: string; if?: string; "continue-on-error"?: unknown; with?: Record<string, string> }
interface Workflow { jobs: Record<string, { name?: string; "runs-on"?: string; env?: Record<string, string>; steps: Step[]; "continue-on-error"?: unknown }> }

async function workflow(): Promise<Workflow> {
  return parse(await readFile(path.join(REPO, ".github/workflows/check.yml"), "utf8")) as Workflow;
}

test("AC-7.1 the Check job runs the quality command after the tests with the LCOV arguments", async () => {
  const flow = await workflow();
  expect(flow.jobs.check?.name).toBe("Tests and typecheck");
  const steps = flow.jobs.check!.steps;
  const names = steps.map((step) => step.name);
  const quality = steps.findIndex((step) => step.run?.includes("bun run quality"));
  expect(names).toContain("Run tests with coverage and JUnit report");
  expect(names).toContain("Download latest main LCOV");
  expect(quality).toBeGreaterThan(names.indexOf("Run tests with coverage and JUnit report"));
  expect(quality).toBeGreaterThan(names.indexOf("Download latest main LCOV"));
  const run = steps[quality]!.run!;
  expect(run).toContain("coverage/lcov.info");
  expect(run).toMatch(/if \[\[ -e coverage\/main\/lcov\.info \]\][\s\S]*--baseline-lcov coverage\/main\/lcov\.info/);
  expect(names).toContain("Check changed production-line coverage");
  expect(names).toContain("Store main LCOV");
  expect(Object.keys(flow.jobs)).toEqual(["check", "podman", "package"]);
  const workflows = await readdir(path.join(REPO, ".github/workflows"));
  expect(workflows.filter((file) => /\.ya?ml$/.test(file)).sort()).toEqual([
    "check.yml", "release-start.yml", "release-tag.yml", "release.yml", "screenshots.yml",
  ]);
});

test("AC-7.2 a failing quality check fails the job", async () => {
  const flow = await workflow();
  const step = flow.jobs.check!.steps.find((candidate) => candidate.run?.includes("bun run quality"))!;
  expect(step["continue-on-error"] ?? false).toBe(false);
  expect(flow.jobs.check!["continue-on-error"] ?? false).toBe(false);
  expect(step.if).toBeUndefined();
  expect(step.run).not.toMatch(/\|\|\s*true|set \+e/);
});

test("AC-8.1 the report is uploaded as an artifact even after failures", async () => {
  const steps = (await workflow()).jobs.check!.steps;
  const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact") && step.with?.path === "quality-report.json");
  expect(upload?.uses).toBe("actions/upload-artifact@v7");
  expect(upload?.with?.name).toBe("quality-report");
  expect(upload?.if).toBe("always()");
});

test("AC-9.1 AGENTS.md lists the quality command to run before pushing", async () => {
  const text = await readFile(path.join(REPO, "AGENTS.md"), "utf8");
  const section = text.slice(text.indexOf("## 2. Commands"), text.indexOf("## 3."));
  expect(section.split("\n").some((line) => line.startsWith("|") && line.includes("`bun run quality`") && line.includes("before pushing"))).toBe(true);
  expect(section).toContain("`bun run check` must pass before you push");
});

test("AC-16.1 AC-17.1 the Check workflow has a Podman 4.9 job that runs the real-Podman tests and fails when they are skipped", async () => {
  const flow = await workflow();
  const jobs = Object.values(flow.jobs).filter((job) => job["runs-on"] === "ubuntu-24.04");
  expect(jobs).toHaveLength(1);
  const [job] = jobs;
  expect(flow.jobs.check).toMatchObject({ "runs-on": "ubuntu-latest" });
  const steps = job!.steps;
  const install = steps.find((step) => step.run?.includes("apt-get install"))!;
  expect(install.run).toMatch(/apt-get install --yes podman\b/);
  expect(install.run).toMatch(/podman --version \| grep -E '\^podman version 4\\\.9\\\.'/);
  const image = steps.find((step) => step.run?.includes("conveyor-test-busybox:local"))!;
  expect(image.run).toContain("podman import");
  expect(image.run).not.toMatch(/podman pull|docker\.io|\.io\//);
  const tests = steps.find((step) => step.run?.startsWith("bun test"))!;
  for (const file of ["tests/isolation/pod-userns-real.test.ts", "tests/tasks/script-container-real.test.ts", "tests/worker/out-of-memory-real.test.ts"]) expect(tests.run).toContain(file);
  expect(job!.env?.CONVEYOR_REQUIRE_REAL_ENGINE).toBe("podman");
});
