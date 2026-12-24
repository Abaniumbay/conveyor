/** The projected states in which an item has nothing left to do or is no longer one of Conveyor's. */
const NOT_PROMOTABLE_STATES: ReadonlySet<string> = new Set(["done", "completed", "unlisted", "inconsistent", "rejected"]);

/**
 * Whether an operator may promote the item: it is enrolled (it has a stage), unfinished and a leaf. A roll-up parent
 * runs no stage of its own, so promoting it would change nothing.
 */
export function promotableIssue(issue: { projectedStage: string | null; projectedState: string | null }, childCount: number): boolean {
  return issue.projectedStage !== null && childCount === 0 && !NOT_PROMOTABLE_STATES.has(issue.projectedState ?? "");
}

/** Promoted items first, the one promoted first before the others; otherwise `0`. */
export function comparePromotion(left: number | null | undefined, right: number | null | undefined): number {
  if (left == null) return right == null ? 0 : 1;
  return right == null ? -1 : left - right;
}
