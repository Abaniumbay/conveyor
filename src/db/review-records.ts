// Durable review facts. A criterion approval is bound to the change head it was given for: it
// never counts for another head, and the PR checklist is only a projection of these rows.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { eventLog } from "./event-log";

export interface CriterionApproval {
  criterionId: string;
  reviewer: string;
  headSha: string;
  checkedAt: string;
  /** Hash of the criterion text approved; an approval of other text no longer applies. */
  textHash: string;
}

export interface ApprovalCriterion {
  id: string;
  text: string;
}

export const criterionTextHash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Whether an approval applies to this exact criterion at the displayed change head. */
export function isCriterionApprovedAt(
  approvals: ReadonlyMap<string, CriterionApproval>,
  criterion: ApprovalCriterion,
  headSha: string | null,
): boolean {
  const approval = approvals.get(criterion.id);
  return headSha !== null && approval !== undefined &&
    approval.headSha === headSha && approval.textHash === criterionTextHash(criterion.text);
}

interface Row { criterion_id: string; reviewer: string; head_sha: string; checked_at: string; text_hash: string }

export class CriterionApprovals {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** Records the approval, replacing any earlier one for the same criterion. */
  approve(input: CriterionApproval & { issueId: string }): void {
    this.approveAll(input.issueId, [input]);
  }

  /**
   * Records the approvals in one transaction, so a failure leaves none of them. A criterion already approved
   * for the same head and text keeps its record and appends no event; a repeated id is recorded once.
   */
  approveAll(issueId: string, approvals: readonly CriterionApproval[]): void {
    this.#db.transaction(() => {
      const seen = new Set<string>();
      for (const input of approvals) {
        if (seen.has(input.criterionId)) continue;
        seen.add(input.criterionId);
        const held = this.#db.query("SELECT head_sha, text_hash FROM criterion_approvals WHERE issue_id = ? AND criterion_id = ?").get(issueId, input.criterionId) as { head_sha: string; text_hash: string } | null;
        if (held && held.head_sha === input.headSha && held.text_hash === input.textHash) continue;
        this.#db
          .query(`INSERT INTO criterion_approvals(issue_id, criterion_id, reviewer, head_sha, checked_at, text_hash) VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(issue_id, criterion_id) DO UPDATE SET reviewer = excluded.reviewer, head_sha = excluded.head_sha, checked_at = excluded.checked_at, text_hash = excluded.text_hash`)
          .run(issueId, input.criterionId, input.reviewer, input.headSha, input.checkedAt, input.textHash);
        eventLog(this.#db).append("criterion.approvalChanged", { criterionId: input.criterionId, approved: true, headSha: input.headSha }, { issueId });
      }
    })();
  }

  withdraw(issueId: string, criterionId: string): void {
    this.withdrawAll(issueId, [criterionId]);
  }

  /** Removes the approvals in one transaction; a criterion with none appends no event. */
  withdrawAll(issueId: string, criterionIds: readonly string[]): void {
    this.#db.transaction(() => {
      for (const criterionId of new Set(criterionIds)) {
        const removed = this.#db.query("DELETE FROM criterion_approvals WHERE issue_id = ? AND criterion_id = ?").run(issueId, criterionId);
        if (removed.changes > 0) eventLog(this.#db).append("criterion.approvalChanged", { criterionId, approved: false, headSha: null }, { issueId });
      }
    })();
  }

  list(issueId: string): CriterionApproval[] {
    const rows = this.#db.query("SELECT * FROM criterion_approvals WHERE issue_id = ? ORDER BY criterion_id").all(issueId) as Row[];
    return rows.map((row) => ({ criterionId: row.criterion_id, reviewer: row.reviewer, headSha: row.head_sha, checkedAt: row.checked_at, textHash: row.text_hash }));
  }
}

/** The head each item's last completed review covered; the next review of the item starts from it. */
export class ReviewBaselines {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** Records the head a completed review covered, replacing the earlier one; nothing changes (and no event) when it is already the baseline. */
  record(issueId: string, headSha: string): void {
    this.#db.transaction(() => {
      if (this.get(issueId) === headSha) return;
      this.#db
        .query(`INSERT INTO review_baselines(issue_id, head_sha) VALUES (?, ?)
                ON CONFLICT(issue_id) DO UPDATE SET head_sha = excluded.head_sha`)
        .run(issueId, headSha);
      eventLog(this.#db).append("review.baselineRecorded", {}, { issueId });
    })();
  }

  /** The head of the item's last completed review; null when none completed. */
  get(issueId: string): string | null {
    const row = this.#db.query("SELECT head_sha FROM review_baselines WHERE issue_id = ?").get(issueId) as { head_sha: string } | null;
    return row?.head_sha ?? null;
  }
}

/** The commits of an item when it entered its current stage: its worktree head and the head published on its change (null when there was none). */
export interface StageEntryHeads {
  stage: string;
  worktreeHead: string | null;
  publishedHead: string | null;
}

/** The starting point of the item's current stage, for the checks that compare the code at the stage's exit with it. */
export class StageEntryBaselines {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** Takes a new starting point for the item's entry into `heads.stage`, replacing the one of an earlier entry. */
  record(issueId: string, heads: StageEntryHeads): void {
    this.#db
      .query(`INSERT INTO stage_entry_heads(issue_id, stage, worktree_head, published_head) VALUES (?, ?, ?, ?)
              ON CONFLICT(issue_id) DO UPDATE SET stage = excluded.stage, worktree_head = excluded.worktree_head, published_head = excluded.published_head`)
      .run(issueId, heads.stage, heads.worktreeHead, heads.publishedHead);
  }

  /** Ends the item's starting point, when it leaves the stage it belongs to. */
  clear(issueId: string): void {
    this.#db.query("DELETE FROM stage_entry_heads WHERE issue_id = ?").run(issueId);
  }

  /** The starting point of the item's current entry into `stage`; null when it was not taken, or belongs to another stage. */
  get(issueId: string, stage: string): StageEntryHeads | null {
    const row = this.#db.query("SELECT stage, worktree_head, published_head FROM stage_entry_heads WHERE issue_id = ? AND stage = ?")
      .get(issueId, stage) as { stage: string; worktree_head: string | null; published_head: string | null } | null;
    return row ? { stage: row.stage, worktreeHead: row.worktree_head, publishedHead: row.published_head } : null;
  }
}
