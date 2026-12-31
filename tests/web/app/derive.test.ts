import { describe, expect, test } from "bun:test";

import { boardSelectionFromUrl, boardViewModel, dashboardPath, DEFAULT_DONE_LIMIT, isItemPath, isOverlayPath, itemTabOf, runningWorkerJobs, viewDataUrl, workerStamp } from "../../../src/web/app/derive";
import type { DashboardItem, DashboardModel } from "../../../src/web/model";
import type { WorkerLoadViewModel } from "../../../src/web/types";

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
      view: "board", repositoryId: null, stageFilter: null, agentId: null, operatorChat: false, runId: null, workerName: null, dialog: null, repositoryIds: ["a", "b"], q: "fix", state: "running", issue: null, repositoryDialog: null, doneLimit: 40,
    });
  });

  test("ignores an unusable Done limit", () => {
    expect(boardSelectionFromUrl(new URL("https://conveyor.example.com/?doneLimit=-3")).doneLimit).toBe(DEFAULT_DONE_LIMIT);
  });

  test("opens a repository's dialog over the view it was opened from", () => {
    const selection = boardSelectionFromUrl(new URL("https://conveyor.example.com/repositories/my%20app"), "/activity");
    expect(selection.repositoryDialog).toBe("my app");
    expect(selection.view).toBe("recent");
  });

  test("opens a repository loaded on its own over Setup", () => {
    const selection = boardSelectionFromUrl(new URL("https://conveyor.example.com/repositories/my-app"));
    expect(selection).toMatchObject({ view: "setup", repositoryDialog: "my-app" });
  });

  test("opens a repository over Setup when it was opened from an item, not over the item", () => {
    const selection = boardSelectionFromUrl(new URL("https://conveyor.example.com/repositories/my-app"), "/issues/my-app/7");
    expect(selection).toMatchObject({ view: "setup", repositoryDialog: "my-app", issue: null });
  });
});

describe("isOverlayPath", () => {
  test("is true for an item and a repository, which open as dialogs", () => {
    expect(isOverlayPath("/issues/my-app/7/delivery")).toBe(true);
    expect(isOverlayPath("/repositories/my-app")).toBe(true);
  });

  test("is false for a view", () => {
    expect(isOverlayPath("/setup")).toBe(false);
    expect(isOverlayPath("/repositories")).toBe(false);
  });
});

describe("views", () => {
  test("reads each application view from its address", () => {
    const view = (path: string) => boardSelectionFromUrl(new URL(`https://conveyor.example.com${path}`));
    expect(view("/")).toMatchObject({ view: "board", repositoryId: null });
    expect(view("/board?stage=review")).toMatchObject({ view: "board", stageFilter: "review" });
    expect(view("/activity")).toMatchObject({ view: "recent" });
    // The Label problems view was removed: its address shows the board.
    expect(view("/attention")).toMatchObject({ view: "board" });
    // Repositories and Team are panels of Setup.
    expect(view("/setup")).toMatchObject({ view: "setup" });
    expect(view("/repositories")).toMatchObject({ view: "setup" });
    expect(view("/repositories/my%20app")).toMatchObject({ view: "setup", repositoryDialog: "my app" });
    expect(view("/issues/repo/7")).toMatchObject({ view: "board", issue: { repository: "repo", number: 7 } });
  });

  test("recognises the dashboard's own addresses", () => {
    expect(dashboardPath("/board")).toBe("/board");
    expect(dashboardPath("/")).toBe("/");
    expect(dashboardPath("/repositories/repo")).toBe("/repositories/repo");
    expect(dashboardPath("/issues/repo/7/journey")).toBe("/issues/repo/7/journey");
  });

  test("leaves pages that are not the dashboard to the server", () => {
    expect(dashboardPath("/login")).toBeNull();
    expect(dashboardPath("/agents")).toBeNull();
    expect(dashboardPath("/settings/other")).toBeNull();
    // The Graph view is gone; the server sends its old address to the board.
    expect(dashboardPath("/graph")).toBeNull();
    // Recent became Activity; the server sends its old address on.
    expect(dashboardPath("/recent")).toBeNull();
  });

  test("keeps the view an item was opened from behind it, and the board otherwise", () => {
    const url = new URL("https://conveyor.example.com/issues/repo/7?stage=review");
    expect(boardSelectionFromUrl(url, "/activity")).toMatchObject({ view: "recent", stageFilter: "review", issue: { repository: "repo", number: 7 } });
    // A repository is a dialog: an item opened from it has the board behind it.
    expect(boardSelectionFromUrl(url, "/repositories/repo")).toMatchObject({ view: "board", repositoryDialog: null });
    expect(boardSelectionFromUrl(url)).toMatchObject({ view: "board" });
    expect(boardSelectionFromUrl(url, "/login")).toMatchObject({ view: "board" });
    expect(boardSelectionFromUrl(new URL("https://conveyor.example.com/activity"), "/setup")).toMatchObject({ view: "recent", issue: null });
  });

  test("knows which addresses open an item", () => {
    expect(isItemPath("/issues/repo/7")).toBe(true);
    expect(isItemPath("/issues/repo/7/logs")).toBe(true);
    expect(isItemPath("/issues/repo")).toBe(false);
    expect(isItemPath("/activity")).toBe(false);
  });

  test("opens an item on the tab an older address names", () => {
    expect(itemTabOf("/issues/repo/7")).toBe("summary");
    expect(itemTabOf("/issues/repo/7/conversation")).toBe("conversation");
    expect(itemTabOf("/issues/repo/7/journey")).toBe("journey");
    expect(itemTabOf("/issues/repo/7/logs")).toBe("activity");
    expect(boardSelectionFromUrl(new URL("https://conveyor.example.com/issues/repo/7/logs")).issue).toEqual({ repository: "repo", number: 7 });
  });

  test("passes the Recent page and the repository on to the view", () => {
    const recent = { types: [], repositoryIds: [], events: [], nextCursor: null, rangeStartedAt: null };
    const view = boardViewModel({ model: model([]), account, csrfToken: "token", selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/activity")), recent });
    expect(view).toMatchObject({ view: "recent", recent });
    expect(board([], "https://conveyor.example.com/repositories/repo")).toMatchObject({ view: "setup", repositoryDialog: "repo" });
  });
});

describe("account and admin views", () => {
  const selection = (path: string) => boardSelectionFromUrl(new URL(`https://conveyor.example.com${path}`));

  test("reads each view and its parameter from the address", () => {
    expect(selection("/team")).toMatchObject({ view: "setup", agentId: null });
    expect(selection("/team/omid")).toMatchObject({ view: "setup", agentId: "omid" });
    expect(selection("/reports/repo?period=30d")).toMatchObject({ view: "reports", repositoryId: "repo" });
    // The Operator has no page: its addresses open its chat over the board, on the run they name.
    expect(selection("/operator")).toMatchObject({ view: "board", operatorChat: true, runId: null });
    expect(selection("/operator/runs/run-7")).toMatchObject({ view: "board", operatorChat: true, runId: "run-7" });
    expect(selection("/board")).toMatchObject({ view: "board", operatorChat: false });
    expect(selection("/status")).toMatchObject({ view: "status", dialog: null });
  });

  test("opens Settings and About over the board from their older addresses", () => {
    expect(selection("/profile")).toMatchObject({ view: "board", dialog: { kind: "settings", tab: "profile" } });
    expect(selection("/accounts")).toMatchObject({ view: "board", dialog: { kind: "settings", tab: "users" } });
    expect(selection("/settings/notifications")).toMatchObject({ view: "board", dialog: { kind: "settings", tab: "notifications" } });
    expect(selection("/about")).toMatchObject({ view: "board", dialog: { kind: "about" } });
    expect(selection("/board").dialog).toBeNull();
  });

  test("are dashboard addresses", () => {
    expect(dashboardPath("/team/omid")).toBe("/team/omid");
    expect(dashboardPath("/reports/repo")).toBe("/reports/repo");
    expect(dashboardPath("/operator/runs/run-7")).toBe("/operator/runs/run-7");
    expect(dashboardPath("/settings/notifications")).toBe("/settings/notifications");
    expect(dashboardPath("/status")).toBe("/status");
  });

  test("loads each view's own data from its endpoint", () => {
    expect(viewDataUrl(selection("/setup"), "")).toBe("/api/v1/views/setup");
    expect(viewDataUrl(selection("/team/omid"), "")).toBe("/api/v1/views/setup");
    expect(viewDataUrl(selection("/reports/repo"), "?period=30d")).toBe("/api/v1/views/reports?period=30d&repository=repo");
    expect(viewDataUrl(selection("/reports"), "")).toBe("/api/v1/views/reports");
    expect(viewDataUrl(selection("/reports"), "?period=7d&repository=api&repository=web")).toBe("/api/v1/views/reports?period=7d&repository=api&repository=web");
    expect(viewDataUrl(selection("/reports/repo"), "")).toBe("/api/v1/views/reports?repository=repo");
    expect(viewDataUrl(selection("/reports"), "?period=all")).toBe("/api/v1/views/reports?period=all");
    // AC-3.2: chosen dates and the figure a link opens reach the view-data request.
    expect(viewDataUrl(selection("/reports/repo"), "?from=2026-12-12&to=2026-12-26&figure=cause-stops&value=Deploy")).toBe("/api/v1/views/reports?from=2026-12-12&to=2026-12-26&figure=cause-stops&value=Deploy&repository=repo");
    expect(viewDataUrl(selection("/operator/runs/run-7"), "")).toBeNull();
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
    const team: never[] = [];
    const view = boardViewModel({ model: model([]), account, csrfToken: "token", selection: selection("/team"), viewData: { team } });
    expect(view).toMatchObject({ view: "setup", team });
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

