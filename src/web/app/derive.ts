// Builds the board's view model from the live model, in the browser.

import type { ExplanationOption } from "../../core/stop-explanation";
import type { DashboardItem, DashboardModel } from "../model";
import type { ActiveRunViewModel, DashboardAccountViewModel, DashboardViewModel, ItemState, FindingViewModel, GraphViewModel, IssueCardViewModel, IssueConversationMessageViewModel, IssueJourneyTransitionViewModel, QuestionViewModel, RecentActivityViewModel, SkippedReviewViewModel, StageColumnViewModel, SystemStatusViewModel } from "../types";

const WORKER_PATH = /^\/workers\/([a-z0-9-]{1,63})$/;

/** The dashboard's views. */
export type AppView = "board" | "graph" | "recent" | "attention" | "repositories" | "repository"
  | "team" | "reports" | "agent" | "accounts" | "profile" | "notifications" | "about" | "worker";

/** The views whose own data is loaded from `/api/v1/views/<name>` when they are shown. */
export const VIEW_DATA: Partial<Record<AppView, string>> = {
  team: "team", reports: "reports", agent: "operator", accounts: "accounts", notifications: "notifications", about: "about",
};

/** What a view loaded for itself, merged into the view model. */
export type ViewData = Partial<Pick<DashboardViewModel, "team" | "report" | "steering" | "accounts" | "notifications" | "build" | "workerPage">>;

export type { ItemState } from "../types";

/**
 * An unfinished item's state, by the first rule that matches: it needs the owner (or has an open question),
 * it is worked on, it is paused, it waits for another item, or it waits for anything else. A stopped item
 * needs the owner; Blocked means only that a dependency is not satisfied, never the card's `blocked` flag.
 */
export function itemState(
  item: Pick<DashboardItem, "id" | "needsYou" | "working" | "paused" | "repositoryPaused" | "dependencies">,
  questions: Iterable<Pick<QuestionViewModel, "issueId">>,
): ItemState {
  if (item.needsYou || [...questions].some((question) => question.issueId === item.id)) return "needs-you";
  if (item.working) return "working";
  if (item.paused || item.repositoryPaused) return "waiting";
  if (item.dependencies.some((dependency) => !dependency.satisfied)) return "blocked";
  return "waiting";
}

/** The words the board's search finds an item by: its title, number, repository, labels, type, fields and the agents of its stage. */
export function boardSearchText(issue: Pick<IssueCardViewModel, "title" | "number" | "repository" | "labels" | "issueType" | "issueFields" | "searchActors">, actors: readonly { name: string }[] = []): string {
  return [issue.title, issue.number, `#${issue.number}`, issue.repository, ...issue.labels,
    issue.issueType ?? "", ...issue.issueFields.flatMap((field) => [field.name, field.value]),
    ...(issue.searchActors ?? actors).map((actor) => actor.name)].join(" ").toLocaleLowerCase();
}

/** Whether an item is drawn on the track: an open parent only when it needs the owner, an item with label problems likewise. */
function onTrack(item: DashboardItem, state: ItemState): boolean {
  if (item.placement === "done") return false;
  if (item.placement === "attention" || item.children.length > 0) return state === "needs-you";
  return true;
}

/**
 * How many unfinished items on the track are in each state, among those that pass the repository filter and
 * the search; the state filter itself fades items and changes no count.
 */
export function boardStateCounts(
  items: readonly DashboardItem[],
  questions: readonly Pick<QuestionViewModel, "issueId">[],
  selection: Pick<BoardSelection, "repositoryIds" | "q">,
): Record<ItemState, number> {
  const counts: Record<ItemState, number> = { "needs-you": 0, working: 0, blocked: 0, waiting: 0 };
  const matches = boardFilterMatch({ repositories: selection.repositoryIds, q: selection.q });
  for (const item of items) {
    const state = itemState(item, questions);
    if (onTrack(item, state) && matches(item)) counts[state] += 1;
  }
  return counts;
}

type SearchableCard = Parameters<typeof boardSearchText>[0] & Pick<IssueCardViewModel, "repository">;

/** Whether an item passes the board's repository filter and every word of its search. */
export function boardFilterMatch(filters: { repositories: readonly string[]; q: string } | undefined): (issue: SearchableCard) => boolean {
  const repositories = new Set(filters?.repositories ?? []);
  const words = (filters?.q ?? "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return (issue) => {
    if (repositories.size > 0 && !repositories.has(issue.repository)) return false;
    const text = boardSearchText(issue);
    return words.every((word) => text.includes(word));
  };
}

/** A station on the board's track: what it counts, how its circle is filled and how wide it is. */
export interface BoardTrackStation {
  id: string;
  name: string;
  kind: "backlog" | "stage" | "done";
  count: number;
  /** How many of them the repository filter and the search leave. */
  matching: number;
  /** Orange when an item there needs you, otherwise blue while one is worked on. */
  fill: "needs-you" | "working" | "none";
  working: number;
  weight: number;
}

/**
 * Each station's share of the track's width: an empty station 0.48, Done 0.6, a station with more than two
 * items worked on 2.1, the one with the most items among the others 1.25, and any other station 1.
 */
export function stationWeights(stations: readonly { count: number; working: number; done: boolean }[]): number[] {
  const weights: number[] = stations.map((station) => station.done ? 0.6 : station.count === 0 ? 0.48 : station.working > 2 ? 2.1 : 1);
  let largest = -1;
  stations.forEach((station, index) => {
    if (weights[index] === 1 && (largest < 0 || station.count > stations[largest]!.count)) largest = index;
  });
  if (largest >= 0) weights[largest] = 1.25;
  return weights;
}

type TrackCard = Pick<IssueCardViewModel, "boardState" | "children" | "working"> & SearchableCard;

/** Whether section 1 puts an unfinished card on the track: an open parent only when it needs you. */
export function countedOnTrack(issue: Pick<IssueCardViewModel, "boardState" | "children">): boolean {
  return Boolean(issue.boardState) && (issue.children.length === 0 || issue.boardState === "needs-you");
}

/** Backlog, the stages in order and Done, each with the items that stand at it by section 1. */
export function boardTrack(view: {
  backlog: readonly TrackCard[];
  stages: readonly { id: string; name: string; issues: readonly TrackCard[] }[];
  done: { totalIssues: number; issues: readonly SearchableCard[] };
  boardFilters?: { repositories: readonly string[]; q: string };
}): BoardTrackStation[] {
  const matches = boardFilterMatch(view.boardFilters);
  const open = [
    { id: "backlog", name: "Backlog", kind: "backlog" as const, issues: view.backlog },
    ...view.stages.map((stage) => ({ id: stage.id, name: stage.name, kind: "stage" as const, issues: stage.issues })),
  ].map(({ issues, ...station }) => {
    const counted = issues.filter(countedOnTrack);
    const working = counted.filter((issue) => issue.boardState === "working").length;
    const fill = counted.some((issue) => issue.boardState === "needs-you") ? "needs-you" as const : working > 0 ? "working" as const : "none" as const;
    return { ...station, count: counted.length, matching: counted.filter(matches).length, fill, working };
  });
  // Done holds the most recent finished items; with a filter it counts the ones loaded.
  const done = { id: "done", name: "Done", kind: "done" as const, count: view.done.totalIssues, matching: view.done.issues.filter(matches).length, fill: "none" as const, working: 0 };
  const stations = [...open, done];
  const weights = stationWeights(stations.map((station) => ({ count: station.count, working: station.working, done: station.kind === "done" })));
  return stations.map((station, index) => ({ ...station, weight: weights[index] ?? 1 }));
}

const PHONE_STATE_ORDER: readonly ItemState[] = ["needs-you", "working", "blocked", "waiting"];
const PHONE_STATE_PARAMS = new Map<string, ItemState>([["needs-you", "needs-you"], ["running", "working"], ["blocked", "blocked"], ["waiting", "waiting"]]);

/** The state the phone board lists: the chosen one, else the first state with items in board order, else Needs you. */
export function phoneBoardState(counts: Readonly<Record<ItemState, number>> | undefined, chosen: string | null | undefined): ItemState {
  return (chosen ? PHONE_STATE_PARAMS.get(chosen) : undefined) ?? PHONE_STATE_ORDER.find((state) => (counts?.[state] ?? 0) > 0) ?? "needs-you";
}

/** One row of the phone's track: its stations with their grid columns, whether it has items, and where it turns down to the next row. */
export interface SnakeRow<T> {
  stations: { station: T; column: number }[];
  tall: boolean;
  turn: "right" | "left" | null;
}

/** The phone's track in rows of `perRow` stations that run left to right, then right to left, turning at the ends. */
export function snakeRows<T extends { count: number }>(stations: readonly T[], perRow = 4): SnakeRow<T>[] {
  const rows: SnakeRow<T>[] = [];
  for (let start = 0; start < stations.length; start += perRow) {
    const reversed = rows.length % 2 === 1;
    const slice = stations.slice(start, start + perRow);
    rows.push({
      stations: slice.map((station, index) => ({ station, column: reversed ? perRow - index : index + 1 })),
      tall: slice.some((station) => station.count > 0),
      turn: start + perRow < stations.length ? (reversed ? "left" : "right") : null,
    });
  }
  return rows;
}

/** A row of the phone's list: the item and the station it stands at. */
export interface PhoneListItem<T = IssueCardViewModel> { issue: T; stationId: string; stationName: string }

/** The phone's list: the items of one state, station by station in board order, that the filters leave. */
export function phoneListItems<T extends TrackCard>(
  view: { backlog: readonly T[]; stages: readonly { id: string; name: string; issues: readonly T[] }[]; boardFilters?: { repositories: readonly string[]; q: string } },
  state: ItemState,
): PhoneListItem<T>[] {
  const matches = boardFilterMatch(view.boardFilters);
  return [{ id: "backlog", name: "Backlog", issues: view.backlog }, ...view.stages].flatMap((station) => station.issues
    .filter((issue) => countedOnTrack(issue) && issue.boardState === state && matches(issue))
    .map((issue) => ({ issue, stationId: station.id, stationName: station.name })));
}

/** Done's finished items that the filters leave, as rows of the phone's list: the ones the board has loaded. */
export function phoneDoneItems<T extends TrackCard>(view: { done: { issues: readonly T[] }; boardFilters?: { repositories: readonly string[]; q: string } }): PhoneListItem<T>[] {
  const matches = boardFilterMatch(view.boardFilters);
  return view.done.issues.filter(matches).map((issue) => ({ issue, stationId: "done", stationName: "Done" }));
}

type PlacedCard = TrackCard & { id: string };

/** Where each item on the track stands: Backlog, its stage or Done, by item id. */
export function itemStations(view: { backlog: readonly PlacedCard[]; stages: readonly { id: string; issues: readonly PlacedCard[] }[]; done: { issues: readonly { id: string }[] } }): Map<string, string> {
  const stations = new Map<string, string>();
  for (const station of [{ id: "backlog", issues: view.backlog }, ...view.stages]) {
    for (const issue of station.issues) if (countedOnTrack(issue)) stations.set(issue.id, station.id);
  }
  for (const issue of view.done.issues) stations.set(issue.id, "done");
  return stations;
}

/** The items that stood at one station before a change and at another after it. */
export function stationMoves(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): { id: string; from: string; to: string }[] {
  return [...after].flatMap(([id, to]) => {
    const from = before.get(id);
    return from !== undefined && from !== to ? [{ id, from, to }] : [];
  });
}

/**
 * The keyframes of a dot travelling along the line through the centres of consecutive stations, in the order
 * travelled. Stations in one row are joined straight; between rows the line turns in a half circle on the side
 * it stands on, as the phone's track draws it. Each keyframe's offset is its share of the distance.
 */
export function travelPath(centres: readonly { x: number; y: number }[], middle: number): { transform: string; offset: number }[] {
  const points: { x: number; y: number }[] = centres.slice(0, 1);
  for (let index = 1; index < centres.length; index += 1) {
    const from = centres[index - 1]!;
    const to = centres[index]!;
    if (Math.abs(to.y - from.y) < 4) {
      points.push(to);
      continue;
    }
    const down = to.y > from.y;
    const radius = Math.abs(to.y - from.y) / 2;
    const start = down ? -Math.PI / 2 : Math.PI / 2;
    // Turning down on the right runs clockwise, on the left anticlockwise; turning up the other way round.
    const turn = (from.x > middle) === down ? 1 : -1;
    for (let step = 1; step <= 8; step += 1) {
      const angle = start + turn * Math.PI * (step / 8);
      points.push({ x: from.x + radius * Math.cos(angle), y: (from.y + to.y) / 2 + radius * Math.sin(angle) });
    }
  }
  const lengths = points.map((point, index) => index === 0 ? 0 : Math.hypot(point.x - points[index - 1]!.x, point.y - points[index - 1]!.y));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total === 0) return [];
  let travelled = 0;
  return points.map((point, index) => {
    travelled += lengths[index]!;
    return { transform: `translate(${Math.round(point.x * 10) / 10}px, ${Math.round(point.y * 10) / 10}px)`, offset: Math.round((travelled / total) * 1000) / 1000 };
  });
}

/** Why a waiting item waits, in the order its chips are drawn. */
export type WaitKind = "paused" | "repository-paused" | "ci" | "wait" | "queued";
const WAIT_ORDER: readonly WaitKind[] = ["paused", "repository-paused", "ci", "wait", "queued"];

/** A waiting chip's reason by the first rule that applies: its text, or the time it has waited since. */
export function waitReason(issue: Pick<IssueCardViewModel, "paused" | "repositoryPaused" | "waiting" | "indicators">): { kind: WaitKind; text: string; since?: string } {
  if (issue.paused) return { kind: "paused", text: "Paused" };
  if (issue.repositoryPaused) return { kind: "repository-paused", text: "Repo paused" };
  if (issue.waiting?.kind === "waiting") {
    const ci = issue.indicators.find((indicator) => indicator.id === "ci" && indicator.state === "running");
    return ci ? { kind: "ci", text: ci.progress } : { kind: "wait", text: "", since: issue.waiting.since };
  }
  return { kind: "queued", text: "" };
}

/** The open dependency a blocked item names, and how many more it waits for. */
export function blockedBy(issue: Pick<IssueCardViewModel, "dependencies">): { number: number; more: number } | null {
  const open = issue.dependencies.filter((dependency) => !dependency.satisfied);
  return open[0] ? { number: open[0].number, more: open.length - 1 } : null;
}

/** Up to this many blocked and waiting chips stand under a station; the rest are counted. */
export const STATION_CHIPS = 3;

/**
 * What stands under a station: its working cards, then at most three blocked and three waiting chips with
 * the rest counted. Items that need you stand above the track, and open parents in the Parents row.
 */
export function stationItems<T extends Pick<IssueCardViewModel, "boardState" | "children" | "paused" | "repositoryPaused" | "waiting" | "indicators">>(issues: readonly T[]) {
  const shown = issues.filter((issue) => issue.children.length === 0);
  const blocked = shown.filter((issue) => issue.boardState === "blocked");
  const waiting = shown.filter((issue) => issue.boardState === "waiting")
    .map((issue, index) => ({ issue, index, order: WAIT_ORDER.indexOf(waitReason(issue).kind) }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map(({ issue }) => issue);
  return {
    working: shown.filter((issue) => issue.boardState === "working"),
    blocked: blocked.slice(0, STATION_CHIPS),
    moreBlocked: Math.max(0, blocked.length - STATION_CHIPS),
    waiting: waiting.slice(0, STATION_CHIPS),
    moreWaiting: Math.max(0, waiting.length - STATION_CHIPS),
  };
}

/** The selection bar's sentence for an item: who works on it and since when, what holds it up, or why it waits. */
export function selectionSentence(
  issue: Pick<IssueCardViewModel, "boardState" | "reason" | "dependencies" | "paused" | "repositoryPaused" | "waiting" | "indicators">,
  run: Pick<ActiveRunViewModel, "agent" | "startedAt"> | undefined,
): { text: string; since?: string; nextCheckAt?: string } {
  if (issue.boardState === "working") return run ? { text: run.agent ?? "Conveyor", since: run.startedAt } : { text: "Working" };
  if (issue.boardState === "needs-you") return { text: issue.reason ?? "Needs you" };
  const by = issue.boardState === "blocked" ? blockedBy(issue) : null;
  if (by) return { text: `Blocked by ${by.number}${by.more > 0 ? ` and ${by.more} more` : ""}` };
  const reason = waitReason(issue);
  if (reason.kind === "paused") return { text: "Paused" };
  if (reason.kind === "repository-paused") return { text: "Repository paused" };
  if (issue.waiting?.kind === "waiting") return issue.waiting.nextCheckAt ? { text: issue.waiting.reason, nextCheckAt: issue.waiting.nextCheckAt } : { text: issue.waiting.reason };
  return { text: "Queued" };
}

/** What a Needs you card asks of the owner, by the first rule of section 4.4 that applies. */
export type NeedsYouKind = "question" | "approval" | "follow-up" | "retry-planned" | "stopped-parent" | "stopped" | "source-late";

type NeedsYouIssue = Pick<IssueCardViewModel, "id" | "approval" | "manualGates" | "stopExplanation" | "resumableRollup" | "retryable" | "awaitingSource">;

export function needsYouKind(issue: NeedsYouIssue, hasQuestion: boolean): NeedsYouKind {
  if (hasQuestion) return "question";
  if (issue.approval) return "approval";
  if (issue.manualGates?.some((gate) => gate.kind === "follow-up" && gate.waiting)) return "follow-up";
  if (issue.stopExplanation?.retryAt) return "retry-planned";
  if (issue.resumableRollup) return "stopped-parent";
  if (!issue.stopExplanation && !issue.retryable && issue.awaitingSource) return "source-late";
  return "stopped";
}

// Inside a station: approvals, stopped items, follow-ups, questions, then the rest in board order.
const NEEDS_YOU_RANK: Record<NeedsYouKind, number> = { approval: 0, "retry-planned": 1, "stopped-parent": 1, stopped: 1, "follow-up": 2, question: 3, "source-late": 4 };

/** Each station's items that need the owner, in the order its card pages through them; stations without any are left out. */
export function needsYouStations<T extends NeedsYouIssue & Pick<IssueCardViewModel, "boardState">, Q extends Pick<QuestionViewModel, "issueId">>(
  stations: readonly { id: string; issues: readonly T[] }[],
  questions: readonly Q[],
): { station: string; entries: { kind: NeedsYouKind; issue: T; question: Q | null }[] }[] {
  return stations.flatMap(({ id, issues }) => {
    const entries = issues.filter((issue) => issue.boardState === "needs-you").map((issue) => {
      const question = questions.find((candidate) => candidate.issueId === issue.id) ?? null;
      return { kind: needsYouKind(issue, question !== null), issue, question };
    }).sort((left, right) => NEEDS_YOU_RANK[left.kind] - NEEDS_YOU_RANK[right.kind]);
    return entries.length > 0 ? [{ station: id, entries }] : [];
  });
}

/** The short label of a stop option for a button, from its kind: recorded labels can be long. */
export function optionShortLabel(option: Pick<ExplanationOption, "kind" | "label" | "delayMinutes" | "stage">, stageName: (id: string) => string): string {
  if (option.kind === "retry-now") return "Retry";
  if (option.kind === "retry-later") return option.delayMinutes === null ? "Retry later" : `Retry in ${option.delayMinutes} min`;
  if (option.kind === "return") return option.stage ? `To ${stageName(option.stage)}` : "Return";
  return "Pause";
}

/**
 * Where the Needs you cards stand above the track, in pixels: each centred above its station's centre and moved
 * sideways only as far as it takes to keep a gap of 0.8% to its neighbours and to stay inside the track. A card is
 * at most 18% of the track wide, narrower when the cards would not fit side by side.
 */
export function needsYouPlacement(centres: readonly number[], width: number): { lefts: number[]; cardWidth: number } {
  const gap = width * 0.008;
  const count = centres.length;
  const cardWidth = count === 0 ? 0 : Math.min(width * 0.18, (width - (count - 1) * gap) / count);
  const lefts = centres.map((centre) => Math.min(Math.max(centre - cardWidth / 2, 0), width - cardWidth));
  for (let index = 1; index < count; index += 1) lefts[index] = Math.max(lefts[index]!, lefts[index - 1]! + cardWidth + gap);
  for (let index = count - 1; index >= 0; index -= 1) {
    const limit = index === count - 1 ? width - cardWidth : lefts[index + 1]! - cardWidth - gap;
    lefts[index] = Math.min(lefts[index]!, limit);
  }
  return { lefts, cardWidth };
}

/** The board's filters as the address gives them, and the state counts they leave. */
function boardFilterFields(items: readonly DashboardItem[], questions: readonly QuestionViewModel[], selection: BoardSelection): Pick<DashboardViewModel, "boardFilters" | "boardStates"> {
  return {
    boardFilters: { repositories: [...selection.repositoryIds], q: selection.q, state: selection.state },
    boardStates: boardStateCounts(items, questions, selection),
  };
}

type Transition = Pick<IssueJourneyTransitionViewModel, "toStage" | "fromStage" | "kind" | "status" | "createdAt" | "completedAt">;

/** The item's completed transitions, oldest first. */
function completedInOrder(transitions: readonly Transition[]): Transition[] {
  return transitions
    .filter((transition) => transition.status === "completed")
    .map((transition, index) => ({ transition, index, at: Date.parse(transition.completedAt ?? transition.createdAt) }))
    .sort((left, right) => left.at - right.at || left.index - right.index)
    .map(({ transition }) => transition);
}

/**
 * How long the item stayed at each stage, in milliseconds, from its Journey: each completed transition into a stage
 * starts a stay that the next transition into another stage ends, and the stays are summed per stage. The stage the
 * item is at counts up to `now`. A stage it never entered has no entry.
 */
export function stationTimes(transitions: readonly Transition[], now: number): Map<string, number> {
  const times = new Map<string, number>();
  let current: { stage: string; since: number } | null = null;
  const leave = (at: number) => {
    if (current) times.set(current.stage, (times.get(current.stage) ?? 0) + Math.max(0, at - current.since));
  };
  for (const transition of completedInOrder(transitions)) {
    if (current && transition.toStage === current.stage) continue;
    const at = Date.parse(transition.completedAt ?? transition.createdAt);
    leave(at);
    current = transition.toStage ? { stage: transition.toStage, since: at } : null;
  }
  leave(now);
  return times;
}

/** The returns the Journey records, one entry per pair of stages with how many times the item was sent from one to the other. */
export function returnArcs(transitions: readonly Transition[]): { from: string; to: string; count: number }[] {
  const arcs = new Map<string, { from: string; to: string; count: number }>();
  for (const transition of completedInOrder(transitions)) {
    if (transition.kind !== "correction" || !transition.fromStage || !transition.toStage) continue;
    const key = JSON.stringify([transition.fromStage, transition.toStage]);
    const arc = arcs.get(key) ?? { from: transition.fromStage, to: transition.toStage, count: 0 };
    arc.count += 1;
    arcs.set(key, arc);
  }
  return [...arcs.values()];
}

/** A station of an item's own track: Backlog, each stage of its pipeline, then Done. */
export interface TrackStation {
  kind: "backlog" | "stage" | "done";
  /** The stage's id for a stage; null for Backlog and Done. */
  stageId: string | null;
  name: string;
  status: "passed" | "current" | "ahead";
}

/** The stations of the item's pipeline, marked passed, current or ahead by where the item is placed. */
export function trackStations(item: Pick<DashboardItem, "placement" | "column">, stages: readonly { id: string; name: string }[]): TrackStation[] {
  const stations: Omit<TrackStation, "status">[] = [
    { kind: "backlog", stageId: null, name: "Backlog" },
    ...stages.map((stage) => ({ kind: "stage" as const, stageId: stage.id, name: stage.name })),
    { kind: "done", stageId: null, name: "Done" },
  ];
  const current = stations.findIndex((station) =>
    item.placement === "stage" ? station.kind === "stage" && station.stageId === item.column : station.kind === item.placement);
  return stations.map((station, index) => ({
    ...station,
    status: current < 0 || index > current ? "ahead" : index === current ? "current" : "passed",
  }));
}

/**
 * How many of a parent's children stand at each station of its track. A child's station counts along the parent's own
 * line, so a child whose line has another length is left out rather than placed at the wrong station.
 */
export function childrenPerStation(children: readonly { station?: { index: number; count: number } }[], stations: number): number[] {
  const counts = Array.from({ length: stations }, () => 0);
  for (const child of children) {
    if (child.station?.count !== stations) continue;
    counts[child.station.index] = (counts[child.station.index] ?? 0) + 1;
  }
  return counts;
}

/** What the address bar selects. */
export interface BoardSelection {
  view: AppView;
  /** The repository a repository page shows. */
  repositoryId: string | null;
  /** The Graph's stage filter. */
  graphStage: string | null;
  /** The agent whose profile is open on Team. */
  agentId: string | null;
  /** The Operator run shown, or null for the latest. */
  runId: string | null;
  /** The worker whose page is shown, by name. */
  workerName: string | null;
  repositoryIds: readonly string[];
  q: string;
  state: string | null;
  /** The item whose details are open, by repository and number. */
  issue: { repository: string; number: number } | null;
  /** How many finished items Done shows. */
  doneLimit: number;
}

export const DEFAULT_DONE_LIMIT = 20;

const ITEM_PATH = /^\/issues\/([^/]+)\/([1-9]\d*)(?:\/(conversation|journey|logs))?\/?$/;

/** The dashboard path a link points at, or null for an address the application does not show (login, files, …). */
export function dashboardPath(pathname: string): string | null {
  if (pathname === "/" || pathname === "/board") return pathname;
  if (["/graph", "/recent", "/attention", "/repositories", "/team", "/reports", "/operator", "/accounts", "/profile", "/settings/notifications", "/about"].includes(pathname)) return pathname;
  if (/^\/(team|reports|operator\/runs|repositories)\/[^/]+$/.test(pathname) || ITEM_PATH.test(pathname) || WORKER_PATH.test(pathname)) return pathname;
  return null;
}

/** Whether a dashboard path opens an item's details. */
export function isItemPath(pathname: string): boolean {
  return ITEM_PATH.test(pathname);
}

/** The tab an item address opens on: `/logs` is Logs, anything else the Story (`/conversation` and `/journey` filter it). */
export function itemTabOf(pathname: string): "story" | "findings" | "activity" {
  const tab = ITEM_PATH.exec(pathname)?.[3];
  return tab === "logs" ? "activity" : "story";
}

export type StoryFilter = "all" | "messages" | "moves";

/** The Story filter an item address opens with: `/conversation` shows the messages, `/journey` the moves. */
export function storyFilterOf(pathname: string): StoryFilter {
  const tab = ITEM_PATH.exec(pathname)?.[3];
  return tab === "conversation" ? "messages" : tab === "journey" ? "moves" : "all";
}

/** One row of an item's Story: a conversation message, a stage move, or a native review ignored by the trust safeguards. */
export type StoryRow =
  | { kind: "message"; key: string; at: string; message: IssueConversationMessageViewModel }
  | { kind: "move"; key: string; at: string; transition: IssueJourneyTransitionViewModel }
  | { kind: "ignored-review"; key: string; at: string; review: SkippedReviewViewModel };

/** The conversation and the journey as one list, newest first, narrowed by the filter (ignored reviews count as moves). */
export function storyRows(
  messages: readonly IssueConversationMessageViewModel[],
  transitions: readonly IssueJourneyTransitionViewModel[],
  reviews: readonly SkippedReviewViewModel[],
  filter: StoryFilter,
): StoryRow[] {
  const rows: StoryRow[] = [];
  if (filter !== "moves") for (const message of messages) rows.push({ kind: "message", key: `message:${message.id}`, at: message.createdAt, message });
  if (filter !== "messages") {
    for (const transition of transitions) rows.push({ kind: "move", key: `move:${transition.id}`, at: transition.createdAt, transition });
    for (const review of reviews) rows.push({ kind: "ignored-review", key: `review:${review.url}:${review.skippedAt}`, at: review.skippedAt, review });
  }
  return rows.map((row, index) => ({ row, index, time: Date.parse(row.at) }))
    .sort((left, right) => (Number.isNaN(right.time) ? 0 : right.time) - (Number.isNaN(left.time) ? 0 : left.time) || right.index - left.index)
    .map((entry) => entry.row);
}

/** The first line of a Markdown message with its marks taken out, for a closed Story row. */
export function plainFirstLine(markdown: string): string {
  const line = markdown.split("\n").map((candidate) => candidate.trim()).find((candidate) => candidate.length > 0 && !/^(```|~~~|---+|\*\*\*+)$/.test(candidate)) ?? "";
  return line
    .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|\*|_|~~|`)(?=\S)([^]*?\S)\1/g, "$2")
    .replace(/`/g, "")
    .trim();
}

const PRIORITY_ORDER: Record<string, number> = { P1: 1, P2: 2, P3: 3 };

/** Findings as the Findings tab lists them: open ones first, then by priority (none last), keeping the stored order otherwise. */
export function orderedFindings(findings: readonly FindingViewModel[]): FindingViewModel[] {
  const rank = (finding: FindingViewModel) => [finding.state === "open" ? 0 : 1, PRIORITY_ORDER[finding.priority ?? ""] ?? 4] as const;
  return findings.map((finding, index) => ({ finding, index, rank: rank(finding) }))
    .sort((left, right) => left.rank[0] - right.rank[0] || left.rank[1] - right.rank[1] || left.index - right.index)
    .map((entry) => entry.finding);
}

type ViewRoute = { view: AppView; repositoryId: string | null; agentId: string | null; runId: string | null; workerName: string | null };

const decoded = (value: string | undefined): string | null => {
  try { return value === undefined ? null : decodeURIComponent(value); } catch { return null; }
};

function viewOf(pathname: string): ViewRoute {
  const path = pathname.replace(/\/+$/, "") || "/";
  const route = (view: AppView, extra: Partial<ViewRoute> = {}): ViewRoute => ({ view, repositoryId: null, agentId: null, runId: null, workerName: null, ...extra });
  const simple: Record<string, AppView> = {
    "/graph": "graph", "/recent": "recent", "/attention": "attention", "/repositories": "repositories",
    "/team": "team", "/reports": "reports", "/operator": "agent", "/accounts": "accounts",
    "/profile": "profile", "/settings/notifications": "notifications", "/about": "about",
  };
  const named = simple[path];
  if (named) return route(named);
  const repository = /^\/repositories\/([^/]+)$/.exec(path);
  if (repository) {
    const id = decoded(repository[1]);
    return id === null ? route("repositories") : route("repository", { repositoryId: id });
  }
  const agent = /^\/team\/([^/]+)$/.exec(path);
  if (agent) return route("team", { agentId: decoded(agent[1]) });
  const report = /^\/reports\/([^/]+)$/.exec(path);
  if (report) return route("reports", { repositoryId: decoded(report[1]) });
  const worker = WORKER_PATH.exec(path);
  if (worker) return route("worker", { workerName: worker[1]! });
  const run = /^\/operator\/runs\/([A-Za-z0-9-]{1,100})$/.exec(path);
  if (run) return route("agent", { runId: run[1]! });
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
    if (selection.repositoryId) query.set("repository", selection.repositoryId);
  }
  if (selection.view === "agent" && selection.runId) query.set("run", selection.runId);
  const text = query.toString();
  return `/api/v1/views/${name}${text ? `?${text}` : ""}`;
}

/**
 * Reads the selection from a dashboard URL (`/`, `/graph`, `/issues/<repository>/<number>`, …). An
 * item opens over the view it was opened from (`background`), or over the board.
 */
export function boardSelectionFromUrl(url: URL, background: string | null = null): BoardSelection {
  const issue = ITEM_PATH.exec(url.pathname);
  const viewPath = issue && background !== null && dashboardPath(background) !== null && !ITEM_PATH.test(background) ? background : url.pathname;
  const doneLimit = Number(url.searchParams.get("doneLimit"));
  const stages = url.searchParams.getAll("stage");
  return {
    ...viewOf(viewPath),
    graphStage: stages.length === 1 && stages[0]!.length > 0 && stages[0]!.length <= 200 ? stages[0]! : null,
    repositoryIds: [...new Set(url.searchParams.getAll("repo").filter((id) => id.length > 0 && id.length <= 200))],
    q: (url.searchParams.get("q") ?? "").slice(0, 200),
    state: url.searchParams.get("state"),
    issue: issue ? { repository: decodeURIComponent(issue[1]!), number: Number(issue[2]) } : null,
    doneLimit: Number.isSafeInteger(doneLimit) && doneLimit > 0 ? Math.min(doneLimit, 500) : DEFAULT_DONE_LIMIT,
  };
}

const byOrder = (left: DashboardItem, right: DashboardItem) => left.order - right.order;

/**
 * The Graph for its filters, as the server builds it: the current items that match, plus every item
 * directly related to one of them as context, and the relationships that touch a matching item.
 */
export function filteredGraph(graph: GraphViewModel, repositoryIds: readonly string[], stage: string | null): GraphViewModel {
  if (repositoryIds.length === 0 && stage === null) return graph;
  const repositories = new Set(repositoryIds);
  const current = new Set(graph.nodes
    .filter((node) => !node.context && (repositories.size === 0 || repositories.has(node.repository)) && (stage === null || node.stageId === stage))
    .map((node) => node.id));
  const relationships = graph.relationships.filter((relationship) => current.has(relationship.from) || current.has(relationship.to));
  const shown = new Set([...current, ...relationships.flatMap((relationship) => [relationship.from, relationship.to])]);
  return {
    nodes: graph.nodes.filter((node) => shown.has(node.id)).map((node) => ({ ...node, context: !current.has(node.id) })),
    relationships,
  };
}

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

function card(item: DashboardItem, csrfToken: string, questions: readonly Pick<QuestionViewModel, "issueId">[] = []): IssueCardViewModel {
  const { placement: _placement, column: _column, order: _order, needsYou: _needsYou, conversation: _conversation, ...rest } = item;
  return { ...rest, csrfToken, ...(item.placement === "done" ? {} : { boardState: itemState(item, questions) }) };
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
}): DashboardViewModel {
  const { model, account, csrfToken, selection } = input;
  const items = Object.values(model.items);
  const questions = Object.values(model.questions);
  const cards = (list: DashboardItem[]) => list.sort(byOrder).map((item) => card(item, csrfToken, questions));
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
    ...boardFilterFields(items, questions, selection),
    graphFilters: {
      repositories: [...selection.repositoryIds],
      stage: selection.graphStage,
      stages: stages.map((stage) => ({ id: stage.id, name: stage.name })),
    },
    ...(selection.view === "recent" && input.recent ? { recent: input.recent } : {}),
    graph: selection.view === "graph" ? filteredGraph(model.graph, selection.repositoryIds, selection.graphStage) : model.graph,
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
    needsYou: cards(items.filter((item) => item.needsYou)),
    systemWarnings: model.system.systemWarnings,
    repositories: Object.values(model.repositories),
    restrictedRepositories: Object.values(model.restrictedRepositories),
    steering: { ...model.system.steering, selected: null },
    selectedIssue: selected ? card(selected, csrfToken, questions) : outside,
    csrfToken,
    account,
    ...(input.viewData ?? {}),
    ...(input.viewData?.steering ? {} : { steering: { ...model.system.steering, selected: null } }),
    ...viewStatusOf(selection, input.viewStatus),
  };
}

/** The server status line, as the header shows it. */
export type ServerStatus = SystemStatusViewModel | null;
