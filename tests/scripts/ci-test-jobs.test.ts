// The Check workflow's test steps: they run every test, once, with the limits unchanged, and a failing test fails the job.
// Nothing here repeats a scenario, loads the machine or retries a step, so a result never depends on timing, load or luck.
import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dir, "../..");
type Step = { name?: string; run?: string; uses?: string; if?: string; shell?: string; "continue-on-error"?: boolean | string };
type Job = { "timeout-minutes"?: number; env?: Record<string, string>; steps?: Step[] };

const jobs = async (): Promise<Record<string, Job>> => (parse(await readFile(path.join(root, ".github/workflows/check.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs;
const testSteps = (job: Job) => (job.steps ?? []).filter((step) => /\bbun test\b/.test(step.run ?? ""));
/** Every `bun test` command of a step, with its flags and files. */
const commandsOf = (step: Step) => (step.run ?? "").split("\n").flatMap((line) => line.replace(/#.*/, "").match(/\bbun test\b[^&|;\n]*/g) ?? []);

describe("the test steps of the Check workflow", () => {
  test("AC-8.1: the check job runs the whole tests folder with the same flags, after bubblewrap is set up", async () => {
    const job = (await jobs()).check!;
    // The whole-tree run; the other test step of this job checks the release tooling in a scratch copy.
    const wholeTree = testSteps(job).filter((one) => /--parallel/.test(one.run ?? ""));
    expect(wholeTree).toHaveLength(1);
    const [step] = wholeTree;
    const commands = commandsOf(step!);
    expect(commands).toHaveLength(1);
    const words = commands[0]!.trim().split(/\s+/);
    expect(words).toEqual(expect.arrayContaining(["--coverage", "--coverage-reporter=lcov", "--reporter=junit", "--reporter-outfile=test-results/junit.xml", "--parallel"]));
    expect(commands[0]).toContain("--timeout 60000");
    // No path filter, no name filter, no early stop.
    expect(words.slice(2).filter((word) => /(^|\/)tests?(\/|$)|\.test\.ts$/.test(word))).toEqual([]);
    for (const flag of ["--bail", "-t", "--test-name-pattern", "--rerun-each", "--only", "--todo"]) expect(words).not.toContain(flag);
    const order = (job.steps ?? []).map((one) => one.uses ?? "");
    expect(order.indexOf("./.github/actions/setup-bubblewrap")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("./.github/actions/setup-bubblewrap")).toBeLessThan((job.steps ?? []).indexOf(step!));
  });

  test("AC-8.1: the podman job runs the real-engine files once each, against a real engine", async () => {
    const job = (await jobs()).podman!;
    expect(job.env?.CONVEYOR_REQUIRE_REAL_ENGINE).toBe("podman");
    const [step] = testSteps(job);
    expect(testSteps(job)).toHaveLength(1);
    const files = commandsOf(step!)[0]!.split(/\s+/).filter((word) => word.endsWith(".test.ts"));
    expect([...files].sort()).toEqual([
      "tests/isolation/container-network.test.ts",
      "tests/isolation/memory-capture-real.test.ts",
      "tests/isolation/pod-userns-real.test.ts",
      "tests/support/container-engine.test.ts",
      "tests/tasks/script-container-real.test.ts",
      "tests/worker/out-of-memory-real.test.ts",
      "tests/worker/preflight-network-real.test.ts",
      "tests/worker/preflight-real.test.ts",
    ]);
  });

  test("AC-9.1: no job's time budget was raised", async () => {
    const all = await jobs();
    expect([all.check!["timeout-minutes"], all.podman!["timeout-minutes"], all.package!["timeout-minutes"]]).toEqual([30, 30, 15]);
    for (const job of Object.values(all)) for (const step of testSteps(job)) for (const command of commandsOf(step)) expect(command).toContain("--timeout 60000");
  });

  test("AC-10.1: in each job a test file is run once and no step repeats, loops or retries a test", async () => {
    for (const job of Object.values(await jobs())) {
      const seen: string[] = [];
      for (const step of testSteps(job)) {
        expect(step.run).not.toMatch(/\b(for|while|until)\b[^\n]*\bbun test\b|\bbun test\b[^\n]*\b(repeat|retry)\b|--rerun-each|\bseq\b|\bxargs\b/);
        for (const command of commandsOf(step)) seen.push(...command.split(/\s+/).filter((word) => /\.test\.ts$/.test(word)));
      }
      expect(seen.filter((file, at) => seen.indexOf(file) !== at)).toEqual([]);
      for (const step of job.steps ?? []) expect(step.uses ?? "").not.toMatch(/retry/i);
    }
  });

  test("AC-11.2: no step that runs the tests can hide a failure", async () => {
    for (const job of Object.values(await jobs())) {
      const steps = job.steps ?? [];
      for (const step of testSteps(job)) {
        expect(step["continue-on-error"]).toBeUndefined();
        expect(step.run).not.toMatch(/\|\|\s*(true|:|exit 0)|set \+e|;\s*exit 0|\bbun test\b[^\n]*\|(?!\|)/);
        expect(step.if ?? "").not.toMatch(/failure\(\)|always\(\)|cancelled\(\)/);
        expect(step.uses).toBeUndefined();
      }
      // What follows the tests only uploads: it runs always, and runs no test.
      for (const step of steps.filter((one) => /upload-artifact/.test(one.uses ?? "") && /always\(\)/.test(one.if ?? ""))) expect(step.run).toBeUndefined();
    }
  });

  test("AC-33.1: no step generates load to show a behaviour", async () => {
    for (const job of Object.values(await jobs())) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? "").not.toMatch(/\bstress(-ng)?\b|\byes\s*>|dd if=\/dev\/zero|while :; do :; done|availableParallelism|\bnproc\b[^\n]*\bbun test\b/);
      }
    }
  });

  test("AC-11.1: with the flags of the check job, a failing test makes the run fail and the report names it", async () => {
    const [step] = testSteps((await jobs()).check!).filter((one) => /--parallel/.test(one.run ?? ""));
    const flags = commandsOf(step!)[0]!.trim().split(/\s+/).slice(2);
    const folder = await mkdtemp(path.join(tmpdir(), "ci-fail-"));
    try {
      await mkdir(path.join(folder, "test-results"));
      await writeFile(path.join(folder, "a.test.ts"), `import { expect, test } from "bun:test";\ntest("passes", () => { expect(1).toBe(1); });\n`);
      await writeFile(path.join(folder, "b.test.ts"), `import { expect, test } from "bun:test";\ntest("fails", () => { expect(1).toBe(2); });\n`);
      const run = Bun.spawn([process.execPath, "test", ...flags, "./a.test.ts", "./b.test.ts"], { cwd: folder, stdout: "pipe", stderr: "pipe" });
      const [, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
      expect(code).not.toBe(0);
      const report = await readFile(path.join(folder, "test-results/junit.xml"), "utf8");
      expect(report).toContain("<failure");
      expect(report).toContain("b.test.ts");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 60_000);
});
