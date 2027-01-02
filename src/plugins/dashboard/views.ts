// The dashboard's view models (#675): the board, an item's card, activity, journey and conversation,
// the Operator view and the server status. They are built only from DashboardSources (store reads,
// the configuration and the service's live state), never from the service or the whole store.

import { promotableIssue } from "../../core/promotion";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";

import type { DashboardSources, DashboardStore } from "../../app/dashboard-sources";
import { awaitsSourceTooLong, longSourceWait } from "../../app/awaiting-source";
import { workerSteps, workerView } from "../../app/worker-page";
import { workerProblems } from "../../app/worker-problems";
import { githubOutageLine } from "../../app/github-outage";
import { harnessLoginLine } from "../../app/harness-login";
import { CI_INDICATOR_ID, indicatorView } from "../../app/indicators";
import { runningMachines } from "../../app/running-machines";
import { itemGateEvaluations, itemTransitions } from "../../app/item-history";
import { ACTIVITY_EVENTS, activityActor, activityEventTypes } from "./activity";
import type { ConveyorConfig } from "../../config/load";
import { isNativeStage } from "../../config/schema";
import { stageIdHasRole } from "../../config/stage-roles";
import { findingBlocks } from "../../engine/finding-types";
import { reviewPolicyOf } from "../../config/review-policy";
import { stageTimes, wholeTime } from "../../web/stage-time";
import { STOPPED_ISSUE_STATES, unknownApprovalLabels, unknownApprovalWarning } from "../../core/issue-state";
import { boardStageOrder } from "../../core/pipeline";
import { explainStop } from "../../core/stop-explanation";
import { stopHeadline, type FinishedIssueCountQuery, type StoredIssue } from "../../db/store";
import { summarizeTodos, type TodoItem } from "../../db/todos";
import { itemDescription, testPlanOf } from "../../source/managed-sections";
import { questionConfigurationError, questionOptions } from "../../questions";
import { displayName, formatDuration, formatUsage } from "../../web/format";
import type { ApprovalNeededViewModel, AwaitingSourceViewModel, DashboardPageSelection, DashboardViewModel, GroupViewModel, IndicatorViewModel, IssueActivityViewModel, IssueCardViewModel, IssueConversationViewModel, IssueDescriptionViewModel, IssueEvidenceViewModel, IssueJourneyViewModel, IssueRelationViewModel, IssueRunEventsViewModel, IssueStageBadgeViewModel, IssueTestPlanViewModel, IssueTodosViewModel, IssueTone, ManualGateViewModel, OperatorDecisionViewModel, QuestionViewModel, RunMachineViewModel, RecentActivityEventViewModel, RecentActivityType, RecentActivityViewModel, StageActorViewModel, StageColumnViewModel, SteeringViewModel, SystemStatusViewModel, WorkerLoadViewModel, WorkerPageViewModel, WorkerViewModel } from "../../web/types";
import { workerWaitMissing } from "../../tasks/worker-wait";
import { collectSystemStatus } from "./system-status";

const DASHBOARD_PAGE_SIZE = 20;
/** The live model holds every current item and the most recent finished ones; older ones are paged. */
/** The board's filters as the address chose them: repositories, search, state and the one station shown alone. */
function boardFiltersOf(pagination: DashboardPageSelection, repositories: ReadonlySet<string>): NonNullable<DashboardViewModel["boardFilters"]> {
  return { repositories: [...repositories], q: pagination.q ?? "", state: pagination.state ?? null, stage: pagination.stageFilter ?? null };
}

export const DASHBOARD_SNAPSHOT_SELECTION: DashboardPageSelection = {
  view: "board", repositoryId: null, column: null, page: 1, doneLimit: 50, runId: null, issueId: null,
  repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null,
};
const ACTIVITY_RUN_PAGE_SIZE = 1;
const ACTIVITY_EVENT_PAGE_SIZE = 5;
/** How many runs the list of runs shows at once, when their events load only as each is opened. */
const ACTIVITY_RUN_LIST_SIZE = 20;
const recentActivityCandidateLimit = 500;
const ALL_ACTIVITY_TYPES: readonly RecentActivityType[] = ["done", "stopped", "sent-back", "moved-forward", "new", "resumed", "rollup", "question", "decision", "change", "run", "system"];
// Roll-up bookkeeping and every agent run are many entries that say little on their own; they are shown when chosen.
const DEFAULT_ACTIVITY_TYPES = ALL_ACTIVITY_TYPES.filter((type) => type !== "rollup" && type !== "run");
// The kinds of transition that name their activity type outright; the rest follow the stage order.
const TRANSITION_KIND_TYPES = new Map<string, RecentActivityType>([
  ["onboarded", "new"], ["restarted", "resumed"], ["resumed", "resumed"], ["rollup", "rollup"], ["stopped", "stopped"],
]);
const STOPPED_RESULTS = new Set(["blocked", "error", "needs-intervention", "rejected"]);

/** Whether an activity entry is of a chosen type and, when repositories are chosen, of one of them; a system entry has none. */
function activityChosen(entry: RecentActivityEventViewModel, types: ReadonlySet<RecentActivityType>, repositories: ReadonlySet<string>): boolean {
  if (!types.has(entry.type)) return false;
  return repositories.size === 0 || (entry.repository !== null && repositories.has(entry.repository));
}

function itemStageBadge(
  stageId: string | null,
  stageNames: ReadonlyMap<string, string>,
  stageIcons: ReadonlyMap<string, string>,
  position: "backlog" | "done" | null,
): IssueStageBadgeViewModel {
  if (position === "backlog") return { name: "Backlog", icon: null };
  if (position === "done") return { name: "Done", icon: null };
  const name = stageId === null ? "Unknown stage" : stageNames.get(stageId) ?? displayName(stageId);
  return { name, icon: stageId === null ? null : stageIcons.get(stageId) ?? null };
}

function userFacingSteeringEvent(event: {
  sequence: number;
  type: string;
  payload: unknown;
  createdAt: string;
}): { sequence: number; type: string; text: string; createdAt: string } | null {
  try {
    if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) return null;
    const payload = event.payload as Record<string, unknown>;
    let text: string | null = null;
    if (["user", "report", "error"].includes(event.type)) {
      text = typeof payload.text === "string" ? payload.text : null;
    } else if (["report_progress", "report_milestone", "report_blocker"].includes(event.type)) {
      text = typeof payload.message === "string"
        ? payload.message
        : typeof payload.summary === "string"
          ? payload.summary
          : typeof payload.reason === "string"
            ? payload.reason
            : null;
    }
    return text
      ? { sequence: event.sequence, type: event.type, text, createdAt: event.createdAt }
      : null;
  } catch {
    return null;
  }
}

/** A wait for a worker also says what is missing; any other wait is left as it is. */
function withMissing<T extends { reason: string }>(waiting: T | null, enabled: boolean): (T & { missing?: string }) | null {
  const missing = enabled && waiting ? workerWaitMissing(waiting.reason) : null;
  return waiting && missing !== null ? { ...waiting, missing } : waiting;
}

/** Whether an item needs a person: it stopped, asks for an answer or approval, or waited too long for its source. */
function attention(state: string, asked: boolean, awaitingSource: AwaitingSourceViewModel | null): Pick<IssueCardViewModel, "awaitingSource" | "needsAttention"> {
  return { awaitingSource, needsAttention: asked || awaitingSource !== null || STOPPED_ISSUE_STATES.has(state) };
}

/** What a person must approve and why, in words; the stage is named as the board names it. */
function approvalNeeded(gate: ManualGateViewModel, stageName: string, changeUrl: string | null): ApprovalNeededViewModel | null {
  if (gate.kind === "follow-up") return null;
  const base = { stageId: gate.stageId, gateId: gate.gateId, paths: [] as readonly string[], changeUrl };
  if (gate.headSha !== undefined) {
    return {
      ...base, kind: "protected-paths", headSha: gate.headSha, paths: gate.paths ?? [],
      reason: `This change modifies protected files, so the configuration requires a person's approval before the item leaves ${stageName}.`,
    };
  }
  if (gate.kind === "entry") return { ...base, kind: "entry", reason: `The configuration requires a person's approval before work starts in ${stageName}.` };
  if (gate.kind === "board") return { ...base, kind: "board", reason: `The item's approval label requires a person's approval before it leaves ${stageName}.` };
  return { ...base, kind: "configured", reason: `The configuration requires a person's approval before the item leaves ${stageName}.` };
}

function todosView(items: readonly TodoItem[]): IssueTodosViewModel | null {
  const summary = summarizeTodos(items);
  return summary ? { ...summary, items } : null;
}

/** The criteria with a linked test out of the current non-manual criteria, or null when there are none to count. */
function evidenceView(criteria: ReadonlyArray<{ manual: boolean; tests: readonly unknown[] }>): IssueEvidenceViewModel | null {
  const counted = criteria.filter((criterion) => !criterion.manual);
  if (counted.length === 0) return null;
  const linked = counted.filter((criterion) => criterion.tests.length > 0).length;
  return { linked, total: counted.length, percent: Math.floor((100 * linked) / counted.length) };
}

/** Builds the dashboard's view models from what it reads; it holds no state of its own. */
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Reports averaged over periods counted back from `now`, oldest first; a period without a report is left out. `at` is the period's start. */
function loadBuckets(reports: readonly WorkerLoadViewModel[], now: number, bucketMs: number, buckets: number): WorkerLoadViewModel[] {
  const periods = new Map<number, WorkerLoadViewModel[]>();
  for (const report of reports) {
    const values = [report.cpuLoad, report.memoryUsedBytes, report.memoryTotalBytes, report.diskFreeBytes, report.diskTotalBytes];
    if (!values.every((value) => Number.isFinite(value) && value >= 0)) continue;
    const index = Math.min(buckets - 1, Math.max(0, Math.floor((now - Date.parse(report.at)) / bucketMs)));
    periods.set(index, [...(periods.get(index) ?? []), report]);
  }
  const mean = (members: readonly WorkerLoadViewModel[], pick: (report: WorkerLoadViewModel) => number) => members.reduce((sum, report) => sum + pick(report), 0) / members.length;
  return [...periods].sort(([a], [b]) => b - a).map(([index, members]) => ({
    at: new Date(now - (index + 1) * bucketMs).toISOString(),
    cpuLoad: mean(members, (report) => report.cpuLoad),
    memoryUsedBytes: Math.round(mean(members, (report) => report.memoryUsedBytes)),
    memoryTotalBytes: members[members.length - 1]!.memoryTotalBytes,
    diskFreeBytes: Math.round(mean(members, (report) => report.diskFreeBytes)),
    diskTotalBytes: members[members.length - 1]!.diskTotalBytes,
  }));
}

const FINISHED_CARD_STATES: ReadonlySet<string> = new Set(["done", "completed", "closed"]);

/**
 * The time a card shows, from the same stage history the Journey reads: the working time in the item's current stage (counting from
 * `since` while the item is active, fixed once it stops or is paused), or a finished item's whole time (fixed).
 */
function cardTime(transitions: readonly { toStage: string | null; kind: string; createdAt: string }[], stage: string | null, state: string, nowMs: number): { stageTime?: { seconds: number; since?: string } } {
  if (FINISHED_CARD_STATES.has(state)) {
    const whole = wholeTime(transitions, { state: "done" });
    return whole === null ? {} : { stageTime: { seconds: whole } };
  }
  if (!stage) return {};
  if (STOPPED_ISSUE_STATES.has(state) || state === "paused") {
    const seconds = stageTimes(transitions, { state }, nowMs).seconds.get(stage);
    return seconds === undefined ? {} : { stageTime: { seconds } };
  }
  // The active stretch counts from the latest entry in the browser, so the figure does not change between two builds of the board.
  const lastEntry = transitions.filter((transition) => transition.toStage).map((transition) => transition.createdAt).sort().at(-1);
  const startedAt = lastEntry === undefined ? Number.NaN : Date.parse(lastEntry);
  if (Number.isNaN(startedAt) || startedAt > nowMs) return {};
  const seconds = stageTimes(transitions, { state }, startedAt).seconds.get(stage);
  return seconds === undefined ? {} : { stageTime: { seconds, since: lastEntry! } };
}

export class DashboardViews {
  readonly #sources: DashboardSources;
  readonly #store: DashboardStore;
  readonly #config: ConveyorConfig;

  constructor(sources: DashboardSources) {
    this.#sources = sources;
    this.#store = sources.store;
    this.#config = sources.config;
  }

  /**
   * Changes with what the model shows but no event reports, so open dashboards can be refreshed: a
   * worker's newest load report or problems, and an item whose wait for its source became too long.
   */
  liveSignature(): string {
    const now = Date.now();
    const waits = this.#store.listStageStates("awaiting-source").filter((state) => awaitsSourceTooLong(state, now));
    return `${this.loadSignature()}|awaiting-source:${waits.map((state) => `${state.issueId}@${state.updatedAt}`).join(",")}`;
  }

  /** Changes whenever a worker's newest load report or its problems do. */
  loadSignature(): string {
    const machines = this.#config.workers?.machines;
    return this.#store.workers().list().map((worker) => `${worker.id}@${worker.load?.at ?? ""}:${workerProblems(this.#store, machines, worker).map(({ kind }) => kind).join(",")}`).join("|");
  }

  #workers(): WorkerViewModel[] {
    const machines = this.#config.workers?.machines;
    return this.#store.workers().list().map((worker) => ({ ...workerView(this.#store, machines, worker), load: worker.load }));
  }

  /** Matches the event stream revision to displayed repository facts, excluding volatile report timestamps. */
  #dashboardRevision(repositorySummaries = this.#sources.repositorySummaries()): string {
    const repositoryFacts = repositorySummaries.repositories.map(({ id, health, error, lastReconciledAt, startup, environment }) => ({ id, health, error, lastReconciledAt, startup, environment }));
    const repositoryDigest = createHash("sha256").update(JSON.stringify(repositoryFacts)).digest("hex");
    return `${this.#store.dashboardRevision()}|repositories:${repositoryDigest}`;
  }

  /** The whole board for a page selection: columns, Done, Needs you, questions, and the Recent view. */
  dashboard(
    csrfToken: string,
    pagination: DashboardPageSelection = {
      view: "board",
      repositoryId: null,
      column: null,
      page: 1,
      doneLimit: 20,
      runId: null,
      issueId: null,
      repositoryIds: [],
      q: "",
      state: null,
      recentTypes: [],
      recentCursor: null,
    },
  ): DashboardViewModel {
    const agentRunner = new Map(Object.entries(this.#config.agents ?? {}).map(([agentId, agent]) => [agentId, agent.runner]));
    const harnessUsage = Object.entries(this.#config.runners ?? {}).flatMap(([runnerId, runner]) => {
      const harness = this.#sources.harnesses[runner.type];
      if (!harness?.quota) return [];
      const windows = harness.quota({
        harnessEvents: () => [...agentRunner.entries()].flatMap(([agentId, configuredRunner]) =>
          configuredRunner === runnerId ? this.#store.listHarnessRunEvents(agentId) : [],
        ),
      });
      return [{
        id: runnerId,
        type: runner.type,
        name: runnerId === "codex" ? "Codex" : runnerId === "claude-code" ? "Claude Code" : displayName(runnerId),
        windows,
      }];
    });
    const stages = boardStageOrder(Object.values(this.#config.pipelines));
    const actorsForStage = (stageId: string, pipelineId?: string): StageActorViewModel[] => {
      const actors: StageActorViewModel[] = [];
      const addAgent = (agentId: string) => {
        const agent = this.#config.agents[agentId];
        actors.push({
          type: "agent",
          name: agent?.name ?? displayName(agentId),
          title: agent?.title ?? "AI agent",
        });
      };
      for (const [id, pipeline] of Object.entries(this.#config.pipelines)) {
        if (pipelineId && id !== pipelineId) continue;
        const stage = pipeline.stages.find((candidate) => candidate.id === stageId);
        if (!stage) continue;
        if (isNativeStage(stage)) {
          const agentIds = stage.actions.flatMap((task) => {
            if (task.task !== "agent.run") return [];
            const single = task.with?.agent;
            const listed = task.with?.agents;
            return [
              ...(typeof single === "string" ? [single] : []),
              ...(Array.isArray(listed) ? listed.filter((value): value is string => typeof value === "string") : []),
            ];
          });
          if (agentIds.length === 0) actors.push({ type: "script", name: "Script", title: null });
          else agentIds.forEach(addAgent);
          continue;
        }
        if (stage.run.type !== "agent") {
          actors.push({ type: "script", name: "Script", title: null });
          continue;
        }
        addAgent(stage.run.agent);
      }
      return [...new Map(actors.map((actor) => [
        `${actor.type}:${actor.name}:${actor.title ?? ""}`,
        actor,
      ])).values()];
    };
    const filterRepositories = new Set(pagination.repositoryIds ?? []);
    const filterWords = (pagination.q ?? "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    // The board's live items, plus the newest finished items the Done lane can show: history is
    // read through SQLite's indexes, so a repository's years of finished items are never loaded.
    const finishedQuery = this.#finishedQuery(stages, filterRepositories, filterWords, actorsForStage);
    const issues = [...new Map([
      ...this.#store.listBoardIssues(finishedQuery.workflows),
      ...this.#store.listFinishedIssues(finishedQuery, pagination.doneLimit),
    ].map((issue) => [issue.id, issue])).values()];
    const repositoryColors = new Map(Object.keys(this.#config.repositories).map((repositoryId, index) =>
      [repositoryId, (index % 8) + 1],
    ));
    const activeRuns = this.#store.listActiveIssueRuns();
    const activeIssueIds = new Set(activeRuns.map((run) => run.issueId));
    // Only with workers configured is a running step said to run somewhere.
    const machines = this.#config.workers ? runningMachines(activeRuns, this.#store.workers(), (issueId, stageId) => {
      const cursor = this.#store.executions().getCursor(issueId);
      return cursor?.stage === stageId ? cursor.taskInstanceId : null;
    }) : null;
    const issueMachines = new Map(activeRuns.flatMap((run) => (machines?.has(run.id) ? [[run.issueId, machines.get(run.id)!] as const] : [])));
    const byId = new Map(issues.map((issue) => [issue.id, issue]));
    // An item the board does not hold (a finished dependency, child or parent of a current card) is
    // read on demand, once, instead of listing history.
    const related = new Map<string, StoredIssue | null>(issues.map((issue) => [issue.id, issue]));
    const relatedIssue = (issueId: string): StoredIssue | null => {
      if (!related.has(issueId)) related.set(issueId, this.#store.getIssue(issueId));
      return related.get(issueId) ?? null;
    };
    const listedById = { get: (issueId: string) => relatedIssue(issueId) ?? undefined, has: (issueId: string) => relatedIssue(issueId) !== null };
    const boardIssue = (issueId: string): StoredIssue | undefined => {
      const issue = relatedIssue(issueId);
      return issue && issue.projectedState !== "unlisted" ? issue : undefined;
    };
    const openQuestions = this.#store.listOpenQuestions().filter((question) => byId.has(question.issueId));
    const questionIssueIds = new Set(openQuestions.map((question) => question.issueId));
    const relation = (issue: StoredIssue): IssueRelationViewModel => ({
      id: issue.id,
      repository: issue.repositoryId,
      number: issue.sourceNumber,
      title: issue.title,
      url: issue.sourceUrl,
      satisfied:
        issue.sourceState === "closed" ||
        issue.projectedState === "done" ||
        issue.projectedState === "completed",
    });
    const rollupRelation = (issue: StoredIssue): IssueRelationViewModel => ({
      ...relation(issue),
      satisfied: this.#sources.isRollupSatisfied(issue.id),
    });
    // A parent card places each child on the line: Backlog, each configured stage, then Done.
    // Called only while cards are built, after the stages and the backlog below are known.
    const childRelation = (child: StoredIssue): IssueRelationViewModel => {
      const base = rollupRelation(child);
      const names = ["Backlog", ...stages.map((stage) => stageNames.get(stage) ?? displayName(stage)), "Done"];
      const stageIndex = child.projectedStage ? stages.indexOf(child.projectedStage) : -1;
      const index = base.satisfied
        ? names.length - 1
        : backlogIds.has(child.id) || stageIndex < 0 ? 0 : stageIndex + 1;
      const station = { index, count: names.length, name: names[index]! };
      return { ...withProgress(child, base), station };
    };
    // An unfinished child or dependency also says whether it is moving, and its state in words.
    const withProgress = (item: StoredIssue, base: IssueRelationViewModel): IssueRelationViewModel => {
      if (base.satisfied) return base;
      const state = item.projectedState ?? item.sourceState;
      const signal = activeIssueIds.has(item.id)
        ? "run"
        // An item with inconsistent labels cannot move until someone repairs them: it is stopped too.
        : questionIssueIds.has(item.id) || STOPPED_ISSUE_STATES.has(state) || state === "inconsistent" ? "stop" : "wait";
      return { ...base, signal, state: displayName(state) };
    };
    const tone = (state: string): IssueTone => {
      if (state === "done" || state === "completed") return "success";
      if (["blocked", "error", "rejected", "needs-intervention", "inconsistent"].includes(state)) {
        return "danger";
      }
      if (["paused", "needs-input"].includes(state)) return "warning";
      if (state === "closed") return "muted";
      return "active";
    };
    const todos = this.#store.todos();
    const renderedAt = Date.now();
    const indicators = new Map<string, IndicatorViewModel[]>();
    for (const stored of this.#store.listIndicators()) {
      // CI that is disabled for the repository shows nothing, even if a record was stored earlier.
      const repositoryId = byId.get(stored.issueId)?.repositoryId;
      if (stored.id === CI_INDICATOR_ID && (!repositoryId || this.#config.repositories[repositoryId]?.ci?.mode === "disabled")) continue;
      indicators.set(stored.issueId, [...(indicators.get(stored.issueId) ?? []), indicatorView(stored, renderedAt)]);
    }
    // A dashboard uses the same item facts in columns, rollups, related-item details, and the
    // selected card. Keep each per-item store lookup to one read for the whole model build.
    const stageStates = new Map<string, ReturnType<DashboardStore["getStageState"]>>();
    const stageStateFor = (issueId: string) => {
      if (!stageStates.has(issueId)) stageStates.set(issueId, this.#store.getStageState(issueId));
      return stageStates.get(issueId)!;
    };
    const childrenByParent = new Map<string, ReturnType<DashboardStore["listChildren"]>>();
    const childrenFor = (issueId: string) => {
      if (!childrenByParent.has(issueId)) childrenByParent.set(issueId, this.#store.listChildren(issueId));
      return childrenByParent.get(issueId)!;
    };
    const dependenciesByIssue = new Map<string, ReturnType<DashboardStore["listDependencies"]>>();
    const dependenciesFor = (issueId: string) => {
      if (!dependenciesByIssue.has(issueId)) dependenciesByIssue.set(issueId, this.#store.listDependencies(issueId));
      return dependenciesByIssue.get(issueId)!;
    };
    const dependentsByIssue = new Map<string, ReturnType<DashboardStore["listDependents"]>>();
    const dependentsFor = (issueId: string) => {
      if (!dependentsByIssue.has(issueId)) dependentsByIssue.set(issueId, this.#store.listDependents(issueId));
      return dependentsByIssue.get(issueId)!;
    };
    const costsByIssue = new Map<string, ReturnType<DashboardStore["costSummary"]>>();
    const costFor = (issueId: string) => {
      if (!costsByIssue.has(issueId)) costsByIssue.set(issueId, this.#store.costSummary({ issueId }));
      return costsByIssue.get(issueId)!;
    };
    const liveStatus = this.#sources.liveStatusReader(issues, {
      stageState: stageStateFor,
      dependencies: dependenciesFor,
      children: childrenFor,
      issue: (issueId) => listedById.get(issueId) ?? null,
    }, { workerWait: this.#config.workers !== undefined });
    const card = (
      issue: StoredIssue,
      options: { reason?: string | null; state?: string } = {},
    ): IssueCardViewModel => {
      const state = stageStateFor(issue.id);
      const cost = costFor(issue.id);
      const children = childrenFor(issue.id)
        .flatMap(({ issueId }) => {
          const child = boardIssue(issueId);
          return child ? [childRelation(child)] : [];
        });
      const dependencies = dependenciesFor(issue.id)
        .flatMap((issueId) => {
          const dependency = listedById.get(issueId);
          return dependency ? [withProgress(dependency, relation(dependency))] : [];
        });
      const projectedState = options.state ?? issue.projectedState ?? issue.sourceState;
      const parent = issue.parentId ? boardIssue(issue.parentId) : null;
      const siblings = parent
        ? childrenFor(parent.id).flatMap(({ issueId }) => {
            const sibling = boardIssue(issueId);
            return sibling ? [rollupRelation(sibling)] : [];
          })
        : [];
      const cursor = this.#store.executions().getCursor(issue.id);
      const manualGates = this.#sources.manualGateViews(issue);
      const manualWaiting = manualGates.find((gate) => gate.waiting) ?? null;
      const parked = !questionIssueIds.has(issue.id) ? liveStatus(issue) : null;
      const retry = !activeIssueIds.has(issue.id)
        ? this.#sources.retryWaiting(issue.id)
        : null;
      const waiting = withMissing(parked ?? retry, this.#config.workers !== undefined);
      const machine = issueMachines.get(issue.id);
      const stopped = STOPPED_ISSUE_STATES.has(projectedState);
      const openQuestion = stopped ? openQuestions.find((question) => question.issueId === issue.id) : undefined;
      const waitingDependencies = dependencies.filter((dependency) => !dependency.satisfied);
      const dependencyReason = waitingDependencies.length > 0
        ? `Waiting for ${waitingDependencies.map((dependency) => `#${dependency.number} ${dependency.title}`).join(", ")} to be completed.`
        : null;
      const stopReason = stopped
        ? this.#sources.latestStopReason(issue.id) ??
          (openQuestion ? `${openQuestion.reason}. Answer needed: ${openQuestion.prompt}` : null) ??
          dependencyReason ?? issue.warning ?? options.reason ??
          "Conveyor received the stopped state, but no blocking reason was recorded. Add the concrete blocker and required action in Conversation before resuming this item."
        : null;
      const viewIssue = { ...issue, projectedState };
      const retryable = this.#sources.retryableStoppedIssue(viewIssue, children.length, activeIssueIds.has(issue.id));
      const resumable = this.#resumablePausedIssue(viewIssue, activeIssueIds.has(issue.id));
      const resumableRollup = this.#sources.resumableRollupIssue(viewIssue, children.length, activeIssueIds.has(issue.id), openQuestion !== undefined);
      return {
        id: issue.id,
        repository: issue.repositoryId,
        repositoryPaused: this.#store.repositoryPause(issue.repositoryId) !== null,
        repositoryColor: repositoryColors.get(issue.repositoryId) ?? 1,
        number: issue.sourceNumber,
        title: issue.title,
        url: issue.sourceUrl,
        state: projectedState,
        labels: issue.labels,
        issueType: issue.metadata.type,
        issueFields: this.#issueFieldValues(issue),
        acceptanceCriteria: this.#sources.criterionApprovalStates(issue),
        testPlan: testPlanView(issue.body),
        manualGates, approval: this.#approvalOf(issue.id, manualWaiting, stopped, stageNames),
        csrfToken, notes: this.#store.notes().list(issue.id),
        ...this.#progressOf(issue, todos.get(issue.id)?.items ?? []),
        stage: issue.projectedStage,
        stageBadge: stageBadgeFor(issue, state),
        searchActors: issue.projectedStage
          ? actorsForStage(issue.projectedStage, this.#config.repositories[issue.repositoryId]?.pipeline)
          : [],
        indicators: indicators.get(issue.id) ?? [],
        activity: cursor?.state === "pending"
          ? `${cursor.stage} › ${cursor.taskInstanceId ?? cursor.list}`
          : state ? `${state.stageId} · ${state.status}` : null,
        // Live waiting/queued text supersedes the persisted warning, which can describe the
        // gate state from before the item became runnable.
        reason: stopReason ?? (manualWaiting
          ? manualWaiting.kind === "board" ? "Waiting for board approval"
            : manualWaiting.kind === "entry" ? "Waiting for configured entry approval."
              : `Waiting for configured manual gate \"${manualWaiting.gateId}\".`
          : waiting ? null : issue.warning ?? options.reason ?? null),
        cost: formatUsage(cost),
        duration: cost.durationMs > 0 ? formatDuration(cost.durationMs) : null,
        stateChangedAt: state?.updatedAt ?? issue.sourceUpdatedAt,
        ...cardTime(this.#store.listStageTransitions(issue.id), issue.projectedStage, projectedState, renderedAt),
        waiting,
        ...(this.#config.workers ? { machine: machine ?? null } : {}),
        blocked: ["blocked", "error", "needs-input", "needs-intervention"].includes(projectedState),
        inconsistent: issue.projectedState === "inconsistent",
        closable: issue.labels.includes(this.#config.labels.metadata.closable),
        noSplit: issue.labels.includes(this.#config.labels.metadata.noSplit), ...this.#approvalWarnings(issue),
        tone: tone(projectedState),
        parent: parent ? rollupRelation(parent) : null,
        parentProgress: parent && siblings.length > 0
          ? { done: siblings.filter((sibling) => sibling.satisfied).length, total: siblings.length }
          : null,
        children,
        dependencies,
        working: activeIssueIds.has(issue.id),
        ...attention(projectedState, questionIssueIds.has(issue.id) || manualWaiting !== null, longSourceWait(issue, state, renderedAt)),
        retryable,
        retryTargetStage: retryable ? this.#sources.retryTargetStage(issue.id) : null,
        paused: projectedState === "paused",
        pausable: this.#pausableIssue(viewIssue), ...this.#promotionFields(viewIssue, childrenFor(issue.id).length),
        resumable,
        resumableRollup,
        stoppedRollup: stopped && children.length > 0,
        stopExplanation: stopped ? explainStop(this.#store, issue.id) : null,
        stopHeadline: stopped && stopReason ? stopHeadline(stopReason) : null,
      };
    };
    const stageNames = new Map<string, string>();
    const stageDescriptions = new Map<string, string>();
    const stageIcons = new Map<string, string>();
    for (const pipeline of Object.values(this.#config.pipelines)) {
      for (const stage of pipeline.stages) {
        if (!stageNames.has(stage.id)) stageNames.set(stage.id, stage.name ?? displayName(stage.id));
        if (stage.description && !stageDescriptions.has(stage.id)) stageDescriptions.set(stage.id, stage.description);
        if (stage.icon && !stageIcons.has(stage.id)) stageIcons.set(stage.id, stage.icon);
      }
    }
    const recent = pagination.view === "recent"
      ? this.#recentActivity(pagination, repositoryColors)
      : undefined;
    const configuredStages = new Set(stages);
    const sourceStages = (issue: StoredIssue): string[] => {
      const repository = this.#config.repositories[issue.repositoryId];
      const pipeline = repository ? this.#config.pipelines[repository.pipeline] : null;
      if (!pipeline) return [];
      return pipeline.stages.flatMap((stage) =>
        issue.labels.includes(this.#config.labels.stageTemplate.replace("{stage}", stage.id))
          ? [stage.id]
          : [],
      );
    };
    const remainsInWorkflow = (issue: StoredIssue): boolean =>
      issue.projectedStage !== null &&
      configuredStages.has(issue.projectedStage) &&
      issue.projectedState !== "done" &&
      issue.projectedState !== "inconsistent" &&
      (sourceStages(issue).length === 1 || issue.projectedState === "active");
    const finishedRollupIds = new Set(issues
      .filter((issue) => ["done", "completed"].includes(issue.projectedState ?? ""))
      .filter((issue) => childrenFor(issue.id).length > 0)
      .filter((issue) => this.#sources.isRollupSatisfied(issue.id))
      .map((issue) => issue.id));
    /** Deliberately excludes long issue bodies and acceptance criteria. */
    const matchesBoardText = (issue: StoredIssue): boolean => {
      if (filterWords.length === 0) return true;
      const assignedAgents = issue.projectedStage
        ? actorsForStage(issue.projectedStage, this.#config.repositories[issue.repositoryId]?.pipeline)
        : [];
      const haystack = [
        issue.title,
        String(issue.sourceNumber),
        `#${issue.sourceNumber}`,
        issue.repositoryId,
        ...issue.labels,
        issue.metadata.type ?? "",
        ...this.#issueFieldValues(issue).flatMap((field) => [field.name, field.value]),
        ...assignedAgents.flatMap((agent) => [agent.name, agent.title ?? ""]),
      ].join(" ").toLocaleLowerCase();
      return filterWords.every((word) => haystack.includes(word));
    };
    const matchesDoneFilter = (issue: StoredIssue): boolean =>
      (filterRepositories.size === 0 || filterRepositories.has(issue.repositoryId)) && matchesBoardText(issue);
    const closedIssues = issues
      .filter((issue) =>
        (issue.sourceState === "closed" && !remainsInWorkflow(issue)) || finishedRollupIds.has(issue.id)
      )
      .filter(matchesDoneFilter)
      .sort((left, right) =>
        right.sourceUpdatedAt.localeCompare(left.sourceUpdatedAt) ||
        left.repositoryId.localeCompare(right.repositoryId) ||
        right.sourceNumber - left.sourceNumber
      );
    // The source-closed part of the total is a database count, not a count of the materialized list.
    // The finished roll-up parents still open at the source are all in `issues`.
    const doneTotal = this.#store.countFinishedIssues(finishedQuery) +
      issues.filter((issue) => issue.sourceState !== "closed" && finishedRollupIds.has(issue.id) && matchesDoneFilter(issue)).length;
    const workflowIssues = issues.filter((issue) =>
      !finishedRollupIds.has(issue.id) && (issue.sourceState !== "closed" || remainsInWorkflow(issue))
    );
    const backlogIssues = workflowIssues.filter((issue) => {
      if (issue.sourceState === "closed") return false;
      if (issue.parentId || !issue.labels.includes(this.#config.labels.enrollment)) return false;
      if (
        sourceStages(issue).length !== 0 ||
        (issue.projectedState !== "active" && !STOPPED_ISSUE_STATES.has(issue.projectedState ?? ""))
      ) return false;
      const stageState = stageStateFor(issue.id);
      const repository = this.#config.repositories[issue.repositoryId];
      const firstStage = repository ? this.#config.pipelines[repository.pipeline]?.stages[0]?.id : undefined;
      if (issue.projectedStage !== firstStage) return false;
      if (issue.projectedState === "active") {
        return stageState?.status === "ready" && !this.#store.getActiveWorkspace(issue.id);
      }
      return stageState?.status === issue.projectedState ||
        (issue.projectedState === "needs-input" && stageState?.status === "ready");
    });
    const backlogIds = new Set(backlogIssues.map((issue) => issue.id));
    const stageBadgeFor = (
      issue: StoredIssue,
      state: ReturnType<DashboardStore["getStageState"]>,
    ): IssueStageBadgeViewModel => itemStageBadge(
      issue.projectedStage ?? state?.stageId ?? null,
      stageNames,
      stageIcons,
      finishedRollupIds.has(issue.id) || (issue.sourceState === "closed" && !remainsInWorkflow(issue))
        ? "done"
        : backlogIds.has(issue.id)
        ? "backlog"
        : null,
    );
    const stagedIssues = workflowIssues.filter((issue) =>
      !backlogIds.has(issue.id) &&
      issue.projectedStage !== null &&
      configuredStages.has(issue.projectedStage) &&
      issue.projectedState !== "inconsistent" &&
      (sourceStages(issue).length === 1 || issue.projectedState === "active"),
    );
    const stagedIds = new Set(stagedIssues.map((issue) => issue.id));
    const attentionIssues = workflowIssues.filter((issue) =>
      !backlogIds.has(issue.id) && !stagedIds.has(issue.id),
    );
    // Conveyor cannot tell where such an item is, so it stays stopped until a person repairs its labels.
    const labelProblem = (issue: StoredIssue): string => issue.projectedStage
      ? "The issue has conflicting or invalid Conveyor labels."
      : "No valid configured stage label is present.";
    const column = (
      id: string,
      name: string,
      columnIssues: StoredIssue[],
      cost: string | null,
      issueCard: (issue: StoredIssue) => IssueCardViewModel = (issue) => card(issue),
      actors: readonly StageActorViewModel[] = [],
      complete = false,
    ): StageColumnViewModel => {
      const totalPages = complete ? 1 : Math.max(1, Math.ceil(columnIssues.length / DASHBOARD_PAGE_SIZE));
      const requestedPage = pagination.column === id ? pagination.page : 1;
      const page = Math.min(Math.max(1, requestedPage), totalPages);
      const offset = (page - 1) * DASHBOARD_PAGE_SIZE;
      return {
        id,
        name,
        actors,
        cost,
        totalIssues: columnIssues.length,
        page,
        totalPages,
        issues: (complete ? columnIssues : columnIssues.slice(offset, offset + DASHBOARD_PAGE_SIZE)).map(issueCard),
      };
    };
    // A source-closed item remains actionable only when its correlated Conveyor PR merged and
    // it still has configured workflow work after that merge.
    const awaitsOwner = (issue: StoredIssue): boolean =>
      issue.labels.includes(this.#config.labels.enrollment) &&
      (issue.sourceState !== "closed" ||
        (remainsInWorkflow(issue) && this.#store.hasMergedPullRequest(issue.id)));
    const allQuestions: QuestionViewModel[] = openQuestions.flatMap((question) => {
      const issue = byId.get(question.issueId);
      if (!issue || !awaitsOwner(issue)) return [];
      const options = questionOptions(question.options);
      const handover = this.#store.operatorDecisions().getHandover(question.id);
      return [{
        id: question.id,
        issueId: issue.id,
        repository: issue.repositoryId,
        repositoryColor: repositoryColors.get(issue.repositoryId) ?? 1,
        issueNumber: issue.sourceNumber,
        issueTitle: issue.title,
        prompt: question.prompt,
        reason: question.reason,
        options,
        allowFreeText: question.allowFreeText,
        answerError: questionConfigurationError(question.options, question.allowFreeText),
        ...(handover ? { handover: { category: handover.category, recommended: handover.recommended, reason: handover.reason } } : {}),
      }];
    });
    // Questions and stops the Operator grouped under one cause are one entry; their items have none of their own in Needs you.
    const groups: GroupViewModel[] = this.#store.operatorGroups().list().flatMap((group) => {
      const items = group.members.flatMap((member): GroupViewModel["items"] => {
        const issue = byId.get(member.issueId);
        if (!issue || !awaitsOwner(issue)) return [];
        const question = member.kind === "question" ? allQuestions.find((candidate) => candidate.id === member.ref) : undefined;
        return [{
          issueId: issue.id, repository: issue.repositoryId, repositoryColor: repositoryColors.get(issue.repositoryId) ?? 1, number: issue.sourceNumber, title: issue.title,
          kind: member.kind, detail: question ? question.prompt : this.#sources.latestStopReason(issue.id), result: member.lastResult,
        }];
      });
      if (items.length === 0) return [];
      const grouped = group.members.flatMap((member) => allQuestions.filter((question) => member.kind === "question" && question.id === member.ref));
      const options = [...new Map(grouped.flatMap((question) => question.options).map((option) => [option.id, option])).values()];
      return [{ id: group.id, cause: group.cause, items, options, allowFreeText: grouped.some((question) => question.allowFreeText), hasQuestions: items.some((item) => item.kind === "question"), hasStops: items.some((item) => item.kind === "stop") }];
    });
    const groupedIssues = new Set(groups.flatMap((group) => group.items.map((item) => item.issueId)));
    const questions = allQuestions.filter((question) => !groupedIssues.has(question.issueId));
    const total = this.#store.costSummary();
    const stageCosts = this.#store.costSummaryByStage();
    const steering = this.steeringView(pagination.runId);
    const repositorySummaries = this.#sources.repositorySummaries(issues);
    const degradedRepositories = repositorySummaries.repositories.filter((repository) => repository.health === "degraded").length;
    const unassociatedWarnings = this.#sources.repositoryErrors().filter(([repository]) => !this.#config.repositories[repository]).map(([repository, message]) => `${repository}: ${message}`);
    const drain = this.#sources.drain();
    const outage = this.#sources.githubOutage();
    return {
      title: "Conveyor",
      project: `${Object.keys(this.#config.repositories).length} repositories${degradedRepositories > 0 ? ` · ${degradedRepositories} degraded` : ""}`,
      totalUsage: formatUsage(total) ?? "0 runs",
      harnessUsage,
      ...(this.#config.workers ? { workers: this.#workers() } : {}),
      draining: drain
        ? {
          reason: drain.reason,
          upgrade: drain.upgrade
            ? {
              version: drain.upgrade.targetVersion,
              releaseUrl: `https://github.com/Abaniumbay/conveyor/releases/tag/${drain.upgrade.releaseTag}`,
            }
            : null,
        }
        : null,
      updatedAt: this.#sources.lastReconciledAt() ?? new Date().toISOString(),
      revision: this.#dashboardRevision(repositorySummaries),
      view: pagination.view,
      repositoryId: pagination.repositoryId ?? null,
      boardFilters: boardFiltersOf(pagination, filterRepositories),
      ...(recent ? { recent } : {}),
      counts: {
        board: backlogIssues.length + stagedIssues.length,
        attention: attentionIssues.length,
      },
      activeWork: {
        runnerCount: activeRuns.length,
        runnerCapacity: this.#config.settings.runners,
        runs: activeRuns.map((run) => ({ ...run, repositoryColor: repositoryColors.get(run.repository) ?? 1, ...(machines?.has(run.id) ? { machine: machines.get(run.id)! } : {}) })),
      },
      stages: stages.map((stage) => ({
        ...column(
          `stage:${stage}`,
          stageNames.get(stage) ?? displayName(stage),
          stagedIssues.filter((issue) => issue.projectedStage === stage),
          formatUsage(stageCosts.get(stage) ?? {
            runs: 0, amount: 0, currency: "USD", durationMs: 0,
            inputTokens: 0, outputTokens: 0, cachedTokens: 0, unavailableRuns: 0, inexactOutputRuns: 0,
          }),
          (issue) => card(issue),
          actorsForStage(stage),
          true,
        ),
        description: stageDescriptions.get(stage) ?? null,
        icon: stageIcons.get(stage) ?? null,
      })),
      backlog: backlogIssues.map((issue) => card(issue)),
      done: {
        id: "done",
        name: "Done",
        actors: [],
        cost: null,
        totalIssues: doneTotal,
        page: 1,
        totalPages: 1,
        issues: closedIssues.slice(0, pagination.doneLimit).map((issue) => card(issue, {
          state: finishedRollupIds.has(issue.id)
            ? issue.projectedState ?? "done"
            : issue.sourceStateReason === "completed" ? "completed" : "closed",
          reason: issue.sourceStateReason && issue.sourceStateReason !== "completed"
            ? `GitHub close reason: ${issue.sourceStateReason.replaceAll("_", " ")}.`
            : null,
        })),
      },
      attention: column(
        "attention",
        "Label problems",
        attentionIssues,
        null,
        (issue) => card(issue, { reason: labelProblem(issue) }),
      ),
      questions,
      groups,
      needsYou: workflowIssues
        .filter((issue) => ["blocked", "error", "needs-input", "needs-intervention", "rejected"].includes(issue.projectedState ?? "") ||
          this.#sources.manualGateViews(issue).some((gate) => gate.waiting) ||
          longSourceWait(issue, stageStateFor(issue.id), renderedAt) !== null)
        .filter(awaitsOwner)
        .filter((issue) => !groupedIssues.has(issue.id))
        .map((issue) => card(issue))
        .concat(attentionIssues.filter(awaitsOwner).filter((issue) => !groupedIssues.has(issue.id)).map((issue) => card(issue, { reason: labelProblem(issue) }))),
      systemWarnings: [
        ...(outage ? [githubOutageLine({ since: outage.since, waiting: outage.waitingItems.length })] : []),
        ...this.#sources.harnessLogins().map(harnessLoginLine),
        ...unassociatedWarnings,
      ],
      repositories: repositorySummaries.repositories,
      restrictedRepositories: repositorySummaries.restrictedRepositories,
      steering,
      selectedIssue: pagination.issueId && listedById.has(pagination.issueId) && listedById.get(pagination.issueId)!.projectedState !== "unlisted"
        ? card(listedById.get(pagination.issueId)!)
        : null,
      csrfToken,
    };
  }

  /** The Operator: whether it is configured, its recent runs, and the selected (or latest) run's conversation. */
  steeringView(runId: string | null): SteeringViewModel {
    const recent = this.#store.listRunsByKind("steering", 10);
    const selectedId = runId ?? recent[0]?.id ?? null;
    const run = selectedId ? this.#store.getRun(selectedId) : null;
    const problem = this.#sources.operatorProblem();
    const latest = recent[0];
    const latestReason = latest?.status === "failed" ? (this.#store.getRun(latest.id)?.result as { reason?: unknown } | null)?.reason : undefined;
    return {
      enabled: Boolean(this.#config.web?.steering),
      agent: this.#config.web?.steering?.agent ?? null,
      problem: problem ? `${problem.reason}${problem.runnerType ? ` (runner type ${problem.runnerType})` : ""}` : null,
      latestFailure: latest?.status === "failed" ? (typeof latestReason === "string" && latestReason ? latestReason : "The run failed without a recorded reason.") : null,
      selected: run?.kind === "steering"
        ? {
            id: run.id,
            status: run.status,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            events: this.#store.listRunEvents(run.id).flatMap((event) => {
              const visible = userFacingSteeringEvent(event);
              return visible ? [visible] : [];
            }),
          }
        : null,
      recent,
      decisions: this.#operatorDecisions(),
    };
  }

  /** The decisions the Operator made for the owner, newest first, each with whether the owner can still change it. */
  #operatorDecisions(): OperatorDecisionViewModel[] {
    return this.#store.operatorDecisions().list().flatMap((decision) => {
      const issue = this.#store.getIssue(decision.issueId);
      if (!issue) return [];
      const question = decision.kind === "answer" ? this.#store.getQuestion(decision.ref) : null;
      return [{
        id: decision.id, kind: decision.kind, issueId: issue.id, repository: issue.repositoryId, issueNumber: issue.sourceNumber, issueTitle: issue.title,
        subject: decision.subject, choice: decision.choice, reason: decision.reason,
        options: question ? questionOptions(question.options).map((option) => option.id) : [],
        state: decision.state, createdAt: decision.createdAt,
        changeable: decision.state === "decided" && !this.#store.hasMergedPullRequest(issue.id),
      }];
    });
  }

  /** One page of the Recent view, for the browser application. */
  recentActivityPage(pagination: DashboardPageSelection): RecentActivityViewModel {
    const repositoryColors = new Map(Object.keys(this.#config.repositories).map((repositoryId, index) => [repositoryId, (index % 8) + 1]));
    return this.#recentActivity(pagination, repositoryColors);
  }

  /** What the Done lane asks the store for: the filters, each repository's workflow and the actors of its stages. */
  #finishedQuery(
    stages: ReturnType<typeof boardStageOrder>,
    filterRepositories: ReadonlySet<string>,
    filterWords: readonly string[],
    actorsForStage: (stageId: string, pipelineId?: string) => StageActorViewModel[],
  ): FinishedIssueCountQuery {
    return {
      repositoryIds: [...filterRepositories],
      words: filterWords,
      workflows: Object.entries(this.#config.repositories).map(([repositoryId, repository]) => ({
        repositoryId,
        stages,
        sourceStageLabels: (this.#config.pipelines[repository.pipeline]?.stages ?? []).map((stage) =>
          this.#config.labels.stageTemplate.replace("{stage}", stage.id),
        ),
      })),
      stageActors: Object.entries(this.#config.repositories).flatMap(([repositoryId, repository]) =>
        (this.#config.pipelines[repository.pipeline]?.stages ?? []).map((stage) => ({
          repositoryId,
          stageId: stage.id,
          text: actorsForStage(stage.id, repository.pipeline)
            .flatMap((actor) => [actor.name, actor.title ?? ""])
            .join(" ")
            .toLocaleLowerCase(),
        })),
      ),
    };
  }

  /** The approval a person must give for this item, or null when it is stopped or waits on none. */
  #approvalOf(issueId: string, gate: ManualGateViewModel | null, stopped: boolean, stageNames: ReadonlyMap<string, string>): ApprovalNeededViewModel | null {
    if (gate === null || stopped) return null;
    return approvalNeeded(gate, stageNames.get(gate.stageId) ?? displayName(gate.stageId), this.#store.getCurrentPullRequest(issueId)?.url ?? null);
  }

  #recentActivity(
    pagination: DashboardPageSelection,
    repositoryColors: ReadonlyMap<string, number>,
  ): RecentActivityViewModel {
    const types = pagination.recentTypes && pagination.recentTypes.length > 0
      ? [...new Set(pagination.recentTypes)]
      : [...DEFAULT_ACTIVITY_TYPES];
    const selectedTypes = new Set(types);
    const eventTypes = activityEventTypes(selectedTypes);
    const selectedRepositories = new Set(pagination.repositoryIds ?? []);
    const configuredRepositories = [...selectedRepositories].filter((repositoryId) => this.#config.repositories[repositoryId] !== undefined);
    const rangeStartedAt = pagination.recentCursor
      ? null
      : new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    if (selectedRepositories.size > 0 && configuredRepositories.length === 0) {
      return { types, repositoryIds: [...selectedRepositories], events: [], nextCursor: null, rangeStartedAt };
    }
    const events: RecentActivityEventViewModel[] = [];
    let cursor = pagination.recentCursor ?? null;
    let nextCursor: { occurredAt: string; id: string | null } | null = null;
    let exhausted = false;
    let inspected = 0;
    while (!exhausted && events.length < 50 && inspected < recentActivityCandidateLimit) {
      // Fetch one extra source record so the cursor never claims that another page exists
      // merely because the current batch happened to end on its size boundary.
      const candidateLimit = Math.min(101, recentActivityCandidateLimit - inspected);
      const candidates = this.#store.listRecentActivity({
        from: rangeStartedAt,
        before: cursor,
        limit: candidateLimit,
        repositoryIds: configuredRepositories,
        eventTypes,
      });
      if (candidates.length === 0) {
        exhausted = true;
        break;
      }
      let processed = 0;
      for (const event of candidates) {
        processed += 1;
        const classified = this.#classifyRecentActivity(event, repositoryColors);
        if (!classified || !activityChosen(classified, selectedTypes, selectedRepositories)) continue;
        events.push(classified);
        if (events.length === 50) break;
      }
      inspected += processed;
      const last = candidates[processed - 1]!;
      cursor = { occurredAt: last.occurredAt, id: last.id };
      nextCursor = cursor;
      exhausted = processed === candidates.length && candidates.length < candidateLimit;
    }
    if (exhausted && rangeStartedAt) {
      // The first page is bounded to the last day. A cursor without an ID means strictly before
      // that range boundary, allowing Load more to continue into retained history.
      const older = this.#store.listRecentActivity({
        from: null,
        before: { occurredAt: rangeStartedAt, id: null },
        limit: 1,
        repositoryIds: configuredRepositories,
        eventTypes,
      });
      nextCursor = older.length > 0 ? { occurredAt: rangeStartedAt, id: null } : null;
    } else if (exhausted) {
      nextCursor = null;
    }
    return { types, repositoryIds: [...selectedRepositories], events, nextCursor, rangeStartedAt };
  }

  #classifyRecentActivity(
    event: ReturnType<DashboardStore["listRecentActivity"]>[number],
    repositoryColors: ReadonlyMap<string, number>,
  ): RecentActivityEventViewModel | null {
    const stageName = (id: string) => this.#activityStageName(event.repositoryId, id);
    const logged = event.event;
    const described = logged ? ACTIVITY_EVENTS[logged.type] : undefined;
    const type = logged ? described?.type ?? null : this.#transitionType(event);
    if (!type) return null;
    const item = event.repositoryId !== null && event.issueNumber !== null;
    return {
      id: event.id,
      occurredAt: event.occurredAt,
      type,
      repository: event.repositoryId,
      repositoryColor: event.repositoryId === null ? 1 : repositoryColors.get(event.repositoryId) ?? 1,
      issueNumber: event.issueNumber,
      issueTitle: event.issueTitle,
      issueUrl: item ? `/issues/${encodeURIComponent(event.repositoryId!)}/${event.issueNumber!}` : null,
      fromStage: logged || event.fromStage === null ? null : stageName(event.fromStage),
      toStage: logged || event.toStage === null ? null : stageName(event.toStage),
      reason: event.reason,
      summary: logged && described ? described.describe(logged, { stage: event.fromStage, stageName }) : null,
      actor: logged ? activityActor(logged) : null,
    };
  }

  /** The kind of a stage move or a completion, from the item's pipeline order. */
  #transitionType(event: ReturnType<DashboardStore["listRecentActivity"]>[number]): RecentActivityType | null {
    if (event.source === "done" || event.source === "done-fallback") return "done";
    const byKind = TRANSITION_KIND_TYPES.get(event.kind);
    if (byKind) return byKind;
    if (STOPPED_RESULTS.has(event.resultStatus ?? "")) return "stopped";
    const direction = this.#stageDirection(event);
    if (direction < 0) return "sent-back";
    if (event.kind === "advance" || direction > 0) return "moved-forward";
    return null;
  }

  /** Whether a move went back (negative) or forward (positive) in the item's pipeline; 0 when either stage is not in it. */
  #stageDirection(event: ReturnType<DashboardStore["listRecentActivity"]>[number]): number {
    const pipeline = this.#config.pipelines[this.#config.repositories[event.repositoryId ?? ""]?.pipeline ?? ""];
    const configuredStages = pipeline?.stages ?? [];
    const from = configuredStages.findIndex((stage) => stage.id === event.fromStage);
    const to = configuredStages.findIndex((stage) => stage.id === event.toStage);
    return from < 0 || to < 0 ? 0 : Math.sign(to - from);
  }

  /** A stage's configured name in the repository's pipeline, or its id made readable. */
  #activityStageName(repositoryId: string | null, stageId: string): string {
    const pipeline = this.#config.pipelines[this.#config.repositories[repositoryId ?? ""]?.pipeline ?? ""];
    const stage = pipeline?.stages.find((candidate) => candidate.id === stageId);
    return stage?.name ?? displayName(stageId);
  }

  /** One item's card, for an item the live dashboard model does not hold (finished long ago). */
  issueDetails(csrfToken: string, issueId: string): IssueCardViewModel | null {
    // This route is deliberately independent from dashboard(). A dialog is normally opened for
    // one card, so rebuilding every board column, rollup, and repository summary here would make
    // the on-demand endpoint proportional to the board rather than to the item being opened.
    const issue = this.#store.getIssue(issueId);
    if (!issue || issue.projectedState === "unlisted") return null;
    const repositoryColors = new Map(Object.keys(this.#config.repositories).map((repositoryId, index) =>
      [repositoryId, (index % 8) + 1],
    ));
    const pipeline = this.#config.pipelines[this.#config.repositories[issue.repositoryId]?.pipeline ?? ""];
    const stages = pipeline?.stages ?? [];
    const stageNames = stages.map((stage) => stage.name ?? displayName(stage.id));
    const stageNamesById = new Map<string, string>();
    const stageIconsById = new Map<string, string>();
    for (const stage of stages) {
      stageNamesById.set(stage.id, stage.name ?? displayName(stage.id));
      if (stage.icon) stageIconsById.set(stage.id, stage.icon);
    }
    const activeIssueIds = new Set(this.#store.listActiveIssueRuns().map((run) => run.issueId));
    const allOpenQuestions = this.#store.listOpenQuestions();
    const openQuestions = allOpenQuestions.filter((question) => question.issueId === issue.id);
    const questionIssueIds = new Set(allOpenQuestions.map((question) => question.issueId));
    const relatedIssues = new Map<string, StoredIssue>([[issue.id, issue]]);
    const relatedIssue = (id: string): StoredIssue | null => {
      if (!relatedIssues.has(id)) {
        const candidate = this.#store.getIssue(id);
        if (candidate) relatedIssues.set(id, candidate);
      }
      return relatedIssues.get(id) ?? null;
    };
    // Board cards show only enrolled children and parents, but their dependency list deliberately
    // retains unlisted relationship stubs so a stopped item can still say what it is waiting for.
    const boardIssue = (id: string): StoredIssue | null => {
      const candidate = relatedIssue(id);
      return candidate?.projectedState === "unlisted" ? null : candidate;
    };
    const stageStates = new Map<string, ReturnType<DashboardStore["getStageState"]>>();
    const stageStateFor = (id: string) => {
      if (!stageStates.has(id)) stageStates.set(id, this.#store.getStageState(id));
      return stageStates.get(id)!;
    };
    const childrenByParent = new Map<string, ReturnType<DashboardStore["listChildren"]>>();
    const childrenFor = (id: string) => {
      if (!childrenByParent.has(id)) childrenByParent.set(id, this.#store.listChildren(id));
      return childrenByParent.get(id)!;
    };
    const dependenciesByIssue = new Map<string, ReturnType<DashboardStore["listDependencies"]>>();
    const dependenciesFor = (id: string) => {
      if (!dependenciesByIssue.has(id)) dependenciesByIssue.set(id, this.#store.listDependencies(id));
      return dependenciesByIssue.get(id)!;
    };
    const relation = (item: StoredIssue): IssueRelationViewModel => ({
      id: item.id,
      repository: item.repositoryId,
      number: item.sourceNumber,
      title: item.title,
      url: item.sourceUrl,
      satisfied: item.sourceState === "closed" || item.projectedState === "done" || item.projectedState === "completed",
    });
    const rollupRelation = (item: StoredIssue): IssueRelationViewModel => ({
      ...relation(item),
      satisfied: this.#sources.isRollupSatisfied(item.id),
    });
    const withProgress = (item: StoredIssue, base: IssueRelationViewModel): IssueRelationViewModel => {
      if (base.satisfied) return base;
      const state = item.projectedState ?? item.sourceState;
      const signal = activeIssueIds.has(item.id)
        ? "run"
        : questionIssueIds.has(item.id) || STOPPED_ISSUE_STATES.has(state) || state === "inconsistent" ? "stop" : "wait";
      return { ...base, signal, state: displayName(state) };
    };
    const sourceStages = (item: StoredIssue): string[] => {
      const itemPipeline = this.#config.pipelines[this.#config.repositories[item.repositoryId]?.pipeline ?? ""];
      return itemPipeline?.stages.flatMap((stage) =>
        item.labels.includes(this.#config.labels.stageTemplate.replace("{stage}", stage.id)) ? [stage.id] : [],
      ) ?? [];
    };
    const isBacklog = (item: StoredIssue): boolean => {
      if (item.sourceState === "closed" || item.parentId || !item.labels.includes(this.#config.labels.enrollment)) return false;
      if (sourceStages(item).length !== 0 ||
        (item.projectedState !== "active" && !STOPPED_ISSUE_STATES.has(item.projectedState ?? ""))) return false;
      const itemPipeline = this.#config.pipelines[this.#config.repositories[item.repositoryId]?.pipeline ?? ""];
      if (item.projectedStage !== itemPipeline?.stages[0]?.id) return false;
      const state = stageStateFor(item.id);
      return item.projectedState === "active"
        ? state?.status === "ready" && !this.#store.getActiveWorkspace(item.id)
        : state?.status === item.projectedState || (item.projectedState === "needs-input" && state?.status === "ready");
    };
    const childRelation = (child: StoredIssue): IssueRelationViewModel => {
      const base = rollupRelation(child);
      const names = ["Backlog", ...stageNames, "Done"];
      const stageIndex = child.projectedStage ? stages.findIndex((stage) => stage.id === child.projectedStage) : -1;
      const index = base.satisfied ? names.length - 1 : isBacklog(child) || stageIndex < 0 ? 0 : stageIndex + 1;
      return { ...withProgress(child, base), station: { index, count: names.length, name: names[index]! } };
    };
    const liveStatus = this.#sources.liveStatusReader([issue], {
      stageState: stageStateFor,
      dependencies: dependenciesFor,
      children: childrenFor,
      issue: relatedIssue,
    }, { workerWait: this.#config.workers !== undefined });
    const state = stageStateFor(issue.id);
    const cost = this.#store.costSummary({ issueId: issue.id });
    const children = childrenFor(issue.id).flatMap(({ issueId: childId }) => {
      const child = boardIssue(childId);
      return child ? [childRelation(child)] : [];
    });
    const dependencies = dependenciesFor(issue.id).flatMap((dependencyId) => {
      const dependency = relatedIssue(dependencyId);
      return dependency ? [withProgress(dependency, relation(dependency))] : [];
    });
    const parent = issue.parentId ? boardIssue(issue.parentId) : null;
    const siblings = parent
      ? childrenFor(parent.id).flatMap(({ issueId: siblingId }) => {
          const sibling = boardIssue(siblingId);
          return sibling ? [rollupRelation(sibling)] : [];
        })
      : [];
    const configuredStages = new Set(Object.values(this.#config.pipelines).flatMap((itemPipeline) =>
      itemPipeline.stages.map((stage) => stage.id),
    ));
    const remainsInWorkflow = issue.projectedStage !== null &&
      configuredStages.has(issue.projectedStage) &&
      issue.projectedState !== "done" &&
      issue.projectedState !== "inconsistent" &&
      (sourceStages(issue).length === 1 || issue.projectedState === "active");
    const finishedRollup = ["done", "completed"].includes(issue.projectedState ?? "") &&
      childrenFor(issue.id).length > 0 && this.#sources.isRollupSatisfied(issue.id);
    const finished = (issue.sourceState === "closed" && !remainsInWorkflow) || finishedRollup;
    const doneState = finishedRollup
      ? issue.projectedState ?? "done"
      : issue.sourceStateReason === "completed" ? "completed" : "closed";
    const doneReason = issue.sourceStateReason && issue.sourceStateReason !== "completed"
      ? `GitHub close reason: ${issue.sourceStateReason.replaceAll("_", " ")}.`
      : null;
    const projectedState = finished ? doneState : issue.projectedState ?? issue.sourceState;
    const stageBadge = itemStageBadge(
      issue.projectedStage ?? state?.stageId ?? null,
      stageNamesById,
      stageIconsById,
      finished ? "done" : isBacklog(issue) ? "backlog" : null,
    );
    const manualGates = this.#sources.manualGateViews(issue);
    const manualWaiting = manualGates.find((gate) => gate.waiting) ?? null;
    const waiting = !questionIssueIds.has(issue.id) ? liveStatus(issue) : null;
    const retry = !activeIssueIds.has(issue.id) ? this.#sources.retryWaiting(issue.id) : null;
    const liveWaiting = withMissing(waiting ?? retry, this.#config.workers !== undefined);
    const stopped = STOPPED_ISSUE_STATES.has(projectedState);
    const openQuestion = stopped ? openQuestions[0] : undefined;
    const waitingDependencies = dependencies.filter((dependency) => !dependency.satisfied);
    const dependencyReason = waitingDependencies.length > 0
      ? `Waiting for ${waitingDependencies.map((dependency) => `#${dependency.number} ${dependency.title}`).join(", ")} to be completed.`
      : null;
    const stopReason = stopped
      ? this.#sources.latestStopReason(issue.id) ??
        (openQuestion ? `${openQuestion.reason}. Answer needed: ${openQuestion.prompt}` : null) ??
        dependencyReason ?? issue.warning ?? doneReason ??
        "Conveyor received the stopped state, but no blocking reason was recorded. Add the concrete blocker and required action in Conversation before resuming this item."
      : null;
    const viewIssue = { ...issue, projectedState };
    const retryable = this.#sources.retryableStoppedIssue(viewIssue, children.length, activeIssueIds.has(issue.id));
    const resumable = this.#resumablePausedIssue(viewIssue, activeIssueIds.has(issue.id));
    const resumableRollup = this.#sources.resumableRollupIssue(viewIssue, children.length, activeIssueIds.has(issue.id), openQuestion !== undefined);
    const indicators = this.#store.listIndicators(issue.id)
      .filter((indicator) => indicator.id !== CI_INDICATOR_ID || this.#config.repositories[issue.repositoryId]?.ci?.mode !== "disabled")
      .map((indicator) => indicatorView(indicator, Date.now()));
    const actorsForStage = (stageId: string): StageActorViewModel[] => {
      const actors: StageActorViewModel[] = [];
      const addAgent = (agentId: string) => {
        const agent = this.#config.agents[agentId];
        actors.push({ type: "agent", name: agent?.name ?? displayName(agentId), title: agent?.title ?? "AI agent" });
      };
      for (const stage of stages.filter((candidate) => candidate.id === stageId)) {
        if (isNativeStage(stage)) {
          const agentIds = stage.actions.flatMap((task) => task.task !== "agent.run" ? [] : [
            ...(typeof task.with?.agent === "string" ? [task.with.agent] : []),
            ...(Array.isArray(task.with?.agents) ? task.with.agents.filter((value): value is string => typeof value === "string") : []),
          ]);
          if (agentIds.length === 0) actors.push({ type: "script", name: "Script", title: null });
          else agentIds.forEach(addAgent);
        } else if (stage.run.type !== "agent") {
          actors.push({ type: "script", name: "Script", title: null });
        } else addAgent(stage.run.agent);
      }
      return [...new Map(actors.map((actor) => [`${actor.type}:${actor.name}:${actor.title ?? ""}`, actor])).values()];
    };
    const cursor = this.#store.executions().getCursor(issue.id);
    const tone = (itemState: string): IssueTone => {
      if (itemState === "done" || itemState === "completed") return "success";
      if (["blocked", "error", "rejected", "needs-intervention", "inconsistent"].includes(itemState)) return "danger";
      if (["paused", "needs-input"].includes(itemState)) return "warning";
      return itemState === "closed" ? "muted" : "active";
    };
    return {
      id: issue.id,
      repository: issue.repositoryId,
      repositoryPaused: this.#store.repositoryPause(issue.repositoryId) !== null,
      repositoryColor: repositoryColors.get(issue.repositoryId) ?? 1,
      number: issue.sourceNumber,
      title: issue.title,
      url: issue.sourceUrl,
      state: projectedState,
      labels: issue.labels,
      issueType: issue.metadata.type,
      issueFields: this.#issueFieldValues(issue),
      acceptanceCriteria: this.#sources.criterionApprovalStates(issue),
      testPlan: testPlanView(issue.body),
      manualGates, approval: this.#approvalOf(issue.id, manualWaiting, stopped, stageNamesById),
      csrfToken, notes: this.#store.notes().list(issue.id),
      ...this.#todoDetails(issue),
      stage: issue.projectedStage,
      stageBadge,
      searchActors: issue.projectedStage ? actorsForStage(issue.projectedStage) : [],
      indicators,
      activity: cursor?.state === "pending" ? `${cursor.stage} › ${cursor.taskInstanceId ?? cursor.list}` : state ? `${state.stageId} · ${state.status}` : null,
      reason: stopReason ?? (manualWaiting
        ? manualWaiting.kind === "board" ? "Waiting for board approval"
          : manualWaiting.kind === "entry" ? "Waiting for configured entry approval."
            : `Waiting for configured manual gate \"${manualWaiting.gateId}\".`
        : liveWaiting ? null : issue.warning ?? doneReason ?? null),
      cost: formatUsage(cost),
      duration: cost.durationMs > 0 ? formatDuration(cost.durationMs) : null,
      stateChangedAt: state?.updatedAt ?? issue.sourceUpdatedAt,
      ...cardTime(this.#store.listStageTransitions(issue.id), issue.projectedStage, projectedState, Date.now()),
      waiting: liveWaiting,
      blocked: ["blocked", "error", "needs-input", "needs-intervention"].includes(projectedState),
      inconsistent: issue.projectedState === "inconsistent",
      closable: issue.labels.includes(this.#config.labels.metadata.closable),
      noSplit: issue.labels.includes(this.#config.labels.metadata.noSplit), ...this.#approvalWarnings(issue),
      tone: tone(projectedState),
      parent: parent ? rollupRelation(parent) : null,
      parentProgress: parent && siblings.length > 0 ? { done: siblings.filter((sibling) => sibling.satisfied).length, total: siblings.length } : null,
      children,
      dependencies,
      working: activeIssueIds.has(issue.id),
      ...attention(projectedState, questionIssueIds.has(issue.id) || manualWaiting !== null, longSourceWait(issue, state, Date.now())),
      retryable,
      retryTargetStage: retryable ? this.#sources.retryTargetStage(issue.id) : null,
      paused: projectedState === "paused",
      pausable: this.#pausableIssue(viewIssue), ...this.#promotionFields(viewIssue, childrenFor(issue.id).length),
      resumable,
      resumableRollup,
      stoppedRollup: stopped && children.length > 0,
      stopExplanation: stopped ? explainStop(this.#store, issue.id) : null,
      stopHeadline: stopped && stopReason ? stopHeadline(stopReason) : null,
    };
  }

  /** A worker, by the name it has among the workers that were not revoked, and a page of the steps it ran, the newest first. */
  workerPage(name: string, before?: string, now: Date = new Date()): WorkerPageViewModel | null {
    if (!this.#config.workers) return null;
    const worker = this.#workers().find((candidate) => candidate.name === name);
    if (!worker) return null;
    const history = (windowMs: number, bucketMs: number) => loadBuckets(this.#store.workers().loadHistory(worker.id, { from: new Date(now.getTime() - windowMs).toISOString(), to: now.toISOString() }), now.getTime(), bucketMs, windowMs / bucketMs);
    return {
      worker, ...workerSteps(this.#store, worker.id, before), timeline: this.#store.workers().timeline(worker.id),
      history: { day: history(DAY_MS, HOUR_MS), week: history(7 * DAY_MS, DAY_MS) },
      now: now.toISOString(),
    };
  }

  /** One page of an item's runs, newest first, each with its latest events. */
  issueActivity(issueId: string, before?: string, options: { runsOnly?: boolean } = {}): IssueActivityViewModel | null {
    const issue = this.#store.getIssue(issueId);
    if (!issue || issue.projectedState === "unlisted") return null;
    const page = this.#store.listIssueActivityPage(issueId, {
      ...(before ? { before } : {}),
      limit: options.runsOnly ? ACTIVITY_RUN_LIST_SIZE : ACTIVITY_RUN_PAGE_SIZE,
    });
    // Without a workers endpoint nothing says where a step ran, whatever was recorded while there was one.
    const shown = this.#config.workers !== undefined;
    const machineOf = (execution: (typeof page.entries)[number]["execution"]): RunMachineViewModel | null => (!shown || !execution?.machine ? null
      : execution.machine.kind === "worker" ? { kind: "worker", name: execution.machine.name } : { kind: "coordinator" });
    return {
      issueId,
      runs: page.entries.map(({ run, execution }) => {
        if (!run) {
          return {
            id: execution.id, stageId: execution.stageId, stepId: execution.stepId, attempt: 0, kind: "script",
            status: execution.outcome ?? "running", machine: machineOf(execution), outcome: execution.outcome,
            startedAt: execution.startedAt, finishedAt: execution.finishedAt, result: null, events: [], nextEventBefore: null,
            reusedFrom: execution.reusedFrom,
          };
        }
        const events = options.runsOnly ? { events: [], nextBefore: null } : this.#store.listRunEventsPage(run.id, { limit: ACTIVITY_EVENT_PAGE_SIZE });
        return {
          id: run.id,
          stageId: run.stageId,
          stepId: null,
          attempt: run.attempt,
          kind: run.kind,
          status: run.status,
          machine: machineOf(execution),
          outcome: execution?.outcome ?? null,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          result: run.result,
          events: events.events,
          nextEventBefore: events.nextBefore,
          reusedFrom: null,
        };
      }),
      nextRunBefore: page.nextBefore,
    };
  }

  /** One page of a run's events, for an item's activity. */
  issueRunEvents(issueId: string, runId: string, before?: number): IssueRunEventsViewModel | null {
    const issue = this.#store.getIssue(issueId);
    const run = this.#store.getRun(runId);
    if (!issue || issue.projectedState === "unlisted" || run?.issueId !== issueId) return null;
    const page = this.#store.listRunEventsPage(runId, {
      ...(before === undefined ? {} : { before }),
      limit: ACTIVITY_EVENT_PAGE_SIZE,
    });
    return {
      issueId,
      runId,
      events: page.events,
      nextEventBefore: page.nextBefore,
    };
  }

  /** Where an item is now, how it moved between stages, and its review findings. */
  issueJourney(issueId: string): IssueJourneyViewModel | null {
    const now = this.#sources.itemNow(issueId, { workerWait: this.#config.workers !== undefined });
    const transitions = itemTransitions(this.#config, this.#store, issueId);
    if (!now || !transitions) return null;
    // Judged by the last decided review round: a finding blocks when it blocked that decision or the policy makes it block in that round.
    const latest = this.#store.reviewRounds().latest(issueId);
    const policy = reviewPolicyOf(this.#config);
    const blocks = (finding: { id: string; priority: Parameters<typeof findingBlocks>[0] }) => latest?.blockers.includes(finding.id) === true || findingBlocks(finding.priority, latest?.round ?? 1, policy);
    return {
      issueId,
      now,
      transitions,
      gateEvaluations: itemGateEvaluations(this.#store, issueId),
      usage: [...this.#store.costSummaryByStage({ issueId })].map(([stageId, cost]) => ({
        stageId, runs: cost.runs, runSeconds: Math.round(cost.durationMs / 1000),
        inputTokens: cost.inputTokens, outputTokens: cost.outputTokens, cachedTokens: cost.cachedTokens,
        amount: cost.unavailableRuns >= cost.runs ? null : cost.amount,
        unpricedRuns: cost.unavailableRuns,
        outputIncomplete: cost.inexactOutputRuns > 0,
      })),
      findings: this.#store.findings().listVisible(issueId).map((finding) => ({
        id: finding.id,
        type: finding.type,
        state: finding.state,
        ...(finding.priority ? { priority: finding.priority } : {}),
        ...(finding.state === "open" && !blocks(finding) ? { advisory: true as const } : {}),
        author: finding.author,
        location: finding.path === null ? null : finding.line === null ? finding.path : `${finding.path}:${finding.line}`,
        url: finding.url,
        summary: finding.body.length > 240 ? `${finding.body.slice(0, 240)}…` : finding.body,
        ...(finding.dismissal ? { dismissal: { actor: finding.dismissal.actor, reason: finding.dismissal.reason } } : {}),
      })),
      skippedReviews: this.#store.findings().skippedNative(issueId).map((review) => ({
        author: review.author,
        url: review.url,
        skippedAt: review.skippedAt,
        active: review.active,
      })),
    };
  }

  /** Memory, disks and uptime of the server. */
  async systemStatus(): Promise<SystemStatusViewModel> {
    return collectSystemStatus({
      now: () => new Date().toISOString(),
      database: this.#config.settings.database,
      artifacts: this.#config.settings.artifacts,
      temporaryDirectory: tmpdir(),
      // Agent scratch paths are siblings of managed worktrees, so their capacity
      // follows the configured workspaces filesystem rather than the host TMPDIR.
      workspaceScratch: this.#config.settings.workspaces,
    });
  }

  /** The item's conversation, its latest 100 messages. */
  issueDescription(issueId: string): IssueDescriptionViewModel | null {
    const issue = this.#store.getIssue(issueId);
    if (!issue || issue.projectedState === "unlisted") return null;
    return { issueId, description: itemDescription(issue.body) };
  }

  issueConversation(issueId: string): IssueConversationViewModel | null {
    const issue = this.#store.getIssue(issueId);
    if (!issue || issue.projectedState === "unlisted") return null;
    return {
      issueId,
      messages: this.#store.listConversationMessages(issueId, 100).map((message) => ({
        id: message.id,
        stageId: message.stageId,
        actorType: message.actorType,
        actorId: message.actorId,
        actorName: message.actorName,
        actorAvatar: message.actorType === "user" ? this.#store.dashboardAccountByUsername(message.actorName)?.avatar ?? null : null,
        actorTitle: message.actorTitle,
        message: message.message,
        createdAt: message.createdAt,
      })),
    };
  }

  /** An Operator run's status, or null when the run is not one. */
  getSteeringRun(runId: string): { id: string; status: string } | null {
    const run = this.#store.getRun(runId);
    return run?.kind === "steering" ? { id: run.id, status: run.status } : null;
  }

  /** An Operator run's user-facing events after a sequence. */
  getSteeringEvents(runId: string, after: number): Array<{
    sequence: number;
    type: string;
    text: string;
    createdAt: string;
  }> {
    if (!this.getSteeringRun(runId)) return [];
    return this.#store.listRunEvents(runId).flatMap((event) => {
      if (event.sequence <= after) return [];
      const visible = userFacingSteeringEvent(event);
      return visible ? [visible] : [];
    });
  }

  #issueFieldValues(issue: StoredIssue): Array<{ name: string; value: string }> {
    const configured = this.#config.repositories[issue.repositoryId]?.refinement?.fields ?? [];
    return configured.flatMap((name) => {
      const entry = Object.entries(issue.metadata.fields).find(([field]) => field.toLocaleLowerCase() === name.toLocaleLowerCase());
      return entry ? [{ name: entry[0], value: entry[1] }] : [];
    });
  }

  /** Whether the item is promoted, and whether it can be. */
  #promotionFields(issue: StoredIssue, childCount: number): { promoted: boolean; promotable: boolean } {
    return { promoted: this.#store.promotionOf(issue.id) !== null, promotable: promotableIssue(issue, childCount) };
  }

  /** Whether an open, enrolled item with a stage can be paused by adding the paused label. */
  #pausableIssue(issue: StoredIssue): boolean {
    return issue.sourceState === "open" && issue.projectedStage !== null &&
      issue.labels.includes(this.#config.labels.enrollment) &&
      !["paused", "done", "unlisted", "inconsistent", "rejected"].includes(issue.projectedState ?? "");
  }

  /** The warning for each approval label of the item that names no stage of its pipeline; none when all are known. */
  #approvalWarnings(issue: StoredIssue): { approvalWarnings?: string[] } {
    const repository = this.#config.repositories[issue.repositoryId];
    const stageIds = (repository ? this.#config.pipelines[repository.pipeline]?.stages ?? [] : []).map((stage) => stage.id);
    const warnings = unknownApprovalLabels(this.#config.labels, stageIds, issue.labels).map(unknownApprovalWarning);
    return warnings.length > 0 ? { approvalWarnings: warnings } : {};
  }

  /** The todo progress, or the criteria-with-tests progress an implementation item shows while it has no todo list. */
  #todoDetails(issue: StoredIssue) {
    const todos = this.#store.todos();
    const todoRounds = todos.rounds(issue.id).map((round) => ({ items: round.items }));
    return { ...this.#progressOf(issue, todos.get(issue.id)?.items ?? []), ...(todoRounds.length > 0 ? { todoRounds } : {}) };
  }

  #progressOf(issue: StoredIssue, items: readonly TodoItem[]): { todos: IssueTodosViewModel | null; evidence: IssueEvidenceViewModel | null } {
    const implementing = items.length === 0 && stageIdHasRole(this.#config, issue.repositoryId, issue.projectedStage ?? undefined, "implementation");
    return { todos: todosView(items), evidence: implementing ? evidenceView(this.#sources.criterionApprovalStates(issue)) : null };
  }

  /** Whether an open paused item can safely be resumed by removing the paused label. */
  #resumablePausedIssue(issue: StoredIssue, running: boolean): boolean {
    return issue.sourceState === "open" && issue.projectedState === "paused" &&
      issue.labels.includes(this.#config.labels.metadata.paused) && !running;
  }
}

/** The recorded test plan reduced to what the details show; null when the item has none. */
function testPlanView(body: string): IssueTestPlanViewModel | null {
  const plan = testPlanOf(body);
  if (!plan) return null;
  const list = (items: unknown): string[] => (Array.isArray(items) ? items.filter((item): item is string => typeof item === "string") : []);
  if (typeof plan.constraints !== "object") return null;
  return {
    cases: plan.cases.flatMap((entry: unknown) => {
      // The body is hand-editable: a malformed case is dropped so one bad body never breaks the board.
      if (typeof entry !== "object" || entry === null) return [];
      const { id, criterionId, kind, proves } = entry as Record<string, unknown>;
      return typeof id === "string" && typeof criterionId === "string" && typeof kind === "string" && typeof proves === "string" ? [{ id, criterionId, kind, proves }] : [];
    }),
    constraints: { mustNotTouch: list(plan.constraints.mustNotTouch), reuse: list(plan.constraints.reuse), redLines: list(plan.constraints.redLines) },
  };
}
