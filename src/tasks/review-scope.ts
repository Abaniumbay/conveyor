// What a review of an item covers. The first review covers the whole change against the base branch.
// A later review covers the item's own changes between the head of the item's last completed review
// and the live head (rebased base commits excluded), and `change.comment` holds new findings to it.

import type { TaskStore } from "./deps";
import { reviewRange, type ChangedFile } from "../workspace/git";

/** The stage whose agent runs are reviews: the baseline moves only when one completes. */
export const REVIEW_STAGE = "review";

export type ReviewScope =
  | {
    kind: "whole-change";
    base: string;
    /** The live change head; null when no change exists. */
    head: string | null;
    /** Why there is no range, when an earlier review exists but its head cannot be used. */
    reason?: string;
  }
  | {
    kind: "range";
    /** The head of the item's last completed review. */
    start: string;
    /** The live change head. */
    end: string;
    /** The branch was rebased: `start` is not an ancestor of `end`. */
    crossesRebase: boolean;
    /** The lines the item itself changed in the range, by the live head's line numbers. */
    changedLines: ChangedFile[];
  };

export interface ReviewScopeDeps {
  store: Pick<TaskStore, "reviewBaselines" | "getActiveWorkspace">;
  issueId: string;
  repository: { baseBranch: string };
}

/** The scope of the item's next review at `head`, from the stored baseline and the repository. It never throws on missing git data. */
export async function reviewScopeOf(deps: ReviewScopeDeps, head: string | null, workspace?: string): Promise<ReviewScope> {
  const base = deps.repository.baseBranch;
  const baseline = deps.store.reviewBaselines().get(deps.issueId);
  if (baseline === null || head === null) return { kind: "whole-change", base, head };
  const path = workspace ?? deps.store.getActiveWorkspace(deps.issueId)?.path;
  const range = path ? await reviewRange(path, base, baseline, head).catch(() => null) : null;
  if (!range) {
    return {
      kind: "whole-change", base, head,
      reason: `The previous review head ${baseline} is unavailable in the repository, so the review has no range.`,
    };
  }
  return { kind: "range", start: baseline, end: head, crossesRebase: range.crossesRebase, changedLines: range.changed };
}

/** Whether a finding at `path` (and `line`) lies in the re-review's changed lines. A path alone counts when the file has any. */
export function inScope(scope: Extract<ReviewScope, { kind: "range" }>, path: string, line: number | undefined): boolean {
  const file = scope.changedLines.find((entry) => entry.path === path);
  if (!file) return false;
  return line === undefined || file.ranges.some(([from, to]) => line >= from && line <= to);
}

/** The scope as the reviewer's prompt states it. */
export function scopeStatement(scope: ReviewScope): string {
  if (scope.kind === "whole-change") {
    return scope.reason
      ? `Review the entire item change relative to the base branch ${scope.base}. ${scope.reason}`
      : `Review the entire item change relative to the base branch ${scope.base}. No review of this item has completed yet, so there is no commit range.`;
  }
  const parts = [`Review range: from commit ${scope.start} to commit ${scope.end}.`];
  if (scope.start === scope.end) {
    parts.push("Nothing changed since the last review, so no line is in scope for a new finding.");
  } else {
    parts.push(
      "Raise new findings only on lines this range changed: `change.comment` refuses a line outside it, except a `security` finding. `change.get` returns the range and the changed lines.",
    );
  }
  if (scope.crossesRebase) {
    parts.push("The range crosses a rebase: do not read a raw diff of these two commits. Inspect the item's own delta with base-only changes excluded; `change.get` lists exactly those lines.");
  }
  parts.push("Still check that every earlier finding marked resolved was really fixed at the current head.");
  return parts.join(" ");
}

/** The refusal `change.comment` gives for a new finding outside the re-review scope. */
export function outOfScopeMessage(scope: Extract<ReviewScope, { kind: "range" }>, path: string, line: number | undefined): string {
  const where = line === undefined ? path : `${path}:${line}`;
  return `${where} is outside the re-review scope (${scope.start}..${scope.end}): only lines the item changed in that range can carry a new finding. `
    + "Nothing was recorded. A problem with an earlier fix or with the change as a whole can be a change-level finding (omit path and line); a security problem can be reported on any line with type security.";
}
