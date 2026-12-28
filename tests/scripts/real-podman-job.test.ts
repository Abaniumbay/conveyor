// The Real Podman job of the Check workflow: one plain run of the real-engine files, with no repeat step, no load and no loop. What
// Conveyor does with a memory record is tested on a fake engine, so nothing here depends on timing, load or repetition.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dir, "../..");
type Step = { name?: string; run?: string; "continue-on-error"?: boolean };
type Job = { "timeout-minutes"?: number; env?: Record<string, string>; steps?: Step[] };

const podmanJob = async (): Promise<Job> => ((parse(await readFile(path.join(root, ".github/workflows/check.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs.podman)!;
const REAL_FILES = ["tests/isolation/memory-capture-real.test.ts", "tests/worker/out-of-memory-real.test.ts"];

describe("the Real Podman job", () => {
  test("AC-13.1: it has no repeat step, keeps its timeout of 30 minutes and lists each real memory file once; the repeat script and its test are gone", async () => {
    const job = await podmanJob();
    const steps = job.steps ?? [];
    for (const step of steps) {
      expect(step.run ?? "").not.toMatch(/repeat-test|REPEAT_/);
      expect(step.run ?? "").not.toMatch(/\b(for|while)\b[^\n]*\bbun test\b/);
      expect(step["continue-on-error"]).toBeUndefined();
    }
    expect(job["timeout-minutes"]).toBe(30);
    expect(job.env?.CONVEYOR_REQUIRE_REAL_ENGINE).toBe("podman");
    const real = steps.find((step) => step.name === "Run the real-Podman tests")!;
    // One plain command line: no loop, list, pipe or second command in any shape, over any number of lines.
    const lines = real.run!.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^bun test( --timeout \d+)?( tests\/[\w./-]+\.test\.ts)+$/);
    expect(real.run!.match(/\bbun test\b/g)).toHaveLength(1);
    for (const file of REAL_FILES) expect(real.run!.split(/\s+/).filter((word) => word === file)).toHaveLength(1);
    expect(existsSync(path.join(root, "scripts/repeat-test.sh"))).toBe(false);
    expect(existsSync(path.join(root, "tests/scripts/real-podman-repeat.test.ts"))).toBe(false);
  });

  test("AC-13.2: the real memory test files have no repeat loop, load generator or retry, and only one test triggers a memory kill", async () => {
    let triggers = 0;
    for (const file of REAL_FILES) {
      const text = await readFile(path.join(root, file), "utf8");
      expect(text).not.toMatch(/availableParallelism|while :; do :; done|\.retry\b|\brerun\b|\bload\(/);
      expect(text).not.toMatch(/for \(let (attempt|run|count|round)\b/);
      triggers += (text.match(/\$\{ALLOCATE\}/g) ?? []).length;
    }
    expect(triggers).toBe(1);
  });
});
