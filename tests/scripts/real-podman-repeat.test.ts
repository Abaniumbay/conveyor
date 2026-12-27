import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

const REPO = path.resolve(import.meta.dir, "../..");
const SCRIPT = path.join(REPO, "scripts/repeat-test.sh");
const FILE = "tests/worker/out-of-memory-real.test.ts";

interface Step { name?: string; run?: string; "continue-on-error"?: unknown }
interface Job { env?: Record<string, string>; "continue-on-error"?: unknown; steps: Step[] }

const podman = async (): Promise<Job> => ((parse(await readFile(path.join(REPO, ".github/workflows/check.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs.podman!);

/** Runs the repeat script through bash with a stand-in test command, which fails on its `failOn`th call (never when 0). */
async function repeat(count: number, failOn: number): Promise<{ code: number; log: string[]; calls: string[]; stdout: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "repeat-"));
  try {
    const standIn = path.join(directory, "stand-in.sh");
    await writeFile(standIn, `#!/bin/sh\necho "$@" >> "${directory}/calls"\nn=$(wc -l < "${directory}/calls")\necho "run" >> "${directory}/log"\n[ "$n" -ne ${failOn} ] || { echo "the first failure" >&2; exit 1; }\n`);
    await chmod(standIn, 0o755);
    const child = Bun.spawn(["bash", SCRIPT, String(count), standIn, "test", "--timeout", "60000", FILE], {
      env: { ...process.env, REPEAT_WORKLOAD_START: `echo start >> "${directory}/log"`, REPEAT_WORKLOAD_STOP: `echo stop >> "${directory}/log"` },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const read = (name: string) => readFile(path.join(directory, name), "utf8").then((text) => text.split("\n").filter(Boolean), () => []);
    return { code, log: await read("log"), calls: await read("calls"), stdout: stdout + stderr };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("AC-7.1, AC-10.1, AC-11.2: the Real Podman job repeats the whole out-of-memory file 50 times after the image is provided, and no setting lets a failing run pass", async () => {
  const job = await podman();
  expect(job.env?.CONVEYOR_REQUIRE_REAL_ENGINE).toBe("podman");
  expect(job["continue-on-error"]).toBeUndefined();
  const index = job.steps.findIndex((step) => (step.run ?? "").includes("repeat-test.sh"));
  const image = job.steps.findIndex((step) => step.name === "Provide the test image");
  expect(index).toBeGreaterThan(image);
  expect(image).toBeGreaterThanOrEqual(0);
  const step = job.steps[index]!;
  expect(step["continue-on-error"]).toBeUndefined();
  const run = step.run!.trim();
  expect(run).toBe(`scripts/repeat-test.sh 50 bun test --timeout 60000 ${FILE}`);
  expect(run.match(/50/g)).toHaveLength(1);
  for (const forbidden of [" -t ", "--test-name-pattern", "--only", "--rerun-each", "--bail", "|| true", "set +e"]) expect(run).not.toContain(forbidden);
  // The other real-Podman files keep their own step, the capture file of the container among them.
  expect(job.steps.find((other) => other.name === "Run the real-Podman tests")?.run).toContain("tests/isolation/memory-capture-real.test.ts");
  expect(job.steps.some((other) => other !== step && (other.run ?? "").includes("tests/isolation/pod-userns-real.test.ts"))).toBe(true);
  const script = await readFile(SCRIPT, "utf8");
  expect(script).toContain("set -euo pipefail");
  expect(script).not.toContain("set +e");
  expect(script).not.toMatch(/\|\| true/);
});

test("AC-7.2, AC-10.2: the script runs the command 50 times with the same arguments, the workload around them", async () => {
  const { code, log, calls } = await repeat(50, 0);
  expect(code).toBe(0);
  expect(log[0]).toBe("start");
  expect(log.at(-1)).toBe("stop");
  expect(log.filter((line) => line === "run")).toHaveLength(50);
  expect(log.filter((line) => line === "stop")).toHaveLength(1);
  expect(calls).toHaveLength(50);
  expect(new Set(calls)).toEqual(new Set([`test --timeout 60000 ${FILE}`]));
  expect(calls[0]).not.toMatch(/(^| )(-t|--test-name-pattern)( |$)/);
}, 60_000);

test("AC-11.1: the first failing run ends the loop with its exit code and its output, and the workload still stops once", async () => {
  for (const failOn of [1, 7, 50]) {
    const { code, log, calls, stdout } = await repeat(50, failOn);
    expect({ failOn, code }).toEqual({ failOn, code: 1 });
    expect(calls).toHaveLength(failOn);
    expect(log.filter((line) => line === "stop")).toEqual(["stop"]);
    expect(log.at(-1)).toBe("stop");
    expect(stdout).toContain("the first failure");
    expect(stdout).toContain(`run ${failOn} of 50`);
    expect(stdout).not.toContain(`run ${failOn + 1} of 50`);
  }
}, 60_000);

test("AC-7.1: without a replacement the workload is a busy loop per processor, running before the first run and gone after the last", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "repeat-"));
  try {
    const standIn = path.join(directory, "stand-in.sh");
    // The busy loops are children of the script, like the stand-in itself: it records their process ids.
    await writeFile(standIn, `#!/bin/sh\nps -o pid= --ppid "$PPID" | tr -d ' ' | tr '\\n' ' ' >> "${directory}/children"\necho >> "${directory}/children"\n`);
    await chmod(standIn, 0o755);
    const env = { ...process.env };
    delete env.REPEAT_WORKLOAD_START;
    delete env.REPEAT_WORKLOAD_STOP;
    const child = Bun.spawn(["bash", SCRIPT, "2", standIn], { env, stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    const lines = (await readFile(path.join(directory, "children"), "utf8")).split("\n").filter(Boolean).map((line) => line.trim().split(/\s+/));
    expect(lines).toHaveLength(2);
    // The stand-in and its own process-listing helpers are among them: at least one busy loop per processor besides.
    expect(lines[0]!.length).toBeGreaterThanOrEqual(availableParallelism() + 1);
    const alive = (pid: string) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
    expect(lines[0]!.filter(alive)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
