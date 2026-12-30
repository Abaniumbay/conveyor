// The dashboard application: loads the live model once, then redraws from the patches the server
// streams. Preact compares each new view with the last one, so only what changed touches the page.

import { render } from "preact";

import { DashboardBody, LiveDetailsContext, prepareDashboardRender, viewTitle, type LiveDetails } from "../render";
import type { StateCardLive } from "../state-card";
import { olderDoneSchema, type DashboardItem } from "../model";
import type { IssueCardViewModel, RecentActivityViewModel, SteeringEventViewModel, WorkerPageViewModel } from "../types";
import { afterRender, bindBoardBehaviour, captureReadingPosition, restoreReadingPosition, showConnection, view } from "./behaviour";
import { boardSelectionFromUrl, boardViewModel, childrenPerStation, itemState, itemTabOf, runningWorkerJobs, storyFilterOf, trackStations, selectedItem, viewDataUrl, workerStamp, type BoardSelection, type ViewData } from "./derive";
import { animateBoard } from "./motion";
import { ItemTabsLive, ItemTrack } from "./details";
import { LiveStore } from "./store";

const root = document.getElementById("app");
if (!root) throw new Error("the dashboard root is missing");

const store = new LiveStore({
  fetch: (input, init) => fetch(input, init),
  openStream: (url) => new EventSource(url),
  onSignedOut: () => {
    location.assign(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
  },
});

/** The open item's tabs, loaded from their endpoints and reloaded when the item changes. */
function liveDetails(issue: IssueCardViewModel): LiveDetails {
  const item = store.state?.model.items[issue.id];
  return {
    tabs: (id) => (
      <ItemTabsLive
        key={issue.id}
        id={id}
        issueId={issue.id}
        tab={view.tab}
        filter={view.storyFilter}
        revisions={{
          conversation: item?.conversation ?? null,
          journey: [issue.stage, issue.state, issue.stateChangedAt, store.state ? runningWorkerJobs(store.state.model, issue) : []],
          activity: [issue.activity, issue.working, issue.stateChangedAt],
        }}
        csrfToken={store.state?.csrfToken ?? ""}
        canReclassify={store.state?.account.role === "superuser"}
        phone={phoneLayout.matches}
      />
    ),
    track: itemTrack(issue, item),
    state: itemStateLive(issue),
    phone: phoneLayout.matches,
  };
}

/** At phone width the item page is one column of rows; the page is drawn again when the width crosses it. */
const phoneLayout = matchMedia("(max-width: 760px)");
phoneLayout.addEventListener("change", () => schedule());

/** The agent's open question for the item and the item's run, from the live model. */
function itemStateLive(issue: IssueCardViewModel): StateCardLive {
  const model = store.state?.model;
  const question = model ? Object.values(model.questions).find((candidate) => candidate.issueId === issue.id) : undefined;
  const run = model?.system.activeWork.runs.find((candidate) => candidate.issueId === issue.id);
  return { ...(question ? { question } : {}), ...(run ? { run } : {}) };
}

/** The open item's track along its own pipeline; none for an item the live model does not hold. */
function itemTrack(issue: IssueCardViewModel, item: DashboardItem | undefined) {
  const model = store.state?.model;
  const stages = model?.repositories[issue.repository]?.stages;
  if (!item || !model || !stages) return null;
  const stations = trackStations(item, stages);
  return <ItemTrack issueId={issue.id} stations={stations} children={childrenPerStation(issue.children, stations.length)} tone={itemState(item, Object.values(model.questions))} revision={[issue.stage, issue.state, issue.stateChangedAt]} />;
}

let frame: number | null = null;
let bound = false;
/** The address last drawn: a redraw of the same address keeps the reader's place, a new one starts at the top. */
let drawnAddress: string | null = null;

/** The Recent page for the address: loaded when Recent is shown, and again after changes arrive. */
const recent: { key: string | null; page: RecentActivityViewModel | null; timer: ReturnType<typeof setTimeout> | null; seq: number } = { key: null, page: null, timer: null, seq: -1 };

function loadRecent(key: string): void {
  recent.key = key;
  void fetch(`/api/v1/recent${key}`, { headers: { accept: "application/json" }, cache: "no-store" })
    .then(async (response) => {
      if (response.status === 401) return location.assign(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
      if (!response.ok || recent.key !== key) return;
      recent.page = await response.json() as RecentActivityViewModel;
      schedule();
    })
    .catch(() => { /* The feed shows its last page; the next change tries again. */ });
}

function syncRecent(view: string, seq: number): void {
  if (view !== "recent") {
    recent.key = null;
    recent.page = null;
    return;
  }
  const key = location.search;
  if (recent.key !== key) {
    recent.page = null;
    recent.seq = seq;
    loadRecent(key);
  } else if (seq !== recent.seq && recent.timer === null) {
    // A change can add an entry; read the page again once a burst has passed.
    recent.seq = seq;
    recent.timer = setTimeout(() => {
      recent.timer = null;
      if (recent.key !== null) loadRecent(recent.key);
    }, 1_000);
  }
}

/** What the shown view loaded for itself (Team, Reports, Operator, …), by the address it was loaded for. */
const viewData: { url: string | null; data: ViewData | null; failed: boolean; stale: boolean; request: number; stamp: string } = { url: null, data: null, failed: false, stale: false, request: 0, stamp: "" };

/** A worker's page is read again when the worker, or what it runs, changed; the page of another worker is never kept. */
function followWorker(url: string | null, live: { id: string | null; stamp: string }): void {
  if (url === null || url !== viewData.url) return;
  const shown = viewData.data?.workerPage?.worker.id;
  if (shown !== undefined && shown !== live.id) viewData.data = null;
  if (live.stamp !== viewData.stamp) viewData.stale = true;
}

function syncViewData(url: string | null, stamp = ""): void {
  if (url === viewData.url && !viewData.stale) return;
  const request = viewData.request + 1;
  viewData.request = request;
  viewData.stamp = stamp;
  // Reading the shown address again keeps its data on the page until the new data arrives.
  if (url !== viewData.url || viewData.failed) viewData.data = null;
  viewData.url = url;
  viewData.failed = false;
  viewData.stale = false;
  stopSteering();
  if (url === null) return;
  const failed = () => {
    if (viewData.request !== request) return;
    viewData.data = {};
    viewData.failed = true;
    schedule();
    setTimeout(() => {
      if (viewData.url !== url || !viewData.failed) return;
      viewData.stale = true;
      schedule();
    }, 5_000);
  };
  void fetch(url, { headers: { accept: "application/json" }, cache: "no-store" })
    .then(async (response) => {
      if (response.status === 401) return location.assign(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
      if (viewData.request !== request) return;
      const body: unknown = await response.json().catch(() => null);
      if (viewData.request !== request) return;
      if (!response.ok || !body || typeof body !== "object") return failed();
      viewData.data = url.startsWith("/api/v1/workers/") ? { workerPage: body as WorkerPageViewModel } : body as ViewData;
      followSteering();
      schedule();
    })
    .catch(failed);
}

/** Whether the shown view's own data is still loading or could not be loaded. */
function viewDataStatus(): "loading" | "failed" | null {
  if (viewData.url === null) return null;
  if (viewData.failed) return "failed";
  return viewData.data === null ? "loading" : null;
}

/** A running Operator run streams its conversation; it is appended as it arrives. */
let steeringSource: EventSource | null = null;

function stopSteering(): void {
  steeringSource?.close();
  steeringSource = null;
}

function followSteering(): void {
  const selected = viewData.data?.steering?.selected;
  if (!selected || selected.status !== "running" || steeringSource) return;
  const url = viewData.url;
  const last = selected.events.at(-1)?.sequence ?? 0;
  const source = new EventSource(`/steering/${encodeURIComponent(selected.id)}/events?after=${last}`);
  steeringSource = source;
  source.addEventListener("update", (message) => {
    const current = viewData.data?.steering?.selected;
    if (viewData.url !== url || !current) return;
    try {
      const event = JSON.parse(message.data) as SteeringEventViewModel;
      if (!Number.isSafeInteger(event.sequence) || current.events.some((existing) => existing.sequence === event.sequence)) return;
      viewData.data = { ...viewData.data, steering: { ...viewData.data!.steering!, selected: { ...current, events: [...current.events, event] } } };
      schedule();
    } catch { /* A malformed event is skipped. */ }
  });
  source.addEventListener("done", () => {
    stopSteering();
    // The finished run's status and final report come with a fresh read.
    if (viewData.url === url) {
      viewData.stale = true;
      setTimeout(schedule, 500);
    }
  });
}

/** Finished items matching the board's search or repositories, searched on the server among all of them. */
const doneSearch: { key: string | null; items: DashboardItem[] | null; timer: ReturnType<typeof setTimeout> | null } = { key: null, items: null, timer: null };

function syncDoneSearch(selection: BoardSelection): void {
  const q = selection.q.trim();
  const active = selection.view === "board" && (q !== "" || selection.repositoryIds.length > 0);
  const query = new URLSearchParams({ limit: String(selection.doneLimit) });
  if (q) query.set("q", q);
  for (const repository of selection.repositoryIds) query.append("repo", repository);
  const key = active ? `/api/v1/done?${query}` : null;
  if (key === doneSearch.key) return;
  doneSearch.key = key;
  if (doneSearch.timer !== null) clearTimeout(doneSearch.timer);
  doneSearch.timer = null;
  // The last matches stay until the new ones arrive, so the column does not flicker while typing.
  if (key === null) {
    doneSearch.items = null;
    return;
  }
  doneSearch.timer = setTimeout(() => {
    doneSearch.timer = null;
    void fetch(key, { headers: { accept: "application/json" }, cache: "no-store" })
      .then(async (response) => {
        if (response.status === 401) return location.assign(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
        if (!response.ok || doneSearch.key !== key) return;
        doneSearch.items = olderDoneSchema.parse(await response.json()).items;
        schedule();
      })
      .catch(() => { /* Done shows the matches among the items the browser holds. */ });
  }, 300);
}

/** An open item the live model does not hold (finished long ago), loaded on its own. */
const outside: { key: string | null; item: IssueCardViewModel | null } = { key: null, item: null };

function syncOutsideItem(selection: BoardSelection): void {
  const state = store.state;
  const issue = selection.issue;
  const held = state && selectedItem(selection, [...Object.values(state.model.items), ...state.olderDone]);
  const key = issue && !held ? `/api/v1/items/${encodeURIComponent(issue.repository)}/${issue.number}` : null;
  if (key === outside.key) return;
  outside.key = key;
  outside.item = null;
  if (key === null) return;
  void fetch(key, { headers: { accept: "application/json" }, cache: "no-store" })
    .then(async (response) => {
      if (response.status === 401) return location.assign(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
      if (!response.ok || outside.key !== key) return;
      outside.item = await response.json() as IssueCardViewModel;
      schedule();
    })
    .catch(() => { /* The board shows without the item; opening it again tries again. */ });
}

function draw(): void {
  frame = null;
  const state = store.state;
  if (!state) return;
  // Rows being dragged or saved are moved by hand; the board redraws once they settle.
  if (view.backlogBusy) return;
  const from: unknown = history.state?.from;
  const selection = boardSelectionFromUrl(new URL(location.href), typeof from === "string" ? from : null);
  syncRecent(selection.view, state.seq);
  const dataUrl = viewDataUrl(selection, location.search);
  const live = workerStamp(selection, state.model);
  followWorker(dataUrl, live);
  syncViewData(dataUrl, live.stamp);
  syncOutsideItem(selection);
  syncDoneSearch(selection);
  const model = boardViewModel({
    model: state.model,
    account: state.account,
    csrfToken: state.csrfToken,
    selection,
    olderDone: state.olderDone,
    recent: recent.page,
    viewData: viewData.data,
    status: state.status,
    viewStatus: viewDataStatus(),
    outsideItem: outside.item,
    doneMatches: doneSearch.items,
  });
  prepareDashboardRender(model);
  document.body.dataset.dashboardView = model.view;
  if (!model.selectedIssue) document.title = `${viewTitle(model)} · ${model.title}`;
  // The loading skeleton is the shell's own markup, not Preact's; it goes before the first draw.
  if (!bound) root!.replaceChildren();
  const address = location.pathname + location.search;
  const position = bound && address === drawnAddress ? captureReadingPosition(root!) : null;
  drawnAddress = address;
  render(<LiveDetailsContext.Provider value={liveDetails}><DashboardBody model={model} /></LiveDetailsContext.Provider>, root!);
  if (!bound) {
    bound = true;
    bindBoardBehaviour({ root: root!, store, redraw: schedule });
  }
  afterRender(root!, selection.agentId);
  if (position) restoreReadingPosition(root!, position);
  animateBoard(root!, model);
  showConnection(root!, state);
  // Page parts with their own scripts (browser push settings) bind to what was drawn.
  document.dispatchEvent(new CustomEvent("conveyor:dashboard-rendered"));
}

/** Many patches in one moment draw once, on the next frame. */
function schedule(): void {
  if (frame === null) frame = requestAnimationFrame(draw);
}

/** Done shows as many finished items as the address asks for, loading older ones when needed. */
function ensureDone(): void {
  const state = store.state;
  if (!state) return;
  const limit = boardSelectionFromUrl(new URL(location.href)).doneLimit;
  const live = Object.values(state.model.items).filter((item) => item.placement === "done").length;
  if (limit > live && limit > state.olderDone.length && state.olderDone.length + live < state.model.system.doneTotal) void store.loadDone(limit);
}

// A change the view made itself (an account added or removed) reads its data again.
window.addEventListener("conveyor:view-data-stale", () => { viewData.stale = true; });
// An item address can name the tab to open (`/issues/<repository>/<n>/journey`).
view.tab = itemTabOf(location.pathname);
view.storyFilter = storyFilterOf(location.pathname);
store.subscribe(schedule);
window.addEventListener("conveyor:done-limit", ensureDone);
window.addEventListener("popstate", schedule);
// A page that comes back (unlocked phone, restored tab, network again) checks its stream at once.
const checkStream = () => store.check();
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkStream(); });
for (const type of ["focus", "online", "pageshow"]) window.addEventListener(type, checkStream);
setInterval(checkStream, 5_000);
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/service-worker.js", { scope: "/" }).catch(() => {});
void store.start().then(ensureDone).catch(() => {
  root.querySelector("[data-app-skeleton]")?.setAttribute("data-failed", "true");
});
