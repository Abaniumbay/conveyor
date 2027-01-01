// The Check workflow runs the shared quality-gate action: where it sits, what it may read, and that nothing else
// still writes the quality report or the old coverage baseline.
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dir, "../..");
type Step = { name?: string; run?: string; uses?: string; if?: string; with?: Record<string, unknown>; "continue-on-error"?: unknown };
type Permissions = Record<string, string>;
type Job = { name?: string; permissions?: Permissions; steps?: Step[] };
type Workflow = { on: { push?: { branches?: string[] }; pull_request?: unknown }; permissions?: Permissions; jobs: Record<string, Job> };

const workflowFile = path.join(root, ".github/workflows/check.yml");
const check = async () => parse(await readFile(workflowFile, "utf8")) as Workflow;
const isGate = (step: Step) => step.uses?.startsWith("Abaniumbay/quality-gate") ?? false;

/** The job that runs the action, found by its step and not by its id. */
async function gateJob(): Promise<{ workflow: Workflow; job: Job; steps: Step[]; index: number }> {
  const workflow = await check();
  const jobs = Object.values(workflow.jobs).filter((job) => (job.steps ?? []).some(isGate));
  expect(jobs).toHaveLength(1);
  const job = jobs[0]!;
  const steps = job.steps ?? [];
  expect(steps.filter(isGate)).toHaveLength(1);
  return { workflow, job, steps, index: steps.findIndex(isGate) };
}

describe("quality-gate action in the Check workflow", () => {
  test("the Tests and typecheck job runs it at one exact release, after the coverage test step", async () => {
    const { job, steps, index } = await gateJob();
    expect(job.name).toBe("Tests and typecheck");
    expect(steps[index]!.uses).toBe("Abaniumbay/quality-gate@v2.0.0");
    const coverage = steps.findIndex((step) => (step.run ?? "").includes("bun test --coverage") && (step.run ?? "").includes("--coverage-reporter=lcov"));
    expect(coverage).toBeGreaterThanOrEqual(0);
    expect(index).toBeGreaterThan(coverage);
  });

  test("the job checks out the full history before the action", async () => {
    const { steps, index } = await gateJob();
    const checkout = steps.findIndex((step) => step.uses?.startsWith("actions/checkout"));
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(checkout).toBeLessThan(index);
    expect(String(steps[checkout]!.with?.["fetch-depth"])).toBe("0");
  });

  test("the effective permissions read Actions artifacts and keep contents read", async () => {
    const { workflow, job } = await gateJob();
    const effective = job.permissions ?? workflow.permissions ?? {};
    expect(["read", "write"]).toContain(effective.actions ?? "");
    expect(effective.contents).toBe("read");
  });

  test("the step has no condition and no continue-on-error, and the workflow runs on main and on pull requests", async () => {
    const { workflow, steps, index } = await gateJob();
    expect(Object.keys(steps[index]!)).not.toContain("if");
    expect(Object.keys(steps[index]!)).not.toContain("continue-on-error");
    expect(workflow.on.push?.branches).toContain("main");
    expect(workflow.on.pull_request).toBeDefined();
  });

  test("the action alone writes the quality report: no step uploads it or runs another quality tool", async () => {
    const workflow = await check();
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
    expect(steps.filter((step) => step.uses?.startsWith("actions/upload-artifact") && step.with?.name === "quality-report")).toEqual([]);
    expect(steps.filter((step) => (step.run ?? "").includes("quality-report.json"))).toEqual([]);
  });
});

async function workflowFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await workflowFiles(full)));
    else if (/\.ya?ml$/.test(entry.name)) found.push(full);
  }
  return found;
}

// The names of the removed tooling are built from fragments so that this file does not match its own search.
const removed = {
  run: ["bun run", "quality"].join(" "),
  script: ["check-changed", "coverage"].join("-"),
  pip: ["pip install -r quality", "requirements.txt"].join("/"),
  baseline: ["main", "lcov"].join("-"),
};

describe("the old quality tooling is gone from the workflows", () => {
  test("no step runs the old commands and no job installs Python for them", async () => {
    for (const file of await workflowFiles(path.join(root, ".github"))) {
      const doc = parse(await readFile(file, "utf8")) as { jobs?: Record<string, Job>; runs?: { steps?: Step[] } };
      const steps = [...Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []), ...(doc.runs?.steps ?? [])];
      for (const step of steps) {
        for (const text of [removed.run, removed.script, removed.pip]) expect(step.run ?? "", `${file}: ${step.name}`).not.toContain(text);
        expect(step.uses ?? "", `${file}: ${step.name}`).not.toContain("setup-python");
      }
    }
  });

  test("no workflow publishes or downloads the old coverage baseline", async () => {
    for (const file of await workflowFiles(path.join(root, ".github"))) {
      const text = await readFile(file, "utf8");
      expect(text, file).not.toContain(removed.baseline);
      expect(text, file).not.toContain("dawidd6/action-download-artifact");
    }
  });
});
