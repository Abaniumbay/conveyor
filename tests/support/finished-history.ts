// Proof helpers for "does not enumerate finished history" (#966): a large backlog of finished items, a
// recorder of every statement the real SQLite database runs, and the query plan of each recorded read.

import type { ConveyorStore } from "../../src/db/store";

/** Finished items numbered from `firstNumber`: closed, done, ranked, enrolled, merged and with one finished run. */
export function seedFinishedHistory(
  store: ConveyorStore,
  input: { count: number; firstNumber?: number; stageId?: string; configHash?: string; repositoryId?: string },
): string[] {
  const first = input.firstNumber ?? 1000;
  const stageId = input.stageId ?? "review";
  const repositoryId = input.repositoryId ?? "repo";
  const configHash = input.configHash ?? "config-hash";
  const ids: string[] = [];
  for (let index = 0; index < input.count; index += 1) ids.push(`issue-${first + index}`);
  // One transaction of plain inserts into the real, migrated tables: the store's own writers would append
  // an event per item, which makes a large backlog slow to build without changing what is read.
  const database = store.sqlite();
  const stamp = "2026-01-01T00:00:00Z";
  store.transaction(() => {
    const rank = store.nextQueueRank();
    const issue = database.query(
      `INSERT INTO issues(id, repository_id, source_number, source_url, title, body, source_state, labels_json, source_updated_at, queue_rank,
         projected_stage, projected_state, created_at, updated_at, projection_changed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, '', 'closed', '["conveyor","conveyor:done"]', ?6, ?7, ?8, 'done', ?6, ?6, ?6)`,
    );
    const stage = database.query("INSERT INTO stage_states(issue_id, stage_id, status, feedback_cycle, config_hash, updated_at) VALUES (?, ?, ?, 0, ?, ?)");
    const enrollment = database.query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES (?, ?, 1, 'active', ?)");
    const pull = database.query("INSERT INTO pull_requests(id, enrollment_id, source_number, url, state, merged_at, updated_at) VALUES (?, ?, ?, ?, 'merged', ?, ?)");
    const run = database.query(
      `INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, heartbeat_at, finished_at)
       VALUES (?, ?, ?, 1, 'agent', 'succeeded', ?, ?, ?, ?)`,
    );
    ids.forEach((id, index) => {
      const number = first + index;
      issue.run(id, repositoryId, number, `https://example.com/owner/my-app/issues/${number}`, `Finished ${number}`, stamp, rank + index, stageId);
      stage.run(id, stageId, index % 2 === 0 ? "ready" : "done", configHash, stamp);
      enrollment.run(`enrollment-${number}`, id, stamp);
      pull.run(`pr-${number}`, `enrollment-${number}`, number, `https://example.com/owner/my-app/pull/${number}`, stamp, stamp);
      run.run(`run-${number}`, id, stageId, configHash, stamp, stamp, stamp);
    });
  });
  return ids;
}

export interface RecordedStatement {
  sql: string;
  params: unknown[];
  rowCount: number;
  /** Every string column value of every returned row. */
  strings: string[];
}

/** Wraps the real database's `query` and logs every statement with what it returned; `stop()` restores it. */
export function recordStatements(store: ConveyorStore): { statements: RecordedStatement[]; stop(): void } {
  const database = store.sqlite() as unknown as { query: (sql: string) => unknown };
  const original = database.query;
  const statements: RecordedStatement[] = [];
  const strings = (rows: unknown): string[] => {
    const list = Array.isArray(rows) ? rows : rows === null || rows === undefined ? [] : [rows];
    return list.flatMap((row) => typeof row === "object" && row !== null ? Object.values(row).filter((value): value is string => typeof value === "string") : []);
  };
  database.query = function (this: unknown, sql: string) {
    const statement = (original as (sql: string) => Record<string, (...args: unknown[]) => unknown>).call(database, sql);
    if (/^\s*EXPLAIN/i.test(sql)) return statement;
    return new Proxy(statement, {
      get(target, property, receiver) {
        const member = Reflect.get(target, property, receiver);
        if (typeof member !== "function") return member;
        if (property !== "all" && property !== "get" && property !== "run" && property !== "values") return member.bind(target);
        return (...params: unknown[]) => {
          const result = member.apply(target, params);
          const rows = property === "run" ? [] : property === "get" ? (result === null || result === undefined ? [] : [result]) : (result as unknown[]);
          statements.push({ sql, params, rowCount: rows.length, strings: property === "values" ? [] : strings(rows) });
          return result;
        };
      },
    });
  };
  return { statements, stop: () => { database.query = original; } };
}

/** Whether a statement reads (SELECT or WITH) rather than writes. */
export function isRead(statement: RecordedStatement): boolean {
  return /^\s*(SELECT|WITH)\b/i.test(statement.sql);
}

/** Rows read by all recorded reads. */
export function rowsRead(statements: readonly RecordedStatement[]): number {
  return statements.filter(isRead).reduce((total, statement) => total + statement.rowCount, 0);
}

/** Every distinct finished id (`issue-<n>` for the given numbers) that appears as a returned string value. */
export function finishedIdsRead(statements: readonly RecordedStatement[], ids: readonly string[]): string[] {
  const wanted = new Set(ids);
  const found = new Set<string>();
  for (const statement of statements) {
    for (const value of statement.strings) if (wanted.has(value)) found.add(value);
  }
  return [...found].sort();
}

/** Tables that hold one row per repository, or one per purge in progress; scanning them does not grow with finished items. */
const SMALL_TABLES = new Set(["pending_purges", "repositories", "repository_pauses", "repository_trust_statuses", "schema_migrations", "config_snapshots"]);

/** The EXPLAIN QUERY PLAN detail lines of each recorded read, with the statement they belong to. */
export function plansOf(store: ConveyorStore, statements: readonly RecordedStatement[]): Array<{ sql: string; details: string[] }> {
  const seen = new Set<string>();
  const plans: Array<{ sql: string; details: string[] }> = [];
  for (const statement of statements) {
    if (!isRead(statement)) continue;
    // One plan per statement text: the bound values of the same statement do not change its plan.
    const key = statement.sql;
    if (seen.has(key)) continue;
    seen.add(key);
    const rows = store.sqlite().query(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...(statement.params as never[])) as Array<{ detail: string }>;
    plans.push({ sql: statement.sql, details: rows.map((row) => row.detail) });
  }
  return plans;
}

/**
 * The plan rows that scan a persisted table without an index. A SCAN that goes through an index (a
 * partial index whose predicate is the statement's own WHERE) is allowed, as is a scan of a one-row-per-repository table.
 */
export function unindexedScans(plans: ReadonlyArray<{ sql: string; details: string[] }>): string[] {
  return plans.flatMap((plan) => plan.details
    .filter((detail) => /^SCAN /.test(detail) && !/USING (COVERING )?INDEX/.test(detail))
    .filter((detail) => {
      const table = detail.replace(/^SCAN (TABLE )?/, "").split(/\s/)[0]!;
      return !SMALL_TABLES.has(table) && !/^(SUBQUERY|CO-ROUTINE|\()/.test(table);
    })
    .map((detail) => `${detail} <= ${plan.sql.replace(/\s+/g, " ").slice(0, 160)}`));
}
