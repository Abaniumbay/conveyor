// A read-only dashboard contract built from loaded configuration and durable store facts.
// It deliberately has no source/provider dependency so callers can render it without a request.

import { environmentSummary, type EnvironmentSummary } from "../environment/summary";
import { buildReport } from "./reports";
import { isLightweightRepositoryStage } from "./stage-capacity";
import type { ConveyorConfig } from "../config/load";
import type { ConversationStore, EnvironmentStore, EvidenceStore, ItemStore, JournalStore, ReportStore, RunLogStore } from "../db/ports";
import type { StoredIssue } from "../db/store";
import type { CallSummary } from "../source/calls";
import { publicRepositoryTrustPolicy } from "../source/trust";
import { concise, displayName } from "../tasks/agent-support";

export type RepositoryItemState = "Running" | "Queued" | "Waiting" | "Needs you" | "Blocked";
export type RepositoryStartupState = "waiting" | "onboarding" | "reconciling";

export interface RepositorySummaryItem {
  number: number;
  title: string;
  stage: string | null;
  state: RepositoryItemState;
}

export interface RepositoryDeliverySummary {
  number: number;
  title: string;
  deliveredAt: string;
}

export interface RepositorySkippedReviewItem {
  number: number;
  title: string;
  count: number;
}

export interface RepositorySummary {
  id: string;
  address: string;
  addressUrl: string | null;
  color: number;
  health: "healthy" | "starting" | "degraded";
  startup: RepositoryStartupState | null;
  error: string | null;
  errorSummary: string | null;
  /** What the checks of the repository's working environment say now. */
  environment: EnvironmentSummary;
  lastReconciledAt: string | null;
  pause: { actor: string; pausedAt: string; reason: string | null } | null;
  backlog: number;
  stages: Array<{ id: string; name: string; count: number }>;
  done: number;
  items: RepositorySummaryItem[];
  deliveries: RepositoryDeliverySummary[];
  skippedReviewItems: RepositorySkippedReviewItem[];
  capacity: { busy: number; slots: number };
  setup: {
    pipeline: string;
    baseBranch: string;
    itemProvider: string;
    itemSync: "webhook" | "polling";
    /** For webhook sync: whether deliveries arrive, so waits rely on them; null while polling. */
    webhooks: "healthy" | "unhealthy" | null;
    /** GitHub requests made for this repository in the last hour, as "source count" pairs, busiest first. */
    githubCalls: { total: number; bySource: Array<{ source: string; count: number }> };
    ciProvider: string | null;
    ciMode: "required" | "advisory" | "disabled";
    systemLabels: string[];
  };
  trust: {
    visibility: "public" | "private" | "unknown";
    checkedAt: string | null;
    warning: string | null;
    permissionThreshold: string;
    extraTrustedLogins: string[];
    ignoredInputCategories: string[];
  };
  report30d: {
    delivered: number;
    inputTokens: number;
    outputTokens: number;
    agentMs: number;
  };
}

/** Keep filesystem and network allow-list facts out of the ordinary dashboard contract. */
export interface RestrictedRepositorySummary {
  id: string;
  folder: string;
  agentEgressHosts: string[];
}

export interface RepositorySummaries {
  repositories: RepositorySummary[];
  restrictedRepositories: RestrictedRepositorySummary[];
}

export interface BuildRepositorySummariesInput {
  store: ItemStore & JournalStore & EvidenceStore & RunLogStore & ConversationStore & ReportStore & Partial<EnvironmentStore>;
  config: ConveyorConfig;
  /**
   * The board already loaded these rows; reuse them instead of issuing another list query. They are
   * the board's live items and its Done window, so what history adds (done counts, deliveries,
   * skipped reviews) is read from the store by targeted queries.
   */
  issues?: readonly StoredIssue[];
  onboardingErrors?: ReadonlyMap<string, string>;
  reconciliationErrors?: ReadonlyMap<string, string>;
  /** Repositories held from scheduling during the first startup pass. */
  startup?: ReadonlyMap<string, RepositoryStartupState>;
  lastReconciledAt?: string | null;
  /** Per repository: whether its webhook delivers; absent until checked. */
  webhookHealth?: ReadonlyMap<string, boolean>;
  /** The service's GitHub requests of the last hour. */
  githubCalls?: CallSummary;
  now?: Date;
}

/** Webhook sync needs a GitHub source that configures its webhook and a public URL to deliver to. */
function itemSyncOf(source: ConveyorConfig["sources"][string] | undefined, config: ConveyorConfig): "webhook" | "polling" {
  return source?.type === "github" && source.autoConfigureWebhook && config.web.publicUrl ? "webhook" : "polling";
}

const DONE_STATES = new Set(["done", "completed"]);
const INACTIVE_STATES = new Set(["closed", "unlisted", "paused"]);
const BLOCKED_STATES = new Set(["blocked", "error", "failed", "rejected", "inconsistent"]);
const NEEDS_YOU_STATES = new Set(["needs-input", "needs-intervention"]);

const isDone = (issue: StoredIssue) => DONE_STATES.has(issue.projectedState ?? "");
const isActiveWork = (issue: StoredIssue) => !isDone(issue) && !INACTIVE_STATES.has(issue.projectedState ?? "");

function stateFor(issue: StoredIssue, activeIssueIds: ReadonlySet<string>, questionIssueIds: ReadonlySet<string>, store: JournalStore): RepositoryItemState {
  if (activeIssueIds.has(issue.id)) return "Running";
  if (questionIssueIds.has(issue.id) || NEEDS_YOU_STATES.has(issue.projectedState ?? "")) return "Needs you";
  if (BLOCKED_STATES.has(issue.projectedState ?? "")) return "Blocked";
  if (store.executions().getCursor(issue.id)?.state === "pending") return "Waiting";
  return "Queued";
}

function errorsFor(id: string, onboarding: ReadonlyMap<string, string>, reconciliation: ReadonlyMap<string, string>): string | null {
  const errors = [onboarding.get(id), reconciliation.get(id)].filter((value): value is string => Boolean(value));
  return errors.length === 0 ? null : [...new Set(errors)].join("\n");
}

/**
 * Builds dashboard data without contacting a provider or mutating the store. Error and time
 * inputs are supplied by the service because they are intentionally process-local facts.
 */
export function buildRepositorySummaries(input: BuildRepositorySummariesInput): RepositorySummaries {
  const { config, store, now = new Date(), lastReconciledAt = null } = input;
  const onboarding = input.onboardingErrors ?? new Map<string, string>();
  const reconciliation = input.reconciliationErrors ?? new Map<string, string>();
  const startup = input.startup ?? new Map<string, RepositoryStartupState>();
  const activeRuns = store.listActiveIssueRuns();
  const activeIssueIds = new Set(activeRuns.map((run) => run.issueId));
  const questionIssueIds = new Set(store.listOpenQuestions().map((question) => question.issueId));
  const bounded = input.issues !== undefined;
  const doneCounts = bounded ? store.countDoneIssuesByRepository() : null;
  const { issuesByRepository, allIssuesByRepository } = groupByRepository(config, input.issues ?? store.listIssues(), bounded ? store : null);
  // Over the board's window the counts and the done state of a delivery come from the store, not from the rows held.
  const doneCountOf = (id: string, doneIssueIds: ReadonlySet<string>) => doneCounts?.get(id) ?? doneIssueIds.size;
  const isDoneIn = (doneIssueIds: ReadonlySet<string>) => (issueId: string) =>
    bounded ? DONE_STATES.has(store.projectedStateOf(issueId) ?? "") : doneIssueIds.has(issueId);
  const recordedDeliveries = store.reports().deliveries();
  const reportByRepository = new Map(
    buildReport({ store, config, period: "30d", repository: null, now }).byRepository.map((report) => [report.id, report]),
  );
  const reviewFindings = store.findings();

  const repositories = Object.entries(config.repositories).map(([id, repository], index) => {
    const issues = issuesByRepository.get(id) ?? [];
    const issuesWithHistory = allIssuesByRepository.get(id) ?? [];
    const nonDone = issues.filter(isActiveWork);
    const doneIssueIds = new Set(issues.filter(isDone).map((issue) => issue.id));
    const stages = config.pipelines[repository.pipeline]?.stages ?? [];
    const error = errorsFor(id, onboarding, reconciliation);
    const startupState = startup.get(id) ?? null;
    // Dashboard fixtures and older in-process callers can carry partially-normalised
    // repository records. Keep this derived, read-only view safe while configuration
    // loading remains responsible for enforcing the complete production schema.
    const source = config.sources?.[repository.source];
    const codeHost = config.codeHosts?.[repository.codeHost ?? repository.source] ?? source;
    const ci = repository.ci ?? { mode: "disabled" as const };
    const ciProvider = ci.provider ? config.ci?.[ci.provider]?.type ?? null : null;
    const report = reportByRepository.get(id)!;
    const observedTrust = store.repositoryTrustStatus(id);
    const pause = store.repositoryPause(id);

    return {
      id,
      address: repository.address,
      addressUrl: codeHost?.type === "github" ? `https://github.com/${repository.address}` : null,
      color: (index % 8) + 1,
      health: healthOf(error, startupState),
      startup: startupState,
      error,
      errorSummary: error === null ? null : concise(error, 240),
      environment: environmentSummary(store, id),
      lastReconciledAt,
      pause: pause && { actor: pause.actor, pausedAt: pause.pausedAt, reason: pause.reason },
      backlog: nonDone.filter((issue) => issue.projectedStage === null).length,
      stages: stages.map((stage) => ({
        id: stage.id,
        name: stageNameOf(stage),
        count: nonDone.filter((issue) => issue.projectedStage === stage.id).length,
      })),
      done: doneCountOf(id, doneIssueIds),
      items: nonDone.map((issue) => ({
        number: issue.sourceNumber,
        title: issue.title,
        stage: issue.projectedStage,
        state: stateFor(issue, activeIssueIds, questionIssueIds, store),
      })),
      deliveries: recentDeliveries(recordedDeliveries, id, isDoneIn(doneIssueIds)),
      skippedReviewItems: skippedReviewItemsOf(issuesWithHistory, reviewFindings),
      capacity: {
        busy: busyIssueCount(config, activeRuns, id),
        slots: repository.concurrency,
      },
      setup: {
        pipeline: repository.pipeline,
        baseBranch: repository.baseBranch,
        itemProvider: source?.type ?? repository.source,
        itemSync: itemSyncOf(source, config),
        webhooks: webhooksOf(itemSyncOf(source, config), input.webhookHealth?.get(id)),
        githubCalls: githubCallsOf(input.githubCalls, repository.address),
        ciProvider,
        ciMode: ci.mode,
        systemLabels: [...(repository.systemLabels ?? [])],
      },
      trust: trustOf(observedTrust, repository.extraTrustedLogins),
      report30d: {
        delivered: report.delivered,
        inputTokens: report.inputTokens,
        outputTokens: report.outputTokens,
        agentMs: report.agentMs,
      },
    } satisfies RepositorySummary;
  });

  return {
    repositories,
    restrictedRepositories: Object.entries(config.repositories).map(([id, repository]) => ({
      id,
      folder: repository.folder,
      agentEgressHosts: [...(repository.agentEgress?.httpsHosts ?? [])],
    })),
  };
}

/** Whether the repository is failing, still starting or healthy. */
function healthOf(error: string | null, startupState: RepositoryStartupState | null) {
  return error !== null ? "degraded" as const : startupState === null ? "healthy" as const : "starting" as const;
}

/** How many issues of the repository have an active run outside the lightweight stages. */
function busyIssueCount(config: ConveyorConfig, runs: ReadonlyArray<{ repository: string; stageId: string; issueId: string }>, repositoryId: string): number {
  return new Set(runs
    .filter((run) => run.repository === repositoryId && !isLightweightRepositoryStage(config, run.repository, run.stageId))
    .map((run) => run.issueId)).size;
}

/** A stage's configured name, or one derived from its id. */
function stageNameOf(stage: { id: string; name?: string | undefined }): string {
  return stage.name ?? displayName(stage.id);
}

/** Review artifacts skipped for each item, leaving out items with none. */
function skippedReviewItemsOf(issues: readonly StoredIssue[], findings: { skippedNative(issueId: string): readonly unknown[] }) {
  return issues.flatMap((issue) => {
    const count = findings.skippedNative(issue.id).length;
    return count === 0 ? [] : [{ number: issue.sourceNumber, title: issue.title, count }];
  });
}

/** Webhook health, which only applies to a source that is not polled. */
function webhooksOf(itemSync: string, healthy: boolean | undefined) {
  return itemSync === "polling" ? null : healthy === true ? "healthy" as const : "unhealthy" as const;
}

/** The repository's GitHub call counts, busiest source first. */
function githubCallsOf(calls: BuildRepositorySummariesInput["githubCalls"], address: string) {
  const bySource = calls?.byRepository[address.toLowerCase()] ?? {};
  const entries = Object.entries(bySource).map(([source, count]) => ({ source, count: count ?? 0 })).sort((left, right) => right.count - left.count);
  return { total: entries.reduce((sum, entry) => sum + entry.count, 0), bySource: entries };
}

/** The repository's trust summary from the last observed visibility check. */
function trustOf(observed: ReturnType<BuildRepositorySummariesInput["store"]["repositoryTrustStatus"]>, extraTrustedLogins: readonly string[] | undefined) {
  return {
    visibility: observed?.visibility ?? "unknown",
    checkedAt: observed?.checkedAt ?? null,
    warning: observed ? observed.warning : "Repository visibility has not yet been checked.",
    permissionThreshold: publicRepositoryTrustPolicy.permissionThreshold,
    extraTrustedLogins: [...(extraTrustedLogins ?? [])],
    ignoredInputCategories: [...publicRepositoryTrustPolicy.ignoredInputCategories],
  };
}

/** The repository's ten newest delivered items that are still done, stopping at the tenth so the reads do not grow with history. */
function recentDeliveries<T extends { repository_id: string; issue_id: string; source_number: number; title: string; delivered_at: string }>(
  deliveries: readonly T[],
  repositoryId: string,
  isDone: (issueId: string) => boolean,
): Array<{ number: number; title: string; deliveredAt: string }> {
  const recent: Array<{ number: number; title: string; deliveredAt: string }> = [];
  for (const delivery of deliveries) {
    if (recent.length >= 10) break;
    if (delivery.repository_id !== repositoryId || !isDone(delivery.issue_id)) continue;
    recent.push({ number: delivery.source_number, title: delivery.title, deliveredAt: delivery.delivered_at });
  }
  return recent;
}

/**
 * Groups the rows by repository, once with the unlisted ones left out and once with all of them. When the rows are the
 * board's window, skipped review artifacts of finished items outside it are added from the store.
 */
function groupByRepository(config: ConveyorConfig, issues: readonly StoredIssue[], history: Pick<BuildRepositorySummariesInput["store"], "listIssuesWithSkippedReviews"> | null) {
  const issuesByRepository = new Map<string, StoredIssue[]>();
  const allIssuesByRepository = new Map<string, StoredIssue[]>();
  const add = (map: Map<string, StoredIssue[]>, issue: StoredIssue) => map.set(issue.repositoryId, [...(map.get(issue.repositoryId) ?? []), issue]);
  for (const issue of [...issues, ...history?.listIssuesWithSkippedReviews().filter((issue) => !issues.some((known) => known.id === issue.id)) ?? []]) {
    if (!config.repositories[issue.repositoryId]) continue;
    add(allIssuesByRepository, issue);
    if (issue.projectedState !== "unlisted" && issues.includes(issue)) add(issuesByRepository, issue);
  }
  return { issuesByRepository, allIssuesByRepository };
}
