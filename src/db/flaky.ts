// The flaky tests of each repository: the executions Conveyor observed, the tests it concluded are flaky with the evidence that
// shows it, and the repair issues filed for them. The rules that decide what is flaky live in src/app/flaky.ts; this file only
// stores facts, each idempotently, so observing the same execution again changes nothing.

import type { Database } from "bun:sqlite";

import { eventLog } from "./event-log";

/** One test: its identity within the repository. `name` alone identifies it when the report gave no suite or file. */
export interface FlakyTest { suite: string | null; file: string | null; name: string }

/** A failed test as one execution reported it. */
export interface FailedTest extends FlakyTest { error: string }

export type ExecutionOutcome = "passed" | "failed";

export interface FlakyExecution {
  repositoryId: string;
  /** Unique per execution: `ci:<run id>`, `script:<execution id>` or `base:<run id>`. */
  key: string;
  /** Executions with the same group are comparable: the commit for CI, the digest of the code inputs for a script. */
  group: string;
  commit: string;
  check: string;
  outcome: ExecutionOutcome;
  /** The failed tests, or null when the failing test is not known. */
  tests: FailedTest[] | null;
  /** Where the failed tests were named from; a report is stronger than a log and replaces it when it arrives later. */
  testsFrom?: "report" | "log" | null;
  runRef: string | null;
  at: string;
}

/** `absent`: the other execution failed too, in other tests, and did not report this one. */
export type EvidenceRole = "failing" | "passing" | "base" | "absent";

export interface FlakyEvidence { executionKey: string; role: EvidenceRole; commit: string; runRef: string | null; error: string | null; at: string }

export interface FlakyDetection {
  repositoryId: string;
  key: string;
  check: string;
  /** The test, or null when only the check is known to be flaky. */
  test: FlakyTest | null;
  firstDetectedAt: string;
  /** Distinct failing executions (base-branch ones included). */
  failureCount: number;
  evidence: FlakyEvidence[];
}

export interface FlakyTracking { id: number; repositoryId: string; testKey: string; issueNumber: number | null; issueUrl: string | null; previousUrl: string | null; reportedKeys: string[]; pendingKeys: string[] | null; createdAt: string }

const ERROR_BYTES = 4_000;

/** The stable key of a test; a check whose failing test is unknown has the key of the check alone. */
export function flakyTestKey(check: string, test: FlakyTest | null): string {
  return test === null ? JSON.stringify(["check", check]) : JSON.stringify(["test", test.suite ?? "", test.file ?? "", test.name]);
}

export const displayFlakyTest = (test: FlakyTest): string => test.suite ? `${test.suite}#${test.name}` : test.name;

interface ExecutionRow { repository_id: string; execution_key: string; group_key: string; commit_sha: string; check_name: string; outcome: ExecutionOutcome; tests: string | null; tests_source: "report" | "log" | null; run_ref: string | null; recorded_at: string }
interface TestRow { repository_id: string; test_key: string; check_name: string; suite: string | null; file: string | null; name: string | null; first_detected_at: string }
interface EvidenceRow { execution_key: string; role: EvidenceRole; commit_sha: string; run_ref: string | null; error: string | null; recorded_at: string }
interface TrackingRow { id: number; repository_id: string; test_key: string; issue_number: number | null; issue_url: string | null; previous_url: string | null; reported_keys: string; pending_keys: string | null; created_at: string }

const toExecution = (row: ExecutionRow): FlakyExecution => ({
  repositoryId: row.repository_id, key: row.execution_key, group: row.group_key, commit: row.commit_sha, check: row.check_name,
  outcome: row.outcome, tests: row.tests === null ? null : JSON.parse(row.tests) as FailedTest[], testsFrom: row.tests_source, runRef: row.run_ref, at: row.recorded_at,
});

export class FlakyTests {
  readonly #db: Database;
  readonly #events: ReturnType<typeof eventLog>;

  constructor(database: Database) {
    this.#db = database;
    this.#events = eventLog(database);
  }

  /**
   * Records an execution once; a repeat (same key) changes nothing and returns false. A repeat that names its failed tests from a
   * report replaces an earlier naming from a log or none: the execution and its count stay, only the evidence improves.
   */
  recordExecution(execution: FlakyExecution): boolean {
    const tests = execution.tests === null ? null : JSON.stringify(execution.tests);
    const source = execution.tests === null ? null : execution.testsFrom ?? null;
    const result = this.#db.query(
      "INSERT OR IGNORE INTO flaky_executions(repository_id, execution_key, group_key, commit_sha, check_name, outcome, tests, tests_source, run_ref, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(execution.repositoryId, execution.key, execution.group, execution.commit, execution.check, execution.outcome, tests, source, execution.runRef, execution.at);
    if (result.changes === 0 && source === "report" && execution.outcome === "failed") {
      this.#db.query("UPDATE flaky_executions SET tests = ?, tests_source = 'report' WHERE repository_id = ? AND execution_key = ? AND outcome = 'failed' AND (tests_source IS NULL OR tests_source <> 'report')")
        .run(tests, execution.repositoryId, execution.key);
    }
    return result.changes > 0;
  }

  /** One recorded execution, or null. */
  execution(repositoryId: string, key: string): FlakyExecution | null {
    const row = this.#db.query("SELECT * FROM flaky_executions WHERE repository_id = ? AND execution_key = ?").get(repositoryId, key) as ExecutionRow | null;
    return row ? toExecution(row) : null;
  }

  /** The executions of one check in one comparability group, oldest first. */
  executions(repositoryId: string, group: string, check: string): FlakyExecution[] {
    return (this.#db.query("SELECT * FROM flaky_executions WHERE repository_id = ? AND group_key = ? AND check_name = ? ORDER BY recorded_at, rowid").all(repositoryId, group, check) as ExecutionRow[]).map(toExecution);
  }

  /** Whether a script check has a failed execution recorded (any inputs); the passing ones of such a check are worth comparing. */
  hasFailedScriptExecution(repositoryId: string, check: string): boolean {
    return this.#db.query("SELECT 1 FROM flaky_executions WHERE repository_id = ? AND check_name = ? AND execution_key LIKE 'script:%' AND outcome = 'failed' LIMIT 1").get(repositoryId, check) !== null;
  }

  /**
   * Records that a test is flaky, with one piece of evidence. Returns whether the test or the evidence was new; the history gets
   * one event then, in the same transaction.
   */
  detect(input: { repositoryId: string; check: string; test: FlakyTest | null; evidence: Array<Omit<FlakyEvidence, "at"> & { at?: string }>; at: string; issueId?: string | null; commit: string }): { fresh: boolean; key: string } {
    const key = flakyTestKey(input.check, input.test);
    return this.#db.transaction(() => {
      const known = this.#db.query("SELECT 1 FROM flaky_tests WHERE repository_id = ? AND test_key = ?").get(input.repositoryId, key) !== null;
      if (!known) {
        this.#db.query("INSERT INTO flaky_tests(repository_id, test_key, check_name, suite, file, name, first_detected_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(input.repositoryId, key, input.check, input.test?.suite ?? null, input.test?.file ?? null, input.test?.name ?? null, input.at);
      }
      let added = 0;
      for (const item of input.evidence) {
        const error = item.error === null ? null : item.error.length > ERROR_BYTES ? `${item.error.slice(0, ERROR_BYTES)}…` : item.error;
        added += this.#db.query("INSERT OR IGNORE INTO flaky_evidence(repository_id, test_key, execution_key, role, commit_sha, run_ref, error, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(input.repositoryId, key, item.executionKey, item.role, item.commit, item.runRef, error, item.at ?? input.at).changes;
      }
      const fresh = !known || added > 0;
      if (fresh) {
        this.#events.append("ci.flakyTest", {
          check: input.check, test: input.test === null ? null : displayFlakyTest(input.test), commit: input.commit,
          basis: input.evidence.some((item) => item.role === "base") ? "base" : "executions",
        }, { issueId: input.issueId ?? null, repositoryId: input.repositoryId });
      }
      return { fresh, key };
    })();
  }

  isKnown(repositoryId: string, test: FlakyTest): boolean {
    return this.#db.query("SELECT 1 FROM flaky_tests WHERE repository_id = ? AND test_key = ?").get(repositoryId, flakyTestKey("", test)) !== null;
  }

  detection(repositoryId: string, key: string): FlakyDetection | null {
    const row = this.#db.query("SELECT * FROM flaky_tests WHERE repository_id = ? AND test_key = ?").get(repositoryId, key) as TestRow | null;
    return row ? this.#toDetection(row) : null;
  }

  /** Every detection of a repository, oldest first. */
  detections(repositoryId: string): FlakyDetection[] {
    return (this.#db.query("SELECT * FROM flaky_tests WHERE repository_id = ? ORDER BY first_detected_at, test_key").all(repositoryId) as TestRow[]).map((row) => this.#toDetection(row));
  }

  #toDetection(row: TestRow): FlakyDetection {
    const evidence = (this.#db.query("SELECT execution_key, role, commit_sha, run_ref, error, recorded_at FROM flaky_evidence WHERE repository_id = ? AND test_key = ? ORDER BY recorded_at, rowid").all(row.repository_id, row.test_key) as EvidenceRow[])
      .map((item): FlakyEvidence => ({ executionKey: item.execution_key, role: item.role, commit: item.commit_sha, runRef: item.run_ref, error: item.error, at: item.recorded_at }));
    return {
      repositoryId: row.repository_id, key: row.test_key, check: row.check_name,
      test: row.name === null ? null : { suite: row.suite, file: row.file, name: row.name },
      firstDetectedAt: row.first_detected_at,
      failureCount: new Set(evidence.filter((item) => item.role === "failing" || item.role === "base").map((item) => item.executionKey)).size,
      evidence,
    };
  }

  /** The newest repair issue row of a test, or null. */
  tracking(repositoryId: string, key: string): FlakyTracking | null {
    const row = this.#db.query("SELECT * FROM flaky_tracking WHERE repository_id = ? AND test_key = ? ORDER BY id DESC LIMIT 1").get(repositoryId, key) as TrackingRow | null;
    return row ? toTracking(row) : null;
  }

  /** The repair issues of a test with an issue number, oldest first. */
  trackingHistory(repositoryId: string, key: string): FlakyTracking[] {
    return (this.#db.query("SELECT * FROM flaky_tracking WHERE repository_id = ? AND test_key = ? ORDER BY id").all(repositoryId, key) as TrackingRow[]).map(toTracking);
  }

  /** Records the intent to file a repair issue with the evidence it will carry, before the source is written. */
  beginTracking(repositoryId: string, key: string, previousUrl: string | null, submittedKeys: readonly string[], at: string): FlakyTracking {
    return this.#db.transaction(() => {
      const id = Number(this.#db.query("INSERT INTO flaky_tracking(repository_id, test_key, previous_url, pending_keys, created_at) VALUES (?, ?, ?, ?, ?)").run(repositoryId, key, previousUrl, JSON.stringify(submittedKeys), at).lastInsertRowid);
      this.#events.append("ci.flakyRepair", { trackingId: id, stage: "planned", issueNumber: null }, { repositoryId });
      return toTracking(this.#db.query("SELECT * FROM flaky_tracking WHERE id = ?").get(id) as TrackingRow);
    })();
  }

  /** Records the intent to tell an existing issue about these failing executions, before the source is written. */
  beginReport(id: number, keys: readonly string[]): void {
    this.#db.transaction(() => {
      const row = this.#db.query("SELECT * FROM flaky_tracking WHERE id = ?").get(id) as TrackingRow;
      const next = JSON.stringify(keys);
      if (row.pending_keys === next) return;
      this.#db.query("UPDATE flaky_tracking SET pending_keys = ? WHERE id = ?").run(next, id);
      this.#events.append("ci.flakyRepair", { trackingId: id, stage: "planned", issueNumber: row.issue_number }, { repositoryId: row.repository_id });
    })();
  }

  /** The source took the pending evidence: it is reported, and the issue (when this is its creation) is noted, in one transaction. */
  confirmPending(id: number, issue?: { number: number; url: string }): void {
    this.#db.transaction(() => {
      const row = this.#db.query("SELECT * FROM flaky_tracking WHERE id = ?").get(id) as TrackingRow;
      const reported = [...new Set([...JSON.parse(row.reported_keys) as string[], ...JSON.parse(row.pending_keys ?? "[]") as string[]])];
      const changed = issue !== undefined && row.issue_number !== issue.number || row.pending_keys !== null;
      this.#db.query("UPDATE flaky_tracking SET reported_keys = ?, pending_keys = NULL, issue_number = COALESCE(?, issue_number), issue_url = COALESCE(?, issue_url) WHERE id = ?")
        .run(JSON.stringify(reported), issue?.number ?? null, issue?.url ?? null, id);
      // One event per changed write: an unchanged replay appends nothing.
      if (changed) this.#events.append("ci.flakyRepair", { trackingId: id, stage: issue !== undefined && row.issue_number === null ? "filed" : "reported", issueNumber: issue?.number ?? row.issue_number }, { repositoryId: row.repository_id });
    })();
  }
}

const toTracking = (row: TrackingRow): FlakyTracking => ({
  id: row.id, repositoryId: row.repository_id, testKey: row.test_key, issueNumber: row.issue_number, issueUrl: row.issue_url,
  previousUrl: row.previous_url, reportedKeys: JSON.parse(row.reported_keys) as string[], pendingKeys: row.pending_keys === null ? null : JSON.parse(row.pending_keys) as string[], createdAt: row.created_at,
});
