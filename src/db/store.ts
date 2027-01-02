import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { Indicator, StoredIndicator } from "../app/indicators";
import type { Observation } from "../events/catalogue";
import { currentEventContext } from "../events/context";
import { EventThrottle } from "../events/throttle";
import type { SourceMirrorStorage } from "../source/client";
import { FlakyTests } from "./flaky";
import { AdvisoryCiWatchStore } from "./advisory-ci";
import { vacuumInto } from "./backup";
import { isStopCause, type StopCause } from "../core/stop-cause";
import { parseStopFacts, type StopFacts } from "../core/stop-facts";
import { eventLog, type EventLog } from "./event-log";
import { ExecutionStore, type ExecutionStoreOptions } from "./journal";
import { ManualGateApprovals } from "./manual-gates";
import { OperatorDecisions } from "./operator-decisions";
import { OperatorGroups } from "./operator-groups";
import { applyMigrationSql, migrations, type Migration } from "./migrations";
import { ReportQueries } from "./reports";
import { ReviewFindings } from "./review-findings";
import { CriterionApprovals, ReviewBaselines, StageEntryBaselines } from "./review-records";
import { ReviewThreads } from "./review-threads";
import { ReviewRounds } from "./review-rounds";
import { ItemNotes } from "./item-notes";
import { GateEvaluations } from "./gate-evaluations";
import { ItemTodos } from "./todos";
import { StopExplanations } from "./stop-explanations";
import { ReleaseLookups } from "./release-lookups";
import { StepExecutions, type StepExecution } from "./step-executions";
import { EnvironmentChecks } from "./environment-checks";
import { Workers } from "./workers";

/** The deterministic one-line stand-in for a stop with no explanation: the first line of the recorded reason, cut to 300 characters. */
export function stopHeadline(reason: string): string {
  const firstLine = reason.trim().split(/\r\n|[\r\n\u2028\u2029]/)[0]!.replace(/\s+/g, " ").trim();
  return firstLine.slice(0, 300).trimEnd();
}

export interface RepositoryRecord {
  id: string;
  configName: string;
  source: string;
  address: string;
  folder: string;
  configHash: string;
}

export type RepositoryVisibility = "public" | "private" | "unknown";

/** Last observed source visibility for operator-facing repository trust status. */
export interface RepositoryTrustStatus {
  repositoryId: string;
  visibility: RepositoryVisibility;
  checkedAt: string;
  warning: string | null;
}

/** A durable operational pause for one configured repository. */
export interface RepositoryPause {
  repositoryId: string;
  actor: string;
  pausedAt: string;
  reason: string | null;
}

/** The GitHub issue type and the organization issue-field values Conveyor shows beside labels. */
export interface IssueMetadata {
  type: string | null;
  fields: Record<string, string>;
  /** The source `updatedAt` at which the field values were last read from GitHub. */
  fieldsSyncedAt?: string;
}

export interface IssueProjection {
  id: string;
  repositoryId: string;
  sourceNumber: number;
  sourceUrl: string;
  title: string;
  body: string;
  sourceState: string;
  sourceStateReason?: string | null;
  labels: string[];
  sourceUpdatedAt: string;
  /** When title and body were last admitted into the agent-visible source snapshot. */
  acceptedTextAt?: string | null;
  parentId?: string | null;
  /** The issue type the source reports; undefined leaves the stored type as it is. */
  issueType?: string | null;
}

/** Authoritative test evidence recorded for one acceptance criterion. */
export interface CriterionTestEvidence {
  criterionId: string;
  manual: boolean;
  tests: Array<{ name: string; file: string; line?: number; description?: string; caseId?: string }>;
  /** Why the criterion is already satisfied on the base branch (exempts it from the base-branch check); null when not claimed. */
  baseSatisfiedReason: string | null;
  /** The ids of the item's release lookups the entry cites, in the order given; absent when it cites none. */
  lookups?: string[];
  recordedHead: string | null;
  sourceLinkHead: string | null;
  recordedAt: string;
}

export interface StoredIssue extends IssueProjection {
  metadata: IssueMetadata;
  queueRank: number | null;
  projectedStage: string | null;
  projectedState: string | null;
  warning: string | null;
  projectionChangedAt: string;
}

export interface CostSummary {
  runs: number;
  amount: number;
  currency: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  unavailableRuns: number;
  /** Runs whose output count is partial: no final event, or recorded before output counts were exact. */
  inexactOutputRuns: number;
}

/** What the Done lane counts: closed outside workflow, or a finished roll-up parent. `$workflow` is the workflow clause. */
const FINISHED_ISSUE_SQL = `(
        (issues.source_state = 'closed' AND NOT ($workflow)) OR
        (COALESCE(issues.projected_state, '') IN ('done', 'completed') AND EXISTS (
          SELECT 1 FROM issue_relationships WHERE parent_id = issues.id
        ))
      )`;

/** SQL-side definition of the Done lane used by the dashboard. */
export interface FinishedIssueCountQuery {
  repositoryIds: readonly string[];
  words: readonly string[];
  workflows: ReadonlyArray<{
    repositoryId: string;
    stages: readonly string[];
    sourceStageLabels: readonly string[];
  }>;
  /** Searchable configured actors keyed by the repository and stage that own them. */
  stageActors: ReadonlyArray<{ repositoryId: string; stageId: string; text: string }>;
}

/** An operator MCP token as listed; the token value and its hash are never exposed. */
export interface OperatorMcpToken { id: string; name: string; createdAt: string; revokedAt: string | null }
interface OperatorMcpTokenRow { id: string; name: string; created_at: string; revoked_at: string | null }
const operatorMcpTokenOf = (row: OperatorMcpTokenRow): OperatorMcpToken => ({ id: row.id, name: row.name, createdAt: row.created_at, revokedAt: row.revoked_at });

export interface DashboardAccount {
  id: string;
  username: string;
  passwordHash: string;
  role: "superuser" | "user";
  avatar: string;
  sessionVersion: number;
}

export type DashboardAccountDeletion = "deleted" | "not_found" | "superuser";

export interface PushPreferences {
  questions: boolean;
  stopped: boolean;
  done: boolean;
}

export interface PushSubscription {
  id: string;
  accountId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushEvent {
  id: string;
  category: "questions" | "stopped" | "done" | "environment";
  target: string;
  /** For a stop: the stop it announces; null when it is not bound to one. */
  stopId?: string | null;
  /** Held back, not delivered, until released (a stop under autonomous recovery). */
  withheld?: boolean;
}

/** The owner of a completed stop under autonomous recovery. */
export interface RecoveryStop {
  stopId: string;
  issueId: string;
  status: "owned" | "handed-over" | "cleared";
  runId: string | null;
  runs: number;
  /** The base ref's head when recovery first saw the stop; null when it could not be read. */
  baseSha: string | null;
  startedAt: string;
  updatedAt: string;
}

export interface RecoveryAttempt {
  id: string;
  issueId: string;
  cause: string;
  stopId: string;
  action: string;
  evidence: string;
  outcome: "pending" | "resolved";
  /** What the action acted on (a CI rerun: the check and the run that had failed); null for other actions. */
  ref: string | null;
  createdAt: string;
}

export interface RecoveryCause {
  causeKey: string;
  repositoryId: string;
  issueNumber: number | null;
  issueUrl: string | null;
}

export interface SourceMutation {
  id: string;
  idempotencyKey: string;
  source: string;
  operation: string;
  status: string;
  request: unknown;
  response: unknown | null;
  error: string | null;
}

export interface RunRecordInput {
  id: string;
  issueId: string | null;
  stageId: string;
  attempt: number;
  kind: string;
  status: string;
  configHash: string;
  startedAt: string;
}

/** An agent run with where it ran, or a script step. */
export type ActivityEntry = { run: StoredRun; execution: StepExecution | null } | { run: null; execution: StepExecution };

export interface StoredRun {
  id: string;
  issueId: string | null;
  stageId: string;
  attempt: number;
  kind: string;
  status: string;
  sessionId: string | null;
  result: unknown | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ActiveIssueRun {
  id: string;
  issueId: string;
  repository: string;
  issueNumber: number;
  issueTitle: string;
  stageId: string;
  kind: string;
  startedAt: string;
}

export interface EnrollmentRecord {
  id: string;
  issueId: string;
  generation: number;
  status: string;
  startedAt: string;
  endedAt: string | null;
}

export interface StoredWorkspace {
  id: string;
  enrollmentId: string;
  issueId: string;
  generation: number;
  path: string;
  branch: string;
  status: string;
}

export interface StoredPullRequest {
  id: string;
  issueId: string;
  number: number;
  url: string;
  state: string;
  mergedAt: string | null;
  updatedAt: string;
}

export interface StoredStageState {
  issueId: string;
  stageId: string;
  status: string;
  feedbackCycle: number;
  configHash: string;
  updatedAt: string;
}

export interface StageTransitionDetail {
  reason: string | null;
  requiredFixes: string[];
  resultStatus: string | null;
  actor?: { name: string; title: string | null } | null;
  sourceSnapshot?: { title: string; body: string } | null;
  retryTargetStage?: string | null;
  retryFeedback?: {
    from: { stage: string; taskInstanceId: string };
    message: string;
    details?: unknown;
  } | null;
  /** What Conveyor or the agent knew about a stop when it happened; the stop's explanation is built from it. */
  stopFacts?: StopFacts | null;
}

export interface StoredStageTransition extends StageTransitionDetail {
  id: string;
  issueId: string;
  fromStage: string | null;
  toStage: string | null;
  kind: string;
  status: string;
  /** The gate or step that sent the item back; null unless this is a correction that named one. */
  gate: string | null;
  sourceMutationId: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** A durable source record for the cross-repository Recent feed. */
/**
 * One entry of the activity feed. A transition or a completion always names its item; an event of
 * the event log names one only when it is about an item (a worker or a configuration change is not).
 * For an event `fromStage` is the stage of the run it names, if any.
 */
export interface StoredRecentActivity {
  id: string;
  source: "transition" | "done" | "done-fallback" | "event";
  issueId: string | null;
  repositoryId: string | null;
  issueNumber: number | null;
  issueTitle: string | null;
  occurredAt: string;
  fromStage: string | null;
  toStage: string | null;
  kind: string;
  resultStatus: string | null;
  reason: string | null;
  /** The logged event, for an entry from the event log. */
  event: {
    type: string;
    payload: Record<string, unknown>;
    /** Who caused it; `name` is a dashboard account's username while the account exists. */
    actor: { kind: string; id: string | null; name: string | null };
    /** The name of the worker the payload's `workerId` names, while the store holds it. */
    workerName: string | null;
    /** The kind of the run the payload's `runId` names. */
    runKind: string | null;
  } | null;
}

interface RecentActivityScope {
  window: SQLQueryBindings[];
  repositoryIds: readonly string[];
  limit: number;
}

export interface StoredQuestion {
  id: string;
  issueId: string;
  runId: string | null;
  prompt: string;
  reason: string;
  options: unknown[];
  minSelections: number;
  maxSelections: number;
  allowFreeText: boolean;
  status: string;
  createdAt: string;
  answeredAt: string | null;
  answer: unknown | null;
  /** Immutable actor label, retained even when their dashboard account is deleted. */
  answerSource: string | null;
}

export interface StoredConversationMessage {
  id: number;
  issueId: string;
  runId: string | null;
  stageId: string | null;
  questionId: string | null;
  actorType: string;
  actorId: string;
  actorName: string;
  actorTitle: string | null;
  message: string;
  createdAt: string;
}

function now(): string {
  return new Date().toISOString();
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function parseJson<T>(value: string | null): T | null {
  return value === null ? null : (JSON.parse(value) as T);
}

function parseMetadata(value: string | null): IssueMetadata {
  const parsed = parseJson<Partial<IssueMetadata>>(value);
  return {
    type: parsed?.type ?? null,
    fields: parsed?.fields ?? {},
    ...(parsed?.fieldsSyncedAt !== undefined ? { fieldsSyncedAt: parsed.fieldsSyncedAt } : {}),
  };
}

/** Status changes the stage executor makes to itself; they never fence the item. */
const EXECUTOR_STATUSES = new Set(["ready", "running", "error", "interrupted", "waiting-in-flight"]);

const CONVERSATION_MESSAGE_LIMIT = 4_000;
/** Webhook deliveries deleted per statement. */
const SOURCE_EVENT_PRUNE_BATCH = 1_000;

/** The owners (`issue:<n>`, `change:<n>`) a cached read's key and recorded provenance name; null when none is provable or the provenance cannot be read. */
function mirrorRowOwners(key: string, ownersJson: string | null): string[] | null {
  const match = /^repos\/([^/]+)\/([^/]+)\/(issues|pulls)\/(\d+)(?:\/[^/]+)*$/.exec(key.split(" ")[0]!.replace(/[?#].*$/, ""));
  const owners: string[] = match ? [`${match[3] === "issues" ? "issue" : "change"}:${match[4]}`] : [];
  if (ownersJson !== null) {
    let named: unknown;
    try {
      named = JSON.parse(ownersJson);
    } catch {
      return null;
    }
    if (!Array.isArray(named) || !named.every((owner) => typeof owner === "string")) return null;
    owners.push(...named as string[]);
  }
  return owners.length === 0 ? null : owners;
}

/** Whether the work an owner names in `repo` is finished; an owner that is malformed or unknown is not. */
function ownerFinished(owner: string, repo: string, finishedIssue: Map<string, boolean>, finishedChange: Map<string, boolean>): boolean {
  const parsed = /^(issue|change):(\d+)$/.exec(owner);
  if (!parsed) return false;
  return parsed[1] === "issue" ? finishedIssue.get(`${repo}#${parsed[2]}`) === true : finishedChange.get(`${repo}!${parsed[2]}`) === true;
}

/** The repository a cached read's key names (`repos/<owner>/<repo>/…`), or undefined when Conveyor does not manage it. */
function repositoryOfKey(key: string, repositories: ReadonlyMap<string, string>): string | undefined {
  const match = /^repos\/([^/]+)\/([^/?\s]+)\//.exec(key);
  return match ? repositories.get(`${match[1]}/${match[2]}`.toLowerCase()) : undefined;
}

/** Keeps the start of a system message (the summary and first failures) and says how much was cut. */
function trimToLimit(message: string): string {
  const note = (omitted: number) => `\n… (${omitted} characters omitted)`;
  const budget = CONVERSATION_MESSAGE_LIMIT - note(message.length).length;
  const cut = message.lastIndexOf("\n", budget) > budget / 2 ? message.lastIndexOf("\n", budget) : budget;
  return `${message.slice(0, cut).trimEnd()}${note(message.length - cut)}`;
}

/** The schema this build migrates databases to. */
export const LATEST_SCHEMA_VERSION = Math.max(...migrations.map((migration) => migration.version));

/** The database was migrated by a newer Conveyor; running an older one against it is unsafe. */
export class NewerSchemaError extends Error {
  override readonly name = "NewerSchemaError";

  constructor(readonly schemaVersion: number) {
    super(
      `the database schema (${schemaVersion}) is newer than this Conveyor supports (${LATEST_SCHEMA_VERSION}): a newer release migrated it. ` +
      "Run that release again, or restore the pre-upgrade backup with conveyor rollback --restore-backup.",
    );
  }
}

/** The number of dashboard accounts, read without migrating the database; 0 when it has none yet. */
export function dashboardAccountCount(filename: string): number {
  const database = new Database(filename, { readonly: true });
  try {
    const table = database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dashboard_accounts'").get();
    return table ? (database.query("SELECT COUNT(*) AS count FROM dashboard_accounts").get() as { count: number }).count : 0;
  } finally {
    database.close();
  }
}

/** The schema version of a database file, read without migrating it; 0 when it has none. */
export function databaseSchemaVersion(filename: string): number {
  const database = new Database(filename, { readonly: true });
  try {
    const table = database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    if (!table) return 0;
    return (database.query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get() as { version: number }).version;
  } finally {
    database.close();
  }
}

export class ConveyorStore {
  readonly #database: Database;
  readonly #executions: ExecutionStore;
  readonly #events: EventLog;
  readonly #findings: ReviewFindings;
  readonly #criterionApprovals: CriterionApprovals;
  readonly #reviewBaselines: ReviewBaselines;
  readonly #stageEntryBaselines: StageEntryBaselines;
  readonly #reviewThreads: ReviewThreads;
  readonly #reviewRounds: ReviewRounds;
  readonly #manualGates: ManualGateApprovals;
  readonly #operatorDecisions: OperatorDecisions;
  readonly #operatorGroups: OperatorGroups;
  readonly #todos: ItemTodos;
  readonly #notes: ItemNotes;
  readonly #gateEvaluations: GateEvaluations;
  readonly #stopExplanations: StopExplanations;
  readonly #releaseLookups: ReleaseLookups;
  readonly #workers: Workers;
  readonly #environmentChecks: EnvironmentChecks;
  readonly #stepExecutions: StepExecutions;
  readonly #reports: ReportQueries;
  readonly #advisoryWatchStore: AdvisoryCiWatchStore;
  readonly #flakyTests: FlakyTests;
  /** Transcript lines are many: they are recorded as at most one `run.progressed` per run and second. */
  readonly #runProgress: EventThrottle;

  private constructor(database: Database, options: Pick<ExecutionStoreOptions, "contextSummaryBytes">) {
    this.#database = database;
    this.#executions = new ExecutionStore(database, options);
    this.#events = eventLog(database);
    this.#findings = new ReviewFindings(database);
    this.#criterionApprovals = new CriterionApprovals(database);
    this.#reviewBaselines = new ReviewBaselines(database);
    this.#stageEntryBaselines = new StageEntryBaselines(database);
    this.#reviewThreads = new ReviewThreads(database);
    this.#reviewRounds = new ReviewRounds(database);
    this.#manualGates = new ManualGateApprovals(database);
    this.#operatorDecisions = new OperatorDecisions(database);
    this.#operatorGroups = new OperatorGroups(database, (issueId) => this.openStopId(issueId));
    this.#todos = new ItemTodos(database);
    this.#notes = new ItemNotes(database);
    this.#gateEvaluations = new GateEvaluations(database);
    this.#stopExplanations = new StopExplanations(database, (issueId) => this.currentStopId(issueId));
    this.#releaseLookups = new ReleaseLookups(database);
    this.#workers = new Workers(database);
    this.#environmentChecks = new EnvironmentChecks(database);
    this.#stepExecutions = new StepExecutions(database);
    this.#reports = new ReportQueries(database);
    this.#advisoryWatchStore = new AdvisoryCiWatchStore(database, this.#executions);
    this.#flakyTests = new FlakyTests(database);
    this.#runProgress = new EventThrottle(1_000, (runId) => {
      const owner = this.#database.query("SELECT issue_id FROM runs WHERE id = ?").get(runId) as { issue_id: string | null } | null;
      this.#events.append("run.progressed", { runId }, { issueId: owner?.issue_id ?? null });
    });
  }

  /**
   * Opens (creating when absent) and migrates the database. With `migrateExisting: false`, as the
   * CLI's direct operations use, a new database is still initialised but an existing one at another
   * schema is refused: only the service and an upgrade, which backs up first, migrate it.
   * `contextSummaryBytes` is the most a stage context may take (`settings.history.contextSummaryBytes`).
   */
  static async open(
    filename: string,
    options: { migrateExisting?: boolean; contextSummaryBytes?: number } = {},
  ): Promise<ConveyorStore> {
    await mkdir(path.dirname(filename), { recursive: true });
    const database = new Database(filename, { create: true, strict: true });
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA foreign_keys = ON");
    database.exec("PRAGMA busy_timeout = 5000");
    const store = new ConveyorStore(
      database,
      options.contextSummaryBytes === undefined ? {} : { contextSummaryBytes: options.contextSummaryBytes },
    );
    try {
      if (options.migrateExisting === false) store.requireCurrentSchema();
      store.migrate();
    } catch (error) {
      database.close();
      throw error;
    }
    return store;
  }

  close(): void {
    this.#database.close(false);
  }

  /** The durable task-chain journal: context, cursor, wake-ups and epochs. */
  executions(): ExecutionStore {
    return this.#executions;
  }

  /** The append-only event log every write of this database records its change in. */
  events(): EventLog {
    return this.#events;
  }

  /** Durable review findings, imported native reviews and their history. */
  findings(): ReviewFindings {
    return this.#findings;
  }

  /** Reviewer approvals of acceptance criteria. */
  criterionApprovals(): CriterionApprovals {
    return this.#criterionApprovals;
  }

  /** The head of each item's last completed review. */
  reviewBaselines(): ReviewBaselines {
    return this.#reviewBaselines;
  }

  /** The commits each item had when it entered its current stage. */
  stageEntryBaselines(): StageEntryBaselines {
    return this.#stageEntryBaselines;
  }

  /** The recorded review-thread evidence of each item's change. */
  reviewThreads(): ReviewThreads {
    return this.#reviewThreads;
  }

  /** The review rounds: the reviews that reached their finding gate's decision. */
  reviewRounds(): ReviewRounds {
    return this.#reviewRounds;
  }

  /** Manual gate approvals and board approval requirements. */
  manualGates(): ManualGateApprovals {
    return this.#manualGates;
  }

  /** What the Operator decided for the owner, and the questions it handed over. */
  operatorDecisions(): OperatorDecisions {
    return this.#operatorDecisions;
  }

  /** Open questions and stops the Operator grouped under one cause. */
  operatorGroups(): OperatorGroups {
    return this.#operatorGroups;
  }

  /** The explanations of items' stops, what Conveyor remembers about stops, and the retries chosen for later. */
  stopExplanations(): StopExplanations {
    return this.#stopExplanations;
  }

  /** Each item's agent todo list. */
  todos(): ItemTodos {
    return this.#todos;
  }

  /** The short notes agents leave on each item. */
  notes(): ItemNotes {
    return this.#notes;
  }

  /** What each function gate answered, for the item's history. */
  gateEvaluations(): GateEvaluations {
    return this.#gateEvaluations;
  }

  /** The release lookups recorded on each item. */
  releaseLookups(): ReleaseLookups {
    return this.#releaseLookups;
  }

  /** Checks of repositories' working environments and the problems they confirm. */
  environmentChecks(): EnvironmentChecks {
    return this.#environmentChecks;
  }

  /** The workers of this installation: enrollment, identity, presence and leases. */
  workers(): Workers {
    return this.#workers;
  }

  /** Where each agent run and script step ran, and how it ended. */
  stepExecutions(): StepExecutions {
    return this.#stepExecutions;
  }

  /** The read-only queries behind the reports. */
  reports(): ReportQueries {
    return this.#reports;
  }

  /**
   * Advisory CI watches over this database. Each call makes a new poller with its own options;
   * the service keeps one, since the poller remembers whether a poll is under way.
   */
  /** The stored advisory CI watches; their polling is AdvisoryCiWatches in src/app/advisory-ci.ts. */
  /** The flaky tests of each repository, with their evidence and repair issues. */
  flakyTests(): FlakyTests {
    return this.#flakyTests;
  }

  advisoryWatchStore(): AdvisoryCiWatchStore {
    return this.#advisoryWatchStore;
  }

  /** Runs `work` in one transaction (a savepoint inside another), committing when it returns and rolling back when it throws. */
  transaction<T>(work: () => T): T {
    return this.#database.transaction(work)();
  }

  /** The database file's path. */
  filename(): string {
    return this.#database.filename;
  }

  /** Writes a consistent copy of the database to `target`, safe while it is in use. */
  backupTo(target: string): void {
    vacuumInto(this.#database, target);
  }

  /** The underlying database, shared with the record classes in src/db. */
  sqlite(): Database {
    return this.#database;
  }

  pragma(name: "journal_mode" | "foreign_keys"): unknown[] {
    return this.#database.query(`PRAGMA ${name}`).all();
  }

  schemaVersion(): number {
    const row = this.#database
      .query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
      .get() as { version: number };
    return row.version;
  }

  criterionTestEvidence(issueId: string): CriterionTestEvidence[] {
    const rows = this.#database.query(`
      SELECT e.criterion_id AS criterionId, e.manual AS manual, e.base_satisfied_reason AS baseSatisfiedReason, e.recorded_head_sha AS recordedHead,
             e.source_link_head_sha AS sourceLinkHead, e.recorded_at AS recordedAt,
             t.ordinal AS ordinal, t.name AS name, t.file AS file, t.line AS line, t.description AS description, t.case_id AS caseId
        FROM criterion_test_evidence e
        LEFT JOIN criterion_test_evidence_tests t ON t.issue_id = e.issue_id AND t.criterion_id = e.criterion_id
       WHERE e.issue_id = ?
       ORDER BY e.criterion_id, t.ordinal
    `).all(issueId) as Array<{ criterionId: string; manual: number; baseSatisfiedReason: string | null; recordedHead: string | null; sourceLinkHead: string | null; recordedAt: string; ordinal: number | null; name: string | null; file: string | null; line: number | null; description: string | null; caseId: string | null }>;
    const evidence = new Map<string, CriterionTestEvidence>();
    for (const row of rows) {
      let entry = evidence.get(row.criterionId);
      if (!entry) {
        entry = { criterionId: row.criterionId, manual: row.manual === 1, tests: [], baseSatisfiedReason: row.baseSatisfiedReason, recordedHead: row.recordedHead, sourceLinkHead: row.sourceLinkHead, recordedAt: row.recordedAt };
        evidence.set(row.criterionId, entry);
      }
      if (row.name !== null && row.file !== null) {
        const test: { name: string; file: string; line?: number; description?: string; caseId?: string } = { name: row.name, file: row.file };
        if (row.line !== null) test.line = row.line;
        if (row.description !== null) test.description = row.description;
        if (row.caseId !== null) test.caseId = row.caseId;
        entry.tests.push(test);
      }
    }
    const cited = this.#database.query("SELECT criterion_id AS criterionId, lookup_id AS lookupId FROM criterion_test_evidence_lookups WHERE issue_id = ? ORDER BY criterion_id, ordinal")
      .all(issueId) as Array<{ criterionId: string; lookupId: string }>;
    for (const { criterionId, lookupId } of cited) {
      const entry = evidence.get(criterionId);
      if (entry) (entry.lookups ??= []).push(lookupId);
    }
    return [...evidence.values()];
  }

  replaceCriterionTestEvidence(issueId: string, entries: readonly CriterionTestEvidence[]): void {
    const replace = this.#database.transaction(() => {
      const deleteTests = this.#database.query("DELETE FROM criterion_test_evidence_tests WHERE issue_id = ? AND criterion_id = ?");
      const deleteLookups = this.#database.query("DELETE FROM criterion_test_evidence_lookups WHERE issue_id = ? AND criterion_id = ?");
      const deleteEvidence = this.#database.query("DELETE FROM criterion_test_evidence WHERE issue_id = ? AND criterion_id = ?");
      const insertEvidence = this.#database.query("INSERT INTO criterion_test_evidence (issue_id, criterion_id, manual, base_satisfied_reason, recorded_head_sha, source_link_head_sha, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      const insertTest = this.#database.query("INSERT INTO criterion_test_evidence_tests (issue_id, criterion_id, ordinal, name, file, line, description, case_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      const insertLookup = this.#database.query("INSERT INTO criterion_test_evidence_lookups (issue_id, criterion_id, ordinal, lookup_id) VALUES (?, ?, ?, ?)");
      for (const entry of entries) {
        deleteTests.run(issueId, entry.criterionId);
        deleteLookups.run(issueId, entry.criterionId);
        deleteEvidence.run(issueId, entry.criterionId);
        insertEvidence.run(issueId, entry.criterionId, entry.manual ? 1 : 0, entry.baseSatisfiedReason, entry.recordedHead, entry.sourceLinkHead, entry.recordedAt);
        entry.tests.forEach((test, ordinal) => insertTest.run(issueId, entry.criterionId, ordinal, test.name, test.file, test.line ?? null, test.description ?? null, test.caseId ?? null));
        entry.lookups?.forEach((lookupId, ordinal) => insertLookup.run(issueId, entry.criterionId, ordinal, lookupId));
      }
      if (entries.length > 0) this.#events.append("criterion.testsRecorded", { criteria: entries.map((entry) => entry.criterionId) }, { issueId });
    });
    replace();
  }

  refreshCriterionTestEvidence(issueId: string, sourceLinkHead: string, lines: ReadonlyMap<string, readonly number[]>): void {
    const refresh = this.#database.transaction(() => {
      const updateHeader = this.#database.query("UPDATE criterion_test_evidence SET source_link_head_sha = ? WHERE issue_id = ? AND criterion_id = ?");
      const updateLine = this.#database.query("UPDATE criterion_test_evidence_tests SET line = ? WHERE issue_id = ? AND criterion_id = ? AND ordinal = ?");
      for (const [criterionId, testLines] of lines) {
        updateHeader.run(sourceLinkHead, issueId, criterionId);
        testLines.forEach((line, ordinal) => updateLine.run(line, issueId, criterionId, ordinal));
      }
    });
    refresh();
  }

  dashboardAccounts(): DashboardAccount[] {
    return this.#database.query(`SELECT id, username, password_hash AS passwordHash, role, avatar, session_version AS sessionVersion FROM dashboard_accounts ORDER BY role DESC, username COLLATE NOCASE`).all() as DashboardAccount[];
  }

  dashboardAccountById(id: string): DashboardAccount | null {
    return (this.#database.query(`SELECT id, username, password_hash AS passwordHash, role, avatar, session_version AS sessionVersion FROM dashboard_accounts WHERE id = ?`).get(id) as DashboardAccount | undefined) ?? null;
  }

  dashboardAccountByUsername(username: string): DashboardAccount | null {
    return (this.#database.query(`SELECT id, username, password_hash AS passwordHash, role, avatar, session_version AS sessionVersion FROM dashboard_accounts WHERE username = ? COLLATE NOCASE`).get(username) as DashboardAccount | undefined) ?? null;
  }

  getPushPreferences(accountId: string): PushPreferences {
    const row = this.#database.query("SELECT questions, stopped, done FROM push_preferences WHERE account_id = ?").get(accountId) as { questions: number; stopped: number; done: number } | null;
    return row ? { questions: row.questions === 1, stopped: row.stopped === 1, done: row.done === 1 } : { questions: false, stopped: false, done: false };
  }

  setPushPreferences(accountId: string, preferences: PushPreferences): void {
    this.#database.transaction(() => {
      this.#database.query(`INSERT INTO push_preferences(account_id, questions, stopped, done, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET questions = excluded.questions, stopped = excluded.stopped, done = excluded.done, updated_at = excluded.updated_at`)
        .run(accountId, Number(preferences.questions), Number(preferences.stopped), Number(preferences.done), now());
      this.#events.append("notifications.settingsChanged", { accountId });
      if (!preferences.questions && !preferences.stopped && !preferences.done) this.deletePushSubscriptions(accountId);
    })();
  }

  putPushSubscription(accountId: string, endpoint: string, keys: { p256dh: string; auth: string }): void {
    this.#database.transaction(() => {
      this.#database.query("DELETE FROM push_subscriptions WHERE endpoint = ? AND account_id <> ?").run(endpoint, accountId);
      this.#database.query(`INSERT INTO push_subscriptions(id, account_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`)
        .run(randomUUID(), accountId, endpoint, keys.p256dh, keys.auth, now());
      this.#events.append("notifications.subscribed", { accountId });
    })();
  }

  deletePushSubscription(accountId: string, endpoint: string): void {
    this.#database.transaction(() => {
      const removed = this.#database.query("DELETE FROM push_subscriptions WHERE account_id = ? AND endpoint = ?").run(accountId, endpoint);
      if (removed.changes > 0) this.#events.append("notifications.unsubscribed", { accountId });
    })();
  }

  deletePushSubscriptions(accountId: string): void {
    this.#database.transaction(() => {
      const removed = this.#database.query("DELETE FROM push_subscriptions WHERE account_id = ?").run(accountId);
      if (removed.changes > 0) this.#events.append("notifications.unsubscribed", { accountId });
    })();
  }

  listPushSubscriptions(accountId: string): PushSubscription[] {
    const rows = this.#database.query("SELECT id, account_id, endpoint, p256dh, auth FROM push_subscriptions WHERE account_id = ?").all(accountId) as Array<{ id: string; account_id: string; endpoint: string; p256dh: string; auth: string }>;
    return rows.map((row) => ({ id: row.id, accountId: row.account_id, endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }));
  }

  /** Whether a stop's notification is withheld while the Operator recovers the stop (set from the configuration). */
  withholdStoppedNotifications = false;

  recordPushEvent(event: PushEvent): void {
    this.#database.transaction(() => {
      const inserted = this.#database.query("INSERT INTO push_events(id, category, target, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
        .run(event.id, event.category, event.target, now());
      if (inserted.changes > 0 && event.withheld) this.#database.query("INSERT INTO push_withheld(event_id) VALUES (?)").run(event.id);
      if (inserted.changes === 0) return;
      this.#database.query(`INSERT INTO push_event_subscriptions(event_id, subscription_id)
        SELECT ?, s.id FROM push_subscriptions s JOIN push_preferences p ON p.account_id = s.account_id WHERE p.${event.category} = 1`)
        .run(event.id);
      if (event.category === "stopped") this.#stopExplanations.bindPushToCurrentStop(event.id, event.target);
    })();
  }

  pendingPushEvents(): PushEvent[] {
    // A stop is announced once its own explanation is written or the run that writes it has ended; a hold that
    // outlives the run's time limit (a crash) lapses so the stop is still announced.
    const lapsed = new Date(Date.now() - 15 * 60_000).toISOString();
    return (this.#database.query(`SELECT e.id, e.category, e.target, s.stop_id AS stopId FROM push_events e
      LEFT JOIN push_event_stops s ON s.event_id = e.id
      WHERE NOT EXISTS (SELECT 1 FROM push_withheld w WHERE w.event_id = e.id) AND EXISTS (SELECT 1 FROM push_event_subscriptions es WHERE es.event_id = e.id
        AND NOT EXISTS (SELECT 1 FROM push_deliveries d WHERE d.event_id = es.event_id AND d.subscription_id = es.subscription_id))
        AND NOT (e.category = 'stopped' AND COALESCE(s.held, 0) = 1 AND e.created_at > ?)
      ORDER BY e.created_at, e.id`).all(lapsed) as Array<PushEvent & { stopId: string | null }>)
      .map(({ stopId, ...event }) => stopId === null ? event : { ...event, stopId });
  }

  /** Reports that the Operator cannot work (its container cannot be set up) to every subscription, once; the event's target is the setup error. */
  reportOperatorSetupFailure(reason: string): void {
    const id = `operator:${randomUUID()}`;
    this.#database.transaction(() => {
      this.#database.query("INSERT INTO push_events(id, category, target, created_at) VALUES (?, 'environment', ?, ?)").run(id, reason.slice(0, 250), new Date().toISOString());
      this.#database.query("INSERT INTO push_event_subscriptions(event_id, subscription_id) SELECT ?, s.id FROM push_subscriptions s").run(id);
    })();
  }

  /** Reports that a harness's login expired or was refused to every subscription, once; the event's target is the harness. */
  reportHarnessLoginFailure(harness: string): void {
    const id = `harness-login:${randomUUID()}`;
    this.#database.transaction(() => {
      this.#database.query("INSERT INTO push_events(id, category, target, created_at) VALUES (?, 'environment', ?, ?)").run(id, harness.slice(0, 250), new Date().toISOString());
      this.#database.query("INSERT INTO push_event_subscriptions(event_id, subscription_id) SELECT ?, s.id FROM push_subscriptions s").run(id);
    })();
  }

  /** The text of an environment report, built from its stored problem (or, for the Operator's, its setup error); null for any other event. */
  pushEventText(event: PushEvent): string | null {
    if (event.category !== "environment") return null;
    if (event.id.startsWith("operator:")) return `The Operator cannot work: ${event.target}`;
    if (event.id.startsWith("harness-login:")) return `The ${event.target} login expired or was refused: items fall back to another agent or wait until it works again.`;
    const problem = this.#environmentChecks.problem(event.id.slice("environment:".length));
    return problem ? `${event.target}: ${problem.detail}`.slice(0, 300) : null;
  }

  pushEventSubscriptions(eventId: string): PushSubscription[] {
    const rows = this.#database.query(`SELECT s.id, s.account_id, s.endpoint, s.p256dh, s.auth FROM push_event_subscriptions es
      JOIN push_subscriptions s ON s.id = es.subscription_id WHERE es.event_id = ?`).all(eventId) as Array<{ id: string; account_id: string; endpoint: string; p256dh: string; auth: string }>;
    return rows.map((row) => ({ id: row.id, accountId: row.account_id, endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }));
  }

  /**
   * Releases the withheld stopped notification of one stop of an item for delivery (the stop was handed to the owner).
   * `stopId` null names a stop that came from the source's labels, which no completed transition announces.
   */
  releaseWithheldStoppedNotifications(issueId: string, stopId: string | null): void {
    this.#database.query(`DELETE FROM push_withheld WHERE event_id IN (${this.#withheldOfStop})`).run(issueId, stopId, stopId);
  }

  /** Drops the withheld stopped notification of one stop of an item (recovery cleared that stop). */
  dropWithheldStoppedNotifications(issueId: string, stopId: string): void {
    this.#database.transaction(() => {
      const ids = this.#database.query(this.#withheldOfStop).all(issueId, stopId, stopId) as Array<{ id: string }>;
      for (const { id } of ids) {
        this.#database.query("DELETE FROM push_withheld WHERE event_id = ?").run(id);
        this.#database.query("DELETE FROM push_event_subscriptions WHERE event_id = ?").run(id);
        this.#database.query("DELETE FROM push_events WHERE id = ?").run(id);
      }
    })();
  }

  /** The withheld stopped events an item has for one stop (null: those no stop announces). */
  readonly #withheldOfStop = `SELECT e.id FROM push_events e JOIN push_withheld w ON w.event_id = e.id
    LEFT JOIN push_event_stops s ON s.event_id = e.id
    WHERE e.target = ? AND e.category = 'stopped' AND ((? IS NULL AND s.stop_id IS NULL) OR s.stop_id = ?)`;

  claimPushDelivery(eventId: string, subscriptionId: string): boolean {
    const result = this.#database.query("INSERT INTO push_deliveries(event_id, subscription_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(eventId, subscriptionId);
    return result.changes > 0;
  }

  seedDashboardSuperuser(username: string, passwordHash: string): void {
    this.#database.transaction(() => {
      if (this.#database.query("SELECT 1 FROM dashboard_accounts LIMIT 1").get()) return;
      const id = randomUUID();
      this.#database.query(`INSERT INTO dashboard_accounts(id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'superuser', ?)`).run(id, username, passwordHash, now());
      this.#events.append("account.created", { accountId: id, role: "superuser" });
    })();
  }

  createDashboardUser(username: string, passwordHash: string): DashboardAccount {
    const id = randomUUID();
    this.#database.transaction(() => {
      this.#database.query(`INSERT INTO dashboard_accounts(id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'user', ?)`).run(id, username, passwordHash, now());
      this.#events.append("account.created", { accountId: id, role: "user" });
    })();
    return this.dashboardAccountById(id)!;
  }

  changeDashboardPassword(id: string, passwordHash: string): void {
    this.#database.transaction(() => {
      const changed = this.#database.query("UPDATE dashboard_accounts SET password_hash = ?, session_version = session_version + 1 WHERE id = ?").run(passwordHash, id);
      if (changed.changes > 0) this.#events.append("account.passwordChanged", { accountId: id });
    })();
  }

  deleteDashboardAccount(id: string): DashboardAccountDeletion {
    return this.#database.transaction(() => {
      const account = this.dashboardAccountById(id);
      if (!account) return "not_found";
      if (account.role === "superuser") return "superuser";
      this.#database.query("DELETE FROM dashboard_accounts WHERE id = ?").run(id);
      this.#events.append("account.deleted", { accountId: id });
      return "deleted";
    })();
  }

  /** Stores a new operator MCP token by its hash; the caller keeps the only copy of the token itself. */
  createOperatorMcpToken(name: string, tokenHash: string): OperatorMcpToken {
    return this.#database.transaction(() => {
      const token = { id: randomUUID(), name, createdAt: now(), revokedAt: null };
      this.#database.query("INSERT INTO operator_mcp_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)").run(token.id, name, tokenHash, token.createdAt);
      this.#events.append("operatorMcpToken.created", { tokenId: token.id });
      return token;
    })();
  }

  listOperatorMcpTokens(): OperatorMcpToken[] {
    return this.#database.query("SELECT id, name, created_at, revoked_at FROM operator_mcp_tokens ORDER BY created_at, id").all()
      .map((row) => operatorMcpTokenOf(row as OperatorMcpTokenRow));
  }

  /** Revokes a token by id; false when it does not exist, true once it is revoked (also when it already was). */
  revokeOperatorMcpToken(id: string): boolean {
    return this.#database.transaction(() => {
      const row = this.#database.query("SELECT revoked_at FROM operator_mcp_tokens WHERE id = ?").get(id) as { revoked_at: string | null } | null;
      if (!row) return false;
      if (row.revoked_at === null) {
        this.#database.query("UPDATE operator_mcp_tokens SET revoked_at = ? WHERE id = ?").run(now(), id);
        this.#events.append("operatorMcpToken.revoked", { tokenId: id });
      }
      return true;
    })();
  }

  /** Whether a token with this hash exists and is not revoked. */
  operatorMcpTokenIsActive(tokenHash: string): boolean {
    return this.#database.query("SELECT 1 FROM operator_mcp_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(tokenHash) !== null;
  }

  changeDashboardAvatar(id: string, avatar: string): void {
    this.#database.transaction(() => {
      const changed = this.#database.query("UPDATE dashboard_accounts SET avatar = ? WHERE id = ? AND avatar IS NOT ?").run(avatar, id, avatar);
      if (changed.changes > 0) this.#events.append("account.avatarChanged", { accountId: id });
    })();
  }

  /** Throws unless the database is new or already at this build's schema. */
  private requireCurrentSchema(): void {
    const table = this.#database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    if (!table) return;
    const current = this.schemaVersion();
    if (current === 0 || current === LATEST_SCHEMA_VERSION) return;
    if (current > LATEST_SCHEMA_VERSION) throw new NewerSchemaError(current);
    throw new Error(
      `the database schema (${current}) is older than this Conveyor's (${LATEST_SCHEMA_VERSION}); this command does not migrate it. ` +
      "Use the conveyor that the service runs, or upgrade with conveyor upgrade, which backs up the database first.",
    );
  }

  private migrate(): void {
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      )
    `);
    const apply = this.#database.transaction((migration: Migration) => {
      applyMigrationSql(this.#database, migration);
      this.#database
        .query("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
        .run(migration.version, now());
    });
    const current = this.schemaVersion();
    if (current > LATEST_SCHEMA_VERSION) {
      throw new NewerSchemaError(current);
    }
    for (const migration of migrations) {
      if (migration.version > current) apply(migration);
    }
  }

  recordConfigSnapshot(hash: string, config: unknown): void {
    this.#database.transaction(() => {
      const inserted = this.#database
        .query(
          `INSERT INTO config_snapshots(hash, config_json, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(hash) DO NOTHING`,
        )
        .run(hash, json(config), now());
      if (inserted.changes > 0) this.#events.append("config.recorded", { hash });
    })();
  }

  listRepositories(): Array<Pick<RepositoryRecord, "id" | "configName" | "source" | "address">> {
    const rows = this.#database.query("SELECT id, config_name, source, address FROM repositories ORDER BY id").all() as Array<{ id: string; config_name: string; source: string; address: string }>;
    return rows.map((row) => ({ id: row.id, configName: row.config_name, source: row.source, address: row.address }));
  }

  upsertRepository(repository: RepositoryRecord): void {
    const timestamp = now();
    const before = this.#database
      .query("SELECT config_name, source, address, folder, config_hash FROM repositories WHERE id = ?")
      .get(repository.id) as { config_name: string; source: string; address: string; folder: string; config_hash: string } | null;
    const unchanged = before !== null && before.config_name === repository.configName && before.source === repository.source
      && before.address === repository.address && before.folder === repository.folder && before.config_hash === repository.configHash;
    if (unchanged) return;
    this.#database.transaction(() => this.#database
      .query(
        `INSERT INTO repositories(
           id, config_name, source, address, folder, config_hash, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           config_name = excluded.config_name,
           source = excluded.source,
           address = excluded.address,
           folder = excluded.folder,
           config_hash = excluded.config_hash,
           updated_at = excluded.updated_at`,
      )
      .run(
        repository.id,
        repository.configName,
        repository.source,
        repository.address,
        repository.folder,
        repository.configHash,
        timestamp,
        timestamp,
      ))();
    this.#events.append("repository.onboarded", { address: repository.address }, { repositoryId: repository.id });
  }

  setRepositoryTrustStatus(status: RepositoryTrustStatus): void {
    const previous = this.repositoryTrustStatus(status.repositoryId)?.visibility ?? null;
    this.#database.transaction(() => {
      this.#database
      .query(
        `INSERT INTO repository_trust_statuses(repository_id, visibility, checked_at, warning)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(repository_id) DO UPDATE SET
           visibility = excluded.visibility,
           checked_at = excluded.checked_at,
           warning = excluded.warning`,
      )
      .run(status.repositoryId, status.visibility, status.checkedAt, status.warning);
      if (previous !== status.visibility) this.#events.append("repository.trustChanged", { visibility: status.visibility }, { repositoryId: status.repositoryId });
    })();
  }

  repositoryTrustStatus(repositoryId: string): RepositoryTrustStatus | null {
    const row = this.#database
      .query("SELECT repository_id, visibility, checked_at, warning FROM repository_trust_statuses WHERE repository_id = ?")
      .get(repositoryId) as { repository_id: string; visibility: string; checked_at: string; warning: string | null } | null;
    if (!row) return null;
    if (row.visibility !== "public" && row.visibility !== "private" && row.visibility !== "unknown") {
      throw new Error(`Invalid repository trust visibility for ${repositoryId}`);
    }
    return {
      repositoryId: row.repository_id,
      visibility: row.visibility,
      checkedAt: row.checked_at,
      warning: row.warning,
    };
  }

  repositoryPause(repositoryId: string): RepositoryPause | null {
    const row = this.#database.query(
      "SELECT repository_id, actor, paused_at, reason FROM repository_pauses WHERE repository_id = ?",
    ).get(repositoryId) as { repository_id: string; actor: string; paused_at: string; reason: string | null } | null;
    return row === null ? null : {
      repositoryId: row.repository_id,
      actor: row.actor,
      pausedAt: row.paused_at,
      reason: row.reason,
    };
  }

  pauseRepository(repositoryId: string, actor: string, reason: string | null): RepositoryPause {
    const repository = this.#database.query("SELECT id FROM repositories WHERE id = ?").get(repositoryId) as { id: string } | null;
    if (!repository) throw new Error("repository not found");
    if (this.repositoryPause(repositoryId)) throw new Error("the repository is already paused");
    const pause = { repositoryId, actor, pausedAt: now(), reason };
    this.#database.transaction(() => {
      this.#database.query(
        "INSERT INTO repository_pauses(repository_id, actor, paused_at, reason) VALUES (?, ?, ?, ?)",
      ).run(pause.repositoryId, pause.actor, pause.pausedAt, pause.reason);
      this.#events.append("repository.paused", { actor, reason }, { repositoryId });
    })();
    return pause;
  }

  resumeRepository(repositoryId: string): RepositoryPause {
    const pause = this.repositoryPause(repositoryId);
    if (!pause) {
      const repository = this.#database.query("SELECT id FROM repositories WHERE id = ?").get(repositoryId) as { id: string } | null;
      if (!repository) throw new Error("repository not found");
      throw new Error("the repository is not paused");
    }
    this.#database.transaction(() => {
      this.#database.query("DELETE FROM repository_pauses WHERE repository_id = ?").run(repositoryId);
      this.#events.append("repository.resumed", {}, { repositoryId });
    })();
    return pause;
  }

  removeRepositoriesExcept(configuredIds: readonly string[]): string[] {
    const configured = [...new Set(configuredIds)];
    const placeholders = configured.map(() => "?").join(", ");
    const rows = (configured.length > 0
      ? this.#database
          .query(`SELECT id FROM repositories WHERE id NOT IN (${placeholders}) ORDER BY id`)
          .all(...configured)
      : this.#database.query("SELECT id FROM repositories ORDER BY id").all()) as Array<{
      id: string;
    }>;
    if (rows.length === 0) return [];

    const remove = this.#database.transaction((repositoryIds: readonly string[]) => {
      const statement = this.#database.query("DELETE FROM repositories WHERE id = ?");
      for (const repositoryId of repositoryIds) {
        // What was learned about a repository's tests belongs to that repository: a different one under the same id starts clean.
        for (const table of ["flaky_executions", "flaky_tests", "flaky_evidence", "flaky_tracking"]) this.#database.query(`DELETE FROM ${table} WHERE repository_id = ?`).run(repositoryId);
        statement.run(repositoryId);
        this.#events.append("repository.removed", {}, { repositoryId });
      }
    });
    const removed = rows.map((row) => row.id);
    remove(removed);
    return removed;
  }

  upsertIssue(issue: IssueProjection): void {
    this.#database.transaction(() => this.#upsertIssue(issue))();
  }

  #upsertIssue(issue: IssueProjection): void {
    const timestamp = now();
    const labels = [...new Set(issue.labels)].sort((left, right) => left.localeCompare(right));
    const before = this.#database
      .query("SELECT title, body, source_state, source_state_reason, labels_json, parent_id, accepted_text_at FROM issues WHERE id = ?")
      .get(issue.id) as { title: string; body: string; source_state: string; source_state_reason: string | null; labels_json: string; parent_id: string | null; accepted_text_at: string | null } | null;
    this.#database
      .query(
        `INSERT INTO issues(
           id, repository_id, source_number, source_url, title, body, source_state,
           source_state_reason, labels_json, source_updated_at, accepted_text_at, parent_id, created_at, updated_at,
           projection_changed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           repository_id = excluded.repository_id,
           source_number = excluded.source_number,
           source_url = excluded.source_url,
           title = excluded.title,
           body = excluded.body,
           source_state = excluded.source_state,
           source_state_reason = excluded.source_state_reason,
           labels_json = excluded.labels_json,
           source_updated_at = excluded.source_updated_at,
           accepted_text_at = COALESCE(excluded.accepted_text_at, issues.accepted_text_at),
           parent_id = COALESCE(excluded.parent_id, issues.parent_id),
           updated_at = CASE WHEN
             issues.repository_id IS NOT excluded.repository_id OR
             issues.source_number IS NOT excluded.source_number OR
             issues.source_url IS NOT excluded.source_url OR
             issues.title IS NOT excluded.title OR
             issues.body IS NOT excluded.body OR
             issues.source_state IS NOT excluded.source_state OR
             issues.source_state_reason IS NOT excluded.source_state_reason OR
             issues.labels_json IS NOT excluded.labels_json OR
             issues.source_updated_at IS NOT excluded.source_updated_at OR
             issues.accepted_text_at IS NOT COALESCE(excluded.accepted_text_at, issues.accepted_text_at) OR
             issues.parent_id IS NOT COALESCE(excluded.parent_id, issues.parent_id)
           THEN excluded.updated_at ELSE issues.updated_at END`,
      )
      .run(
        issue.id,
        issue.repositoryId,
        issue.sourceNumber,
        issue.sourceUrl,
        issue.title,
        issue.body,
        issue.sourceState,
        issue.sourceStateReason ?? null,
        json(labels),
        issue.sourceUpdatedAt,
        issue.acceptedTextAt ?? null,
        issue.parentId ?? null,
        timestamp,
        timestamp,
        timestamp,
      );
    const scope = { repositoryId: issue.repositoryId, issueId: issue.id };
    if (!before) {
      this.#events.append("item.discovered", { number: issue.sourceNumber }, scope);
    } else {
      const changed: Array<"title" | "body" | "state" | "labels" | "parent" | "acceptedText"> = [];
      if (before.title !== issue.title) changed.push("title");
      if (before.body !== issue.body) changed.push("body");
      if (before.source_state !== issue.sourceState || before.source_state_reason !== (issue.sourceStateReason ?? null)) changed.push("state");
      if (before.labels_json !== json(labels)) changed.push("labels");
      if (issue.parentId != null && before.parent_id !== issue.parentId) changed.push("parent");
      if (issue.acceptedTextAt != null && before.accepted_text_at !== issue.acceptedTextAt) changed.push("acceptedText");
      if (changed.length > 0) this.#events.append("item.updated", { number: issue.sourceNumber, changed }, scope);
    }
    if (issue.issueType !== undefined) this.setIssueMetadata(issue.id, { type: issue.issueType });
  }

  /** Merge a type and/or field values into the stored metadata; fields not named are kept. */
  setIssueMetadata(issueId: string, update: { type?: string | null; fields?: Record<string, string>; fieldsSyncedAt?: string }): void {
    const row = this.#database.query("SELECT metadata_json FROM issues WHERE id = ?").get(issueId) as
      { metadata_json: string | null } | null;
    if (!row) return;
    const current = parseMetadata(row.metadata_json);
    const next: IssueMetadata = {
      type: update.type !== undefined ? update.type : current.type,
      // A read from GitHub (marked by fieldsSyncedAt) replaces the stored values; a write merges.
      fields: update.fieldsSyncedAt !== undefined ? { ...(update.fields ?? {}) } : { ...current.fields, ...(update.fields ?? {}) },
    };
    const syncedAt = update.fieldsSyncedAt ?? current.fieldsSyncedAt;
    if (syncedAt !== undefined) next.fieldsSyncedAt = syncedAt;
    if (json(next) === json(current)) return;
    this.#database.transaction(() => {
      this.#database.query("UPDATE issues SET metadata_json = ? WHERE id = ?").run(json(next), issueId);
      // A read that finds the same values only moves its sync time; that is not a change.
      if (next.type !== current.type || json(next.fields) !== json(current.fields)) this.#events.append("item.metadataChanged", {}, { issueId });
    })();
  }

  /** Items an upgrade found paused the old way (enrollment label removed) whose labels still need rewriting. */
  listPendingPauseRelabels(): StoredIssue[] {
    const rows = this.#database
      .query("SELECT issue_id FROM pending_pause_relabels ORDER BY issue_id")
      .all() as Array<{ issue_id: string }>;
    return rows.flatMap((row) => {
      const issue = this.getIssue(row.issue_id);
      return issue ? [issue] : [];
    });
  }

  completePauseRelabel(issueId: string): void {
    this.#database.query("DELETE FROM pending_pause_relabels WHERE issue_id = ?").run(issueId);
  }

  /**
   * Starts purging an item that left Conveyor: from here the item is unlisted (the board and every
   * list skip it), its enrollment is over and in-flight work is fenced. The pending record makes a
   * restart finish the purge. Safe to repeat.
   */
  beginPurge(issueId: string): boolean {
    return this.#database.transaction(() => {
      const issue = this.getIssue(issueId);
      if (!issue) return false;
      this.#database
        .query("INSERT OR IGNORE INTO pending_purges(issue_id, repository_id, created_at) VALUES (?, ?, ?)")
        .run(issueId, issue.repositoryId, now());
      if (issue.projectedState !== "unlisted" || issue.projectedStage !== null) {
        this.setIssueProjection(issueId, { stage: null, state: "unlisted", warning: null });
      }
      this.endActiveEnrollment(issueId, "offboarded");
      this.#executions.onStageChange(issueId);
      return true;
    })();
  }

  isPurging(issueId: string): boolean {
    return this.#database.query("SELECT 1 FROM pending_purges WHERE issue_id = ?").get(issueId) !== null;
  }

  /** Purges begun and not finished, oldest first. */
  listPendingPurges(): Array<{ issueId: string; repositoryId: string }> {
    return (this.#database
      .query("SELECT issue_id, repository_id FROM pending_purges ORDER BY created_at, issue_id")
      .all() as Array<{ issue_id: string; repository_id: string }>)
      .map((row) => ({ issueId: row.issue_id, repositoryId: row.repository_id }));
  }

  /** The ids of every run recorded for an item. */
  listRunIdsForIssue(issueId: string): string[] {
    return (this.#database.query("SELECT id FROM runs WHERE issue_id = ?").all(issueId) as Array<{ id: string }>).map((row) => row.id);
  }

  /** Every workspace of an item that was not removed yet, whatever its enrollment's state. */
  listUnremovedWorkspaces(issueId: string): StoredWorkspace[] {
    const rows = this.#database
      .query(
        `SELECT w.*, e.issue_id, e.generation
         FROM workspaces w
         JOIN enrollments e ON e.id = w.enrollment_id
         WHERE e.issue_id = ? AND w.status <> 'removed'
         ORDER BY e.generation DESC`,
      )
      .all(issueId) as Record<string, SQLQueryBindings>[];
    return rows.map((row) => ({
      id: String(row.id),
      enrollmentId: String(row.enrollment_id),
      issueId: String(row.issue_id),
      generation: Number(row.generation),
      path: String(row.path),
      branch: String(row.branch),
      status: String(row.status),
    }));
  }

  /**
   * Deletes everything held about a purged item once its workspaces are gone: the issue and, with it,
   * stage state, journal, todos, release lookups, questions and relationships, plus its runs and push events. The
   * event log keeps the item's events.
   */
  finishPurge(issueId: string): void {
    this.#database.transaction(() => {
      const issue = this.getIssue(issueId);
      if (issue) {
        this.#database
          .query(
            `INSERT INTO purged_generations(issue_id, generation)
             SELECT ?1, MAX(COALESCE((SELECT MAX(generation) FROM enrollments WHERE issue_id = ?1), 0),
                            COALESCE((SELECT generation FROM purged_generations WHERE issue_id = ?1), 0))
             ON CONFLICT(issue_id) DO UPDATE SET generation = excluded.generation`,
          )
          .run(issueId);
        this.#database.query("DELETE FROM runs WHERE issue_id = ?").run(issueId);
        this.#database.query("DELETE FROM push_events WHERE target = ?").run(issueId);
        this.#workers.forgetItem(issueId);
        this.#environmentChecks.release(issueId);
        this.#stepExecutions.forgetItem(issueId);
        // A later item of the same number must not inherit this one's recorded writes.
        this.#database.query("DELETE FROM source_mutations WHERE json_extract(request_json, '$.issueId') = ?").run(issueId);
        this.#database.query("DELETE FROM issues WHERE id = ?").run(issueId);
        this.#events.append("item.purged", { number: issue.sourceNumber }, { issueId, repositoryId: issue.repositoryId });
      }
      this.#database.query("DELETE FROM pending_purges WHERE issue_id = ?").run(issueId);
    })();
  }

  setQueueRank(issueId: string, rank: number): void {
    if (!Number.isFinite(rank)) throw new Error("queue rank must be finite");
    this.#database.transaction(() => {
      const changed = this.#database
        .query("UPDATE issues SET queue_rank = ?, updated_at = ? WHERE id = ? AND queue_rank IS NOT ?")
        .run(rank, now(), issueId, rank);
      if (changed.changes > 0) this.#events.append("item.queueChanged", { rank }, { issueId });
    })();
  }

  /** Promotes an item behind those already promoted; false, with no event, when it already is. */
  promoteIssue(issueId: string): boolean {
    return this.#database.transaction(this.#writePromotion.bind(this))(issueId);
  }

  #writePromotion(issueId: string): boolean {
    if (this.promotionOf(issueId) !== null) return false;
    const next = this.#database.query("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM item_promotions").get() as { next: number };
    this.#database.query("INSERT INTO item_promotions (issue_id, seq, promoted_at) VALUES (?, ?, ?)").run(issueId, next.next, now());
    this.#events.append("item.promoted", { order: next.next }, { issueId });
    return true;
  }

  /** Clears an item's promotion; false, with no event, when it was not promoted. */
  unpromoteIssue(issueId: string): boolean {
    return this.#database.transaction(this.#clearPromotion.bind(this))(issueId);
  }

  #clearPromotion(issueId: string): boolean {
    const cleared = this.#database.query("DELETE FROM item_promotions WHERE issue_id = ?").run(issueId);
    if (cleared.changes === 0) return false;
    this.#events.append("item.unpromoted", {}, { issueId });
    return true;
  }

  /** The place of a promoted item among the promoted ones (1 is first); null when it is not promoted. */
  promotionOf(issueId: string): number | null {
    const row = this.#database.query("SELECT seq FROM item_promotions WHERE issue_id = ?").get(issueId) as { seq: number } | null;
    return row ? Number(row.seq) : null;
  }

  /** Every promoted item, the one promoted first first. */
  listPromotions(): Array<{ issueId: string; seq: number }> {
    const rows = this.#database.query("SELECT issue_id, seq FROM item_promotions ORDER BY seq").all() as Array<{ issue_id: string; seq: number }>;
    const promotions: Array<{ issueId: string; seq: number }> = [];
    for (const row of rows) promotions.push({ issueId: row.issue_id, seq: Number(row.seq) });
    return promotions;
  }

  nextQueueRank(): number {
    const row = this.#database
      .query("SELECT COALESCE(MAX(queue_rank), 0) AS maximum FROM issues")
      .get() as { maximum: number };
    return Number(row.maximum) + 10;
  }

  /** A finished item is no longer first in anything, and does not get its place back when it returns to work. */
  #clearPromotionWhenDone(issueId: string, state: string | null): void {
    if (state === "done") this.unpromoteIssue(issueId);
  }

  /** The notification a change of state owes the owner: done, or stopped (held back while the Operator recovers the stop). */
  #recordProjectionPush(issueId: string, from: string | null, state: string | null): void {
    if (state === "done" && from !== "done") {
      this.recordPushEvent({ id: randomUUID(), category: "done", target: issueId });
    } else if (["blocked", "error", "needs-intervention", "rejected"].includes(state ?? "") && from !== state) {
      this.recordPushEvent({ id: randomUUID(), category: "stopped", target: issueId, ...(this.withholdStoppedNotifications ? { withheld: true } : {}) });
    }
  }

  /** A change of projected stage or state fences the item; a warning-only change does not. */
  setIssueProjection(
    issueId: string,
    projection: { stage: string | null; state: string | null; warning: string | null },
  ): void {
    this.#database.transaction(() => {
      const before = this.#database
        .query("SELECT projected_stage, projected_state FROM issues WHERE id = ?")
        .get(issueId) as { projected_stage: string | null; projected_state: string | null } | null;
      this.writeIssueProjection(issueId, projection);
      this.#clearPromotionWhenDone(issueId, projection.state);
      const changed = before !== null &&
        (before.projected_stage !== projection.stage || before.projected_state !== projection.state);
      if (changed) {
        this.#events.append("item.stageChanged", {
          fromStage: before.projected_stage, fromState: before.projected_state, toStage: projection.stage, toState: projection.state,
        }, { issueId });
      }
      // Waiting for an answer and resuming after it is not a stage change: while the item's step is
      // parked on a question, moving between active and needs-input in the same stage keeps the
      // step, so the answer resumes it. Any other change fences the item.
      const cursor = changed ? this.#executions.getCursor(issueId) : null;
      const questionPause = changed && before!.projected_stage === projection.stage &&
        new Set([before!.projected_state, projection.state]).size === 2 &&
        [before!.projected_state, projection.state].every((state) => state === "active" || state === "needs-input") &&
        cursor?.state === "pending" && cursor.stage === projection.stage;
      if (changed && !questionPause) {
        this.#executions.onStageChange(issueId);
        this.#recordProjectionPush(issueId, before!.projected_state, projection.state);
      }
    })();
  }

  private writeIssueProjection(
    issueId: string,
    projection: { stage: string | null; state: string | null; warning: string | null },
  ): void {
    this.#database
      .query(
        `UPDATE issues
         SET projected_stage = ?, projected_state = ?, warning = ?, updated_at = ?,
             projection_changed_at = CASE
               WHEN projected_stage IS NOT ? OR projected_state IS NOT ? THEN ?
               ELSE projection_changed_at
             END
         WHERE id = ? AND (
           projected_stage IS NOT ? OR projected_state IS NOT ? OR warning IS NOT ?
         )`,
      )
      .run(
        projection.stage,
        projection.state,
        projection.warning,
        now(),
        projection.stage,
        projection.state,
        now(),
        issueId,
        projection.stage,
        projection.state,
        projection.warning,
      );
  }

  getIssue(issueId: string): StoredIssue | null {
    const row = this.#database
      .query("SELECT * FROM issues WHERE id = ?")
      .get(issueId) as Record<string, SQLQueryBindings> | null;
    if (!row) return null;
    return this.mapIssue(row);
  }

  getIssueByNumber(repositoryId: string, sourceNumber: number): StoredIssue | null {
    const row = this.#database
      .query("SELECT * FROM issues WHERE repository_id = ? AND source_number = ?")
      .get(repositoryId, sourceNumber) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapIssue(row) : null;
  }

  /**
   * Store a dependency that no pass has stored yet: no text, no accepted timestamp, unlisted.
   * The check and the insert share one transaction, so a row stored by anyone else first
   * (by id or by number) is returned untouched.
   */
  insertPlaceholderIssue(issue: IssueProjection): StoredIssue {
    return this.#database.transaction(() => {
      const existing = this.getIssue(issue.id) ?? this.getIssueByNumber(issue.repositoryId, issue.sourceNumber);
      if (existing) return existing;
      this.#upsertIssue({ ...issue, title: "", body: "", acceptedTextAt: null });
      this.setIssueProjection(issue.id, { stage: null, state: "unlisted", warning: null });
      return this.getIssue(issue.id)!;
    })();
  }

  listIssues(repositoryId?: string): StoredIssue[] {
    const rows = (repositoryId
      ? this.#database
          .query(
            `SELECT * FROM issues WHERE repository_id = ?
             ORDER BY queue_rank IS NULL, queue_rank, source_number`,
          )
          .all(repositoryId)
      : this.#database
          .query(
            `SELECT * FROM issues
             ORDER BY queue_rank IS NULL, queue_rank, repository_id, source_number`,
          )
          .all()) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /**
   * The items a scheduling pass may start: active, ranked, and at a ready or retry-ready stage state. A closed
   * source is no reason to skip one (its post-merge steps still run); a finished item is never read.
   */
  listSchedulableIssues(): StoredIssue[] {
    const rows = this.#database
      .query(
        `SELECT i.* FROM stage_states s JOIN issues i ON i.id = s.issue_id
         WHERE s.status IN ('ready', 'retry-ready') AND i.projected_state = 'active' AND i.queue_rank IS NOT NULL
         ORDER BY i.queue_rank, i.repository_id, i.source_number`,
      )
      .all() as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /** The items of a repository whose stage state has this status, optionally only those in this projected state. */
  listIssuesAtStageStatus(input: { repositoryId: string; status: string; projectedState?: string }): StoredIssue[] {
    const rows = this.#database
      .query(
        `SELECT i.* FROM stage_states s JOIN issues i ON i.id = s.issue_id
         WHERE s.status = ? AND i.repository_id = ? AND (? IS NULL OR i.projected_state = ?)
         ORDER BY i.queue_rank IS NULL, i.queue_rank, i.source_number`,
      )
      .all(input.status, input.repositoryId, input.projectedState ?? null, input.projectedState ?? null) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /** The items of a repository with an active enrollment whose source is not closed: the ones that can hold an in-progress slot. */
  listInFlightCandidates(repositoryId: string): StoredIssue[] {
    const rows = this.#database
      .query(
        `SELECT i.* FROM enrollments e JOIN issues i ON i.id = e.issue_id
         WHERE e.status = 'active' AND i.repository_id = ? AND i.source_state <> 'closed'
         GROUP BY i.id
         ORDER BY i.queue_rank IS NULL, i.queue_rank, i.source_number`,
      )
      .all(repositoryId) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /** Every item of a repository except finished history: a closed source whose projection is done. */
  listLiveIssues(repositoryId: string): StoredIssue[] {
    const rows = this.#database
      .query(
        `SELECT * FROM issues WHERE repository_id = ? AND NOT (source_state = 'closed' AND projected_state = 'done')
         ORDER BY queue_rank IS NULL, queue_rank, source_number`,
      )
      .all(repositoryId) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /** The parent a stored relationship names for the item; null when it has none. */
  getParentIssue(childId: string): StoredIssue | null {
    const row = this.#database
      .query(
        `SELECT p.* FROM issue_relationships r JOIN issues p ON p.id = r.parent_id
         WHERE r.child_id = ? LIMIT 1`,
      )
      .get(childId) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapIssue(row) : null;
  }

  /** The newest source change stored for a repository, finished items included; null when it stored none. */
  newestSourceUpdatedAt(repositoryId: string): string | null {
    const row = this.#database
      .query("SELECT MAX(source_updated_at) AS newest FROM issues WHERE repository_id = ?")
      .get(repositoryId) as { newest: string | null } | null;
    return row?.newest ?? null;
  }

  /** Visible stopped items that have not changed workflow position since `before`. */
  listRecoveryCandidates(repositoryId: string, before: string): StoredIssue[] {
    const rows = this.#database
      .query(
        `SELECT * FROM issues INDEXED BY issues_recovery_candidates_idx
         WHERE repository_id = ?
           AND projected_state IN ('blocked', 'closed', 'error', 'needs-input', 'needs-intervention', 'paused', 'rejected', 'stopped', 'waiting')
           AND projection_changed_at <= ?
         ORDER BY source_number`,
      )
      .all(repositoryId, before) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /**
   * Returns durable activity ordered by its event time and a source-prefixed ID: completed stage
   * transitions, completions, and the event log's events of `eventTypes`. A Done push event is the
   * source of truth for a completion; only legacy done items without one use merged_at.
   */
  listRecentActivity(input: {
    from: string | null;
    before: { occurredAt: string; id: string | null } | null;
    limit: number;
    repositoryIds?: readonly string[];
    eventTypes?: readonly string[];
  }): StoredRecentActivity[] {
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
    const before = input.before;
    const repositoryIds = [...new Set(input.repositoryIds ?? [])];
    const window: SQLQueryBindings[] = [
      input.from,
      input.from,
      before?.occurredAt ?? null,
      before?.occurredAt ?? null,
      before?.occurredAt ?? null,
      before?.id ?? null,
      before?.id ?? null,
    ];
    const scope = { window, repositoryIds, limit };
    const rows = [
      ...this.recentTransitionRows(scope),
      ...this.recentDoneRows(scope),
      ...this.recentLegacyDoneRows(scope),
      ...this.recentEventRows(scope, [...new Set(input.eventTypes ?? [])]),
    ];
    return rows.map((row) => this.mapRecentActivity(row))
      // SQLite compares these cursor keys with its binary collation. Keep the in-memory merge
      // identical so a timestamp tie cannot be reordered between one page and the next.
      .sort((left, right) => left.occurredAt === right.occurredAt
        ? left.id === right.id ? 0 : left.id > right.id ? -1 : 1
        : left.occurredAt > right.occurredAt ? -1 : 1)
      .slice(0, limit);
  }

  private recentRepositoryFilter(column: string, repositoryIds: readonly string[]): string {
    return repositoryIds.length === 0 ? "" : ` AND ${column} IN (${repositoryIds.map(() => "?").join(", ")})`;
  }

  private recentTransitionRows(scope: RecentActivityScope): Array<Record<string, SQLQueryBindings>> {
    return this.#database.query(
      `SELECT 'transition' AS source, 'transition:' || st.id AS id, st.issue_id AS issue_id,
              i.repository_id AS repository_id, i.source_number AS issue_number, i.title AS issue_title,
              st.created_at AS occurred_at, st.from_stage AS from_stage, st.to_stage AS to_stage,
              st.kind AS kind, st.detail_json AS detail_json
         FROM stage_transitions AS st INDEXED BY stage_transitions_created_at_idx
         JOIN issues AS i ON i.id = st.issue_id
        WHERE st.status = 'completed'
          AND COALESCE(i.projected_state, '') <> 'unlisted'
          AND (? IS NULL OR st.created_at >= ?)
          AND (? IS NULL OR st.created_at < ? OR (st.created_at = ? AND (? IS NOT NULL AND ('transition:' || st.id) < ?)))
          ${this.recentRepositoryFilter("i.repository_id", scope.repositoryIds)}
        ORDER BY st.created_at DESC, st.id DESC
        LIMIT ?`,
    ).all(...scope.window, ...scope.repositoryIds, scope.limit) as Array<Record<string, SQLQueryBindings>>;
  }

  private recentDoneRows(scope: RecentActivityScope): Array<Record<string, SQLQueryBindings>> {
    return this.#database.query(
      `SELECT 'done' AS source, 'done:' || p.id AS id, i.id AS issue_id,
              i.repository_id AS repository_id, i.source_number AS issue_number, i.title AS issue_title,
              p.created_at AS occurred_at, NULL AS from_stage, NULL AS to_stage, 'done' AS kind, NULL AS detail_json
         FROM push_events AS p INDEXED BY push_events_done_created_at_idx
         JOIN issues AS i ON i.id = p.target
        WHERE p.category = 'done'
          AND COALESCE(i.projected_state, '') <> 'unlisted'
          AND (? IS NULL OR p.created_at >= ?)
          AND (? IS NULL OR p.created_at < ? OR (p.created_at = ? AND (? IS NOT NULL AND ('done:' || p.id) < ?)))
          ${this.recentRepositoryFilter("i.repository_id", scope.repositoryIds)}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ?`,
    ).all(...scope.window, ...scope.repositoryIds, scope.limit) as Array<Record<string, SQLQueryBindings>>;
  }

  private recentLegacyDoneRows(scope: RecentActivityScope): Array<Record<string, SQLQueryBindings>> {
    return this.#database.query(
      `WITH legacy_done AS (
         SELECT 'done-fallback' AS source, 'done:fallback:' || i.id AS id, i.id AS issue_id,
                i.repository_id AS repository_id, i.source_number AS issue_number, i.title AS issue_title,
                pr.merged_at AS occurred_at, NULL AS from_stage, NULL AS to_stage, 'done' AS kind, NULL AS detail_json
           FROM pull_requests AS pr INDEXED BY pull_requests_merged_at_idx
           JOIN enrollments AS e ON e.id = pr.enrollment_id
           JOIN issues AS i ON i.id = e.issue_id
          WHERE i.projected_state IN ('done', 'completed')
            AND COALESCE(i.projected_state, '') <> 'unlisted'
            AND pr.merged_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM push_events AS p WHERE p.category = 'done' AND p.target = i.id)
            AND NOT EXISTS (
              SELECT 1
                FROM enrollments AS newer_enrollment INDEXED BY enrollments_issue_id_idx
                JOIN pull_requests AS newer_pull_request INDEXED BY pull_requests_enrollment_merged_at_idx
                  ON newer_pull_request.enrollment_id = newer_enrollment.id
               WHERE newer_enrollment.issue_id = i.id
                 AND newer_pull_request.merged_at IS NOT NULL
                 AND (newer_pull_request.merged_at > pr.merged_at
                   OR (newer_pull_request.merged_at = pr.merged_at AND newer_pull_request.id > pr.id))
            )
            AND (? IS NULL OR pr.merged_at >= ?)
            AND (? IS NULL OR pr.merged_at < ? OR (pr.merged_at = ? AND (? IS NOT NULL AND ('done:fallback:' || i.id) < ?)))
            ${this.recentRepositoryFilter("i.repository_id", scope.repositoryIds)}
       )
       SELECT * FROM legacy_done
        ORDER BY occurred_at DESC, id DESC
        LIMIT ?`,
    ).all(...scope.window, ...scope.repositoryIds, scope.limit) as Array<Record<string, SQLQueryBindings>>;
  }

  /**
   * The event log's events of the chosen types. An item's event names its item; one of an item that
   * was purged or left the board is left out, like its transitions. The id pads the sequence so the
   * text order of ids is their order in the log.
   */
  private recentEventRows(scope: RecentActivityScope, eventTypes: readonly string[]): Array<Record<string, SQLQueryBindings>> {
    if (eventTypes.length === 0) return [];
    return this.#database.query(
      `SELECT 'event' AS source, 'event:' || printf('%015d', e.seq) AS id, e.issue_id AS issue_id,
              COALESCE(i.repository_id, e.repository_id) AS repository_id, i.source_number AS issue_number, i.title AS issue_title,
              e.occurred_at AS occurred_at, r.stage_id AS from_stage, NULL AS to_stage, e.type AS kind, e.payload_json AS payload_json,
              e.actor_kind AS actor_kind, e.actor_id AS actor_id, a.username AS actor_name, w.name AS worker_name, r.kind AS run_kind
         FROM events AS e INDEXED BY events_type_occurred_at
         LEFT JOIN issues AS i ON i.id = e.issue_id
         LEFT JOIN workers AS w ON w.id = json_extract(e.payload_json, '$.workerId')
         LEFT JOIN runs AS r ON r.id = json_extract(e.payload_json, '$.runId')
         LEFT JOIN dashboard_accounts AS a ON e.actor_kind = 'user' AND a.id = e.actor_id
        WHERE e.type IN (${eventTypes.map(() => "?").join(", ")})
          AND (e.issue_id IS NULL OR (i.id IS NOT NULL AND COALESCE(i.projected_state, '') <> 'unlisted'))
          AND (? IS NULL OR e.occurred_at >= ?)
          AND (? IS NULL OR e.occurred_at < ? OR (e.occurred_at = ? AND (? IS NOT NULL AND ('event:' || printf('%015d', e.seq)) < ?)))
          ${this.recentRepositoryFilter("COALESCE(i.repository_id, e.repository_id)", scope.repositoryIds)}
        ORDER BY e.occurred_at DESC, e.seq DESC
        LIMIT ?`,
    ).all(...eventTypes, ...scope.window, ...scope.repositoryIds, scope.limit) as Array<Record<string, SQLQueryBindings>>;
  }

  private mapRecentActivity(row: Record<string, SQLQueryBindings>): StoredRecentActivity {
    const detail = row.detail_json === null || row.detail_json === undefined ? {} : parseJson<Partial<StageTransitionDetail>>(String(row.detail_json)) ?? {};
    const text = (value: SQLQueryBindings | undefined) => value === null || value === undefined ? null : String(value);
    const event = row.source === "event"
      ? {
        type: String(row.kind),
        payload: parseJson<Record<string, unknown>>(String(row.payload_json)) ?? {},
        actor: { kind: String(row.actor_kind), id: text(row.actor_id), name: text(row.actor_name) },
        workerName: text(row.worker_name),
        runKind: text(row.run_kind),
      }
      : null;
    return {
      id: String(row.id),
      source: String(row.source) as StoredRecentActivity["source"],
      issueId: text(row.issue_id),
      repositoryId: text(row.repository_id),
      issueNumber: row.issue_number === null || row.issue_number === undefined ? null : Number(row.issue_number),
      issueTitle: text(row.issue_title),
      occurredAt: String(row.occurred_at),
      fromStage: text(row.from_stage),
      toStage: text(row.to_stage),
      kind: String(row.kind),
      resultStatus: typeof detail.resultStatus === "string" ? detail.resultStatus : null,
      reason: typeof detail.reason === "string" ? detail.reason : null,
      event,
    };
  }

  /** The SQL for "still in workflow" per repository, with its bindings, shared by the Done count and the board read. */
  private workflowClause(workflows: FinishedIssueCountQuery["workflows"]): { sql: string; bindings: SQLQueryBindings[] } {
    const bindings: SQLQueryBindings[] = [];
    const clauses = workflows.flatMap(({ repositoryId, stages, sourceStageLabels }) => {
      if (stages.length === 0) return [];
      const stagePlaceholders = stages.map(() => "?").join(", ");
      const sourceLabelCount = sourceStageLabels.length === 0
        ? "0"
        : `(SELECT COUNT(*) FROM json_each(issues.labels_json) WHERE value IN (${sourceStageLabels.map(() => "?").join(", ")}))`;
      bindings.push(repositoryId, ...stages, ...sourceStageLabels);
      return [`(issues.repository_id = ?
        AND issues.projected_stage IN (${stagePlaceholders})
        AND COALESCE(issues.projected_state, '') NOT IN ('done', 'inconsistent')
        AND (issues.projected_state = 'active' OR ${sourceLabelCount} = 1))`];
    });
    // A null stage or state makes the comparisons NULL; an item with no workflow position is not in workflow.
    return { sql: clauses.length > 0 ? `COALESCE(${clauses.join(" OR ")}, 0)` : "0", bindings };
  }

  /**
   * Visible issues still in workflow (everything the Done lane does not count), selected in SQLite in
   * queue order so historical rows are never loaded.
   */
  listCurrentIssues(workflows: FinishedIssueCountQuery["workflows"]): StoredIssue[] {
    const { sql, bindings } = this.workflowClause(workflows);
    const rows = this.#database.query(`
      SELECT * FROM issues
      WHERE COALESCE(issues.projected_state, '') <> 'unlisted'
        AND NOT (${FINISHED_ISSUE_SQL.replace("$workflow", sql)})
      ORDER BY queue_rank IS NULL, queue_rank, repository_id, source_number
    `).all(...bindings) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /**
   * The SQL condition of the dashboard's Done lane for source-closed items: closed, listed, no longer
   * in the configured workflow, matching the repository and search filters. The caller supplies the
   * configured workflow labels because they are config, not durable database state.
   */
  private finishedCondition(query: FinishedIssueCountQuery): { where: string; bindings: SQLQueryBindings[] } {
    const { sql: workflow, bindings } = this.workflowClause(query.workflows);
    const filters: string[] = [];
    if (query.repositoryIds.length > 0) {
      filters.push(`issues.repository_id IN (${query.repositoryIds.map(() => "?").join(", ")})`);
      bindings.push(...query.repositoryIds);
    }
    for (const word of query.words) {
      const pattern = `%${word.replace(/[\\%_]/g, "\\$&")}%`;
      const actorClauses = query.stageActors.map(({ repositoryId, stageId, text }) => {
        bindings.push(repositoryId, stageId, text, pattern);
        return "(issues.repository_id = ? AND issues.projected_stage = ? AND ? LIKE ? ESCAPE '\\')";
      });
      filters.push(`(
        LOWER(issues.title) LIKE ? ESCAPE '\\' OR
        LOWER(CAST(issues.source_number AS TEXT)) LIKE ? ESCAPE '\\' OR
        LOWER('#' || issues.source_number) LIKE ? ESCAPE '\\' OR
        LOWER(issues.repository_id) LIKE ? ESCAPE '\\' OR
        LOWER(issues.labels_json) LIKE ? ESCAPE '\\' OR
        LOWER(COALESCE(issues.metadata_json, '')) LIKE ? ESCAPE '\\'
        ${actorClauses.length > 0 ? `OR ${actorClauses.join(" OR ")}` : ""}
      )`);
      // Keep the six ordinary search fields ahead of the stage-specific actor clauses above.
      bindings.splice(bindings.length - actorClauses.length * 4, 0, pattern, pattern, pattern, pattern, pattern, pattern);
    }
    return {
      where: `issues.source_state = 'closed' AND NOT COALESCE((${workflow}), 0) AND COALESCE(issues.projected_state, '') <> 'unlisted'${filters.length > 0 ? ` AND ${filters.join(" AND ")}` : ""}`,
      bindings,
    };
  }

  /**
   * Counts the source-closed items of the dashboard's Done lane in SQLite, without mapping historic
   * issues into cards. Finished roll-up parents still open at the source are not counted here: the
   * caller holds them and decides whether their children are done.
   */
  countFinishedIssues(query: FinishedIssueCountQuery): number {
    const { where, bindings } = this.finishedCondition(query);
    const row = this.#database.query(`SELECT COUNT(*) AS count FROM issues WHERE ${where}`).get(...bindings) as { count: number };
    return Number(row.count);
  }

  /**
   * The newest `limit` source-closed items of the Done lane, by last source update (newest first),
   * then repository id, then source number (highest first). The index orders and bounds the read.
   */
  listFinishedIssues(query: FinishedIssueCountQuery, limit: number): StoredIssue[] {
    if (limit <= 0) return [];
    const { where, bindings } = this.finishedCondition(query);
    const rows = this.#database.query(`
      SELECT * FROM issues INDEXED BY issues_done_window_idx
       WHERE ${where}
       ORDER BY issues.source_updated_at DESC, issues.repository_id, issues.source_number DESC
       LIMIT ?`).all(...bindings, limit) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  /**
   * The listed items the live board works with: everything except source-closed items that finished
   * (state closed, done or completed) outside the configured workflow. Each part reads an index.
   */
  listBoardIssues(workflows: FinishedIssueCountQuery["workflows"]): StoredIssue[] {
    const bindings: SQLQueryBindings[] = [];
    const legs = [
      // Open items.
      `SELECT * FROM issues WHERE (source_state < 'closed' OR source_state > 'closed') AND COALESCE(projected_state, '') <> 'unlisted'`,
      // Closed items whose state is none of the finished ones: every state except closed, completed and done.
      `SELECT * FROM issues WHERE source_state = 'closed' AND projected_state IS NOT NULL AND projected_state <> 'unlisted'
         AND (projected_state < 'closed' OR (projected_state > 'closed' AND projected_state < 'completed')
           OR (projected_state > 'completed' AND projected_state < 'done') OR projected_state > 'done')`,
    ];
    // Closed items that remain in a configured workflow stage.
    for (const { repositoryId, stages } of workflows) {
      if (stages.length === 0) continue;
      legs.push(`SELECT * FROM issues WHERE source_state = 'closed' AND repository_id = ? AND projected_stage IN (${stages.map(() => "?").join(", ")})
        AND COALESCE(projected_state, '') NOT IN ('done', 'inconsistent', 'unlisted')`);
      bindings.push(repositoryId, ...stages);
    }
    const rows = this.#database.query(legs.join(" UNION ")).all(...bindings) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row)).sort((left, right) =>
      Number(left.queueRank === null) - Number(right.queueRank === null) ||
      (left.queueRank ?? 0) - (right.queueRank ?? 0) ||
      (left.repositoryId < right.repositoryId ? -1 : left.repositoryId > right.repositoryId ? 1 : 0) ||
      left.sourceNumber - right.sourceNumber);
  }

  /** How many items of each repository are done or completed, from an index. */
  countDoneIssuesByRepository(): Map<string, number> {
    const rows = this.#database.query(
      `SELECT repository_id, COUNT(*) AS count FROM issues WHERE projected_state IN ('done', 'completed') GROUP BY repository_id`,
    ).all() as Array<{ repository_id: string; count: number }>;
    return new Map(rows.map((row) => [row.repository_id, Number(row.count)]));
  }

  /** The projected state of one item, without reading its record; null for an unknown item. */
  projectedStateOf(issueId: string): string | null {
    const row = this.#database.query("SELECT projected_state FROM issues WHERE id = ?").get(issueId) as { projected_state: string | null } | null;
    return row?.projected_state ?? null;
  }

  /** The items with skipped review artifacts, in the order `listIssues` gives. */
  listIssuesWithSkippedReviews(): StoredIssue[] {
    const rows = this.#database.query(`
      SELECT * FROM issues WHERE id IN (SELECT issue_id FROM skipped_review_artifacts)
       ORDER BY queue_rank IS NULL, queue_rank, repository_id, source_number`).all() as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapIssue(row));
  }

  replaceRelationships(
    issueId: string,
    parent: { parentId: string; siblingOrder: number | null } | null,
    blockers: readonly string[],
  ): void {
    this.#database.transaction(() => {
      const normalizedBlockers = [...new Set(blockers)].sort((left, right) => left.localeCompare(right));
      if (normalizedBlockers.includes(issueId)) {
        throw new Error("an issue cannot depend on itself");
      }
      const currentParent = this.#database
        .query(
          `SELECT parent_id, sibling_order FROM issue_relationships
           WHERE child_id = ? LIMIT 1`,
        )
        .get(issueId) as { parent_id: string; sibling_order: number | null } | null;
      const currentBlockers = (this.#database
        .query("SELECT blocker_id FROM dependencies WHERE issue_id = ? ORDER BY blocker_id")
        .all(issueId) as Array<{ blocker_id: string }>)
        .map((row) => row.blocker_id);
      const sameParent = parent
        ? currentParent?.parent_id === parent.parentId && currentParent.sibling_order === parent.siblingOrder
        : currentParent === null;
      const sameBlockers = currentBlockers.length === normalizedBlockers.length &&
        currentBlockers.every((blockerId, index) => blockerId === normalizedBlockers[index]);
      if (sameParent && sameBlockers) return;

      this.#database
        .query("DELETE FROM issue_relationships WHERE child_id = ?")
        .run(issueId);
      this.#database.query("DELETE FROM dependencies WHERE issue_id = ?").run(issueId);
      this.#database
        .query("UPDATE issues SET parent_id = ?, updated_at = ? WHERE id = ?")
        .run(parent?.parentId ?? null, now(), issueId);
      if (parent) {
        this.#database
          .query(
            `INSERT INTO issue_relationships(parent_id, child_id, sibling_order)
             VALUES (?, ?, ?)`,
          )
          .run(parent.parentId, issueId, parent.siblingOrder);
      }
      const insertDependency = this.#database.query(
        "INSERT INTO dependencies(issue_id, blocker_id) VALUES (?, ?)",
      );
      for (const blockerId of normalizedBlockers) {
        insertDependency.run(issueId, blockerId);
      }
      this.#events.append("item.relationshipsChanged", { parentId: parent?.parentId ?? null, dependencies: normalizedBlockers }, { issueId });
    })();
  }

  listDependencies(issueId: string): string[] {
    const rows = this.#database
      .query(
        "SELECT blocker_id FROM dependencies WHERE issue_id = ? ORDER BY blocker_id",
      )
      .all(issueId) as Array<{ blocker_id: string }>;
    return rows.map((row) => row.blocker_id);
  }

  listDependents(blockerId: string): string[] {
    const rows = this.#database
      .query(
        "SELECT issue_id FROM dependencies WHERE blocker_id = ? ORDER BY issue_id",
      )
      .all(blockerId) as Array<{ issue_id: string }>;
    return rows.map((row) => row.issue_id);
  }

  listChildren(parentId: string): Array<{
    issueId: string;
    siblingOrder: number | null;
  }> {
    const rows = this.#database
      .query(
        `SELECT child_id, sibling_order FROM issue_relationships
         WHERE parent_id = ? ORDER BY sibling_order IS NULL, sibling_order, child_id`,
      )
      .all(parentId) as Array<{ child_id: string; sibling_order: number | null }>;
    return rows.map((row) => ({
      issueId: row.child_id,
      siblingOrder: row.sibling_order,
    }));
  }

  activateEnrollment(issueId: string): EnrollmentRecord {
    return this.#database.transaction(() => {
      const active = this.#database
        .query(
          `SELECT * FROM enrollments
           WHERE issue_id = ? AND status = 'active'
           ORDER BY generation DESC LIMIT 1`,
        )
        .get(issueId) as Record<string, SQLQueryBindings> | null;
      if (active) return this.mapEnrollment(active);
      this.#executions.onStageChange(issueId);

      const latest = this.#database
        .query(
          `SELECT MAX(
             COALESCE((SELECT MAX(generation) FROM enrollments WHERE issue_id = ?1), 0),
             COALESCE((SELECT generation FROM purged_generations WHERE issue_id = ?1), 0)
           ) AS generation`,
        )
        .get(issueId) as { generation: number };
      const id = randomUUID();
      const startedAt = now();
      this.#database
        .query(
          `INSERT INTO enrollments(id, issue_id, generation, status, started_at)
           VALUES (?, ?, ?, 'active', ?)`,
        )
        .run(id, issueId, Number(latest.generation) + 1, startedAt);
      this.#events.append("item.enrolled", { generation: Number(latest.generation) + 1 }, { issueId });
      return this.getEnrollment(id)!;
    })();
  }

  getActiveEnrollment(issueId: string): EnrollmentRecord | null {
    const row = this.#database
      .query(
        `SELECT * FROM enrollments
         WHERE issue_id = ? AND status = 'active'
         ORDER BY generation DESC LIMIT 1`,
      )
      .get(issueId) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapEnrollment(row) : null;
  }

  getEnrollment(id: string): EnrollmentRecord | null {
    const row = this.#database
      .query("SELECT * FROM enrollments WHERE id = ?")
      .get(id) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapEnrollment(row) : null;
  }

  endActiveEnrollment(issueId: string, status: string): void {
    const timestamp = now();
    this.#database.transaction(() => {
      this.#database
        .query(
          `UPDATE workspaces SET status = 'stale'
           WHERE enrollment_id IN (
             SELECT id FROM enrollments WHERE issue_id = ? AND status = 'active'
           ) AND status = 'active'`,
        )
        .run(issueId);
      const ended = this.#database
        .query(
          `UPDATE enrollments SET status = ?, ended_at = ?
           WHERE issue_id = ? AND status = 'active'`,
        )
        .run(status, timestamp, issueId);
      if (ended.changes > 0) {
        this.#executions.onStageChange(issueId);
        this.#events.append("item.offboarded", { status }, { issueId });
      }
    })();
  }

  recordWorkspace(workspace: {
    id: string;
    enrollmentId: string;
    path: string;
    branch: string;
    status: string;
  }): void {
    this.#database.transaction(() => {
      const before = this.#database.query("SELECT status FROM workspaces WHERE id = ?").get(workspace.id) as { status: string } | null;
      this.#database
        .query(
          `INSERT INTO workspaces(id, enrollment_id, path, branch, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status`,
        )
        .run(
          workspace.id,
          workspace.enrollmentId,
          workspace.path,
          workspace.branch,
          workspace.status,
          now(),
        );
      if (before?.status !== workspace.status) {
        this.#events.append("workspace.recorded", { branch: workspace.branch, status: workspace.status }, { issueId: this.#enrollmentIssue(workspace.enrollmentId) });
      }
    })();
  }

  #enrollmentIssue(enrollmentId: string): string | null {
    const row = this.#database.query("SELECT issue_id FROM enrollments WHERE id = ?").get(enrollmentId) as { issue_id: string } | null;
    return row?.issue_id ?? null;
  }

  getActiveWorkspace(issueId: string): StoredWorkspace | null {
    const row = this.#database
      .query(
        `SELECT w.*, e.issue_id, e.generation
         FROM workspaces w
         JOIN enrollments e ON e.id = w.enrollment_id
         WHERE e.issue_id = ? AND e.status = 'active' AND w.status = 'active'
         ORDER BY e.generation DESC LIMIT 1`,
      )
      .get(issueId) as Record<string, SQLQueryBindings> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      enrollmentId: String(row.enrollment_id),
      issueId: String(row.issue_id),
      generation: Number(row.generation),
      path: String(row.path),
      branch: String(row.branch),
      status: String(row.status),
    };
  }

  listActiveWorkspaces(): StoredWorkspace[] {
    const rows = this.#database
      .query(
        `SELECT w.*, e.issue_id, e.generation
         FROM workspaces w
         JOIN enrollments e ON e.id = w.enrollment_id
         WHERE e.status = 'active' AND w.status = 'active'
         ORDER BY e.generation DESC`,
      )
      .all() as Record<string, SQLQueryBindings>[];
    return rows.map((row) => ({
      id: String(row.id),
      enrollmentId: String(row.enrollment_id),
      issueId: String(row.issue_id),
      generation: Number(row.generation),
      path: String(row.path),
      branch: String(row.branch),
      status: String(row.status),
    }));
  }

  markWorkspaceRemoved(workspaceId: string): void {
    this.#database.transaction(() => {
      const removed = this.#database
        .query(
          `UPDATE workspaces SET status = 'removed', removed_at = ? WHERE id = ? AND status <> 'removed'`,
        )
        .run(now(), workspaceId);
      if (removed.changes === 0) return;
      const row = this.#database.query("SELECT enrollment_id FROM workspaces WHERE id = ?").get(workspaceId) as { enrollment_id: string } | null;
      this.#events.append("workspace.removed", {}, { issueId: row ? this.#enrollmentIssue(row.enrollment_id) : null });
    })();
  }

  upsertPullRequest(input: {
    issueId: string;
    id: string;
    number: number;
    url: string;
    state: string;
    mergedAt?: string | null;
  }): void {
    const enrollment = this.#database
      .query(
        `SELECT id FROM enrollments WHERE issue_id = ? AND status = 'active'
         ORDER BY generation DESC LIMIT 1`,
      )
      .get(input.issueId) as { id: string } | null;
    if (!enrollment) throw new Error(`issue ${input.issueId} has no active enrollment`);
    const before = this.#database.query("SELECT state, merged_at FROM pull_requests WHERE id = ?").get(input.id) as { state: string; merged_at: string | null } | null;
    this.#database.transaction(() => {
      this.#database
      .query(
        `INSERT INTO pull_requests(
           id, enrollment_id, source_number, url, state, merged_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           state = excluded.state,
           merged_at = COALESCE(excluded.merged_at, pull_requests.merged_at),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        enrollment.id,
        input.number,
        input.url,
        input.state,
        input.mergedAt ?? null,
        now(),
      );
      const merged = before?.merged_at == null && input.mergedAt != null;
      if (!before) this.#events.append("change.opened", { number: input.number, state: input.state }, { issueId: input.issueId });
      else if (before.state !== input.state || merged) this.#events.append("change.stateChanged", { number: input.number, state: merged ? "merged" : input.state }, { issueId: input.issueId });
    })();
  }

  getCurrentPullRequest(issueId: string): StoredPullRequest | null {
    const row = this.#database
      .query(
        `SELECT p.*, e.issue_id
         FROM pull_requests p
         JOIN enrollments e ON e.id = p.enrollment_id
         WHERE e.issue_id = ? AND e.status = 'active'
         ORDER BY p.updated_at DESC, p.rowid DESC LIMIT 1`,
      )
      .get(issueId) as Record<string, SQLQueryBindings> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      issueId: String(row.issue_id),
      number: Number(row.source_number),
      url: String(row.url),
      state: String(row.state),
      mergedAt: row.merged_at === null ? null : String(row.merged_at),
      updatedAt: String(row.updated_at),
    };
  }

  /** The items of a repository whose current pull request is `number`. */
  findIssueIdsByPullRequest(repositoryId: string, number: number): string[] {
    const rows = this.#database
      .query(
        `SELECT DISTINCT i.id FROM pull_requests p
         JOIN enrollments e ON e.id = p.enrollment_id AND e.status = 'active'
         JOIN issues i ON i.id = e.issue_id
         WHERE i.repository_id = ? AND p.source_number = ?`,
      )
      .all(repositoryId, number) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /** The items of a repository whose stored indicator `indicatorId` is for `headSha`. */
  findIssueIdsByIndicatorHead(repositoryId: string, indicatorId: string, headSha: string): string[] {
    const rows = this.#database
      .query(
        `SELECT n.issue_id AS id FROM item_indicators n JOIN issues i ON i.id = n.issue_id
         WHERE i.repository_id = ? AND n.indicator_id = ? AND n.head_sha = ?`,
      )
      .all(repositoryId, indicatorId, headSha) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  hasMergedPullRequest(issueId: string): boolean {
    const row = this.#database
      .query(
        `SELECT 1 AS found FROM pull_requests p
         JOIN enrollments e ON e.id = p.enrollment_id AND e.status = 'active'
         WHERE e.issue_id = ? AND p.merged_at IS NOT NULL LIMIT 1`,
      )
      .get(issueId) as { found: number } | null;
    return row?.found === 1;
  }

  /**
   * Fences the item when the stage changes, or the status changes into anything other than
   * the executor's own bookkeeping statuses (ready, running, error, interrupted).
   */
  setStageState(state: {
    issueId: string;
    stageId: string;
    status: string;
    feedbackCycle: number;
    configHash: string;
  }): void {
    this.#database.transaction(() => {
      const before = this.getStageState(state.issueId);
      this.writeStageState(state);
      const stageChanged = before?.stageId !== state.stageId;
      const statusChanged = before?.status !== state.status;
      if (stageChanged || (statusChanged && !EXECUTOR_STATUSES.has(state.status))) {
        this.#executions.onStageChange(state.issueId);
      }
    })();
  }

  /** Marks a stage as owned by its current execution epoch and returns that ownership token. */
  claimStageExecution(state: {
    issueId: string;
    stageId: string;
    feedbackCycle: number;
    configHash: string;
  }): number {
    return this.#database.transaction(() => {
      const stageEpoch = this.#executions.stageEpoch(state.issueId);
      this.writeStageState({ ...state, status: "running", executionEpoch: stageEpoch });
      return stageEpoch;
    })();
  }

  /**
   * Releases a running stage after its executor was fenced. The epoch token prevents an older
   * executor from clearing a stage that a newer executor, cursor, or projection now owns.
   */
  releaseFencedStageExecution(input: { issueId: string; stageId: string; stageEpoch: number }): boolean {
    return this.#database.transaction(() => {
      const owned = this.#database
        .query(
          `SELECT stage_id, status, feedback_cycle, config_hash, execution_epoch
           FROM stage_states WHERE issue_id = ?`,
        )
        .get(input.issueId) as {
          stage_id: string;
          status: string;
          feedback_cycle: number;
          config_hash: string;
          execution_epoch: number | null;
        } | null;
      if (
        !owned
        || owned.stage_id !== input.stageId
        || owned.status !== "running"
        || owned.execution_epoch !== input.stageEpoch
      ) return false;

      const cursor = this.#executions.getCursor(input.issueId);
      if (cursor) return false;

      const issue = this.getIssue(input.issueId);
      if (!issue) return false;
      this.writeStageState({
        issueId: input.issueId,
        stageId: issue.projectedStage ?? input.stageId,
        status: "ready",
        feedbackCycle: owned.feedback_cycle,
        configHash: owned.config_hash,
        executionEpoch: null,
      });
      return true;
    })();
  }

  private writeStageState(state: {
    issueId: string;
    stageId: string;
    status: string;
    feedbackCycle: number;
    configHash: string;
    executionEpoch?: number | null;
  }): void {
    const executionEpoch = state.executionEpoch ?? null;
    const before = this.#database
      .query("SELECT stage_id, status, feedback_cycle FROM stage_states WHERE issue_id = ?")
      .get(state.issueId) as { stage_id: string; status: string; feedback_cycle: number } | null;
    this.#database
      .query(
        `INSERT INTO stage_states(
           issue_id, stage_id, status, feedback_cycle, config_hash, execution_epoch, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(issue_id) DO UPDATE SET
           stage_id = excluded.stage_id,
           status = excluded.status,
           feedback_cycle = excluded.feedback_cycle,
           config_hash = excluded.config_hash,
           execution_epoch = excluded.execution_epoch,
           updated_at = CASE WHEN
             stage_states.stage_id IS NOT excluded.stage_id OR
             stage_states.status IS NOT excluded.status OR
             stage_states.feedback_cycle IS NOT excluded.feedback_cycle OR
             stage_states.config_hash IS NOT excluded.config_hash OR
             stage_states.execution_epoch IS NOT excluded.execution_epoch
           THEN excluded.updated_at ELSE stage_states.updated_at END`,
      )
      .run(
        state.issueId,
        state.stageId,
        state.status,
        state.feedbackCycle,
        state.configHash,
        executionEpoch,
        now(),
      );
    // The starting point belongs to one visit of one stage: leaving the stage, by any path, ends it.
    if (before?.stage_id !== state.stageId) this.#stageEntryBaselines.clear(state.issueId);
    if (before?.stage_id !== state.stageId || before.status !== state.status || before.feedback_cycle !== state.feedbackCycle) {
      this.#events.append("stage.stateChanged", { stageId: state.stageId, status: state.status, feedbackCycle: state.feedbackCycle }, { issueId: state.issueId });
    }
  }

  getStageState(issueId: string): StoredStageState | null {
    const row = this.#database
      .query("SELECT * FROM stage_states WHERE issue_id = ?")
      .get(issueId) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapStageState(row) : null;
  }

  /** Every item's stage state with this status; the table holds one row per item. */
  listStageStates(status: string): StoredStageState[] {
    return (this.#database
      .query("SELECT * FROM stage_states WHERE status = ? ORDER BY issue_id")
      .all(status) as Array<Record<string, SQLQueryBindings>>).map((row) => this.mapStageState(row));
  }

  private mapStageState(row: Record<string, SQLQueryBindings>): StoredStageState {
    return {
      issueId: String(row.issue_id),
      stageId: String(row.stage_id),
      status: String(row.status),
      feedbackCycle: Number(row.feedback_cycle),
      configHash: String(row.config_hash),
      updatedAt: String(row.updated_at),
    };
  }

  /** A completed journey entry that is not a label transition Conveyor applied (a resume, a restart). */
  recordJourneyEvent(input: { issueId: string; stage: string | null; kind: string; reason: string }): void {
    const id = randomUUID();
    this.beginStageTransition({
      id, issueId: input.issueId, fromStage: input.stage, toStage: input.stage, kind: input.kind, sourceMutationId: null,
      detail: { reason: input.reason, requiredFixes: [], resultStatus: null, actor: { name: "Conveyor", title: "Orchestrator" } },
    });
    this.completeStageTransition(id);
  }

  beginStageTransition(input: {
    id: string;
    issueId: string;
    fromStage: string | null;
    toStage: string | null;
    kind: string;
    sourceMutationId: string | null;
    detail: StageTransitionDetail;
    /** Why a stop happened; a stop without one is recorded as Other. Only a stop has a cause. */
    cause?: StopCause | undefined;
    /** The gate or step that sent the item back; only a return has one. */
    gate?: string | undefined;
  }): void {
    if (input.cause !== undefined && !isStopCause(input.cause)) throw new Error(`"${String(input.cause)}" is not a stop cause`);
    const cause = input.kind === "stopped" ? input.cause ?? "Other" : null;
    this.#database
      .query(
        `INSERT INTO stage_transitions(
           id, issue_id, from_stage, to_stage, status, source_mutation_id,
           created_at, completed_at, kind, detail_json, cause, gate
         ) VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        input.id,
        input.issueId,
        input.fromStage,
        input.toStage,
        input.sourceMutationId,
        now(),
        input.kind,
        json(input.detail),
        cause,
        input.kind === "correction" ? input.gate ?? null : null,
      );
  }

  /** Atomically records a source mutation and its transition after an optional admission check. */
  beginStageTransitionWithMutation(input: {
    transition: {
      id: string;
      issueId: string;
      fromStage: string | null;
      toStage: string | null;
      kind: string;
      detail: StageTransitionDetail;
      cause?: StopCause | undefined;
      gate?: string | undefined;
    };
    mutation: {
      idempotencyKey: string;
      source: string;
      operation: string;
      request: unknown;
    };
    admit?: () => string | null;
  }): { mutation: SourceMutation } | { waitingForInFlight: string } {
    const existing = this.getSourceMutationByKey(input.mutation.idempotencyKey);
    if (existing) {
      this.beginStageTransition({ ...input.transition, sourceMutationId: existing.id });
      return { mutation: existing };
    }

    return this.#database.transaction(() => {
      const waitingForInFlight = input.admit?.() ?? null;
      if (waitingForInFlight !== null) return { waitingForInFlight };

      const id = randomUUID();
      const timestamp = now();
      this.#database
        .query(
          `INSERT INTO source_mutations(
             id, idempotency_key, source, operation, status, request_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          input.mutation.idempotencyKey,
          input.mutation.source,
          input.mutation.operation,
          json(input.mutation.request),
          timestamp,
          timestamp,
        );
      this.#events.append("source.mutationStarted", { mutationId: id, operation: input.mutation.operation });
      this.beginStageTransition({ ...input.transition, sourceMutationId: id });
      return {
        mutation: {
          id,
          idempotencyKey: input.mutation.idempotencyKey,
          source: input.mutation.source,
          operation: input.mutation.operation,
          status: "pending",
          request: input.mutation.request,
          response: null,
          error: null,
        },
      };
    })();
  }

  completeStageTransition(id: string): void {
    this.#database.transaction(() => {
      const ended = this.#database
        .query(
          `UPDATE stage_transitions
           SET status = 'completed', completed_at = ?
           WHERE id = ? AND status <> 'completed'`,
        )
        .run(now(), id);
      if (ended.changes > 0) this.#appendJourney(id, "completed");
    })();
  }

  failStageTransition(id: string): void {
    this.#database.transaction(() => {
      const ended = this.#database
        .query(
          `UPDATE stage_transitions
           SET status = 'failed', completed_at = ?
           WHERE id = ? AND status <> 'completed' AND status <> 'failed'`,
        )
        .run(now(), id);
      if (ended.changes > 0) this.#appendJourney(id, "failed");
    })();
  }

  #appendJourney(id: string, status: "completed" | "failed"): void {
    const row = this.#database
      .query("SELECT issue_id, kind, from_stage, to_stage, cause FROM stage_transitions WHERE id = ?")
      .get(id) as { issue_id: string; kind: string; from_stage: string | null; to_stage: string | null; cause: string | null } | null;
    if (!row) return;
    if (status === "completed" && row.kind === "stopped") {
      this.#stopExplanations.recordStop(row.issue_id, id, row.to_stage ?? row.from_stage);
      this.#stopExplanations.bindPushToStop(row.issue_id, id);
    }
    this.#events.append("journey.recorded", {
      transitionId: id, kind: row.kind, fromStage: row.from_stage, toStage: row.to_stage, status,
      ...(row.cause !== null && isStopCause(row.cause) ? { cause: row.cause } : {}),
    }, { issueId: row.issue_id });
  }

  /** The cause recorded with a stop; null for a stop recorded before causes existed, and for a transition that is no stop. */
  stopCause(stopId: string): StopCause | null {
    const row = this.#database.query("SELECT cause FROM stage_transitions WHERE id = ? AND kind = 'stopped'").get(stopId) as { cause: string | null } | null;
    return row !== null && isStopCause(row.cause) ? row.cause : null;
  }

  /**
   * Corrects the cause of a completed stop of `issueId`. Only a value of the fixed list is accepted ("Not recorded" is a report
   * label, not a cause). Returns whether the cause changed; the same value again changes and records nothing.
   */
  correctStopCause(input: { issueId: string; stopId: string; cause: string }): boolean {
    if (!isStopCause(input.cause)) throw new Error(`"${input.cause}" is not a stop cause`);
    const cause = input.cause;
    return this.#database.transaction(() => {
      const row = this.#database
        .query("SELECT cause FROM stage_transitions WHERE id = ? AND issue_id = ? AND kind = 'stopped' AND status = 'completed'")
        .get(input.stopId, input.issueId) as { cause: string | null } | null;
      if (!row) throw new Error("No such stop for this item");
      if (row.cause === cause) return false;
      this.#database.query("UPDATE stage_transitions SET cause = ? WHERE id = ?").run(cause, input.stopId);
      this.#events.append("stop.causeCorrected", { stopId: input.stopId, cause }, { issueId: input.issueId });
      return true;
    })();
  }

  /** Records that a person changed an item's stage or state labels on the source, and that person as whoever ended the stop the item is in. */
  recordWorkflowLabelsEdited(input: { issueId: string; repositoryId: string; number: number }): void {
    this.#database.transaction(() => {
      this.#events.append("item.workflowLabelsEdited", { number: input.number }, { repositoryId: input.repositoryId, issueId: input.issueId });
      this.#recordClearance(input.issueId, this.openStopId(input.issueId), "Person");
    })();
  }

  /**
   * The id of the item's stop that has not ended yet: its latest completed transition other than a pause, when that one is a stop.
   * A pause leaves the stop in place, so the stop keeps its own id through a pause and a resume.
   */
  openStopId(issueId: string): string | null {
    const row = this.#database
      .query("SELECT id, kind FROM stage_transitions WHERE issue_id = ? AND status = 'completed' AND kind <> 'paused' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(issueId) as { id: string; kind: string } | null;
    return row?.kind === "stopped" ? row.id : null;
  }

  /**
   * Records a person's, the Operator's or Conveyor's request to run an item's stage again, and that actor as whoever ended `stopId`,
   * the stop the caller read before it acted. A later action on the same stop replaces an earlier one: the last one ended it.
   */
  recordRequeue(input: { issueId: string; reason: "retry" | "message" | "resume" | "answer"; stopId: string | null }): void {
    this.#database.transaction(() => {
      this.#events.append("item.requeued", { reason: input.reason }, { issueId: input.issueId });
      const kind = currentEventContext().actor.kind;
      const actor = kind === "user" || kind === "cli" ? "Person" : kind === "agent" ? "Operator" : kind === "system" ? "Conveyor" : null;
      if (actor !== null) this.#recordClearance(input.issueId, input.stopId, actor);
    })();
  }

  #recordClearance(issueId: string, stopId: string | null, actor: "Conveyor" | "Operator" | "Person"): void {
    if (stopId === null) return;
    this.#database.query("INSERT INTO stop_clearances(stop_id, issue_id, actor, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(stop_id) DO UPDATE SET actor = excluded.actor, created_at = excluded.created_at")
      .run(stopId, issueId, actor, now());
  }

  /**
   * The workflow labels Conveyor last wrote for an item (a stage move or a retry), or null when it never wrote any, the write
   * failed, or a person has edited the labels since: an observation of those labels is then a person's, not Conveyor's echo.
   */
  lastConveyorLabelWrite(issueId: string): string[] | null {
    const row = this.#database
      .query(
        `SELECT request_json FROM source_mutations
         WHERE substr(operation, 1, 13) = 'issue.labels.' AND status <> 'failed' AND json_extract(request_json, '$.issueId') = ?1
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.issue_id = ?1 AND e.type = 'item.workflowLabelsEdited' AND e.occurred_at > source_mutations.created_at)
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(issueId) as { request_json: string } | null;
    if (!row) return null;
    const labels = parseJson<{ labels?: unknown }>(row.request_json)?.labels;
    return Array.isArray(labels) && labels.every((label) => typeof label === "string") ? labels as string[] : null;
  }

  /** The id of the item's current stop: its latest completed transition, when that one is a stop. */
  currentStopId(issueId: string): string | null {
    const row = this.#database
      .query("SELECT id, kind FROM stage_transitions WHERE issue_id = ? AND status = 'completed' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(issueId) as { id: string; kind: string } | null;
    if (row?.kind === "stopped") return row.id;
    // A stop that came from the source's labels has no journaled transition; its projection is its identity.
    const issue = this.#database.query("SELECT projected_state, projection_changed_at, updated_at FROM issues WHERE id = ?")
      .get(issueId) as { projected_state: string | null; projection_changed_at: string | null; updated_at: string } | null;
    if (issue && ["blocked", "error", "needs-intervention", "rejected"].includes(issue.projected_state ?? "")) {
      return `source:${issueId}:${issue.projection_changed_at ?? issue.updated_at}`;
    }
    return null;
  }

  // ---- Autonomous recovery of completed stops ----

  recoveryStop(stopId: string): RecoveryStop | null {
    const row = this.#database.query("SELECT stop_id, issue_id, status, run_id, runs, base_sha, started_at, updated_at FROM recovery_stops WHERE stop_id = ?").get(stopId) as
      { stop_id: string; issue_id: string; status: RecoveryStop["status"]; run_id: string | null; runs: number; base_sha: string | null; started_at: string; updated_at: string } | null;
    return row ? { stopId: row.stop_id, issueId: row.issue_id, status: row.status, runId: row.run_id, runs: row.runs, baseSha: row.base_sha, startedAt: row.started_at, updatedAt: row.updated_at } : null;
  }

  /** Takes ownership of a stop for one recovery run; false when the stop already has an owner row. */
  claimRecoveryStop(input: { stopId: string; issueId: string; runId: string; baseSha: string | null }): boolean {
    const at = now();
    return this.#database.query("INSERT INTO recovery_stops(stop_id, issue_id, status, run_id, runs, base_sha, started_at, updated_at) VALUES (?, ?, 'owned', ?, 1, ?, ?, ?) ON CONFLICT(stop_id) DO NOTHING")
      .run(input.stopId, input.issueId, input.runId, input.baseSha, at, at).changes > 0;
  }

  /** Records a replacement run for an owned stop. */
  assignRecoveryRun(stopId: string, runId: string): void {
    this.#database.query("UPDATE recovery_stops SET run_id = ?, runs = runs + 1, updated_at = ? WHERE stop_id = ? AND status = 'owned'").run(runId, now(), stopId);
  }

  /** Ends a stop's recovery; false when it was already ended. */
  closeRecoveryStop(stopId: string, status: "handed-over" | "cleared"): boolean {
    return this.#database.query("UPDATE recovery_stops SET status = ?, updated_at = ? WHERE stop_id = ? AND status = 'owned'").run(status, now(), stopId).changes > 0;
  }

  /** Records one attempt unless the item already has `limit` unresolved attempts for the cause; null when refused. */
  recordRecoveryAttempt(input: { issueId: string; cause: string; stopId: string; action: string; evidence: string; limit: number; ref?: string }): string | null {
    return this.#database.transaction(() => {
      if (this.recoveryAttemptCount(input.issueId, input.cause) >= input.limit) return null;
      const id = randomUUID();
      this.#database.query("INSERT INTO recovery_attempts(id, issue_id, cause, stop_id, action, evidence, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, input.issueId, input.cause, input.stopId, input.action, input.evidence, input.ref ?? null, now());
      return id;
    })();
  }

  /** Removes an attempt whose action did not apply (refused, stale or failed): it spent nothing. */
  discardRecoveryAttempt(id: string): void {
    this.#database.query("DELETE FROM recovery_attempts WHERE id = ?").run(id);
  }

  recoveryAttemptCount(issueId: string, cause: string): number {
    return (this.#database.query("SELECT COUNT(*) AS n FROM recovery_attempts WHERE issue_id = ? AND cause = ? AND outcome = 'pending'").get(issueId, cause) as { n: number }).n;
  }

  listRecoveryAttempts(issueId: string, stopId?: string): RecoveryAttempt[] {
    const rows = this.#database.query(`SELECT id, issue_id, cause, stop_id, action, evidence, outcome, ref, created_at FROM recovery_attempts
      WHERE issue_id = ? AND (? IS NULL OR stop_id = ?) ORDER BY created_at, rowid`).all(issueId, stopId ?? null, stopId ?? null) as Array<{
      id: string; issue_id: string; cause: string; stop_id: string; action: string; evidence: string; outcome: RecoveryAttempt["outcome"]; ref: string | null; created_at: string }>;
    return rows.map((row) => ({ id: row.id, issueId: row.issue_id, cause: row.cause, stopId: row.stop_id, action: row.action, evidence: row.evidence, outcome: row.outcome, ref: row.ref, createdAt: row.created_at }));
  }

  /** The attempts against a cause no longer count: recovery resolved it. */
  resolveRecoveryAttempts(issueId: string, cause: string): void {
    this.#database.query("UPDATE recovery_attempts SET outcome = 'resolved' WHERE issue_id = ? AND cause = ?").run(issueId, cause);
  }

  recoveryCause(causeKey: string): RecoveryCause | null {
    const row = this.#database.query("SELECT cause_key, repository_id, issue_number, issue_url FROM recovery_causes WHERE cause_key = ?").get(causeKey) as
      { cause_key: string; repository_id: string; issue_number: number | null; issue_url: string | null } | null;
    return row ? { causeKey: row.cause_key, repositoryId: row.repository_id, issueNumber: row.issue_number, issueUrl: row.issue_url } : null;
  }

  /** Reserves a cause for filing; false when it already has a row. */
  claimRecoveryCause(causeKey: string, repositoryId: string): boolean {
    return this.#database.query("INSERT INTO recovery_causes(cause_key, repository_id, created_at) VALUES (?, ?, ?) ON CONFLICT(cause_key) DO NOTHING").run(causeKey, repositoryId, now()).changes > 0;
  }

  completeRecoveryCause(causeKey: string, issueNumber: number, issueUrl: string): void {
    this.#database.query("UPDATE recovery_causes SET issue_number = ?, issue_url = ? WHERE cause_key = ?").run(issueNumber, issueUrl, causeKey);
  }

  /** Links an item to a cause's tracking issue; false when it was linked already. */
  linkRecoveryCauseItem(causeKey: string, issueId: string): boolean {
    return this.#database.query("INSERT INTO recovery_cause_items(cause_key, issue_id, linked_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(causeKey, issueId, now()).changes > 0;
  }

  listStageTransitions(issueId: string): StoredStageTransition[] {
    const rows = this.#database
      .query(
        `SELECT st.*, sm.error AS source_error
         FROM stage_transitions st
         LEFT JOIN source_mutations sm ON sm.id = st.source_mutation_id
         WHERE st.issue_id = ?
         ORDER BY st.created_at, st.id`,
      )
      .all(issueId) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapStageTransition(row));
  }

  /** Pending transitions reserve their target state before the source checkpoint completes. */
  listPendingStageTransitions(): StoredStageTransition[] {
    const rows = this.#database
      .query(
        `SELECT st.*, sm.error AS source_error
         FROM stage_transitions st
         LEFT JOIN source_mutations sm ON sm.id = st.source_mutation_id
         WHERE st.status = 'pending'
         ORDER BY st.created_at, st.id`,
      )
      .all() as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapStageTransition(row));
  }

  private mapStageTransition(row: Record<string, SQLQueryBindings>): StoredStageTransition {
      const detail = parseJson<Partial<StageTransitionDetail>>(String(row.detail_json)) ?? {};
      return {
        id: String(row.id),
        issueId: String(row.issue_id),
        fromStage: row.from_stage === null ? null : String(row.from_stage),
        toStage: row.to_stage === null ? null : String(row.to_stage),
        kind: String(row.kind),
        status: String(row.status),
        gate: row.gate === null || row.gate === undefined ? null : String(row.gate),
        sourceMutationId:
          row.source_mutation_id === null ? null : String(row.source_mutation_id),
        error: row.source_error === null ? null : String(row.source_error),
        reason: typeof detail.reason === "string" ? detail.reason : null,
        requiredFixes: Array.isArray(detail.requiredFixes)
          ? detail.requiredFixes.filter((value): value is string => typeof value === "string")
          : [],
        resultStatus:
          typeof detail.resultStatus === "string" ? detail.resultStatus : null,
        actor:
          detail.actor && typeof detail.actor.name === "string"
            ? {
                name: detail.actor.name,
                title: typeof detail.actor.title === "string" ? detail.actor.title : null,
              }
            : null,
        sourceSnapshot:
          detail.sourceSnapshot &&
          typeof detail.sourceSnapshot.title === "string" &&
          typeof detail.sourceSnapshot.body === "string"
            ? { title: detail.sourceSnapshot.title, body: detail.sourceSnapshot.body }
            : null,
        retryTargetStage: typeof detail.retryTargetStage === "string" ? detail.retryTargetStage : null,
        retryFeedback:
          detail.retryFeedback && typeof detail.retryFeedback === "object" &&
          typeof detail.retryFeedback.message === "string" &&
          typeof detail.retryFeedback.from === "object" && detail.retryFeedback.from !== null &&
          typeof detail.retryFeedback.from.stage === "string" &&
          typeof detail.retryFeedback.from.taskInstanceId === "string"
            ? {
                from: {
                  stage: detail.retryFeedback.from.stage,
                  taskInstanceId: detail.retryFeedback.from.taskInstanceId,
                },
                message: detail.retryFeedback.message,
                ...("details" in detail.retryFeedback ? { details: detail.retryFeedback.details } : {}),
              }
            : null,
        stopFacts: parseStopFacts(detail.stopFacts),
        createdAt: String(row.created_at),
        completedAt: row.completed_at === null ? null : String(row.completed_at),
      };
  }

  private mapEnrollment(row: Record<string, SQLQueryBindings>): EnrollmentRecord {
    return {
      id: String(row.id),
      issueId: String(row.issue_id),
      generation: Number(row.generation),
      status: String(row.status),
      startedAt: String(row.started_at),
      endedAt: row.ended_at === null ? null : String(row.ended_at),
    };
  }

  private mapIssue(row: Record<string, SQLQueryBindings>): StoredIssue {
    return {
      id: String(row.id),
      repositoryId: String(row.repository_id),
      sourceNumber: Number(row.source_number),
      sourceUrl: String(row.source_url),
      title: String(row.title),
      body: String(row.body),
      sourceState: String(row.source_state),
      sourceStateReason:
        row.source_state_reason === null ? null : String(row.source_state_reason),
      labels: parseJson<string[]>(String(row.labels_json)) ?? [],
      metadata: parseMetadata(row.metadata_json === null ? null : String(row.metadata_json)),
      sourceUpdatedAt: String(row.source_updated_at),
      acceptedTextAt: row.accepted_text_at === null ? null : String(row.accepted_text_at),
      parentId: row.parent_id === null ? null : String(row.parent_id),
      queueRank: row.queue_rank === null ? null : Number(row.queue_rank),
      projectedStage:
        row.projected_stage === null ? null : String(row.projected_stage),
      projectedState:
        row.projected_state === null ? null : String(row.projected_state),
      warning: row.warning === null ? null : String(row.warning),
      projectionChangedAt: row.projection_changed_at === null ? String(row.updated_at) : String(row.projection_changed_at),
    };
  }

  recordSourceEvent(event: {
    source: string;
    deliveryId: string;
    eventType: string;
    payload: unknown;
    /** The configured repository the delivery is for, when it is for one. */
    repositoryId?: string | null;
    /** What the delivery reports, as neutral observations recorded with it; none when nothing reacts to it. */
    observations?: readonly Observation[];
  }): boolean {
    // A delivery about an item (not a change request) is linked to it for retention.
    const changed = event.repositoryId ? event.observations?.find((observation) => observation.type === "itemSource.itemChanged" && !observation.payload.pullRequest) : undefined;
    const item = changed && changed.type === "itemSource.itemChanged" ? { repositoryId: event.repositoryId as string, number: changed.payload.number } : null;
    return this.#database.transaction(() => {
      const result = this.#database
        .query(
          `INSERT INTO source_events(source, delivery_id, event_type, payload_json, received_at, repository_id, item_number)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source, delivery_id) DO NOTHING`,
        )
        .run(event.source, event.deliveryId, event.eventType, json(event.payload), now(), item?.repositoryId ?? null, item?.number ?? null);
      if (result.changes !== 1) return false;
      // The plugin that received the delivery is the source of what it reports.
      const scope = { repositoryId: event.repositoryId ?? null, source: event.source };
      this.#events.append("webhook.received", { deliveryId: event.deliveryId, eventType: event.eventType }, scope);
      for (const observation of event.observations ?? []) this.#appendObservation(observation, scope);
      return true;
    })();
  }

  #appendObservation(observation: Observation, scope: { repositoryId: string | null; source: string }): void {
    // Each branch narrows the payload to its own type.
    switch (observation.type) {
      case "itemSource.itemChanged": return this.#events.append(observation.type, observation.payload, scope);
      case "itemSource.relationsChanged": return this.#events.append(observation.type, observation.payload, scope);
      case "itemSource.pinged": return this.#events.append(observation.type, observation.payload, scope);
      case "code.changeUpdated": return this.#events.append(observation.type, observation.payload, scope);
      case "ci.runUpdated": return this.#events.append(observation.type, observation.payload, scope);
    }
  }

  /** A stored webhook delivery: its event type and payload; null when there is none. */
  sourceEvent(source: string, deliveryId: string): { eventType: string; payload: unknown } | null {
    const row = this.#database.query("SELECT event_type, payload_json FROM source_events WHERE source = ? AND delivery_id = ?").get(source, deliveryId) as { event_type: string; payload_json: string } | null;
    return row ? { eventType: row.event_type, payload: JSON.parse(row.payload_json) as unknown } : null;
  }

  /** Conveyor's stored copy of GitHub reads: what the read cache keeps across restarts. */
  githubMirror(): SourceMirrorStorage {
    const database = this.#database;
    return {
      get(key) {
        const row = database.query("SELECT kind, version, data, updated_at, owners_json FROM github_mirror WHERE key = ?").get(key) as { kind: string; version: number; data: string; updated_at: string; owners_json: string | null } | null;
        return row ? { kind: row.kind, version: row.version, value: JSON.parse(row.data) as unknown, at: Date.parse(row.updated_at), ...(row.owners_json === null ? {} : { owners: JSON.parse(row.owners_json) as string[] }) } : null;
      },
      set(key, entry) {
        database.query(`INSERT INTO github_mirror(key, kind, version, data, updated_at, owners_json) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, version = excluded.version, data = excluded.data, updated_at = excluded.updated_at, owners_json = excluded.owners_json`)
          .run(key, entry.kind, entry.version, JSON.stringify(entry.value), new Date(entry.at).toISOString(), entry.owners ? JSON.stringify(entry.owners) : null);
      },
      delete(key) {
        database.query("DELETE FROM github_mirror WHERE key = ?").run(key);
      },
      keys(prefix) {
        // Keys are compared on their first characters: the primary key index serves the range.
        const rows = database.query("SELECT key FROM github_mirror WHERE key >= ? AND key < ?").all(prefix, `${prefix}\uffff`) as Array<{ key: string }>;
        return rows.map((row) => row.key);
      },
    };
  }

  /**
   * Keys of cached GitHub reads last written before `before` whose every owner is finished work, in key order, at most
   * `limit`. An owner comes from the key (`issues/<n>…`, `pulls/<n>…`) and from recorded provenance; a row with no
   * provable owner, an owner Conveyor does not know or one it cannot read is never listed. An issue is finished when
   * GitHub says closed and it has no open pull request and no open question; a pull request when it is merged or
   * closed and its issue is finished. Reads only keys and provenance, never the stored data.
   */
  #expiredGithubMirrorKeys(before: string, limit: number): string[] {
    const db = this.#database;
    const repositories = new Map<string, string>();
    for (const row of db.query("SELECT id, address FROM repositories").all() as Array<{ id: string; address: string }>) repositories.set(row.address.toLowerCase(), row.id);
    const finishedIssue = new Map<string, boolean>();
    for (const row of db.query(`SELECT i.repository_id AS repo, i.source_number AS number, i.source_state = 'closed'
        AND NOT EXISTS (SELECT 1 FROM pull_requests p JOIN enrollments e ON e.id = p.enrollment_id WHERE e.issue_id = i.id AND p.state = 'open')
        AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.issue_id = i.id AND q.status = 'open') AS finished FROM issues i`).all() as Array<{ repo: string; number: number; finished: number }>) {
      finishedIssue.set(`${row.repo}#${row.number}`, row.finished === 1);
    }
    // A pull request is finished only when every enrollment row of that number is, and its issue is.
    const finishedChange = new Map<string, boolean>();
    for (const row of db.query(`SELECT i.repository_id AS repo, p.source_number AS number, p.state AS state, i.source_number AS issue FROM pull_requests p
        JOIN enrollments e ON e.id = p.enrollment_id JOIN issues i ON i.id = e.issue_id`).all() as Array<{ repo: string; number: number; state: string; issue: number }>) {
      const id = `${row.repo}!${row.number}`;
      const done = (row.state === "merged" || row.state === "closed") && finishedIssue.get(`${row.repo}#${row.issue}`) === true;
      finishedChange.set(id, (finishedChange.get(id) ?? true) && done);
    }
    const keys: string[] = [];
    const rows = db.query("SELECT key, owners_json FROM github_mirror WHERE updated_at < ? ORDER BY key").iterate(before) as Iterable<{ key: string; owners_json: string | null }>;
    for (const row of rows) {
      const owners = mirrorRowOwners(row.key, row.owners_json);
      if (owners === null) continue;
      // Provenance names work in the repository the key belongs to; a key without one cannot be attributed.
      const repo = repositoryOfKey(row.key, repositories);
      if (repo === undefined) continue;
      if (!owners.every((owner) => ownerFinished(owner, repo, finishedIssue, finishedChange))) continue;
      keys.push(row.key);
      if (keys.length >= limit) break;
    }
    return keys;
  }

  /** How many cached GitHub reads retention would delete now: last written before `before` and owned only by finished work. */
  countGithubMirrorBefore(before: string): number {
    return this.#expiredGithubMirrorKeys(before, Number.POSITIVE_INFINITY).length;
  }

  /** Deletes at most `limit` of them (see countGithubMirrorBefore) in one committed transaction; returns how many. */
  pruneGithubMirrorBatch(before: string, limit = SOURCE_EVENT_PRUNE_BATCH): number {
    const bounded = Math.min(Math.max(1, Math.floor(limit)), SOURCE_EVENT_PRUNE_BATCH);
    return this.#database.transaction(() => {
      const keys = this.#expiredGithubMirrorKeys(before, bounded);
      const remove = this.#database.query("DELETE FROM github_mirror WHERE key = ? AND updated_at < ?");
      let deleted = 0;
      for (const key of keys) deleted += remove.run(key, before).changes;
      return deleted;
    })();
  }

  /**
   * Webhook deliveries retention may delete: received before `before`, and either not about an item of Conveyor's
   * or about one that is finished (closed, done or unlisted) with no open pull request and no open question.
   */
  static readonly #EXPIRED_SOURCE_EVENTS = `received_at < ? AND NOT EXISTS (
    SELECT 1 FROM issues i
    WHERE i.repository_id = source_events.repository_id AND i.source_number = source_events.item_number
      AND (NOT (i.source_state = 'closed' OR i.projected_state IN ('done', 'unlisted'))
        OR EXISTS (SELECT 1 FROM pull_requests p JOIN enrollments e ON e.id = p.enrollment_id WHERE e.issue_id = i.id AND p.state = 'open')
        OR EXISTS (SELECT 1 FROM questions q WHERE q.issue_id = i.id AND q.status = 'open')))`;

  /** How many stored webhook deliveries retention would delete now: received before `before`. */
  countSourceEventsBefore(before: string): number {
    return (this.#database.query(`SELECT COUNT(*) AS count FROM source_events WHERE ${ConveyorStore.#EXPIRED_SOURCE_EVENTS}`).get(before) as { count: number }).count;
  }

  /**
   * Deletes at most `limit` expired stored webhook deliveries (see countSourceEventsBefore) in one committed statement,
   * judging eligibility against the durable state at that moment; returns how many it deleted.
   */
  pruneSourceEventsBatch(before: string, limit = SOURCE_EVENT_PRUNE_BATCH): number {
    const bounded = Math.min(Math.max(1, Math.floor(limit)), SOURCE_EVENT_PRUNE_BATCH);
    return this.#database
      .query(`DELETE FROM source_events WHERE id IN (SELECT id FROM source_events WHERE ${ConveyorStore.#EXPIRED_SOURCE_EVENTS} ORDER BY id LIMIT ?)`)
      .run(before, bounded).changes;
  }

  /** Whether a webhook delivery with this id was stored. */
  hasSourceEvent(source: string, deliveryId: string): boolean {
    return this.#database.query("SELECT 1 FROM source_events WHERE source = ? AND delivery_id = ?").get(source, deliveryId) !== null;
  }

  beginSourceMutation(input: {
    idempotencyKey: string;
    source: string;
    operation: string;
    request: unknown;
  }): SourceMutation {
    const existing = this.getSourceMutationByKey(input.idempotencyKey);
    if (existing) return existing;
    const id = randomUUID();
    const timestamp = now();
    this.#database.transaction(() => {
      this.#database
        .query(
          `INSERT INTO source_mutations(
             id, idempotency_key, source, operation, status, request_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          input.idempotencyKey,
          input.source,
          input.operation,
          json(input.request),
          timestamp,
          timestamp,
        );
      this.#events.append("source.mutationStarted", { mutationId: id, operation: input.operation });
    })();
    return this.getSourceMutation(id)!;
  }

  completeSourceMutation(id: string, response: unknown): void {
    this.#database.transaction(() => {
      const row = this.#database
        .query(
          `UPDATE source_mutations
           SET status = 'succeeded', response_json = ?, error = NULL, updated_at = ?
           WHERE id = ? RETURNING operation`,
        )
        .get(json(response), now(), id) as { operation: string } | null;
      if (row) this.#events.append("source.mutationCompleted", { mutationId: id, operation: row.operation });
    })();
  }

  failSourceMutation(id: string, error: string): void {
    this.#database.transaction(() => {
      const row = this.#database
        .query(
          `UPDATE source_mutations
           SET status = 'failed', error = ?, updated_at = ? WHERE id = ? RETURNING operation`,
        )
        .get(error, now(), id) as { operation: string } | null;
      if (row) this.#events.append("source.mutationFailed", { mutationId: id, operation: row.operation });
    })();
  }

  getSourceMutation(id: string): SourceMutation | null {
    const row = this.#database
      .query("SELECT * FROM source_mutations WHERE id = ?")
      .get(id) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapSourceMutation(row) : null;
  }

  getSourceMutationByKey(key: string): SourceMutation | null {
    const row = this.#database
      .query("SELECT * FROM source_mutations WHERE idempotency_key = ?")
      .get(key) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapSourceMutation(row) : null;
  }

  /** Returns the newest mutation in a family of durable external operations. */
  getLatestSourceMutationByKeyPrefix(prefix: string): SourceMutation | null {
    // A key range, so the unique index on the key serves it (a LIKE cannot use it).
    const row = this.#database
      .query(
        `SELECT * FROM source_mutations
         WHERE idempotency_key >= ? AND idempotency_key < ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(prefix, `${prefix}\u{10FFFF}`) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapSourceMutation(row) : null;
  }

  /** Source mutations under a key prefix that have not succeeded. A key range, so the unique key index serves it. */
  listUnfinishedSourceMutationsByKeyPrefix(prefix: string): SourceMutation[] {
    const rows = this.#database
      .query(
        `SELECT * FROM source_mutations
         WHERE idempotency_key >= ? AND idempotency_key < ? AND status <> 'succeeded'
         ORDER BY idempotency_key`,
      )
      .all(prefix, `${prefix}\u{10FFFF}`) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapSourceMutation(row));
  }

  private mapSourceMutation(row: Record<string, SQLQueryBindings>): SourceMutation {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      source: String(row.source),
      operation: String(row.operation),
      status: String(row.status),
      request: parseJson(String(row.request_json)),
      response:
        row.response_json === null ? null : parseJson(String(row.response_json)),
      error: row.error === null ? null : String(row.error),
    };
  }

  createRun(run: RunRecordInput): void {
    this.#database.transaction(() => {
      this.#database
        .query(
          `INSERT INTO runs(
             id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, heartbeat_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.issueId,
          run.stageId,
          run.attempt,
          run.kind,
          run.status,
          run.configHash,
          run.startedAt,
          run.startedAt,
        );
      this.#events.append("run.started", { runId: run.id, kind: run.kind, stage: run.stageId }, { issueId: run.issueId });
    })();
  }

  recoverInterruptedExecutions(configHash: string): { runs: number; stages: number; recoveredStages: Array<{ issueId: string; stageId: string }> } {
    return this.#database.transaction(() => {
      const timestamp = now();
      const interruptedRuns = this.#database
        .query("SELECT id, issue_id, started_at FROM runs WHERE status = 'running'")
        .all() as Array<{ id: string; issue_id: string | null; started_at: string }>;
      const result = {
        reason: "Conveyor restarted before this run completed.",
      };
      for (const run of interruptedRuns) {
        const startedAt = Date.parse(run.started_at);
        const durationMs = Number.isFinite(startedAt)
          ? Math.max(0, Date.parse(timestamp) - startedAt)
          : 0;
        this.#database
          .query(
            `UPDATE runs SET status = 'interrupted', finished_at = ?, heartbeat_at = ?,
               exit_code = NULL, result_json = ? WHERE id = ?`,
          )
          .run(timestamp, timestamp, json(result), run.id);
        this.#database
          .query(
            `INSERT INTO usage_cost_entries(
               id, run_id, input_tokens, output_tokens, cached_tokens, amount,
               currency, source, duration_ms, created_at, output_exact
             ) VALUES (?, ?, 0, 0, 0, 0, 'USD', 'unavailable', ?, ?, 0)`,
          )
          .run(randomUUID(), run.id, durationMs, timestamp);
        this.#events.append("run.finished", { runId: run.id, status: "interrupted" }, { issueId: run.issue_id });
      }
      this.#stepExecutions.interruptUnfinished();

      const interruptedStages = (this.#database
        .query(
          `SELECT s.issue_id, s.stage_id, s.feedback_cycle, i.projected_stage
           FROM stage_states s LEFT JOIN issues i ON i.id = s.issue_id
           WHERE s.status IN ('running', 'error', 'interrupted')`,
        )
        .all() as Array<{ issue_id: string; stage_id: string; feedback_cycle: number; projected_stage: string | null }>)
        // An executor aborted by a move to another stage may have recorded its old stage after
        // the move. The item's projected stage is where it resumes, as in releaseFencedStageExecution.
        .map((stage) => ({ ...stage, resume_stage: stage.projected_stage ?? stage.stage_id }));
      // 'error' stages were waiting on an in-memory retry timer and 'interrupted' stages were
      // deliberately stopped during shutdown; neither has a live process after restart.
      for (const stage of interruptedStages) {
        this.#database
          .query(
            `UPDATE stage_states SET stage_id = ?, status = 'ready', config_hash = ?, updated_at = ?
             WHERE issue_id = ?`,
          )
          .run(stage.resume_stage, configHash, timestamp, stage.issue_id);
        if (stage.resume_stage !== stage.stage_id) this.#executions.onStageChange(stage.issue_id);
        this.#events.append("stage.stateChanged", { stageId: stage.resume_stage, status: "ready", feedbackCycle: stage.feedback_cycle }, { issueId: stage.issue_id });
      }
      return {
        runs: interruptedRuns.length,
        stages: interruptedStages.length,
        recoveredStages: interruptedStages.map((stage) => ({ issueId: stage.issue_id, stageId: stage.resume_stage })),
      };
    })();
  }

  nextRunAttempt(issueId: string, stageId: string, kind: string): number {
    const row = this.#database
      .query(
        `SELECT COALESCE(MAX(attempt), 0) + 1 AS attempt FROM runs
         WHERE issue_id = ? AND stage_id = ? AND kind = ?`,
      )
      .get(issueId, stageId, kind) as { attempt: number };
    return Number(row.attempt);
  }

  finishRun(
    runId: string,
    finish: {
      status: string;
      exitCode: number | null;
      result: unknown;
      sessionId: string | null;
      /** Allows deterministic imports to preserve their original completion time. */
      finishedAt?: string;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        amount: number;
        currency: string;
        source: string;
        durationMs: number;
        /** False when the output count is partial; absent means exact. */
        outputExact?: boolean;
      };
    },
  ): void {
    this.#database.transaction(() => {
      const timestamp = finish.finishedAt ?? now();
      const updated = this.#database
        .query(
          `UPDATE runs SET status = ?, session_id = ?, finished_at = ?,
             heartbeat_at = ?, exit_code = ?, result_json = ?
           WHERE id = ?`,
        )
        .run(
          finish.status,
          finish.sessionId,
          timestamp,
          timestamp,
          finish.exitCode,
          json(finish.result),
          runId,
        );
      if (updated.changes !== 1) throw new Error(`unknown run: ${runId}`);
      this.#runProgress.forget(runId);
      const owner = this.#database.query("SELECT issue_id FROM runs WHERE id = ?").get(runId) as { issue_id: string | null } | null;
      this.#events.append("run.finished", { runId, status: finish.status }, { issueId: owner?.issue_id ?? null });
      this.#database
        .query(
          `INSERT INTO usage_cost_entries(
             id, run_id, input_tokens, output_tokens, cached_tokens, amount,
             currency, source, duration_ms, created_at, output_exact
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          runId,
          finish.usage.inputTokens,
          finish.usage.outputTokens,
          finish.usage.cachedTokens,
          finish.usage.amount,
          finish.usage.currency,
          finish.usage.source,
          finish.usage.durationMs,
          timestamp,
          finish.usage.outputExact === false ? 0 : 1,
        );
    })();
  }

  getRun(runId: string): StoredRun | null {
    const row = this.#database
      .query("SELECT * FROM runs WHERE id = ?")
      .get(runId) as Record<string, SQLQueryBindings> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      issueId: row.issue_id === null ? null : String(row.issue_id),
      stageId: String(row.stage_id),
      attempt: Number(row.attempt),
      kind: String(row.kind),
      status: String(row.status),
      sessionId: row.session_id === null ? null : String(row.session_id),
      result: row.result_json === null ? null : parseJson(String(row.result_json)),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
    };
  }

  /** Records the first unreclaimed terminal home for a run and returns whether it needs a warning. */
  recordTerminalHomeReclamationFailure(runId: string): boolean {
    return this.#database
      .query("INSERT OR IGNORE INTO terminal_home_reclamation_failures(run_id, reported_at) VALUES (?, ?)")
      .run(runId, now()).changes > 0;
  }

  /** Clears the one-time warning receipt after a home is reclaimed or disappears. */
  clearTerminalHomeReclamationFailure(runId: string): void {
    this.#database.query("DELETE FROM terminal_home_reclamation_failures WHERE run_id = ?").run(runId);
  }

  /** Runs of a kind in a stage, newest first. */
  listRunsForStage(issueId: string, stageId: string, kind: string): StoredRun[] {
    const rows = this.#database
      .query("SELECT id FROM runs WHERE issue_id = ? AND stage_id = ? AND kind = ? ORDER BY started_at DESC, rowid DESC")
      .all(issueId, stageId, kind) as Array<{ id: string }>;
    return rows.map((row) => this.getRun(row.id)!);
  }

  /** Runs of a kind that logged an `execution` event with this key, newest first. */
  listRunsForExecution(issueId: string, stageId: string, kind: string, executionKey: string): StoredRun[] {
    const rows = this.#database
      .query(
        `SELECT r.id FROM runs r
         WHERE r.issue_id = ? AND r.stage_id = ? AND r.kind = ?
           AND EXISTS (
             SELECT 1 FROM run_events e
             WHERE e.run_id = r.id AND e.type = 'execution'
               AND json_extract(e.payload_json, '$.idempotencyKey') = ?
           )
         ORDER BY r.started_at DESC, r.rowid DESC`,
      )
      .all(issueId, stageId, kind, executionKey) as Array<{ id: string }>;
    return rows.map((row) => this.getRun(row.id)!);
  }

  /** Running step runs; an Operator (`steering`) run is not a step of the item it names, so it holds no permit and is not its current step. */
  listActiveIssueRuns(): ActiveIssueRun[] {
    const rows = this.#database
      .query(
        `SELECT * FROM (
           SELECT r.id, r.issue_id, r.stage_id, r.kind, r.started_at,
             i.repository_id, i.source_number, i.title
           FROM runs r JOIN issues i ON i.id = r.issue_id
           WHERE r.status = 'running' AND r.kind <> 'steering'
           UNION ALL
           SELECT 'orchestration:' || s.issue_id || ':' || s.stage_id AS id,
             s.issue_id, s.stage_id, 'orchestration' AS kind,
             s.updated_at AS started_at, i.repository_id, i.source_number, i.title
           FROM stage_states s JOIN issues i ON i.id = s.issue_id
           WHERE s.status = 'running'
             AND NOT EXISTS (
               SELECT 1 FROM runs r
               WHERE r.issue_id = s.issue_id AND r.status = 'running' AND r.kind <> 'steering'
             )
         ) ORDER BY started_at, id`,
      )
      .all() as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => ({
      id: String(row.id),
      issueId: String(row.issue_id),
      repository: String(row.repository_id),
      issueNumber: Number(row.source_number),
      issueTitle: String(row.title),
      stageId: String(row.stage_id),
      kind: String(row.kind),
      startedAt: String(row.started_at),
    }));
  }

  listIssueRuns(issueId: string): StoredRun[] {
    const rows = this.#database
      .query(
        `SELECT * FROM runs WHERE issue_id = ?
         ORDER BY started_at DESC, id DESC`,
      )
      .all(issueId) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => ({
      id: String(row.id),
      issueId: String(row.issue_id),
      stageId: String(row.stage_id),
      attempt: Number(row.attempt),
      kind: String(row.kind),
      status: String(row.status),
      sessionId: row.session_id === null ? null : String(row.session_id),
      result: row.result_json === null ? null : parseJson(String(row.result_json)),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
    }));
  }

  /**
   * One page of an item's activity, the newest first: its runs and its script steps together. `before` is the id the
   * previous page ended with.
   */
  listIssueActivityPage(
    issueId: string,
    options: { before?: string | undefined; limit: number },
  ): { entries: ActivityEntry[]; nextBefore: string | null } {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 20) {
      throw new Error("issue activity page limit must be between 1 and 20");
    }
    const all = `SELECT id, started_at, 'run' AS type FROM runs WHERE issue_id = ?1
      UNION ALL SELECT id, started_at, 'script' AS type FROM step_executions WHERE item_id = ?1 AND kind = 'script'`;
    let cursor: { started_at: string; id: string } | null = null;
    if (options.before) {
      cursor = this.#database.query(`SELECT started_at, id FROM (${all}) WHERE id = ?2`).get(issueId, options.before) as { started_at: string; id: string } | null;
      if (!cursor) return { entries: [], nextBefore: null };
    }
    const rows = (cursor
      ? this.#database.query(`SELECT * FROM (${all}) WHERE started_at < ?2 OR (started_at = ?2 AND id < ?3) ORDER BY started_at DESC, id DESC LIMIT ?4`)
        .all(issueId, cursor.started_at, cursor.id, options.limit + 1)
      : this.#database.query(`SELECT * FROM (${all}) ORDER BY started_at DESC, id DESC LIMIT ?2`).all(issueId, options.limit + 1)) as Array<{ id: string; type: "run" | "script" }>;
    const page = rows.slice(0, options.limit);
    const entries = page.flatMap((row): ActivityEntry[] => {
      if (row.type === "script") {
        const execution = this.#stepExecutions.get(row.id);
        return execution ? [{ run: null, execution }] : [];
      }
      const run = this.getRun(row.id);
      return run ? [{ run, execution: this.#stepExecutions.ofRun(row.id) }] : [];
    });
    return { entries, nextBefore: rows.length > options.limit ? page.at(-1)?.id ?? null : null };
  }

  listIssueRunsPage(
    issueId: string,
    options: { before?: string | undefined; limit: number },
  ): { runs: StoredRun[]; nextBefore: string | null } {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 20) {
      throw new Error("issue run page limit must be between 1 and 20");
    }
    let rows: Array<Record<string, SQLQueryBindings>>;
    if (options.before) {
      const cursor = this.#database
        .query("SELECT started_at, id FROM runs WHERE id = ? AND issue_id = ?")
        .get(options.before, issueId) as { started_at: string; id: string } | null;
      if (!cursor) return { runs: [], nextBefore: null };
      rows = this.#database
        .query(
          `SELECT * FROM runs WHERE issue_id = ?
           AND (started_at < ? OR (started_at = ? AND id < ?))
           ORDER BY started_at DESC, id DESC LIMIT ?`,
        )
        .all(issueId, cursor.started_at, cursor.started_at, cursor.id, options.limit + 1) as Array<Record<string, SQLQueryBindings>>;
    } else {
      rows = this.#database
        .query(
          `SELECT * FROM runs WHERE issue_id = ?
           ORDER BY started_at DESC, id DESC LIMIT ?`,
        )
        .all(issueId, options.limit + 1) as Array<Record<string, SQLQueryBindings>>;
    }
    const hasMore = rows.length > options.limit;
    const page = rows.slice(0, options.limit);
    const runs = page.map((row) => ({
      id: String(row.id),
      issueId: String(row.issue_id),
      stageId: String(row.stage_id),
      attempt: Number(row.attempt),
      kind: String(row.kind),
      status: String(row.status),
      sessionId: row.session_id === null ? null : String(row.session_id),
      result: row.result_json === null ? null : parseJson(String(row.result_json)),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
    }));
    return {
      runs,
      nextBefore: hasMore ? (runs.at(-1)?.id ?? null) : null,
    };
  }

  listRunsByKind(kind: string, limit = 10): Array<{
    id: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
  }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("run list limit must be between 1 and 100");
    }
    const rows = this.#database
      .query(
        `SELECT id, status, started_at, finished_at FROM runs
         WHERE kind = ? ORDER BY started_at DESC, id DESC LIMIT ?`,
      )
      .all(kind, limit) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => ({
      id: String(row.id),
      status: String(row.status),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
    }));
  }

  /**
   * Stores an indicator for an item. A record for another head than the stored one replaces it only
   * when `replaceHead` says the head is the change's current one; otherwise it is stale and ignored.
   * `changed_at` (and with it the dashboard revision) moves only when what is shown changes, not
   * on every repeated observation.
   */
  saveIndicator(issueId: string, headSha: string, indicator: Indicator, replaceHead: boolean): boolean {
    const body = JSON.stringify({ entries: indicator.entries, reference: indicator.reference });
    return this.#database.transaction(() => {
      const existing = this.#database
        .query("SELECT head_sha, state, detail, progress, url, body_json, changed_at FROM item_indicators WHERE issue_id = ? AND indicator_id = ?")
        .get(issueId, indicator.id) as Record<string, string | null> | null;
      if (existing && existing.head_sha !== headSha && !replaceHead) return false;
      const same = existing !== null && existing.head_sha === headSha && existing.state === indicator.state &&
        existing.detail === indicator.detail && existing.progress === indicator.progress &&
        existing.url === indicator.url && existing.body_json === body;
      const changedAt = same ? String(existing.changed_at) : now();
      this.#database
        .query(
          `INSERT INTO item_indicators(issue_id, indicator_id, head_sha, label, state, detail, progress, url, observed_at, body_json, changed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(issue_id, indicator_id) DO UPDATE SET head_sha = excluded.head_sha, label = excluded.label,
             state = excluded.state, detail = excluded.detail, progress = excluded.progress, url = excluded.url,
             observed_at = excluded.observed_at, body_json = excluded.body_json, changed_at = excluded.changed_at`,
        )
        .run(issueId, indicator.id, headSha, indicator.label, indicator.state, indicator.detail, indicator.progress, indicator.url, indicator.observedAt, body, changedAt);
      if (!same) this.#events.append("indicator.changed", { indicatorId: indicator.id, state: indicator.state, progress: indicator.progress, headSha }, { issueId });
      return true;
    })();
  }

  listIndicators(issueId?: string): Array<StoredIndicator & { issueId: string }> {
    const rows = this.#database
      .query(`SELECT * FROM item_indicators ${issueId ? "WHERE issue_id = ?" : ""} ORDER BY issue_id, indicator_id`)
      .all(...(issueId ? [issueId] : [])) as Array<Record<string, string | null>>;
    return rows.map((row) => {
      const body = JSON.parse(String(row.body_json)) as Pick<Indicator, "entries" | "reference">;
      return {
        issueId: String(row.issue_id), id: String(row.indicator_id), headSha: String(row.head_sha), label: String(row.label),
        state: String(row.state) as Indicator["state"], detail: String(row.detail), progress: String(row.progress),
        url: row.url === null ? null : String(row.url), observedAt: String(row.observed_at), changedAt: String(row.changed_at),
        entries: body.entries, reference: body.reference,
      };
    });
  }

  clearIndicator(issueId: string, indicatorId: string): void {
    this.#database.transaction(() => {
      const removed = this.#database.query("DELETE FROM item_indicators WHERE issue_id = ? AND indicator_id = ?").run(issueId, indicatorId);
      if (removed.changes > 0) this.#events.append("indicator.cleared", { indicatorId }, { issueId });
    })();
  }

  dashboardRevision(): string {
    const rows = this.#database
      .query(
        `SELECT 'issues' AS source, COUNT(*) AS count, COALESCE(MAX(updated_at), '') AS updated FROM issues
         UNION ALL
         SELECT 'stages', COUNT(*), COALESCE(MAX(updated_at), '') FROM stage_states
         UNION ALL
         SELECT 'promotions', COUNT(*), COALESCE(MAX(seq), '') FROM item_promotions
         UNION ALL
         SELECT 'runs', COUNT(*), COALESCE(MAX(COALESCE(finished_at, started_at)), '') FROM runs
         UNION ALL
         SELECT 'questions', COUNT(*), COALESCE(MAX(COALESCE(answered_at, created_at)), '') FROM questions
         UNION ALL
         SELECT 'todos', COUNT(*), COALESCE(MAX(updated_at), '') FROM item_todos
         UNION ALL
         SELECT 'todo-rounds', COUNT(*), COALESCE(MAX(seq), '') FROM item_todo_rounds
         UNION ALL
         SELECT 'notes', COUNT(*), COALESCE(MAX(seq), '') FROM item_notes
         UNION ALL
         SELECT 'indicators', COUNT(*), COALESCE(MAX(changed_at), '') FROM item_indicators
         UNION ALL
         SELECT 'criterion-approvals', COUNT(*), COALESCE((
           SELECT group_concat(json_object(
             'issueId', issue_id,
             'criterionId', criterion_id,
             'reviewer', reviewer,
             'headSha', head_sha,
             'checkedAt', checked_at,
             'textHash', text_hash
           ), '|')
           FROM (SELECT * FROM criterion_approvals ORDER BY issue_id, criterion_id)
         ), '') FROM criterion_approvals
         UNION ALL
         SELECT 'criterion-evidence', COUNT(*), COALESCE((
           SELECT group_concat(json_object(
             'issueId', issue_id,
             'criterionId', criterion_id,
             'manual', manual,
             'recordedHead', recorded_head_sha,
             'sourceLinkHead', source_link_head_sha,
             'recordedAt', recorded_at
           ), '|')
           FROM (SELECT * FROM criterion_test_evidence ORDER BY issue_id, criterion_id)
         ), '') FROM criterion_test_evidence
         UNION ALL
         SELECT 'criterion-evidence-tests', COUNT(*), COALESCE((
           SELECT group_concat(json_object(
             'issueId', issue_id,
             'criterionId', criterion_id,
             'ordinal', ordinal,
             'name', name,
             'file', file,
             'line', line,
             'description', description
           ), '|')
           FROM (SELECT * FROM criterion_test_evidence_tests ORDER BY issue_id, criterion_id, ordinal)
         ), '') FROM criterion_test_evidence_tests`,
      )
      .all() as Array<Record<string, SQLQueryBindings>>;
    return rows
      .map((row) => `${String(row.source)}:${Number(row.count)}:${String(row.updated)}`)
      .join("|");
  }

  latestRunSummary(issueId: string): {
    id: string;
    status: string;
    durationMs: number | null;
    inputTokens: number;
    outputTokens: number;
    amount: number | null;
    costSource: string | null;
  } | null {
    const row = this.#database
      .query(
        `SELECT r.id, r.status, u.duration_ms, u.input_tokens, u.output_tokens,
           u.amount, u.source AS cost_source
         FROM runs r
         LEFT JOIN usage_cost_entries u ON u.run_id = r.id
         WHERE r.issue_id = ? AND r.kind <> 'steering'
         ORDER BY r.started_at DESC, r.id DESC LIMIT 1`,
      )
      .get(issueId) as Record<string, SQLQueryBindings> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      status: String(row.status),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      inputTokens: row.input_tokens === null ? 0 : Number(row.input_tokens),
      outputTokens: row.output_tokens === null ? 0 : Number(row.output_tokens),
      amount: row.amount === null ? null : Number(row.amount),
      costSource: row.cost_source === null ? null : String(row.cost_source),
    };
  }

  costSummary(filters: { issueId?: string; stageId?: string } = {}): CostSummary {
    const conditions: string[] = [];
    const bindings: string[] = [];
    if (filters.issueId) {
      conditions.push("r.issue_id = ?");
      bindings.push(filters.issueId);
    }
    if (filters.stageId) {
      conditions.push("r.stage_id = ?");
      bindings.push(filters.stageId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const row = this.#database
      .query(
        `SELECT COUNT(*) AS runs, COALESCE(SUM(amount), 0) AS amount,
           COALESCE(SUM(duration_ms), 0) AS duration_ms,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
           COALESCE(SUM(CASE WHEN source = 'unavailable' THEN 1 ELSE 0 END), 0) AS unavailable_runs,
           COALESCE(SUM(CASE WHEN output_exact = 0 THEN 1 ELSE 0 END), 0) AS inexact_output_runs
         FROM usage_cost_entries u JOIN runs r ON r.id = u.run_id ${where}`,
      )
      .get(...bindings) as Record<string, SQLQueryBindings>;
    return {
      runs: Number(row.runs),
      amount: Number(row.amount),
      currency: "USD",
      durationMs: Number(row.duration_ms),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      cachedTokens: Number(row.cached_tokens),
      unavailableRuns: Number(row.unavailable_runs),
      inexactOutputRuns: Number(row.inexact_output_runs),
    };
  }

  /** Returns every stage's usage in one query, for board column summaries or, given an item, for that item's stages. */
  costSummaryByStage(filters: { issueId?: string } = {}): Map<string, CostSummary> {
    const where = filters.issueId ? "WHERE r.issue_id = ?" : "";
    const rows = this.#database
      .query(
        `SELECT r.stage_id,
           COUNT(*) AS runs, COALESCE(SUM(amount), 0) AS amount,
           COALESCE(SUM(duration_ms), 0) AS duration_ms,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
           COALESCE(SUM(CASE WHEN source = 'unavailable' THEN 1 ELSE 0 END), 0) AS unavailable_runs,
           COALESCE(SUM(CASE WHEN output_exact = 0 THEN 1 ELSE 0 END), 0) AS inexact_output_runs
         FROM usage_cost_entries u JOIN runs r ON r.id = u.run_id ${where}
         GROUP BY r.stage_id`,
      )
      .all(...(filters.issueId ? [filters.issueId] : [])) as Array<Record<string, SQLQueryBindings>>;
    return new Map(rows.map((row) => [String(row.stage_id), {
      runs: Number(row.runs),
      amount: Number(row.amount),
      currency: "USD",
      durationMs: Number(row.duration_ms),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      cachedTokens: Number(row.cached_tokens),
      unavailableRuns: Number(row.unavailable_runs),
      inexactOutputRuns: Number(row.inexact_output_runs),
    }]));
  }

  moveQueueIssue(issueId: string, direction: "up" | "down"): void {
    this.#database.transaction(() => {
      const issues = this.#database
        .query(
          `SELECT id, queue_rank FROM issues
           WHERE parent_id IS NULL AND queue_rank IS NOT NULL
           ORDER BY queue_rank, id`,
        )
        .all() as Array<{ id: string; queue_rank: number }>;
      const index = issues.findIndex((issue) => issue.id === issueId);
      if (index < 0) throw new Error("only queued top-level issues can be reordered");
      const otherIndex = direction === "up" ? index - 1 : index + 1;
      const current = issues[index];
      const other = issues[otherIndex];
      if (!current || !other) return;
      const timestamp = now();
      this.#database
        .query("UPDATE issues SET queue_rank = ?, updated_at = ? WHERE id = ?")
        .run(other.queue_rank, timestamp, current.id);
      this.#database
        .query("UPDATE issues SET queue_rank = ?, updated_at = ? WHERE id = ?")
        .run(current.queue_rank, timestamp, other.id);
      this.#events.append("item.queueChanged", { rank: other.queue_rank }, { issueId: current.id });
      this.#events.append("item.queueChanged", { rank: current.queue_rank }, { issueId: other.id });
    })();
  }

  /**
   * Place a queued top-level issue immediately before another one, or last when
   * `beforeIssueId` is null. Ranks are fractional, so only the moved issue is
   * rewritten; the queue is renumbered when neighbouring ranks get too close.
   */
  moveQueueIssueBefore(issueId: string, beforeIssueId: string | null): void {
    this.#database.transaction(() => {
      const load = () => this.#database
        .query(
          `SELECT id, queue_rank FROM issues
           WHERE parent_id IS NULL AND queue_rank IS NOT NULL
           ORDER BY queue_rank, id`,
        )
        .all() as Array<{ id: string; queue_rank: number }>;
      let issues = load();
      if (!issues.some((issue) => issue.id === issueId)) {
        throw new Error("only queued top-level issues can be reordered");
      }
      if (beforeIssueId === issueId) return;
      if (beforeIssueId !== null && !issues.some((issue) => issue.id === beforeIssueId)) {
        throw new Error("the target position is not a queued top-level issue");
      }
      const target = () => {
        const others = issues.filter((issue) => issue.id !== issueId);
        if (beforeIssueId === null) return (others.at(-1)?.queue_rank ?? 0) + 1;
        const index = others.findIndex((issue) => issue.id === beforeIssueId);
        const next = others[index]!.queue_rank;
        const previous = others[index - 1]?.queue_rank;
        return previous === undefined ? next - 1 : (previous + next) / 2;
      };
      let rank = target();
      const neighbours = issues.filter((issue) => issue.id !== issueId).map((issue) => issue.queue_rank);
      if (neighbours.some((value) => Math.abs(value - rank) < 1e-6)) {
        const renumber = this.#database.query("UPDATE issues SET queue_rank = ? WHERE id = ?");
        issues.forEach((issue, index) => renumber.run(index + 1, issue.id));
        issues = load();
        rank = target();
      }
      this.#database
        .query("UPDATE issues SET queue_rank = ?, updated_at = ? WHERE id = ?")
        .run(rank, now(), issueId);
      this.#events.append("item.queueChanged", { rank }, { issueId });
    })();
  }

  openQuestion(input: {
    issueId: string;
    runId: string | null;
    prompt: string;
    reason: string;
    options: unknown[];
    minSelections?: number;
    maxSelections?: number;
    allowFreeText?: boolean;
  }): StoredQuestion {
    return this.#database.transaction(() => {
      const existing = this.#database
        .query("SELECT id FROM questions WHERE issue_id = ? AND status = 'open'")
        .get(input.issueId) as { id: string } | null;
      if (existing) return this.getQuestion(existing.id)!;
      const id = randomUUID();
      this.#database
        .query(
          `INSERT INTO questions(
             id, issue_id, run_id, prompt, reason, options_json,
             min_selections, max_selections, allow_free_text, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        )
        .run(
          id,
          input.issueId,
          input.runId,
          input.prompt,
          input.reason,
          json(input.options),
          input.minSelections ?? 1,
          input.maxSelections ?? 1,
          input.allowFreeText ? 1 : 0,
          now(),
        );
      this.recordPushEvent({ id: `question:${id}`, category: "questions", target: input.issueId });
      this.#events.append("question.asked", { questionId: id }, { issueId: input.issueId });
      return this.getQuestion(id)!;
    })();
  }

  answerQuestion(questionId: string, source: string, answer: unknown): void {
    this.#database.transaction(() => {
      const question = this.getQuestion(questionId);
      if (!question) throw new Error(`unknown question: ${questionId}`);
      if (question.status !== "open") throw new Error("question is no longer open");
      const timestamp = now();
      this.#database
        .query(
          `INSERT INTO answers(id, question_id, source, answer_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), questionId, source, json(answer), timestamp);
      this.#database
        .query("UPDATE questions SET status = 'answered', answered_at = ? WHERE id = ?")
        .run(timestamp, questionId);
      this.#events.append("answer.recorded", { questionId }, { issueId: question.issueId });
    })();
  }

  /** Record the answer before its source mirror succeeds, keeping the question retryable. */
  recordQuestionAnswer(questionId: string, source: string, answer: unknown): void {
    this.#database.transaction(() => {
      const question = this.getQuestion(questionId);
      if (!question) throw new Error(`unknown question: ${questionId}`);
      if (question.status !== "open") throw new Error("question is no longer open");
      if (question.answer !== null) return;
      this.#database
        .query(`INSERT INTO answers(id, question_id, source, answer_json, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(randomUUID(), questionId, source, json(answer), now());
    })();
  }

  /**
   * Saves an accepted answer and the durable context an agent needs after a restart.
   * A question can contribute one answer message, so retrying an answer saved before a
   * source-label failure completes the missing message without duplicating it.
   */
  recordQuestionAnswerWithConversation(input: {
    questionId: string;
    source: string;
    answer: unknown;
    stageId: string | null;
    message: string;
    actor?: { type: "user" | "conveyor"; id: string; name: string; title: string | null };
  }): void {
    this.#database.transaction(() => {
      const question = this.getQuestion(input.questionId);
      if (!question) throw new Error(`unknown question: ${input.questionId}`);
      if (question.status !== "open") throw new Error("question is no longer open");
      const source = question.answerSource ?? input.source;
      if (question.answer === null) {
        this.#database
          .query(`INSERT INTO answers(id, question_id, source, answer_json, created_at) VALUES (?, ?, ?, ?, ?)`)
          .run(randomUUID(), question.id, source, json(input.answer), now());
      }
      const inserted = this.#database
        .query(
          `INSERT OR IGNORE INTO conversation_messages(
             issue_id, run_id, stage_id, question_id, actor_type, actor_id, actor_name,
             actor_title, message, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          question.issueId,
          question.runId,
          input.stageId,
          question.id,
          input.actor?.type ?? "user",
          input.actor?.id ?? source,
          input.actor?.name ?? source,
          input.actor?.title ?? null,
          input.message,
          now(),
        );
      if (inserted.changes > 0) this.#events.append("message.posted", { messageId: String(inserted.lastInsertRowid), role: "user" }, { issueId: question.issueId });
    })();
  }

  completeQuestionAnswer(questionId: string): void {
    this.#database.transaction(() => {
      const row = this.#database
        .query("UPDATE questions SET status = 'answered', answered_at = ? WHERE id = ? AND status = 'open' RETURNING issue_id")
        .get(now(), questionId) as { issue_id: string } | null;
      if (row) this.#events.append("answer.recorded", { questionId }, { issueId: row.issue_id });
    })();
  }

  getQuestion(questionId: string): StoredQuestion | null {
    const row = this.#database
      .query(
        `SELECT q.*, a.answer_json, a.source AS answer_source
         FROM questions q LEFT JOIN answers a ON a.question_id = q.id
         WHERE q.id = ?`,
      )
      .get(questionId) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapQuestion(row) : null;
  }

  /** The question a run opened (an issue has at most one open question at a time). */
  getQuestionForRun(runId: string): StoredQuestion | null {
    const row = this.#database
      .query(
        `SELECT q.*, a.answer_json, a.source AS answer_source
         FROM questions q LEFT JOIN answers a ON a.question_id = q.id
         WHERE q.run_id = ? ORDER BY q.created_at DESC, q.rowid DESC LIMIT 1`,
      )
      .get(runId) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapQuestion(row) : null;
  }

  listOpenQuestions(): StoredQuestion[] {
    const rows = this.#database
      .query(
        `SELECT q.*, a.answer_json, a.source AS answer_source FROM questions q LEFT JOIN answers a ON a.question_id = q.id
         WHERE q.status = 'open' ORDER BY q.created_at, q.id`,
      )
      .all() as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapQuestion(row));
  }

  /** The open question of an item (it has at most one). */
  getOpenQuestionForIssue(issueId: string): StoredQuestion | null {
    const row = this.#database
      .query(
        `SELECT q.*, a.answer_json, a.source AS answer_source FROM questions q LEFT JOIN answers a ON a.question_id = q.id
         WHERE q.issue_id = ? AND q.status = 'open'`,
      )
      .get(issueId) as Record<string, SQLQueryBindings> | null;
    return row ? this.mapQuestion(row) : null;
  }

  /** Answered questions from prior runs of this item and stage, including pre-conversation data. */
  listAnsweredQuestionsForStage(issueId: string, stageId: string): StoredQuestion[] {
    const rows = this.#database
      .query(
        `SELECT q.*, a.answer_json, a.source AS answer_source
         FROM questions q
         JOIN runs r ON r.id = q.run_id
         JOIN answers a ON a.question_id = q.id
         WHERE q.issue_id = ? AND r.stage_id = ?
         ORDER BY q.answered_at, a.rowid`,
      )
      .all(issueId, stageId) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => this.mapQuestion(row));
  }

  hasQuestionForIssue(issueId: string): boolean {
    return this.#database
      .query("SELECT 1 FROM questions WHERE issue_id = ? LIMIT 1")
      .get(issueId) !== null;
  }

  private mapQuestion(row: Record<string, SQLQueryBindings>): StoredQuestion {
    return {
      id: String(row.id),
      issueId: String(row.issue_id),
      runId: row.run_id === null ? null : String(row.run_id),
      prompt: String(row.prompt),
      reason: String(row.reason),
      options: parseJson<unknown[]>(String(row.options_json)) ?? [],
      minSelections: Number(row.min_selections),
      maxSelections: Number(row.max_selections),
      allowFreeText: Number(row.allow_free_text) === 1,
      status: String(row.status),
      createdAt: String(row.created_at),
      answeredAt: row.answered_at === null ? null : String(row.answered_at),
      answer:
        row.answer_json === null ? null : parseJson(String(row.answer_json)),
      answerSource: row.answer_source === null ? null : String(row.answer_source),
    };
  }

  appendRunEvent(runId: string, type: string, payload: unknown): number {
    return this.#database.transaction(() => {
      const row = this.#database
        .query(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM run_events WHERE run_id = ?",
        )
        .get(runId) as { sequence: number };
      const inserted = this.#database
        .query(
          `INSERT INTO run_events(run_id, sequence, type, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(runId, row.sequence, type, json(payload), now());
      this.#runProgress.note(runId);
      const eventPayload = payload !== null && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown>
        : null;
      if (type === "execution" && typeof eventPayload?.agentId === "string") {
        this.#database.query(
          `INSERT OR IGNORE INTO harness_quota_events(event_id, agent_id, payload_json, created_at)
           SELECT id, ?, payload_json, created_at FROM run_events
           WHERE run_id = ? AND type = 'harness'
             AND json_extract(payload_json, '$.type') = 'rate_limit_event'`,
        ).run(eventPayload.agentId, runId);
      }
      if (type === "harness" && eventPayload?.type === "rate_limit_event") {
        const execution = this.#database.query(
          `SELECT json_extract(payload_json, '$.agentId') AS agent_id
           FROM run_events WHERE run_id = ? AND type = 'execution'
           ORDER BY id LIMIT 1`,
        ).get(runId) as { agent_id: unknown } | null;
        if (typeof execution?.agent_id === "string") {
          this.#database.query(
            `INSERT INTO harness_quota_events(event_id, agent_id, payload_json, created_at)
             VALUES (?, ?, ?, ?)`,
          ).run(Number(inserted.lastInsertRowid), execution.agent_id, json(payload), now());
        }
      }
      return row.sequence;
    })();
  }

  listHarnessRunEvents(agentId: string): Array<{ payload: unknown; createdAt: string }> {
    const rows = this.#database.query(
      `SELECT payload_json, created_at FROM harness_quota_events
       WHERE agent_id = ? ORDER BY event_id DESC LIMIT ?`,
    ).all(agentId, 256) as Array<{ payload_json: string; created_at: string }>;
    return rows.map((row) => ({
      payload: parseJson(String(row.payload_json)),
      createdAt: String(row.created_at),
    }));
  }

  listRunEvents(runId: string): Array<{
    sequence: number;
    type: string;
    payload: unknown;
    createdAt: string;
  }> {
    const rows = this.#database
      .query(
        `SELECT sequence, type, payload_json, created_at
         FROM run_events WHERE run_id = ? ORDER BY sequence`,
      )
      .all(runId) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => ({
      sequence: Number(row.sequence),
      type: String(row.type),
      payload: parseJson(String(row.payload_json)),
      createdAt: String(row.created_at),
    }));
  }

  /**
   * Runs that finished before `before` and can no longer be needed to recover work: their item is
   * closed or done, or they had no item (steering). Open items' runs are never listed,
   * whatever their state, since a parked or stopped item may resume from them.
   */
  listRetiredRuns(before: string): Array<{ id: string; events: number }> {
    const rows = this.#database
      .query(
        `SELECT r.id, (SELECT COUNT(*) FROM run_events e WHERE e.run_id = r.id) AS events
         FROM runs r LEFT JOIN issues i ON i.id = r.issue_id
         WHERE r.status <> 'running' AND r.finished_at IS NOT NULL AND r.finished_at < ?
           AND (r.issue_id IS NULL OR i.id IS NULL OR i.source_state = 'closed' OR i.projected_state IN ('done', 'unlisted'))
         ORDER BY r.finished_at`,
      )
      .all(before) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => ({ id: String(row.id), events: Number(row.events) }));
  }

  /** Deletes the events (transcripts, tool calls) of the given runs; the runs and their results stay. */
  deleteRunEvents(runIds: readonly string[]): number {
    const remove = this.#database.query("DELETE FROM run_events WHERE run_id = ?");
    return this.#database.transaction(() => runIds.reduce((total, id) => total + remove.run(id).changes, 0))();
  }

  /** An item's run events across all its runs, oldest first, after the event id `afterId`. */
  listIssueRunEventsAfter(issueId: string, afterId: number, limit: number): Array<{
    id: number;
    runId: string;
    stageId: string;
    kind: string;
    type: string;
    payload: unknown;
    createdAt: string;
  }> {
    const rows = this.#database
      .query(
        `SELECT e.id, e.run_id, r.stage_id, r.kind, e.type, e.payload_json, e.created_at
         FROM run_events e JOIN runs r ON r.id = e.run_id
         WHERE r.issue_id = ? AND e.id > ? ORDER BY e.id LIMIT ?`,
      )
      .all(issueId, afterId, limit) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => ({
      id: Number(row.id),
      runId: String(row.run_id),
      stageId: String(row.stage_id),
      kind: String(row.kind),
      type: String(row.type),
      payload: parseJson(String(row.payload_json)),
      createdAt: String(row.created_at),
    }));
  }

  listRunEventsPage(
    runId: string,
    options: { before?: number | undefined; limit: number },
  ): {
    events: Array<{ sequence: number; type: string; payload: unknown; createdAt: string }>;
    nextBefore: number | null;
  } {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) {
      throw new Error("run event page limit must be between 1 and 100");
    }
    const rows = (options.before === undefined
      ? this.#database
        .query(
          `SELECT sequence, type, payload_json, created_at
           FROM run_events WHERE run_id = ? ORDER BY sequence DESC LIMIT ?`,
        )
        .all(runId, options.limit + 1)
      : this.#database
        .query(
          `SELECT sequence, type, payload_json, created_at
           FROM run_events WHERE run_id = ? AND sequence < ?
           ORDER BY sequence DESC LIMIT ?`,
        )
        .all(runId, options.before, options.limit + 1)) as Array<Record<string, SQLQueryBindings>>;
    const hasMore = rows.length > options.limit;
    const events = rows.slice(0, options.limit).map((row) => ({
      sequence: Number(row.sequence),
      type: String(row.type),
      payload: parseJson(String(row.payload_json)),
      createdAt: String(row.created_at),
    }));
    return {
      events,
      nextBefore: hasMore ? (events.at(-1)?.sequence ?? null) : null,
    };
  }

  appendConversationMessage(input: {
    issueId: string;
    runId: string | null;
    stageId: string | null;
    questionId?: string | null;
    actorType: "agent" | "user" | "conveyor";
    actorId: string;
    actorName: string;
    actorTitle: string | null;
    message: string;
  }): StoredConversationMessage {
    let message = input.message.trim();
    if (!message) throw new Error("conversation message must not be empty");
    if (message.length > CONVERSATION_MESSAGE_LIMIT) {
      // A person's message is validated where it is typed. A message Conveyor or an agent produces
      // (e.g. a CI failure with logs) is trimmed: dropping it would fail the stage that reports it.
      if (input.actorType === "user") throw new Error("conversation message must not exceed 4000 characters");
      message = trimToLimit(message);
    }
    const createdAt = now();
    const result = this.#database.transaction(() => {
      const inserted = this.#database
      .query(
        `INSERT INTO conversation_messages(
           issue_id, run_id, stage_id, question_id, actor_type, actor_id, actor_name,
           actor_title, message, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.issueId,
        input.runId,
        input.stageId,
        input.questionId ?? null,
        input.actorType,
        input.actorId,
        input.actorName,
        input.actorTitle,
        message,
        createdAt,
      );
      this.#events.append("message.posted", { messageId: String(inserted.lastInsertRowid), role: input.actorType }, { issueId: input.issueId });
      return inserted;
    })();
    return {
      id: Number(result.lastInsertRowid),
      ...input,
      questionId: input.questionId ?? null,
      message,
      createdAt,
    };
  }

  /** The newest conversation message id of every item that has one; a change means the conversation grew. */
  latestConversationMessageIds(): Map<string, number> {
    const rows = this.#database
      .query("SELECT issue_id, MAX(id) AS latest FROM conversation_messages GROUP BY issue_id")
      .all() as Array<{ issue_id: string; latest: number }>;
    return new Map(rows.map((row) => [row.issue_id, Number(row.latest)]));
  }

  listConversationMessages(issueId: string, limit = 100): StoredConversationMessage[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("conversation message limit must be between 1 and 200");
    }
    const rows = this.#database
      .query(
        `SELECT * FROM (
           SELECT * FROM conversation_messages
           WHERE issue_id = ? ORDER BY id DESC LIMIT ?
         ) ORDER BY id`,
      )
      .all(issueId, limit) as Array<Record<string, SQLQueryBindings>>;
    return rows.map((row) => ({
      id: Number(row.id),
      issueId: String(row.issue_id),
      runId: row.run_id === null ? null : String(row.run_id),
      stageId: row.stage_id === null ? null : String(row.stage_id),
      questionId: row.question_id === null ? null : String(row.question_id),
      actorType: String(row.actor_type),
      actorId: String(row.actor_id),
      actorName: String(row.actor_name),
      actorTitle: row.actor_title === null ? null : String(row.actor_title),
      message: String(row.message),
      createdAt: String(row.created_at),
    }));
  }
}
