// The delivery autonomy figures of the Reports page and `conveyor report delivery`: how many merged items got from
// enrolment to merge without a stop, without a person, why items stopped, who got them going again, what was sent back
// and how long checks ran again on unchanged code. Everything is read from the store; nothing here writes, calls GitHub
// or asks a model. The cohort of a period is the items with a recorded merge in it, counted once, leaving out roll-up
// parents (their children carry the work) and items closed without a merge (they have no merge).

import type { ConveyorConfig } from "../config/load";
import { NOT_RECORDED, STOP_CAUSES } from "../core/stop-cause";
import type { ReportStore } from "../db/ports";
import type { ClearanceActor, DeliveryDrilldown, DeliveryEntry, DeliveryReport, DeliveryShare, ReportPeriod } from "../web/types";

const DAY = 86_400_000;
const PERIOD_MS: Record<Exclude<ReportPeriod, "all">, number> = { "7d": 7 * DAY, "30d": 30 * DAY, "90d": 90 * DAY, "12m": 365 * DAY };
const ACTORS: readonly ClearanceActor[] = ["Conveyor", "Operator", "Person", "Not recorded"];
const PERSON_KINDS = new Set(["user", "cli"]);
/** An event that shows the clearing of a stop may come just after the journey entry the reconcile wrote for it. */
const CLEARING_SLACK_MS = 60_000;

/** The chosen period: preset windows end at the request; chosen dates are whole UTC days, the last one included. */
export type DeliveryScope =
  | { kind: "period"; period: ReportPeriod }
  | { kind: "dates"; from: string; to: string };

interface Range { from: number | null; to: number }

/** Parses `YYYY-MM-DD` as a real calendar date; null for anything else. */
export function parseReportDate(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const at = Date.parse(`${text}T00:00:00.000Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== text ? null : at;
}

/** The merges counted and the equally long period right before them (none for all time). */
export function deliveryRanges(scope: DeliveryScope, now: number): { selected: Range; previous: Range | null } {
  if (scope.kind === "dates") {
    const from = parseReportDate(scope.from);
    const last = parseReportDate(scope.to);
    if (from === null || last === null) throw new Error("dates must be YYYY-MM-DD");
    const to = last + DAY;
    if (to <= from) throw new Error("the end date is before the start date");
    return { selected: { from, to }, previous: { from: from - (to - from), to: from } };
  }
  if (scope.period === "all") return { selected: { from: null, to: now + 1 }, previous: null };
  const length = PERIOD_MS[scope.period];
  return { selected: { from: now - length, to: now + 1 }, previous: { from: now - 2 * length, to: now - length } };
}

const within = (at: number, range: Range) => (range.from === null || at >= range.from) && at < range.to;
const at = (iso: string) => Date.parse(iso);
const share = (count: number, of: number): DeliveryShare => ({ count, of, share: of === 0 ? null : count / of });

interface Issue { id: string; repository: string; number: number; title: string }
interface Stop { id: string; issue: Issue; at: number; cause: string; clearedAt: number | null; clearedBy: ClearanceActor | null }
interface CohortItem { issue: Issue; mergedAt: number; stopFree: boolean; withoutPerson: boolean; partial: boolean }

interface Facts {
  cohort(range: Range): CohortItem[];
  stops: Stop[];
  returns: Array<{ at: number; repository: string; stage: string; reason: string }>;
  checks: Array<{ at: number; repository: string; ms: number }>;
}

/** The actor an event stands for when it clears a stop or moves an item on. */
function actorOf(type: string, kind: string): ClearanceActor {
  if (type === "item.workflowLabelsEdited" || PERSON_KINDS.has(kind)) return "Person";
  return kind === "agent" ? "Operator" : kind === "system" ? "Conveyor" : "Not recorded";
}

function loadFacts(store: ReportStore, repository: string | null, repositories: readonly string[]): Facts {
  const queries = store.reports();
  const issues = new Map<string, Issue>();
  for (const row of queries.issues()) {
    if (repositories.includes(row.repository_id) && (repository === null || row.repository_id === repository)) {
      issues.set(row.id, { id: row.id, repository: row.repository_id, number: row.source_number, title: row.title });
    }
  }
  const enrolled = new Map(queries.firstEnrollments().map((row) => [row.issue_id, at(row.started_at)]));
  const journey = queries.journey().filter((row) => issues.has(row.issue_id));
  const eventsOf = new Map<string, Array<{ at: number; type: string; kind: string }>>();
  for (const row of queries.actorEvents()) {
    if (!issues.has(row.issue_id)) continue;
    eventsOf.set(row.issue_id, [...(eventsOf.get(row.issue_id) ?? []), { at: at(row.occurred_at), type: row.type, kind: row.actor_kind }]);
  }
  const journeyOf = new Map<string, typeof journey>();
  for (const row of journey) journeyOf.set(row.issue_id, [...(journeyOf.get(row.issue_id) ?? []), row]);

  // Stops, each with who cleared it: the first requeue, answer or label edit after it and before the next stop, else the
  // entry that moved the item on, whose actor nobody recorded.
  const stops: Stop[] = [];
  const stopTimes = new Map<string, number[]>();
  for (const [issueId, rows] of journeyOf) {
    const issue = issues.get(issueId)!;
    const events = eventsOf.get(issueId) ?? [];
    rows.forEach((row, index) => {
      if (row.kind !== "stopped") return;
      const start = at(row.created_at);
      stopTimes.set(issueId, [...(stopTimes.get(issueId) ?? []), start]);
      const next = rows.slice(index + 1).find((later) => later.kind === "stopped");
      const limit = next ? at(next.created_at) : Number.POSITIVE_INFINITY;
      const moved = rows.slice(index + 1).find((later) => later.kind !== "stopped" && at(later.created_at) < limit);
      const movedAt = moved ? at(moved.created_at) : null;
      const clearing = events.find((event) => event.at >= start && event.at < limit && (movedAt === null || event.at <= movedAt + CLEARING_SLACK_MS));
      let clearedAt: number | null = null;
      let clearedBy: ClearanceActor | null = null;
      if (clearing) { clearedAt = clearing.at; clearedBy = actorOf(clearing.type, clearing.kind); }
      else if (moved) { clearedAt = movedAt; clearedBy = "Not recorded"; }
      else if (next) { clearedAt = limit; clearedBy = "Not recorded"; }
      stops.push({ id: row.id, issue, at: start, cause: row.cause ?? NOT_RECORDED, clearedAt, clearedBy });
    });
  }

  const returns = journey.filter((row) => row.kind === "correction").map((row) => ({
    at: at(row.created_at), repository: issues.get(row.issue_id)!.repository, stage: row.from_stage ?? "unknown", reason: row.gate ?? NOT_RECORDED,
  }));

  // Merges, one per item and range: its latest merge in the range ends the item's run through the pipeline.
  const merges = new Map<string, number[]>();
  for (const row of queries.merges(repository)) {
    if (row.rollup_parent === 1 || !issues.has(row.issue_id)) continue;
    merges.set(row.issue_id, [...(merges.get(row.issue_id) ?? []), at(row.merged_at)]);
  }
  const first = queries.firstEventAt([...merges.keys()]);

  const cohort = (range: Range): CohortItem[] => [...merges].flatMap(([issueId, times]) => {
    const inRange = times.filter((time) => within(time, range));
    if (inRange.length === 0) return [];
    const mergedAt = Math.max(...inRange);
    const issue = issues.get(issueId)!;
    const from = enrolled.get(issueId) ?? at(journeyOf.get(issueId)?.[0]?.created_at ?? new Date(mergedAt).toISOString());
    const inWindow = (time: number) => time >= from && time <= mergedAt;
    const firstEvent = first.get(issueId);
    return [{
      issue, mergedAt,
      stopFree: !(stopTimes.get(issueId) ?? []).some(inWindow),
      withoutPerson: !(eventsOf.get(issueId) ?? []).some((event) => inWindow(event.at) && actorOf(event.type, event.kind) === "Person"),
      partial: firstEvent === undefined || at(firstEvent) > from,
    }];
  });

  // Check runs again on the same code as the run before them, from CI runs and from script steps.
  const checks: Facts["checks"] = [];
  const repositoryOf = (issueId: string) => issues.get(issueId)?.repository;
  const ci = new Map<string, ReturnType<typeof queries.ciChecks>>();
  for (const row of queries.ciChecks()) if (issues.has(row.item_id)) ci.set(`${row.item_id}\0${row.name}`, [...(ci.get(`${row.item_id}\0${row.name}`) ?? []), row]);
  for (const runs of ci.values()) {
    runs.sort((a, b) => (a.completed_at ?? "").localeCompare(b.completed_at ?? "") || a.run_id.localeCompare(b.run_id));
    runs.forEach((run, index) => {
      const before = runs[index - 1];
      if (!before || before.head_sha !== run.head_sha || !run.started_at || !run.completed_at) return;
      checks.push({ at: at(run.completed_at), repository: repositoryOf(run.item_id)!, ms: Math.max(0, at(run.completed_at) - at(run.started_at)) });
    });
  }
  const scripts = new Map<string, ReturnType<typeof queries.scriptChecks>>();
  for (const row of queries.scriptChecks()) if (issues.has(row.item_id)) scripts.set(`${row.item_id}\0${row.stage_id}\0${row.step_id}`, [...(scripts.get(`${row.item_id}\0${row.stage_id}\0${row.step_id}`) ?? []), row]);
  for (const runs of scripts.values()) {
    runs.sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id));
    runs.forEach((run, index) => {
      const before = runs[index - 1];
      if (!before || before.code_ref === null || before.code_ref !== run.code_ref || !run.finished_at) return;
      checks.push({ at: at(run.finished_at), repository: repositoryOf(run.item_id)!, ms: Math.max(0, at(run.finished_at) - at(run.started_at)) });
    });
  }
  return { cohort, stops, returns, checks };
}

const median = (values: number[]) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

function causeOrder(cause: string): number {
  const index = (STOP_CAUSES as readonly string[]).indexOf(cause);
  return index === -1 ? STOP_CAUSES.length : index;
}

export interface DeliveryInput {
  store: ReportStore;
  config: ConveyorConfig;
  repository: string | null;
  scope: DeliveryScope;
  now: Date;
}

function compute(input: DeliveryInput) {
  const repositories = Object.keys(input.config.repositories);
  const facts = loadFacts(input.store, input.repository, repositories);
  const ranges = deliveryRanges(input.scope, input.now.getTime());
  const selected = facts.cohort(ranges.selected);
  const previous = ranges.previous ? facts.cohort(ranges.previous) : null;
  const stops = facts.stops.filter((stop) => within(stop.at, ranges.selected));
  return { facts, ranges, selected, previous, stops, target: input.config.settings?.stopFreeTarget ?? 90 };
}

export function buildDelivery(input: DeliveryInput): DeliveryReport {
  const { facts, ranges, selected, previous, stops, target } = compute(input);
  const stopFree = share(selected.filter((item) => item.stopFree).length, selected.length);
  const previousShare = previous && previous.length > 0 ? share(previous.filter((item) => item.stopFree).length, previous.length) : null;
  const byCause = new Map<string, Stop[]>();
  for (const stop of stops) byCause.set(stop.cause, [...(byCause.get(stop.cause) ?? []), stop]);
  const rework = new Map<string, { stage: string; reason: string; returns: number }>();
  for (const row of facts.returns) {
    if (!within(row.at, ranges.selected)) continue;
    const key = `${row.stage}\0${row.reason}`;
    const entry = rework.get(key) ?? { stage: row.stage, reason: row.reason, returns: 0 };
    entry.returns += 1;
    rework.set(key, entry);
  }
  return {
    from: ranges.selected.from === null ? null : new Date(ranges.selected.from).toISOString(),
    to: new Date(ranges.selected.to).toISOString(),
    previous: previousShare,
    stopFree,
    changePoints: stopFree.share !== null && previousShare?.share != null ? Math.round((stopFree.share - previousShare.share) * 1000) / 10 : null,
    target,
    withoutPerson: share(selected.filter((item) => item.withoutPerson).length, selected.length),
    withoutPersonPartial: selected.some((item) => item.partial),
    causes: [...byCause].sort(([a], [b]) => causeOrder(a) - causeOrder(b) || a.localeCompare(b)).map(([cause, rows]) => ({
      cause, stops: rows.length, items: new Set(rows.map((stop) => stop.issue.id)).size,
      medianMs: median(rows.flatMap((stop) => stop.clearedAt === null ? [] : [Math.max(0, stop.clearedAt - stop.at)])),
    })),
    clearedBy: ACTORS.map((actor) => ({ actor, stops: stops.filter((stop) => stop.clearedBy === actor).length })),
    rework: [...rework.values()].sort((a, b) => b.returns - a.returns || a.stage.localeCompare(b.stage) || a.reason.localeCompare(b.reason)),
    unchangedCodeCheckMs: facts.checks.filter((check) => within(check.at, ranges.selected)).reduce((sum, check) => sum + check.ms, 0),
  };
}

const itemEntry = (item: CohortItem, period?: "selected" | "preceding"): DeliveryEntry => ({
  repository: item.issue.repository, number: item.issue.number, title: item.issue.title, at: new Date(item.mergedAt).toISOString(),
  ...(period === undefined ? {} : { period }),
});
const stopEntry = (stop: Stop): DeliveryEntry => ({
  repository: stop.issue.repository, number: stop.issue.number, title: stop.issue.title, at: new Date(stop.at).toISOString(),
  issueId: stop.issue.id, stopId: stop.id, cause: stop.cause, open: stop.clearedAt === null,
  clearedAt: stop.clearedAt === null ? null : new Date(stop.clearedAt).toISOString(), clearedBy: stop.clearedBy,
});

/** The figures a drill-down id names, or null for an id that names none. */
export const DRILLDOWN_FIGURES = ["cohort", "stop-free", "without-person", "comparison", "cause-items", "cause-stops", "actor-stops"] as const;

/** The items or stops behind one figure of {@link buildDelivery} for the same scope. */
export function buildDrilldown(input: DeliveryInput, figure: string, value: string | null): DeliveryDrilldown | null {
  const { selected, previous, stops } = compute(input);
  const byTime = (a: DeliveryEntry, b: DeliveryEntry) => b.at.localeCompare(a.at) || a.number - b.number;
  switch (figure) {
    case "cohort": return { figure, title: "Merged items", entries: selected.map((item) => itemEntry(item)).sort(byTime) };
    case "stop-free": return { figure, title: "Merged without a stop", entries: selected.filter((item) => item.stopFree).map((item) => itemEntry(item)).sort(byTime) };
    case "without-person": return { figure, title: "Merged without a person", entries: selected.filter((item) => item.withoutPerson).map((item) => itemEntry(item)).sort(byTime) };
    case "comparison": return {
      figure, title: "Merges of this and the preceding period",
      entries: [...selected.map((item) => itemEntry(item, "selected")), ...(previous ?? []).map((item) => itemEntry(item, "preceding"))].sort(byTime),
    };
    case "cause-items": case "cause-stops": {
      if (value === null) return null;
      const rows = stops.filter((stop) => stop.cause === value);
      if (figure === "cause-stops") return { figure, title: `Stops: ${value}`, entries: rows.map(stopEntry).sort(byTime) };
      const latest = new Map<string, Stop>();
      for (const stop of rows) if ((latest.get(stop.issue.id)?.at ?? -1) < stop.at) latest.set(stop.issue.id, stop);
      return { figure, title: `Items stopped: ${value}`, entries: [...latest.values()].map(stopEntry).sort(byTime) };
    }
    case "actor-stops": {
      if (value === null || !(ACTORS as readonly string[]).includes(value)) return null;
      return { figure, title: `Stops cleared by ${value}`, entries: stops.filter((stop) => stop.clearedBy === value).map(stopEntry).sort(byTime) };
    }
    default: return null;
  }
}
