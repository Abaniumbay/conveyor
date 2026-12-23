// Items that wait too long for the item source to show the stage Conveyor moved them to (#979).
// The wait normally ends with the next reconcile. One that lasts holds a slot while the item looks
// active, so `conveyor status` and the dashboard's Needs you list both name it, by this one rule.

import type { StoredIssue, StoredStageState } from "../db/store";
import type { AwaitingSourceViewModel } from "../web/types";

/** Three reconcile intervals at their default of 5 minutes. */
export const AWAITING_SOURCE_ATTENTION_MS = 15 * 60_000;

/** Items that left, ended or were paused by a person: nobody expects the source to move them on. */
const NOT_EXPECTED_TO_MOVE: ReadonlySet<string> = new Set(["unlisted", "paused", "closed", "done", "completed"]);

/** Whether the stage state is an `awaiting-source` entered more than the threshold before `now`. */
export function awaitsSourceTooLong(state: Pick<StoredStageState, "status" | "updatedAt">, now: number): boolean {
  return state.status === "awaiting-source" && now - Date.parse(state.updatedAt) > AWAITING_SOURCE_ATTENTION_MS;
}

/**
 * The stage an item has awaited its source at for too long, and since when; null otherwise. The
 * stage is the one it moves to: the projection can still show the one it left. A repeated write of
 * the same stage state keeps `updatedAt`, so it is the time the wait began.
 */
export function longSourceWait(issue: Pick<StoredIssue, "projectedState">, state: StoredStageState | null | undefined, now: number): AwaitingSourceViewModel | null {
  if (!state || NOT_EXPECTED_TO_MOVE.has(issue.projectedState ?? "") || !awaitsSourceTooLong(state, now)) return null;
  return { stage: state.stageId, since: state.updatedAt };
}
