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
   * Records the decision of the review running at `epoch`; repeating it changes nothing. Returns the round.
   * The caller fences the epoch (`ExecutionStore.recordGateDecision`).
   */
  record(issueId: string, epoch: number, at: string): number {
    return this.#db.transaction(() => {
      const existing = this.#db.query("SELECT round FROM review_gate_decisions WHERE issue_id = ? AND stage_epoch = ?").get(issueId, epoch) as { round: number } | null;
      if (existing) return existing.round;
      const round = this.decided(issueId) + 1;
      this.#db.query("INSERT INTO review_gate_decisions(issue_id, stage_epoch, round, decided_at) VALUES (?, ?, ?, ?)").run(issueId, epoch, round, at);
      return round;
    })();
  }

  #epoch(issueId: string): number {
    const row = this.#db.query("SELECT stage_epoch FROM item_contexts WHERE issue_id = ?").get(issueId) as { stage_epoch: number } | null;
    return row?.stage_epoch ?? 0;
  }
}
