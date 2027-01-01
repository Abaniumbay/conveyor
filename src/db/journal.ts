// Durable execution storage: item context and history, task execution journal,
// stage cursor, stage epochs (fencing tokens) and due wake-ups.

import type { Database } from "bun:sqlite";

import { boundSnapshotLogs } from "../app/ci-gate";
import { boundReviewHistory } from "./review-threads";
import { ReviewBaselines } from "./review-records";
import { ReviewRounds } from "./review-rounds";
import { eventLog, type EventLog } from "./event-log";
import type { WaitFor, WaitKind } from "../events/topics";
import type { Feedback, TaskContext, TaskExecutionRecord } from "../tasks/context";

export const DEFAULT_CONTEXT_SUMMARY_BYTES = 65536;

export class StaleEpochError extends Error {
  constructor(
    readonly issueId: string,
    readonly expectedEpoch: number,
    readonly actualEpoch: number,
  ) {
    super(`Stale stage epoch for ${issueId}: expected ${expectedEpoch}, current is ${actualEpoch}`);
    this.name = "StaleEpochError";
  }
}

export interface StageCursor {
  issueId: string;
  stage: string;
  stageEpoch: number;
  attempt: number;
  returns: number;
  list: "actions" | "exit-gate";
  taskInstanceId: string | null;
  state: "planned" | "running" | "pending" | "completed";
  feedback: Feedback | null;
  pendingSince: string | null;
  wakeAt: string | null;
  deadlineAt: string | null;
}

/**
 * `failed-first` (a JSON run), `failed-visit` (the task key of the visit that saw them), `failed-rerun` (the JSON original run), `failed-rejected` (a JSON check and
 * reason) and `flaky` are the facts of the one automatic rerun of failed checks per head.
 */
export type CiMarkKind = "first-seen" | "announced" | "rerun" | "rerun-id" | "started" | "failed-first" | "failed-visit" | "failed-rerun" | "failed-rejected" | "flaky" | "base-checked" | "flaky-told" | "flaky-unproven" | "failed-seen" | "deploy-rerun";

export type CiGateOutcome = "passed" | "failed";

export interface CiGateObservation {
  id: number;
  issueId: string;
  stage: string;
  retryWindow: number;
  taskKey: string;
  headSha: string;
  outcome: CiGateOutcome;
  fingerprint: string | null;
  checkNames: string[];
  /** What the correction of a failed observation named, one key per check or failing test; empty for a passed one. */
  named: string[];
  evidence: string[];
  changeUrl: string;
  createdAt: string;
}

export interface RecordCiGateObservation {
  issueId: string;
  stage: string;
  expectedEpoch: number;
  taskKey: string;
  headSha: string;
  outcome: CiGateOutcome;
  fingerprint: string | null;
  checkNames: string[];
  named?: string[];
  evidence: string[];
  changeUrl: string;
}

export interface StoredContext {
  context: TaskContext;
  version: number;
  stageEpoch: number;
}

export interface ContextHistoryRow {
  version: number;
  stage: string;
  stageEpoch: number;
  taskInstanceId: string;
  context: TaskContext;
  createdAt: string;
}

export interface IdempotencyFields {
  issueId: string;
  stage: string;
  stageEpoch: number;
  attempt: number;
  taskInstanceId: string;
}

export type PlannedExecution = Pick<
  TaskExecutionRecord,
  "itemId" | "stage" | "stageEpoch" | "attempt" | "list" | "taskInstanceId"
> &
  Partial<Pick<TaskExecutionRecord, "recoveryState">>;

/** A stage context that does not fit the byte limit even after compaction; retrying cannot change that. */
export class ContextSizeError extends Error {
  constructor(readonly issueId: string, readonly size: number, readonly limit: number, readonly largestKey: string) {
    super(
      `Context for ${issueId} is ${size} bytes, over the ${limit} byte limit; largest key is "${largestKey}". `
      + `Raise settings.history.contextSummaryBytes above ${size}, or reduce what "${largestKey}" carries.`,
    );
    this.name = "ContextSizeError";
  }
}

export interface ExecutionStoreOptions {
  contextSummaryBytes?: number;
  now?: () => Date;
}

interface ExecutionRow {
  id: string;
  issue_id: string;
  stage: string;
  stage_epoch: number;
  attempt: number;
  list: TaskExecutionRecord["list"];
  task_instance_id: string;
  idempotency_key: string;
  state: TaskExecutionRecord["state"];
  recovery_state: TaskExecutionRecord["recoveryState"];
  started_at: string;
  pending_since: string | null;
  wake_at: string | null;
  deadline_at: string | null;
  result_json: string | null;
}

interface CursorRow {
  issue_id: string;
  stage: string;
  stage_epoch: number;
  attempt: number;
  returns: number;
  list: StageCursor["list"];
  task_instance_id: string | null;
  state: StageCursor["state"];
  feedback_json: string | null;
  pending_since: string | null;
  wake_at: string | null;
  deadline_at: string | null;
}

/** A gate observation with what its correction named; an observation recorded before that was kept names nothing. */
const OBSERVATION_SELECT = `SELECT o.*, COALESCE(n.named_json, '[]') AS named_json
  FROM ci_gate_observations o LEFT JOIN ci_gate_observation_named n ON n.observation_id = o.id`;

interface CiGateObservationRow {
  id: number;
  issue_id: string;
  stage: string;
  retry_window: number;
  task_key: string;
  head_sha: string;
  outcome: CiGateOutcome;
  fingerprint: string | null;
  check_names_json: string;
  named_json: string;
  evidence_json: string;
  change_url: string;
  created_at: string;
}

/** The finding gate's decision: the findings that blocked it (none when it passed). */
export interface ReviewDecision {
  blockers: readonly string[];
}

export class ExecutionStore {
  readonly #db: Database;
  readonly #limit: number;
  readonly #now: () => Date;
  readonly #events: EventLog;

  constructor(database: Database, options: ExecutionStoreOptions = {}) {
    this.#db = database;
    this.#events = eventLog(database);
    this.#limit = options.contextSummaryBytes ?? DEFAULT_CONTEXT_SUMMARY_BYTES;
    this.#now = options.now ?? (() => new Date());
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }

  #fence(issueId: string, expectedEpoch: number): void {
    const actual = this.stageEpoch(issueId);
    if (actual !== expectedEpoch) throw new StaleEpochError(issueId, expectedEpoch, actual);
  }

  #fenced<T>(issueId: string, expectedEpoch: number, work: () => T): T {
    return this.#db.transaction(() => {
      this.#fence(issueId, expectedEpoch);
      return work();
    }).immediate();
  }

  // Context and epochs

  getContext(issueId: string): StoredContext | null {
    const row = this.#db
      .query("SELECT context_json, version, stage_epoch FROM item_contexts WHERE issue_id = ?")
      .get(issueId) as { context_json: string; version: number; stage_epoch: number } | null;
    // A row created only by bumpStageEpoch has no context yet (version 0).
    if (!row || row.version === 0) return null;
    return {
      context: JSON.parse(row.context_json) as TaskContext,
      version: row.version,
      stageEpoch: row.stage_epoch,
    };
  }

  stageEpoch(issueId: string): number {
    const row = this.#db
      .query("SELECT stage_epoch FROM item_contexts WHERE issue_id = ?")
      .get(issueId) as { stage_epoch: number } | null;
    return row?.stage_epoch ?? 0;
  }

  bumpStageEpoch(issueId: string): number {
    const row = this.#db
      .query(
        `INSERT INTO item_contexts(issue_id, schema_version, config_hash, version, stage_epoch, context_json, updated_at)
         VALUES (?, 0, '', 0, 1, 'null', ?)
         ON CONFLICT(issue_id) DO UPDATE SET stage_epoch = stage_epoch + 1, updated_at = excluded.updated_at
         RETURNING stage_epoch`,
      )
      .get(issueId, this.#timestamp()) as { stage_epoch: number };
    this.#events.append("item.fenced", { epoch: row.stage_epoch }, { issueId });
    return row.stage_epoch;
  }

  /**
   * Fences off everything running for the item: bumps the stage epoch and drops the
   * stage cursor in one transaction, so a late completion from the old stage, state or
   * enrollment can no longer mutate or advance it. Returns the new epoch.
   */
  onStageChange(issueId: string): number {
    return this.#db.transaction(() => {
      const epoch = this.bumpStageEpoch(issueId);
      this.clearCursor(issueId, epoch);
      return epoch;
    })();
  }

  /** Persists the context, appends a history row and returns the new version. */
  saveContext(
    issueId: string,
    context: TaskContext,
    meta: { stage: string; taskInstanceId: string; expectedEpoch: number },
  ): number {
    let json = JSON.stringify(context);
    let size = Buffer.byteLength(json);
    // CI logs are the one part that may shrink: halve their budget until the context fits.
    let logBytes = (context.ci?.runs ?? []).reduce((sum, run) => sum + Buffer.byteLength(run.log ?? ""), 0);
    while (size > this.#limit && context.ci && logBytes > 0) {
      logBytes = Math.floor(logBytes / 2);
      context = { ...context, ci: boundSnapshotLogs(context.ci, logBytes) };
      json = JSON.stringify(context);
      size = Buffer.byteLength(json);
    }
    // A snapshot saved before the review history was bounded still carries it whole: bound it here too.
    if (size > this.#limit && context.change) {
      context = { ...context, change: boundReviewHistory(context.change) };
      json = JSON.stringify(context);
      size = Buffer.byteLength(json);
    }
    return this.#fenced(issueId, meta.expectedEpoch, () => {
      // Inside the fence: a superseded stage gets StaleEpochError, not a size verdict on stale context.
      if (size > this.#limit) throw new ContextSizeError(issueId, size, this.#limit, largestKey(context));
      const at = this.#timestamp();
      const row = this.#db
        .query(
          `INSERT INTO item_contexts(issue_id, schema_version, config_hash, version, stage_epoch, context_json, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(issue_id) DO UPDATE SET
             schema_version = excluded.schema_version,
             config_hash = excluded.config_hash,
             version = version + 1,
             context_json = excluded.context_json,
             updated_at = excluded.updated_at
           RETURNING version`,
        )
        .get(issueId, context.schemaVersion, context.configHash, meta.expectedEpoch, json, at) as {
        version: number;
      };
      this.#db
        .query(
          `INSERT INTO context_history(issue_id, version, stage, stage_epoch, task_instance_id, context_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(issueId, row.version, meta.stage, meta.expectedEpoch, meta.taskInstanceId, json, at);
      return row.version;
    });
  }

  /**
   * Superseded context versions retention may delete: every version but the highest of an item that is closed at the
   * source, projected done since `before` or earlier, with no open pull request and no open question.
   */
  static readonly #EXPIRED_CONTEXT_HISTORY = `FROM context_history h JOIN issues i ON i.id = h.issue_id
    WHERE i.source_state = 'closed' AND i.projected_state = 'done'
      AND COALESCE(i.projection_changed_at, i.updated_at) <= ?
      AND h.version < (SELECT MAX(m.version) FROM context_history m WHERE m.issue_id = h.issue_id)
      AND NOT EXISTS (SELECT 1 FROM pull_requests p JOIN enrollments e ON e.id = p.enrollment_id WHERE e.issue_id = i.id AND p.state = 'open')
      AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.issue_id = i.id AND q.status = 'open')`;

  /** How many superseded context versions retention would delete now: items finished at or before `before`. */
  countExpiredContextHistory(before: string): number {
    return (this.#db.query(`SELECT COUNT(*) AS count ${ExecutionStore.#EXPIRED_CONTEXT_HISTORY}`).get(before) as { count: number }).count;
  }

  /**
   * Deletes at most `limit` expired superseded context versions (see countExpiredContextHistory) in one committed
   * statement, judging eligibility against the durable state at that moment; returns how many it deleted.
   */
  pruneContextHistoryBatch(before: string, limit: number): number {
    const bounded = Math.max(1, Math.floor(limit));
    return this.#db
      .query(`DELETE FROM context_history WHERE id IN (SELECT h.id ${ExecutionStore.#EXPIRED_CONTEXT_HISTORY} ORDER BY h.id LIMIT ?)`)
      .run(before, bounded).changes;
  }

  contextHistory(issueId: string): ContextHistoryRow[] {
    const rows = this.#db
      .query(
        `SELECT version, stage, stage_epoch, task_instance_id, context_json, created_at
         FROM context_history WHERE issue_id = ? ORDER BY id`,
      )
      .all(issueId) as Array<{
      version: number;
      stage: string;
      stage_epoch: number;
      task_instance_id: string;
      context_json: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      version: row.version,
      stage: row.stage,
      stageEpoch: row.stage_epoch,
      taskInstanceId: row.task_instance_id,
      context: JSON.parse(row.context_json) as TaskContext,
      createdAt: row.created_at,
    }));
  }

  // Task execution journal

  idempotencyKey(fields: IdempotencyFields): string {
    return new Bun.CryptoHasher("sha256")
      .update(
        [fields.issueId, fields.stage, fields.stageEpoch, fields.attempt, fields.taskInstanceId].join("\u0000"),
      )
      .digest("hex");
  }

  planExecution(input: PlannedExecution): { record: TaskExecutionRecord; resumed: boolean } {
    return this.#fenced(input.itemId, input.stageEpoch, () => {
      const key = this.idempotencyKey({
        issueId: input.itemId,
        stage: input.stage,
        stageEpoch: input.stageEpoch,
        attempt: input.attempt,
        taskInstanceId: input.taskInstanceId,
      });
      const existing = this.#db
        .query("SELECT * FROM task_executions WHERE idempotency_key = ?")
        .get(key) as ExecutionRow | null;
      if (existing) return { record: toRecord(existing), resumed: true };
      const at = this.#timestamp();
      const id = crypto.randomUUID();
      this.#db
        .query(
          `INSERT INTO task_executions(
             id, issue_id, stage, stage_epoch, attempt, list, task_instance_id, idempotency_key,
             state, recovery_state, started_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?)`,
        )
        .run(
          id, input.itemId, input.stage, input.stageEpoch, input.attempt, input.list,
          input.taskInstanceId, key, input.recoveryState ?? "not-needed", at, at,
        );
      this.#events.append("task.planned", {
        executionId: id, stage: input.stage, list: input.list, taskInstanceId: input.taskInstanceId, attempt: input.attempt, epoch: input.stageEpoch,
      }, { issueId: input.itemId });
      return { record: this.#execution(id), resumed: false };
    });
  }

  /**
   * Records a CI gate fact once per (item, head, kind, name). Returns whether this call recorded
   * it and when it was first recorded, so a repeat (or a restart) sees the original.
   */
  markCi(issueId: string, headSha: string, kind: CiMarkKind, name: string, at: string): { fresh: boolean; at: string } {
    const inserted = this.#db
      .query("INSERT OR IGNORE INTO ci_marks(issue_id, head_sha, kind, name, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(issueId, headSha, kind, name, at);
    const row = this.#db
      .query("SELECT created_at FROM ci_marks WHERE issue_id = ? AND head_sha = ? AND kind = ? AND name = ?")
      .get(issueId, headSha, kind, name) as { created_at: string };
    return { fresh: inserted.changes > 0, at: row.created_at };
  }

  ciMarks(issueId: string, headSha: string, kind: CiMarkKind): string[] {
    const rows = this.#db
      .query("SELECT name FROM ci_marks WHERE issue_id = ? AND head_sha = ? AND kind = ? ORDER BY created_at, name")
      .all(issueId, headSha, kind) as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  /** Removes a CI fact when its guarded external write was deferred before it ran. */
  unmarkCi(issueId: string, headSha: string, kind: CiMarkKind, name: string): void {
    this.#db
      .query("DELETE FROM ci_marks WHERE issue_id = ? AND head_sha = ? AND kind = ? AND name = ?")
      .run(issueId, headSha, kind, name);
  }

  /** The durable timestamp of a CI fact, used to keep a settle window stable across restarts. */
  ciMarkAt(issueId: string, headSha: string, kind: CiMarkKind, name = ""): string | null {
    const row = this.#db
      .query("SELECT created_at FROM ci_marks WHERE issue_id = ? AND head_sha = ? AND kind = ? AND name = ?")
      .get(issueId, headSha, kind, name) as { created_at: string } | null;
    return row?.created_at ?? null;
  }

  /**
   * Records once per (item, head) that CI passed after a failed-check rerun, in the item's history.
   * Returns whether this call recorded it.
   */
  recordFlakyCi(issueId: string, headSha: string, checkNames: string[], at: string): boolean {
    // The mark and the event commit together: a failed append leaves no mark that would suppress the entry.
    return this.#db.transaction(() => {
      if (!this.markCi(issueId, headSha, "flaky", "", at).fresh) return false;
      this.#events.append("ci.flakyFailure", { checkNames: [...checkNames].sort() }, { issueId });
      return true;
    })();
  }

  /** The checks that have a recorded flaky failure on the item, on any head. */
  flakyChecks(issueId: string): string[] {
    const rows = this.#db.query("SELECT payload_json FROM events WHERE issue_id = ? AND type = 'ci.flakyFailure'").all(issueId) as Array<{ payload_json: string }>;
    return [...new Set(rows.flatMap((row) => (JSON.parse(row.payload_json) as { checkNames?: string[] }).checkNames ?? []))];
  }

  /** Records the finished check runs of a head once each, by the provider's run id: a run observed again changes nothing. */
  recordCheckRuns(issueId: string, headSha: string, runs: ReadonlyArray<{ id: string; name: string; startedAt?: string | null | undefined; completedAt?: string | null | undefined }>): void {
    const insert = this.#db.query("INSERT OR IGNORE INTO check_executions(item_id, run_id, name, head_sha, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)");
    this.#db.transaction(() => {
      for (const run of runs) insert.run(issueId, run.id, run.name, headSha, run.startedAt ?? null, run.completedAt ?? null);
    })();
  }

  /** Starts a new comparison window after an authorized retry of a stopped item. */
  resetCiFailureWindow(issueId: string): number {
    const row = this.#db
      .query(
        `INSERT INTO ci_failure_windows(issue_id, retry_window)
         VALUES (?, 1)
         ON CONFLICT(issue_id) DO UPDATE SET retry_window = retry_window + 1
         RETURNING retry_window`,
      )
      .get(issueId) as { retry_window: number };
    return row.retry_window;
  }

  /**
   * Records a completed required-CI gate observation once for its task execution and returns its
   * immediately preceding observation in this retry window. The epoch fence prevents a late CI
   * result from being compared after the item changed stage or state.
   */
  recordCiGateObservation(input: RecordCiGateObservation): { observation: CiGateObservation; previous: CiGateObservation | null; earlierFailures: CiGateObservation[] } {
    return this.#fenced(input.issueId, input.expectedEpoch, () => {
      this.#db.query("INSERT OR IGNORE INTO ci_failure_windows(issue_id, retry_window) VALUES (?, 0)").run(input.issueId);
      const window = this.#db
        .query("SELECT retry_window FROM ci_failure_windows WHERE issue_id = ?")
        .get(input.issueId) as { retry_window: number };
      let row = this.#db
        .query(`${OBSERVATION_SELECT} WHERE o.issue_id = ? AND o.stage = ? AND o.retry_window = ? AND o.task_key = ?`)
        .get(input.issueId, input.stage, window.retry_window, input.taskKey) as CiGateObservationRow | null;
      if (!row) {
        const at = this.#timestamp();
        row = this.#db
          .query(
            `INSERT INTO ci_gate_observations(
               issue_id, stage, retry_window, task_key, head_sha, outcome, fingerprint,
               check_names_json, evidence_json, change_url, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING *`,
          )
          .get(
            input.issueId, input.stage, window.retry_window, input.taskKey, input.headSha, input.outcome, input.fingerprint,
            JSON.stringify(input.checkNames), JSON.stringify(input.evidence), input.changeUrl, at,
          ) as CiGateObservationRow;
        this.#db.query("INSERT INTO ci_gate_observation_named(observation_id, named_json) VALUES (?, ?)").run(row.id, JSON.stringify(input.named ?? []));
        row = this.#db.query(`${OBSERVATION_SELECT} WHERE o.id = ?`).get(row.id) as CiGateObservationRow;
      }
      const previous = this.#db
        .query(
          `${OBSERVATION_SELECT}
           WHERE o.issue_id = ? AND o.retry_window = ? AND o.id < ?
           ORDER BY o.id DESC LIMIT 1`,
        )
        .get(input.issueId, window.retry_window, row.id) as CiGateObservationRow | null;
      // The failures since the window's last pass: a pass ends what an earlier correction can be compared with.
      const older = (this.#db
        .query(`${OBSERVATION_SELECT} WHERE o.issue_id = ? AND o.retry_window = ? AND o.id < ? ORDER BY o.id DESC`)
        .all(input.issueId, window.retry_window, row.id) as CiGateObservationRow[]).map(ciGateObservation);
      const passedAt = older.findIndex((entry) => entry.outcome === "passed");
      const earlierFailures = (passedAt < 0 ? older : older.slice(0, passedAt)).filter((entry) => entry.outcome === "failed");
      return { observation: ciGateObservation(row), previous: previous ? ciGateObservation(previous) : null, earlierFailures };
    });
  }

  /** The newest CI gate outcome recorded for the item, whatever its stage or head; `null` when CI never ran for it. */
  latestCiGateObservation(issueId: string): CiGateObservation | null {
    const row = this.#db
      .query(`${OBSERVATION_SELECT} WHERE o.issue_id = ? ORDER BY o.id DESC LIMIT 1`)
      .get(issueId) as CiGateObservationRow | null;
    return row ? ciGateObservation(row) : null;
  }

  getExecution(id: string): TaskExecutionRecord | null {
    const row = this.#db.query("SELECT * FROM task_executions WHERE id = ?").get(id) as ExecutionRow | null;
    return row ? toRecord(row) : null;
  }

  /** Whether a step passed at a stage in any of the item's visits to it. */
  hasPassed(issueId: string, stage: string, taskInstanceId: string): boolean {
    return this.#db
      .query("SELECT 1 FROM task_executions WHERE issue_id = ? AND stage = ? AND task_instance_id = ? AND state = 'completed' LIMIT 1")
      .get(issueId, stage, taskInstanceId) !== null;
  }

  /** The change head a gate task is parked on awaiting a person's approval, or null when it is not parked on one. */
  approvalHead(fields: IdempotencyFields): string | null {
    const row = this.#db.query("SELECT state, result_json FROM task_executions WHERE idempotency_key = ?")
      .get(this.idempotencyKey(fields)) as { state: string; result_json: string | null } | null;
    if (!row || row.state !== "pending" || row.result_json === null) return null;
    const headSha = (JSON.parse(row.result_json) as { approval?: { headSha?: unknown } }).approval?.headSha;
    return typeof headSha === "string" ? headSha : null;
  }

  /** The changed paths that made a gate wait for approval of its head; empty when none were recorded. */
  approvalPaths(fields: IdempotencyFields): string[] {
    const row = this.#db.query("SELECT state, result_json FROM task_executions WHERE idempotency_key = ?")
      .get(this.idempotencyKey(fields)) as { state: string; result_json: string | null } | null;
    if (!row || row.state !== "pending" || row.result_json === null) return [];
    const paths = (JSON.parse(row.result_json) as { approval?: { paths?: unknown } }).approval?.paths;
    return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : [];
  }

  #execution(id: string): TaskExecutionRecord {
    const record = this.getExecution(id);
    if (!record) throw new Error(`Unknown task execution ${id}`);
    return record;
  }

  #update(
    id: string,
    expectedEpoch: number,
    recorded: ((record: TaskExecutionRecord) => void) | null,
    assignments: string,
    ...values: Array<string | null>
  ): TaskExecutionRecord {
    const current = this.#execution(id);
    return this.#fenced(current.itemId, expectedEpoch, () => {
      this.#db
        .query(`UPDATE task_executions SET ${assignments}, updated_at = ? WHERE id = ?`)
        .run(...values, this.#timestamp(), id);
      const record = this.#execution(id);
      recorded?.(record);
      return record;
    });
  }

  markRunning(id: string, expectedEpoch: number): TaskExecutionRecord {
    return this.#update(id, expectedEpoch, null, "state = 'running'");
  }

  /**
   * Keeps the first pending_since and deadline_at across repeated polls. The latest
   * `message` is stored as the record's result so a timeout can quote it without
   * re-invoking the task.
   */
  markPending(
    id: string,
    times: { wakeAt: string | null; deadlineAt: string | null; message?: string; waitFor?: WaitFor | null; approval?: { headSha: string; paths?: readonly string[] } },
    expectedEpoch: number,
  ): TaskExecutionRecord {
    return this.#update(
      id,
      expectedEpoch,
      (record) => {
        // Each pending result states what it waits for now; an earlier result's topics are gone.
        this.#unsubscribe("execution_id = ?", id);
        const waitFor = times.waitFor ?? null;
        if (waitFor) {
          const insert = this.#db.query(
            `INSERT INTO wait_subscriptions(id, issue_id, execution_id, stage_epoch, topic, fallback_kind, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const topic of new Set(waitFor.topics)) insert.run(crypto.randomUUID(), record.itemId, id, record.stageEpoch, topic, waitFor.kind, this.#timestamp());
        }
        this.#events.append("task.pending", {
          executionId: id, taskInstanceId: record.taskInstanceId, wakeAt: times.wakeAt, deadlineAt: record.deadlineAt, waitFor,
        }, { issueId: record.itemId });
      },
      `state = 'pending', wake_at = ?,
       pending_since = COALESCE(pending_since, ?),
       deadline_at = COALESCE(deadline_at, ?),
       result_json = ?`,
      times.wakeAt,
      this.#timestamp(),
      times.deadlineAt,
      times.message === undefined ? null : JSON.stringify({ status: "pending", message: times.message, ...(times.approval ? { approval: times.approval } : {}) }),
    );
  }

  /** `decision` marks the finding gate's outcome of a review: its round is recorded in the same fenced transaction as the outcome. */
  completeExecution(id: string, result: unknown, expectedEpoch: number, decision?: ReviewDecision, reviewedHead?: string): TaskExecutionRecord {
    return this.#update(id, expectedEpoch, (record) => {
      this.#unsubscribe("execution_id = ?", id);
      this.#events.append("task.passed", { executionId: id, taskInstanceId: record.taskInstanceId }, { issueId: record.itemId });
      if (decision) this.#decide(record, decision);
      // Recorded with the accepted result, in the same fenced transaction: a superseded or crashed review never moves it.
      if (reviewedHead) new ReviewBaselines(this.#db).record(record.itemId, reviewedHead);
    }, "state = 'completed', result_json = ?", JSON.stringify(result ?? null));
  }

  /** A failure ends the wait, including a timeout, which fails the task with its last message. */
  failExecution(id: string, result: unknown, expectedEpoch: number, decision?: ReviewDecision): TaskExecutionRecord {
    return this.#update(id, expectedEpoch, (record) => {
      this.#unsubscribe("execution_id = ?", id);
      this.#events.append("task.failed", { executionId: id, taskInstanceId: record.taskInstanceId }, { issueId: record.itemId });
      if (decision) this.#decide(record, decision);
    }, "state = 'failed', result_json = ?", JSON.stringify(result ?? null));
  }

  #decide(record: TaskExecutionRecord, decision: ReviewDecision): void {
    new ReviewRounds(this.#db).record(record.itemId, record.stageEpoch, this.#timestamp(), decision.blockers);
  }

  #unsubscribe(where: "execution_id = ?" | "issue_id = ?", value: string): void {
    this.#db.query(`DELETE FROM wait_subscriptions WHERE ${where}`).run(value);
  }

  /** The parked waits a topic would wake: one row per item and execution. */
  subscribers(topic: string): Array<{ issueId: string; executionId: string; stageEpoch: number; kind: WaitKind }> {
    const rows = this.#db
      .query("SELECT DISTINCT issue_id, execution_id, stage_epoch, fallback_kind FROM wait_subscriptions WHERE topic = ? ORDER BY issue_id")
      .all(topic) as Array<{ issue_id: string; execution_id: string; stage_epoch: number; fallback_kind: WaitKind }>;
    return rows.map((row) => ({ issueId: row.issue_id, executionId: row.execution_id, stageEpoch: row.stage_epoch, kind: row.fallback_kind }));
  }

  /** Every topic a parked task of its current stage visit waits for; rows of an earlier visit or of an item that is not parked are left out. */
  pendingWaitTopics(): string[] {
    const rows = this.#db
      .query(
        `SELECT DISTINCT s.topic FROM wait_subscriptions s
         JOIN stage_cursors c ON c.issue_id = s.issue_id AND c.state = 'pending' AND c.stage_epoch = s.stage_epoch
         ORDER BY s.topic`,
      )
      .all() as Array<{ topic: string }>;
    return rows.map((row) => row.topic);
  }

  /** The topics an item's parked task waits for. */
  subscriptions(issueId: string): Array<{ topic: string; executionId: string; stageEpoch: number; kind: WaitKind }> {
    const rows = this.#db
      .query("SELECT topic, execution_id, stage_epoch, fallback_kind FROM wait_subscriptions WHERE issue_id = ? ORDER BY topic")
      .all(issueId) as Array<{ topic: string; execution_id: string; stage_epoch: number; fallback_kind: WaitKind }>;
    return rows.map((row) => ({ topic: row.topic, executionId: row.execution_id, stageEpoch: row.stage_epoch, kind: row.fallback_kind }));
  }

  // Stage cursor and wake-ups

  getCursor(issueId: string): StageCursor | null {
    const row = this.#db
      .query("SELECT * FROM stage_cursors WHERE issue_id = ?")
      .get(issueId) as CursorRow | null;
    if (!row) return null;
    return {
      issueId: row.issue_id,
      stage: row.stage,
      stageEpoch: row.stage_epoch,
      attempt: row.attempt,
      returns: row.returns,
      list: row.list,
      taskInstanceId: row.task_instance_id,
      state: row.state,
      feedback: row.feedback_json === null ? null : (JSON.parse(row.feedback_json) as Feedback),
      pendingSince: row.pending_since,
      wakeAt: row.wake_at,
      deadlineAt: row.deadline_at,
    };
  }

  saveCursor(cursor: StageCursor, expectedEpoch: number): void {
    this.#fenced(cursor.issueId, expectedEpoch, () => {
      const before = this.#db.query("SELECT task_instance_id, list FROM stage_cursors WHERE issue_id = ?").get(cursor.issueId) as { task_instance_id: string | null; list: string } | null;
      this.#db
        .query(
          `INSERT INTO stage_cursors(
             issue_id, stage, stage_epoch, attempt, returns, list, task_instance_id, state,
             feedback_json, pending_since, wake_at, deadline_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(issue_id) DO UPDATE SET
             stage = excluded.stage, stage_epoch = excluded.stage_epoch, attempt = excluded.attempt,
             returns = excluded.returns, list = excluded.list, task_instance_id = excluded.task_instance_id,
             state = excluded.state, feedback_json = excluded.feedback_json,
             pending_since = excluded.pending_since, wake_at = excluded.wake_at,
             deadline_at = excluded.deadline_at, updated_at = excluded.updated_at`,
        )
        .run(
          cursor.issueId, cursor.stage, cursor.stageEpoch, cursor.attempt, cursor.returns, cursor.list,
          cursor.taskInstanceId, cursor.state,
          cursor.feedback === null ? null : JSON.stringify(cursor.feedback),
          cursor.pendingSince, cursor.wakeAt, cursor.deadlineAt, this.#timestamp(),
        );
      if (before && (before.task_instance_id !== cursor.taskInstanceId || before.list !== cursor.list)) this.#events.append("task.moved", {}, { issueId: cursor.issueId });
    });
  }

  /** Drops the cursor and with it every wait of the item; `onStageChange` does this after a fence. */
  clearCursor(issueId: string, expectedEpoch: number): void {
    this.#fenced(issueId, expectedEpoch, () => {
      this.#db.query("DELETE FROM stage_cursors WHERE issue_id = ?").run(issueId);
      this.#unsubscribe("issue_id = ?", issueId);
    });
  }

  wakeAt(issueId: string): string | null {
    const row = this.#db
      .query("SELECT wake_at FROM stage_cursors WHERE issue_id = ?")
      .get(issueId) as { wake_at: string | null } | null;
    return row?.wake_at ?? null;
  }

  /**
   * Makes a parked item schedulable now (an answer arrived). Only a pending cursor is
   * touched; its deadline is unchanged. Returns whether a parked cursor was woken.
   */
  wakeNow(issueId: string): boolean {
    return this.#db.transaction(() => {
      const result = this.#db
        .query("UPDATE stage_cursors SET wake_at = ?, updated_at = ? WHERE issue_id = ? AND state = 'pending'")
        .run(this.#timestamp(), this.#timestamp(), issueId);
      if (result.changes > 0) this.#events.append("task.woken", {}, { issueId });
      return result.changes > 0;
    })();
  }

  /** The earliest persisted wake-up strictly after `now`, or null. */
  nextWakeupAfter(now: Date): string | null {
    const row = this.#db
      .query("SELECT MIN(wake_at) AS wake_at FROM stage_cursors WHERE wake_at > ?")
      .get(now.toISOString()) as { wake_at: string | null } | null;
    return row?.wake_at ?? null;
  }

  /** The latest pending message of a parked item's current task, for the board status line. */
  pendingMessage(issueId: string): string | null {
    const row = this.#db
      .query(
        `SELECT e.result_json FROM stage_cursors c
         JOIN task_executions e
           ON e.issue_id = c.issue_id AND e.stage = c.stage AND e.stage_epoch = c.stage_epoch
          AND e.attempt = c.attempt AND e.task_instance_id = c.task_instance_id
         WHERE c.issue_id = ? AND c.state = 'pending' AND e.state = 'pending'`,
      )
      .get(issueId) as { result_json: string | null } | null;
    if (!row?.result_json) return null;
    const message = (JSON.parse(row.result_json) as { message?: unknown }).message;
    return typeof message === "string" ? message : null;
  }

  listDueWakeups(now: Date): string[] {
    const rows = this.#db
      .query("SELECT issue_id FROM stage_cursors WHERE wake_at IS NOT NULL AND wake_at <= ? ORDER BY wake_at, issue_id")
      .all(now.toISOString()) as Array<{ issue_id: string }>;
    return rows.map((row) => row.issue_id);
  }
}

function toRecord(row: ExecutionRow): TaskExecutionRecord {
  return {
    id: row.id,
    itemId: row.issue_id,
    stage: row.stage,
    stageEpoch: row.stage_epoch,
    attempt: row.attempt,
    list: row.list,
    taskInstanceId: row.task_instance_id,
    idempotencyKey: row.idempotency_key,
    state: row.state,
    recoveryState: row.recovery_state,
    startedAt: row.started_at,
    pendingSince: row.pending_since,
    wakeAt: row.wake_at,
    deadlineAt: row.deadline_at,
    result: row.result_json === null ? null : JSON.parse(row.result_json),
  };
}

function ciGateObservation(row: CiGateObservationRow): CiGateObservation {
  return {
    id: row.id,
    issueId: row.issue_id,
    stage: row.stage,
    retryWindow: row.retry_window,
    taskKey: row.task_key,
    headSha: row.head_sha,
    outcome: row.outcome,
    fingerprint: row.fingerprint,
    checkNames: JSON.parse(row.check_names_json) as string[],
    named: JSON.parse(row.named_json) as string[],
    evidence: JSON.parse(row.evidence_json) as string[],
    changeUrl: row.change_url,
    createdAt: row.created_at,
  };
}

function largestKey(context: TaskContext): string {
  let largest = "";
  let largestSize = -1;
  for (const [key, value] of Object.entries(context)) {
    const size = Buffer.byteLength(JSON.stringify(value) ?? "");
    if (size > largestSize) {
      largest = key;
      largestSize = size;
    }
  }
  return largest;
}
