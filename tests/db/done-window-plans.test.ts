import { afterEach, describe, expect, test } from "bun:test";

import { dashboardOf, dashboardViews } from "../support/dashboard";
import { doneWorld, idOf } from "../support/done-window-world";

const worlds: Array<Awaited<ReturnType<typeof doneWorld>>> = [];
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((created) => created.close()));
});

/** About 3,300 issues over three repositories, mostly finished, with relationships. */
async function history() {
  const w = await doneWorld();
  worlds.push(w);
  w.store.upsertRepository({ id: "gamma", configName: "gamma", source: "github", address: "owner/gamma", folder: w.root, configHash: w.config.hash });
  w.store.sqlite().transaction(() => {
    for (let number = 1; number <= 3_000; number += 1) {
      const repo = (["alpha", "beta", "gamma"] as const)[number % 3]!;
      if (number % 50 === 0) w.add({ repo, number, state: "unlisted" });
      else if (number % 40 === 0) w.add({ repo, number, stage: "implementation", state: "active", labels: ["conveyor", "conveyor:implementation"] });
      else w.add({ repo, number, title: number % 7 === 0 ? `Archive ${number}` : `Item ${number}`, day: number });
    }
    for (let number = 3_001; number <= 3_020; number += 1) w.live(number, { repo: number % 2 ? "alpha" : "beta", state: "blocked" });
  })();
  w.store.replaceRelationships(idOf("alpha", 3_001), { parentId: idOf("beta", 3_002), siblingOrder: 1 }, [idOf("alpha", 3)]);
  w.store.replaceRelationships(idOf("alpha", 3), { parentId: idOf("alpha", 6), siblingOrder: 1 }, []);
  w.store.sqlite().query("ANALYZE").run();
  return w;
}

interface Statement { sql: string; args: unknown[] }
/** Records every statement the store runs, with its bound arguments. */
function observe(w: Awaited<ReturnType<typeof history>>) {
  const database = w.store.sqlite();
  const original = database.query.bind(database);
  const seen: Statement[] = [];
  (database as { query: unknown }).query = (sql: string) => {
    const statement = original(sql);
    return new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property === "all" || property === "get" || property === "values") {
          return (...args: unknown[]) => { seen.push({ sql, args }); return (value as (...a: unknown[]) => unknown).apply(target, args); };
        }
        return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
      },
    });
  };
  return { seen, stop: () => { (database as { query: unknown }).query = original; } };
}

const plan = (w: Awaited<ReturnType<typeof history>>, statement: Statement): string[] =>
  (w.store.sqlite().query(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...(statement.args as never[])) as Array<{ detail: string }>).map((row) => row.detail);

/**
 * Statements this item does not make indexed, by name: the Workers and System paths (#924, #919), the awaiting-source
 * attention rule (#961), and the Reports queries including the per-machine one (#921).
 */
const EXCLUDED: Array<{ name: string; pattern: RegExp }> = [
  { name: "Workers and System (#924, #919)", pattern: /\b(workers?|worker_load|worker_leases|step_worker_waits|step_executions|harness_quota_events)\b/i },
  { name: "Reports (#921)", pattern: /pending_since IS NOT NULL|FROM findings f JOIN issues i|r\.kind <> 'steering' AND r\.stage_id|FROM issues\s*$/ },
  { name: "SQLite internals", pattern: /sqlite_master|pragma/i },
];
const bareScan = (detail: string) => /^SCAN (?!CONSTANT)(\w+)( AS \w+)?$/i.test(detail.trim()) || /^SCAN (?!CONSTANT)\w+ AS \w+$/i.test(detail.trim());

describe("persisted-data queries of the live dashboard and its history paths", () => {
  test("AC-8.1 every SELECT on the rebuild, Done search, load more, the count and an old item's details is indexed", async () => {
    const w = await history();
    const views = dashboardViews(w.service);
    const observed = observe(w);
    try {
      w.snapshot();
      const reads = dashboardOf(w.service).reads;
      reads.getDashboardDone!({ limit: 50, q: "", repositoryIds: [] });
      reads.getDashboardDone!({ limit: 200, q: "", repositoryIds: [] });
      reads.getDashboardDone!({ limit: 50, q: "archive", repositoryIds: ["alpha"] });
      views.issueDetails("csrf", idOf("alpha", 5));
    } finally {
      observed.stop();
    }
    const selects = observed.seen.filter(({ sql }) => /^\s*(SELECT|WITH)/i.test(sql) && !EXCLUDED.some(({ pattern }) => pattern.test(sql)));
    expect(selects.length).toBeGreaterThan(10);
    expect(selects.some(({ sql }) => /^\s*SELECT 'issues' AS source/.test(sql))).toBe(true);
    expect(selects.some(({ sql }) => /usage_cost_entries/.test(sql))).toBe(true);
    const scans = selects.flatMap((statement) => plan(w, statement).filter(bareScan).map((detail) => `${detail}: ${statement.sql.replace(/\s+/g, " ").slice(0, 160)}`));
    expect([...new Set(scans)]).toEqual([]);
  });
});

const FINISHED_QUERY = (w: Awaited<ReturnType<typeof history>>, extra: { repositoryIds?: string[]; words?: string[] } = {}) => ({
  repositoryIds: extra.repositoryIds ?? [],
  words: extra.words ?? [],
  workflows: Object.keys(w.config.repositories).map((repositoryId) => ({ repositoryId, stages: ["implementation"], sourceStageLabels: ["conveyor:implementation"] })),
  stageActors: [],
});

describe("the Done window and count queries", () => {
  test("AC-8.2 the window is ordered and bounded by an index, without sorting", async () => {
    const w = await history();
    const observed = observe(w);
    try { w.store.listFinishedIssues(FINISHED_QUERY(w), 50); } finally { observed.stop(); }
    const statement = observed.seen.find(({ sql }) => /FROM issues INDEXED BY/.test(sql))!;
    const rows = plan(w, statement);
    expect(rows.some((detail) => /^SEARCH issues USING INDEX issues_done_window_idx/.test(detail))).toBe(true);
    expect(rows.some((detail) => /TEMP B-TREE/.test(detail))).toBe(false);
  });

  test("AC-8.3 the count uses an index, loads no item record and equals the hand-computed counts", async () => {
    const w = await history();
    const reads = w.recorder();
    const observed = observe(w);
    let counts: number[];
    try {
      counts = [
        w.store.countFinishedIssues(FINISHED_QUERY(w)),
        w.store.countFinishedIssues(FINISHED_QUERY(w, { repositoryIds: ["alpha"] })),
        w.store.countFinishedIssues(FINISHED_QUERY(w, { words: ["archive"] })),
      ];
    } finally { observed.stop(); }
    // Of 3,000 items, multiples of 50 are unlisted (60) and multiples of 40 are in a workflow stage (60, but gamma has no workflow, so 20 of them count as finished): 3,000 - 60 - 40 = 2,900. Every third item is alpha (960 of them); every seventh is "Archive" (412).
    expect(counts).toEqual([2_900, 960, 412]);
    expect(reads.records()).toHaveLength(0);
    const counted = observed.seen.filter(({ sql }) => /COUNT\(\*\) AS count FROM issues/.test(sql));
    expect(counted).toHaveLength(3);
    for (const statement of counted) {
      const rows = plan(w, statement);
      expect(rows.some((detail) => /USING (COVERING )?INDEX/.test(detail))).toBe(true);
      expect(rows.filter(bareScan)).toEqual([]);
    }
  });

  test("AC-8.4 the indexes arrive by migration on a new database and on one upgraded from the previous version", async () => {
    const w = await history();
    const names = ["issues_done_window_idx", "issues_closed_workflow_idx", "issues_projected_state_idx", "issue_relationships_parent_idx"];
    const indexes = (store: typeof w.store) => (store.sqlite().query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const name of names) expect(indexes(w.store)).toContain(name);

    // A database from before the migration: no such index, the previous schema version, its rows in place.
    const path = w.store.filename();
    const before = w.store.listIssues().length;
    w.store.sqlite().exec(`${names.map((name) => `DROP INDEX ${name};`).join(" ")} DROP INDEX runs_running_idx; DROP INDEX stage_states_running_idx; DROP INDEX runs_kind_started_idx; ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; ALTER TABLE step_executions DROP COLUMN reused_from; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered; DELETE FROM schema_migrations WHERE version >= 66;`);
    expect(indexes(w.store)).not.toContain("issues_done_window_idx");
    w.store.close();
    const { ConveyorStore } = await import("../../src/db/store");
    const upgraded = await ConveyorStore.open(path);
    try {
      expect(upgraded.schemaVersion()).toBe(72);
      for (const name of names) expect(indexes(upgraded)).toContain(name);
      expect(upgraded.listIssues()).toHaveLength(before);
      const sql = "SELECT * FROM issues INDEXED BY issues_done_window_idx WHERE issues.source_state = 'closed' ORDER BY issues.source_updated_at DESC, issues.repository_id, issues.source_number DESC LIMIT 50";
      const rows = (upgraded.sqlite().query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail);
      expect(rows.some((detail) => /USING INDEX issues_done_window_idx/.test(detail))).toBe(true);
      expect(rows.some((detail) => /TEMP B-TREE/.test(detail))).toBe(false);
    } finally {
      upgraded.close();
    }
  });
});
