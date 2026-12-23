import { afterEach, describe, expect, spyOn, test } from "bun:test";

import type { DashboardPatch } from "../../../src/web/model";
import { dashboardOf, dashboardViews } from "../../support/dashboard";
import { dayAt, doneWorld, idOf } from "../../support/done-window-world";

const worlds: Array<Awaited<ReturnType<typeof doneWorld>>> = [];
const world = async () => {
  const created = await doneWorld();
  worlds.push(created);
  return created;
};
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((created) => created.close()));
});

const numbers = (cards: ReadonlyArray<{ number: number }>) => cards.map((card) => card.number);
const range = (from: number, to: number) => Array.from({ length: Math.abs(to - from) + 1 }, (_, index) => from + Math.sign(to - from) * index);

describe("the live Done window", () => {
  test("AC-1.1 holds the 50 newest eligible finished items, newest first, and keeps live items on the board", async () => {
    const w = await world();
    w.finished(120);
    w.live(201);
    w.live(202);
    w.live(203);
    const model = w.snapshot();
    const done = w.doneCards();
    expect(numbers(done)).toEqual(range(120, 71));
    for (let number = 1; number <= 70; number += 1) expect(model.items[idOf("alpha", number)]).toBeUndefined();
    expect(Object.values(model.items).filter((item) => item.placement === "stage")).toHaveLength(3);
  });

  test("AC-1.2 hands the dashboard at most the window of finished records", async () => {
    const w = await world();
    w.finished(120);
    w.live(201);
    const reads = w.recorder();
    w.snapshot();
    const finishedIds = [...reads.ids()].filter((id) => id.startsWith("alpha#") && Number(id.slice(6)) <= 120);
    expect(finishedIds.length).toBeLessThanOrEqual(50);
    for (let number = 1; number <= 70; number += 1) expect(reads.ids().has(idOf("alpha", number))).toBe(false);
    expect(reads.calls("listIssues")).toBe(0);
  });

  test("AC-1.3 cuts a timestamp tie by repository id, then source number descending", async () => {
    const w = await world();
    for (let number = 1; number <= 44; number += 1) w.add({ repo: number % 2 ? "alpha" : "beta", number, day: 100 + number });
    // 45th..56th newest share one timestamp: the cut falls inside the tie.
    const tie = dayAt(50);
    const tied = [["beta", 3], ["alpha", 9], ["beta", 8], ["alpha", 2], ["beta", 20], ["alpha", 30], ["beta", 1], ["alpha", 4], ["alpha", 7], ["beta", 12], ["alpha", 5], ["beta", 6]] as const;
    for (const [repo, number] of tied) w.add({ repo, number: 300 + number, updatedAt: tie });
    for (let number = 1; number <= 4; number += 1) w.add({ number: 500 + number, day: 10 });
    const expectedTail = [...tied].sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0) || right[1] - left[1]).map(([repo, number]) => idOf(repo, 300 + number));
    const first = w.doneCards().map((card) => card.id);
    expect(first).toHaveLength(50);
    expect(first.slice(44)).toEqual(expectedTail.slice(0, 6));
    w.feed().invalidate();
    expect(w.doneCards().map((card) => card.id)).toEqual(first);
  });

  test("AC-1.4 ineligible rows do not consume window slots", async () => {
    const w = await world();
    for (let number = 1; number <= 60; number += 1) w.add({ number, day: number });
    // The 15 newest rows.
    const workflowLabels = ["conveyor", "conveyor:implementation"];
    for (let number = 101; number <= 105; number += 1) w.add({ number, day: 200 + number, stage: "implementation", state: "active", labels: workflowLabels });
    for (let number = 111; number <= 113; number += 1) w.add({ number, day: 200 + number, state: "unlisted" });
    const unsatisfied = w.add({ number: 121, day: 321, sourceState: "open", state: "done", labels: ["conveyor"] });
    const unsatisfiedChild = w.live(122, { sourceState: "open" });
    w.store.replaceRelationships(unsatisfiedChild, { parentId: unsatisfied, siblingOrder: 1 }, []);
    const satisfied = w.add({ number: 131, day: 331, sourceState: "open", state: "done", labels: ["conveyor"] });
    const satisfiedChild = w.add({ number: 132, day: 332 });
    w.store.replaceRelationships(satisfiedChild, { parentId: satisfied, siblingOrder: 1 }, []);
    for (let number = 141; number <= 145; number += 1) w.add({ number, day: 340 + number });
    const model = w.snapshot();
    const done = w.doneCards();
    expect(done).toHaveLength(50);
    const ids = new Set(done.map((card) => card.id));
    for (let number = 101; number <= 105; number += 1) {
      expect(ids.has(idOf("alpha", number))).toBe(false);
      expect(model.items[idOf("alpha", number)]).toMatchObject({ placement: "stage", stage: "implementation" });
    }
    for (let number = 111; number <= 113; number += 1) expect(model.items[idOf("alpha", number)]).toBeUndefined();
    expect(ids.has(unsatisfied)).toBe(false);
    expect(ids.has(satisfied)).toBe(true);
    // 60 older + the satisfied parent + its child + 5 plain closed items = 67 eligible; the newest 50 fill the window.
    expect(model.system.doneTotal).toBe(60 + 1 + 1 + 5);
    expect(numbers(done).slice(0, 8)).toEqual([145, 144, 143, 142, 141, 132, 131, 60]);
  });

  test("AC-1.5 boundary sizes 0, 49, 50 and 51", async () => {
    const results: Array<[number, number]> = [];
    for (const count of [0, 49, 50, 51]) {
      const w = await world();
      w.finished(count);
      const model = w.snapshot();
      results.push([w.doneCards().length, model.system.doneTotal]);
      if (count === 51) expect(model.items[idOf("alpha", 1)]).toBeUndefined();
    }
    expect(results).toEqual([[0, 0], [49, 49], [50, 50], [50, 51]]);
  });

  test("AC-1.6 a live item that finishes enters at the top and pushes the 50th out", async () => {
    const w = await world();
    w.finished(60);
    const openId = w.live(900);
    w.snapshot();
    const patches: DashboardPatch[] = [];
    const subscription = w.feed().subscribe((message) => { if (message.kind === "patch") patches.push(message.patch); }, null);
    const before = w.doneCards();
    expect(before).toHaveLength(50);
    const fiftieth = before[49]!.id;
    w.add({ number: 900, day: 2_000, sourceState: "closed", state: "done" });
    w.store.setIssueProjection(openId, { stage: null, state: "done", warning: null });
    await w.service.eventsSettled();
    w.feed().flush();
    const model = w.snapshot();
    const done = w.doneCards();
    expect(done).toHaveLength(50);
    expect(done[0]!.id).toBe(openId);
    expect(model.items[fiftieth]).toBeUndefined();
    expect(model.system.doneTotal).toBe(61);
    expect(patches.some((patch) => patch.entity === "item" && patch.id === fiftieth && patch.op === "remove")).toBe(true);
    subscription.unsubscribe();
  });
});

describe("history reads during a live rebuild", () => {
  test("AC-2.1 an unrelated older finished item's body is not read", async () => {
    const w = await world();
    w.add({ number: 1, body: "SENTINEL-OLD-BODY" });
    for (let number = 2; number <= 60; number += 1) w.add({ number });
    const openId = w.live(900);
    w.snapshot();
    w.store.setIssueProjection(openId, { stage: "implementation", state: "paused", warning: null });
    await w.service.eventsSettled();
    // Only the dashboard's own rebuild is observed, not what other event handlers read.
    const reads = w.recorder();
    w.feed().flush();
    expect(w.feed().builds).toBeGreaterThan(1);
    expect(w.doneCards()).toHaveLength(50);
    expect(reads.records().some((issue) => issue.id === idOf("alpha", 1) || issue.body === "SENTINEL-OLD-BODY")).toBe(false);
    expect(reads.calls("listIssues")).toBe(0);
  });

  test("AC-2.2 a rebuild reads the same number of records for 60 and 300 finished items, and does not grow", async () => {
    const perRebuild: number[][] = [];
    for (const count of [60, 300]) {
      const w = await world();
      w.finished(count);
      w.live(900);
      w.snapshot();
      const counts: number[] = [];
      for (let rebuild = 0; rebuild < 3; rebuild += 1) {
        const reads = w.recorder();
        w.feed().invalidate();
        w.feed().flush();
        counts.push(reads.records().length);
        reads.reset();
      }
      perRebuild.push(counts);
    }
    expect(perRebuild[0]).toEqual(perRebuild[1]!);
    expect(perRebuild[1]![2]!).toBeLessThanOrEqual(perRebuild[1]![0]!);
    expect(perRebuild[1]![0]!).toBeLessThanOrEqual(50 + 1 + 2);
  });

  test("AC-2.2 the repository deliveries read does not grow with the number of delivered finished items", async () => {
    const lookups: number[] = [];
    for (const count of [60, 300]) {
      const w = await world();
      w.finished(count);
      w.live(900);
      for (let number = 1; number <= count; number += 1) {
        w.store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, 'implementation', 'implementation', 'completed', ?, ?, 'advance')")
          .run(`delivery-${number}`, idOf("alpha", number), dayAt(number), dayAt(number));
      }
      w.snapshot();
      const spy = spyOn(w.store, "projectedStateOf");
      w.feed().invalidate();
      w.feed().flush();
      lookups.push(spy.mock.calls.length);
      spy.mockRestore();
    }
    expect(lookups[1]!).toBe(lookups[0]!);
    expect(lookups[1]!).toBeLessThanOrEqual(10 + 2);
  });

  test("AC-2.3 a current item still describes its old finished dependency and child, and no other old item is read", async () => {
    const w = await world();
    w.add({ number: 1, body: "UNRELATED" });
    w.finished(60);
    const current = w.live(900);
    w.store.replaceRelationships(current, null, [idOf("alpha", 3)]);
    w.store.replaceRelationships(idOf("alpha", 5), { parentId: current, siblingOrder: 1 }, []);
    const reads = w.recorder();
    const model = w.snapshot();
    const card = dashboardViews(w.service).dashboard("csrf").stages.flatMap((stage) => stage.issues).find((issue) => issue.id === current)!;
    expect(card.dependencies).toMatchObject([{ number: 3, title: "Item 3", satisfied: true }]);
    expect(card.children).toMatchObject([{ number: 5, title: "Item 5", satisfied: true }]);
    expect(reads.ids().has(idOf("alpha", 3))).toBe(true);
    for (const number of [1, 2, 4, 6, 7, 8, 9]) expect(reads.ids().has(idOf("alpha", number))).toBe(false);
    expect(model.items[idOf("alpha", 3)]).toBeUndefined();
    expect(model.items[idOf("alpha", 5)]).toBeUndefined();
  });
});

describe("the Done total", () => {
  test("AC-3.1 counts matching finished items outside the window and none of the ineligible ones", async () => {
    const w = await world();
    w.finished(120);
    for (let number = 201; number <= 203; number += 1) w.add({ number, stage: "implementation", state: "active", labels: ["conveyor", "conveyor:implementation"] });
    for (let number = 211; number <= 213; number += 1) w.add({ number, state: "unlisted" });
    const parent = w.add({ number: 221, sourceState: "open", state: "done" });
    w.store.replaceRelationships(w.live(222), { parentId: parent, siblingOrder: 1 }, []);
    const model = w.snapshot();
    expect(model.system.doneTotal).toBe(120);
    // The repository summary's done count comes from the database, not from the loaded window.
    expect(model.repositories.alpha?.done).toBe(121); // every projected-done item, the roll-up parent included
    expect(w.doneCards()).toHaveLength(50);
    const board = dashboardViews(w.service).dashboard("csrf");
    expect(board.done.totalIssues).toBe(120);
  });

  test("AC-3.2 honours search and repository filters over history outside the window", async () => {
    const w = await world();
    for (let number = 1; number <= 120; number += 1) w.add({ number, repo: number % 2 ? "alpha" : "beta", title: number <= 5 ? `Legacy ${number}` : `Item ${number}` });
    const views = dashboardViews(w.service);
    const board = (selection: { q?: string; repositoryIds?: string[] }) => views.dashboard("csrf", { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 50, runId: null, issueId: null, repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null, ...selection }).done;
    const legacy = board({ q: "legacy" });
    expect(legacy.totalIssues).toBe(5);
    expect(numbers(legacy.issues).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(board({ repositoryIds: ["beta"] }).totalIssues).toBe(60);
    const sevens = range(1, 120).filter((number) => String(number).startsWith("7")).length;
    expect(board({ q: "#7" }).totalIssues).toBe(sevens);
    expect(board({ q: "legacy", repositoryIds: ["beta"] }).totalIssues).toBe(2);
    expect(board({ q: "legacy", repositoryIds: ["alpha", "beta"] }).totalIssues).toBe(5);
    expect(board({ q: "nothing-matches" }).totalIssues).toBe(0);
  });

  test("AC-3.3 counts a finished roll-up parent outside the window without loading its record", async () => {
    const w = await world();
    const parent = w.add({ number: 1, body: "PARENT-RECORD", day: 0 });
    w.store.replaceRelationships(w.add({ number: 2, day: 0 }), { parentId: parent, siblingOrder: 1 }, []);
    for (let number = 3; number <= 60; number += 1) w.add({ number });
    const reads = w.recorder();
    const model = w.snapshot();
    expect(model.system.doneTotal).toBe(60);
    expect(model.items[parent]).toBeUndefined();
    expect(reads.ids().has(parent)).toBe(false);
  });
});

void dashboardOf;
