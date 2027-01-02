// The board's interactions in the browser application. The shared components render plain markup
// with data attributes; these handlers act on it through event delegation and re-apply the
// reader's own choices (folds, filters, tracing) after every redraw. Actions are sent as commands;
// the board changes when their patches arrive, never by reloading anything.

import { updateQuotaWindow, quotaCountdown } from "../../usage/quota-time";
import type { DetailTab } from "../render";
import { dashboardPath, isItemPath, isOverlayPath, itemTabOf } from "./derive";
import { formatAgo, formatClock, formatDateTime, formatSince, formatUntil } from "./format";
import { closeOperatorChat, openOperatorChat, operatorChat } from "./operator-chat";
import type { LiveState, LiveStore } from "./store";

/** The reader's view state that lives outside the URL. */
export const view = {
  tab: "summary" as DetailTab,
  trace: null as string | null,
  /** A drag or a save is moving backlog rows; redraws wait for it. */
  backlogBusy: false,
};

const detailTab = (value: string | null): DetailTab =>
  value === "delivery" || value === "conversation" || value === "journey" || value === "activity" ? value : "summary";

const FOLDED_ROWS_KEY = "conveyor-folded-rows";
const foldedRows = new Set<string>();
try {
  const stored: unknown = JSON.parse(localStorage.getItem(FOLDED_ROWS_KEY) ?? "[]");
  if (Array.isArray(stored)) for (const id of stored) if (typeof id === "string") foldedRows.add(id);
} catch {
  // Storage can be unavailable (private windows); folds then last for the page.
}

const element = <T extends Element>(target: EventTarget | null, selector: string, type: new () => T): T | null => {
  if (!(target instanceof Element)) return null;
  const found = target.closest(selector);
  return found instanceof type ? found : null;
};

// ---------------------------------------------------------------------------------------------
// Re-applied after every redraw.

function localizeTimes(root: ParentNode): void {
  for (const time of root.querySelectorAll("time[datetime]:not([data-relative-time]):not([data-local-clock]):not([data-ago]):not([data-until])")) {
    time.textContent = formatDateTime(time.getAttribute("datetime"));
  }
  for (const time of root.querySelectorAll("time[data-local-clock][datetime]")) time.textContent = formatClock(time.getAttribute("datetime"));
  for (const time of root.querySelectorAll("time[data-ago][datetime]")) time.textContent = formatAgo((Date.now() - Date.parse(time.getAttribute("datetime") ?? "")) / 1000);
  for (const time of root.querySelectorAll("time[data-until][datetime]")) time.textContent = formatUntil((Date.parse(time.getAttribute("datetime") ?? "") - Date.now()) / 1000);
  updateRelativeTimes(root);
}

/** Times since a change, to the second; they tick every second. */
function updateRelativeTimes(root: ParentNode): void {
  for (const time of root.querySelectorAll("time[data-relative-time][datetime]")) {
    const changedAt = new Date(time.getAttribute("datetime") ?? "").getTime();
    if (!Number.isNaN(changedAt)) time.textContent = formatSince((Date.now() - changedAt) / 1000);
  }
  updateCardTimes(root);
}

/** A card's time: its stage seconds, plus the time since the moment they count from when the item is active; fixed without one. */
function updateCardTimes(root: ParentNode): void {
  for (const time of root.querySelectorAll("time[data-card-time]")) {
    const seconds = Number(time.getAttribute("data-seconds"));
    if (!Number.isFinite(seconds)) continue;
    const since = time.getAttribute("datetime");
    const startedAt = since === null ? Number.NaN : Date.parse(since);
    time.textContent = formatSince(Number.isNaN(startedAt) ? seconds : seconds + Math.max(0, (Date.now() - startedAt) / 1000));
  }
}

function updateQuotaCountdowns(root: ParentNode): void {
  for (const quotaWindow of root.querySelectorAll("[data-quota-window]")) {
    if (quotaWindow instanceof HTMLElement) updateQuotaWindow(quotaWindow, quotaCountdown);
  }
}

function selectedTheme(): "system" | "light" | "dark" {
  const theme = document.documentElement.dataset.theme;
  return theme === "light" || theme === "dark" ? theme : "system";
}

function syncThemeControls(root: ParentNode): void {
  const selected = selectedTheme();
  for (const control of root.querySelectorAll("[data-theme-control]")) {
    const label = control.querySelector("[data-theme-label]");
    if (label) label.textContent = selected.charAt(0).toUpperCase() + selected.slice(1);
    for (const button of control.querySelectorAll("[data-theme-choice]")) {
      button.setAttribute("aria-pressed", button.getAttribute("data-theme-choice") === selected ? "true" : "false");
    }
  }
}

function setRowFolded(button: Element, folded: boolean): void {
  const cells = document.getElementById(button.getAttribute("aria-controls") ?? "");
  const rowBody = cells?.closest(".row-body");
  rowBody?.toggleAttribute("data-folded", folded);
  if (cells instanceof HTMLElement) cells.inert = folded;
  button.setAttribute("aria-expanded", folded ? "false" : "true");
  button.setAttribute("aria-label", `${folded ? "Unfold" : "Fold"} ${button.getAttribute("data-fold-label") ?? "this row"}`);
}

function applyRowFolds(root: ParentNode): void {
  for (const button of root.querySelectorAll("[data-row-fold]")) setRowFolded(button, foldedRows.has(button.getAttribute("data-row-fold") ?? ""));
}

const narrow = () => window.matchMedia("(max-width: 760px)").matches;
/** The board's fold panels; each remembers the reader's choice in the browser. */
const FOLD_SECTIONS = {
  filters: { dataset: "filters", storage: "conveyor-filters", body: "[data-board-filters] .fold-body" },
} as const;
type FoldSection = keyof typeof FOLD_SECTIONS;

function foldSectionOpen(name: FoldSection): boolean {
  const choice = document.documentElement.dataset[FOLD_SECTIONS[name].dataset];
  if (choice === "open" || choice === "closed") return choice === "open";
  // The filters start folded on a phone.
  return !narrow();
}

/** The reader's choice for each fold panel outside the board's own sections, remembered in the browser. */
const foldPanelChoice = new Map<string, boolean>();

function foldPanelOpen(panel: Element): boolean {
  const name = panel.getAttribute("data-fold-panel") ?? "";
  if (!foldPanelChoice.has(name)) {
    let stored: string | null = null;
    try { stored = localStorage.getItem(`conveyor-fold:${name}`); } catch { /* Kept for the page. */ }
    if (stored === "open" || stored === "closed") foldPanelChoice.set(name, stored === "open");
  }
  return foldPanelChoice.get(name) ?? panel.getAttribute("data-fold-default") !== "closed";
}

/** Draws every fold panel as the reader left it; the board's own sections have their rules above. */
function applyFoldPanels(root: ParentNode): void {
  for (const panel of root.querySelectorAll("[data-fold-panel]")) {
    const name = panel.getAttribute("data-fold-panel") ?? "";
    if (name in FOLD_SECTIONS) continue;
    const open = foldPanelOpen(panel);
    panel.querySelector(`[data-fold-toggle="${CSS.escape(name)}"]`)?.setAttribute("aria-expanded", open ? "true" : "false");
    const body = panel.querySelector(":scope > .fold-body");
    if (body instanceof HTMLElement) body.inert = !open;
  }
}

function applyFoldSections(root: ParentNode): void {
  for (const name of Object.keys(FOLD_SECTIONS) as FoldSection[]) {
    const open = foldSectionOpen(name);
    root.querySelector(`[data-fold-toggle="${name}"]`)?.setAttribute("aria-expanded", open ? "true" : "false");
    const body = root.querySelector(FOLD_SECTIONS[name].body);
    if (body instanceof HTMLElement) body.inert = !open;
  }
}

const FILTER_STATES = new Set(["working", "waiting", "attention"]);
/** What a click may land on without letting go of the station chosen on the line. */
const STAGE_KEEPERS = "a, button, input, select, textarea, summary, label, dialog, [data-filter-card], [data-board-filters], .dashboard-header, .line-tip";

interface BoardFilters { repositories: string[]; q: string; state: string | null; stage: string | null }

function filtersFromUrl(): BoardFilters {
  const params = new URLSearchParams(location.search);
  const states = params.getAll("state");
  return {
    repositories: [...new Set(params.getAll("repo").filter(Boolean))],
    q: params.getAll("q").length === 1 ? params.get("q") ?? "" : "",
    state: states.length === 1 && FILTER_STATES.has(states[0]!) ? states[0]! : null,
    stage: params.getAll("stage").length === 1 ? params.get("stage") || null : null,
  };
}

const stationForCard = (card: Element): string | null =>
  card.getAttribute("data-board-station") ?? card.closest("[data-board-filter-station]")?.getAttribute("data-board-filter-station") ?? null;

function applyBoardFilters(root: ParentNode): void {
  const filter = root.querySelector("[data-board-filters]");
  const board = root.querySelector<HTMLElement>(".board");
  if (!filter || !board) return;
  filter.setAttribute("data-enhanced", "true");
  const values = filtersFromUrl();
  const repositories = new Set(values.repositories);
  const words = values.q.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  // A stage chosen on the line or in the Stage filter shows that station alone; it does not change the line's counts.
  const stations = new Set([...root.querySelectorAll("[data-line-stage]")].map((station) => station.getAttribute("data-line-stage")));
  const stage = values.stage !== null && stations.has(values.stage) ? values.stage : null;
  const cards = [...board.querySelectorAll<HTMLElement>("[data-filter-card]")];
  const matches = (card: Element) =>
    (repositories.size === 0 || repositories.has(card.getAttribute("data-board-repository") ?? "")) &&
    words.every((word) => (card.getAttribute("data-board-search") ?? "").includes(word)) &&
    (values.state === null || card.getAttribute("data-board-state") === values.state) &&
    !(values.state !== null && stationForCard(card) === "done");
  for (const card of cards) {
    // A parent's header stays with its children whichever station they are in.
    const visible = matches(card) && (stage === null || card.matches(".family-head") || stationForCard(card) === stage);
    card.hidden = !visible;
    const item = card.closest("li");
    if (item) item.hidden = !visible;
  }
  if (stage === null) delete board.dataset.stageFocus;
  else board.dataset.stageFocus = stage;
  for (const element of board.querySelectorAll<HTMLElement>(".board-column, .board-head > .stage, .board-cell")) {
    element.toggleAttribute("data-stage-away", stage !== null && element.getAttribute("data-board-filter-station") !== stage);
  }
  for (const row of board.querySelectorAll<HTMLElement>("[data-family-row]")) {
    const head = row.querySelector<HTMLElement>(".family-head");
    const children = [...row.querySelectorAll<HTMLElement>(".board-cell [data-filter-card]")];
    const childShown = children.some((card) => !card.hidden);
    row.hidden = stage !== null ? !childShown : !childShown && (head === null || head.hidden);
  }
  const openCards = cards.filter((card) => stationForCard(card) !== "done");
  const counted = openCards.filter(matches);
  const shown = openCards.filter((card) => !card.hidden);
  const doneCards = cards.filter((card) => stationForCard(card) === "done");
  const byStation = new Map<string, number>();
  for (const card of counted) {
    const station = stationForCard(card) ?? "";
    byStation.set(station, (byStation.get(station) ?? 0) + 1);
  }
  const narrowed = values.repositories.length > 0 || words.length > 0 || values.state !== null;
  // Done holds the most recent finished items; a filter counts the ones loaded.
  const doneShown = values.state ? 0 : doneCards.filter(matches).length;
  for (const count of root.querySelectorAll("[data-board-station-count], [data-board-line-count]")) {
    const station = count.getAttribute("data-board-station-count") ?? count.getAttribute("data-board-line-count");
    const total = Number(count.getAttribute("data-board-total") ?? 0);
    const value = station === "done" ? doneShown : byStation.get(station ?? "") ?? 0;
    count.textContent = narrowed ? `${value} of ${total}` : String(total);
    if (count.hasAttribute("data-board-station-count")) count.setAttribute("aria-label", `${narrowed ? `${value} of ${total}` : total} issues`);
  }
  for (const station of root.querySelectorAll("[data-line-stage]")) {
    station.setAttribute("aria-pressed", station.getAttribute("data-line-stage") === stage ? "true" : "false");
  }
  for (const input of filter.querySelectorAll<HTMLInputElement>("[data-filter-repository]")) input.checked = repositories.has(input.value);
  // A card's repository badge is lit while the board shows its repository, and says what a click does.
  for (const badge of board.querySelectorAll<HTMLElement>(".repository-badge")) {
    const repository = badge.closest("[data-board-repository]")?.getAttribute("data-board-repository") ?? "";
    const chosen = repositories.has(repository);
    badge.toggleAttribute("data-filter-chosen", chosen);
    badge.title = chosen ? `Show every repository again (${repository} is chosen)` : `Show only ${repository}`;
  }
  const repositoryLabel = filter.querySelector("[data-filter-repositories-label]");
  if (repositoryLabel) repositoryLabel.textContent = values.repositories.length === 0 ? "All" : values.repositories.length === 1 ? values.repositories[0]! : `${values.repositories.length} chosen`;
  const stateSelect = filter.querySelector("[data-filter-state-select]");
  if (stateSelect instanceof HTMLSelectElement) stateSelect.value = values.state ?? "";
  const stageSelect = filter.querySelector("[data-filter-stage-select]");
  if (stageSelect instanceof HTMLSelectElement) stageSelect.value = stage ?? "";
  const search = filter.querySelector("[data-filter-search]");
  if (search instanceof HTMLInputElement && document.activeElement !== search) search.value = values.q;
  const optionText = (select: Element | null) => select instanceof HTMLSelectElement ? select.selectedOptions[0]?.textContent?.replace(/\s*\(\d+\)$/, "") ?? "" : "";
  const labels = [
    ...values.repositories,
    ...(words.length > 0 ? [`“${values.q.trim()}”`] : []),
    ...(values.state ? [optionText(stateSelect)] : []),
    ...(stage ? [optionText(stageSelect)] : []),
  ];
  const summary = filter.querySelector("[data-filter-summary]");
  if (summary) summary.textContent = labels.length > 0 ? `Showing ${shown.length} of ${openCards.length} active board items` : "";
  const sticky = root.querySelector("[data-sticky-filter-summary]");
  if (sticky instanceof HTMLElement) {
    const text = `Filters: ${labels.join(", ")}`;
    sticky.hidden = labels.length === 0;
    sticky.dataset.filterCount = String(labels.length);
    sticky.textContent = text;
    sticky.setAttribute("title", text);
  }
  const clear = filter.querySelector("[data-filter-clear]");
  if (clear instanceof HTMLElement) clear.hidden = labels.length === 0;
}

/** Escape with no dialog open ends a trace, or else lets go of the station chosen on the line (but not while typing or choosing). */
// The card hover card. A card keeps its own hidden; one floating copy in the page body shows it, so
// the board's scrolling cannot clip it, and every redraw fills it again from the card, so it stays
// open while the item changes under the pointer.
let tipCardId: string | null = null;

function hideCardTip(): void {
  tipCardId = null;
  document.getElementById("card-tip-float")?.remove();
}

function placeCardTip(tip: HTMLElement, card: Element): void {
  const box = card.getBoundingClientRect();
  const gap = 10;
  const width = tip.offsetWidth;
  const left = box.right + gap + width <= window.innerWidth - 8 ? box.right + gap : box.left - gap - width >= 8 ? box.left - gap - width : Math.max(8, window.innerWidth - width - 8);
  const top = Math.min(Math.max(8, box.top), Math.max(8, window.innerHeight - tip.offsetHeight - 8));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function refreshCardTip(root: ParentNode): void {
  if (tipCardId === null) return;
  const card = root.querySelector(`article[data-issue-id="${CSS.escape(tipCardId)}"]`);
  const source = card?.querySelector("[data-card-tip]");
  if (!card || !(source instanceof HTMLElement)) return hideCardTip();
  let tip = document.getElementById("card-tip-float");
  if (!tip) {
    tip = document.createElement("div");
    tip.id = "card-tip-float";
    tip.className = "card-tip-float";
    tip.setAttribute("aria-hidden", "true");
    document.body.append(tip);
  }
  const copy = source.cloneNode(true);
  if (copy instanceof HTMLElement) copy.hidden = false;
  tip.replaceChildren(copy);
  placeCardTip(tip, card);
}

function bindCardTips(root: HTMLElement): void {
  root.addEventListener("pointerover", (event) => {
    if (event.pointerType !== "mouse") return;
    const card = element(event.target, "article.issue[data-filter-card]", HTMLElement);
    const id = card?.getAttribute("data-issue-id") ?? null;
    if (id === null || id === tipCardId) return;
    tipCardId = id;
    refreshCardTip(root);
  });
  root.addEventListener("pointerout", (event) => {
    const card = element(event.target, "article.issue[data-filter-card]", HTMLElement);
    if (card && !(event.relatedTarget instanceof Node && card.contains(event.relatedTarget))) hideCardTip();
  });
  root.addEventListener("click", hideCardTip);
  // A scroll moves the card under the pointer; the hover card follows it.
  window.addEventListener("scroll", () => refreshCardTip(root), { capture: true, passive: true });
}

function letGoOnEscape(root: ParentNode, target: EventTarget | null, redraw: () => void): void {
  if (view.trace !== null) {
    view.trace = null;
    applyTrace(root);
  } else if (filtersFromUrl().stage !== null && !(target instanceof Element && target.closest("input, select, textarea"))) {
    writeBoardFilters(root, { ...filtersFromUrl(), stage: null }, redraw);
  }
}

/** Writes the Activity page's chosen kinds and repositories to the address; the page loads the entries for it. */
function writeActivityFilters(root: ParentNode, redraw: () => void): void {
  const search = new URLSearchParams();
  for (const input of root.querySelectorAll<HTMLInputElement>("[data-activity-type]:checked")) search.append("type", input.value);
  for (const input of root.querySelectorAll<HTMLInputElement>("[data-activity-repository]:checked")) search.append("repo", input.value);
  const query = search.toString();
  history.replaceState(history.state, "", query ? `/activity?${query}` : "/activity");
  redraw();
}

/**
 * A change in the Reports filters: a repository or a period loads the page for it at once (the form's
 * fields become the address); a date only gives up the period, and the dates load with their button.
 */
function changeReportFilter(form: HTMLFormElement, input: HTMLInputElement): void {
  if (input.matches("[data-report-date]")) {
    for (const period of form.querySelectorAll<HTMLInputElement>("[data-report-period]")) period.checked = false;
    return;
  }
  if (input.matches("[data-report-period]")) {
    for (const date of form.querySelectorAll<HTMLInputElement>("[data-report-date]")) date.value = "";
  }
  form.requestSubmit();
}

/** Writes the filters to the address and applies them at once; the redraw then brings the rest (Done matches, counts). */
function writeBoardFilters(root: ParentNode, next: BoardFilters, redraw: () => void): void {
  const target = new URL(location.href);
  for (const key of ["repo", "q", "state", "stage"]) target.searchParams.delete(key);
  for (const repository of new Set(next.repositories.filter(Boolean))) target.searchParams.append("repo", repository);
  if (next.q) target.searchParams.set("q", next.q);
  if (next.state && FILTER_STATES.has(next.state)) target.searchParams.set("state", next.state);
  if (next.stage) target.searchParams.set("stage", next.stage);
  history.replaceState(history.state, "", target.pathname + target.search + target.hash);
  applyBoardFilters(root);
  redraw();
}

function applyTrace(root: ParentNode): void {
  type Node = { element: Element; waits: string[]; parts: string[] };
  const nodes = new Map<string, Node>();
  for (const element of root.querySelectorAll(".board article.issue[data-issue-id], .board [data-family-row]")) {
    const id = element.getAttribute("data-family-row") ?? element.getAttribute("data-issue-id");
    const ids = (name: string) => (element.getAttribute(name) ?? "").split(" ").filter(Boolean);
    if (id && !nodes.has(id)) nodes.set(id, { element, waits: ids("data-waits"), parts: ids("data-parts") });
  }
  if (view.trace !== null && !nodes.has(view.trace)) view.trace = null;
  const focus = view.trace;
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  if (focus !== null) {
    const dependents = new Map<string, string[]>();
    for (const [id, node] of nodes) for (const wait of [...node.waits, ...node.parts]) dependents.set(wait, [...(dependents.get(wait) ?? []), id]);
    const walk = (next: (id: string) => string[], seen: Set<string>) => {
      const stack = [...next(focus)];
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (id === focus || seen.has(id) || !nodes.has(id)) continue;
        seen.add(id);
        stack.push(...next(id));
      }
    };
    walk((id) => { const node = nodes.get(id); return node ? [...node.waits, ...node.parts] : []; }, upstream);
    walk((id) => dependents.get(id) ?? [], downstream);
  }
  document.body.classList.toggle("tracing", focus !== null);
  for (const [id, node] of nodes) {
    const role = focus === null ? null : id === focus ? "focus" : upstream.has(id) ? "up" : downstream.has(id) ? "down" : null;
    const holder = node.element.matches("[data-family-row]") ? node.element.querySelector(".family-head") : node.element.querySelector(".issue-kicker");
    let tag = holder?.querySelector(":scope > .trace-role") ?? null;
    if (!role) {
      node.element.removeAttribute("data-trace-role");
      tag?.remove();
      continue;
    }
    node.element.setAttribute("data-trace-role", role);
    if (!tag && holder) {
      tag = document.createElement("span");
      holder.append(tag);
    }
    if (tag) {
      tag.className = `trace-role trace-role--${role}`;
      tag.textContent = role === "focus" ? "Traced" : role === "up" ? "Holding it up" : "Waiting on it";
    }
  }
  for (const chip of root.querySelectorAll("[data-trace]")) chip.setAttribute("aria-pressed", focus !== null && chip.getAttribute("data-trace") === focus ? "true" : "false");
  // A trace opens the folded rows its chain runs through; once it clears, they fold again.
  applyRowFolds(root);
  if (focus !== null) {
    for (const button of root.querySelectorAll("[data-row-fold]")) {
      if (button.closest(".board-row")?.querySelector("[data-trace-role]")) setRowFolded(button, false);
    }
  }
  const banner = root.querySelector("[data-trace-banner]");
  if (!(banner instanceof HTMLElement)) return;
  banner.hidden = focus === null;
  const text = banner.querySelector("[data-trace-text]");
  const focusNode = focus === null ? undefined : nodes.get(focus);
  if (!text || focus === null || !focusNode) return;
  const numbers = (ids: Iterable<string>) => [...ids].map((id) => Number(nodes.get(id)?.element.getAttribute("data-number")) || 0).sort((a, b) => a - b).map((number) => `#${number}`).join(", ");
  const directDown = [...nodes].filter(([, node]) => node.waits.includes(focus)).map(([id]) => id);
  const directUp = [...focusNode.waits, ...focusNode.parts].filter((id) => nodes.has(id));
  const state = (focusNode.element.getAttribute("data-state-word") ?? "").toLowerCase();
  const held = directDown.length === 0 ? "" : `${directDown.length} ${directDown.length === 1 ? "waits on it" : "wait on it"} directly (${numbers(directDown)})${downstream.size > directDown.length ? `, ${downstream.size} in all` : ""}`;
  const holding = directUp.length === 0 ? "It waits on nothing." : `It waits on ${numbers(directUp)}${upstream.size > directUp.length ? `, ${upstream.size} in all.` : "."}`;
  text.textContent = `#${focusNode.element.getAttribute("data-number") ?? ""}${state ? ` (${state})` : ""}: ${held ? `${held}. ` : "Nothing waits on it. "}${holding}`;
}

function syncStickyHeight(root: ParentNode): void {
  const dashboard = root.querySelector("main.dashboard");
  const sticky = dashboard?.querySelector(".dashboard-sticky");
  if (dashboard instanceof HTMLElement && sticky instanceof HTMLElement) {
    dashboard.style.setProperty("--dashboard-sticky-height", `${sticky.getBoundingClientRect().height}px`);
  }
}

/** Applies a theme button's choice, remembers it and closes the theme control. */
function chooseTheme(root: ParentNode, theme: HTMLElement): void {
  const choice = theme.getAttribute("data-theme-choice");
  if (choice !== "system" && choice !== "light" && choice !== "dark") return;
  if (choice === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
  try { localStorage.setItem("conveyor-theme", choice); } catch { /* Kept for the page. */ }
  syncThemeControls(root);
  const control = theme.closest("[data-theme-control]");
  if (control instanceof HTMLDetailsElement) control.open = false;
}

/** The connection and server status in the header, from the live state. */
export function showConnection(root: ParentNode, state: LiveState): void {
  const status = root.querySelector("[data-server-status]");
  if (!(status instanceof HTMLElement)) return;
  const live = state.connection === "live";
  const label = state.connection === "signed-out" ? "Signed out" : live ? "Connected to the server" : "Reconnecting to the server";
  status.dataset.connected = live ? "true" : "false";
  status.setAttribute("aria-label", label);
  const title = status.querySelector("[data-server-tip-title]");
  const detail = status.querySelector("[data-server-tip-detail]");
  if (title) title.textContent = state.connection === "signed-out" ? "Signed out" : live ? "Connected" : "Reconnecting…";
  if (detail) detail.textContent = state.connection === "signed-out" ? "Sign in again to see live changes" : live ? `Live updates from ${location.host}` : `Lost ${location.host}; trying again`;
}

/** What had focus when a dialog opened, so focus goes back there when it closes. */
let opener: { element: Element | null; issueId: string } | null = null;

/** Gives focus back to what opened the closed dialog, or to its item's card when that was redrawn. */
function restoreFocus(root: ParentNode): void {
  const from = opener;
  opener = null;
  if (!from || (document.activeElement && document.activeElement !== document.body)) return;
  const fallback = [...root.querySelectorAll(".issue[data-issue-id] .card-open")]
    .find((candidate) => candidate.closest("[data-issue-id]")?.getAttribute("data-issue-id") === from.issueId);
  const target = from.element?.isConnected ? from.element : fallback;
  if (target instanceof HTMLElement || target instanceof SVGElement) target.focus({ preventScroll: true });
}

/** Opens the selected item's (or agent's) dialog, closes any other, and marks the card behind it. */
function syncDialog(root: ParentNode, agentId: string | null): void {
  const agent = agentId === null ? null : [...root.querySelectorAll("dialog[data-agent-id]")].find((dialog) => dialog.getAttribute("data-agent-id") === agentId) ?? null;
  const selected = agent ?? root.querySelector("dialog[data-repository-dialog]") ?? root.querySelector("dialog[data-selected-issue='true']");
  // Only the dialogs the address opens are closed here; a stage's information stays open across redraws.
  for (const dialog of root.querySelectorAll("dialog.issue-details[open], dialog[data-agent-id][open]")) if (dialog !== selected && dialog instanceof HTMLDialogElement) dialog.close();
  for (const card of root.querySelectorAll(".issue.is-selected")) card.classList.remove("is-selected");
  if (!(selected instanceof HTMLDialogElement)) {
    restoreFocus(root);
    return;
  }
  const issueId = selected.getAttribute("data-issue-id") ?? "";
  for (const card of root.querySelectorAll(".issue[data-issue-id]")) if (card.getAttribute("data-issue-id") === issueId) card.classList.add("is-selected");
  if (!selected.open) {
    opener ??= { element: document.activeElement === document.body ? null : document.activeElement, issueId };
    selected.showModal();
    const tab = selected.querySelector("[role='tab'][aria-selected='true']");
    if (tab instanceof HTMLElement) tab.focus({ preventScroll: true });
  }
  const heading = selected.querySelector(".details-header h2, #repository-dialog-title");
  const number = selected.getAttribute("data-issue-number");
  if (heading) document.title = `${number ? `#${number} ` : ""}${heading.textContent ?? ""} · Conveyor`;
}

/** Where the reader is: the card nearest the middle of the screen, its station, and the scroll offsets. */
export interface ReadingPosition {
  scrollX: number;
  boardY: number;
  scrollY: number;
  issue: { id: string; top: number } | null;
  stage: { id: string; left: number } | null;
}

// A card in the header (Needs you) stays put while the page scrolls, and one in a closed list still has
// a box; following either would scroll the page by however much their list reordered.
const onPage = (element: Element) => !element.closest(".dashboard-header, details:not([open])");

const clampScroll = (value: number, maximum: number) => Math.min(Math.max(0, value), Math.max(0, maximum));
const documentScrollMaximum = () => Math.max(0, Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) - window.innerHeight);

/** Records what the reader is looking at before a redraw. */
export function captureReadingPosition(root: ParentNode): ReadingPosition {
  const board = root.querySelector<HTMLElement>(".board");
  const inView = (element: Element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.bottom > 0 && bounds.top < window.innerHeight && bounds.right > 0 && bounds.left < window.innerWidth;
  };
  const middle = window.innerHeight / 2;
  const issue = [...(board ?? root).querySelectorAll<HTMLElement>("article.issue[data-issue-id]")].filter((card) => onPage(card) && inView(card))
    .sort((left, right) => Math.abs(left.getBoundingClientRect().top - middle) - Math.abs(right.getBoundingClientRect().top - middle))[0];
  const boardBounds = board?.getBoundingClientRect();
  const mostInView = board && boardBounds ? [...board.querySelectorAll("[data-station-cell]")]
    .map((stage) => {
      const bounds = stage.getBoundingClientRect();
      return { stage, overlap: Math.max(0, Math.min(bounds.right, boardBounds.right) - Math.max(bounds.left, boardBounds.left)) };
    })
    .sort((left, right) => right.overlap - left.overlap)[0]?.stage : undefined;
  const stage = issue?.closest("[data-station-cell]") ?? mostInView;
  return {
    scrollX: board?.scrollLeft ?? 0,
    boardY: board?.scrollTop ?? 0,
    scrollY: window.scrollY,
    issue: issue ? { id: issue.dataset.issueId ?? "", top: issue.getBoundingClientRect().top } : null,
    stage: stage ? { id: stage.getAttribute("data-station-cell") ?? "", left: stage.getBoundingClientRect().left } : null,
  };
}

/** The item's card that is on the page; the same item can also have a card in a hidden list. */
function shownIssueCard(root: ParentNode, issueId: string): Element | null {
  return [...root.querySelectorAll(`article.issue[data-issue-id="${CSS.escape(issueId)}"]`)].find(onPage) ?? null;
}

/**
 * Undoes only what a redraw moved: a scroller is written only when the reader's card or station
 * shifted, and then by that distance, so a scroll or fling in progress is never reset.
 */
export function restoreReadingPosition(root: ParentNode, position: ReadingPosition): void {
  const board = root.querySelector<HTMLElement>(".board");
  const issue = position.issue ? shownIssueCard(root, position.issue.id) : null;
  if (issue && position.issue) {
    const shift = issue.getBoundingClientRect().top - position.issue.top;
    if (Math.abs(shift) >= 1) {
      // On wide screens the board scrolls vertically inside itself; on phones the page does.
      if (board && board.contains(issue) && board.scrollHeight > board.clientHeight) board.scrollTop = clampScroll(board.scrollTop + shift, board.scrollHeight - board.clientHeight);
      else window.scrollTo(0, clampScroll(window.scrollY + shift, documentScrollMaximum()));
    }
  } else {
    // The card the reader was looking at is gone: keep the offsets they had, within the new bounds.
    if (Math.abs(window.scrollY - position.scrollY) >= 1) window.scrollTo(0, clampScroll(position.scrollY, documentScrollMaximum()));
    if (board && Math.abs(board.scrollTop - position.boardY) >= 1) board.scrollTop = clampScroll(position.boardY, board.scrollHeight - board.clientHeight);
  }
  if (!board) return;
  const stage = position.stage ? board.querySelector(`[data-station-cell="${CSS.escape(position.stage.id)}"]`) : null;
  const drift = stage && position.stage ? stage.getBoundingClientRect().left - position.stage.left : board.scrollLeft - position.scrollX;
  if (Math.abs(drift) >= 1) board.scrollLeft = clampScroll(board.scrollLeft + (stage ? drift : -drift), board.scrollWidth - board.clientWidth);
}

// Cards glide to their new place when a live update moves them: to another column, or up or down
// their column when their state changes. Where each card was is read before the redraw and each
// card is animated from there after it; a card that was not there before fades in.
const motionAllowed = () => document.body.classList.contains("board-motion") && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const CARD = "article.issue[data-filter-card]";

// Where each tab key moves among an item's tabs: by one, wrapping around, or to the first or last.
const TAB_KEYS = new Map<string, (index: number, count: number) => number>([
  ["ArrowRight", (index, count) => (index + 1) % count], ["ArrowDown", (index, count) => (index + 1) % count],
  ["ArrowLeft", (index, count) => (index - 1 + count) % count], ["ArrowUp", (index, count) => (index - 1 + count) % count],
  ["Home", () => 0], ["End", (_index, count) => count - 1],
]);
const CARD_MOVE = "card-move";

/** Where each shown board card is, by item. */
export type CardPlaces = Map<string, DOMRect>;

export function captureCardPlaces(root: ParentNode): CardPlaces {
  const places: CardPlaces = new Map();
  for (const card of root.querySelectorAll(CARD)) {
    const id = card.getAttribute("data-issue-id");
    if (id && card.getClientRects().length > 0) places.set(id, card.getBoundingClientRect());
  }
  return places;
}

export function animateCardMoves(root: ParentNode, before: CardPlaces): void {
  if (!motionAllowed()) return;
  for (const card of root.querySelectorAll(CARD)) {
    const id = card.getAttribute("data-issue-id");
    if (!(card instanceof HTMLElement) || !id || card.getClientRects().length === 0) continue;
    // A move still running is replaced: its card was read where it was on the way.
    for (const running of card.getAnimations()) if (running.id === CARD_MOVE) running.cancel();
    const was = before.get(id);
    const now = card.getBoundingClientRect();
    if (!was) {
      card.animate([{ opacity: 0, transform: "scale(.94)" }, { opacity: 1, transform: "none" }], { id: CARD_MOVE, duration: 360, easing: "ease-out" });
      continue;
    }
    const dx = was.left - now.left;
    const dy = was.top - now.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    // Lifted while it travels, so it passes over the cards it crosses.
    card.animate(
      [
        { transform: `translate(${dx}px, ${dy}px)`, boxShadow: "var(--popover-shadow)", zIndex: 5 },
        { transform: `translate(${dx * 0.5}px, ${dy * 0.5}px) scale(1.03)`, boxShadow: "var(--popover-shadow)", zIndex: 5, offset: 0.5 },
        { transform: "none", zIndex: 5 },
      ],
      { id: CARD_MOVE, duration: 650, easing: "cubic-bezier(.22,.8,.24,1)" },
    );
  }
}

/** What every redraw re-applies; `agentId` names the Team profile the address opens. */
/** How much of an element is on screen, from its top to the bottom of the window. */
function heightInView(element: HTMLElement, height: number): number {
  return Math.max(0, Math.min(height, window.innerHeight - element.getBoundingClientRect().top));
}

/**
 * A panel can be far taller than the screen (the board always is), so a transition over its whole height
 * spends itself off screen and looks like a jump. A fold animates only the part in view, then the rest
 * follows out of sight. Every fold panel folds this way.
 */
function animateFold(body: HTMLElement, open: boolean, shownBefore: number): void {
  if (!motionAllowed()) return;
  const [from, to] = open ? [0, heightInView(body, body.scrollHeight)] : [shownBefore, 0];
  body.animate(
    [{ height: `${from}px`, gridTemplateRows: "1fr" }, { height: `${to}px`, gridTemplateRows: "1fr" }],
    { duration: 300, easing: "cubic-bezier(.2,.7,.2,1)" },
  );
}

/** Folds or opens a fold panel (or the board's filters), remembers the choice and animates the part in view. */
function toggleFold(root: ParentNode, toggle: HTMLButtonElement): void {
  const name = toggle.getAttribute("data-fold-toggle") ?? "";
  const panel = toggle.closest("[data-fold-panel]");
  const body = panel?.querySelector(":scope > .fold-body");
  const animated = body instanceof HTMLElement ? body : null;
  const shownBefore = animated ? heightInView(animated, animated.getBoundingClientRect().height) : 0;
  let open: boolean;
  if (name in FOLD_SECTIONS) {
    const entry = FOLD_SECTIONS[name as FoldSection];
    open = !foldSectionOpen(name as FoldSection);
    document.documentElement.dataset[entry.dataset] = open ? "open" : "closed";
    try { localStorage.setItem(entry.storage, open ? "open" : "closed"); } catch { /* Kept for the page. */ }
    applyFoldSections(root);
  } else if (panel) {
    open = !foldPanelOpen(panel);
    foldPanelChoice.set(name, open);
    try { localStorage.setItem(`conveyor-fold:${name}`, open ? "open" : "closed"); } catch { /* Kept for the page. */ }
    applyFoldPanels(root);
  } else return;
  if (animated) animateFold(animated, open, shownBefore);
}

export function afterRender(root: ParentNode, agentId: string | null = null): void {
  localizeTimes(root);
  updateQuotaCountdowns(root);
  syncThemeControls(root);
  applyRowFolds(root);
  applyFoldSections(root);
  applyFoldPanels(root);
  applyBoardFilters(root);
  applyTrace(root);
  syncStickyHeight(root);
  syncDialog(root, agentId);
  refreshCardTip(root);
}

// ---------------------------------------------------------------------------------------------
// Navigation inside the application.

/** The history state for an item or a repository opened over the current view, which stays behind it. */
function itemState(): { conveyorItem: true; from: string } {
  const from: unknown = history.state?.from;
  return { conveyorItem: true, from: isOverlayPath(location.pathname) && typeof from === "string" ? from : location.pathname };
}

function openItem(repository: string, number: string, redraw: () => void): void {
  view.tab = "summary";
  history.pushState(itemState(), "", `/issues/${encodeURIComponent(repository)}/${encodeURIComponent(number)}${location.search}`);
  redraw();
}

function closeItem(redraw: () => void): void {
  if (!isOverlayPath(location.pathname)) return;
  // An item or a repository opened from a view returns to it; one opened directly returns to the page behind it.
  if (history.state?.conveyorItem === true && history.length > 1) history.back();
  else {
    history.pushState({}, "", isItemPath(location.pathname) ? `/${location.search}` : "/setup");
    redraw();
  }
}

// ---------------------------------------------------------------------------------------------
// Actions.

async function post(url: string, fields: URLSearchParams): Promise<{ ok: true; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: fields,
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = Object.fromEntries(Object.entries(parsed));
  } catch {
    // A plain-text error body is reported as it is.
  }
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : text.trim() || `The request failed (${response.status}).`);
  return { ok: true, body };
}

function questionAnswer(form: HTMLFormElement): string | null {
  const custom = form.querySelector<HTMLInputElement>("[data-answer-free-text]");
  const choice = form.querySelector<HTMLInputElement>("[data-answer-choice]:checked");
  const customAnswer = custom?.value;
  if (form.dataset.answerSource === "free-text" && customAnswer?.trim()) return customAnswer;
  if (form.dataset.answerSource === "choice" && choice) return choice.value;
  if (customAnswer?.trim()) return customAnswer;
  return choice?.value ?? null;
}

function formFields(form: HTMLFormElement, csrfToken: string, submitter: HTMLElement | null = null): URLSearchParams {
  const fields = new URLSearchParams();
  // The button that sent the form counts as a field, as it does when the browser posts it (an avatar's choice).
  for (const [name, value] of new FormData(form, submitter)) if (typeof value === "string") fields.append(name, value);
  if (form.matches("[data-answer-form]")) {
    const answer = questionAnswer(form);
    fields.delete("answer");
    fields.delete("freeText");
    if (answer !== null) fields.set("answer", answer);
  }
  fields.set("csrf", csrfToken);
  return fields;
}

/** The forms the application sends itself; any other form posts to the server as it always did. */
const HANDLED_FORMS = "[data-group-form], [data-answer-form], [data-manual-gate-form], [data-retry-form], [data-choose-form], [data-stop-answer-form], [data-resume-form], [data-pause-form], [data-promote-form], [data-unpromote-form], [data-resume-rollup-form], [data-conversation-form], [data-repository-sync], [data-account-action-form], [data-profile-avatar-form], [data-account-create-form], form.agent-compose";

/** Shows a form's outcome in its status line. */
function formStatus(form: HTMLFormElement, message: string, error: boolean): void {
  const status = form.querySelector("[data-form-status]");
  if (!(status instanceof HTMLElement)) return;
  status.textContent = message;
  status.dataset.error = error ? "true" : "false";
}

/** Says what an account change did above the list of accounts, once its dialog closed. */
function accountFlash(message: string): void {
  const flash = document.querySelector("[data-account-list-status]");
  if (flash) flash.textContent = message;
}

async function submitAccountForm(form: HTMLFormElement, csrfToken: string, onDone: () => void, submitter: HTMLElement | null): Promise<void> {
  const button = submitter instanceof HTMLButtonElement ? submitter : form.querySelector("button[type='submit']");
  // Read before the button is disabled: a disabled button is left out of the form's fields.
  const fields = formFields(form, csrfToken, submitter);
  if (button instanceof HTMLButtonElement) button.disabled = true;
  formStatus(form, "", false);
  try {
    const { body } = await post(form.action, fields);
    const username = form.dataset.accountUsername ?? "the account";
    const dialog = form.closest("dialog");
    if (form.matches("[data-profile-avatar-form]")) {
      if (typeof body.avatar !== "string") throw new Error("The server returned an invalid profile update.");
      // The application keeps the signed-in account; it redraws every avatar from the new one.
      window.dispatchEvent(new CustomEvent("conveyor:avatar", { detail: body.avatar }));
      dialog?.close();
      return;
    }
    form.reset();
    dialog?.close();
    if (form.matches("[data-account-create-form]")) accountFlash("User added.");
    else if (form.hasAttribute("data-account-delete")) accountFlash(`${username} deleted.`);
    else accountFlash(`Password reset for ${username}.`);
    // The list is read again with the new or removed account.
    if (form.matches("[data-account-create-form]") || form.hasAttribute("data-account-delete")) onDone();
  } catch (error) {
    formStatus(form, error instanceof Error ? error.message : "The change could not be saved.", true);
  } finally {
    if (button instanceof HTMLButtonElement) button.disabled = false;
  }
}

async function startSteering(form: HTMLFormElement, csrfToken: string, redraw: () => void): Promise<void> {
  const button = form.querySelector("button[type='submit']");
  const field = form.querySelector("textarea[name='prompt']");
  if (button instanceof HTMLButtonElement) button.disabled = true;
  try {
    const { body } = await post("/steering", formFields(form, csrfToken));
    if (typeof body.runId !== "string") throw new Error("The server did not return the new run.");
    if (field instanceof HTMLTextAreaElement) field.value = "";
    openOperatorChat(body.runId);
    redraw();
  } catch (error) {
    const hint = form.querySelector(".compose-actions span");
    if (hint) hint.textContent = error instanceof Error ? error.message : "The request could not be sent.";
  } finally {
    if (button instanceof HTMLButtonElement) button.disabled = false;
  }
}

/** Sends a promote or undo-promotion form; the page learns the result from the live feed. */
async function submitPromotionForm(form: HTMLFormElement, csrfToken: string): Promise<boolean> {
  const undo = form.matches("[data-unpromote-form]");
  const url = form.getAttribute(undo ? "data-unpromote-url" : "data-promote-url");
  const button = form.querySelector(undo ? "[data-unpromote-submit]" : "[data-promote-submit]");
  const status = form.querySelector(undo ? "[data-unpromote-status]" : "[data-promote-status]");
  if (!url || !(button instanceof HTMLButtonElement)) return true;
  button.disabled = true;
  if (status) status.textContent = undo ? "Undoing…" : "Promoting…";
  try {
    await post(url, new URLSearchParams({ csrf: csrfToken }));
    if (status) status.textContent = undo ? "Promotion undone." : "Item promoted.";
  } catch (error) {
    if (status) status.textContent = `${undo ? "Undo" : "Promote"} failed${error instanceof Error ? `: ${error.message}` : "."}`;
    button.disabled = false;
  }
  return true;
}

/** Chooses an option of a stop's explanation, or answers the stop in the owner's own words. */
async function submitStopForm(form: HTMLFormElement, csrfToken: string): Promise<boolean> {
  const answer = form.matches("[data-stop-answer-form]");
  const url = form.getAttribute(answer ? "data-stop-answer-url" : "data-choose-url");
  const button = form.querySelector("button[type='submit']");
  const status = form.closest("[data-stop-explanation]")?.querySelector("[data-stop-status]");
  const note = form.closest("[data-stop-explanation]")?.querySelector("textarea[name='note']");
  const text = form.querySelector("textarea[name='text']");
  if (!url || !(button instanceof HTMLButtonElement)) return true;
  const fields = new URLSearchParams({ csrf: csrfToken });
  if (answer) fields.set("text", text instanceof HTMLTextAreaElement ? text.value : "");
  else {
    fields.set("optionId", form.querySelector("input[name='optionId']")?.getAttribute("value") ?? "");
    fields.set("note", note instanceof HTMLTextAreaElement ? note.value : "");
  }
  button.disabled = true;
  if (status) status.textContent = "Sending…";
  try {
    await post(url, fields);
    if (status) status.textContent = "Done. Conveyor is carrying it out.";
  } catch (error) {
    if (status) status.textContent = `It failed${error instanceof Error ? `: ${error.message}` : "."}`;
    button.disabled = false;
  }
  return true;
}

/** The promotion forms and the stop explanation's forms: the ones that leave the page where it is. */
function submitPromotionOrStopForm(form: HTMLFormElement, csrfToken: string): Promise<boolean> {
  return form.matches("[data-choose-form], [data-stop-answer-form]") ? submitStopForm(form, csrfToken) : submitPromotionForm(form, csrfToken);
}

/** Syncs a repository from its dashboard form and reports the outcome in the form's own status line. */
async function submitRepositorySync(form: HTMLFormElement, csrfToken: string): Promise<boolean> {
  const button = form.querySelector("[data-repository-sync-submit]");
  const status = form.closest("section")?.querySelector("[data-repository-sync-status]");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return true;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.textContent = "Syncing…";
  if (status instanceof HTMLElement) {
    status.textContent = "Reading the repository from GitHub…";
    delete status.dataset.error;
  }
  try {
    const { body } = await post(form.action, new URLSearchParams({ csrf: csrfToken }));
    if (body.failed) throw new Error("GitHub could not be read; the repository status shows why.");
    if (status) status.textContent = `Synced ${typeof body.issues === "number" ? `${body.issues} issues` : "the repository"} just now.`;
  } catch (error) {
    if (status instanceof HTMLElement) {
      status.textContent = `Sync failed: ${error instanceof Error ? error.message : "unknown error"}`;
      status.dataset.error = "true";
    }
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.textContent = "Sync now";
  }
  return true;
}

/** Answers or retries a group once; the result of every item is listed under the forms, as text. */
async function submitGroupForm(form: HTMLFormElement, csrfToken: string): Promise<boolean> {
  const button = form.querySelector("button[type='submit']");
  const status = form.querySelector("[data-answer-status]");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return true;
  const say = (message: string, error: boolean) => {
    if (!(status instanceof HTMLElement)) return;
    status.textContent = message;
    if (error) status.dataset.error = "true"; else delete status.dataset.error;
  };
  if (form.matches("[data-answer-form]") && questionAnswer(form) === null) {
    say("An answer is required.", true);
    return true;
  }
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  say("", false);
  try {
    const { body } = await post(form.action, formFields(form, csrfToken));
    const list = form.closest("dialog")?.querySelector("[data-group-results]");
    const results = Array.isArray(body.results) ? body.results : [];
    if (list instanceof HTMLElement) {
      list.replaceChildren(...results.map((result: unknown) => {
        const entry = result && typeof result === "object" ? Object.fromEntries(Object.entries(result)) : {};
        const item = document.createElement("li");
        item.textContent = `${String(entry.title ?? entry.itemId ?? "")}: ${String(entry.status ?? "")}. ${String(entry.message ?? "")}`;
        return item;
      }));
    }
    say(`Done: ${results.length} ${results.length === 1 ? "item" : "items"}.`, false);
  } catch (error) {
    say(error instanceof Error ? error.message : "The group could not be updated. Try again.", true);
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
  return true;
}

async function submitForm(form: HTMLFormElement, csrfToken: string): Promise<boolean> {
  if (form.matches("[data-repository-sync]")) return submitRepositorySync(form, csrfToken);
  if (form.matches("[data-worker-drain]")) {
    const button = form.querySelector("button[type='submit']");
    if (!(button instanceof HTMLButtonElement) || button.disabled) return true;
    button.disabled = true;
    formStatus(form, "", false);
    try {
      // The list shows the change when the server's update arrives.
      await post(form.action, new URLSearchParams({ csrf: csrfToken }));
    } catch (error) {
      formStatus(form, error instanceof Error ? error.message : "The change could not be saved.", true);
    } finally {
      button.disabled = false;
    }
    return true;
  }
  if (form.matches("[data-group-form]")) return submitGroupForm(form, csrfToken);
  if (form.matches("[data-answer-form]")) {
    const button = form.querySelector("button[type='submit']");
    const status = form.querySelector("[data-answer-status]");
    if (!(button instanceof HTMLButtonElement) || button.disabled) return true;
    if (questionAnswer(form) === null) {
      if (status instanceof HTMLElement) {
        status.textContent = "An answer is required.";
        status.dataset.error = "true";
      }
      return true;
    }
    const label = button.textContent;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = "Answering…";
    if (status instanceof HTMLElement) {
      status.textContent = "";
      delete status.dataset.error;
    }
    try {
      await post(form.action, formFields(form, csrfToken));
      button.textContent = "Answered";
      if (status instanceof HTMLElement) status.textContent = "Answer recorded. The agent continues.";
    } catch (error) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.textContent = label;
      if (status instanceof HTMLElement) {
        status.textContent = error instanceof Error ? error.message : "Your answer could not be recorded. Try again.";
        status.dataset.error = "true";
      }
    }
    return true;
  }
  if (form.matches("[data-manual-gate-form]")) {
    const button = form.querySelector("button[type='submit']");
    const actions = form.closest(".manual-gate-actions");
    const status = actions?.querySelector("[data-manual-gate-status]");
    if (!(button instanceof HTMLButtonElement) || button.disabled) return true;
    const buttons = actions ? [...actions.querySelectorAll("button")] : [button];
    for (const each of buttons) each.disabled = true;
    button.setAttribute("aria-busy", "true");
    const isSwitch = button.getAttribute("role") === "switch";
    const label = button.innerHTML;
    if (isSwitch) button.setAttribute("aria-checked", button.getAttribute("aria-checked") === "true" ? "false" : "true");
    else button.textContent = "Approving…";
    if (status instanceof HTMLElement) {
      status.textContent = "";
      delete status.dataset.error;
    }
    try {
      await post(form.action, formFields(form, csrfToken));
      // The redraw does not undo what was set here by hand. The switch keeps its new position;
      // an approve button stays busy until the change removes it.
      for (const each of buttons) if (each !== button || isSwitch) each.disabled = false;
      if (isSwitch) button.removeAttribute("aria-busy");
    } catch (error) {
      for (const each of buttons) each.disabled = false;
      button.removeAttribute("aria-busy");
      if (isSwitch) button.setAttribute("aria-checked", button.getAttribute("aria-checked") === "true" ? "false" : "true");
      else button.innerHTML = label;
      if (status instanceof HTMLElement) {
        status.textContent = error instanceof Error ? error.message : "The gate could not be updated. Try again.";
        status.dataset.error = "true";
      }
    }
    return true;
  }
  if (form.matches("[data-promote-form], [data-unpromote-form], [data-choose-form], [data-stop-answer-form]")) return submitPromotionOrStopForm(form, csrfToken);
  if (form.matches("[data-retry-form], [data-resume-form], [data-pause-form], [data-resume-rollup-form]")) {
    const retry = form.matches("[data-retry-form]");
    const rollup = form.matches("[data-resume-rollup-form]");
    const pause = form.matches("[data-pause-form]");
    const url = form.getAttribute(retry ? "data-retry-url" : rollup ? "data-resume-rollup-url" : pause ? "data-pause-url" : "data-resume-url");
    const button = form.querySelector(retry ? "[data-retry-submit]" : rollup ? "[data-resume-rollup-submit]" : pause ? "[data-pause-submit]" : "[data-resume-submit]");
    const status = form.querySelector(retry ? "[data-retry-status]" : rollup ? "[data-resume-rollup-status]" : pause ? "[data-pause-status]" : "[data-resume-status]");
    const field = form.querySelector("textarea[name='note']");
    if (!url || !(button instanceof HTMLButtonElement)) return true;
    button.disabled = true;
    if (field instanceof HTMLTextAreaElement) field.disabled = true;
    if (status) status.textContent = retry ? "Retrying…" : pause ? "Pausing…" : "Resuming…";
    try {
      await post(url, new URLSearchParams({ ...(retry ? { note: field instanceof HTMLTextAreaElement ? field.value : "" } : {}), csrf: csrfToken }));
      if (status) status.textContent = retry ? "Retry accepted. A fresh attempt is queued." : rollup ? "The parent is waiting for its children again." : pause ? "Item paused." : "Item resumed. It will begin or queue shortly.";
      if (field instanceof HTMLTextAreaElement) field.value = "";
    } catch (error) {
      if (status) status.textContent = `${retry ? "Retry" : pause ? "Pause" : "Resume"} failed${error instanceof Error ? `: ${error.message}` : "."}`;
      button.disabled = false;
    } finally {
      if (field instanceof HTMLTextAreaElement) field.disabled = false;
    }
    return true;
  }
  if (form.matches("[data-conversation-form]")) {
    const panel = form.closest("[data-detail-panel='conversation']");
    const issueId = form.closest("dialog[data-issue-id]")?.getAttribute("data-issue-id");
    const url = issueId ? `/api/issues/${encodeURIComponent(issueId)}/conversation` : null;
    const button = form.querySelector("button[type='submit']");
    const field = form.querySelector("textarea[name='message']");
    if (!url || !(field instanceof HTMLTextAreaElement)) return true;
    const message = field.value;
    if (button instanceof HTMLButtonElement) button.disabled = true;
    field.value = "";
    field.disabled = true;
    try {
      // The conversation reloads itself when the patch for the new message arrives.
      await post(url, new URLSearchParams({ message, csrf: csrfToken }));
    } catch (error) {
      field.value = message;
      const status = panel?.querySelector("[data-conversation-status]");
      if (status) status.textContent = error instanceof Error ? error.message : "Message could not be sent. Please try again.";
    } finally {
      if (button instanceof HTMLButtonElement) button.disabled = false;
      field.disabled = false;
      field.focus();
    }
    return true;
  }
  return false;
}

// Backlog ordering: drag a row or use its arrows. The row moves at once, the position is saved in
// the background, and a failed save puts it back. Redraws wait while rows are moving.
function showBacklogError(list: Element, message: string): void {
  const column = list.closest(".stage--backlog");
  if (!column) return;
  let note = column.querySelector(".backlog-error");
  if (!message) {
    note?.remove();
    return;
  }
  if (!note) {
    note = document.createElement("p");
    note.className = "backlog-error";
    note.setAttribute("role", "alert");
    column.append(note);
  }
  note.textContent = message;
}

function rememberPosition(row: Element): () => void {
  const list = row.parentElement;
  const next = row.nextElementSibling;
  return () => {
    if (!list) return;
    if (next && next.parentElement === list) list.insertBefore(row, next);
    else list.append(row);
  };
}

async function saveBacklogPosition(row: HTMLElement, restore: () => void, csrfToken: string, redraw: () => void): Promise<void> {
  const list = row.parentElement;
  if (!list) return;
  const next = row.nextElementSibling;
  const beforeIssueId = next instanceof HTMLElement && next.matches(".backlog-row") ? next.dataset.backlogId ?? "" : "";
  view.backlogBusy = true;
  row.classList.add("backlog-row--saving");
  try {
    await post("/backlog/move", new URLSearchParams({ csrf: csrfToken, issueId: row.dataset.backlogId ?? "", beforeIssueId }));
    showBacklogError(list, "");
  } catch (error) {
    restore();
    showBacklogError(list, error instanceof Error ? error.message : "The new order could not be saved.");
  } finally {
    row.classList.remove("backlog-row--saving");
    view.backlogBusy = false;
    redraw();
  }
}

// ---------------------------------------------------------------------------------------------

/** Binds the board's interactions once; they act on whatever the application has drawn. */
export function bindBoardBehaviour(options: { root: HTMLElement; store: LiveStore; redraw: () => void }): void {
  const { root, store, redraw } = options;
  const csrf = () => store.state?.csrfToken ?? "";
  const closeHeaderPopovers = (except: Element | null = null) => {
    for (const details of root.querySelectorAll<HTMLDetailsElement>(".dashboard-header details[open]")) if (details !== except) details.open = false;
  };

  root.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    closeHeaderPopovers(target.closest(".dashboard-header details"));
    // A Needs you card that opens its item closes the list; a question's card opens its answer over the list instead.
    target.closest(".needs-you-card:not([data-full-result-open])")?.closest("details")?.removeAttribute("open");

    if (target.closest("[data-operator-toggle]")) {
      if (operatorChat.open) closeOperatorChat();
      else openOperatorChat();
      redraw();
      if (operatorChat.open) requestAnimationFrame(() => root.querySelector<HTMLElement>("#steering-prompt:not(:disabled)")?.focus() ?? root.querySelector<HTMLElement>("[data-operator-close]")?.focus());
      return;
    }
    if (target.closest("[data-operator-close]")) {
      closeOperatorChat();
      redraw();
      requestAnimationFrame(() => root.querySelector<HTMLElement>("[data-operator-toggle]")?.focus());
      return;
    }
    const operatorRun = target.closest("[data-operator-run]")?.getAttribute("data-operator-run");
    if (operatorRun) {
      target.closest("details")?.removeAttribute("open");
      openOperatorChat(operatorRun);
      redraw();
      return;
    }

    const trace = element(target, "[data-trace]", HTMLButtonElement);
    if (trace) {
      const id = trace.getAttribute("data-trace");
      view.trace = id && view.trace !== id ? id : null;
      applyTrace(root);
      return;
    }
    if (target.closest("[data-trace-clear]")) {
      view.trace = null;
      applyTrace(root);
      return;
    }
    const sectionToggle = element(target, "[data-fold-toggle]", HTMLButtonElement);
    if (sectionToggle) {
      toggleFold(root, sectionToggle);
      return;
    }
    const fold = element(target, "[data-row-fold]", HTMLButtonElement);
    if (fold) {
      const row = fold.getAttribute("data-row-fold");
      if (row) {
        if (foldedRows.has(row)) foldedRows.delete(row);
        else foldedRows.add(row);
        try { localStorage.setItem(FOLDED_ROWS_KEY, JSON.stringify([...foldedRows])); } catch { /* Kept for the page. */ }
        applyRowFolds(root);
        if (view.trace !== null) applyTrace(root);
      }
      return;
    }
    const theme = element(target, "[data-theme-choice]", HTMLButtonElement);
    if (theme) {
      chooseTheme(root, theme);
      return;
    }
    const fullResult = target.closest("[data-full-result-open]")?.getAttribute("data-full-result-open");
    if (fullResult) {
      const fullDialog = document.getElementById(fullResult);
      if (fullDialog instanceof HTMLDialogElement && !fullDialog.open) fullDialog.showModal();
      return;
    }
    const dialog = target.closest("dialog");
    if (dialog instanceof HTMLDialogElement) {
      const tab = target.closest("[data-detail-tab]");
      if (tab) {
        view.tab = detailTab(tab.getAttribute("data-detail-tab"));
        redraw();
        return;
      }
      // A click on the backdrop (outside the dialog's box) closes it.
      if (target === dialog && dialog.open) {
        const box = dialog.getBoundingClientRect();
        const inside = event instanceof MouseEvent && event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) dialog.close();
      }
      // A link in a dialog (a repository, a related item) is followed inside the application, like any other.
      if (!target.closest("a[href]")) return;
    }
    // On the board a card's repository badge adds its repository to the filter instead of leaving
    // the board, and takes it out again when it is already chosen.
    const badge = target.closest(".board .repository-badge");
    const badgeRepository = badge?.closest("[data-board-repository]")?.getAttribute("data-board-repository");
    if (badgeRepository && root.querySelector("[data-board-filters]") && event instanceof MouseEvent && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      const current = filtersFromUrl();
      const repositories = current.repositories.includes(badgeRepository)
        ? current.repositories.filter((repository) => repository !== badgeRepository)
        : [...current.repositories, badgeRepository];
      writeBoardFilters(root, { ...current, repositories }, redraw);
      return;
    }
    // An SVG link's address and target are animated strings.
    const link = target.closest("a[href]");
    const href = link instanceof HTMLAnchorElement ? link.href : link instanceof SVGAElement ? link.href.baseVal : null;
    const opensElsewhere = link instanceof HTMLAnchorElement ? link.target !== "" : link instanceof SVGAElement && link.target.baseVal !== "";
    if (href !== null && event instanceof MouseEvent && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && !opensElsewhere) {
      const url = new URL(href, location.href);
      const destination = url.origin === location.origin ? dashboardPath(url.pathname) : null;
      if (destination) {
        event.preventDefault();
        const item = isOverlayPath(destination);
        if (isItemPath(destination)) view.tab = itemTabOf(destination);
        // An item opens over the current view; any other view starts at the top.
        history.pushState(item ? itemState() : {}, "", `${destination}${item ? location.search : url.search}${url.hash}`);
        closeHeaderPopovers();
        redraw();
        if (!item) window.scrollTo(0, 0);
        return;
      }
      return;
    }
    if (!target.closest(".card-open") && target.closest("a, button, input, textarea, select, label, form")) return;
    // A stage's heading and its information button open the stage's dialog.
    const stageInfo = target.closest("[data-dialog-open]")?.getAttribute("data-dialog-open");
    const stageDialog = stageInfo ? document.getElementById(stageInfo) : null;
    if (stageDialog instanceof HTMLDialogElement && stageDialog.matches(".stage-dialog")) {
      if (!stageDialog.open) stageDialog.showModal();
      return;
    }
    const member = target.closest(".team-card");
    const profile = member?.querySelector("dialog[data-agent-id]");
    if (profile) {
      history.pushState({ conveyorAgent: true }, "", `/team/${encodeURIComponent(profile.getAttribute("data-agent-id") ?? "")}`);
      redraw();
      return;
    }
    // A family row's header opens its parent, which has no card of its own.
    const family = target.closest(".family-details") ? target.closest("[data-family-row]") : null;
    if (family) {
      const repository = family.querySelector(".family-head")?.getAttribute("data-board-repository") ?? "";
      const number = family.getAttribute("data-number") ?? "";
      if (repository && number) openItem(repository, number, redraw);
      return;
    }
    const card = target.closest(".issue[data-issue-id]");
    if (card) {
      const repository = card.getAttribute("data-board-repository") ?? "";
      const number = card.getAttribute("data-number") ?? "";
      if (repository && number) openItem(repository, number, redraw);
    }
  });

  root.addEventListener("close", (event) => {
    if (!(event.target instanceof HTMLDialogElement)) return;
    if (event.target.matches("[data-selected-issue='true'], [data-repository-dialog]")) closeItem(redraw);
    else if (event.target.matches("[data-agent-id]") && location.pathname.startsWith("/team/")) {
      history.pushState({}, "", "/setup");
      redraw();
    }
  }, true);

  // With nothing focused, Escape closes the open Operator chat; such a key press never reaches the application's root.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.target !== document.body || !operatorChat.open || root.querySelector("dialog[open]")) return;
    closeOperatorChat();
    redraw();
  });

  // Escape inside the Operator chat, or on its button, closes a menu open in it first, then the chat.
  const escapeOperatorChat = (event: KeyboardEvent): void => {
    event.preventDefault();
    const menu = root.querySelector<HTMLDetailsElement>("#operator-chat details[open]");
    if (menu) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
      return;
    }
    closeOperatorChat();
    redraw();
    requestAnimationFrame(() => root.querySelector<HTMLElement>("[data-operator-toggle]")?.focus());
  };
  // Escape anywhere else: a header list closes first, such as Needs you, unless a dialog opened from it is open.
  const escapeElsewhere = (event: KeyboardEvent, target: EventTarget | null): void => {
    const open = document.querySelector("dialog[open]") ? null : root.querySelector(".dashboard-header details[open]");
    if (open instanceof HTMLDetailsElement) {
      event.preventDefault();
      open.open = false;
      open.querySelector("summary")?.focus();
      return;
    }
    if (!root.querySelector("dialog[open]")) letGoOnEscape(root, target, redraw);
  };
  // The arrow keys, Home and End move between an item's tabs.
  const moveBetweenTabs = (event: KeyboardEvent, tab: Element): void => {
    const tabs = [...(tab.closest("[role='tablist']")?.querySelectorAll("[data-detail-tab]") ?? [])];
    const step = TAB_KEYS.get(event.key);
    const next = step ? tabs[step(tabs.indexOf(tab), tabs.length)] : undefined;
    if (!(next instanceof HTMLElement)) return;
    event.preventDefault();
    view.tab = detailTab(next.getAttribute("data-detail-tab"));
    redraw();
    requestAnimationFrame(() => next.focus());
  };
  root.addEventListener("keydown", (event) => {
    const target = event.target;
    // Ctrl or Command with Enter sends a message to the Operator.
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && target instanceof HTMLTextAreaElement && target.id === "steering-prompt") {
      event.preventDefault();
      target.form?.requestSubmit();
      return;
    }
    if (event.key === "Escape") {
      if (operatorChat.open && target instanceof Element && target.closest("#operator-chat, [data-operator-toggle]")) escapeOperatorChat(event);
      else escapeElsewhere(event, target);
      return;
    }
    const tab = target instanceof Element ? target.closest("[role='tab'][data-detail-tab]") : null;
    if (tab) moveBetweenTabs(event, tab);
  });

  root.addEventListener("pointerleave", (event) => {
    if (event.target instanceof Element && event.target.matches(".line-station")) event.target.removeAttribute("data-tip-dismissed");
  }, true);
  bindCardTips(root);

  root.addEventListener("toggle", (event) => {
    const opened = event.target;
    if (opened instanceof HTMLDetailsElement && opened.open && opened.matches(".dashboard-header details")) closeHeaderPopovers(opened);
  }, true);

  // Board filters.
  const currentFilters = (): BoardFilters => {
    const search = root.querySelector("[data-filter-search]");
    return { ...filtersFromUrl(), ...(search instanceof HTMLInputElement ? { q: search.value } : {}) };
  };
  root.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    if (input.matches("[data-answer-free-text]")) {
      const form = input.closest<HTMLFormElement>("[data-answer-form]");
      if (form) {
        const choice = form.querySelector<HTMLInputElement>("[data-answer-choice]:checked");
        if (input.value.trim()) form.dataset.answerSource = "free-text";
        else if (choice) form.dataset.answerSource = "choice";
        else delete form.dataset.answerSource;
      }
    }
    if (input.matches("[data-filter-search]")) writeBoardFilters(root, currentFilters(), redraw);
  });
  // A change to an answer's choice or to a report or Activity filter; true when that was all the change did.
  const changeInput = (input: HTMLInputElement): boolean => {
    if (input.matches("[data-answer-choice]") && input.checked) {
      const form = input.closest<HTMLFormElement>("[data-answer-form]");
      if (form) form.dataset.answerSource = "choice";
    }
    const reportFilters = input.closest<HTMLFormElement>("[data-report-filters]");
    if (reportFilters) {
      changeReportFilter(reportFilters, input);
      return true;
    }
    if (!input.closest("[data-activity-filters]")) return false;
    writeActivityFilters(root, redraw);
    return true;
  };
  // The board filters after a change to one of their fields; null for a field that is none of them.
  const changedBoardFilters = (input: HTMLInputElement | HTMLSelectElement): BoardFilters | null => {
    const next = currentFilters();
    if (input.matches("[data-filter-repository]")) {
      next.repositories = [...root.querySelectorAll<HTMLInputElement>("[data-filter-repository]:checked")].map((choice) => choice.value);
    } else if (input.matches("[data-filter-state-select]")) next.state = input.value || null;
    else if (input.matches("[data-filter-stage-select]")) next.stage = input.value || null;
    else return null;
    return next;
  };
  root.addEventListener("change", (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && changeInput(input)) return;
    if (!(input instanceof HTMLInputElement || input instanceof HTMLSelectElement) || !input.closest("[data-board-filters]")) return;
    const next = changedBoardFilters(input);
    if (next) writeBoardFilters(root, next, redraw);
  });
  root.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-filter-clear]")) {
      // The field empties at once; the board redraws on the next frame.
      const search = root.querySelector("[data-filter-search]");
      if (search instanceof HTMLInputElement) search.value = "";
      writeBoardFilters(root, { repositories: [], q: "", state: null, stage: null }, redraw);
    }
    // A station on the line shows that station alone; choosing it again shows them all.
    const station = target.closest("[data-line-stage]");
    if (station) {
      const id = station.getAttribute("data-line-stage");
      // The hover card steps aside once its station is chosen, so the board it filtered is in view; it returns on the next hover.
      station.closest(".line-station")?.setAttribute("data-tip-dismissed", "");
      writeBoardFilters(root, { ...currentFilters(), stage: filtersFromUrl().stage === id ? null : id }, redraw);
    } else if (filtersFromUrl().stage !== null && !target.closest(STAGE_KEEPERS)) {
      // A click on an empty spot lets go of the chosen station; working with what it shows keeps it.
      writeBoardFilters(root, { ...currentFilters(), stage: null }, redraw);
    }
    // Clicking outside the repository menu closes it.
    for (const menu of root.querySelectorAll<HTMLDetailsElement>("[data-filter-menu][open]")) {
      if (!menu.contains(target)) menu.open = false;
    }
  });

  root.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.matches("[data-filter-form]")) {
      event.preventDefault();
      writeBoardFilters(root, currentFilters(), redraw);
      return;
    }
    if (form.matches("[data-backlog-list] .reorder form")) {
      event.preventDefault();
      if (view.backlogBusy) return;
      const row = form.closest(".backlog-row");
      const list = row?.parentElement;
      const direction = form.querySelector("input[name='direction']");
      if (!(row instanceof HTMLElement) || !list || !(direction instanceof HTMLInputElement)) return;
      const restore = rememberPosition(row);
      if (direction.value === "up") {
        const previous = row.previousElementSibling;
        if (!previous) return;
        list.insertBefore(row, previous);
      } else {
        const next = row.nextElementSibling;
        if (!next) return;
        list.insertBefore(row, next.nextElementSibling);
      }
      void saveBacklogPosition(row, restore, csrf(), redraw);
      return;
    }
    if (form.matches(".load-more")) {
      event.preventDefault();
      const limit = new FormData(form).get("doneLimit");
      const target = new URL(location.href);
      if (typeof limit === "string") target.searchParams.set("doneLimit", limit);
      history.replaceState(history.state, "", target.pathname + target.search + target.hash);
      window.dispatchEvent(new Event("conveyor:done-limit"));
      redraw();
      return;
    }
    if (form.getAttribute("method")?.toLowerCase() === "get" && form.hasAttribute("action")) {
      // A view's filter form (Recent): its fields become the address. Forms the page script
      // sends itself name no method, so they are not mistaken for one.
      const destination = dashboardPath(new URL(form.action, location.href).pathname);
      if (!destination) return;
      event.preventDefault();
      const query = new URLSearchParams();
      for (const [name, value] of new FormData(form)) if (typeof value === "string" && value !== "") query.append(name, value);
      const search = query.toString();
      history.pushState({}, "", `${destination}${search ? `?${search}` : ""}`);
      redraw();
      return;
    }
    if (!form.matches(HANDLED_FORMS)) return;
    event.preventDefault();
    if (form.matches("form.agent-compose")) return void startSteering(form, csrf(), redraw);
    if (form.matches("[data-account-action-form], [data-profile-avatar-form], [data-account-create-form]")) {
      return void submitAccountForm(form, csrf(), () => {
        window.dispatchEvent(new Event("conveyor:view-data-stale"));
        redraw();
      }, event.submitter);
    }
    void submitForm(form, csrf());
  });

  let dragged: HTMLElement | null = null;
  let restoreDragged: (() => void) | null = null;
  let draggedFrom: Element | null = null;
  root.addEventListener("dragstart", (event) => {
    const row = event.target instanceof Element ? event.target.closest("[data-backlog-list] > .backlog-row") : null;
    if (!(row instanceof HTMLElement) || view.backlogBusy) return;
    dragged = row;
    restoreDragged = rememberPosition(row);
    draggedFrom = row.nextElementSibling;
    view.backlogBusy = true;
    row.classList.add("backlog-row--dragging");
    event.dataTransfer?.setData("text/plain", row.dataset.backlogId ?? "");
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  root.addEventListener("dragover", (event) => {
    const list = dragged?.parentElement;
    if (!dragged || !list || !(event.target instanceof Element) || !list.contains(event.target)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const target = event.target.closest(".backlog-row");
    if (!target || target === dragged || target.parentElement !== list) return;
    const box = target.getBoundingClientRect();
    list.insertBefore(dragged, event.clientY > box.top + box.height / 2 ? target.nextElementSibling : target);
  });
  root.addEventListener("drop", (event) => { if (dragged) event.preventDefault(); });
  root.addEventListener("dragend", () => {
    const row = dragged;
    const restore = restoreDragged;
    const from = draggedFrom;
    dragged = null;
    restoreDragged = null;
    draggedFrom = null;
    if (!row || !restore) return;
    row.classList.remove("backlog-row--dragging");
    view.backlogBusy = false;
    if (row.nextElementSibling === from) {
      redraw();
      return;
    }
    void saveBacklogPosition(row, restore, csrf(), redraw);
  });

  window.addEventListener("resize", () => syncStickyHeight(root));
  window.matchMedia("(max-width: 760px)").addEventListener("change", () => applyFoldSections(root));
  // Relative times and quota countdowns move on without new data.
  setInterval(() => {
    localizeTimes(root);
    updateQuotaCountdowns(root);
  }, 60_000);
  // The whole document, so the floating hover card's time ticks too.
  setInterval(() => updateRelativeTimes(document), 1_000);
  // Rows animate only after the first state is drawn, so loading the page does not replay a fold.
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add("board-motion")));
}
