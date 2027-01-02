import type { Database } from "bun:sqlite";

import { eventLog } from "./event-log";

export type OperatorDecisionKind = "answer" | "approval";
/** `decided` is the Operator's decision as made; `changed` and `withdrawn` are the owner's later correction of it. */
export type OperatorDecisionState = "decided" | "changed" | "withdrawn";

/** One thing the Operator decided for the owner: an answer to a question or an approval of a gate at one head. */
export interface OperatorDecision {
  id: number;
  key: string;
  issueId: string;
  kind: OperatorDecisionKind;
  /** The question id, or the gate id. */
  ref: string;
  stageId: string | null;
  /** The question's prompt, or the gate's description. */
  subject: string;
  choice: string;
  reason: string;
  headSha: string | null;
  /** The visit of the gate the approval was given for. */
  stageEpoch: number | null;
  attempt: number | null;
  state: OperatorDecisionState;
  createdAt: string;
  changedAt: string | null;
}

export interface OperatorDecisionInput {
  key: string;
  issueId: string;
  kind: OperatorDecisionKind;
  ref: string;
  stageId: string | null;
  subject: string;
  choice: string;
  reason: string;
  headSha?: string | null;
  stageEpoch?: number | null;
  attempt?: number | null;
  createdAt: string;
}

/** A question the Operator handed to the owner: what category keeps it theirs, and the option it recommends. */
export interface QuestionHandover {
  questionId: string;
  category: string;
  recommended: string;
  reason: string;
  createdAt: string;
}

interface DecisionRow {
  id: number; key: string; issue_id: string; kind: string; ref: string; stage_id: string | null; subject: string; choice: string; reason: string;
  head_sha: string | null; stage_epoch: number | null; attempt: number | null; state: string; created_at: string; changed_at: string | null;
}
interface HandoverRow { question_id: string; category: string; recommended: string; reason: string; created_at: string }

const COLUMNS = "id, key, issue_id, kind, ref, stage_id, subject, choice, reason, head_sha, stage_epoch, attempt, state, created_at, changed_at";

const decisionOf = (row: DecisionRow): OperatorDecision => ({
  id: row.id, key: row.key, issueId: row.issue_id, kind: row.kind as OperatorDecisionKind, ref: row.ref, stageId: row.stage_id, subject: row.subject,
  choice: row.choice, reason: row.reason, headSha: row.head_sha, stageEpoch: row.stage_epoch, attempt: row.attempt,
  state: row.state as OperatorDecisionState, createdAt: row.created_at, changedAt: row.changed_at,
});

/** The decisions the Operator made for the owner and the questions it handed over. */
export class OperatorDecisions {
  constructor(private readonly database: Database) {}

  /** Returns false, and records nothing, when the decision with this key is already recorded. */
  record(input: OperatorDecisionInput): boolean {
    return this.database.transaction(() => {
      const result = this.database.query(
        `INSERT INTO operator_decisions(key, issue_id, kind, ref, stage_id, subject, choice, reason, head_sha, stage_epoch, attempt, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'decided', ?) ON CONFLICT(key) DO NOTHING`,
      ).run(input.key, input.issueId, input.kind, input.ref, input.stageId, input.subject, input.choice, input.reason, input.headSha ?? null, input.stageEpoch ?? null, input.attempt ?? null, input.createdAt);
      if (result.changes > 0) eventLog(this.database).append("operator.decisionRecorded", { kind: input.kind, ref: input.ref }, { issueId: input.issueId });
      return result.changes > 0;
    })();
  }

  /** Every decision, newest first. */
  list(): OperatorDecision[] {
    return (this.database.query(`SELECT ${COLUMNS} FROM operator_decisions WHERE id > 0 ORDER BY id DESC LIMIT 200`).all() as DecisionRow[]).map(decisionOf);
  }

  get(id: number): OperatorDecision | null {
    const row = this.database.query(`SELECT ${COLUMNS} FROM operator_decisions WHERE id = ?`).get(id) as DecisionRow | null;
    return row === null ? null : decisionOf(row);
  }

  /** The owner changed an answer or withdrew an approval; false when the decision was already corrected. */
  markCorrected(id: number, state: "changed" | "withdrawn", at: string): boolean {
    return this.database.transaction(() => {
      const row = this.database.query(`SELECT ${COLUMNS} FROM operator_decisions WHERE id = ?`).get(id) as DecisionRow | null;
      if (row === null || row.state !== "decided") return false;
      this.database.query("UPDATE operator_decisions SET state = ?, changed_at = ? WHERE id = ?").run(state, at, id);
      // A withdrawn approval stops counting: its head receipt goes, in the same transaction.
      if (state === "withdrawn" && row.stage_id !== null && row.head_sha !== null) {
        this.database.query(
          "DELETE FROM manual_gate_head_approvals WHERE issue_id = ? AND stage_id = ? AND gate_id = ? AND stage_epoch = ? AND attempt = ? AND head_sha = ?",
        ).run(row.issue_id, row.stage_id, row.ref, row.stage_epoch, row.attempt, row.head_sha);
      }
      eventLog(this.database).append("operator.decisionCorrected", { kind: row.kind as OperatorDecisionKind, ref: row.ref, state }, { issueId: row.issue_id });
      return true;
    })();
  }

  /** The owner gave another option to a question the Operator answered: the stored answer, the conversation and the decision change together. */
  changeAnswer(input: { id: number; source: string; choice: string; actor: { id: string; name: string }; stageId: string | null; message: string; at: string }): boolean {
    return this.database.transaction(() => {
      const row = this.database.query(`SELECT ${COLUMNS} FROM operator_decisions WHERE id = ?`).get(input.id) as DecisionRow | null;
      if (row === null || row.kind !== "answer" || row.state !== "decided") return false;
      this.database.query("UPDATE answers SET source = ?, answer_json = ? WHERE question_id = ?").run(input.source, JSON.stringify({ answer: input.choice }), row.ref);
      // A question owns one conversation message (its answer), so the change is a message of its own.
      const inserted = this.database.query(
        `INSERT INTO conversation_messages(issue_id, run_id, stage_id, question_id, actor_type, actor_id, actor_name, actor_title, message, created_at)
         VALUES (?, NULL, ?, NULL, 'user', ?, ?, 'Superuser', ?, ?)`,
      ).run(row.issue_id, input.stageId, input.actor.id, input.actor.name, input.message, input.at);
      eventLog(this.database).append("message.posted", { messageId: String(inserted.lastInsertRowid), role: "user" }, { issueId: row.issue_id });
      this.database.query("UPDATE operator_decisions SET state = 'changed', changed_at = ? WHERE id = ?").run(input.at, input.id);
      eventLog(this.database).append("operator.decisionCorrected", { kind: "answer", ref: row.ref, state: "changed" }, { issueId: row.issue_id });
      return true;
    })();
  }

  /** Whether the owner withdrew an Operator approval of this gate at this head: the Operator may not approve it again. */
  hasWithdrawnApproval(issueId: string, gateId: string, headSha: string): boolean {
    return this.database.query(
      "SELECT 1 FROM operator_decisions WHERE issue_id = ? AND kind = 'approval' AND ref = ? AND head_sha = ? AND state = 'withdrawn'",
    ).get(issueId, gateId, headSha) !== null;
  }

  /** Returns false when the question was already handed over. */
  recordHandover(input: QuestionHandover & { issueId: string }): boolean {
    return this.database.transaction(() => {
      const result = this.database.query(
        "INSERT INTO question_handovers(question_id, category, recommended, reason, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(question_id) DO NOTHING",
      ).run(input.questionId, input.category, input.recommended, input.reason, input.createdAt);
      if (result.changes > 0) eventLog(this.database).append("operator.questionHandedOver", { questionId: input.questionId, category: input.category }, { issueId: input.issueId });
      return result.changes > 0;
    })();
  }

  getHandover(questionId: string): QuestionHandover | null {
    const row = this.database.query("SELECT question_id, category, recommended, reason, created_at FROM question_handovers WHERE question_id = ?").get(questionId) as HandoverRow | null;
    return row === null ? null : { questionId: row.question_id, category: row.category, recommended: row.recommended, reason: row.reason, createdAt: row.created_at };
  }
}
