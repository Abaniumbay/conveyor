// Review rounds: a review is a round once it has reached its finding gate's decision (pass or fail).
// A review that was interrupted, or failed before the gate, is not a round. The decisions are stored,
// one per review stage epoch, so a restart and a repeated gate run keep the numbering.

import type { Database } from "bun:sqlite";

export class ReviewRounds {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** How many reviews of the item reached a decision. */
  decided(issueId: string): number {
    return (this.#db.query("SELECT COUNT(*) AS n FROM review_gate_decisions WHERE issue_id = ?").get(issueId) as { n: number }).n;
  }

  /** The round the finding gate decides in the item's current stage entry: its recorded round, else the next one. */
  current(issueId: string): number {
    const epoch = this.#epoch(issueId);
    const row = this.#db.query("SELECT round FROM review_gate_decisions WHERE issue_id = ? AND stage_epoch = ?").get(issueId, epoch) as { round: number } | null;
    return row?.round ?? this.decided(issueId) + 1;
  }

  /**
   * Records the decision of the review running at `epoch` with the findings that blocked it; repeating it changes nothing.
   * Returns the round. The caller runs it in the transaction that fences the epoch and stores the gate's outcome.
   */
  record(issueId: string, epoch: number, at: string, blockers: readonly string[]): number {
    return this.#db.transaction(() => {
      const existing = this.#db.query("SELECT round FROM review_gate_decisions WHERE issue_id = ? AND stage_epoch = ?").get(issueId, epoch) as { round: number } | null;
      if (existing) return existing.round;
      const round = this.decided(issueId) + 1;
      this.#db.query("INSERT INTO review_gate_decisions(issue_id, stage_epoch, round, decided_at, blockers) VALUES (?, ?, ?, ?, ?)").run(issueId, epoch, round, at, JSON.stringify(blockers));
      return round;
    })();
  }

  /** The latest decision: its round and the findings that blocked it; null before any review decided. */
  latest(issueId: string): { round: number; blockers: string[] } | null {
    const row = this.#db.query("SELECT round, blockers FROM review_gate_decisions WHERE issue_id = ? ORDER BY round DESC LIMIT 1").get(issueId) as { round: number; blockers: string } | null;
    return row ? { round: row.round, blockers: JSON.parse(row.blockers) as string[] } : null;
  }

  #epoch(issueId: string): number {
    const row = this.#db.query("SELECT stage_epoch FROM item_contexts WHERE issue_id = ?").get(issueId) as { stage_epoch: number } | null;
    return row?.stage_epoch ?? 0;
  }
}
