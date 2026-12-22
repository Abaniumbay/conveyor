import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

test("AC-9.1: the workers guide documents the threshold of each worker problem", async () => {
  const guide = await readFile(path.join(import.meta.dir, "../../docs/workers.md"), "utf8");

  expect(guide).toContain("free disk below 15%");
  expect(guide).toContain("memory in use above 90%");
  expect(guide).toContain("lost 3 or more times within the last hour");
  expect(guide).toContain("for more than 30 minutes");
  expect(guide).toContain("lost for more than 5 minutes");
  expect(guide).toContain("use the same two thresholds");
  expect(guide).toContain("never changes which worker runs a job");
});
