// The read-only queries behind the Reports view, the finding report and the repository summaries.
// Each returns raw rows; the reports themselves are assembled in src/app.

import type { Database } from "bun:sqlite";

export interface ReportIssueRow { id: string; repository_id: string; source_number: number; title: string; source_state: string; projected_state: string | null }
export interface ReportRunRow { issue_id: string; stage_id: string; status: string; started_at: string; finished_at: string | null; input_tokens: number | null; output_tokens: number | null; cached_tokens: number | null; agent_id: string | null }
/** A run started inside a window; `imported` is 1 for an item done that was never delivered, whose runs no figure counts. */
export interface ReportWindowRunRow { issue_id: string; repository_id: string; stage_id: string; status: string; started_at: string; finished_at: string | null; input_tokens: number | null; output_tokens: number | null; cached_tokens: number | null; imported: number }
/** An item whose last delivery lies inside a window, and when. */
export interface ReportWindowDeliveryRow { issue_id: string; repository_id: string; delivered_at: string }
export interface ReportTransitionRow { issue_id: string; kind: string; from_stage: string | null; to_stage: string | null; status: string; created_at: string }
export interface ReportWaitRow { issue_id: string; stage: string; task_instance_id: string; pending_since: string; updated_at: string }
export interface ReportQuestionRow { issue_id: string; created_at: string; answered_at: string | null; status: string }
export interface ReportEnrollmentRow { issue_id: string; started_at: string }
export interface ReportFindingRow { id: string; issue_id: string; run_id: string | null; provider_key: string | null; author: string; type: string; created_at: string; repository_id: string }
export interface ReportRoundRow { id: string; issue_id: string; repository_id: string; stage_id: string; started_at: string; finished_at: string | null }
export interface ReportDeliveryRow { issue_id: string; repository_id: string; source_number: number; title: string; delivered_at: string }

/** One recorded merge of an item's pull request; `rollup_parent` is 1 for an item that has children. */
export interface ReportMergeRow { issue_id: string; repository_id: string; source_number: number; title: string; merged_at: string; rollup_parent: number }
export interface ReportJourneyRow { id: string; issue_id: string; kind: string; from_stage: string | null; to_stage: string | null; created_at: string; cause: string | null; gate: string | null }
export interface ReportActorEventRow { issue_id: string; type: string; occurred_at: string; actor_kind: string }
export interface ReportClearanceRow { stop_id: string; actor: string }
export interface ReportCiCheckRow { item_id: string; run_id: string; name: string; head_sha: string; started_at: string | null; completed_at: string | null }
export interface ReportScriptCheckRow { id: string; item_id: string; stage_id: string; step_id: string; started_at: string; finished_at: string | null; code_ref: string | null }

export interface ReportMachineStepRow {
  machine: "coordinator" | "worker"; worker_id: string | null; worker_name: string | null; repository_id: string;
  started_at: string; finished_at: string | null; outcome: string | null; waiting_since: string | null;
}

export class ReportQueries {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  issues(): ReportIssueRow[] {
    return this.#db.query("SELECT id, repository_id, source_number, title, source_state, projected_state FROM issues").all() as ReportIssueRow[];
  }

  /** Every run with its summed token usage and the agent its execution event names, oldest first. */
  runs(): ReportRunRow[] {
    // The execution event is among a run's first events, so the walk in sequence order stops early.
    return this.#db.query(`
      SELECT r.issue_id, r.stage_id, r.status, r.started_at, r.finished_at,
             SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens, SUM(u.cached_tokens) AS cached_tokens,
             (SELECT json_extract(e.payload_json, '$.agentId') FROM run_events e
               WHERE e.run_id = r.id AND e.type = 'execution' ORDER BY e.sequence LIMIT 1) AS agent_id
      FROM runs r LEFT JOIN usage_cost_entries u ON u.run_id = r.id
      WHERE r.kind <> 'steering'
      GROUP BY r.id ORDER BY r.started_at`).all() as ReportRunRow[];
  }

  /**
   * The runs that started at or after `since` with their summed token usage, each marked when its item was
   * imported as done (projected done, never delivered). Older runs are not read.
   */
  runsSince(since: string): ReportWindowRunRow[] {
    return this.#db.query(`
      SELECT r.issue_id, i.repository_id, r.stage_id, r.status, r.started_at, r.finished_at,
             SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens, SUM(u.cached_tokens) AS cached_tokens,
             (i.projected_state = 'done' AND NOT EXISTS (
                SELECT 1 FROM stage_transitions d
                 WHERE d.issue_id = r.issue_id AND d.status = 'completed' AND d.kind = 'advance' AND d.from_stage IS NOT NULL AND d.from_stage = d.to_stage)) AS imported
      FROM runs r JOIN issues i ON i.id = r.issue_id LEFT JOIN usage_cost_entries u ON u.run_id = r.id
      WHERE r.kind <> 'steering' AND r.started_at >= ?1
      GROUP BY r.id ORDER BY r.started_at`).all(since) as ReportWindowRunRow[];
  }

  /** The items whose last delivery (an advance from a stage to itself) is at or after `since`, with when it was. */
  deliveredSince(since: string): ReportWindowDeliveryRow[] {
    return this.#db.query(`
      SELECT st.issue_id, i.repository_id, MAX(st.created_at) AS delivered_at
      FROM stage_transitions st JOIN issues i ON i.id = st.issue_id
      WHERE st.status = 'completed' AND st.kind = 'advance' AND st.from_stage IS NOT NULL AND st.from_stage = st.to_stage AND st.created_at >= ?1
      GROUP BY st.issue_id`).all(since) as ReportWindowDeliveryRow[];
  }

  transitions(): ReportTransitionRow[] {
    return this.#db.query(
      "SELECT issue_id, kind, from_stage, to_stage, status, created_at FROM stage_transitions ORDER BY created_at, id",
    ).all() as ReportTransitionRow[];
  }

  /** Task executions that parked on something outside the agent: CI, a deploy, a dependency. */
  waits(): ReportWaitRow[] {
    return this.#db.query(
      "SELECT issue_id, stage, task_instance_id, pending_since, updated_at FROM task_executions WHERE pending_since IS NOT NULL",
    ).all() as ReportWaitRow[];
  }

  /** Every question an agent asked, with when it was answered. */
  questions(): ReportQuestionRow[] {
    return this.#db.query("SELECT issue_id, created_at, answered_at, status FROM questions ORDER BY created_at").all() as ReportQuestionRow[];
  }

  /** When each item was first enrolled. */
  firstEnrollments(): ReportEnrollmentRow[] {
    return this.#db.query("SELECT issue_id, MIN(started_at) AS started_at FROM enrollments GROUP BY issue_id").all() as ReportEnrollmentRow[];
  }

  /** Every finding with its item's repository, optionally limited to one repository and to those created since `since`. */
  findings(repositoryId: string | null, since: string | null): ReportFindingRow[] {
    return this.#db.query(
      `SELECT f.id, f.issue_id, f.run_id, f.provider_key, f.author, f.type, f.created_at, i.repository_id
         FROM findings f JOIN issues i ON i.id = f.issue_id
        WHERE (?1 IS NULL OR i.repository_id = ?1) AND (?2 IS NULL OR f.created_at >= ?2)`,
    ).all(repositoryId, since) as ReportFindingRow[];
  }

  /** The runs of any of the `stages`, optionally limited to one repository and to those started since `since`. */
  stageRuns(stages: readonly string[], repositoryId: string | null, since: string | null): ReportRoundRow[] {
    return this.#db.query(
      `SELECT r.id, r.issue_id, i.repository_id, r.stage_id, r.started_at, r.finished_at
         FROM runs r JOIN issues i ON i.id = r.issue_id
        WHERE r.kind <> 'steering' AND r.stage_id IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR i.repository_id = ?2) AND (?3 IS NULL OR r.started_at >= ?3)`,
    ).all(JSON.stringify(stages), repositoryId, since) as ReportRoundRow[];
  }

  /** Items that finished their last stage (an advance from a stage to itself), newest first. */
  deliveries(): ReportDeliveryRow[] {
    return this.#db.query(`
      SELECT i.id AS issue_id, i.repository_id, i.source_number, i.title,
             MAX(st.created_at) AS delivered_at
      FROM stage_transitions st
      JOIN issues i ON i.id = st.issue_id
      WHERE st.status = 'completed'
        AND st.kind = 'advance'
        AND st.from_stage IS NOT NULL
        AND st.from_stage = st.to_stage
      GROUP BY i.id, i.repository_id, i.source_number, i.title
      ORDER BY delivered_at DESC, i.source_number DESC
    `).all() as ReportDeliveryRow[];
  }

  /**
   * The steps that started since `since` on a machine that is known, of items still stored, optionally of one repository.
   * A step with no recorded machine, or a worker step that lost its worker's identity, is left out.
   */
  machineSteps(repositoryId: string | null, since: string | null): ReportMachineStepRow[] {
    return this.#db.query(
      `SELECT s.machine, s.worker_id, s.worker_name, i.repository_id, s.started_at, s.finished_at, s.outcome, s.waiting_since
         FROM step_executions s JOIN issues i ON i.id = s.item_id
        WHERE (s.machine = 'coordinator' OR (s.machine = 'worker' AND s.worker_id IS NOT NULL AND s.worker_name IS NOT NULL))
          AND (?1 IS NULL OR i.repository_id = ?1) AND (?2 IS NULL OR s.started_at >= ?2)
        ORDER BY s.started_at, s.id`,
    ).all(repositoryId, since) as ReportMachineStepRow[];
  }

  /** Every recorded merge of an item's pull request, optionally of one repository. */
  merges(repositoryId: string | null): ReportMergeRow[] {
    return this.#db.query(
      `SELECT i.id AS issue_id, i.repository_id, i.source_number, i.title, p.merged_at,
              EXISTS (SELECT 1 FROM issue_relationships r WHERE r.parent_id = i.id) AS rollup_parent
         FROM pull_requests p JOIN enrollments e ON e.id = p.enrollment_id JOIN issues i ON i.id = e.issue_id
        WHERE p.merged_at IS NOT NULL AND (?1 IS NULL OR i.repository_id = ?1)`,
    ).all(repositoryId) as ReportMergeRow[];
  }

  /** Every completed transition of every item: stops with their cause, returns with their gate. */
  journey(): ReportJourneyRow[] {
    return this.#db.query(
      "SELECT id, issue_id, kind, from_stage, to_stage, created_at, cause, gate FROM stage_transitions WHERE status = 'completed' ORDER BY created_at, rowid",
    ).all() as ReportJourneyRow[];
  }

  /** The events that show who moved an item on: requeues, answers and edits of the workflow labels. */
  actorEvents(): ReportActorEventRow[] {
    return this.#db.query(
      "SELECT issue_id, type, occurred_at, actor_kind FROM events WHERE type IN ('item.requeued', 'answer.recorded', 'item.workflowLabelsEdited') AND issue_id IS NOT NULL ORDER BY seq",
    ).all() as ReportActorEventRow[];
  }

  /** Who ended each stop, as recorded when the action took effect. */
  clearances(): ReportClearanceRow[] {
    return this.#db.query("SELECT stop_id, actor FROM stop_clearances ORDER BY stop_id").all() as ReportClearanceRow[];
  }

  /** When the event log's earliest retained event of each item was recorded; an item with none is absent. */
  firstEventAt(issueIds: readonly string[]): Map<string, string> {
    const first = this.#db.query("SELECT occurred_at FROM events WHERE seq = (SELECT MIN(seq) FROM events WHERE issue_id = ?)");
    const found = new Map<string, string>();
    for (const id of issueIds) {
      const row = first.get(id) as { occurred_at: string } | null;
      if (row) found.set(id, row.occurred_at);
    }
    return found;
  }

  /** The finished CI check runs the gate observed, with the head each ran on. */
  ciChecks(): ReportCiCheckRow[] {
    return this.#db.query("SELECT item_id, run_id, name, head_sha, started_at, completed_at FROM check_executions ORDER BY completed_at").all() as ReportCiCheckRow[];
  }

  /** The script steps that really ran (a reused result is no run), with the digest of the code they ran on. */
  scriptChecks(): ReportScriptCheckRow[] {
    return this.#db.query(
      "SELECT id, item_id, stage_id, step_id, started_at, finished_at, code_ref FROM step_executions WHERE kind = 'script' AND step_id IS NOT NULL AND reused_from IS NULL",
    ).all() as ReportScriptCheckRow[];
  }
}
