// The dashboard application: loads the live model once, then redraws from the patches the server
// streams. Preact compares each new view with the last one, so only what changed touches the page.

import { render } from "preact";

import { DashboardBody, LiveDetailsContext, OperatorChat, prepareDashboardRender, viewTitle, type LiveDetails } from "../render";
import { olderDoneSchema, type DashboardItem } from "../model";
import { AboutDialog, SettingsDialog } from "../settings-dialog";
import type { AppDialog, DashboardAccountViewModel, DashboardViewModel, IssueCardViewModel, NotificationPreferencesViewModel, RecentActivityViewModel, SettingsTab, WorkerPageViewModel } from "../types";
import { afterRender, animateCardMoves, bindBoardBehaviour, captureCardPlaces, captureReadingPosition, restoreReadingPosition, showConnection, view } from "./behaviour";
import { boardSelectionFromUrl, boardViewModel, itemTabOf, runningWorkerJobs, selectedItem, viewDataUrl, workerStamp, type BoardSelection, type ViewData } from "./derive";
import { ActivityPanel, ConversationPanel, DescriptionPanel, JourneyPanel, StageUsagePanel, type JourneyStage } from "./details";
import { openOperatorChat, operatorChat, restoreOperatorChat, syncOperatorChat } from "./operator-chat";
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

/** The line's stages in order, for the journey's track. */
function journeyStages(): JourneyStage[] {
  return Object.values(store.state?.model.stages ?? {}).sort((left, right) => left.order - right.order).map(({ id, name, icon }) => ({ id, name, icon }));
}

/** The open item's tabs, loaded from their endpoints and reloaded when the item changes. */
function liveDetails(issue: IssueCardViewModel): LiveDetails {
  const item = store.state?.model.items[issue.id];
  return {
    tab: view.tab,
    description: <DescriptionPanel issueId={issue.id} active={view.tab === "summary"} revision={[issue.title, issue.labels]} />,
    usage: <StageUsagePanel issueId={issue.id} active={view.tab === "delivery"} revision={[issue.stage, issue.state, issue.stateChangedAt, issue.cost]} stages={journeyStages()} />,
    conversation: <ConversationPanel issueId={issue.id} active={view.tab === "conversation"} revision={item?.conversation ?? null} stages={journeyStages()} />,
    journey: <JourneyPanel issueId={issue.id} active={view.tab === "journey"} revision={[issue.stage, issue.state, issue.stateChangedAt, store.state ? runningWorkerJobs(store.state.model, issue) : []]} csrfToken={store.state?.csrfToken ?? ""} canReclassify={store.state?.account.role === "superuser"} stages={journeyStages()} />,
    activity: <ActivityPanel issueId={issue.id} active={view.tab === "activity"} revision={[issue.activity, issue.working, issue.stateChangedAt]} stages={journeyStages()} />,
  };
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
    // A changed filter keeps the entries on screen until the new ones arrive, with the choices just made,
    // so the menu stays open and nothing flashes.
    const params = new URLSearchParams(key);
    recent.page = recent.page && {
      ...recent.page,
      types: params.getAll("type") as RecentActivityViewModel["types"][number][],
      repositoryIds: params.getAll("repo"),
    };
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

/** Reads a JSON endpoint; a signed-out reader goes to sign in, any other failure gives null. */
async function readJson(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
  if (response.status === 401) {
    location.assign(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
    return null;
  }
  return response.ok ? response.json() : null;
}

/** The running server's build, read once for Status and About. */
let serverBuild: DashboardViewModel["build"] | null = null;
void readJson("/api/v1/views/about").then((body) => {
  serverBuild = (body as { build?: DashboardViewModel["build"] } | null)?.build ?? null;
  schedule();
}).catch(() => { /* Status and About show what they know without it. */ });

/** The dialog open over the page (Settings or About), and what Settings loaded for itself. */
const dialogs: { open: AppDialog | null; preferences: NotificationPreferencesViewModel | null; accounts: DashboardAccountViewModel[] | null } = { open: null, preferences: null, accounts: null };

function openDialog(dialog: AppDialog): void {
  const loading = dialogs.open?.kind !== "settings" && dialog.kind === "settings";
  dialogs.open = dialog;
  if (loading) loadSettings();
  schedule();
}

function loadSettings(): void {
  void readJson("/api/v1/views/notifications").then((body) => {
    dialogs.preferences = (body as { notifications?: NotificationPreferencesViewModel } | null)?.notifications ?? null;
    schedule();
  }).catch(() => {});
  if (store.state?.account.role !== "superuser") return;
  void readJson("/api/v1/views/accounts").then((body) => {
    dialogs.accounts = (body as { accounts?: DashboardAccountViewModel[] } | null)?.accounts ?? null;
    schedule();
  }).catch(() => {});
}

/** Shows the drawn dialog as a modal, once; closing it (Escape, the close button, the backdrop) forgets it. */
function syncDialogs(): void {
  const dialog = root!.querySelector<HTMLDialogElement>("dialog[data-app-dialog]");
  if (dialog && !dialog.open) {
    dialog.addEventListener("close", () => {
      if (dialogs.open?.kind !== dialog.dataset.appDialog) return;
      dialogs.open = null;
      schedule();
    }, { once: true });
    dialog.showModal();
  }
}

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const opener = target.closest<HTMLElement>("[data-open-dialog]");
  if (opener) {
    const [kind, tab] = (opener.dataset.openDialog ?? "").split(":");
    opener.closest("details")?.removeAttribute("open");
    openDialog(kind === "about" ? { kind: "about" } : { kind: "settings", tab: (tab as SettingsTab | undefined) ?? "notifications" });
    return;
  }
  const tab = target.closest<HTMLElement>("[data-settings-tab]");
  if (tab && dialogs.open?.kind === "settings") {
    dialogs.open = { kind: "settings", tab: tab.dataset.settingsTab as SettingsTab };
    schedule();
    return;
  }
  // A close or Cancel button closes the dialog it is in (Settings, About, or a small dialog over Settings);
  // a click on the backdrop around a dialog's box closes that dialog.
  const closer = target.closest("[data-dialog-close]")?.closest("dialog");
  if (closer) closer.close();
  else if (target instanceof HTMLDialogElement && target.matches("dialog[data-app-dialog], dialog.form-dialog")) target.close();
});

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

/**
 * The selection of the current address. The older pages of Settings and About open their dialog over
 * the board, and so do the Operator's addresses (older links, a form sent without the application) its chat.
 */
function currentSelection(): BoardSelection {
  const from: unknown = history.state?.from;
  const selection = boardSelectionFromUrl(new URL(location.href), typeof from === "string" ? from : null);
  if (selection.dialog) openDialog(selection.dialog);
  else if (selection.operatorChat) openOperatorChat(selection.runId);
  else return selection;
  history.replaceState(history.state, "", "/board");
  return currentSelection();
}

/** Whether the Operator chat's run could not be read, is still being read, or is shown. */
function operatorChatStatus(): "failed" | "loading" | null {
  if (operatorChat.failed) return "failed";
  return operatorChat.steering === null ? "loading" : null;
}

function draw(): void {
  frame = null;
  const state = store.state;
  if (!state) return;
  // Rows being dragged or saved are moved by hand; the board redraws once they settle.
  if (view.backlogBusy) return;
  const selection = currentSelection();
  const operator = state.model.system.steering;
  syncOperatorChat(operator.recent.map((run) => `${run.id}:${run.status}`).join(","), schedule);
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
    build: serverBuild,
  });
  prepareDashboardRender(model);
  document.body.dataset.dashboardView = model.view;
  if (!model.selectedIssue) document.title = `${viewTitle(model)} · ${model.title}`;
  // The loading skeleton is the shell's own markup, not Preact's; it goes before the first draw.
  if (!bound) root!.replaceChildren();
  // An agent's profile opens over Setup, so opening and closing it keeps the reader's place there.
  const address = (location.pathname + location.search).replace(/^\/team(?:\/[^?]*)?/, "/setup");
  const position = bound && address === drawnAddress ? captureReadingPosition(root!) : null;
  const places = position ? captureCardPlaces(root!) : null;
  drawnAddress = address;
  const chatStatus = operatorChatStatus();
  render(<>
    <LiveDetailsContext.Provider value={liveDetails}><DashboardBody model={model} /></LiveDetailsContext.Provider>
    <OperatorChat summary={model.steering} open={operatorChat.open} steering={operatorChat.steering} status={chatStatus} canSend={state.account.role === "superuser"} csrfToken={state.csrfToken} />
    <SettingsDialog dialog={dialogs.open} account={state.account} csrfToken={state.csrfToken} preferences={dialogs.preferences} accounts={dialogs.accounts} />
    <AboutDialog dialog={dialogs.open} build={serverBuild ?? null} />
  </>, root!);
  syncDialogs();
  followChat();
  if (!bound) {
    bound = true;
    bindBoardBehaviour({ root: root!, store, redraw: schedule });
  }
  afterRender(root!, selection.agentId);
  if (position) restoreReadingPosition(root!, position);
  // After the reading position, which would otherwise undo the scroll to a linked part.
  followHash();
  if (places) animateCardMoves(root!, places);
  showConnection(root!, state);
  // Page parts with their own scripts (browser push settings) bind to what was drawn.
  document.dispatchEvent(new CustomEvent("conveyor:dashboard-rendered"));
}

/** The address whose `#part` was last brought into view: a view that loads its data shows the part once it is drawn. */
let hashShown = "";

function followHash(): void {
  const target = location.hash.length > 1 ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
  const address = location.pathname + location.search + location.hash;
  if (!target || hashShown === address) return;
  hashShown = address;
  if (target instanceof HTMLDetailsElement) target.open = true;
  target.scrollIntoView({ block: "start" });
}

/** The conversation last drawn in the Operator chat, so a new message or another run scrolls to the newest message. */
let chatShown = "";

function followChat(): void {
  const events = root!.querySelector("#steering-events");
  const selected = operatorChat.open ? operatorChat.steering?.selected : null;
  const shown = selected ? `${selected.id}:${selected.events.length}:${selected.status}` : "";
  if (shown !== chatShown && events) events.scrollTop = events.scrollHeight;
  chatShown = shown;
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

// A new avatar shows at once everywhere the signed-in account is drawn.
window.addEventListener("conveyor:avatar", (event) => {
  const avatar = event instanceof CustomEvent && typeof event.detail === "string" ? event.detail : null;
  if (!avatar || !store.state) return;
  store.state.account = { ...store.state.account, avatar };
  if (dialogs.accounts) dialogs.accounts = dialogs.accounts.map((account) => account.id === store.state?.account.id ? { ...account, avatar } : account);
  schedule();
});

// A change the view made itself (an account added or removed) reads its data again.
window.addEventListener("conveyor:view-data-stale", () => {
  viewData.stale = true;
  if (dialogs.open?.kind === "settings") loadSettings();
});
// An item address can name the tab to open (`/issues/<repository>/<n>/journey`).
view.tab = itemTabOf(location.pathname);
restoreOperatorChat();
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
