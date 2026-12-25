import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { CriterionApprovals, ReviewBaselines, criterionTextHash, isCriterionApprovedAt } from "../../src/db/review-records";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function open() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-approvals-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "u", title: "t", body: "", sourceState: "open",
    labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  return { store, approvals: new CriterionApprovals(store.sqlite()) };
}

describe("CriterionApprovals", () => {
  test("records one approval per criterion; a later head replaces it", async () => {
    const { approvals } = await open();
    approvals.approve({ issueId: "i1", criterionId: "a", reviewer: "r1", headSha: "h1", checkedAt: "t1", textHash: "x1" });
    approvals.approve({ issueId: "i1", criterionId: "a", reviewer: "r2", headSha: "h2", checkedAt: "t2", textHash: "x2" });
    expect(approvals.list("i1")).toEqual([{ criterionId: "a", reviewer: "r2", headSha: "h2", checkedAt: "t2", textHash: "x2" }]);
  });

  test("withdraw removes an approval and ignores a missing one", async () => {
    const { approvals } = await open();
    approvals.approve({ issueId: "i1", criterionId: "a", reviewer: "r1", headSha: "h1", checkedAt: "t1", textHash: "x1" });
    approvals.withdraw("i1", "a");
    approvals.withdraw("i1", "a");
    expect(approvals.list("i1")).toEqual([]);
  });

  test("matches an approval only for its criterion, head, and current text", async () => {
    const { approvals } = await open();
    approvals.approve({
      issueId: "i1", criterionId: "a", reviewer: "r1", headSha: "h1", checkedAt: "t1", textHash: criterionTextHash("Current text"),
    });
    const records = new Map(approvals.list("i1").map((approval) => [approval.criterionId, approval]));

    expect(isCriterionApprovedAt(records, { id: "a", text: "Current text" }, "h1")).toBe(true);
    expect(isCriterionApprovedAt(records, { id: "a", text: "Current text" }, "h2")).toBe(false);
    expect(isCriterionApprovedAt(records, { id: "a", text: "Edited text" }, "h1")).toBe(false);
    expect(isCriterionApprovedAt(records, { id: "other", text: "Current text" }, "h1")).toBe(false);
    expect(isCriterionApprovedAt(records, { id: "a", text: "Current text" }, null)).toBe(false);
  });

  test("approvals are removed with their issue", async () => {
    const { store, approvals } = await open();
    approvals.approve({ issueId: "i1", criterionId: "a", reviewer: "r1", headSha: "h1", checkedAt: "t1", textHash: "x1" });
    store.sqlite().query("DELETE FROM issues WHERE id = 'i1'").run();
    expect(approvals.list("i1")).toEqual([]);
  });
});

describe("ReviewBaselines", () => {
  test("the head of the last completed review survives reopening the database file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-baselines-"));
    directories.push(root);
    const file = path.join(root, "db.sqlite");
    const first = await ConveyorStore.open(file);
    first.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
    for (const [id, number] of [["i1", 7], ["i2", 8]] as const) {
      first.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: "u", title: "t", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    }
    first.reviewBaselines().record("i1", "a".repeat(40), "run-1", "2026-12-24T00:00:00Z");
    first.close();
    const reopened = await ConveyorStore.open(file);
    expect(reopened.reviewBaselines().get("i1")).toBe("a".repeat(40));
    expect(reopened.reviewBaselines().get("i2")).toBeNull();
    reopened.reviewBaselines().record("i1", "b".repeat(40), null, "2026-12-24T01:00:00Z");
    expect(reopened.reviewBaselines().get("i1")).toBe("b".repeat(40));
    reopened.close();
  });

  test("a baseline is removed with its issue", async () => {
    const { store } = await open();
    const baselines = new ReviewBaselines(store.sqlite());
    baselines.record("i1", "a".repeat(40), null, "t");
    store.sqlite().query("DELETE FROM issues WHERE id = 'i1'").run();
    expect(baselines.get("i1")).toBeNull();
  });
});
