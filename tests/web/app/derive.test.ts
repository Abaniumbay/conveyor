import { describe, expect, test } from "bun:test";

import { blockedBy, boardFilterMatch, itemStations, needsYouKind, phoneBoardState, phoneDoneItems, stationMoves, travelPath, phoneListItems, snakeRows, needsYouPlacement, needsYouStations, optionShortLabel, boardSelectionFromUrl, boardStateCounts, boardTrack, boardViewModel, countedOnTrack, selectionSentence, stationItems, waitReason, childrenPerStation, dashboardPath, DEFAULT_DONE_LIMIT, filteredGraph, isItemPath, itemState, itemTabOf, orderedFindings, plainFirstLine, returnArcs, stationTimes, stationWeights, storyFilterOf, storyRows, trackStations, runningWorkerJobs, viewDataUrl, workerStamp } from "../../../src/web/app/derive";
import type { DashboardItem, DashboardModel } from "../../../src/web/model";
import type { ExplanationOption, StopExplanationView } from "../../../src/core/stop-explanation";
import type { ItemState, WorkerLoadViewModel } from "../../../src/web/types";

function item(number: number, overrides: Partial<DashboardItem> = {}): DashboardItem {
  return {
    id: `github:owner/repo#${number}`, repository: "repo", repositoryPaused: false, repositoryColor: 1, number, title: `Item ${number}`,
    url: null, state: "active", labels: [], issueType: null, issueFields: [], acceptanceCriteria: [], todos: null, indicators: [],
    activity: null, reason: null, cost: null, duration: null, stateChangedAt: null, waiting: null, blocked: false, inconsistent: false,
    closable: false, noSplit: false, tone: "active", parent: null, children: [], dependencies: [], working: false,
    needsAttention: false, retryable: false, paused: false, pausable: false, promoted: false, promotable: false, resumable: false, resumableRollup: false, stoppedRollup: false,
    placement: "backlog", column: null, order: 0, needsYou: false, conversation: null,
    ...overrides,
  };
}

function model(items: DashboardItem[]): DashboardModel {
  return {
    items: Object.fromEntries(items.map((entry) => [entry.id, entry])),
    stages: {
      review: { id: "review", name: "Review", description: null, icon: null, actors: [], cost: null, order: 1 },
      implementation: { id: "implementation", name: "Implementation", description: null, icon: "🛠️", actors: [], cost: null, order: 0 },
    },
    questions: {},
    repositories: {},
    restrictedRepositories: {},
    graph: { nodes: [], relationships: [] },
    system: {
      title: "Conveyor", updatedAt: "2026-10-20T00:00:00Z", project: "1 repositories", totalUsage: "0 runs", harnessUsage: [], draining: null,
      activeWork: { runnerCount: 0, runnerCapacity: 2, runs: [] }, doneTotal: 120, systemWarnings: [],
      steering: { enabled: false, agent: null, recent: [] },
    },
  };
}

const account = { id: "a", username: "owner", role: "superuser" as const, avatar: "🐼" };
const board = (items: DashboardItem[], url = "https://conveyor.example.com/") =>
  boardViewModel({ model: model(items), account, csrfToken: "token", selection: boardSelectionFromUrl(new URL(url)) });

describe("boardViewModel", () => {
  test("puts the stage columns in line order", () => {
    expect(board([]).stages.map((stage) => stage.id)).toEqual(["stage:implementation", "stage:review"]);
  });

  test("places each item in its column in order", () => {
    const view = board([
      item(1, { placement: "stage", column: "review", order: 3 }),
      item(2, { placement: "stage", column: "implementation", order: 2 }),
      item(3, { placement: "stage", column: "review", order: 1 }),
    ]);
    expect(view.stages[0]!.issues.map((issue) => issue.number)).toEqual([2]);
    expect(view.stages[1]!.issues.map((issue) => issue.number)).toEqual([3, 1]);
  });

  test("keeps the backlog in its saved order", () => {
    expect(board([item(1, { order: 1 }), item(2, { order: 0 })]).backlog.map((issue) => issue.number)).toEqual([2, 1]);
  });

  test("shows the most recent finished items up to the Done limit, counting all of them", () => {
    const finished = Array.from({ length: 30 }, (_, index) => item(100 + index, { placement: "done", order: index }));
    const view = board(finished);
    expect(view.done.issues).toHaveLength(DEFAULT_DONE_LIMIT);
    expect(view.done.issues[0]?.number).toBe(100);
    expect(view.done.totalIssues).toBe(120);
  });

  test("lists the items that need their owner", () => {
    expect(board([item(1), item(2, { needsYou: true })]).needsYou.map((issue) => issue.number)).toEqual([2]);
  });

  test("gives each unfinished card its board state and a finished one none", () => {
    const view = board([item(1, { needsYou: true }), item(2, { placement: "stage", column: "review", working: true }), item(3, { placement: "done" })]);
    expect(view.backlog[0]?.boardState).toBe("needs-you");
    expect(view.stages[1]?.issues[0]?.boardState).toBe("working");
    expect(view.done.issues[0]).not.toHaveProperty("boardState");
  });

  test("counts the states for the address's repositories and search", () => {
    const items = [item(1, { needsYou: true }), item(2, { working: true, title: "Fix sign-in" }), item(3, { repository: "other", title: "Fix the report" })];
    expect(board(items).boardStates).toEqual({ "needs-you": 1, working: 1, blocked: 0, waiting: 1 });
    expect(board(items, "https://conveyor.example.com/?q=fix").boardStates).toEqual({ "needs-you": 0, working: 1, blocked: 0, waiting: 1 });
    expect(board(items, "https://conveyor.example.com/?repo=other").boardStates).toEqual({ "needs-you": 0, working: 0, blocked: 0, waiting: 1 });
  });

  test("carries the session's token on every card and no live-model fields", () => {
    const card = board([item(1)]).backlog[0]!;
    expect(card.csrfToken).toBe("token");
    expect(card).not.toHaveProperty("placement");
    expect(card).not.toHaveProperty("conversation");
  });

  test("selects the item the address names", () => {
    const view = board([item(7)], "https://conveyor.example.com/issues/repo/7");
    expect(view.selectedIssue?.number).toBe(7);
  });

  test("selects nothing for an item that is not on the board", () => {
    expect(board([item(7)], "https://conveyor.example.com/issues/repo/8").selectedIssue).toBeNull();
  });

  test("selects an older finished item loaded for Done", () => {
    const view = boardViewModel({ model: model([]), account, csrfToken: "token", selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/issues/repo/9")), olderDone: [item(9, { placement: "done" })] });
    expect(view.selectedIssue?.number).toBe(9);
  });

  test("shows an item loaded on its own when the board does not hold it", () => {
    const { placement: _placement, column: _column, order: _order, needsYou: _needsYou, conversation: _conversation, ...outside } = item(8);
    const selection = boardSelectionFromUrl(new URL("https://conveyor.example.com/issues/repo/8"));
    expect(boardViewModel({ model: model([]), account, csrfToken: "token", selection, outsideItem: { ...outside, csrfToken: "stale" } }).selectedIssue)
      .toMatchObject({ number: 8, csrfToken: "token" });
    // One loaded for another address is not shown.
    const other = boardSelectionFromUrl(new URL("https://conveyor.example.com/issues/repo/5"));
    expect(boardViewModel({ model: model([]), account, csrfToken: "token", selection: other, outsideItem: outside }).selectedIssue).toBeNull();
  });
});

describe("boardSelectionFromUrl", () => {
  test("reads the filters and the Done limit", () => {
    expect(boardSelectionFromUrl(new URL("https://conveyor.example.com/?repo=a&repo=b&q=fix&state=running&doneLimit=40"))).toEqual({
      view: "board", repositoryId: null, graphStage: null, agentId: null, runId: null, workerName: null, repositoryIds: ["a", "b"], q: "fix", state: "running", issue: null, doneLimit: 40,
    });
  });

  test("ignores an unusable Done limit", () => {
    expect(boardSelectionFromUrl(new URL("https://conveyor.example.com/?doneLimit=-3")).doneLimit).toBe(DEFAULT_DONE_LIMIT);
  });
});

describe("views", () => {
  test("reads each application view from its address", () => {
    const view = (path: string) => boardSelectionFromUrl(new URL(`https://conveyor.example.com${path}`));
    expect(view("/")).toMatchObject({ view: "board", repositoryId: null });
    expect(view("/graph?stage=review")).toMatchObject({ view: "graph", graphStage: "review" });
    expect(view("/recent")).toMatchObject({ view: "recent" });
    expect(view("/attention")).toMatchObject({ view: "attention" });
    expect(view("/repositories")).toMatchObject({ view: "repositories" });
    expect(view("/repositories/my%20app")).toMatchObject({ view: "repository", repositoryId: "my app" });
    expect(view("/issues/repo/7")).toMatchObject({ view: "board", issue: { repository: "repo", number: 7 } });
  });

  test("recognises the dashboard's own addresses", () => {
    expect(dashboardPath("/board")).toBe("/board");
    expect(dashboardPath("/")).toBe("/");
    expect(dashboardPath("/graph")).toBe("/graph");
    expect(dashboardPath("/repositories/repo")).toBe("/repositories/repo");
    expect(dashboardPath("/issues/repo/7/journey")).toBe("/issues/repo/7/journey");
  });

  test("leaves pages that are not the dashboard to the server", () => {
    expect(dashboardPath("/login")).toBeNull();
    expect(dashboardPath("/agents")).toBeNull();
    expect(dashboardPath("/settings/other")).toBeNull();
  });

  test("keeps the view an item was opened from behind it, and the board otherwise", () => {
    const url = new URL("https://conveyor.example.com/issues/repo/7?stage=review");
    expect(boardSelectionFromUrl(url, "/graph")).toMatchObject({ view: "graph", graphStage: "review", issue: { repository: "repo", number: 7 } });
    expect(boardSelectionFromUrl(url, "/repositories/repo")).toMatchObject({ view: "repository", repositoryId: "repo" });
    expect(boardSelectionFromUrl(url)).toMatchObject({ view: "board" });
    expect(boardSelectionFromUrl(url, "/login")).toMatchObject({ view: "board" });
    expect(boardSelectionFromUrl(new URL("https://conveyor.example.com/graph"), "/recent")).toMatchObject({ view: "graph", issue: null });
  });

  test("knows which addresses open an item", () => {
    expect(isItemPath("/issues/repo/7")).toBe(true);
    expect(isItemPath("/issues/repo/7/logs")).toBe(true);
    expect(isItemPath("/issues/repo")).toBe(false);
    expect(isItemPath("/graph")).toBe(false);
  });

  test("opens an item on the tab and Story filter an older address names", () => {
    expect([itemTabOf("/issues/repo/7"), storyFilterOf("/issues/repo/7")]).toEqual(["story", "all"]);
    expect([itemTabOf("/issues/repo/7/conversation"), storyFilterOf("/issues/repo/7/conversation")]).toEqual(["story", "messages"]);
    expect([itemTabOf("/issues/repo/7/journey"), storyFilterOf("/issues/repo/7/journey")]).toEqual(["story", "moves"]);
    expect(itemTabOf("/issues/repo/7/logs")).toBe("activity");
    expect(boardSelectionFromUrl(new URL("https://conveyor.example.com/issues/repo/7/logs")).issue).toEqual({ repository: "repo", number: 7 });
  });

  test("passes the Recent page and the repository on to the view", () => {
    const recent = { types: [], repositoryIds: [], events: [], nextCursor: null, rangeStartedAt: null };
    const view = boardViewModel({ model: model([]), account, csrfToken: "token", selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/recent")), recent });
    expect(view).toMatchObject({ view: "recent", recent });
    expect(board([], "https://conveyor.example.com/repositories/repo")).toMatchObject({ view: "repository", repositoryId: "repo" });
  });
});

describe("filteredGraph", () => {
  const node = (id: string, repository: string, stageId: string | null, context = false) => ({
    id, repository, repositoryColor: 1, number: Number(id.slice(1)), title: id, state: "Active", stage: stageId, stageId, context, signal: null,
  });
  const graph = {
    nodes: [node("n1", "a", "review"), node("n2", "b", "implementation"), node("n3", "a", "implementation"), node("n9", "c", null, true)],
    relationships: [
      { kind: "dependency" as const, from: "n2", to: "n1", status: "outstanding" as const },
      { kind: "parent-child" as const, from: "n3", to: "n9", status: null },
    ],
  };

  test("is unchanged without filters", () => {
    expect(filteredGraph(graph, [], null)).toBe(graph);
  });

  test("keeps matching items and shows directly related ones as context", () => {
    const result = filteredGraph(graph, [], "review");
    expect(result.nodes.map((entry) => [entry.id, entry.context])).toEqual([["n1", false], ["n2", true]]);
    expect(result.relationships).toEqual(graph.relationships.slice(0, 1));
  });

  test("filters by repository", () => {
    const result = filteredGraph(graph, ["a"], null);
    expect(result.nodes.map((entry) => [entry.id, entry.context])).toEqual([["n1", false], ["n2", true], ["n3", false], ["n9", true]]);
  });
});

describe("account and admin views", () => {
  const selection = (path: string) => boardSelectionFromUrl(new URL(`https://conveyor.example.com${path}`));

  test("reads each view and its parameter from the address", () => {
    expect(selection("/team")).toMatchObject({ view: "team", agentId: null });
    expect(selection("/team/omid")).toMatchObject({ view: "team", agentId: "omid" });
    expect(selection("/reports/repo?period=30d")).toMatchObject({ view: "reports", repositoryId: "repo" });
    expect(selection("/operator/runs/run-7")).toMatchObject({ view: "agent", runId: "run-7" });
    expect(selection("/accounts")).toMatchObject({ view: "accounts" });
    expect(selection("/profile")).toMatchObject({ view: "profile" });
    expect(selection("/settings/notifications")).toMatchObject({ view: "notifications" });
    expect(selection("/about")).toMatchObject({ view: "about" });
  });

  test("are dashboard addresses", () => {
    expect(dashboardPath("/team/omid")).toBe("/team/omid");
    expect(dashboardPath("/reports/repo")).toBe("/reports/repo");
    expect(dashboardPath("/operator/runs/run-7")).toBe("/operator/runs/run-7");
    expect(dashboardPath("/settings/notifications")).toBe("/settings/notifications");
  });

  test("loads each view's own data from its endpoint", () => {
    expect(viewDataUrl(selection("/team/omid"), "")).toBe("/api/v1/views/team");
    expect(viewDataUrl(selection("/reports/repo"), "?period=30d")).toBe("/api/v1/views/reports?period=30d&repository=repo");
    expect(viewDataUrl(selection("/reports"), "")).toBe("/api/v1/views/reports");
    expect(viewDataUrl(selection("/reports/repo"), "")).toBe("/api/v1/views/reports?repository=repo");
    expect(viewDataUrl(selection("/reports"), "?period=all")).toBe("/api/v1/views/reports?period=all");
    // AC-3.2: chosen dates and the figure a link opens reach the view-data request.
    expect(viewDataUrl(selection("/reports/repo"), "?from=2026-12-12&to=2026-12-26&figure=cause-stops&value=Deploy")).toBe("/api/v1/views/reports?from=2026-12-12&to=2026-12-26&figure=cause-stops&value=Deploy&repository=repo");
    expect(viewDataUrl(selection("/operator/runs/run-7"), "")).toBe("/api/v1/views/operator?run=run-7");
    expect(viewDataUrl(selection("/profile"), "")).toBeNull();
    expect(viewDataUrl(selection("/"), "")).toBeNull();
  });

  test("a worker's page is a view of its own that loads the worker's data, from the page the address names", () => {
    const worker = selection("/workers/pi");
    expect(worker.view).not.toBe("board");
    expect(worker).toMatchObject({ view: "worker", workerName: "pi" });
    expect(viewDataUrl(worker, "")).toBe("/api/v1/workers/pi");
    expect(viewDataUrl(worker, "?before=step-9")).toBe("/api/v1/workers/pi?before=step-9");
    expect(dashboardPath("/workers/pi")).toBe("/workers/pi");
    expect(dashboardPath("/workers/pi/drain")).toBeNull();
    expect(() => selection("/workers/%E0%A4%A")).not.toThrow();
    expect(selection("/workers/%E0%A4%A").view).toBe("board");
  });

  test("puts the loaded data into the view", () => {
    const view = boardViewModel({ model: model([]), account, csrfToken: "token", selection: selection("/settings/notifications"), viewData: { notifications: { questions: true, stopped: false, done: true } } });
    expect(view).toMatchObject({ view: "notifications", notifications: { questions: true, stopped: false, done: true } });
  });

  test("says whether a view's own data is loading or failed", () => {
    const of = (path: string, viewStatus: "loading" | "failed" | null) => boardViewModel({ model: model([]), account, csrfToken: "token", selection: selection(path), viewStatus }).viewStatus;
    expect(of("/reports", "loading")).toBe("loading");
    expect(of("/team", "failed")).toBe("failed");
    expect(of("/reports", null)).toBeUndefined();
    expect(of("/", "loading")).toBeUndefined();
  });
});

test("names the steps of one item that run on workers now", () => {
  const job = { stageId: "verify", stepId: "check", since: "2026-10-20T00:00:00Z" };
  const worker = { presence: "connected" as const, since: "2026-10-20T00:00:00Z", architecture: "arm64", slots: 2, drained: false, leases: 2 };
  const live = model([item(1)]);
  expect(runningWorkerJobs(live, item(1))).toEqual([]);
  live.system = { ...live.system, workers: [
    { ...worker, id: "a", name: "a", jobs: [{ ...job, id: "mine", repository: "repo", issueNumber: 1 }, { ...job, id: "other-item", repository: "repo", issueNumber: 2 }] },
    { ...worker, id: "b", name: "b", jobs: [{ ...job, id: "other-repository", repository: "else", issueNumber: 1 }, { ...job, id: "also-mine", repository: "repo", issueNumber: 1 }] },
  ] };
  expect(runningWorkerJobs(live, item(1))).toEqual(["mine", "also-mine"]);
});

test("a worker's page is read again when the worker, its presence or what it runs changes, and by identity, not name", () => {
  const selection = boardSelectionFromUrl(new URL("http://x/workers/pi"));
  const worker = { id: "w1", name: "pi", load: null as WorkerLoadViewModel | null, presence: "connected" as "connected" | "lost", since: "2026-10-20T00:00:00Z", architecture: "arm64", slots: 2, drained: false, leases: 1,
    jobs: [{ id: "j1", repository: "repo", issueNumber: 1, stageId: "verify", stepId: "check", since: "2026-10-20T00:00:00Z" }] };
  const live = (...workers: (typeof worker)[]) => { const base = model([item(1)]); base.system = { ...base.system, workers }; return base; };
  const before = workerStamp(selection, live(worker));
  expect(before.id).toBe("w1");
  expect(workerStamp(selection, live({ ...worker, jobs: [], leases: 0 })).stamp).not.toBe(before.stamp);
  expect(workerStamp(selection, live({ ...worker, presence: "lost" })).stamp).not.toBe(before.stamp);
  expect(workerStamp(selection, live({ ...worker, load: null })).stamp).toBe(before.stamp);
  const load = { at: "2026-10-20T00:01:00Z", cpuLoad: 0.5, memoryUsedBytes: 1, memoryTotalBytes: 2, diskFreeBytes: 1, diskTotalBytes: 2 };
  expect(workerStamp(selection, live({ ...worker, load })).stamp).not.toBe(before.stamp);
  expect(workerStamp(selection, live({ ...worker, load: { ...load, at: "2026-10-20T00:02:00Z" } })).stamp).not.toBe(workerStamp(selection, live({ ...worker, load })).stamp);
  expect(workerStamp(selection, live({ ...worker, id: "w2" })).stamp).not.toBe(before.stamp);
  expect(workerStamp(selection, live({ ...worker, name: "other" }))).toEqual({ id: null, stamp: "" });
  expect(workerStamp(boardSelectionFromUrl(new URL("http://x/board")), live(worker))).toEqual({ id: null, stamp: "" });
});

test("the view's clock is the coordinator's time from the status, not the browser's (#919)", () => {
  const status = { at: "2020-01-01T00:00:00.000Z", memory: { usedBytes: 1, totalBytes: 2, processBytes: 1 }, disk: { available: false }, storage: { artifacts: { available: false }, temporaryDirectory: { available: false }, workspaceScratch: { available: false } }, uptimeSeconds: 1 } as never;
  const view = boardViewModel({ model: model([]), account, csrfToken: "token", selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/")), status });
  expect(view.now).toBe("2020-01-01T00:00:00.000Z");
});

test("a worker's problems reach the board view and are gone when the worker has none", () => {
  const worker = { id: "w1", name: "pi", presence: "connected" as const, since: "2026-10-20T00:00:00Z", architecture: "arm64", slots: 2, drained: false, leases: 0, jobs: [] };
  const problem = { kind: "little-disk" as const, text: "Little disk space: free space on that machine." };
  const withWorkers = (...workers: (typeof worker & { problems?: (typeof problem)[] })[]) => { const base = model([item(1)]); base.system = { ...base.system, workers }; return boardViewModel({ model: base, account, csrfToken: "token", selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/")) }); };
  expect(withWorkers({ ...worker, problems: [problem] }).workers![0]!.problems).toEqual([problem]);
  expect(withWorkers({ ...worker, problems: [] }).workers![0]!.problems).toEqual([]);
});

describe("the state of an unfinished item", () => {
  const open = { id: "github:owner/other#1", repository: "other", number: 1, title: "Prerequisite", url: null, satisfied: false };
  const question = (issueId: string) => ({ issueId });

  test("an item that needs its owner is Needs you", () => {
    expect(itemState(item(1, { needsYou: true }), [])).toBe("needs-you");
  });

  test("an item with an open question is Needs you", () => {
    expect(itemState(item(2), [question(item(2).id)])).toBe("needs-you");
    expect(itemState(item(2), [question(item(3).id)])).toBe("waiting");
  });

  test("an item that is stopped and also has an open dependency is Needs you", () => {
    expect(itemState(item(4, { needsYou: true, blocked: true, dependencies: [open] }), [])).toBe("needs-you");
  });

  test("an item that is worked on is Working, even with an open dependency", () => {
    expect(itemState(item(5, { working: true, dependencies: [open] }), [])).toBe("working");
  });

  test("a paused item, or one in a paused repository, is Waiting, even with an open dependency", () => {
    expect(itemState(item(6, { paused: true, dependencies: [open] }), [])).toBe("waiting");
    expect(itemState(item(7, { repositoryPaused: true, dependencies: [open] }), [])).toBe("waiting");
  });

  test("an item with an open dependency that is not stopped, worked on or paused is Blocked", () => {
    expect(itemState(item(8, { dependencies: [{ ...open, satisfied: true }, open] }), [])).toBe("blocked");
  });

  test("the card's stopped flag alone does not make an item Blocked", () => {
    expect(itemState(item(9, { blocked: true }), [])).toBe("waiting");
  });

  test("a queued item and a backlog item are Waiting", () => {
    expect(itemState(item(10, { placement: "stage", column: "review" }), [])).toBe("waiting");
    expect(itemState(item(11, { dependencies: [{ ...open, satisfied: true }] }), [])).toBe("waiting");
  });
});

describe("the time at each station and the returns, from the Journey", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 10, minute)).toISOString();
  const move = (from: string | null, to: string | null, minute: number, kind = "advance", status = "completed") =>
    ({ fromStage: from, toStage: to, kind, status, createdAt: at(minute), completedAt: at(minute) });
  const minutes = (times: Map<string, number>) => Object.fromEntries([...times].map(([stage, ms]) => [stage, ms / 60_000]));

  test("each stay lasts until the next move into another stage, and the stays of a stage are summed", () => {
    const journey = [
      move(null, "plan", 0), move("plan", "build", 10), move("build", "review", 40),
      move("review", "build", 45, "correction"), move("build", "review", 65),
    ];
    expect(minutes(stationTimes(journey, Date.parse(at(70))))).toEqual({ plan: 10, build: 50, review: 10 });
  });

  test("a move into the stage the item is already at does not restart its stay", () => {
    const journey = [move(null, "build", 0), move("build", "build", 5, "stopped"), move("build", "review", 20)];
    expect(minutes(stationTimes(journey, Date.parse(at(30))))).toEqual({ build: 20, review: 10 });
  });

  test("a planned move counts for nothing, and without moves there are no times", () => {
    expect(minutes(stationTimes([move(null, "build", 0), move("build", "review", 5, "advance", "planned")], Date.parse(at(9))))).toEqual({ build: 9 });
    expect(stationTimes([], Date.parse(at(9))).size).toBe(0);
  });

  test("the moves are taken in time order whatever order they arrive in", () => {
    const journey = [move("plan", "build", 10), move(null, "plan", 0)];
    expect(minutes(stationTimes(journey, Date.parse(at(15))))).toEqual({ plan: 10, build: 5 });
  });

  test("each pair of stages has one return with the real number of corrections between them", () => {
    const journey = [
      move("review", "build", 1, "correction"), move("build", "review", 2), move("review", "build", 3, "correction"),
      move("review", "build", 4, "correction"), move("quality", "plan", 5, "correction"), move("review", "build", 6, "correction", "planned"),
    ];
    expect(returnArcs(journey)).toEqual([{ from: "review", to: "build", count: 3 }, { from: "quality", to: "plan", count: 1 }]);
  });
});

describe("the stations of an item's track", () => {
  const stages = [{ id: "plan", name: "Planning" }, { id: "build", name: "Build" }, { id: "review", name: "Review" }];
  const statuses = (placement: "backlog" | "stage" | "attention" | "done", column: string | null = null) =>
    trackStations({ placement, column }, stages).map((station) => `${station.name}:${station.status}`);

  test("Backlog, the pipeline's stages in order, then Done", () => {
    expect(trackStations({ placement: "backlog", column: null }, stages).map((station) => [station.kind, station.stageId, station.name])).toEqual([
      ["backlog", null, "Backlog"], ["stage", "plan", "Planning"], ["stage", "build", "Build"], ["stage", "review", "Review"], ["done", null, "Done"],
    ]);
  });

  test("an item at a stage has passed the stations before it", () => {
    expect(statuses("stage", "build")).toEqual(["Backlog:passed", "Planning:passed", "Build:current", "Review:ahead", "Done:ahead"]);
  });

  test("an item in the Backlog is at the first station and a finished one at Done", () => {
    expect(statuses("backlog")).toEqual(["Backlog:current", "Planning:ahead", "Build:ahead", "Review:ahead", "Done:ahead"]);
    expect(statuses("done")).toEqual(["Backlog:passed", "Planning:passed", "Build:passed", "Review:passed", "Done:current"]);
  });

  test("an item outside the track (label problems, or a stage its pipeline no longer has) is at no station", () => {
    expect(statuses("attention")).toEqual(["Backlog:ahead", "Planning:ahead", "Build:ahead", "Review:ahead", "Done:ahead"]);
    expect(statuses("stage", "gone")).toEqual(["Backlog:ahead", "Planning:ahead", "Build:ahead", "Review:ahead", "Done:ahead"]);
  });
});

describe("the item page's Story and Findings", () => {
  const message = (id: number, createdAt: string, text = `Message ${id}`) => ({ id, stageId: null, actorType: "agent", actorId: "a", actorName: "Agent", actorTitle: null, message: text, createdAt });
  const move = (id: string, createdAt: string) => ({ id, fromStage: "review", toStage: "implementation", kind: "correction", status: "completed", resultStatus: null, reason: null, requiredFixes: [], actor: "Conveyor", createdAt, completedAt: createdAt });
  const review = (skippedAt: string) => ({ author: "someone", url: "https://example.com/review/1", skippedAt, active: true });
  const messages = [message(1, "2026-12-01T10:00:00Z"), message(2, "2026-12-01T12:00:00Z")];
  const moves = [move("m1", "2026-12-01T11:00:00Z")];
  const reviews = [review("2026-12-01T13:00:00Z")];

  test("Story joins messages, moves and ignored reviews, newest first", () => {
    expect(storyRows(messages, moves, reviews, "all").map((row) => row.key)).toEqual(["review:https://example.com/review/1:2026-12-01T13:00:00Z", "message:2", "move:m1", "message:1"]);
  });

  test("the Messages filter keeps only messages, and Moves only moves and ignored reviews", () => {
    expect(storyRows(messages, moves, reviews, "messages").map((row) => row.kind)).toEqual(["message", "message"]);
    expect(storyRows(messages, moves, reviews, "moves").map((row) => row.kind)).toEqual(["ignored-review", "move"]);
  });

  test("a closed message row shows its first line without Markdown marks", () => {
    expect(plainFirstLine("\n## **Quality** failed: see [the log](https://example.com/log)\nmore")).toBe("Quality failed: see the log");
    expect(plainFirstLine("- `bun test` passed")).toBe("bun test passed");
    expect(plainFirstLine("```\ncode\n```")).toBe("code");
    expect(plainFirstLine("")).toBe("");
  });

  test("findings list open ones first, then by priority, without a priority last", () => {
    const finding = (id: string, state: string, priority?: string) => ({ id, type: "general", state, author: "r", location: null, url: "https://example.com", summary: id, ...(priority ? { priority } : {}) });
    const ordered = orderedFindings([finding("resolved-p1", "resolved", "P1"), finding("open-none", "open"), finding("open-p3", "open", "P3"), finding("open-p1", "open", "P1"), finding("dismissed-p2", "dismissed", "P2")]);
    expect(ordered.map((entry) => entry.id)).toEqual(["open-p1", "open-p3", "open-none", "resolved-p1", "dismissed-p2"]);
  });
});

describe("childrenPerStation", () => {
  test("counts a parent's children at each station of its track", () => {
    const at = (index: number) => ({ station: { index, count: 4 } });
    expect(childrenPerStation([at(1), at(1), at(3)], 4)).toEqual([0, 2, 0, 1]);
  });

  test("leaves out a child without a station, and one whose line has another length", () => {
    expect(childrenPerStation([{}, { station: { index: 1, count: 5 } }], 4)).toEqual([0, 0, 0, 0]);
  });
});

describe("stationWeights", () => {
  const open = (count: number, working = 0) => ({ count, working, done: false });
  test("an empty station takes 0.48", () => expect(stationWeights([open(0), open(1)])[0]).toBe(0.48));
  test("Done takes 0.6, also when it holds the most items", () => expect(stationWeights([open(1), { count: 40, working: 0, done: true }])[1]).toBe(0.6));
  test("a station with more than two items worked on takes 2.1", () => expect(stationWeights([open(3, 3), open(1)])[0]).toBe(2.1));
  test("the station with the most items among the rest takes 1.25 and the others 1", () => expect(stationWeights([open(2), open(5, 2), open(9, 3), open(1)])).toEqual([1, 1.25, 2.1, 1]));
});

describe("boardTrack", () => {
  test("lists Backlog, the stages in line order and Done, each counting the items section 1 puts there", () => {
    const parentItem = item(5, { placement: "stage", column: "review", children: [{ id: "github:owner/repo#6", repository: "repo", number: 6, title: "Part", url: null, satisfied: false }] });
    const view = board([item(1), item(2, { placement: "stage", column: "implementation", working: true }), item(3, { placement: "stage", column: "implementation", needsYou: true }), parentItem, item(7, { placement: "done", state: "done" })]);
    expect(boardTrack(view).map(({ id, count, fill, working }) => ({ id, count, fill, working }))).toEqual([
      { id: "backlog", count: 1, fill: "none", working: 0 },
      { id: "stage:implementation", count: 2, fill: "needs-you", working: 1 },
      { id: "stage:review", count: 0, fill: "none", working: 0 },
      { id: "done", count: view.done.totalIssues, fill: "none", working: 0 },
    ]);
  });
});

describe("boardTrack with filters", () => {
  test("counts at each station the items the repository and search filters leave, and in Done the loaded ones", () => {
    const view = board([item(1, { title: "Login page" }), item(2, { title: "Logout" }), item(3, { title: "Login API", repository: "other" }), item(4, { placement: "done", state: "done", title: "Login done" })]);
    const stations = boardTrack({ ...view, boardFilters: { repositories: ["repo"], q: "login" } });
    expect(stations.map(({ id, count, matching }) => ({ id, count, matching }))).toEqual([
      { id: "backlog", count: 3, matching: 1 },
      { id: "stage:implementation", count: 0, matching: 0 },
      { id: "stage:review", count: 0, matching: 0 },
      { id: "done", count: view.done.totalIssues, matching: 1 },
    ]);
  });
});

describe("boardFilterMatch", () => {
  const card = (repository: string, title: string) => ({ ...item(1, { repository, title }), searchActors: [] });
  test("without filters every item matches", () => expect(boardFilterMatch(undefined)(card("repo", "Any"))).toBe(true));
  test("an item of another repository does not match", () => expect(boardFilterMatch({ repositories: ["repo"], q: "" })(card("other", "Any"))).toBe(false));
  test("an item matches only when its search text holds every word", () => {
    const matches = boardFilterMatch({ repositories: [], q: "sign  page" });
    expect(matches(card("repo", "Sign-in page"))).toBe(true);
    expect(matches(card("repo", "Sign-in form"))).toBe(false);
  });
});

describe("countedOnTrack", () => {
  const part = { id: "part", repository: "repo", number: 9, title: "Part", url: null, satisfied: false };
  test("counts an item with a board state", () => expect(countedOnTrack({ boardState: "waiting", children: [] })).toBe(true));
  test("leaves out a finished item, which has none", () => expect(countedOnTrack({ children: [] })).toBe(false));
  test("leaves out an open parent that does not need you", () => expect(countedOnTrack({ boardState: "working", children: [part] })).toBe(false));
  test("counts an open parent that needs you", () => expect(countedOnTrack({ boardState: "needs-you", children: [part] })).toBe(true));
});

const indicator = (id: string, state: "running" | "passing", progress: string) => ({
  id, label: id.toUpperCase(), state, symbol: "●", stateWord: state, progress, detail: "", url: null, observedAt: "2026-12-30T10:00:00Z", reference: null, entries: [],
});
const wait = (kind: "waiting" | "queued") => ({ kind, reason: kind === "waiting" ? "Waiting for CI" : "repo slots busy", since: "2026-12-30T10:00:00Z", nextCheckAt: "2026-12-30T10:20:00Z", deadline: null });

describe("waitReason", () => {
  test("a paused item reads Paused, before anything else", () => expect(waitReason(item(1, { paused: true, repositoryPaused: true, waiting: wait("waiting") }))).toEqual({ kind: "paused", text: "Paused" }));
  test("an item of a paused repository reads Repo paused", () => expect(waitReason(item(1, { repositoryPaused: true }))).toEqual({ kind: "repository-paused", text: "Repo paused" }));
  test("a wait while CI runs reads the CI progress", () => {
    expect(waitReason(item(1, { waiting: wait("waiting"), indicators: [indicator("deploy", "running", "1/2"), indicator("ci", "running", "9/14")] }))).toEqual({ kind: "ci", text: "9/14" });
  });
  test("another wait counts from when it began", () => {
    expect(waitReason(item(1, { waiting: wait("waiting"), indicators: [indicator("ci", "passing", "14/14")] }))).toEqual({ kind: "wait", text: "", since: "2026-12-30T10:00:00Z" });
  });
  test("everything else is queued", () => expect(waitReason(item(1, { waiting: wait("queued") }))).toEqual({ kind: "queued", text: "" }));
});

describe("blockedBy", () => {
  const dependency = (number: number, satisfied = false) => ({ id: `d${number}`, repository: "repo", number, title: "D", url: null, satisfied });
  test("names the first open dependency and counts the others", () => expect(blockedBy({ dependencies: [dependency(1, true), dependency(1080), dependency(1081), dependency(1082)] })).toEqual({ number: 1080, more: 2 }));
  test("is null without an open dependency", () => expect(blockedBy({ dependencies: [dependency(1, true)] })).toBeNull());
});

describe("stationItems", () => {
  const at = (number: number, boardState: "working" | "blocked" | "waiting" | "needs-you", overrides: Partial<DashboardItem> = {}) => ({ ...item(number, overrides), boardState });
  test("lists every item worked on, and no item that needs you or an open parent", () => {
    const parentItem = at(4, "working", { children: [{ id: "p", repository: "repo", number: 5, title: "P", url: null, satisfied: false }] });
    const items = stationItems([at(1, "working"), at(2, "working"), at(3, "working"), parentItem, at(6, "needs-you")]);
    expect(items.working.map((issue) => issue.number)).toEqual([1, 2, 3]);
    expect([...items.blocked, ...items.waiting]).toEqual([]);
  });
  test("shows three blocked items and counts the rest", () => {
    const items = stationItems([1, 2, 3, 4, 5].map((number) => at(number, "blocked")));
    expect(items.blocked.map((issue) => issue.number)).toEqual([1, 2, 3]);
    expect(items.moreBlocked).toBe(2);
  });
  test("orders waiting items paused, repository paused, CI, other waits, queued, and shows three", () => {
    const items = stationItems([
      at(1, "waiting", { waiting: wait("queued") }),
      at(2, "waiting", { waiting: wait("waiting") }),
      at(3, "waiting", { waiting: wait("waiting"), indicators: [indicator("ci", "running", "1/2")] }),
      at(4, "waiting", { repositoryPaused: true }),
      at(5, "waiting", { paused: true }),
    ]);
    expect(items.waiting.map((issue) => issue.number)).toEqual([5, 4, 3]);
    expect(items.moreWaiting).toBe(2);
  });
});

describe("selectionSentence", () => {
  const at = (boardState: "working" | "blocked" | "waiting" | "needs-you", overrides: Partial<DashboardItem> = {}) => ({ ...item(1, overrides), boardState });
  const run = { agent: "Kaveh", startedAt: "2026-12-30T09:00:00Z" };
  test("names the agent working on it and since when", () => expect(selectionSentence(at("working"), run)).toEqual({ text: "Kaveh", since: "2026-12-30T09:00:00Z" }));
  test("names Conveyor for a script run", () => expect(selectionSentence(at("working"), { ...run, agent: null })).toEqual({ text: "Conveyor", since: "2026-12-30T09:00:00Z" }));
  test("gives the reason an item needs you", () => expect(selectionSentence(at("needs-you", { reason: "Checks failed" }), undefined)).toEqual({ text: "Checks failed" }));
  test("names what blocks it", () => {
    const dependencies = [1080, 1081].map((number) => ({ id: `d${number}`, repository: "repo", number, title: "D", url: null, satisfied: false }));
    expect(selectionSentence(at("blocked", { dependencies }), undefined)).toEqual({ text: "Blocked by 1080 and 1 more" });
  });
  test("says a paused item is paused", () => expect(selectionSentence(at("waiting", { paused: true }), undefined)).toEqual({ text: "Paused" }));
  test("says its repository is paused", () => expect(selectionSentence(at("waiting", { repositoryPaused: true }), undefined)).toEqual({ text: "Repository paused" }));
  test("gives a wait's reason and its next check", () => expect(selectionSentence(at("waiting", { waiting: wait("waiting") }), undefined)).toEqual({ text: "Waiting for CI", nextCheckAt: "2026-12-30T10:20:00Z" }));
  test("says anything else is queued", () => expect(selectionSentence(at("waiting"), undefined)).toEqual({ text: "Queued" }));
});

describe("boardStateCounts", () => {
  const all = { repositoryIds: [], q: "" };
  const open = { id: "github:owner/repo#90", repository: "repo", number: 90, title: "Other", url: null, satisfied: false };

  test("counts each state by the first rule that matches", () => {
    const items = [item(1, { needsYou: true }), item(2, { working: true }), item(3, { dependencies: [open] }), item(4, { paused: true, dependencies: [open] }), item(5)];
    expect(boardStateCounts(items, [], all)).toEqual({ "needs-you": 1, working: 1, blocked: 1, waiting: 2 });
  });

  test("counts an item with an open question as needing you", () => {
    expect(boardStateCounts([item(1)], [{ issueId: item(1).id }], all)["needs-you"]).toBe(1);
  });

  test("leaves out finished items", () => {
    expect(boardStateCounts([item(1, { placement: "done" })], [], all)).toEqual({ "needs-you": 0, working: 0, blocked: 0, waiting: 0 });
  });

  test("counts an open parent only when it needs you", () => {
    const child = { ...open, id: "github:owner/repo#20", number: 20, title: "Part" };
    expect(boardStateCounts([item(1, { children: [child], working: true })], [], all).working).toBe(0);
    expect(boardStateCounts([item(1, { children: [child], needsYou: true })], [], all)["needs-you"]).toBe(1);
  });

  test("counts an item with label problems only when it needs you", () => {
    expect(boardStateCounts([item(1, { placement: "attention" })], [], all).waiting).toBe(0);
    expect(boardStateCounts([item(1, { placement: "attention", needsYou: true })], [], all)["needs-you"]).toBe(1);
  });

  test("counts only the chosen repositories", () => {
    expect(boardStateCounts([item(1), item(2, { repository: "other" })], [], { repositoryIds: ["other"], q: "" }).waiting).toBe(1);
  });

  test("counts only the items whose search text holds every word", () => {
    const items = [item(1, { title: "Fix sign-in" }), item(2, { title: "Fix the report", labels: ["urgent"] })];
    expect(boardStateCounts(items, [], { repositoryIds: [], q: "fix URGENT" }).waiting).toBe(1);
  });
});

describe("the Needs you cards", () => {
  const stop = (overrides: Partial<StopExplanationView> = {}): StopExplanationView => ({
    stopId: "s", source: "fallback", whatHappened: "A step failed.", why: "", certainty: "unknown", cause: null,
    holdsUp: { waiting: [], summary: "" }, whoActs: "The owner", retryAt: null, options: [], ...overrides,
  });
  const approval = { kind: "board" as const, stageId: "review", gateId: null, reason: "A person approves.", paths: [], changeUrl: null };
  const followUp = { stageId: "review", gateId: "follow-ups", kind: "follow-up" as const, required: true, waiting: true, approvedBy: null, approvedAt: null };

  test("a question comes first, whatever else the item waits for", () => {
    expect(needsYouKind({ id: "a", approval, retryable: true, resumableRollup: false }, true)).toBe("question");
  });
  test("an approval", () => expect(needsYouKind({ id: "a", approval, retryable: false, resumableRollup: false }, false)).toBe("approval"));
  test("a follow-up acknowledgement", () => expect(needsYouKind({ id: "a", manualGates: [followUp], retryable: false, resumableRollup: false }, false)).toBe("follow-up"));
  test("a stop with a retry planned", () => expect(needsYouKind({ id: "a", stopExplanation: stop({ retryAt: "2026-12-30T10:00:00Z" }), retryable: true, resumableRollup: false }, false)).toBe("retry-planned"));
  test("a stopped parent", () => expect(needsYouKind({ id: "a", retryable: false, resumableRollup: true }, false)).toBe("stopped-parent"));
  test("a stage the source does not show yet", () => expect(needsYouKind({ id: "a", awaitingSource: { stage: "review", since: "2026-12-30T09:00:00Z" }, retryable: false, resumableRollup: false }, false)).toBe("source-late"));
  test("a stop that also waits for the source is a stop", () => expect(needsYouKind({ id: "a", stopExplanation: stop(), awaitingSource: { stage: "review", since: "2026-12-30T09:00:00Z" }, retryable: true, resumableRollup: false }, false)).toBe("stopped"));

  test("a station pages through approvals, stops, follow-ups, then questions; stations without such items are left out", () => {
    const issue = (id: string, overrides: Record<string, unknown> = {}) => ({ id, boardState: "needs-you" as ItemState, retryable: false, resumableRollup: false, ...overrides });
    const stations = needsYouStations([
      { id: "backlog", issues: [{ id: "quiet", boardState: "waiting" as ItemState, retryable: false, resumableRollup: false }] },
      { id: "review", issues: [issue("asks"), issue("follow", { manualGates: [followUp] }), issue("stopped", { retryable: true }), issue("approve", { approval })] },
    ], [{ issueId: "asks" }]);
    expect(stations.map((station) => station.station)).toEqual(["review"]);
    expect(stations[0]?.entries.map((entry) => entry.issue.id)).toEqual(["approve", "stopped", "follow", "asks"]);
    expect(stations[0]?.entries[3]?.question).toEqual({ issueId: "asks" });
  });

  const option = (kind: ExplanationOption["kind"], overrides: Partial<ExplanationOption> = {}) => ({ kind, label: "A long recorded label", delayMinutes: null, stage: null, ...overrides });
  const stageName = (id: string) => id === "implementation" ? "Implementation" : id;
  test("retry now reads Retry", () => expect(optionShortLabel(option("retry-now"), stageName)).toBe("Retry"));
  test("retry later names its delay", () => expect(optionShortLabel(option("retry-later", { delayMinutes: 30 }), stageName)).toBe("Retry in 30 min"));
  test("retry later without a delay", () => expect(optionShortLabel(option("retry-later"), stageName)).toBe("Retry later"));
  test("a return names its stage", () => expect(optionShortLabel(option("return", { stage: "implementation" }), stageName)).toBe("To Implementation"));
  test("a pause", () => expect(optionShortLabel(option("pause"), stageName)).toBe("Pause"));

  test("eight cards at 1440 px stand apart and inside the track", () => {
    const centres = [40, 150, 300, 420, 700, 760, 1100, 1430];
    const { lefts, cardWidth } = needsYouPlacement(centres, 1440);
    expect(lefts).toHaveLength(8);
    lefts.forEach((left, index) => {
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + cardWidth).toBeLessThanOrEqual(1440 + 1e-9);
      if (index > 0) expect(left - (lefts[index - 1] ?? 0)).toBeGreaterThanOrEqual(cardWidth + 1440 * 0.008 - 1e-9);
    });
  });
  test("a card with room stands centred above its station, at most 18% of the track wide", () => {
    expect(needsYouPlacement([720], 1440)).toEqual({ lefts: [720 - 1440 * 0.09], cardWidth: 1440 * 0.18 });
  });
  test("a card at the track's end stays inside it", () => {
    const { lefts, cardWidth } = needsYouPlacement([0, 1440], 1440);
    expect(lefts).toEqual([0, 1440 - cardWidth]);
  });
});

describe("the phone board", () => {
  const counts = (needsYou: number, working: number, blocked: number, waiting: number) => ({ "needs-you": needsYou, working, blocked, waiting });

  test("lists the chosen state", () => {
    expect(phoneBoardState(counts(3, 1, 0, 2), "waiting")).toBe("waiting");
    expect(phoneBoardState(counts(3, 1, 0, 2), "running")).toBe("working");
  });

  test("without a choice lists the first state with items, in the order Needs you, Working, Blocked, Waiting", () => {
    expect(phoneBoardState(counts(0, 0, 2, 5), null)).toBe("blocked");
    expect(phoneBoardState(counts(1, 4, 2, 5), null)).toBe("needs-you");
  });

  test("lists Needs you when nothing has items or the choice is not a state", () => {
    expect(phoneBoardState(counts(0, 0, 0, 0), null)).toBe("needs-you");
    expect(phoneBoardState(counts(0, 2, 0, 0), "constructor")).toBe("working");
  });

  test("puts the stations in rows of four that run left to right, then right to left", () => {
    const stations = Array.from({ length: 11 }, (_, index) => ({ id: `s${index}`, count: 0 }));
    const rows = snakeRows(stations);
    expect(rows.map((row) => row.stations.map(({ station, column }) => `${station.id}@${column}`))).toEqual([
      ["s0@1", "s1@2", "s2@3", "s3@4"],
      ["s4@4", "s5@3", "s6@2", "s7@1"],
      ["s8@1", "s9@2", "s10@3"],
    ]);
  });

  test("turns down at the right end, then the left, and not after the last row", () => {
    const rows = snakeRows(Array.from({ length: 12 }, () => ({ count: 0 })));
    expect(rows.map((row) => row.turn)).toEqual(["right", "left", null]);
  });

  test("a row with items is tall and a row without is short", () => {
    const rows = snakeRows([{ count: 0 }, { count: 2 }, { count: 0 }, { count: 0 }, { count: 0 }]);
    expect(rows.map((row) => row.tall)).toEqual([true, false]);
  });

  test("the list holds one state's items, station by station in board order, that the filters leave", () => {
    const view = board([
      item(1, { placement: "backlog" }),
      item(2, { placement: "stage", column: "review" }),
      item(3, { placement: "stage", column: "implementation" }),
      item(4, { placement: "stage", column: "implementation", working: true }),
      item(5, { placement: "stage", column: "implementation", repository: "other" }),
    ], "https://conveyor.example.com/board?repo=repo");
    expect(phoneListItems(view, "waiting").map(({ issue, stationName }) => `${issue.number} ${stationName}`)).toEqual(["1 Backlog", "3 Implementation", "2 Review"]);
    expect(phoneListItems(view, "working").map(({ issue }) => issue.number)).toEqual([4]);
  });

  test("Done's rows are its loaded finished items that the filters leave", () => {
    const view = { done: { issues: [item(7, { repository: "repo" }), item(8, { repository: "other" })] }, boardFilters: { repositories: ["repo"], q: "" } };
    expect(phoneDoneItems(view).map(({ issue, stationId }) => `${issue.number} ${stationId}`)).toEqual(["7 done"]);
  });
});

describe("the board's motion", () => {
  test("knows where each item on the track stands: Backlog, its stage or Done", () => {
    const view = board([
      item(1, { placement: "backlog" }),
      item(2, { placement: "stage", column: "review" }),
      item(3, { placement: "stage", column: "review", needsYou: true, needsAttention: true, state: "needs-intervention" }),
    ]);
    const stations = itemStations({ ...view, done: { issues: [{ id: "github:owner/repo#9" }] } });
    expect(Object.fromEntries(stations)).toEqual({
      "github:owner/repo#1": "backlog",
      "github:owner/repo#2": "stage:review",
      "github:owner/repo#3": "stage:review",
      "github:owner/repo#9": "done",
    });
  });

  test("leaves out an open parent, which does not stand on the track", () => {
    const view = board([item(4, { placement: "stage", column: "review", children: [{ id: "github:owner/repo#5", repository: "repo", number: 5, title: "Child", url: null, satisfied: false }] })]);
    expect(itemStations(view).has("github:owner/repo#4")).toBe(false);
  });

  test("an item moved when it stood at one station before and at another after; new and gone items did not move", () => {
    const before = new Map([["a", "stage:review"], ["b", "backlog"], ["gone", "backlog"]]);
    const after = new Map([["a", "done"], ["b", "backlog"], ["new", "backlog"]]);
    expect(stationMoves(before, after)).toEqual([{ id: "a", from: "stage:review", to: "done" }]);
  });

  test("travels straight between stations in a row, each keyframe at its share of the distance", () => {
    expect(travelPath([{ x: 10, y: 20 }, { x: 40, y: 20 }, { x: 110, y: 20 }], 200)).toEqual([
      { transform: "translate(10px, 20px)", offset: 0 },
      { transform: "translate(40px, 20px)", offset: 0.3 },
      { transform: "translate(110px, 20px)", offset: 1 },
    ]);
  });

  test("turns down between rows in a half circle on the side the line stands on", () => {
    const right = travelPath([{ x: 300, y: 20 }, { x: 300, y: 100 }], 180);
    expect(right.at(-1)).toEqual({ transform: "translate(300px, 100px)", offset: 1 });
    // Halfway round the turn the dot is a radius beyond the stations, on the right.
    expect(right[4]!.transform).toBe("translate(340px, 60px)");
    expect(travelPath([{ x: 40, y: 20 }, { x: 40, y: 100 }], 180)[4]!.transform).toBe("translate(0px, 60px)");
  });

  test("turns up, travelling back, on the same side", () => {
    expect(travelPath([{ x: 300, y: 100 }, { x: 300, y: 20 }], 180)[4]!.transform).toBe("translate(340px, 60px)");
  });

  test("a dot that does not travel has no keyframes", () => {
    expect(travelPath([{ x: 10, y: 20 }], 200)).toEqual([]);
  });
});
