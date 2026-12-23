import { beforeAll, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

let section = "";

beforeAll(async () => {
  const guide = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");
  const parts = guide.split(/^(?=## )/m);
  const found = parts.find((part) => /^## .*performance baseline/i.test(part));
  if (found === undefined) throw new Error("docs/operations.md has no '## ... performance baseline' section");
  section = found;
});

test("AC-7.1 names both latency commands and the control socket", () => {
  expect(section).toContain("`conveyor status`");
  expect(section).toContain("`conveyor board`");
  expect(section).toContain("run/control.sock");
  expect(section).toContain("end to end");
  expect(section).not.toContain("conveyor board --json");
});

test("AC-7.2 measures the coordinator separately from its children", () => {
  expect(section).toContain("`pid`");
  expect(section).toContain("/proc/<pid>/stat");
  expect(section).toContain("child processes");
  expect(section).toContain("cutime");
  expect(section).toContain("cstime");
  expect(section).toContain("separately");
});

test("AC-7.3 produces a ranked profile, CPU per minute and an RSS series", () => {
  expect(section).toContain("ranked by share of coordinator CPU time");
  expect(section).toContain("CPU seconds per wall-clock minute");
  expect(section).toContain("resident memory");
  expect(section).toContain("every 10 seconds");
});

test("AC-7.4 uses one shared sample count and a stated percentile method", () => {
  expect(section).toContain("median");
  expect(section).toContain("p95");
  expect(section).toContain("30 times");
  expect(section).toContain("nearest-rank");
  expect(section).not.toMatch(/\b(?!30\b)\d+ times/);
});

test("AC-7.5 sums database, WAL and shm bytes before any cleanup", () => {
  expect(section).toContain("state/conveyor.sqlite");
  expect(section).toContain("-wal");
  expect(section).toContain("-shm");
  expect(section).toContain("bytes");
  expect(section).toContain("sum");
  expect(section).toMatch(/before[^.]*(retention|cleanup)[^.]*(compaction|checkpoint)/i);
});

test("AC-7.6 lists every record field needed to repeat the comparison", () => {
  expect(section).toContain("Revision");
  expect(section).toContain("Sampling window");
  expect(section).toContain("Workload and concurrency");
  expect(section).toContain("Cleanup state");
  expect(section).toContain("Filesystem and database");
  expect(section).toContain("journal mode");
});

test("AC-7.7 restricts the environment and requires sanitized results", () => {
  expect(section).toContain("only together with the coordinator operator");
  expect(section).toContain("pre-merge environment");
  expect(section).toContain("equivalent load and historical data");
  expect(section).toContain("sanitized");
  expect(section).toContain("hostnames");
  expect(section).toContain("item titles");
});

test("AC-7.8 avoids retired vocabulary", () => {
  expect(section).not.toContain("pipelines:");
});
