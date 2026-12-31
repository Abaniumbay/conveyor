// The Reports view's trends and breakdowns: what moved, waited and stood still in each day, week or
// month of the period, tokens per harness, time per stage and the items sent back most. Every figure is
// computed from the facts `reports.ts` loads, read-only.

import type { ConveyorConfig } from "../config/load";
import { isNativeStage } from "../config/schema";
import type { ReportIssueRow, ReportQuestionRow, ReportRunRow, ReportTransitionRow, ReportWaitRow } from "../db/reports";
import { displayName } from "../tasks/agent-support";
import type {
  ReportProviderRow,
  ReportRepositoryCalls,
  ReportReturnItem,
  ReportReturns,
  ReportStageTimeRow,
  ReportTrendPoint,
} from "../web/types";

const DAY = 86_400_000;
const NOT_IN_PROGRESS = new Set(["done", "unlisted", "closed"]);

/** Everything about one item the report needs, over its whole life. */
export interface ItemFacts {
  issue: ReportIssueRow;
  enrolledAt: string | null;
  finishedAt: string | null;
  runs: ReportRunRow[];
  /** Its completed transitions, oldest first. */
  transitions: ReportTransitionRow[];
  waits: ReportWaitRow[];
  questions: ReportQuestionRow[];
  agentMs: number;
  tokens: number;
  checksWaitMs: number;
  waitingForYouMs: number;
  returns: number;
  stops: number;
}

export const ms = (iso: string) => Date.parse(iso);
export const runMs = (run: ReportRunRow, now: number) => Math.max(0, (run.finished_at ? ms(run.finished_at) : now) - ms(run.started_at));
const tokensOf = (run: ReportRunRow) => (run.input_tokens ?? 0) + (run.output_tokens ?? 0);
const average = (values: readonly number[]) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
const isDelivery = (transition: ReportTransitionRow) => transition.kind === "advance" && transition.from_stage !== null && transition.from_stage === transition.to_stage;
const leadOf = (item: ItemFacts) => (item.finishedAt && item.enrolledAt ? Math.max(0, ms(item.finishedAt) - ms(item.enrolledAt)) : null);

export const inProgress = (item: ItemFacts) => item.issue.source_state === "open" && item.finishedAt === null && item.enrolledAt !== null
  && !NOT_IN_PROGRESS.has(item.issue.projected_state ?? "");

/** Days for a period up to about six weeks, weeks up to about a year, months beyond. */
export function granularityOf(start: number, end: number): "day" | "week" | "month" {
  const span = end - start;
  return span <= 45 * DAY ? "day" : span <= 400 * DAY ? "week" : "month";
}

/** The start of the UTC day, ISO week (Monday) or month holding `time`. */
function stepStart(time: number, granularity: "day" | "week" | "month"): number {
  const date = new Date(time);
  if (granularity === "month") return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return granularity === "day" ? day : day - ((date.getUTCDay() + 6) % 7) * DAY;
}

function nextStep(start: number, granularity: "day" | "week" | "month"): number {
  if (granularity === "day") return start + DAY;
  if (granularity === "week") return start + 7 * DAY;
  const date = new Date(start);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/** The starts of every step from the one holding `from` to the one holding `to`. */
export function stepStarts(from: number, to: number, granularity: "day" | "week" | "month"): number[] {
  const starts: number[] = [];
  for (let start = stepStart(from, granularity); start <= to; start = nextStep(start, granularity)) starts.push(start);
  return starts;
}

/** The step holding `time`, or -1 before the first. */
function stepOf(starts: readonly number[], time: number): number {
  let low = 0;
  let high = starts.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (starts[middle]! <= time) { found = middle; low = middle + 1; } else high = middle - 1;
  }
  return found;
}

/** Which configured task each (stage, task instance) of the repositories runs, so a wait can tell CI from the rest. */
export function taskOfInstance(config: ConveyorConfig, repositoryIds: readonly string[]): (stage: string, instance: string) => string {
  const tasks = new Map<string, string>();
  for (const id of repositoryIds) {
    for (const stage of config.pipelines[config.repositories[id]?.pipeline ?? ""]?.stages ?? []) {
      if (!isNativeStage(stage)) continue;
      for (const entry of [...stage.actions, ...stage.exitGate]) tasks.set(`${stage.id}\u0000${entry.id ?? entry.task}`, entry.task);
    }
  }
  return (stage, instance) => tasks.get(`${stage}\u0000${instance}`) ?? instance;
}

interface TrendInput {
  items: readonly ItemFacts[];
  starts: readonly number[];
  since: number;
  now: number;
  taskOf: (stage: string, instance: string) => string;
}

type TrendPoint = ReportTrendPoint & { leads: number[] };

function emptyPoint(start: number): TrendPoint {
  return {
    start: new Date(start).toISOString().slice(0, 10),
    moved: 0, delivered: 0, returns: 0, stops: 0, questions: 0, tokens: 0, ciWaitMs: 0, otherWaitMs: 0, agentMs: 0, avgLeadMs: null, leads: [],
  };
}

/** Counts one transition in its step: a forward move, a return or a stop. */
function addTransition(point: TrendPoint, transition: ItemFacts["transitions"][number]) {
  if (transition.kind === "advance" && transition.from_stage !== null && !isDelivery(transition)) point.moved += 1;
  else if (transition.kind === "correction") point.returns += 1;
  else if (transition.kind === "stopped") point.stops += 1;
}

/** Adds one wait to its step, as CI's or as another's. */
function addWait(point: TrendPoint, wait: ItemFacts["waits"][number], input: TrendInput) {
  const waited = Math.max(0, ms(wait.updated_at) - ms(wait.pending_since));
  if (input.taskOf(wait.stage, wait.task_instance_id).startsWith("ci.")) point.ciWaitMs += waited;
  else point.otherWaitMs += waited;
}

/** Adds one item's events of the period to the steps they happened in. */
function addItem(points: TrendPoint[], item: ItemFacts, input: TrendInput) {
  const pointAt = (iso: string): TrendPoint | undefined => {
    const time = ms(iso);
    return time < input.since ? undefined : points[stepOf(input.starts, time)];
  };
  for (const transition of item.transitions) {
    const point = pointAt(transition.created_at);
    if (point) addTransition(point, transition);
  }
  const delivered = item.finishedAt ? pointAt(item.finishedAt) : undefined;
  if (delivered) {
    delivered.delivered += 1;
    delivered.leads.push(leadOf(item) ?? 0);
  }
  for (const question of item.questions) {
    const point = pointAt(question.created_at);
    if (point) point.questions += 1;
  }
  for (const run of item.runs) {
    const point = pointAt(run.started_at);
    if (!point) continue;
    point.tokens += tokensOf(run);
    point.agentMs += runMs(run, input.now);
  }
  for (const wait of item.waits) {
    const point = pointAt(wait.pending_since);
    if (point) addWait(point, wait, input);
  }
}

/** The period step by step: what moved, came back, stopped, waited and ran in each. */
export function trend(input: TrendInput): ReportTrendPoint[] {
  const points = input.starts.map(emptyPoint);
  for (const item of input.items) {
    addItem(points, item, input);
  }
  return points.map(({ leads, ...point }) => ({ ...point, avgLeadMs: average(leads) }));
}

/** Tokens of the period's runs per harness type, and per repository within it, most tokens first. */
export function providers(items: readonly ItemFacts[], since: string | null, config: ConveyorConfig): ReportProviderRow[] {
  const providerOf = (agent: string | null) => {
    const runner = agent ? config.agents[agent]?.runner : undefined;
    return (runner ? config.runners[runner]?.type : undefined) ?? "unknown";
  };
  const rows = new Map<string, { runs: number; inputTokens: number; outputTokens: number; cachedTokens: number; repositories: Map<string, number> }>();
  for (const item of items) for (const run of item.runs) {
    if (since !== null && run.started_at < since) continue;
    const key = providerOf(run.agent_id);
    const row = rows.get(key) ?? { runs: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, repositories: new Map<string, number>() };
    row.runs += 1;
    row.inputTokens += run.input_tokens ?? 0;
    row.outputTokens += run.output_tokens ?? 0;
    row.cachedTokens += run.cached_tokens ?? 0;
    row.repositories.set(item.issue.repository_id, (row.repositories.get(item.issue.repository_id) ?? 0) + tokensOf(run));
    rows.set(key, row);
  }
  return [...rows.entries()]
    .map(([provider, row]) => ({
      provider, runs: row.runs, inputTokens: row.inputTokens, outputTokens: row.outputTokens, cachedTokens: row.cachedTokens,
      byRepository: [...row.repositories.entries()].map(([id, tokens]) => ({ id, tokens })).sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || a.provider.localeCompare(b.provider));
}

/** The stages of the repositories' pipelines in pipeline order, with their configured names. */
export function stageOrder(config: ConveyorConfig, repositoryIds: readonly string[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const id of repositoryIds) {
    for (const stage of config.pipelines[config.repositories[id]?.pipeline ?? ""]?.stages ?? []) {
      if (!names.has(stage.id)) names.set(stage.id, stage.name ?? displayName(stage.id));
    }
  }
  return names;
}

/** Each visit of an item to a stage, from arriving until it moved on, was delivered or (still there) now. */
function stageVisits(item: ItemFacts, now: number): Array<{ stage: string; from: number; to: number }> {
  const visits: Array<{ stage: string; from: number; to: number }> = [];
  let current: { stage: string; from: number } | null = null;
  for (const transition of item.transitions) {
    const time = ms(transition.created_at);
    const arrives = transition.to_stage !== null && transition.to_stage !== current?.stage && !isDelivery(transition);
    if (current && (arrives || isDelivery(transition))) {
      visits.push({ ...current, to: time });
      current = null;
    }
    if (arrives) current = { stage: transition.to_stage!, from: time };
  }
  if (current && item.finishedAt === null) visits.push({ ...current, to: now });
  return visits;
}

/** Time per stage: visits that ended in the period count whole, per item that made them. */
export function stageTime(items: readonly ItemFacts[], since: string | null, now: number, names: Map<string, string>): ReportStageTimeRow[] {
  const sinceMs = since === null ? -Infinity : ms(since);
  const rows = new Map<string, { wall: Map<string, number>; agent: Map<string, number>; returnsFrom: number }>();
  const row = (stage: string) => {
    const existing = rows.get(stage);
    if (existing) return existing;
    const created = { wall: new Map<string, number>(), agent: new Map<string, number>(), returnsFrom: 0 };
    rows.set(stage, created);
    return created;
  };
  for (const item of items) {
    for (const visit of stageVisits(item, now)) {
      if (visit.to < sinceMs) continue;
      const wall = row(visit.stage).wall;
      wall.set(item.issue.id, (wall.get(item.issue.id) ?? 0) + Math.max(0, visit.to - visit.from));
    }
    for (const run of item.runs) {
      if (ms(run.started_at) < sinceMs) continue;
      const agent = row(run.stage_id).agent;
      agent.set(item.issue.id, (agent.get(item.issue.id) ?? 0) + runMs(run, now));
    }
    for (const transition of item.transitions) {
      if (transition.kind === "correction" && transition.from_stage !== null && ms(transition.created_at) >= sinceMs) row(transition.from_stage).returnsFrom += 1;
    }
  }
  const ids = [...[...names.keys()].filter((id) => rows.has(id)), ...[...rows.keys()].filter((id) => !names.has(id)).sort()];
  return ids.map((id) => {
    const { wall, agent, returnsFrom } = rows.get(id)!;
    return {
      id,
      name: names.get(id) ?? displayName(id),
      items: new Set([...wall.keys(), ...agent.keys()]).size,
      avgMs: average([...wall.values()]),
      avgAgentMs: average([...agent.values()]),
      returnsFrom,
    };
  });
}

/** How often the items active in the period were sent back in it, and the ten sent back most. */
export function returnsOf(items: readonly ItemFacts[], since: string | null): ReportReturns {
  const inPeriod = (iso: string) => since === null || iso >= since;
  const active = items.filter((item) => inProgress(item) || (item.finishedAt !== null && inPeriod(item.finishedAt)) || item.transitions.some((transition) => inPeriod(transition.created_at)));
  const counted = active.map((item) => ({
    item,
    returns: item.transitions.filter((transition) => transition.kind === "correction" && inPeriod(transition.created_at)).length,
    stops: item.transitions.filter((transition) => transition.kind === "stopped" && inPeriod(transition.created_at)).length,
  }));
  const buckets = { "0": 0, "1": 0, "2": 0, "3+": 0 };
  for (const { returns } of counted) buckets[returns >= 3 ? "3+" : (String(returns) as "0" | "1" | "2")] += 1;
  const most: ReportReturnItem[] = counted.filter(({ returns }) => returns > 0)
    .sort((a, b) => b.returns - a.returns || b.stops - a.stops || b.item.issue.source_number - a.item.issue.source_number)
    .slice(0, 10)
    .map(({ item, returns, stops }) => ({
      repository: item.issue.repository_id, number: item.issue.source_number, title: item.issue.title, returns, stops, delivered: item.finishedAt !== null,
    }));
  return { distribution: (["0", "1", "2", "3+"] as const).map((returns) => ({ returns, items: buckets[returns] })), most };
}

/** The stops that started and the questions agents asked in the period, in each repository. */
export function callsOf(items: readonly ItemFacts[], since: string | null, repositories: readonly string[]): ReportRepositoryCalls[] {
  const inPeriod = (iso: string) => since === null || iso >= since;
  return repositories.map((id) => {
    const own = items.filter((item) => item.issue.repository_id === id);
    return {
      id,
      stops: own.reduce((total, item) => total + item.transitions.filter((transition) => transition.kind === "stopped" && inPeriod(transition.created_at)).length, 0),
      questions: own.reduce((total, item) => total + item.questions.filter((question) => inPeriod(question.created_at)).length, 0),
    };
  });
}
