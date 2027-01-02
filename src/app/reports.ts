// The Reports view: delivery, usage and time figures per repository, month, stage and item, computed
// read-only from the store. An item counts as delivered when it finished its last stage (Conveyor
// records that as an advance from the last stage to itself); items imported as done without that
// record have no history and are left out of every figure.

import type { ConveyorConfig } from "../config/load";
import type { ReportStore } from "../db/ports";
import type { ReportIssueRow, ReportMachineStepRow, ReportRunRow } from "../db/reports";
import { buildDelivery } from "./delivery-report";
import {
  callsOf, granularityOf, inProgress, ms, providers, returnsOf, runMs, stageOrder, stageTime, stepStarts, taskOfInstance, trend, type ItemFacts,
} from "./report-insights";
import type {
  ReportMachineRow,
  ReportPeriod,
  ReportRepositoryRow,
  ReportTotals,
  ReportViewModel,
} from "../web/types";

const DAY = 86_400_000;
const PERIOD_MS: Record<Exclude<ReportPeriod, "all">, number> = { "7d": 7 * DAY, "30d": 30 * DAY, "90d": 90 * DAY, "12m": 365 * DAY };

const tokensOf = (run: ReportRunRow) => (run.input_tokens ?? 0) + (run.output_tokens ?? 0);
const average = (values: readonly number[]) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);

export function reportSince(period: ReportPeriod, now: Date): string | null {
  return period === "all" ? null : new Date(now.getTime() - PERIOD_MS[period]).toISOString();
}

/** Every item with its runs, transitions, waits and (unless left out) questions. */
function loadFacts(store: ReportStore, now: number): ItemFacts[] {
  const queries = store.reports();
  const issues = queries.issues();
  const byIssue = <T extends { issue_id: string }>(rows: T[]) => {
    const grouped = new Map<string, T[]>();
    for (const row of rows) grouped.set(row.issue_id, [...(grouped.get(row.issue_id) ?? []), row]);
    return grouped;
  };
  const runs = byIssue(queries.runs());
  const transitions = byIssue(queries.transitions());
  // A parked task waited on something outside the agent: CI, a deploy, a dependency.
  const waits = byIssue(queries.waits());
  const questions = byIssue(queries.questions());
  const enrolled = new Map(queries.firstEnrollments().map((row) => [row.issue_id, row.started_at]));

  return issues.map((issue) => {
    const itemRuns = runs.get(issue.id) ?? [];
    const itemTransitions = (transitions.get(issue.id) ?? []).filter((transition) => transition.status === "completed");
    const finished = itemTransitions.filter((transition) => transition.kind === "advance" && transition.from_stage !== null && transition.from_stage === transition.to_stage).at(-1);
    let waitingForYouMs = 0;
    itemTransitions.forEach((transition, index) => {
      if (transition.kind !== "stopped") return;
      const next = itemTransitions[index + 1];
      const end = next ? ms(next.created_at) : finished ? ms(finished.created_at) : now;
      waitingForYouMs += Math.max(0, end - ms(transition.created_at));
    });
    return {
      issue,
      enrolledAt: enrolled.get(issue.id) ?? itemTransitions[0]?.created_at ?? null,
      finishedAt: finished?.created_at ?? null,
      runs: itemRuns,
      transitions: itemTransitions,
      waits: waits.get(issue.id) ?? [],
      questions: questions.get(issue.id) ?? [],
      agentMs: itemRuns.reduce((sum, run) => sum + runMs(run, now), 0),
      tokens: itemRuns.reduce((sum, run) => sum + tokensOf(run), 0),
      checksWaitMs: (waits.get(issue.id) ?? []).reduce((sum, wait) => sum + Math.max(0, ms(wait.updated_at) - ms(wait.pending_since)), 0),
      waitingForYouMs,
      returns: itemTransitions.filter((transition) => transition.kind === "correction").length,
      stops: itemTransitions.filter((transition) => transition.kind === "stopped").length,
    };
  });
}

const leadMs = (item: ItemFacts) => (item.finishedAt && item.enrolledAt ? Math.max(0, ms(item.finishedAt) - ms(item.enrolledAt)) : null);
const queuedMs = (item: ItemFacts) => {
  const lead = leadMs(item);
  return lead === null ? null : Math.max(0, lead - item.agentMs - item.checksWaitMs - item.waitingForYouMs);
};

function totals(items: readonly ItemFacts[], since: string | null, now: number): ReportTotals {
  const inPeriod = (iso: string | null) => iso !== null && (since === null || iso >= since);
  const delivered = items.filter((item) => inPeriod(item.finishedAt));
  const runs = items.flatMap((item) => item.runs.filter((run) => inPeriod(run.started_at)));
  const per = (pick: (item: ItemFacts) => number | null) => average(delivered.flatMap((item) => {
    const value = pick(item);
    return value === null ? [] : [value];
  }));
  return {
    delivered: delivered.length,
    inProgress: items.filter(inProgress).length,
    runs: runs.length,
    failedRuns: runs.filter((run) => run.status !== "succeeded" && run.status !== "running").length,
    inputTokens: runs.reduce((sum, run) => sum + (run.input_tokens ?? 0), 0),
    outputTokens: runs.reduce((sum, run) => sum + (run.output_tokens ?? 0), 0),
    cachedTokens: runs.reduce((sum, run) => sum + (run.cached_tokens ?? 0), 0),
    agentMs: runs.reduce((sum, run) => sum + runMs(run, now), 0),
    avgTokensPerItem: per((item) => item.tokens),
    avgRunsPerItem: per((item) => item.runs.length),
    avgLeadMs: per(leadMs),
    avgAgentMs: per((item) => item.agentMs),
    avgChecksWaitMs: per((item) => item.checksWaitMs),
    avgWaitingForYouMs: per((item) => item.waitingForYouMs),
    avgQueuedMs: per(queuedMs),
    avgReturnsPerItem: per((item) => item.returns),
    avgStopsPerItem: per((item) => item.stops),
    firstPassRate: delivered.length === 0 ? null : delivered.filter((item) => item.returns === 0).length / delivered.length,
  };
}

function machines(store: ReportStore, repository: string | null, since: string | null, now: number, repositories: readonly string[]): ReportMachineRow[] {
  const grouped = new Map<string, { row: ReportMachineStepRow; steps: ReportMachineStepRow[] }>();
  for (const step of store.reports().machineSteps(repository, since)) {
    if (!repositories.includes(step.repository_id)) continue;
    const key = step.machine === "coordinator" ? "coordinator" : `worker:${step.worker_id}`;
    const entry = grouped.get(key) ?? { row: step, steps: [] };
    entry.steps.push(step);
    grouped.set(key, entry);
  }
  const rows = [...grouped.entries()].map(([key, { row, steps }]): ReportMachineRow => {
    const coordinator = row.machine === "coordinator";
    // Only a worker has a wait; steps that did not wait do not count in its mean.
    const waits = coordinator ? [] : steps.flatMap((step) => step.waiting_since ? [Math.max(0, ms(step.started_at) - ms(step.waiting_since))] : []);
    return {
      key,
      kind: row.machine,
      name: coordinator ? "Coordinator" : row.worker_name!,
      steps: steps.length,
      runMs: steps.reduce((sum, step) => sum + Math.max(0, (step.finished_at ? ms(step.finished_at) : now) - ms(step.started_at)), 0),
      failedShare: steps.filter((step) => step.outcome === "failed").length / steps.length,
      lostShare: steps.filter((step) => step.outcome === "lost").length / steps.length,
      avgWaitMs: average(waits),
    };
  });
  return rows.sort((a, b) => Number(b.kind === "coordinator") - Number(a.kind === "coordinator") || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

const imported = (item: ItemFacts) => item.issue.projected_state === "done" && item.finishedAt === null;

/**
 * The last 30 days' delivered count, tokens and agent time of each configured repository, for its card. Only the
 * runs and deliveries inside the window are read, and the same totals() and window as the Reports page count them.
 */
export function repositoryTotals(input: { store: ReportStore; config: ConveyorConfig; now?: Date }): Array<Pick<ReportRepositoryRow, "id" | "delivered" | "inputTokens" | "outputTokens" | "agentMs">> {
  const nowDate = input.now ?? new Date();
  const now = nowDate.getTime();
  const since = reportSince("30d", nowDate)!;
  const queries = input.store.reports();
  const items = new Map<string, ItemFacts>();
  const itemOf = (issueId: string, repositoryId: string) => {
    let item = items.get(issueId);
    if (!item) {
      // Only what totals() reads for these four figures is known; the rest is left empty.
      item = { issue: { id: issueId, repository_id: repositoryId } as ReportIssueRow, enrolledAt: null, finishedAt: null, runs: [], transitions: [], waits: [], questions: [], agentMs: 0, tokens: 0, checksWaitMs: 0, waitingForYouMs: 0, returns: 0, stops: 0 };
      items.set(issueId, item);
    }
    return item;
  };
  for (const delivery of queries.deliveredSince(since)) itemOf(delivery.issue_id, delivery.repository_id).finishedAt = delivery.delivered_at;
  for (const { imported: skip, ...run } of queries.runsSince(since)) {
    if (skip) continue;
    itemOf(run.issue_id, run.repository_id).runs.push({ ...run, agent_id: null });
  }
  const counted = [...items.values()];
  return Object.keys(input.config.repositories).map((id) => {
    const { delivered, inputTokens, outputTokens, agentMs } = totals(counted.filter((item) => item.issue.repository_id === id), since, now);
    return { id, delivered, inputTokens, outputTokens, agentMs };
  });
}

export function buildReport(input: {
  store: ReportStore;
  config: ConveyorConfig;
  period: ReportPeriod;
  repository: string | null;
  /** The repositories chosen on the page; none, or only unknown ones, means every repository. A `repository` chooses itself alone. */
  repositories?: readonly string[];
  /** Chosen dates (`YYYY-MM-DD`, both inclusive) instead of a preset period; the other figures then start at the first date. */
  range?: { from: string; to: string } | null;
  now?: Date;
}): ReportViewModel {
  const nowDate = input.now ?? new Date();
  const now = nowDate.getTime();
  const range = input.range ?? null;
  const repositories = Object.keys(input.config.repositories);
  const chosen = input.repository ? [input.repository] : (input.repositories ?? []).filter((id) => repositories.includes(id));
  const selected = chosen.length > 0 ? repositories.filter((id) => chosen.includes(id)) : repositories;
  const delivery = buildDelivery({
    store: input.store, config: input.config, repository: input.repository, repositories: selected, now: nowDate,
    scope: range ? { kind: "dates", from: range.from, to: range.to } : { kind: "period", period: input.period },
  });
  const since = range ? delivery.from : reportSince(input.period, nowDate);
  const facts = loadFacts(input.store, now).filter((item) => repositories.includes(item.issue.repository_id));
  const counted = facts.filter((item) => !imported(item));
  const scope = counted.filter((item) => selected.includes(item.issue.repository_id));
  const start = since !== null ? ms(since) : Math.min(now, ...scope.flatMap((item) => (item.enrolledAt ? [ms(item.enrolledAt)] : [])));
  const granularity = granularityOf(start, now);
  return {
    period: input.period,
    range,
    delivery,
    since,
    repository: input.repository,
    repositories,
    totals: totals(scope, since, now),
    byRepository: selected.map((id) => ({ id, ...totals(counted.filter((item) => item.issue.repository_id === id), since, now) })),
    byMachine: machines(input.store, input.repository, since, now, selected),
    importedWithoutHistory: facts.filter((item) => imported(item) && selected.includes(item.issue.repository_id)).length,
    selected,
    granularity,
    trend: trend({ items: scope, starts: stepStarts(start, now, granularity), since: start, now, taskOf: taskOfInstance(input.config, selected) }),
    providers: providers(scope, since, input.config),
    stageTime: stageTime(scope, since, now, stageOrder(input.config, selected)),
    returns: returnsOf(scope, since),
    calls: callsOf(scope, since, selected),
    generatedAt: nowDate.toISOString(),
  };
}
