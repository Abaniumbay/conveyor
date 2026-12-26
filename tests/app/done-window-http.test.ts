import { afterEach, describe, expect, test } from "bun:test";
import { spyOn } from "bun:test";

import { buildReport } from "../../src/app/reports";
import { ItemTodos } from "../../src/db/todos";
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

type Card = { id: string; number: number; order: number; placement: string; title: string };
const done = async (w: Awaited<ReturnType<typeof world>>, cookie: string, query: string) => {
  const response = await w.get(`/api/v1/done?${query}`, cookie);
  return { status: response.status, items: ((await response.json()) as { items: Card[] }).items };
};
const numbers = (items: Card[]) => items.map((item) => item.number);
const range = (from: number, to: number) => Array.from({ length: Math.abs(to - from) + 1 }, (_, index) => from + Math.sign(to - from) * index);

describe("Done search and load more", () => {
  test("AC-4.1 search returns an eligible item outside the live window", async () => {
    const w = await world();
    w.finished(120);
    w.add({ number: 4, title: "Archive migration", day: 4 });
    const cookie = await w.login();
    expect(w.snapshot().items[idOf("alpha", 4)]).toBeUndefined();
    const result = await done(w, cookie, "limit=50&q=archive");
    expect(result.status).toBe(200);
    expect(result.items).toMatchObject([{ id: idOf("alpha", 4), placement: "done", title: "Archive migration" }]);
    expect(w.snapshot().items[idOf("alpha", 4)]).toBeUndefined();
  });

  test("AC-4.2 the window cut is applied after the search filter", async () => {
    const w = await world();
    for (let number = 1; number <= 90; number += 1) w.add({ number, repo: number % 3 === 0 ? "beta" : "alpha", title: `legacy ${number}`, day: number });
    for (let number = 91; number <= 150; number += 1) w.add({ number, title: `fresh ${number}`, day: number });
    const cookie = await w.login();
    const legacy = await done(w, cookie, "limit=50&q=legacy");
    expect(numbers(legacy.items)).toEqual(range(90, 41));
    expect(legacy.items.every((item) => item.title.startsWith("legacy"))).toBe(true);
    expect(legacy.items.map((item) => item.order)).toEqual([...legacy.items.map((item) => item.order)].sort((left, right) => left - right));
    const beta = await done(w, cookie, "limit=50&q=legacy&repo=beta");
    expect(numbers(beta.items)).toEqual(range(90, 3).filter((number) => number % 3 === 0));
  });

  test("AC-4.3 search does not return ineligible old items", async () => {
    const w = await world();
    w.finished(60);
    w.add({ number: 101, title: "archive in workflow", day: 1, stage: "implementation", state: "active", labels: ["conveyor", "conveyor:implementation"] });
    w.add({ number: 102, title: "archive unlisted", day: 1, state: "unlisted" });
    const parent = w.add({ number: 103, title: "archive parent", day: 1, sourceState: "open", state: "done" });
    w.store.replaceRelationships(w.live(104, { title: "child" }), { parentId: parent, siblingOrder: 1 }, []);
    w.add({ number: 105, title: "archive eligible", day: 1 });
    const cookie = await w.login();
    expect(numbers((await done(w, cookie, "limit=50&q=archive")).items)).toEqual([105]);
  });

  test("AC-4.4 stays authenticated and keeps its limit validation, reading nothing for refused requests", async () => {
    const w = await world();
    w.finished(60);
    const cookie = await w.login();
    const reads = w.recorder();
    expect((await w.get("/api/v1/done?limit=50&q=archive", null)).status).toBe(401);
    for (const limit of ["0", "501", "abc"]) expect((await w.get(`/api/v1/done?limit=${limit}`, cookie)).status).toBe(400);
    expect(reads.records()).toHaveLength(0);
  });

  test("AC-5.1 load more returns the next older cards in order without duplicates", async () => {
    const w = await world();
    w.finished(120);
    const cookie = await w.login();
    const fifty = await done(w, cookie, "limit=50");
    const hundred = await done(w, cookie, "limit=100");
    expect(numbers(fifty.items)).toEqual(range(120, 71));
    expect(numbers(hundred.items)).toEqual(range(120, 21));
    expect(hundred.items.slice(0, 50)).toEqual(fifty.items);
    for (const limit of [500, 200]) {
      const all = await done(w, cookie, `limit=${limit}`);
      expect(numbers(all.items)).toEqual(range(120, 1));
      expect(new Set(all.items.map((item) => item.id)).size).toBe(120);
      expect(all.items.map((item) => item.order)).toEqual([...all.items.map((item) => item.order)].sort((left, right) => left - right));
    }
    const views = dashboardViews(w.service);
    const board = views.dashboard("", { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 100, runId: null, issueId: null, repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null });
    expect(board.done.issues.map((card) => card.id)).toEqual(hundred.items.map((item) => item.id));
    expect(board.done.issues.map((card) => card.title)).toEqual(hundred.items.map((item) => item.title));
  });

  test("AC-5.2 load more reads at most the requested number of finished records", async () => {
    const w = await world();
    w.finished(300);
    const cookie = await w.login();
    const reads = w.recorder();
    const result = await done(w, cookie, "limit=100");
    expect(result.items).toHaveLength(100);
    expect(reads.ids().size).toBeLessThanOrEqual(100);
    expect(reads.calls("listIssues")).toBe(0);
  });

  test("AC-5.3 load more with a filter and a limit above the match count", async () => {
    const w = await world();
    for (let number = 1; number <= 120; number += 1) w.add({ number, repo: number % 4 === 0 ? "beta" : "alpha" });
    const cookie = await w.login();
    const beta = await done(w, cookie, "limit=100&repo=beta");
    expect(numbers(beta.items)).toEqual(range(120, 4).filter((number) => number % 4 === 0));
    expect(beta.items.every((item) => item.id.startsWith("beta#"))).toBe(true);
  });
});

describe("an older item's direct URL", () => {
  async function detailed() {
    const w = await world();
    w.finished(120);
    const parent = idOf("alpha", 1);
    const child = idOf("alpha", 2);
    w.store.replaceRelationships(child, { parentId: parent, siblingOrder: 1 }, [idOf("alpha", 3)]);
    new ItemTodos(w.store.sqlite()).set(child, [{ id: "t1", text: "Write it", status: "done" }], "run-1", "2026-01-03T10:00:00Z");
    w.store.findings().create({ issueId: child, runId: null, author: "reviewer", headSha: "abc123", path: "src/old.ts", line: 3, body: "Old finding", type: "bug", at: "2026-01-03T11:00:00Z" });
    w.add({ number: 900, state: "unlisted", day: 1 });
    return { w, child };
  }

  test("AC-6.1 shows the item's existing details through the API and the page", async () => {
    const { w, child } = await detailed();
    const cookie = await w.login();
    expect(w.snapshot().items[child]).toBeUndefined();
    const response = await w.get("/api/v1/items/alpha/2", cookie);
    expect(response.status).toBe(200);
    const card = await response.json() as Record<string, unknown> & { csrfToken: string };
    const expected = dashboardViews(w.service).issueDetails(card.csrfToken, child)!;
    expect(card).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(card).toMatchObject({
      title: "Item 2", stageBadge: { name: "Done" },
      parent: { number: 1, title: "Item 1", satisfied: true },
      dependencies: [{ number: 3, title: "Item 3", satisfied: true }],
      todos: { finished: 1, total: 1 },
      // A finished item has no manual gates to wait on; the card keeps the field rather than dropping it.
      manualGates: [],
    });
    const journey = await w.get(`/api/issues/${encodeURIComponent(child)}/journey`, cookie);
    expect(journey.status).toBe(200);
    expect(((await journey.json()) as { findings: Array<{ summary: string; location: string }> }).findings)
      .toMatchObject([{ summary: "Old finding", location: "src/old.ts:3" }]);
    const page = await w.get("/issues/alpha/2", cookie);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("data-app-skeleton");
  });

  test("AC-6.2 stays targeted: no listing of issues and no board rebuild", async () => {
    const w = await world();
    w.finished(300);
    const cookie = await w.login();
    const reads = w.recorder();
    const dashboard = spyOn(dashboardViews(w.service), "dashboard");
    expect((await w.get("/api/v1/items/alpha/2", cookie)).status).toBe(200);
    expect(dashboardViews(w.service).issueDetails("csrf", idOf("alpha", 5))).not.toBeNull();
    expect(reads.calls("listIssues")).toBe(0);
    expect(reads.calls("listBoardIssues")).toBe(0);
    expect(reads.calls("listFinishedIssues")).toBe(0);
    expect(dashboard.mock.calls).toHaveLength(0);
    expect(reads.ids().size).toBeLessThanOrEqual(4);
  });

  test("AC-6.3 direct links still fail properly", async () => {
    const { w } = await detailed();
    const cookie = await w.login();
    expect((await w.get("/api/v1/items/alpha/2", null)).status).toBe(401);
    const unknown = await w.get("/api/v1/items/alpha/999", cookie);
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain("Issue not found");
    expect((await w.get("/api/v1/items/alpha/900", cookie)).status).toBe(404);
  });
});

describe("historical Reports", () => {
  test("AC-7.1 the reports view route serves the same report for a historical period", async () => {
    const w = await world();
    w.finished(60);
    for (let number = 1; number <= 60; number += 1) {
      w.store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, 'implementation', 'implementation', 'completed', ?, ?, 'advance')")
        .run(`t${number}`, idOf("alpha", number), new Date(Date.now() - (number * 5) * 86_400_000).toISOString(), new Date(Date.now() - (number * 5) * 86_400_000).toISOString());
    }
    const cookie = await w.login();
    const response = await w.get("/api/v1/views/reports?period=all&repository=alpha", cookie);
    expect(response.status).toBe(200);
    const { report } = await response.json() as { report: { totals: { delivered: number }; items: Array<{ number: number }>; generatedAt: string } };
    expect(report.totals.delivered).toBe(60);
    expect(report.items.some((item) => item.number === 1)).toBe(true);
    const direct = buildReport({ store: w.store, config: w.config, period: "all", repository: "alpha" });
    // The two reports are built a moment apart: the clock-dependent fields are blanked.
    const stamped = (value: typeof report & { delivery?: { to: string } }) => ({ ...value, generatedAt: "", delivery: { ...value.delivery, to: "" } });
    expect(stamped(report)).toEqual(stamped(JSON.parse(JSON.stringify(direct))));
  });
});
