// Builds the board's view model from the live model, in the browser.

import type { DashboardItem, DashboardModel } from "../model";
import type { AppDialog, DashboardAccountViewModel, DashboardViewModel, IssueCardViewModel, RecentActivityViewModel, StageColumnViewModel, SystemStatusViewModel } from "../types";

const WORKER_PATH = /^\/workers\/([a-z0-9-]{1,63})$/;

/** The dashboard's views. */
export type AppView = "board" | "recent" | "setup" | "repositories" | "repository"
  | "team" | "reports" | "status" | "worker";

/** The views whose own data is loaded from `/api/v1/views/<name>` when they are shown. */
export const VIEW_DATA: Partial<Record<AppView, string>> = {
  setup: "setup", team: "team", reports: "reports",
};

/** What a view loaded for itself, merged into the view model. */
export type ViewData = Partial<Pick<DashboardViewModel, "setup" | "team" | "report" | "steering" | "workerPage">>;

/** What the address bar selects. */
export interface BoardSelection {
  view: AppView;
  /** The repository a repository page shows. */
  repositoryId: string | null;
  /** The station the board shows alone (`?stage=`). */
  stageFilter: string | null;
  /** The agent whose profile is open on Team. */
  agentId: string | null;
  /** Whether the address opens the Operator chat (`/operator`, `/operator/runs/<run>`): it opens over the board. */
  operatorChat: boolean;
  /** The Operator run the address names, or null for the latest. */
  runId: string | null;
  /** The worker whose page is shown, by name. */
  workerName: string | null;
  /** The repository whose dialog the address opens (`/repositories/<id>`). */
  repositoryDialog: string | null;
  /** The dialog an older address opens over the board (`/profile`, `/about`, …). */
  dialog: AppDialog | null;
  repositoryIds: readonly string[];
  q: string;
  state: string | null;
  /** The item whose details are open, by repository and number. */
  issue: { repository: string; number: number } | null;
  /** How many finished items Done shows. */
  doneLimit: number;
}

export const DEFAULT_DONE_LIMIT = 20;

const ITEM_PATH = /^\/issues\/([^/]+)\/([1-9]\d*)(?:\/(delivery|conversation|journey|logs))?\/?$/;

/** The dashboard path a link points at, or null for an address the application does not show (login, files, …). */
export function dashboardPath(pathname: string): string | null {
  if (pathname === "/" || pathname === "/board") return pathname;
  if (["/activity", "/setup", "/repositories", "/team", "/reports", "/operator", "/accounts", "/profile", "/settings/notifications", "/about", "/status"].includes(pathname)) return pathname;
  if (/^\/(team|reports|operator\/runs|repositories)\/[^/]+$/.test(pathname) || ITEM_PATH.test(pathname) || WORKER_PATH.test(pathname)) return pathname;
  return null;
}

/** Whether a dashboard path opens an item's details. */
export function isItemPath(pathname: string): boolean {
  return ITEM_PATH.test(pathname);
}

const REPOSITORY_PATH = /^\/repositories\/([^/]+)\/?$/;

/** Whether the address opens a dialog over the current view: an item or a repository. */
export function isOverlayPath(pathname: string): boolean {
  return ITEM_PATH.test(pathname) || REPOSITORY_PATH.test(pathname);
}

/** The details tab an item address opens on: older links name it after the item (`/issues/<repository>/<n>/journey`). */
export function itemTabOf(pathname: string): "summary" | "delivery" | "conversation" | "journey" | "activity" {
  const tab = ITEM_PATH.exec(pathname)?.[3];
  return tab === "logs" ? "activity" : tab === "delivery" || tab === "conversation" || tab === "journey" ? tab : "summary";
}

type ViewRoute = { view: AppView; repositoryId: string | null; agentId: string | null; operatorChat: boolean; runId: string | null; workerName: string | null; dialog: AppDialog | null };

const decoded = (value: string | undefined): string | null => {
  try { return value === undefined ? null : decodeURIComponent(value); } catch { return null; }
};

function viewOf(pathname: string): ViewRoute {
  const path = pathname.replace(/\/+$/, "") || "/";
  const route = (view: AppView, extra: Partial<ViewRoute> = {}): ViewRoute => ({ view, repositoryId: null, agentId: null, operatorChat: false, runId: null, workerName: null, dialog: null, ...extra });
  const simple: Record<string, AppView> = {
    // Team and Repositories are panels of Setup; their old addresses open it.
    "/activity": "recent", "/setup": "setup", "/repositories": "setup",
    "/team": "setup", "/reports": "reports", "/status": "status",
  };
  const named = simple[path];
  if (named) return route(named);
  // Settings and About are dialogs; their older pages open them over the board.
  const dialogs: Record<string, AppDialog> = {
    "/settings/notifications": { kind: "settings", tab: "notifications" },
    "/profile": { kind: "settings", tab: "profile" },
    "/accounts": { kind: "settings", tab: "users" },
    "/about": { kind: "about" },
  };
  const dialog = dialogs[path];
  if (dialog) return route("board", { dialog });
  const repository = /^\/repositories\/([^/]+)$/.exec(path);
  if (repository) {
    const id = decoded(repository[1]);
    return id === null ? route("repositories") : route("repository", { repositoryId: id });
  }
  const agent = /^\/team\/([^/]+)$/.exec(path);
  if (agent) return route("setup", { agentId: decoded(agent[1]) });
  const report = /^\/reports\/([^/]+)$/.exec(path);
  if (report) return route("reports", { repositoryId: decoded(report[1]) });
  const worker = WORKER_PATH.exec(path);
  if (worker) return route("worker", { workerName: worker[1]! });
  const run = /^\/operator\/runs\/([A-Za-z0-9-]{1,100})$/.exec(path);
  if (run) return route("board", { operatorChat: true, runId: run[1]! });
  if (path === "/operator") return route("board", { operatorChat: true });
  return route("board");
}

/** The query that loads a view's own data, or null for a view that has none. */
export function viewDataUrl(selection: BoardSelection, search: string): string | null {
  if (selection.view === "worker") {
    if (!selection.workerName) return null;
    const before = new URLSearchParams(search).get("before");
    return `/api/v1/workers/${selection.workerName}${before ? `?before=${encodeURIComponent(before)}` : ""}`;
  }
  const name = VIEW_DATA[selection.view];
  if (!name) return null;
  const query = new URLSearchParams();
  if (selection.view === "reports") {
    const params = new URLSearchParams(search);
    for (const name of ["period", "from", "to", "figure", "value"]) {
      const value = params.get(name);
      if (value) query.set(name, value);
    }
    const chosen = new Set(params.getAll("repository").filter((id) => id.length > 0));
    if (selection.repositoryId) chosen.add(selection.repositoryId);
    for (const id of chosen) query.append("repository", id);
  }
  const text = query.toString();
  return `/api/v1/views/${name}${text ? `?${text}` : ""}`;
}

/** The page an item or repository dialog was opened over, when it is a dashboard page and not another dialog. */
function overlayBackground(background: string | null): string | null {
  return background !== null && dashboardPath(background) !== null && !isOverlayPath(background) ? background : null;
}

/**
 * Reads the selection from a dashboard URL (`/`, `/activity`, `/issues/<repository>/<number>`, …). An
 * item opens over the view it was opened from (`background`), or over the board; a repository
 * opened directly has Setup behind it, where repositories are listed.
 */
export function boardSelectionFromUrl(url: URL, background: string | null = null): BoardSelection {
  const issue = ITEM_PATH.exec(url.pathname);
  const repository = REPOSITORY_PATH.exec(url.pathname);
  const repositoryDialog = repository ? decoded(repository[1]) : null;
  const viewPath = issue || repository ? overlayBackground(background) ?? (repository ? "/setup" : url.pathname) : url.pathname;
  const doneLimit = Number(url.searchParams.get("doneLimit"));
  const stages = url.searchParams.getAll("stage");
  return {
    ...viewOf(viewPath),
    stageFilter: stages.length === 1 && stages[0]!.length > 0 && stages[0]!.length <= 200 ? stages[0]! : null,
    repositoryIds: [...new Set(url.searchParams.getAll("repo").filter((id) => id.length > 0 && id.length <= 200))],
    q: (url.searchParams.get("q") ?? "").slice(0, 200),
    state: url.searchParams.get("state"),
    issue: issue ? { repository: decodeURIComponent(issue[1]!), number: Number(issue[2]) } : null,
    repositoryDialog,
    doneLimit: Number.isSafeInteger(doneLimit) && doneLimit > 0 ? Math.min(doneLimit, 500) : DEFAULT_DONE_LIMIT,
  };
}

const byOrder = (left: DashboardItem, right: DashboardItem) => left.order - right.order;

/** The item's steps that run on workers now: its Journey is read again when one starts or ends. */
export function runningWorkerJobs(model: DashboardModel, { repository, number }: Pick<IssueCardViewModel, "repository" | "number">): string[] {
  return (model.system.workers ?? []).flatMap(({ jobs }) => jobs.filter((job) => job.repository === repository && job.issueNumber === number).map(({ id }) => id));
}

/** What the live model says of the worker whose page is shown: its identity and what it runs, so the page is read again when either changes. */
/** The coordinator's status and clock when its status is known, otherwise this machine's clock. */
function coordinatorClock(status: SystemStatusViewModel | null | undefined): { status: SystemStatusViewModel | null; now: string } {
  return { status: status ?? null, now: status?.at ?? new Date().toISOString() };
}

export function workerStamp(selection: Pick<BoardSelection, "view" | "workerName">, model: DashboardModel): { id: string | null; stamp: string } {
  if (selection.view !== "worker") return { id: null, stamp: "" };
  const worker = (model.system.workers ?? []).find(({ name }) => name === selection.workerName);
  return worker
    ? { id: worker.id, stamp: [worker.id, worker.presence, worker.leases, worker.load?.at ?? "", ...worker.jobs.map(({ id }) => id)].join("|") }
    : { id: null, stamp: "" };
}

/** The item the address opens, among the items the browser holds. */
export function selectedItem(selection: BoardSelection, items: readonly DashboardItem[]): DashboardItem | null {
  const issue = selection.issue;
  return issue ? items.find((item) => item.repository === issue.repository && item.number === issue.number) ?? null : null;
}

function card(item: DashboardItem, csrfToken: string): IssueCardViewModel {
  const { placement: _placement, column: _column, order: _order, needsYou: _needsYou, conversation: _conversation, ...rest } = item;
  return { ...rest, csrfToken };
}

/** The load status of the shown view, when that view loads data of its own. */
function viewStatusOf(selection: BoardSelection, status: "loading" | "failed" | null | undefined): Pick<DashboardViewModel, "viewStatus"> | Record<string, never> {
  return status && (VIEW_DATA[selection.view] || viewDataUrl(selection, "")) ? { viewStatus: status } : {};
}

/** The board for this account and selection. */
export function boardViewModel(input: {
  model: DashboardModel;
  account: DashboardAccountViewModel;
  csrfToken: string;
  selection: BoardSelection;
  /** Finished items loaded beyond the live model's most recent ones. */
  olderDone?: readonly DashboardItem[];
  /** The Recent page loaded for the address, when the Recent view is shown. */
  recent?: RecentActivityViewModel | null;
  /** The data the shown view loaded for itself. */
  viewData?: ViewData | null;
  /** The coordinator's own status, once read. */
  status?: SystemStatusViewModel | null;
  /** Whether the shown view's own data is still loading or could not be loaded. */
  viewStatus?: "loading" | "failed" | null;
  /** The open item when the live model does not hold it (finished long ago), loaded on its own. */
  outsideItem?: IssueCardViewModel | null;
  /** Older finished items that match the board's search or repositories, found among all of them. */
  doneMatches?: readonly DashboardItem[] | null;
  /** The running server's build, once read. */
  build?: DashboardViewModel["build"] | null;
}): DashboardViewModel {
  const { model, account, csrfToken, selection } = input;
  const items = Object.values(model.items);
  const cards = (list: DashboardItem[]) => list.sort(byOrder).map((item) => card(item, csrfToken));
  const stages = Object.values(model.stages).sort((left, right) => left.order - right.order);
  const columns: StageColumnViewModel[] = stages.map((stage) => {
    const issues = cards(items.filter((item) => item.placement === "stage" && item.column === stage.id));
    return {
      id: `stage:${stage.id}`,
      name: stage.name,
      description: stage.description,
      icon: stage.icon,
      actors: stage.actors,
      cost: stage.cost,
      totalIssues: issues.length,
      page: 1,
      totalPages: 1,
      issues,
    };
  });
  const backlog = cards(items.filter((item) => item.placement === "backlog"));
  const liveDone = items.filter((item) => item.placement === "done");
  const known = new Set(liveDone.map((item) => item.id));
  const loaded = [...liveDone, ...(input.olderDone ?? []).filter((item) => !known.has(item.id))].sort(byOrder);
  for (const item of loaded) known.add(item.id);
  // Matches are ordered among themselves; any the browser does not hold are older than all it does.
  const matches = [...(input.doneMatches ?? [])].filter((item) => !known.has(item.id)).sort(byOrder);
  const finished = [...loaded, ...matches].map((item) => card(item, csrfToken));
  const attention = cards(items.filter((item) => item.placement === "attention"));
  const selected = selectedItem(selection, [...items, ...(input.olderDone ?? [])]);
  const outside = !selected && selection.issue && input.outsideItem?.repository === selection.issue.repository && input.outsideItem.number === selection.issue.number
    ? { ...input.outsideItem, csrfToken }
    : null;
  return {
    title: model.system.title,
    project: model.system.project,
    totalUsage: model.system.totalUsage,
    harnessUsage: model.system.harnessUsage,
    ...(model.system.workers ? { workers: model.system.workers } : {}),
    ...coordinatorClock(input.status),
    draining: model.system.draining,
    updatedAt: model.system.updatedAt,
    revision: "",
    view: selection.view,
    repositoryId: selection.repositoryId,
    repositoryDialog: selection.repositoryDialog,
    boardFilters: { repositories: [...selection.repositoryIds], q: selection.q, state: selection.state, stage: selection.stageFilter },
    ...(selection.view === "recent" && input.recent ? { recent: input.recent } : {}),
    counts: { board: backlog.length + columns.reduce((total, column) => total + column.issues.length, 0), attention: attention.length },
    activeWork: model.system.activeWork,
    stages: columns,
    backlog,
    done: {
      id: "done",
      name: "Done",
      actors: [],
      cost: null,
      totalIssues: model.system.doneTotal,
      page: 1,
      totalPages: 1,
      issues: finished.slice(0, selection.doneLimit),
    },
    attention: { id: "attention", name: "Label problems", actors: [], cost: null, totalIssues: attention.length, page: 1, totalPages: 1, issues: attention },
    questions: Object.values(model.questions),
    ...(model.system.groups ? { groups: model.system.groups } : {}),
    needsYou: cards(items.filter((item) => item.needsYou)),
    systemWarnings: model.system.systemWarnings,
    repositories: Object.values(model.repositories),
    restrictedRepositories: Object.values(model.restrictedRepositories),
    steering: { ...model.system.steering, selected: null },
    selectedIssue: selected ? card(selected, csrfToken) : outside,
    csrfToken,
    account,
    ...(input.build ? { build: input.build } : {}),
    ...(input.viewData ?? {}),
    ...(input.viewData?.steering ? {} : { steering: { ...model.system.steering, selected: null } }),
    ...viewStatusOf(selection, input.viewStatus),
  };
}

/** The server status line, as the header shows it. */
export type ServerStatus = SystemStatusViewModel | null;

