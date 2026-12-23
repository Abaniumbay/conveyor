import { afterEach, describe, expect, test } from "bun:test";

import { DASHBOARD_SNAPSHOT_SELECTION } from "../../src/plugins/dashboard/views";
import { normalizeDashboard } from "../../src/web/model";
import { dashboardViews } from "../support/dashboard";
import { doneWorld, idOf } from "../support/done-window-world";

const worlds: Array<Awaited<ReturnType<typeof doneWorld>>> = [];
const world = async () => {
  const created = await doneWorld();
  worlds.push(created);
  return created;
};
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((created) => created.close()));
});

type World = Awaited<ReturnType<typeof world>>;

/** The board the coordinator builds for a Done bound of `limit`; read through the dashboard's public view model. */
const board = (w: World, limit: number) => {
  const items = Object.values(normalizeDashboard(dashboardViews(w.service).dashboard("", { ...DASHBOARD_SNAPSHOT_SELECTION, doneLimit: limit })).items) as Array<{ id: string; placement: string }>;
  return {
    done: items.filter((item) => item.placement === "done").map((item) => item.id),
    live: items.filter((item) => item.placement !== "done").map((item) => item.id).sort(),
  };
};
const liveSet = (w: World) => [w.live(901), w.live(902), w.live(903)].sort();
/** Finishes items first..last, each one day after the previous. */
const finish = (w: World, first: number, last: number) => { for (let number = first; number <= last; number += 1) w.add({ number, day: number }); };

describe("the coordinator's finished-item records stay bounded", () => {
  test("AC-7.1 finishing many more items than the Done limit does not grow what is retained", async () => {
    const w = await world();
    const bound = 5;
    const live = liveSet(w);
    finish(w, 1, bound + 2);
    const initial = board(w, bound).done.length;
    expect(initial).toBe(bound);
    let next = bound + 3;
    const counts: number[] = [initial];
    for (let batch = 0; batch < 10; batch += 1) {
      finish(w, next, next + bound - 1);
      next += bound;
      w.feed().invalidate();
      const current = board(w, bound);
      counts.push(current.done.length);
      expect(current.done.length).toBeLessThanOrEqual(bound);
      expect(current.live).toEqual(live);
    }
    expect(counts.at(-1)).toBe(initial);
    expect(new Set(counts).size).toBe(1);
    // The feed's own model is bounded by its Done window the same way.
    const total = 60;
    finish(w, next, total + 100);
    expect(w.doneCards().length).toBe(50);
    finish(w, total + 101, total + 300);
    w.feed().invalidate();
    expect(w.doneCards().length).toBe(50);
  });

  test("AC-7.2 the retained count follows the configured bound", async () => {
    const w = await world();
    liveSet(w);
    finish(w, 1, 24);
    const small = board(w, 3).done.length;
    const large = board(w, 8).done.length;
    expect(small).toBe(3);
    expect(large).toBe(8);
    expect(large).toBeGreaterThan(small);
  });

  test("AC-7.3 below, at and one past the bound evicts exactly the oldest finished item, which stays in the store", async () => {
    const w = await world();
    const bound = 5;
    const live = liveSet(w);
    finish(w, 1, 4);
    expect(board(w, bound).done.sort()).toEqual([1, 2, 3, 4].map((n) => idOf("alpha", n)).sort());
    finish(w, 5, 5);
    expect(board(w, bound).done.sort()).toEqual([1, 2, 3, 4, 5].map((n) => idOf("alpha", n)).sort());
    finish(w, 6, 6);
    const after = board(w, bound);
    expect(after.done.sort()).toEqual([2, 3, 4, 5, 6].map((n) => idOf("alpha", n)).sort());
    expect(after.live).toEqual(live);
    expect(w.store.getIssue(idOf("alpha", 1))?.title).toBe("Item 1");
  });

  test("AC-7.4 a reopened finished item is live, not counted as finished, and the count stays bounded", async () => {
    const w = await world();
    const bound = 3;
    w.live(901);
    w.live(902);
    finish(w, 1, 3);
    expect(board(w, bound).done).toHaveLength(3);
    const reopened = idOf("alpha", 2);
    w.live(2, { day: 1_002 });
    const afterReopen = board(w, bound);
    expect(afterReopen.done).not.toContain(reopened);
    expect(afterReopen.live).toContain(reopened);
    finish(w, 10, 14);
    const final = board(w, bound);
    expect(final.done).toHaveLength(bound);
    expect(final.done).not.toContain(reopened);
    expect(final.live).toContain(reopened);
    expect(new Set(final.done).size).toBe(final.done.length);
  });
});
