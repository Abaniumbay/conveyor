// Checks of a repository's working environment and the problems they confirm. A problem is one open row per
// repository, prerequisite and worker: the unique index makes that, and the report to the owner, durable across
// restarts and concurrent confirmations.

import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

import { eventLog } from "./event-log";

export type EnvironmentKind = "agent" | "script";
export type CheckResult = "healthy" | "failed" | "inconclusive";

/** One prerequisite a check looked at: `command:dart`, `host:registry.example.com`, `service:postgres`, `memory`, `git`, `image`, `sandbox`, `harness:codex`, `login:codex`. */
export interface PrerequisiteOutcome {
  id: string;
  status: "passed" | "failed";
  /** What was observed, for a person: never a secret. */
  detail: string;
  /** The container engine's full message of a failed image or sandbox, already redacted; only the dashboard shows it. */
  engineMessage?: string | undefined;
}

/** Where a check was made: the same key identifies the environment a later result must still belong to. */
export interface EnvironmentKey {
  repositoryId: string;
  environment: EnvironmentKind;
  /** The worker that ran it; empty for the coordinator's host. */
  workerId: string;
}

export interface EnvironmentState extends EnvironmentKey {
  /** What the repository's run configuration for this environment hashes to. */
  fingerprint: string;
  /** The id of the image the engine selected; empty when unknown. */
  imageId: string;
}

export interface CheckInput extends EnvironmentState {
  startedAt: string;
  result: CheckResult;
  prerequisites: PrerequisiteOutcome[];
  /** The prerequisites the configuration declares for this environment (`command:dart`, `harness:codex`, ...). A conclusive check retires the open problems of a requirement that is no longer declared. */
  declared?: readonly string[] | undefined;
}

export interface EnvironmentCheckRecord extends EnvironmentState {
  id: string;
  startedAt: string;
  completedAt: string;
  result: CheckResult;
  prerequisites: PrerequisiteOutcome[];
}

export interface EnvironmentProblem {
  id: string;
  repositoryId: string;
  prerequisite: string;
  workerId: string;
  detail: string;
  /** The redacted engine message of the failure; null when it has none. */
  engineMessage: string | null;
  openedAt: string;
  lastConfirmedAt: string;
  attempts: number;
  resolvedAt: string | null;
}

interface CheckRow { id: string; repository_id: string; environment: EnvironmentKind; worker_id: string; image_id: string; fingerprint: string; started_at: string; completed_at: string; result: CheckResult; prerequisites: string }
interface ProblemRow { id: string; repository_id: string; prerequisite: string; worker_id: string; detail: string; engine_message: string | null; opened_at: string; last_confirmed_at: string; attempts: number; resolved_at: string | null }

const toCheck = (row: CheckRow): EnvironmentCheckRecord => ({
  id: row.id, repositoryId: row.repository_id, environment: row.environment, workerId: row.worker_id, imageId: row.image_id, fingerprint: row.fingerprint,
  startedAt: row.started_at, completedAt: row.completed_at, result: row.result, prerequisites: JSON.parse(row.prerequisites) as PrerequisiteOutcome[],
});
const toProblem = (row: ProblemRow): EnvironmentProblem => ({
  id: row.id, repositoryId: row.repository_id, prerequisite: row.prerequisite, workerId: row.worker_id, detail: row.detail, engineMessage: row.engine_message,
  openedAt: row.opened_at, lastConfirmedAt: row.last_confirmed_at, attempts: row.attempts, resolvedAt: row.resolved_at,
});

export class EnvironmentChecks {
  constructor(private readonly database: Database) {}

  /** Says which configuration and image an environment is at now; results for any other are stale. Returns whether it changed. */
  setCurrent(state: EnvironmentState): boolean {
    const row = this.database.query("SELECT fingerprint, image_id FROM environment_current WHERE repository_id = ? AND environment = ? AND worker_id = ?")
      .get(state.repositoryId, state.environment, state.workerId) as { fingerprint: string; image_id: string } | null;
    // An empty image id says nothing about the image: the one known stays.
    if (row && row.fingerprint === state.fingerprint && (state.imageId === "" || row.image_id === state.imageId)) return false;
    this.database.query(`INSERT INTO environment_current(repository_id, environment, worker_id, fingerprint, image_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(repository_id, environment, worker_id) DO UPDATE SET fingerprint = excluded.fingerprint, image_id = excluded.image_id`)
      .run(state.repositoryId, state.environment, state.workerId, state.fingerprint, state.imageId);
    return true;
  }

  /**
   * Records a completed check and applies it to the problems: a failed prerequisite opens (and reports, once) or confirms its
   * problem, a passed one resolves its problem, and an inconclusive check changes none. Returns false for a stale result.
   */
  record(input: CheckInput): { recorded: boolean; opened: EnvironmentProblem[]; resolved: EnvironmentProblem[] } {
    return this.database.transaction(() => {
      const current = this.database.query("SELECT fingerprint, image_id FROM environment_current WHERE repository_id = ? AND environment = ? AND worker_id = ?")
        .get(input.repositoryId, input.environment, input.workerId) as { fingerprint: string; image_id: string } | null;
      // A result for an environment that was replaced meanwhile never touches the replacement's eligibility.
      if (current && (current.fingerprint !== input.fingerprint || (current.image_id !== input.imageId && current.image_id !== "" && input.imageId !== ""))) return { recorded: false, opened: [], resolved: [] };
      const completedAt = new Date().toISOString();
      const id = randomUUID();
      this.database.query(`INSERT INTO environment_checks(id, repository_id, environment, worker_id, image_id, fingerprint, started_at, completed_at, result, prerequisites)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.repositoryId, input.environment, input.workerId, input.imageId, input.fingerprint, input.startedAt, completedAt, input.result, JSON.stringify(input.prerequisites));
      const opened: EnvironmentProblem[] = [];
      const resolved: EnvironmentProblem[] = [];
      const scope = { repositoryId: input.repositoryId };
      const failed = input.prerequisites.filter((prerequisite) => prerequisite.status === "failed");
      eventLog(this.database).append("environment.checked", { environment: input.environment, workerId: input.workerId, result: input.result, failed: failed.map((prerequisite) => prerequisite.id) }, scope);
      if (input.result === "inconclusive") return { recorded: true, opened, resolved };
      for (const prerequisite of input.prerequisites) {
        const open = this.database.query("SELECT * FROM environment_problems WHERE repository_id = ? AND prerequisite = ? AND worker_id = ? AND resolved_at IS NULL")
          .get(input.repositoryId, prerequisite.id, input.workerId) as ProblemRow | null;
        if (prerequisite.status === "failed") {
          if (open) this.database.query("UPDATE environment_problems SET last_confirmed_at = ?, attempts = attempts + 1, detail = ?, engine_message = ? WHERE id = ?").run(completedAt, prerequisite.detail, prerequisite.engineMessage ?? null, open.id);
          else opened.push(this.#open(input, prerequisite, completedAt));
        } else if (open && (/^(agent|script):/.test(prerequisite.id) || !this.#failsElsewhere(input, prerequisite.id))) {
          // An environment-neutral prerequisite (a command, a host, a service) stays open while another environment's latest conclusive check on this worker still fails it.
          resolved.push(this.#resolve(open, completedAt));
        }
      }
      // A requirement the configuration no longer declares cannot be passed by a later check: its problem is retired by the first conclusive check of the replacement.
      if (input.declared) resolved.push(...this.#retire(input, input.declared, completedAt));
      return { recorded: true, opened, resolved };
    })();
  }

  /** Opens the problem of a failed prerequisite and reports it, once per occurrence, in the same transaction. */
  #open(input: CheckInput, prerequisite: PrerequisiteOutcome, completedAt: string): EnvironmentProblem {
    const problemId = randomUUID();
    this.database.query("INSERT INTO environment_problems(id, repository_id, prerequisite, worker_id, detail, engine_message, opened_at, last_confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(problemId, input.repositoryId, prerequisite.id, input.workerId, prerequisite.detail, prerequisite.engineMessage ?? null, completedAt, completedAt);
    eventLog(this.database).append("environment.problemReported", { problemId, prerequisite: prerequisite.id, workerId: input.workerId, detail: prerequisite.detail }, { repositoryId: input.repositoryId });
    // The owner's push report: one event per occurrence (its id is the problem), durable like the problem itself, for every subscription (an account with all categories off has none). The text is built from the stored problem when it is sent.
    const pushId = `environment:${problemId}`;
    const pushed = this.database.query("INSERT INTO push_events(id, category, target, created_at) VALUES (?, 'environment', ?, ?) ON CONFLICT(id) DO NOTHING").run(pushId, input.repositoryId, completedAt);
    if (pushed.changes > 0) {
      this.database.query(`INSERT INTO push_event_subscriptions(event_id, subscription_id)
        SELECT ?, s.id FROM push_subscriptions s`).run(pushId);
    }
    return toProblem(this.database.query("SELECT * FROM environment_problems WHERE id = ?").get(problemId) as ProblemRow);
  }

  /** Resolves an open problem and lets its waiters go. */
  #resolve(open: ProblemRow, completedAt: string): EnvironmentProblem {
    this.database.query("UPDATE environment_problems SET resolved_at = ?, last_confirmed_at = ? WHERE id = ?").run(completedAt, completedAt, open.id);
    this.database.query("DELETE FROM environment_waits WHERE problem_id = ?").run(open.id);
    eventLog(this.database).append("environment.problemResolved", { problemId: open.id, prerequisite: open.prerequisite, workerId: open.worker_id }, { repositoryId: open.repository_id });
    return toProblem({ ...open, resolved_at: completedAt });
  }

  /** Resolves the open problems of a worker for requirements the configuration no longer declares. */
  #retire(input: CheckInput, declared: readonly string[], completedAt: string): EnvironmentProblem[] {
    const kept = new Set(declared);
    const retired = (id: string) => (/^(command|host|service):/.test(id) || id === "memory" || (input.environment === "agent" && /^(harness|login):/.test(id))) && !kept.has(id);
    return (this.database.query("SELECT * FROM environment_problems WHERE repository_id = ? AND worker_id = ? AND resolved_at IS NULL").all(input.repositoryId, input.workerId) as ProblemRow[])
      .filter((open) => retired(open.prerequisite))
      .map((open) => this.#resolve(open, completedAt));
  }

  #failsElsewhere(key: EnvironmentKey, prerequisite: string): boolean {
    for (const environment of ["agent", "script"] as const) {
      if (environment !== key.environment && this.failsIn({ ...key, environment }, prerequisite) === true) return true;
    }
    return false;
  }

  /**
   * Whether the latest conclusive check of an environment on a worker that observed a prerequisite failed it; null when none did.
   * A check that did not observe it (a sandbox failure hides the hosts) keeps the earlier confirmation, and a check of an
   * environment that was replaced since (another configuration or image) says nothing about the current one.
   */
  failsIn(key: EnvironmentKey, prerequisite: string): boolean | null {
    const current = this.database.query("SELECT fingerprint, image_id FROM environment_current WHERE repository_id = ? AND environment = ? AND worker_id = ?")
      .get(key.repositoryId, key.environment, key.workerId) as { fingerprint: string; image_id: string } | null;
    // The newest observation of the prerequisite by a conclusive check at the current configuration and image digest, however far back it is.
    const scope = current ? ` AND c.fingerprint = ?${current.image_id === "" ? "" : " AND (c.image_id = ? OR c.image_id = '')"}` : "";
    const scoped = current ? (current.image_id === "" ? [current.fingerprint] : [current.fingerprint, current.image_id]) : [];
    const row = this.database.query(`SELECT json_extract(o.value, '$.status') AS status FROM environment_checks c, json_each(c.prerequisites) o
      WHERE c.repository_id = ? AND c.environment = ? AND c.worker_id = ? AND c.result != 'inconclusive'${scope} AND json_extract(o.value, '$.id') = ?
      ORDER BY c.completed_at DESC, c.rowid DESC LIMIT 1`).get(key.repositoryId, key.environment, key.workerId, ...scoped, prerequisite) as { status: string } | null;
    return row ? row.status === "failed" : null;
  }

  /** The latest completed check of an environment, conclusive or not. */
  latest(key: EnvironmentKey): EnvironmentCheckRecord | null {
    const row = this.database.query("SELECT * FROM environment_checks WHERE repository_id = ? AND environment = ? AND worker_id = ? ORDER BY completed_at DESC, rowid DESC LIMIT 1")
      .get(key.repositoryId, key.environment, key.workerId) as CheckRow | null;
    return row ? toCheck(row) : null;
  }

  /** The workers that have a check for an environment of a repository. */
  checkedWorkers(repositoryId: string, environment: EnvironmentKind): string[] {
    return (this.database.query("SELECT DISTINCT worker_id FROM environment_checks WHERE repository_id = ? AND environment = ? ORDER BY worker_id").all(repositoryId, environment) as { worker_id: string }[]).map((row) => row.worker_id);
  }

  /** When the newest conclusive check of a repository completed; null when none did (inconclusive ones say nothing of its health). */
  lastConclusiveAt(repositoryId: string): string | null {
    const row = this.database.query("SELECT completed_at FROM environment_checks WHERE repository_id = ? AND result != 'inconclusive' ORDER BY completed_at DESC, rowid DESC LIMIT 1").get(repositoryId) as { completed_at: string } | null;
    return row?.completed_at ?? null;
  }

  /** Every check of a repository, newest first. */
  history(repositoryId: string): EnvironmentCheckRecord[] {
    return (this.database.query("SELECT * FROM environment_checks WHERE repository_id = ? ORDER BY completed_at DESC, rowid DESC").all(repositoryId) as CheckRow[]).map(toCheck);
  }

  /** The open problems of a repository, or of every repository. */
  openProblems(repositoryId?: string): EnvironmentProblem[] {
    const rows = repositoryId === undefined
      ? this.database.query("SELECT * FROM environment_problems WHERE resolved_at IS NULL ORDER BY opened_at, id").all()
      : this.database.query("SELECT * FROM environment_problems WHERE resolved_at IS NULL AND repository_id = ? ORDER BY opened_at, id").all(repositoryId);
    return (rows as ProblemRow[]).map(toProblem);
  }

  /** One problem, open or resolved. */
  problem(id: string): EnvironmentProblem | null {
    const row = this.database.query("SELECT * FROM environment_problems WHERE id = ?").get(id) as ProblemRow | null;
    return row ? toProblem(row) : null;
  }

  /** Every occurrence of a problem, resolved or not, oldest first. */
  occurrences(repositoryId: string, prerequisite: string): EnvironmentProblem[] {
    return (this.database.query("SELECT * FROM environment_problems WHERE repository_id = ? AND prerequisite = ? ORDER BY opened_at, rowid").all(repositoryId, prerequisite) as ProblemRow[]).map(toProblem);
  }

  /** Notes that an item waits on an open problem; the same item twice is one wait. A report is never sent for it. */
  wait(issueId: string, problemId: string): void {
    this.database.query("INSERT INTO environment_waits(problem_id, issue_id, since) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(problemId, issueId, new Date().toISOString());
  }

  /** The open problems an item waits on. */
  waitsOf(issueId: string): EnvironmentProblem[] {
    return (this.database.query(`SELECT p.* FROM environment_problems p JOIN environment_waits w ON w.problem_id = p.id WHERE w.issue_id = ? AND p.resolved_at IS NULL ORDER BY p.opened_at, p.id`).all(issueId) as ProblemRow[]).map(toProblem);
  }

  /** The items that wait on a problem. */
  waiters(problemId: string): string[] {
    return (this.database.query("SELECT issue_id FROM environment_waits WHERE problem_id = ? ORDER BY issue_id").all(problemId) as { issue_id: string }[]).map((row) => row.issue_id);
  }

  /** The item stops waiting, for instance when it left the pipeline. */
  release(issueId: string): void {
    this.database.query("DELETE FROM environment_waits WHERE issue_id = ?").run(issueId);
  }
}
