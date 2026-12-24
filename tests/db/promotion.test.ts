import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { LATEST_SCHEMA_VERSION, ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
const stores: ConveyorStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* Closed by the test. */ } }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function open() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-promotion-"));
  directories.push(root);
  const file = path.join(root, "conveyor.sqlite");
  const reopen = async () => {
    const store = await ConveyorStore.open(file);
    stores.push(store);
    return store;
  };
  const store = await reopen();
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  const item = (number: number) => {
    const id = `item-${number}`;
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: "T", body: "B", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z" });
    store.setIssueProjection(id, { stage: "implementation", state: "active", warning: null });
    return id;
  };
  return { store, reopen, file, item };
}

describe("an item's promotion in the store", () => {
  test("AC-10.1 promotions and their order survive closing and reopening the database", async () => {
    const { store, reopen, item } = await open();
    const [a, b, c] = [item(1), item(2), item(3)] as [string, string, string];
    store.promoteIssue(a);
    store.promoteIssue(b);
    store.close();
    const reopened = await reopen();
    expect(reopened.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(reopened.promotionOf(a)).not.toBeNull();
    expect(reopened.promotionOf(b)).not.toBeNull();
    expect(reopened.promotionOf(c)).toBeNull();
    expect(reopened.listPromotions().map((entry) => entry.issueId)).toEqual([a, b]);
    expect(reopened.getIssue(c)).not.toBeNull();
  });

  test("AC-11.1 a promotion that was undone does not come back after a reopen", async () => {
    const { store, reopen, item } = await open();
    const [a, b] = [item(1), item(2)] as [string, string];
    store.promoteIssue(a);
    store.unpromoteIssue(a);
    store.promoteIssue(b);
    store.close();
    const reopened = await reopen();
    expect(reopened.promotionOf(a)).toBeNull();
    expect(reopened.promotionOf(b)).not.toBeNull();
    expect(reopened.listPromotions().map((entry) => entry.issueId)).toEqual([b]);
  });

  test("AC-12.1 a stage change keeps the promotion and the place among the promoted items", async () => {
    const { store, item } = await open();
    const [first, second] = [item(1), item(2)] as [string, string];
    store.promoteIssue(first);
    store.promoteIssue(second);
    for (const stage of ["review", "merge"]) {
      const epoch = store.executions().stageEpoch(first);
      store.setIssueProjection(first, { stage, state: "active", warning: null });
      expect(store.executions().stageEpoch(first)).toBeGreaterThan(epoch);
      expect(store.listPromotions().map((entry) => entry.issueId)).toEqual([first, second]);
    }
  });

  test("AC-13.1 reaching done clears the promotion and records it, and another promoted item stays", async () => {
    const { store, item } = await open();
    const [finished, other] = [item(1), item(2)] as [string, string];
    store.promoteIssue(finished);
    store.promoteIssue(other);
    const after = store.events().latestSeq();
    store.setIssueProjection(finished, { stage: "merge", state: "done", warning: null });
    expect(store.promotionOf(finished)).toBeNull();
    expect(store.promotionOf(other)).not.toBeNull();
    expect(store.events().read({ afterSeq: after }).map((event) => [event.type, event.issueId])).toEqual(expect.arrayContaining([["item.unpromoted", finished]]));
  });

  test("AC-2.3 undoing a promotion that is not set changes nothing and records no event", async () => {
    const { store, item } = await open();
    const [never, undone] = [item(1), item(2)] as [string, string];
    store.promoteIssue(undone);
    const cleared = () => store.events().read({ type: "item.unpromoted" }).length;
    expect(store.unpromoteIssue(never)).toBe(false);
    expect(store.unpromoteIssue(never)).toBe(false);
    expect(cleared()).toBe(0);
    expect(store.unpromoteIssue(undone)).toBe(true);
    expect(cleared()).toBe(1);
    expect(store.unpromoteIssue(undone)).toBe(false);
    expect(cleared()).toBe(1);
    expect(store.promotionOf(never)).toBeNull();
    expect(store.promotionOf(undone)).toBeNull();
  });

  test("promoting records one event with the place, only when something changed, and a purged item keeps no promotion", async () => {
    const { store, item } = await open();
    const id = item(1);
    expect(store.promoteIssue(id)).toBe(true);
    expect(store.promoteIssue(id)).toBe(false);
    expect(store.events().read({ type: "item.promoted" }).map((event) => event.payload)).toEqual([{ order: 1 }]);
    store.sqlite().query("DELETE FROM issues WHERE id = ?").run(id);
    expect(store.listPromotions()).toEqual([]);
  });
});
