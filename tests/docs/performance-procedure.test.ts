import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");

const section = async () => {
  const text = await readFile(path.join(ROOT, "docs/operations.md"), "utf8");
  const start = text.indexOf("### Verifying performance under sustained load");
  expect(start).toBeGreaterThan(-1);
  expect(text.lastIndexOf("\n## ", start)).toBeGreaterThan(-1);
  expect(text.slice(text.lastIndexOf("\n## ", start), start)).toContain("Performance");
  const end = text.indexOf("\n## ", start);
  return text.slice(start, end);
};
const flat = async () => (await section()).replace(/\s+/g, " ");

test("AC-8.1 the performance section describes the sustained-load run", async () => {
  const text = await flat();
  for (const phrase of ["representative pre-merge or staging environment", "Use the operator when production access is necessary", "24 hours", "after warm-up", "routine tick work", "dashboard use", "items completing over time", "operational difference"]) {
    expect(text).toContain(phrase);
  }
});

test("AC-8.2 matched load and the CPU computation are fixed", async () => {
  const text = await flat();
  expect(text).toContain("same workload mix, job placement, concurrency, sample count and collection method as the baseline");
  expect(text).toContain("CPU time per wall-clock minute is the delta of `utime` + `stime`");
  expect(text).toContain("divided by the elapsed minutes");
});

test("AC-8.3 the RSS rule is exact", async () => {
  const text = await flat();
  expect(text).toContain("sample `VmRSS` at least hourly");
  expect(text).toContain("median of the final six hours with the median of the initial six hours after warm-up");
  expect(text).toContain("A rise above 10 percent is sustained growth");
});

test("AC-8.4 the footprint is taken after cleanup and reclamation", async () => {
  const text = await flat();
  expect(text).toContain("`conveyor cleanup`");
  expect(text).toContain("space reclamation");
  expect(text).toContain("footprint in bytes after both");
  expect(text).toContain("`-wal` and `-shm`");
});

test("AC-8.5 latency of status, board and board --all is covered", async () => {
  const text = await flat();
  for (const command of ["`conveyor status`", "`conveyor board`", "`conveyor board --all`"]) expect(text).toContain(command);
  expect(text).toContain("median and p95");
  expect(text).toContain("same sample count and collection method as the baseline");
  expect(text).toContain("on #956");
});

test("AC-8.6 the bounded-cache proof is named and the text is public-safe", async () => {
  const text = await section();
  const proof = text.match(/`(tests\/app\/[\w.-]+\.test\.ts)`/)?.[1];
  expect(proof).toBe("tests/app/finished-items-bounded.test.ts");
  expect((await readFile(path.join(ROOT, proof!), "utf8")).length).toBeGreaterThan(0);
  expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b|\/home\/|\/Users\/|@[\w-]+\.\w/);
});
