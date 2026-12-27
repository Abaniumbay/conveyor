// The explanation of an item's stop and what Conveyor remembers about stops (#1067): the Operator's recorded
// explanation of the current stop, the stage and change head of each stop (to tell a repeated stop), and the
// retry an owner chose for later. Rows belong to one stop; a stop that is no longer current shows none.

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import type { RecordedExplanation, RecordedOption } from "../core/stop-explanation";
import { eventLog } from "./event-log";

interface ExplanationRow {
  stop_id: string; what_happened: string; cause: string; certainty: string; holds_up: string; who_acts: string; options_json: string;
}
interface ContextRow { stop_id: string; stage: string | null; head_sha: string | null; retried: number }

export interface ScheduledRetry { id: string; issueId: string; stopId: string; note: string; actor: string; runAt: string }

export class StopExplanations {
  readonly #db: Database;
  readonly #events: ReturnType<typeof eventLog>;
  /** The item's current stop: its latest completed transition, when that one is a stop. */
  readonly #currentStop: (issueId: string) => string | null;

  /** Whether a stop's notification waits for its explanation (a steering agent writes one). */
  #expectSummaries = false;

  constructor(db: Database, currentStop: (issueId: string) => string | null) {
    this.#db = db;
    this.#events = eventLog(db);
    this.#currentStop = currentStop;
  }

  /** Set once by the service: with a steering agent, a stop's notification waits for its explanation run. */
  expectSummaries(on: boolean): void { this.#expectSummaries = on; }

  /** Binds a stop's push event to the item's current stop, when no other event announces that stop; holds it while a summary is expected. */
  bindPushToCurrentStop(eventId: string, issueId: string): void {
    const stopId = this.#currentStop(issueId);
    // A stop that came from the source's labels has no run to wait for; its notification stays unbound.
    if (stopId === null || stopId.startsWith("source:")) return;
    if (this.#db.query("SELECT 1 FROM push_event_stops WHERE stop_id = ? AND event_id <> ?").get(stopId, eventId)) return;
    this.#db.query("INSERT OR REPLACE INTO push_event_stops(event_id, stop_id, held) VALUES (?, ?, ?)").run(eventId, stopId, this.#expectSummaries ? 1 : 0);
  }

  /** A stop was journaled after its projection already queued the notification: the newest unbound one announces it. */
  bindPushToStop(issueId: string, stopId: string): void {
    const row = this.#db.query(`SELECT e.id FROM push_events e WHERE e.target = ? AND e.category = 'stopped'
        AND NOT EXISTS (SELECT 1 FROM push_event_stops s WHERE s.event_id = e.id)
        AND e.created_at >= (SELECT COALESCE(projection_changed_at, '') FROM issues WHERE id = ?) ORDER BY e.created_at DESC, e.id DESC LIMIT 1`)
      .get(issueId, issueId) as { id: string } | null;
    if (!row) return;
    this.#db.query("INSERT INTO push_event_stops(event_id, stop_id, held) VALUES (?, ?, ?)").run(row.id, stopId, this.#expectSummaries ? 1 : 0);
  }

  /** The stop's explanation run ended (recorded, failed or timed out): its notification may go. */
  releasePush(issueId: string, stopId: string): void {
    this.#db.query("UPDATE push_event_stops SET held = 0 WHERE stop_id = ? AND event_id IN (SELECT id FROM push_events WHERE target = ?)").run(stopId, issueId);
  }

  /** A restart ends every run: no notification waits for one. */
  releaseAllPush(): void {
    this.#db.query("UPDATE push_event_stops SET held = 0 WHERE held = 1").run();
  }

  /** Stores the explanation of the item's current stop, replacing an earlier one. Refused for any other stop. */
  record(issueId: string, stopId: string, explanation: RecordedExplanation): void {
    this.#db.transaction(() => {
      if (this.#currentStop(issueId) !== stopId) throw new Error(`Stop ${stopId} is not the current stop of ${issueId}`);
      const before = this.get(issueId, stopId);
      if (before !== null && JSON.stringify(before) === JSON.stringify(explanation)) return;
      this.#db.query(
        `INSERT INTO item_stop_explanations(issue_id, stop_id, what_happened, cause, certainty, holds_up, who_acts, options_json, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(issue_id) DO UPDATE SET stop_id = excluded.stop_id, what_happened = excluded.what_happened, cause = excluded.cause,
           certainty = excluded.certainty, holds_up = excluded.holds_up, who_acts = excluded.who_acts, options_json = excluded.options_json,
           recorded_at = excluded.recorded_at`,
      ).run(issueId, stopId, explanation.whatHappened, explanation.cause, explanation.certainty, explanation.holdsUp, explanation.whoActs,
        JSON.stringify(explanation.options), new Date().toISOString());
      this.#events.append("item.stopExplanationRecorded", { stopId }, { issueId });
      this.releasePush(issueId, stopId);
    })();
  }

  /** Whether the Operator's run for that stop failed or timed out (its run left an `operator.stopSummaryFailed` event); never without an Operator configured. */
  summaryFailed(issueId: string, stopId: string): boolean {
    if (!this.#expectSummaries) return false;
    return this.#db.query(
      `SELECT 1 FROM runs r JOIN run_events e ON e.run_id = r.id
       WHERE r.issue_id = ? AND r.kind = 'steering' AND e.type = 'operator.stopSummaryFailed' AND json_extract(e.payload_json, '$.stopId') = ? LIMIT 1`,
    ).get(issueId, stopId) !== null;
  }

  /** Removes what was recorded for one stop (a failed run leaves none). */
  clear(issueId: string, stopId: string): void {
    this.#db.transaction(() => {
      const removed = this.#db.query("DELETE FROM item_stop_explanations WHERE issue_id = ? AND stop_id = ?").run(issueId, stopId);
      if (removed.changes > 0) this.#events.append("item.stopExplanationCleared", { stopId }, { issueId });
    })();
  }

  /** The explanation recorded for that stop; null when none was. */
  get(issueId: string, stopId: string): RecordedExplanation | null {
    const row = this.#db.query("SELECT * FROM item_stop_explanations WHERE issue_id = ? AND stop_id = ?").get(issueId, stopId) as ExplanationRow | null;
    if (!row) return null;
    return {
      whatHappened: row.what_happened, cause: row.cause, certainty: row.certainty as RecordedExplanation["certainty"],
      holdsUp: row.holds_up, whoActs: row.who_acts, options: JSON.parse(row.options_json) as RecordedOption[],
    };
  }

  /**
   * Remembers a completed stop's stage and the change head Conveyor last observed for the item: the newest of the
   * head it saw on the change and the head of its newest indicator. A head that was never observed stays null, which
   * is no evidence that the change stayed the same.
   */
  recordStop(issueId: string, stopId: string, stage: string | null): void {
    const indicator = this.#db.query("SELECT head_sha, observed_at FROM item_indicators WHERE issue_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1")
      .get(issueId) as { head_sha: string; observed_at: string } | null;
    const observed = this.#db.query("SELECT payload_json, occurred_at FROM events WHERE issue_id = ? AND type = 'change.headObserved' ORDER BY seq DESC LIMIT 1")
      .get(issueId) as { payload_json: string; occurred_at: string } | null;
    const head = observed && (!indicator || observed.occurred_at >= indicator.observed_at)
      ? (JSON.parse(observed.payload_json) as { headSha: string }).headSha
      : indicator?.head_sha ?? null;
    this.#db.query("INSERT OR IGNORE INTO item_stop_context(stop_id, issue_id, stage, head_sha) VALUES (?, ?, ?, ?)")
      .run(stopId, issueId, stage, head);
  }

  /** Notes that the item was retried after its current stop. */
  markRetried(issueId: string): void {
    const stopId = this.#currentStop(issueId);
    if (stopId !== null) this.#db.query("UPDATE item_stop_context SET retried = 1 WHERE stop_id = ?").run(stopId);
  }

  /** Whether the stop is the same stage stopping again after a retry, with the same change head as the stop before. */
  repeated(issueId: string, stopId: string): boolean {
    const current = this.#db.query("SELECT rowid AS position, * FROM item_stop_context WHERE stop_id = ?").get(stopId) as (ContextRow & { position: number }) | null;
    if (!current) return false;
    const previous = this.#db.query("SELECT * FROM item_stop_context WHERE issue_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1")
      .get(issueId, current.position) as ContextRow | null;
    // A head that was not observed at either stop is no evidence that the change stayed the same.
    return previous !== null && previous.retried === 1 && previous.stage === current.stage && current.head_sha !== null && previous.head_sha === current.head_sha;
  }

  /** Stores the retry chosen for later, replacing the item's earlier one. */
  schedule(input: { issueId: string; stopId: string; note: string; actor: string; runAt: string }): ScheduledRetry {
    const id = randomUUID();
    this.#db.transaction(() => {
      this.#db.query("DELETE FROM item_scheduled_retries WHERE issue_id = ?").run(input.issueId);
      this.#db.query("INSERT INTO item_scheduled_retries(id, issue_id, stop_id, note, actor, run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, input.issueId, input.stopId, input.note, input.actor, input.runAt, new Date().toISOString());
      this.#events.append("item.retryScheduled", { stopId: input.stopId, runAt: input.runAt }, { issueId: input.issueId });
    })();
    return { id, ...input };
  }

  /** The retry waiting for the item's stop, if one is. */
  pendingRetry(issueId: string, stopId: string): ScheduledRetry | null {
    const row = this.#db.query("SELECT * FROM item_scheduled_retries WHERE issue_id = ? AND stop_id = ?").get(issueId, stopId) as Record<string, string> | null;
    return row ? toScheduled(row) : null;
  }

  /** The retries whose time has come. */
  due(now: Date): ScheduledRetry[] {
    return (this.#db.query("SELECT * FROM item_scheduled_retries WHERE run_at <= ? ORDER BY run_at, id").all(now.toISOString()) as Array<Record<string, string>>).map(toScheduled);
  }

  /** The time of the earliest waiting retry. */
  nextRunAt(): string | null {
    return (this.#db.query("SELECT MIN(run_at) AS next FROM item_scheduled_retries").get() as { next: string | null }).next;
  }

  /** Moves a waiting retry to a later time (the source could not be reached when it was due). */
  postpone(retry: ScheduledRetry, runAt: string): void {
    this.#db.query("UPDATE item_scheduled_retries SET run_at = ? WHERE id = ?").run(runAt, retry.id);
  }

  /** Ends a scheduled retry: it ran, or it was not carried out because the item had moved on. */
  finish(retry: ScheduledRetry, outcome: "ran" | "moved-on"): void {
    this.#db.transaction(() => {
      const removed = this.#db.query("DELETE FROM item_scheduled_retries WHERE id = ?").run(retry.id);
      if (removed.changes > 0) this.#events.append("item.retryScheduleEnded", { stopId: retry.stopId, outcome }, { issueId: retry.issueId });
    })();
  }

  /** Whether the stop's retry is still waiting under that id. */
  isWaiting(retry: ScheduledRetry): boolean {
    return this.#db.query("SELECT 1 FROM item_scheduled_retries WHERE id = ?").get(retry.id) !== null;
  }
}

function toScheduled(row: Record<string, string>): ScheduledRetry {
  return { id: row.id!, issueId: row.issue_id!, stopId: row.stop_id!, note: row.note!, actor: row.actor!, runAt: row.run_at! };
}
