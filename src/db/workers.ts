// The workers of this installation: their enrollment, identity (the public key only), presence and the leases that say
// which worker runs which job.

import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

import { LOAD_RETENTION_MS, loadSampleSchema, WORKER_LOAD_INTERVAL_MS, workerFactsSchema, type LoadSample, type WorkerFacts } from "../worker/protocol";
import { eventLog } from "./event-log";

export type WorkerPresence = "connected" | "draining" | "lost";

export interface WorkerRecord {
  id: string;
  name: string;
  publicKey: string;
  joinedAt: string;
  revokedAt: string | null;
  presence: WorkerPresence;
  presenceAt: string;
  /** Since when an operator lets it take no new jobs; null when it may. */
  drainedAt: string | null;
  /** What it said at its last handshake; null before the first. */
  facts: WorkerFacts | null;
  /** The latest report of its machine's load; null when it never sent one. For display only. */
  load: WorkerLoad | null;
  /** Since when it reports the release it reports now; null before its first handshake. For display only. */
  releaseAt: string | null;
}

/** What happened to a worker, as the event log records it. `releaseChanged` is recorded from the handshake on. */
export type WorkerTimelineEntry =
  | { at: string; kind: "connected" | "lost" | "drained" | "resumed" }
  | { at: string; kind: "releaseChanged"; from: string; to: string };

/** One report of a worker's load, with the coordinator's time of receipt. */
export interface WorkerLoad extends LoadSample {
  at: string;
}

/** The step a job runs. */
export interface JobOrigin {
  repositoryId: string;
  itemId: string;
  stageId: string;
  stepId: string;
}

export interface WorkerLease {
  id: string;
  workerId: string;
  jobId: string;
  grantedAt: string;
  origin: JobOrigin | null;
}

interface WorkerRow {
  id: string; name: string; public_key: string; joined_at: string; revoked_at: string | null;
  presence: WorkerPresence; presence_at: string; drained_at: string | null; facts_json: string | null; release_at: string | null;
  load_at: string | null; cpu_load: number | null; memory_used: number | null; memory_total: number | null; disk_free: number | null; disk_total: number | null;
}
interface LoadRow { at: string; cpu_load: number; memory_used: number; memory_total: number; disk_free: number; disk_total: number }

/** Every worker with its newest load report. */
const WORKERS = `SELECT w.*, l.at AS load_at, l.cpu_load, l.memory_used, l.memory_total, l.disk_free, l.disk_total FROM workers w
  LEFT JOIN worker_load l ON l.worker_id = w.id AND l.at = (SELECT MAX(at) FROM worker_load WHERE worker_id = w.id)`;
const loadOf = (row: LoadRow): WorkerLoad => ({
  at: row.at, cpuLoad: row.cpu_load, memoryUsedBytes: row.memory_used, memoryTotalBytes: row.memory_total, diskFreeBytes: row.disk_free, diskTotalBytes: row.disk_total,
});
interface LeaseRow {
  id: string; worker_id: string; job_id: string; granted_at: string;
  repository_id: string | null; item_id: string | null; stage_id: string | null; step_id: string | null;
}

const workerOf = (row: WorkerRow): WorkerRecord => ({
  id: row.id, name: row.name, publicKey: row.public_key, joinedAt: row.joined_at, revokedAt: row.revoked_at,
  presence: row.presence, presenceAt: row.presence_at, drainedAt: row.drained_at, facts: row.facts_json ? workerFactsSchema.parse(JSON.parse(row.facts_json)) : null,
  releaseAt: row.release_at,
  load: row.load_at === null ? null : loadOf({ at: row.load_at, cpu_load: row.cpu_load!, memory_used: row.memory_used!, memory_total: row.memory_total!, disk_free: row.disk_free!, disk_total: row.disk_total! }),
});
const leaseOf = (row: LeaseRow): WorkerLease => ({
  id: row.id, workerId: row.worker_id, jobId: row.job_id, grantedAt: row.granted_at,
  origin: row.repository_id === null || row.item_id === null || row.stage_id === null || row.step_id === null
    ? null
    : { repositoryId: row.repository_id, itemId: row.item_id, stageId: row.stage_id, stepId: row.step_id },
});
const now = () => new Date().toISOString();

export class Workers {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** Records a single-use token for a worker of this name; false when a worker already has the name. */
  createEnrollment(name: string, tokenHash: string, expiresAt: string): boolean {
    return this.#db.transaction(() => {
      if (this.#db.query("SELECT 1 FROM workers WHERE name = ? AND revoked_at IS NULL").get(name)) return false;
      // A newer token for the name replaces the one that was not used.
      this.#db.query("DELETE FROM worker_enrollments WHERE name = ? AND used_at IS NULL").run(name);
      this.#db.query("INSERT INTO worker_enrollments (token_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?)").run(tokenHash, name, now(), expiresAt);
      eventLog(this.#db).append("worker.enrollmentCreated", { name, expiresAt });
      return true;
    })();
  }

  /** Uses a token once to register a worker's key; null when the token is unknown, used or expired, or the key is known. */
  join(tokenHash: string, publicKey: string): WorkerRecord | null {
    return this.#db.transaction(() => {
      const at = now();
      const enrollment = this.#db.query("SELECT name FROM worker_enrollments WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").get(tokenHash, at) as { name: string } | null;
      if (!enrollment || this.#db.query("SELECT 1 FROM workers WHERE public_key = ?").get(publicKey)) return null;
      const id = randomUUID();
      this.#db.query("UPDATE worker_enrollments SET used_at = ? WHERE token_hash = ?").run(at, tokenHash);
      this.#db.query("INSERT INTO workers (id, name, public_key, joined_at, presence, presence_at) VALUES (?, ?, ?, ?, 'lost', ?)").run(id, enrollment.name, publicKey, at, at);
      eventLog(this.#db).append("worker.joined", { workerId: id, name: enrollment.name });
      return this.get(id);
    })();
  }

  get(id: string): WorkerRecord | null {
    const row = this.#db.query(`${WORKERS} WHERE w.id = ?`).get(id) as WorkerRow | null;
    return row && workerOf(row);
  }

  /** Every worker that was not revoked, by name. */
  list(): WorkerRecord[] {
    return (this.#db.query(`${WORKERS} WHERE w.revoked_at IS NULL ORDER BY w.name`).all() as WorkerRow[]).map(workerOf);
  }

  /** Revokes a worker for good; false when it does not exist or was already revoked. Its leases end when they run out. */
  revoke(id: string): boolean {
    return this.#db.transaction(() => {
      if (this.#db.query("UPDATE workers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id).changes === 0) return false;
      // A revoked worker can never report again, so nobody could confirm that its abandoned workloads stopped.
      this.#db.query("UPDATE worker_leases SET unconfirmed = 0 WHERE worker_id = ? AND unconfirmed = 1").run(id);
      eventLog(this.#db).append("worker.revoked", { workerId: id });
      return true;
    })();
  }

  /** Lets a worker finish its jobs and take no new ones, or take them again; false when nothing changed. */
  setDrained(id: string, drained: boolean): boolean {
    return this.#db.transaction(() => {
      const changed = drained
        ? this.#db.query("UPDATE workers SET drained_at = ? WHERE id = ? AND revoked_at IS NULL AND drained_at IS NULL").run(now(), id)
        : this.#db.query("UPDATE workers SET drained_at = NULL WHERE id = ? AND revoked_at IS NULL AND drained_at IS NOT NULL").run(id);
      if (changed.changes === 0) return false;
      eventLog(this.#db).append("worker.drainChanged", { workerId: id, drained });
      return true;
    })();
  }

  setPresence(id: string, presence: WorkerPresence, facts?: WorkerFacts): void {
    this.#db.transaction(() => {
      if (facts) {
        const stored = this.#db.query("SELECT facts_json FROM workers WHERE id = ?").get(id) as { facts_json: string | null } | null;
        const before = stored?.facts_json ? (JSON.parse(stored.facts_json) as { version?: unknown }).version : undefined;
        this.#db.query("UPDATE workers SET facts_json = ?, release_at = CASE WHEN release_at IS NULL OR ? THEN ? ELSE release_at END WHERE id = ?")
          .run(JSON.stringify(facts), before !== facts.version ? 1 : 0, now(), id);
        if (typeof before === "string" && before !== facts.version) eventLog(this.#db).append("worker.releaseChanged", { workerId: id, from: before, to: facts.version });
      }
      const changed = this.#db.query("UPDATE workers SET presence = ?, presence_at = ? WHERE id = ? AND presence <> ?").run(presence, now(), id, presence);
      if (changed.changes > 0) eventLog(this.#db).append("worker.presenceChanged", { workerId: id, presence });
    })();
  }

  /** What happened to a worker, the newest first, read by its id: presence, drains and release changes. */
  timeline(id: string): WorkerTimelineEntry[] {
    const rows = this.#db.query(
      `SELECT type, occurred_at, payload_json FROM events
       WHERE type IN ('worker.presenceChanged', 'worker.drainChanged', 'worker.releaseChanged') AND json_extract(payload_json, '$.workerId') = ? ORDER BY seq DESC`,
    ).all(id) as { type: string; occurred_at: string; payload_json: string }[];
    return rows.flatMap(({ type, occurred_at: at, payload_json }): WorkerTimelineEntry[] => {
      const payload = JSON.parse(payload_json) as { presence?: string; drained?: boolean; from?: string; to?: string };
      if (type === "worker.releaseChanged") return [{ at, kind: "releaseChanged", from: payload.from!, to: payload.to! }];
      if (type === "worker.drainChanged") return [{ at, kind: payload.drained ? "drained" : "resumed" }];
      return payload.presence === "connected" || payload.presence === "lost" ? [{ at, kind: payload.presence }] : [];
    });
  }

  /** How many times the worker was lost from `since` (an ISO time) on. */
  lostCount(workerId: string, since: string): number {
    const row = this.#db.query(
      `SELECT COUNT(*) AS n FROM events WHERE type = 'worker.presenceChanged' AND occurred_at >= ?
       AND json_extract(payload_json, '$.workerId') = ? AND json_extract(payload_json, '$.presence') = 'lost'`,
    ).get(since, workerId) as { n: number };
    return row.n;
  }

  /**
   * Stores a load report taken at `at` (an ISO time of the coordinator's clock); false when it is invalid or the worker
   * already has one within a minute of it. Reports older than a week are removed, those of every worker.
   */
  recordLoad(workerId: string, sample: LoadSample, at: string): boolean {
    const parsed = loadSampleSchema.safeParse(sample);
    const time = new Date(at).getTime();
    if (!parsed.success || Number.isNaN(time)) return false;
    const stamp = new Date(time).toISOString();
    return this.#db.transaction(() => {
      this.#db.query("DELETE FROM worker_load WHERE at < ?").run(new Date(Date.now() - LOAD_RETENTION_MS).toISOString());
      const near = this.#db.query("SELECT 1 FROM worker_load WHERE worker_id = ? AND at > ? AND at < ?")
        .get(workerId, new Date(time - WORKER_LOAD_INTERVAL_MS).toISOString(), new Date(time + WORKER_LOAD_INTERVAL_MS).toISOString());
      if (near) return false;
      const { cpuLoad, memoryUsedBytes, memoryTotalBytes, diskFreeBytes, diskTotalBytes } = parsed.data;
      this.#db.query("INSERT INTO worker_load (worker_id, at, cpu_load, memory_used, memory_total, disk_free, disk_total) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(workerId, stamp, cpuLoad, memoryUsedBytes, memoryTotalBytes, diskFreeBytes, diskTotalBytes);
      return true;
    })();
  }

  /** The load reports of a worker from `from` to `to` (ISO times, both included), oldest first. */
  loadHistory(workerId: string, range: { from: string; to: string }): WorkerLoad[] {
    const rows = this.#db.query("SELECT * FROM worker_load WHERE worker_id = ? AND at >= ? AND at <= ? ORDER BY at").all(workerId, range.from, range.to) as LoadRow[];
    return rows.map(loadOf);
  }

  /** Gives a worker a job; null when another lease on the job is still active or ended without its job known to have stopped. */
  grantLease(workerId: string, jobId: string, origin: JobOrigin | null = null): WorkerLease | null {
    return this.#db.transaction(() => {
      if (this.#db.query("SELECT 1 FROM worker_leases WHERE job_id = ? AND (ended_at IS NULL OR unconfirmed = 1)").get(jobId)) return null;
      const lease: WorkerLease = { id: randomUUID(), workerId, jobId, grantedAt: now(), origin };
      this.#db.query("INSERT INTO worker_leases (id, worker_id, job_id, granted_at, repository_id, item_id, stage_id, step_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(lease.id, workerId, jobId, lease.grantedAt, origin?.repositoryId ?? null, origin?.itemId ?? null, origin?.stageId ?? null, origin?.stepId ?? null);
      eventLog(this.#db).append("worker.leaseGranted", { workerId, leaseId: lease.id, jobId });
      return lease;
    })();
  }

  /** Whether the worker ever had a job of the repository. */
  hasRun(workerId: string, repositoryId: string): boolean {
    return this.#db.query("SELECT 1 FROM worker_leases WHERE repository_id = ? AND worker_id = ? LIMIT 1").get(repositoryId, workerId) !== null;
  }

  /** Drops what the item's jobs were. The leases stay: a worker may still hold one. */
  forgetItem(itemId: string): void {
    this.#db.query("UPDATE worker_leases SET repository_id = NULL, item_id = NULL, stage_id = NULL, step_id = NULL WHERE item_id = ?").run(itemId);
  }

  activeLeases(workerId?: string): WorkerLease[] {
    const rows = workerId === undefined
      ? this.#db.query("SELECT * FROM worker_leases WHERE ended_at IS NULL ORDER BY granted_at, id").all()
      : this.#db.query("SELECT * FROM worker_leases WHERE worker_id = ? AND ended_at IS NULL ORDER BY granted_at, id").all(workerId);
    return (rows as LeaseRow[]).map(leaseOf);
  }

  /** The worker that gave up a lease of the job without knowing it stopped; null when there is none. */
  unconfirmedHolder(jobId: string): { workerId: string } | null {
    const row = this.#db.query("SELECT worker_id FROM worker_leases WHERE job_id = ? AND unconfirmed = 1 LIMIT 1").get(jobId) as { worker_id: string } | null;
    return row && { workerId: row.worker_id };
  }

  /** The worker no longer gives up these leases: apart from `stillUnconfirmed`, those it gave up are known to have stopped. */
  confirmStopped(workerId: string, stillUnconfirmed: readonly string[]): void {
    const rows = this.#db.query("SELECT id FROM worker_leases WHERE worker_id = ? AND unconfirmed = 1").all(workerId) as { id: string }[];
    for (const { id } of rows) if (!stillUnconfirmed.includes(id)) this.#db.query("UPDATE worker_leases SET unconfirmed = 0 WHERE id = ?").run(id);
  }

  /**
   * Ends a worker's active lease; false when it has none with this id. A lost lease is `unconfirmed` when the worker gave
   * it up without knowing that its job stopped.
   */
  endLease(workerId: string, leaseId: string, outcome: "released" | "lost", unconfirmed = false): boolean {
    return this.#db.transaction(() => {
      const row = this.#db.query("SELECT * FROM worker_leases WHERE id = ? AND worker_id = ? AND ended_at IS NULL").get(leaseId, workerId) as LeaseRow | null;
      if (!row) return false;
      this.#db.query("UPDATE worker_leases SET ended_at = ?, outcome = ?, unconfirmed = ? WHERE id = ?").run(now(), outcome, unconfirmed && outcome === "lost" ? 1 : 0, leaseId);
      eventLog(this.#db).append("worker.leaseEnded", { workerId, leaseId, jobId: row.job_id, outcome });
      return true;
    })();
  }
}
