import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

test("AC-19.2 notes stored at the same instant list in the order they were added", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-notes-db-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://x/1", title: "t", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  const at = "2026-10-03T10:00:00.000Z";
  // Texts are not in alphabetical order, so only insertion order can produce this result.
  for (const text of ["zeta", "alpha", "mid"]) {
    store.notes().add("i1", { kind: "decision", text, paths: [], author: "kaveh", stage: "implementation", runId: "run-1" }, at);
  }
  expect(store.notes().list("i1").map((n) => n.text)).toEqual(["zeta", "alpha", "mid"]);
});
