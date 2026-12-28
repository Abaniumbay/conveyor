// Where each agent run and each script step ran: on the coordinator, or on a worker held by its id and the name it had at
// that time, so a later revoke or a reused name changes nothing of what is shown. Rows are written from the execution
// path and never from worker leases; what ran before this record existed has no row.

import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

import { eventLog } from "./event-log";
import { StaleEpochError } from "./journal";

export type ExecutionMachine = { kind: "coordinator" } | { kind: "worker"; workerId: string; name: string };
/** How a step execution ended; `lost` is a worker lost together with the job. */
export type ExecutionOutcome = "done" | "failed" | "interrupted" | "lost";

export interface StepExecution {
  id: string;
  itemId: string;
  stageId: string;
  stepId: string | null;
  kind: "agent" | "script";
  /** The agent run this is the execution of; null for a script step. */
  runId: string | null;
  /** Null while it is not known where it runs, and for what ran before this record existed. */
  machine: ExecutionMachine | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: ExecutionOutcome | null;
  /** The successful execution whose result this one reused instead of running; null for an execution that ran. */
  reusedFrom: string | null;
}

/** The last successful result of an opted-in script step, and what it ran on. */
export interface ReusableResult {
  executionId: string;
  /** A digest of the step's inputs; the inputs themselves are never stored. */
  fingerprint: string;
  /** For a step that ran on a worker: the worker and the image the engine there had selected. */
  worker: { id: string; imageId: string } | null;
  result: unknown;
}

export interface StepExecutionStart {
  itemId: string;
  stageId: string;
  stepId: string | null;
  kind: "agent" | "script";
  runId?: string | null;
  machine?: ExecutionMachine | null;
  /** Identifies the attempt the step belongs to: a wait recorded for it ends when the step starts. */
  attemptKey?: string | null;
}

interface Row {
  id: string; item_id: string; stage_id: string; step_id: string | null; kind: "agent" | "script"; run_id: string | null;
  machine: "coordinator" | "worker" | null; worker_id: string | null; worker_name: string | null;
  started_at: string; finished_at: string | null; outcome: ExecutionOutcome | null; reused_from: string | null;
}

const executionOf = (row: Row): StepExecution => ({
  id: row.id, itemId: row.item_id, stageId: row.stage_id, stepId: row.step_id, kind: row.kind, runId: row.run_id,
  machine: row.machine === "coordinator" ? { kind: "coordinator" }
    : row.machine === "worker" && row.worker_id !== null && row.worker_name !== null ? { kind: "worker", workerId: row.worker_id, name: row.worker_name }
    : null,
  startedAt: row.started_at, finishedAt: row.finished_at, outcome: row.outcome, reusedFrom: row.reused_from,
});
const now = () => new Date().toISOString();

const columns = (machine: ExecutionMachine | null) => [
  machine?.kind ?? null, machine?.kind === "worker" ? machine.workerId : null, machine?.kind === "worker" ? machine.name : null,
];

export class StepExecutions {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** Records that a step started; returns its id. */
  start(input: StepExecutionStart): string {
    const id = randomUUID();
    this.#db.transaction(() => {
      // A wait that this step ends moves onto its record.
      const wait = input.stepId !== null && input.attemptKey
        ? this.#db.query("SELECT since FROM step_worker_waits WHERE item_id = ? AND stage_id = ? AND step_id = ? AND attempt_key = ?")
          .get(input.itemId, input.stageId, input.stepId, input.attemptKey) as { since: string } | null
        : null;
      this.#db.query(`INSERT INTO step_executions (id, item_id, stage_id, step_id, kind, run_id, machine, worker_id, worker_name, started_at, waiting_since)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.itemId, input.stageId, input.stepId, input.kind, input.runId ?? null, ...columns(input.machine ?? null), now(), wait?.since ?? null);
      // It ends once the step is placed; a step that is discarded for want of a worker leaves it for its next attempt.
      if (wait && input.stepId !== null && input.machine) this.#endWait(input.itemId, input.stageId, input.stepId, wait.since);
      eventLog(this.#db).append("step.started", { executionId: id, kind: input.kind, stage: input.stageId }, { issueId: input.itemId });
    })();
    return id;
  }

  /** Records that a step found no worker; a wait already recorded for the same attempt keeps its first time. */
  waitForWorker(step: { itemId: string; stageId: string; stepId: string; attemptKey: string }): void {
    this.#db.transaction(() => {
      const inserted = this.#db.query(`INSERT OR IGNORE INTO step_worker_waits (item_id, stage_id, step_id, attempt_key, since) VALUES (?, ?, ?, ?, ?)`)
        .run(step.itemId, step.stageId, step.stepId, step.attemptKey, now());
      if (inserted.changes > 0) eventLog(this.#db).append("step.waiting", { stage: step.stageId }, { issueId: step.itemId });
    })();
  }

  #endWait(itemId: string, stageId: string, stepId: string, since: string): void {
    this.#db.query("DELETE FROM step_worker_waits WHERE item_id = ? AND stage_id = ? AND step_id = ? AND since = ?").run(itemId, stageId, stepId, since);
  }

  /** Records the machine a started step runs on, once it is known. */
  setMachine(id: string, machine: ExecutionMachine): void {
    this.#db.transaction(() => {
      const row = this.#db.query("SELECT item_id, stage_id, step_id, waiting_since FROM step_executions WHERE id = ? AND finished_at IS NULL").get(id) as
        { item_id: string; stage_id: string; step_id: string | null; waiting_since: string | null } | null;
      if (!row) return;
      if (row.step_id !== null && row.waiting_since !== null) this.#endWait(row.item_id, row.stage_id, row.step_id, row.waiting_since);
      this.#db.query("UPDATE step_executions SET machine = ?, worker_id = ?, worker_name = ? WHERE id = ?").run(...columns(machine), id);
      eventLog(this.#db).append("step.placed", { executionId: id, machine: machine.kind }, { issueId: row.item_id });
    })();
  }

  /** Records a digest of the code a started step runs on, for telling a repeat without a code change from a run on new code. */
  setCodeRef(id: string, codeRef: string): void {
    this.#db.query("UPDATE step_executions SET code_ref = ? WHERE id = ?").run(codeRef, id);
  }

  /** Records how a step ended; false when it already had ended. */
  finish(id: string, outcome: ExecutionOutcome): boolean {
    return this.#db.transaction(() => {
      const row = this.#db.query("SELECT item_id FROM step_executions WHERE id = ? AND finished_at IS NULL").get(id) as { item_id: string } | null;
      if (!row) return false;
      this.#db.query("UPDATE step_executions SET finished_at = ?, outcome = ? WHERE id = ?").run(now(), outcome, id);
      eventLog(this.#db).append("step.finished", { executionId: id, outcome }, { issueId: row.item_id });
      return true;
    })();
  }

  /** Records the warning that a process of the step's container was killed for memory; once per execution. `memory` is the container's limit in bytes, `peak` the highest use its record shows; each is null when not known. */
  memoryKilled(id: string, memory: number | null, peak: number | null): void {
    this.#db.transaction(() => {
      const row = this.#db.query("SELECT item_id, stage_id, kind, run_id FROM step_executions WHERE id = ?").get(id) as { item_id: string; stage_id: string; kind: "agent" | "script"; run_id: string | null } | null;
      if (!row) return;
      const recorded = this.#db.query("SELECT 1 FROM events WHERE type = 'step.memoryKilled' AND issue_id = ? AND json_extract(payload_json, '$.executionId') = ?").get(row.item_id, id);
      if (recorded) return;
      eventLog(this.#db).append("step.memoryKilled", { executionId: id, kind: row.kind, stage: row.stage_id, runId: row.run_id, memory: memory !== null && memory > 0 ? memory : null, peak: peak !== null && peak > 0 ? peak : null }, { issueId: row.item_id });
    })();
  }

  /** Whether the item's latest agent run before `exceptRunId` had a process of its container killed for memory. */
  previousRunKilledForMemory(itemId: string, exceptRunId: string): boolean {
    const previous = this.#db.query("SELECT id FROM step_executions WHERE item_id = ? AND kind = 'agent' AND run_id IS NOT ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(itemId, exceptRunId) as { id: string } | null;
    if (!previous) return false;
    return this.#db.query("SELECT 1 FROM events WHERE type = 'step.memoryKilled' AND issue_id = ? AND json_extract(payload_json, '$.executionId') = ?").get(itemId, previous.id) !== null;
  }

  /** Drops a step that did not end and never ran; nothing else is touched. */
  discard(id: string): void {
    this.#db.transaction(() => {
      const row = this.#db.query("SELECT item_id FROM step_executions WHERE id = ? AND finished_at IS NULL").get(id) as { item_id: string } | null;
      if (!row) return;
      this.#db.query("DELETE FROM step_executions WHERE id = ?").run(id);
      eventLog(this.#db).append("step.discarded", { executionId: id }, { issueId: row.item_id });
    })();
  }

  /** Ends every step that never ended, as interrupted: its process does not outlive a restart. */
  interruptUnfinished(): number {
    const open = this.#db.query("SELECT id FROM step_executions WHERE finished_at IS NULL").all() as { id: string }[];
    for (const { id } of open) this.finish(id, "interrupted");
    return open.length;
  }

  get(id: string): StepExecution | null {
    const row = this.#db.query("SELECT * FROM step_executions WHERE id = ?").get(id) as Row | null;
    return row && executionOf(row);
  }

  /** The execution of an agent run, when it has one. */
  ofRun(runId: string): StepExecution | null {
    const row = this.#db.query("SELECT * FROM step_executions WHERE run_id = ?").get(runId) as Row | null;
    return row && executionOf(row);
  }

  /** An item's step executions, the newest first. */
  ofItem(itemId: string): StepExecution[] {
    return (this.#db.query("SELECT * FROM step_executions WHERE item_id = ? ORDER BY started_at DESC, id DESC").all(itemId) as Row[]).map(executionOf);
  }

  /** The steps a worker ran, the newest first, in pages; `before` is the id the previous page ended with. */
  ofWorker(workerId: string, options: { before?: string | undefined; limit: number }): { executions: StepExecution[]; nextBefore: string | null } {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 20) throw new Error("worker step page limit must be between 1 and 20");
    const cursor = options.before
      ? this.#db.query("SELECT started_at, id FROM step_executions WHERE id = ? AND worker_id = ?").get(options.before, workerId) as { started_at: string; id: string } | null
      : null;
    if (options.before && !cursor) return { executions: [], nextBefore: null };
    const rows = (cursor
      ? this.#db.query(`SELECT * FROM step_executions WHERE worker_id = ? AND (started_at < ? OR (started_at = ? AND id < ?))
          ORDER BY started_at DESC, id DESC LIMIT ?`).all(workerId, cursor.started_at, cursor.started_at, cursor.id, options.limit + 1)
      : this.#db.query("SELECT * FROM step_executions WHERE worker_id = ? ORDER BY started_at DESC, id DESC LIMIT ?").all(workerId, options.limit + 1)) as Row[];
    const page = rows.slice(0, options.limit).map(executionOf);
    return { executions: page, nextBefore: rows.length > options.limit ? page.at(-1)?.id ?? null : null };
  }

  /** Keeps the successful result of a script step with the digest of its inputs, replacing the step's earlier one. */
  keepResult(step: { itemId: string; stageId: string; stepId: string; expectedEpoch?: number | undefined }, kept: ReusableResult): void {
    this.#db.transaction(() => {
      this.fence(step.itemId, step.expectedEpoch);
      this.#db.query(`INSERT OR REPLACE INTO step_results (item_id, stage_id, step_id, execution_id, fingerprint, worker_id, image_id, result, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(step.itemId, step.stageId, step.stepId, kept.executionId, kept.fingerprint, kept.worker?.id ?? null, kept.worker?.imageId ?? null, JSON.stringify(kept.result), now());
    }).immediate();
  }

  /** Throws when the item's stage was fenced since the attempt that writes began (`expected`, when it is known). */
  /** Throws StaleEpochError when the item's stage moved on. */
  fence(itemId: string, expected: number | undefined): void {
    if (expected === undefined) return;
    const row = this.#db.query("SELECT stage_epoch FROM item_contexts WHERE issue_id = ?").get(itemId) as { stage_epoch: number } | null;
    const actual = row?.stage_epoch ?? 0;
    if (actual !== expected) throw new StaleEpochError(itemId, expected, actual);
  }

  /** The step's last successful result, when its execution is recorded as done. */
  keptResult(step: { itemId: string; stageId: string; stepId: string }): ReusableResult | null {
    const row = this.#db.query(`SELECT r.execution_id, r.fingerprint, r.worker_id, r.image_id, r.result FROM step_results r
      JOIN step_executions e ON e.id = r.execution_id AND e.outcome = 'done'
      WHERE r.item_id = ? AND r.stage_id = ? AND r.step_id = ?`).get(step.itemId, step.stageId, step.stepId) as
      { execution_id: string; fingerprint: string; worker_id: string | null; image_id: string | null; result: string } | null;
    if (!row) return null;
    return {
      executionId: row.execution_id, fingerprint: row.fingerprint, result: JSON.parse(row.result),
      worker: row.worker_id !== null && row.image_id !== null ? { id: row.worker_id, imageId: row.image_id } : null,
    };
  }

  /**
   * Records that a step took the result of `original` instead of running: an execution that ended at once on no machine, and its
   * event. The record belongs to the attempt (`attemptKey`), so a replay of the same attempt records nothing again. Returns its id.
   */
  reuse(step: { itemId: string; stageId: string; stepId: string; attemptKey: string; expectedEpoch?: number | undefined }, original: string): string {
    const id = `reuse-${createHash("sha256").update([step.itemId, step.stageId, step.stepId, step.attemptKey].join("\0")).digest("hex").slice(0, 32)}`;
    this.#db.transaction(() => {
      this.fence(step.itemId, step.expectedEpoch);
      const at = now();
      const inserted = this.#db.query(`INSERT OR IGNORE INTO step_executions (id, item_id, stage_id, step_id, kind, started_at, finished_at, outcome, reused_from)
        VALUES (?, ?, ?, ?, 'script', ?, ?, 'done', ?)`).run(id, step.itemId, step.stageId, step.stepId, at, at, original);
      if (inserted.changes > 0) eventLog(this.#db).append("step.reused", { executionId: original, stage: step.stageId }, { issueId: step.itemId });
    }).immediate();
    return id;
  }

  /** Forgets an item's executions with the item. */
  forgetItem(itemId: string): void {
    this.#db.query("DELETE FROM step_results WHERE item_id = ?").run(itemId);
    this.#db.query("DELETE FROM step_executions WHERE item_id = ?").run(itemId);
    this.#db.query("DELETE FROM step_worker_waits WHERE item_id = ?").run(itemId);
  }
}
