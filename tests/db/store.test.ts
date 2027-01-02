import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { dispatchTool } from "../../src/tasks/dispatch";
import { ManualGateApprovals } from "../../src/db/manual-gates";
import { ReviewFindings } from "../../src/db/review-findings";
import { CriterionApprovals } from "../../src/db/review-records";
import { ItemTodos } from "../../src/db/todos";
import { UNDO_EVENT_CLASSES } from "../support/schema-rollback";
import { plansOf, recordStatements, seedFinishedHistory, unindexedScans } from "../support/finished-history";

const temporaryDirectories: string[] = [];
// Version 48 dropped this table; a database simulated at a version between 19 and 32 still has it,
// and version 33 copies its rows.
const LEGACY_MANUAL_GATE_REQUIREMENTS = "CREATE TABLE item_manual_gate_requirements (issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE, stage_id TEXT NOT NULL, gate_id TEXT NOT NULL, changed_at TEXT NOT NULL, PRIMARY KEY (issue_id, stage_id, gate_id));";

async function openStore(): Promise<ConveyorStore> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-store-"));
  temporaryDirectories.push(directory);
  return ConveyorStore.open(path.join(directory, "conveyor.sqlite"));
}

afterEach(async () => {
  setSystemTime();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("ConveyorStore", () => {
  test("the queries a dashboard repeats for every item and every open tab never scan a whole table", async () => {
    const store = await openStore();
    const plan = (sql: string, ...args: string[]) =>
      (store.sqlite().query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((row) => row.detail).join("; ");

    // costSummary({ issueId }), once per card.
    expect(plan("SELECT COUNT(*) FROM usage_cost_entries u JOIN runs r ON r.id = u.run_id WHERE r.issue_id = ?", "i1")).not.toMatch(/SCAN (u|r)\b/);
    // latestRunSummary(issueId).
    expect(plan("SELECT id FROM runs r WHERE r.issue_id = ? ORDER BY r.started_at DESC, r.id DESC LIMIT 1", "i1")).toContain("runs_issue_idx");
    // Run events by time, for retention.
    expect(plan("SELECT MAX(created_at) FROM run_events")).toContain("run_events_created_idx");
    store.close();
  });

  test("latestRunSummary ignores a later steering run attributed to the item", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "r", configName: "r", source: "github", address: "o/r", folder: "/work/r", configHash: "h" });
    store.upsertIssue({ id: "i1", repositoryId: "r", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "T", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    const insert = "INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at) VALUES (?, 'i1', ?, 1, ?, ?, 'h', ?)";
    store.sqlite().query(insert).run("producer-run", "implementation", "producer", "succeeded", "2026-01-01T00:00:00.000Z");
    store.sqlite().query(insert).run("steering-run", "steering", "steering", "failed", "2026-01-01T01:00:00.000Z");

    expect(store.latestRunSummary("i1")?.id).toBe("producer-run");
    store.close();
  });

  test("migrates a new database with durable SQLite settings", async () => {
    const store = await openStore();

    expect(store.pragma("journal_mode")).toEqual([{ journal_mode: "wal" }]);
    expect(store.pragma("foreign_keys")).toEqual([{ foreign_keys: 1 }]);
    expect(store.schemaVersion()).toBe(87);

    store.close();
  });

  test("commits a transaction's writes together and rolls all of them back when it throws", async () => {
    const store = await openStore();
    const repository = (id: string) => ({ id, configName: id, source: "github", address: `owner/${id}`, folder: `/work/${id}`, configHash: "h" });

    expect(store.transaction(() => {
      store.upsertRepository(repository("kept"));
      return "done";
    })).toBe("done");
    expect(() => store.transaction(() => {
      store.upsertRepository(repository("dropped"));
      throw new Error("abandoned");
    })).toThrow("abandoned");

    expect(store.listRepositories().map((record) => record.id)).toEqual(["kept"]);
    store.close();
  });

  test("backs its open database up to a copy that opens with the same data", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/my-app", folder: "/work/app", configHash: "h" });
    const target = path.join(path.dirname(store.filename()), "backup.sqlite");

    store.backupTo(target);
    store.close();

    const copy = await ConveyorStore.open(target);
    expect(copy.listRepositories().map((record) => record.address)).toEqual(["owner/my-app"]);
    copy.close();
  });

  test("a run stored before step executions was recorded shows no machine, whatever the leases say", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-executions-migration-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Title", body: "Body", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-20T00:00:00.000Z" });
    store.createRun({ id: "old-run", issueId: "issue", stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: "h", startedAt: "2026-10-20T10:00:00.000Z" });
    store.finishRun("old-run", { status: "succeeded", exitCode: 0, result: null, sessionId: null, finishedAt: "2026-10-20T10:05:00.000Z", usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "unavailable", durationMs: 0 } });
    // A worker holds a lease for the same item, stage and step at the same time: it must not be taken for the run's machine.
    const workers = store.workers();
    workers.createEnrollment("pi", "hash", new Date(Date.now() + 60_000).toISOString());
    const { id } = workers.join("hash", "key")!;
    workers.grantLease(id, "job-1", { repositoryId: "repo", itemId: "issue", stageId: "implementation", stepId: "implement" });
    store.sqlite().exec("ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json; DROP INDEX worker_leases_unconfirmed; ALTER TABLE worker_leases DROP COLUMN unconfirmed; DROP TABLE step_worker_waits; DROP TABLE step_executions; DROP TABLE worker_load; ALTER TABLE workers DROP COLUMN release_at; ALTER TABLE criterion_test_evidence DROP COLUMN base_satisfied_reason; ALTER TABLE source_events DROP COLUMN repository_id; ALTER TABLE source_events DROP COLUMN item_number; DROP TABLE criterion_test_evidence_lookups; DROP TABLE release_lookups; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered; DELETE FROM schema_migrations WHERE version >= 56;");
    store.close();

    store = await ConveyorStore.open(database);
    expect(store.schemaVersion()).toBe(87);
    // The load table is back, the worker kept its row and has no load.
    expect(store.workers().get(id)).toMatchObject({ name: "pi", load: null });
    expect(store.workers().recordLoad(id, { cpuLoad: 1, memoryUsedBytes: 1, memoryTotalBytes: 2, diskFreeBytes: 1, diskTotalBytes: 2 }, new Date().toISOString())).toBe(true);
    const entries = () => store.listIssueActivityPage("issue", { limit: 20 }).entries;
    expect(entries()).toMatchObject([{ run: { id: "old-run", status: "succeeded", startedAt: "2026-10-20T10:00:00.000Z", finishedAt: "2026-10-20T10:05:00.000Z" }, execution: null }]);
    store.close();

    store = await ConveyorStore.open(database);
    expect(entries()).toMatchObject([{ run: { id: "old-run" }, execution: null }]);
    // A run after the migration records its machine as usual.
    store.createRun({ id: "new-run", issueId: "issue", stageId: "implementation", attempt: 2, kind: "producer", status: "running", configHash: "h", startedAt: "2026-10-21T10:00:00.000Z" });
    store.stepExecutions().start({ itemId: "issue", stageId: "implementation", stepId: "implement", kind: "agent", runId: "new-run", machine: { kind: "worker", workerId: id, name: "pi" } });
    expect(entries()).toMatchObject([{ run: { id: "new-run" }, execution: { machine: { kind: "worker", name: "pi" } } }, { run: { id: "old-run" }, execution: null }]);
    store.close();
  });

  test("a restart ends the steps that were still running as interrupted and leaves the ended ones alone", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-executions-recovery-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    const executions = () => store.stepExecutions();
    const running = (kind: "agent" | "script") => executions().start({ itemId: "issue", stageId: "verify", stepId: "check", kind, machine: { kind: "coordinator" } });
    const [agent, script, ended] = [running("agent"), running("script"), running("script")] as [string, string, string];
    executions().finish(ended, "failed");
    const before = executions().get(ended);
    store.close();

    store = await ConveyorStore.open(database);
    store.recoverInterruptedExecutions("config-hash");
    for (const id of [agent, script]) expect(executions().get(id)).toMatchObject({ outcome: "interrupted", finishedAt: expect.any(String) });
    expect(executions().get(ended)).toEqual(before);
    store.close();
  });

  test("migrates existing findings to the general type", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-findings-migration-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Title", body: "Body", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-20T00:00:00.000Z" });
    store.sqlite().exec(`
      ${UNDO_EVENT_CLASSES}
      ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json;
      ALTER TABLE findings DROP COLUMN criterion_ids_json;
      ALTER TABLE findings DROP COLUMN type; DROP TABLE pending_pause_relabels; DROP TABLE pending_purges; DROP TABLE purged_generations;
      DROP INDEX source_events_received_at_idx; DROP TABLE review_thread_evidence; DROP TABLE review_thread_imports; DROP TABLE operator_mcp_tokens; DROP TABLE step_worker_waits; DROP TABLE step_executions; DROP TABLE worker_load; DROP TABLE worker_leases; DROP TABLE worker_enrollments; DROP TABLE workers; DROP TABLE manual_gate_head_approvals; DROP TABLE item_stop_summaries; ALTER TABLE criterion_test_evidence_tests DROP COLUMN case_id; ALTER TABLE criterion_test_evidence DROP COLUMN base_satisfied_reason; ALTER TABLE source_events DROP COLUMN repository_id; ALTER TABLE source_events DROP COLUMN item_number; DROP TABLE criterion_test_evidence_lookups; DROP TABLE release_lookups; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; DELETE FROM schema_migrations WHERE version >= 41;
      INSERT INTO findings(id, issue_id, run_id, provider_key, author, source, head_sha, state, path, line, url, body, created_at)
      VALUES ('finding', 'issue', NULL, NULL, 'reviewer', 'agent', 'head', 'open', NULL, NULL, '', 'Existing finding', '2026-10-20T00:00:00.000Z');
    `);
    store.close();

    store = await ConveyorStore.open(database);
    expect(new ReviewFindings(store.sqlite()).get("issue", "finding")).toMatchObject({ type: "general", criterionIds: [] });
    store.close();
  });

  test("AC-32.1: an open finding stored before priorities existed migrates open and without a priority", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-priority-migration-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Title", body: "Body", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-20T00:00:00.000Z" });
    store.sqlite().exec(`
      ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions;
      ALTER TABLE step_executions DROP COLUMN reused_from; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation;
      ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered;
      DROP TABLE review_gate_decisions; DELETE FROM schema_migrations WHERE version >= 69;
      INSERT INTO findings(id, issue_id, run_id, provider_key, author, source, head_sha, state, path, line, url, body, type, criterion_ids_json, created_at)
      VALUES ('finding', 'issue', NULL, NULL, 'reviewer', 'agent', 'head', 'open', NULL, NULL, '', 'Existing finding', 'bug', '[]', '2026-10-20T00:00:00.000Z');
    `);
    store.close();

    store = await ConveyorStore.open(database);
    expect(store.schemaVersion()).toBe(87);
    expect(new ReviewFindings(store.sqlite()).get("issue", "finding")).toMatchObject({ state: "open", priority: null, escalation: null });
    expect(store.reviewRounds().decided("issue")).toBe(0);
    // The tool the implementer reads it through reports the same row: open, unprioritized, and blocking.
    store.createRun({ id: "run1", issueId: "issue", stageId: "implementation", attempt: 1, kind: "agent", status: "running", configHash: "h", startedAt: "2026-10-20T00:00:00.000Z" });
    const actor = { id: "kaveh", name: "Kaveh", title: "Implementer" };
    const listed = await dispatchTool(
      { name: "change.listFindings", input: {}, actor, grant: { runId: "run1", stageId: "implementation", issueScoped: true, actor, tasks: new Set(["change.listFindings"]) } },
      {
        registry: createTaskRegistry(), store,
        deps: () => ({
          store, config: { repositories: {} }, items: {}, repository: { id: "repo", address: "owner/my-app", folder: "repository", baseBranch: "main" },
          issueId: "issue", sourceGuidance: "", git: {}, workspaces: {}, codeHost: null, run: { id: "run1", actor: null },
        }) as never,
        liveHeadSha: async () => null,
      },
    ) as { findings: Array<{ id: string; state: string; priority: string | null; blocking?: boolean }> };
    expect(listed.findings).toHaveLength(1);
    expect(listed.findings[0]).toMatchObject({ id: "finding", state: "open", priority: null, blocking: true });
    store.close();
  });

  test("AC-4.1: usage rows stored before exact output counts keep their numbers and count as not exact", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-output-exact-migration-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Title", body: "Body", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-20T00:00:00.000Z" });
    const run = (id: string) => store.createRun({ id, issueId: "issue", stageId: "implementation", attempt: 1, kind: "agent", status: "running", configHash: "h", startedAt: "2026-10-20T00:00:00.000Z" });
    for (const id of ["r1", "r2", "r3"]) run(id);
    store.sqlite().exec(`
      DROP INDEX usage_cost_entries_totals_idx; ALTER TABLE usage_cost_entries DROP COLUMN output_exact; DELETE FROM schema_migrations WHERE version >= 85;
      INSERT INTO usage_cost_entries(id, run_id, input_tokens, output_tokens, cached_tokens, amount, currency, source, duration_ms, created_at)
      VALUES ('u1', 'r1', 10, 5, 1, 0.25, 'USD', 'reported', 100, '2026-10-20T00:00:00.000Z'),
             ('u2', 'r2', 7, 2, 0, 0, 'USD', 'unavailable', 100, '2026-10-20T00:00:00.000Z');
    `);
    store.close();

    store = await ConveyorStore.open(database);
    expect(store.schemaVersion()).toBe(87);
    const rows = () => store.sqlite().query("SELECT run_id, input_tokens, output_tokens, cached_tokens, amount, currency, source, output_exact FROM usage_cost_entries ORDER BY run_id").all();
    expect(rows()).toEqual([
      { run_id: "r1", input_tokens: 10, output_tokens: 5, cached_tokens: 1, amount: 0.25, currency: "USD", source: "reported", output_exact: 0 },
      { run_id: "r2", input_tokens: 7, output_tokens: 2, cached_tokens: 0, amount: 0, currency: "USD", source: "unavailable", output_exact: 0 },
    ]);
    expect(store.costSummaryByStage({ issueId: "issue" }).get("implementation")).toMatchObject({ runs: 2, inputTokens: 17, outputTokens: 7, amount: 0.25, inexactOutputRuns: 2 });
    store.finishRun("r3", { status: "succeeded", exitCode: 0, result: {}, sessionId: null, usage: { inputTokens: 1, outputTokens: 40, cachedTokens: 0, amount: 0, currency: "USD", source: "unavailable", durationMs: 1, outputExact: true } });
    expect(rows().at(-1)).toMatchObject({ run_id: "r3", output_exact: 1 });
    expect(store.costSummaryByStage({ issueId: "issue" }).get("implementation")).toMatchObject({ runs: 3, inexactOutputRuns: 2 });
    store.close();
  });

  test("preserves an existing projection as the accepted snapshot when adding provenance", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-store-migration-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Paused title", body: "Paused body", sourceState: "open", labels: ["conveyor:refinement"], sourceUpdatedAt: "2026-10-16T00:00:00.000Z" });
    store.sqlite().exec(LEGACY_MANUAL_GATE_REQUIREMENTS + "ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP TABLE ci_gate_observations; DROP TABLE ci_failure_windows; DROP INDEX issues_recovery_candidates_idx; ALTER TABLE issues DROP COLUMN projection_changed_at; DROP TABLE github_mirror; DROP TABLE repository_pauses; DROP TABLE board_approvals; DROP TABLE item_board_approval_requirements; DROP TABLE wait_subscriptions; DROP TABLE event_consumers; DROP TABLE events; DROP INDEX dependencies_blocker_idx; DROP TABLE terminal_home_reclamation_failures; DROP TABLE repository_trust_statuses; ALTER TABLE issues DROP COLUMN accepted_text_at; ALTER TABLE findings DROP COLUMN criterion_ids_json; ALTER TABLE findings DROP COLUMN type; DROP TABLE pending_pause_relabels; DROP TABLE pending_purges; DROP TABLE purged_generations; DROP INDEX source_events_received_at_idx; DROP TABLE review_thread_evidence; DROP TABLE review_thread_imports; DROP TABLE operator_mcp_tokens; DROP TABLE step_worker_waits; DROP TABLE step_executions; DROP TABLE worker_load; DROP TABLE worker_leases; DROP TABLE worker_enrollments; DROP TABLE workers; DROP TABLE manual_gate_head_approvals; DROP TABLE item_stop_summaries; ALTER TABLE criterion_test_evidence_tests DROP COLUMN case_id; ALTER TABLE criterion_test_evidence DROP COLUMN base_satisfied_reason; ALTER TABLE source_events DROP COLUMN repository_id; ALTER TABLE source_events DROP COLUMN item_number; DROP TABLE criterion_test_evidence_lookups; DROP TABLE release_lookups; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; DELETE FROM schema_migrations WHERE version >= 27;");
    store.close();

    store = await ConveyorStore.open(database);
    expect(store.getIssue("issue")).toMatchObject({ title: "Paused title", body: "Paused body", acceptedTextAt: "2026-10-16T00:00:00.000Z" });
    store.close();
  });

  test("migrates legacy per-gate requirements to one board approval per stage", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-board-approval-migration-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Title", body: "Body", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-16T00:00:00.000Z" });
    store.sqlite().exec(`
      ${UNDO_EVENT_CLASSES}
      ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json;
      ${LEGACY_MANUAL_GATE_REQUIREMENTS}
      DROP TABLE ci_gate_observations;
      DROP TABLE ci_failure_windows;
      DROP INDEX issues_recovery_candidates_idx;
      ALTER TABLE issues DROP COLUMN projection_changed_at;
      DROP TABLE github_mirror;
      DROP TABLE repository_pauses;
      DROP TABLE board_approvals;
      DROP TABLE item_board_approval_requirements;
      ALTER TABLE findings DROP COLUMN criterion_ids_json;
      ALTER TABLE findings DROP COLUMN type; DROP TABLE pending_pause_relabels; DROP TABLE pending_purges; DROP TABLE purged_generations;
      DROP INDEX source_events_received_at_idx; DROP TABLE review_thread_evidence; DROP TABLE review_thread_imports; DROP TABLE operator_mcp_tokens; DROP TABLE step_worker_waits; DROP TABLE step_executions; DROP TABLE worker_load; DROP TABLE worker_leases; DROP TABLE worker_enrollments; DROP TABLE workers; DROP TABLE manual_gate_head_approvals; DROP TABLE item_stop_summaries; ALTER TABLE criterion_test_evidence_tests DROP COLUMN case_id; ALTER TABLE criterion_test_evidence DROP COLUMN base_satisfied_reason; ALTER TABLE source_events DROP COLUMN repository_id; ALTER TABLE source_events DROP COLUMN item_number; DROP TABLE criterion_test_evidence_lookups; DROP TABLE release_lookups; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; DELETE FROM schema_migrations WHERE version >= 33;
      INSERT INTO item_manual_gate_requirements(issue_id, stage_id, gate_id, changed_at) VALUES
        ('issue', 'implementation', 'ci.passed', '2026-10-16T00:00:00.000Z'),
        ('issue', 'implementation', 'change.findingsResolved', '2026-10-17T00:00:00.000Z'),
        ('issue', 'review', 'ci.passed', '2026-10-15T00:00:00.000Z');
    `);
    store.close();

    store = await ConveyorStore.open(database);
    expect(new ManualGateApprovals(store.sqlite()).listBoardApprovalRequirements("issue")).toEqual([
      { issueId: "issue", stageId: "implementation", changedAt: "2026-10-17T00:00:00.000Z" },
      { issueId: "issue", stageId: "review", changedAt: "2026-10-15T00:00:00.000Z" },
    ]);
    store.close();
  });

  test("keeps the copy of GitHub across a reopen, with each item's kind, format version and time", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-store-mirror-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    const at = Date.parse("2026-10-18T10:00:00Z");
    store.githubMirror().set("repos/owner/app/issues/7", { kind: "issue", version: 1, value: { number: 7, title: "Seven" }, at });
    store.githubMirror().set("repos/owner/app/pulls/9", { kind: "change", version: 1, value: { number: 9 }, at });
    store.close();
    store = await ConveyorStore.open(database);
    const mirror = store.githubMirror();
    expect(mirror.get("repos/owner/app/issues/7")).toEqual({ kind: "issue", version: 1, value: { number: 7, title: "Seven" }, at });
    expect(mirror.keys("repos/owner/app/issues/")).toEqual(["repos/owner/app/issues/7"]);
    mirror.delete("repos/owner/app/issues/7");
    expect(mirror.get("repos/owner/app/issues/7")).toBeNull();
    store.close();
  });

  test("persists the last observed repository trust status", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });

    store.setRepositoryTrustStatus({ repositoryId: "repo", visibility: "public", checkedAt: "2026-10-16T00:00:00.000Z", warning: null });
    expect(store.repositoryTrustStatus("repo")).toEqual({ repositoryId: "repo", visibility: "public", checkedAt: "2026-10-16T00:00:00.000Z", warning: null });

    store.setRepositoryTrustStatus({ repositoryId: "repo", visibility: "unknown", checkedAt: "2026-10-16T01:00:00.000Z", warning: "Read access is unavailable." });
    expect(store.repositoryTrustStatus("repo")).toEqual({ repositoryId: "repo", visibility: "unknown", checkedAt: "2026-10-16T01:00:00.000Z", warning: "Read access is unavailable." });
    store.close();
  });

  test("persists a repository pause without changing repository configuration", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-store-pause-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    const repository = { id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" };
    store.upsertRepository(repository);

    const pause = store.pauseRepository("repo", "Ada", "Conserve CI time");
    expect(store.repositoryPause("repo")).toEqual(pause);
    store.close();

    store = await ConveyorStore.open(database);
    expect(store.repositoryPause("repo")).toEqual(pause);
    expect(store.repositoryPause("missing")).toBeNull();
    store.upsertRepository(repository);
    expect(store.repositoryPause("repo")).toEqual(pause);
    expect(() => store.pauseRepository("repo", "Ada", null)).toThrow("already paused");
    expect(store.resumeRepository("repo")).toEqual(pause);
    expect(store.repositoryPause("repo")).toBeNull();
    expect(() => store.resumeRepository("repo")).toThrow("not paused");
    store.close();
  });

  test("lists completed transitions and independent Done events in stable time order", async () => {
    const store = await openStore();
    for (const id of ["repo-a", "repo-b"]) {
      store.upsertRepository({ id, configName: id, source: "github", address: `owner/${id}`, folder: `/srv/${id}`, configHash: "config-hash" });
    }
    for (const [id, repositoryId, number] of [["recorded", "repo-a", 1], ["legacy", "repo-b", 2], ["transition-a", "repo-a", 3], ["transition-b", "repo-b", 4]] as const) {
      store.upsertIssue({ id, repositoryId, sourceNumber: number, sourceUrl: `https://example.test/${number}`, title: `Item ${number}`, body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-15T00:00:00.000Z" });
    }
    const completeTransition = (id: string, issueId: string) => {
      store.beginStageTransition({
        id, issueId, fromStage: "review", toStage: "cleanup", kind: "advance", sourceMutationId: null,
        detail: { reason: `Reason for ${id}`, requiredFixes: [], resultStatus: null },
      });
      store.completeStageTransition(id);
    };
    completeTransition("transition-a", "transition-a");
    completeTransition("transition-b", "transition-b");
    store.sqlite().query("UPDATE stage_transitions SET created_at = ? WHERE id = ?").run("2026-10-15T12:03:00.000Z", "transition-a");
    store.sqlite().query("UPDATE stage_transitions SET created_at = ? WHERE id = ?").run("2026-10-15T12:03:00.000Z", "transition-b");

    store.setIssueProjection("recorded", { stage: "cleanup", state: "active", warning: null });
    store.setIssueProjection("recorded", { stage: "cleanup", state: "done", warning: null });
    store.sqlite().query("UPDATE push_events SET created_at = ? WHERE category = 'done' AND target = ?").run("2026-10-15T12:02:00.000Z", "recorded");

    store.activateEnrollment("legacy");
    store.upsertPullRequest({ issueId: "legacy", id: "legacy-pr", number: 2, url: "https://example.test/pr/2", state: "merged", mergedAt: "2026-10-15T12:01:00.000Z" });
    store.sqlite().query("UPDATE issues SET projected_stage = ?, projected_state = ? WHERE id = ?").run("cleanup", "done", "legacy");

    const events = store.listRecentActivity({ from: "2026-10-15T12:00:00.000Z", before: null, limit: 10 });
    expect(events.map((event) => event.id)).toEqual(["transition:transition-b", "transition:transition-a", expect.stringMatching(/^done:/), "done:fallback:legacy"]);
    expect(events.find((event) => event.id === "transition:transition-a")).toMatchObject({ kind: "advance", reason: "Reason for transition-a", fromStage: "review", toStage: "cleanup" });
    expect(events.filter((event) => event.issueId === "recorded")).toHaveLength(1);
    expect(events.find((event) => event.id === "done:fallback:legacy")).toMatchObject({ source: "done-fallback", occurredAt: "2026-10-15T12:01:00.000Z" });
    expect(store.listRecentActivity({ from: "2026-10-15T12:00:00.000Z", before: null, limit: 10, repositoryIds: ["repo-a"] }).map((event) => event.repositoryId)).toEqual(["repo-a", "repo-a"]);
    const paged: string[] = [];
    let before: { occurredAt: string; id: string } | null = null;
    for (let page = 0; page < events.length; page += 1) {
      const [event] = store.listRecentActivity({ from: "2026-10-15T12:00:00.000Z", before, limit: 1 });
      expect(event).toBeDefined();
      paged.push(event!.id);
      before = { occurredAt: event!.occurredAt, id: event!.id };
    }
    expect(paged).toEqual(events.map((event) => event.id));
    expect(store.listRecentActivity({ from: "2026-10-15T12:03:00.000Z", before: null, limit: 10 }).map((event) => event.id)).toEqual(["transition:transition-b", "transition:transition-a"]);
    const plan = JSON.stringify(store.sqlite().query("EXPLAIN QUERY PLAN SELECT id FROM stage_transitions INDEXED BY stage_transitions_created_at_idx WHERE status = 'completed' AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?").all("2026-10-15T12:00:00.000Z", 10));
    expect(plan).toContain("stage_transitions_created_at_idx");
    const donePlan = JSON.stringify(store.sqlite().query("EXPLAIN QUERY PLAN SELECT id FROM push_events INDEXED BY push_events_done_created_at_idx WHERE category = 'done' AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?").all("2026-10-15T12:00:00.000Z", 10));
    expect(donePlan).toContain("push_events_done_created_at_idx");
    const fallbackPlan = JSON.stringify(store.sqlite().query("EXPLAIN QUERY PLAN SELECT id FROM pull_requests INDEXED BY pull_requests_merged_at_idx WHERE merged_at >= ? ORDER BY merged_at DESC, id DESC LIMIT ?").all("2026-10-15T12:00:00.000Z", 10));
    expect(fallbackPlan).toContain("pull_requests_merged_at_idx");
    store.close();
  });

  test("pages same-time mixed-case activity IDs in SQLite cursor order", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: "/srv/repo", configHash: "config-hash" });
    for (const [id, number] of [["github:Zed", 1], ["github:abc", 2]] as const) {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.test/${number}`, title: id, body: "", sourceState: "closed", labels: [], sourceUpdatedAt: "2026-10-15T00:00:00.000Z" });
      store.activateEnrollment(id);
      store.upsertPullRequest({ issueId: id, id: `pr-${number}`, number, url: `https://example.test/pr/${number}`, state: "merged", mergedAt: "2026-10-15T12:00:00.000Z" });
      store.sqlite().query("UPDATE issues SET projected_stage = ?, projected_state = ? WHERE id = ?").run("cleanup", "done", id);
    }

    const ids: string[] = [];
    let before: { occurredAt: string; id: string } | null = null;
    for (let page = 0; page < 2; page += 1) {
      const [event] = store.listRecentActivity({ from: null, before, limit: 1 });
      expect(event).toBeDefined();
      ids.push(event!.id);
      before = { occurredAt: event!.occurredAt, id: event!.id };
    }

    expect(ids).toEqual(["done:fallback:github:abc", "done:fallback:github:Zed"]);
    expect(new Set(ids)).toHaveLength(2);
    store.close();
  });

  test("treats a time-only activity cursor as strictly before its boundary for every source", async () => {
    const store = await openStore();
    const boundary = "2026-10-15T12:00:00.000Z";
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: "/srv/repo", configHash: "config-hash" });
    for (const [id, number] of [["transition", 1], ["recorded", 2], ["legacy", 3]] as const) {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.test/${number}`, title: id, body: "", sourceState: "closed", labels: [], sourceUpdatedAt: boundary });
    }

    store.beginStageTransition({
      id: "edge-transition", issueId: "transition", fromStage: "review", toStage: "cleanup", kind: "advance", sourceMutationId: null,
      detail: { reason: null, requiredFixes: [], resultStatus: null },
    });
    store.completeStageTransition("edge-transition");
    store.sqlite().query("UPDATE stage_transitions SET created_at = ? WHERE id = ?").run(boundary, "edge-transition");

    store.setIssueProjection("recorded", { stage: "cleanup", state: "active", warning: null });
    store.setIssueProjection("recorded", { stage: "cleanup", state: "done", warning: null });
    store.sqlite().query("UPDATE push_events SET created_at = ? WHERE category = 'done' AND target = ?").run(boundary, "recorded");

    store.activateEnrollment("legacy");
    store.upsertPullRequest({ issueId: "legacy", id: "legacy-pr", number: 3, url: "https://example.test/pr/3", state: "merged", mergedAt: boundary });
    store.sqlite().query("UPDATE issues SET projected_stage = ?, projected_state = ? WHERE id = ?").run("cleanup", "done", "legacy");

    const firstPage = store.listRecentActivity({ from: boundary, before: null, limit: 10 });
    const beforeBoundary = store.listRecentActivity({ from: null, before: { occurredAt: boundary, id: null }, limit: 10 });

    expect(firstPage).toHaveLength(3);
    expect(firstPage.filter((event) => event.source === "transition")).toHaveLength(1);
    expect(firstPage.filter((event) => event.source === "done")).toHaveLength(1);
    expect(firstPage.filter((event) => event.source === "done-fallback")).toHaveLength(1);
    expect(beforeBoundary).toEqual([]);
    expect([...firstPage, ...beforeBoundary]).toHaveLength(3);
    store.close();
  });

  test("persists and independently replaces criterion test evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-criterion-evidence-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    const store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "sample", source: "github", address: "owner/sample", folder: "workspace/sample", configHash: "hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Evidence", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
    store.replaceCriterionTestEvidence("issue", [
      { criterionId: "a", manual: false, tests: [{ name: "keeps A", file: "tests/a.test.ts", line: 3, description: "A behavior" }], baseSatisfiedReason: null, recordedHead: "record-a", sourceLinkHead: "record-a", recordedAt: "2026-01-01T00:00:00.000Z" },
      { criterionId: "m", manual: true, tests: [], baseSatisfiedReason: null, recordedHead: "record-m", sourceLinkHead: "record-m", recordedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    store.replaceCriterionTestEvidence("issue", [{ criterionId: "a", manual: false, tests: [{ name: "replaces A", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "record-b", sourceLinkHead: "record-b", recordedAt: "2026-01-02T00:00:00.000Z" }]);
    store.refreshCriterionTestEvidence("issue", "verified", new Map([["a", [8]]]));
    store.close();

    const restarted = await ConveyorStore.open(database);
    expect(restarted.criterionTestEvidence("issue")).toEqual([
      { criterionId: "a", manual: false, tests: [{ name: "replaces A", file: "tests/a.test.ts", line: 8 }], baseSatisfiedReason: null, recordedHead: "record-b", sourceLinkHead: "verified", recordedAt: "2026-01-02T00:00:00.000Z" },
      { criterionId: "m", manual: true, tests: [], baseSatisfiedReason: null, recordedHead: "record-m", sourceLinkHead: "record-m", recordedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    restarted.close();
  });

  test("persists the already-satisfied-on-base reason per criterion across a restart and clears it on replace", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-base-satisfied-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    const store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "sample", source: "github", address: "owner/sample", folder: "workspace/sample", configHash: "hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Evidence", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
    const at = "2026-01-01T00:00:00.000Z";
    store.replaceCriterionTestEvidence("issue", [
      { criterionId: "a", manual: false, tests: [{ name: "keeps A", file: "tests/a.test.ts" }], baseSatisfiedReason: "Pure refactor; already true on main", recordedHead: null, sourceLinkHead: null, recordedAt: at },
      { criterionId: "b", manual: false, tests: [{ name: "keeps B", file: "tests/b.test.ts" }], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: at },
      { criterionId: "m", manual: true, tests: [], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: at },
      { criterionId: "c", manual: false, tests: [{ name: "keeps C", file: "tests/c.test.ts" }], baseSatisfiedReason: "Old reason", recordedHead: null, sourceLinkHead: null, recordedAt: at },
    ]);
    store.replaceCriterionTestEvidence("issue", [{ criterionId: "c", manual: false, tests: [{ name: "keeps C", file: "tests/c.test.ts" }], baseSatisfiedReason: null, recordedHead: "h", sourceLinkHead: "h", recordedAt: at }]);
    store.refreshCriterionTestEvidence("issue", "verified", new Map([["c", [8]]]));
    store.close();

    const restarted = await ConveyorStore.open(database);
    const evidence = restarted.criterionTestEvidence("issue");
    expect(evidence.map((entry) => [entry.criterionId, entry.baseSatisfiedReason])).toEqual([["a", "Pure refactor; already true on main"], ["b", null], ["c", null], ["m", null]]);
    expect(evidence[0]!.tests).toEqual([{ name: "keeps A", file: "tests/a.test.ts" }]);
    expect(evidence[2]).toMatchObject({ tests: [{ name: "keeps C", file: "tests/c.test.ts", line: 8 }], sourceLinkHead: "verified" });
    restarted.close();
  });

  test("evidence recorded before the reason column reads back with no reason", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-base-satisfied-migration-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "sample", source: "github", address: "owner/sample", folder: "workspace/sample", configHash: "hash" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Evidence", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
    store.replaceCriterionTestEvidence("issue", [{ criterionId: "a", manual: false, tests: [{ name: "old", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: "h", sourceLinkHead: "h", recordedAt: "2026-01-01T00:00:00.000Z" }]);
    store.sqlite().exec("ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json; DROP INDEX worker_leases_unconfirmed; ALTER TABLE worker_leases DROP COLUMN unconfirmed; ALTER TABLE criterion_test_evidence DROP COLUMN base_satisfied_reason; ALTER TABLE source_events DROP COLUMN repository_id; ALTER TABLE source_events DROP COLUMN item_number; DROP TABLE criterion_test_evidence_lookups; DROP TABLE release_lookups; ALTER TABLE step_executions DROP COLUMN reused_from; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered; DELETE FROM schema_migrations WHERE version >= 60;");
    store.close();
    store = await ConveyorStore.open(database);
    expect(store.schemaVersion()).toBe(87);
    expect(store.criterionTestEvidence("issue")).toMatchObject([{ criterionId: "a", baseSatisfiedReason: null, tests: [{ name: "old", file: "tests/a.test.ts" }] }]);
    store.close();
  });

  describe("the release lookups of criterion evidence", () => {
    async function evidenceDatabase() {
      const directory = await mkdtemp(path.join(tmpdir(), "conveyor-evidence-lookups-"));
      temporaryDirectories.push(directory);
      const database = path.join(directory, "conveyor.sqlite");
      const store = await ConveyorStore.open(database);
      store.upsertRepository({ id: "repo", configName: "sample", source: "github", address: "owner/sample", folder: "workspace/sample", configHash: "hash" });
      store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Evidence", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
      const lookup = (tag: string) => store.releaseLookups().record("issue", {
        runId: null, source: { kind: "github" }, sourceName: "owner/my-app", options: { includePrereleases: false, count: 1 },
        fetchedAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", versions: [{ tag, url: `https://example.com/${tag}` }],
      }).id;
      return { database, store, lookup };
    }
    const entry = (criterionId: string, lookups?: string[]) => ({
      criterionId, manual: false, tests: [{ name: `keeps ${criterionId}`, file: "tests/a.test.ts" }], baseSatisfiedReason: null, ...(lookups ? { lookups } : {}),
      recordedHead: null, sourceLinkHead: null, recordedAt: "2026-01-01T00:00:00.000Z",
    });
    const rows = (store: ConveyorStore) => store.sqlite().query("SELECT criterion_id, lookup_id FROM criterion_test_evidence_lookups").all();

    test("AC-1.2: they survive a restart in their order, on the entry that cites them", async () => {
      const { database, store, lookup } = await evidenceDatabase();
      const [one, two] = [lookup("v1"), lookup("v2")];
      const entries = [entry("a", [two, one]), entry("b")];
      store.replaceCriterionTestEvidence("issue", entries);
      store.refreshCriterionTestEvidence("issue", "head", new Map([["a", [3]]]));
      store.close();
      const restarted = await ConveyorStore.open(database);
      expect(restarted.criterionTestEvidence("issue")).toEqual([{ ...entries[0]!, tests: [{ ...entries[0]!.tests[0]!, line: 3 }], sourceLinkHead: "head" }, entries[1]!]);
      restarted.close();
    });

    test("AC-1.3: evidence from before migration 64 is kept and cites no lookup", async () => {
      const { database, store } = await evidenceDatabase();
      store.replaceCriterionTestEvidence("issue", [entry("a")]);
      store.sqlite().exec("ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json; DROP TABLE criterion_test_evidence_lookups; ALTER TABLE step_executions DROP COLUMN reused_from; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered; DELETE FROM schema_migrations WHERE version >= 64;");
      expect(store.schemaVersion()).toBe(63);
      store.close();
      const upgraded = await ConveyorStore.open(database);
      expect(upgraded.schemaVersion()).toBe(87);
      expect(upgraded.criterionTestEvidence("issue")).toEqual([entry("a")]);
      upgraded.close();
    });

    test("AC-4.3: replacing an entry leaves no row behind, and neither does the item", async () => {
      const { store, lookup } = await evidenceDatabase();
      const one = lookup("v1");
      store.replaceCriterionTestEvidence("issue", [entry("m", [one]), entry("a", [one])]);
      expect(rows(store)).toHaveLength(2);
      store.replaceCriterionTestEvidence("issue", [{ ...entry("m"), manual: true, tests: [] }]);
      const replaced = store.criterionTestEvidence("issue").find((candidate) => candidate.criterionId === "m");
      expect(replaced).toMatchObject({ manual: true, tests: [] });
      expect(replaced).not.toHaveProperty("lookups");
      expect(rows(store)).toEqual([{ criterion_id: "a", lookup_id: one }]);
      store.finishPurge("issue");
      expect(rows(store)).toEqual([]);
      store.close();
    });
  });

  test("persists unverified criterion test evidence across a restart", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-unverified-criterion-evidence-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    const store = await ConveyorStore.open(database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "workspace", configHash: "h" });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Evidence", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
    store.replaceCriterionTestEvidence("issue", [{ criterionId: "a", manual: false, tests: [{ name: "keeps unverified", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-01-01T00:00:00.000Z" }]);
    store.close();

    const restarted = await ConveyorStore.open(database);
    expect(restarted.criterionTestEvidence("issue")).toEqual([{ criterionId: "a", manual: false, tests: [{ name: "keeps unverified", file: "tests/a.test.ts" }], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-01-01T00:00:00.000Z" }]);
    restarted.close();
  });

  test("seeds one superuser once and persists accounts, changed credentials, avatars, and session versions", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-accounts-"));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, "conveyor.sqlite");
    const store = await ConveyorStore.open(databasePath);
    store.seedDashboardSuperuser("admin", "initial-hash");
    store.seedDashboardSuperuser("admin", "restart-hash");
    const admin = store.dashboardAccountByUsername("ADMIN")!;
    expect(store.dashboardAccounts()).toHaveLength(1);
    expect(admin.passwordHash).toBe("initial-hash");
    store.changeDashboardPassword(admin.id, "changed-hash");
    store.changeDashboardAvatar(admin.id, "🦊");
    const user = store.createDashboardUser("reader", "reader-hash");
    store.close();

    const restarted = await ConveyorStore.open(databasePath);
    restarted.seedDashboardSuperuser("replacement", "replacement-hash");
    expect(restarted.dashboardAccounts()).toHaveLength(2);
    expect(restarted.dashboardAccountById(admin.id)).toMatchObject({ passwordHash: "changed-hash", avatar: "🦊", sessionVersion: 2 });
    expect(restarted.dashboardAccountByUsername("replacement")).toBeNull();
    expect(restarted.dashboardAccountById(user.id)).toMatchObject({ username: "reader", role: "user" });
    restarted.close();
  });

  test("updates source projections without losing Conveyor queue rank", async () => {
    const store = await openStore();
    store.recordConfigSnapshot("config-hash", { version: 1 });
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "Original title",
      body: "Body",
      sourceState: "closed",
      sourceStateReason: "completed",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    store.setQueueRank("issue-1", 42.5);

    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "Edited title",
      body: "Updated body",
      sourceState: "closed",
      sourceStateReason: "completed",
      labels: ["conveyor", "backend"],
      sourceUpdatedAt: "2026-01-02T00:00:00.000Z",
    });

    expect(store.getIssue("issue-1")).toMatchObject({
      title: "Edited title",
      labels: ["backend", "conveyor"],
      queueRank: 42.5,
      sourceStateReason: "completed",
    });
    store.close();
  });

  test("selects recovery candidates by workflow movement rather than a source edit", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "repo", configName: "sample", source: "github", address: "owner/my-app", folder: "workspace", configHash: "hash" });
    const source = {
      id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Item", body: "",
      sourceState: "open" as const, labels: ["conveyor", "conveyor:work"], sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    };
    store.upsertIssue(source);
    store.setIssueProjection("issue", { stage: "work", state: "blocked", warning: "Waiting on a dependency" });
    const unchangedAt = store.getIssue("issue")!.projectionChangedAt;

    store.upsertIssue({ ...source, sourceUpdatedAt: "2026-01-02T00:00:00.000Z" });

    expect(store.getIssue("issue")!.projectionChangedAt).toBe(unchangedAt);
    expect(store.listRecoveryCandidates("repo", unchangedAt).map((issue) => issue.id)).toEqual(["issue"]);

    setSystemTime(new Date(Date.now() + 2));
    store.setIssueProjection("issue", { stage: "review", state: "blocked", warning: "Waiting on a dependency" });

    expect(store.listRecoveryCandidates("repo", unchangedAt)).toEqual([]);
    store.close();
  });

  test("removes repositories that are no longer configured", async () => {
    const store = await openStore();
    for (const id of ["kept", "removed"]) {
      store.upsertRepository({
        id,
        configName: id,
        source: "github",
        address: `owner/${id}`,
        folder: `/srv/${id}`,
        configHash: "config-hash",
      });
      store.upsertIssue({
        id: `issue-${id}`,
        repositoryId: id,
        sourceNumber: 1,
        sourceUrl: `https://github.com/owner/${id}/issues/1`,
        title: id,
        body: "",
        sourceState: "open",
        labels: ["conveyor"],
        sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
      });
    }

    expect(store.removeRepositoriesExcept(["kept"])).toEqual(["removed"]);
    expect(store.listIssues().map((issue) => issue.id)).toEqual(["issue-kept"]);
    expect(store.removeRepositoriesExcept(["kept"])).toEqual([]);
    expect(store.removeRepositoriesExcept([])).toEqual(["kept"]);
    expect(store.listIssues()).toEqual([]);

    store.close();
  });

  test("deduplicates webhook deliveries and source mutations", async () => {
    const store = await openStore();

    expect(
      store.recordSourceEvent({
        source: "github",
        deliveryId: "delivery-1",
        eventType: "issues",
        payload: { action: "labeled" },
      }),
    ).toBe(true);
    expect(
      store.recordSourceEvent({
        source: "github",
        deliveryId: "delivery-1",
        eventType: "issues",
        payload: { action: "labeled" },
      }),
    ).toBe(false);

    const first = store.beginSourceMutation({
      idempotencyKey: "issue-1:status-comment:v1",
      source: "github",
      operation: "comment.upsert",
      request: { issue: 1 },
    });
    const duplicate = store.beginSourceMutation({
      idempotencyKey: "issue-1:status-comment:v1",
      source: "github",
      operation: "comment.upsert",
      request: { issue: 1 },
    });

    expect(duplicate).toEqual(first);
    store.completeSourceMutation(first.id, { commentId: 99 });
    expect(store.getSourceMutation(first.id)).toMatchObject({
      status: "succeeded",
      response: { commentId: 99 },
    });
    store.close();
  });

  test("records an issue stage journey with correction reasons", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "Journey",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:review"],
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });

    store.beginStageTransition({
      id: "transition-1",
      issueId: "issue-1",
      fromStage: "review",
      toStage: "implementation",
      kind: "correction",
      sourceMutationId: null,
      detail: {
        reason: "Concurrent finish can return null.",
        requiredFixes: ["Return duel-ended."],
        resultStatus: "changes-requested",
      },
    });
    store.completeStageTransition("transition-1");

    expect(store.listStageTransitions("issue-1")).toMatchObject([{
      id: "transition-1",
      fromStage: "review",
      toStage: "implementation",
      kind: "correction",
      status: "completed",
      reason: "Concurrent finish can return null.",
      requiredFixes: ["Return duel-ended."],
      resultStatus: "changes-requested",
      completedAt: expect.any(String),
    }]);
    store.close();
  });

  test("persists an ordered event timeline for a run", async () => {
    const store = await openStore();
    store.createRun({
      id: "run-1",
      issueId: null,
      stageId: "refinement",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: "config-hash",
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    store.appendRunEvent("run-1", "progress", { message: "reading issue" });
    store.appendRunEvent("run-1", "progress", { message: "writing criteria" });

    expect(store.listRunEvents("run-1").map((event) => event.payload)).toEqual([
      { message: "reading issue" },
      { message: "writing criteria" },
    ]);
    store.close();
  });

  test("retains Claude harness events with their emitting agent across database reopen", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-harness-events-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(database);
    store.createRun({
      id: "run-claude",
      issueId: null,
      stageId: "implementation",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: "config-hash",
      startedAt: "2026-10-03T14:00:00.000Z",
    });
    store.appendRunEvent("run-claude", "execution", { agentId: "implementer" });
    store.appendRunEvent("run-claude", "harness", {
      type: "rate_limit_event",
      rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: "2026-10-10T00:00:00Z" } } },
    });
    store.appendRunEvent("run-claude", "harness", { type: "assistant", message: "ordinary stream event" });
    // Simulate opening a populated database created before the indexed quota projection existed.
    store.sqlite().exec("ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json; DROP TABLE ci_gate_observations; DROP TABLE ci_failure_windows; DROP INDEX issues_recovery_candidates_idx; ALTER TABLE issues DROP COLUMN projection_changed_at; DROP TABLE github_mirror; DROP TABLE repository_pauses; DROP TABLE board_approvals; DROP TABLE item_board_approval_requirements; DROP TABLE wait_subscriptions; DROP TABLE event_consumers; DROP TABLE events; DROP TABLE terminal_home_reclamation_failures; DROP TABLE repository_trust_statuses; DROP TABLE skipped_review_artifacts; ALTER TABLE issues DROP COLUMN accepted_text_at; DROP TABLE manual_gate_approvals; DROP TABLE harness_quota_events; DROP TABLE item_indicators; DROP TABLE criterion_test_evidence_tests; DROP TABLE criterion_test_evidence; DROP INDEX conversation_messages_question_idx; ALTER TABLE conversation_messages DROP COLUMN question_id; ALTER TABLE stage_states DROP COLUMN execution_epoch; ALTER TABLE issues DROP COLUMN metadata_json; DROP INDEX runs_issue_idx; DROP INDEX usage_cost_entries_run_idx; DROP INDEX run_events_created_idx; DROP INDEX stage_transitions_created_at_idx; DROP INDEX push_events_done_created_at_idx; DROP INDEX push_events_done_target_idx; DROP INDEX pull_requests_merged_at_idx; DROP INDEX pull_requests_enrollment_merged_at_idx; DROP INDEX enrollments_issue_id_idx; DROP INDEX dependencies_blocker_idx; ALTER TABLE findings DROP COLUMN criterion_ids_json; ALTER TABLE findings DROP COLUMN type; DROP TABLE pending_pause_relabels; DROP TABLE pending_purges; DROP TABLE purged_generations; DROP INDEX source_events_received_at_idx; DROP TABLE review_thread_evidence; DROP TABLE review_thread_imports; DROP TABLE operator_mcp_tokens; DROP TABLE step_worker_waits; DROP TABLE step_executions; DROP TABLE worker_load; DROP TABLE worker_leases; DROP TABLE worker_enrollments; DROP TABLE workers; DROP TABLE manual_gate_head_approvals; DROP TABLE item_stop_summaries; ALTER TABLE source_events DROP COLUMN repository_id; ALTER TABLE source_events DROP COLUMN item_number; DROP TABLE criterion_test_evidence_lookups; DROP TABLE release_lookups; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; DELETE FROM schema_migrations WHERE version >= 14;");
    store.close();

    store = await ConveyorStore.open(database);
    expect(store.listHarnessRunEvents("implementer")).toHaveLength(1);
    expect(store.listHarnessRunEvents("implementer")[0]).toMatchObject({
      createdAt: expect.any(String),
      payload: { type: "rate_limit_event" },
    });
    expect(store.listHarnessRunEvents("other-agent")).toEqual([]);
    expect(store.sqlite().query("SELECT COUNT(*) AS count FROM run_events").get()).toEqual({ count: 3 });
    expect(JSON.stringify(store.sqlite().query("EXPLAIN QUERY PLAN SELECT payload_json FROM harness_quota_events WHERE agent_id = ? ORDER BY event_id DESC LIMIT ?")
      .all("implementer", 256))).toContain("harness_quota_events_agent_idx");
    store.close();
  });

  test("limits quota events independently for each Claude agent, even with malformed recent records", async () => {
    const store = await openStore();
    store.createRun({
      id: "run-quota-history", issueId: null, stageId: "implementation", attempt: 1,
      kind: "producer", status: "running", configHash: "config-hash", startedAt: "2026-10-03T14:00:00.000Z",
    });
    store.appendRunEvent("run-quota-history", "execution", { agentId: "agent-a" });
    store.appendRunEvent("run-quota-history", "harness", { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
      five_hour: { utilization: 0.2, resetsAt: "2026-10-03T18:00:00Z" },
    } } });
    for (let index = 0; index < 300; index += 1) {
      store.appendRunEvent("run-quota-history", "harness", { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
        five_hour: { utilization: 2, resetsAt: "invalid" },
      } } });
    }

    expect(store.listHarnessRunEvents("agent-a")).toHaveLength(256);
    expect(store.listHarnessRunEvents("agent-b")).toEqual([]);
    store.close();
  });

  test("persists a concise issue conversation independently from technical run events", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "Shared handoff",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });

    store.appendConversationMessage({
      issueId: "issue-1",
      runId: null,
      stageId: "implementation",
      actorType: "user",
      actorId: "operator",
      actorName: "You",
      actorTitle: null,
      message: "Keep the public API backward compatible.",
    });
    store.appendConversationMessage({
      issueId: "issue-1",
      runId: null,
      stageId: "implementation",
      actorType: "agent",
      actorId: "implementer",
      actorName: "Implementer",
      actorTitle: "Senior Developer",
      message: "The API is compatible; I am running the focused tests now.",
    });

    expect(store.listConversationMessages("issue-1", 20)).toMatchObject([
      { actorType: "user", actorName: "You", message: "Keep the public API backward compatible." },
      { actorType: "agent", actorName: "Implementer", actorTitle: "Senior Developer" },
    ]);
    expect(store.listConversationMessages("issue-1", 1)).toHaveLength(1);
    expect(store.listConversationMessages("issue-1", 1)[0]?.actorName).toBe("Implementer");
    store.close();
  });

  test("trims an over-long system message to fit instead of failing, but still rejects over-long user input", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "repo-1", configName: "sample", source: "github", address: "owner/sample", folder: "/srv/sample", configHash: "h" });
    store.upsertIssue({
      id: "issue-1", repositoryId: "repo-1", sourceNumber: 12, sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "CI", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    const long = `CI failed at abc1234: Full suite (failed).\n${"log line\n".repeat(1_000)}`;
    for (const actorType of ["conveyor", "agent"] as const) {
      const stored = store.appendConversationMessage({
        issueId: "issue-1", runId: null, stageId: "ci", actorType, actorId: actorType, actorName: actorType, actorTitle: null, message: long,
      });
      expect(stored.message.length).toBeLessThanOrEqual(4_000);
      expect(stored.message.startsWith("CI failed at abc1234: Full suite (failed).")).toBe(true);
      expect(stored.message).toContain("characters omitted");
    }
    expect(() => store.appendConversationMessage({
      issueId: "issue-1", runId: null, stageId: "ci", actorType: "user", actorId: "op", actorName: "You", actorTitle: null, message: "x".repeat(4_001),
    })).toThrow("must not exceed 4000 characters");
    store.close();
  });

  test("separates stable board revisions from conversation and technical activity", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    const issue = {
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "Stable board",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    };
    store.upsertIssue(issue);
    store.setIssueProjection("issue-1", { stage: "implementation", state: "active", warning: null });
    store.setStageState({
      issueId: "issue-1",
      stageId: "implementation",
      status: "ready",
      feedbackCycle: 0,
      configHash: "config-hash",
    });
    store.createRun({
      id: "run-1",
      issueId: "issue-1",
      stageId: "implementation",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: "config-hash",
      startedAt: "2026-01-01T00:00:01.000Z",
    });

    const board = store.dashboardRevision();
    setSystemTime(new Date(Date.now() + 2));
    store.upsertIssue(issue);
    store.setIssueProjection("issue-1", { stage: "implementation", state: "active", warning: null });
    store.setStageState({
      issueId: "issue-1",
      stageId: "implementation",
      status: "ready",
      feedbackCycle: 0,
      configHash: "config-hash",
    });
    store.replaceRelationships("issue-1", null, []);
    expect(store.dashboardRevision()).toBe(board);

    store.appendRunEvent("run-1", "progress", { message: "Editing" });
    expect(store.dashboardRevision()).toBe(board);
    // A transcript line refreshes the logs, not the board.
    expect(store.events().read({ type: "run.progressed" }).map((event) => event.payload)).toEqual([{ runId: "run-1" }]);

    store.appendConversationMessage({
      issueId: "issue-1",
      runId: "run-1",
      stageId: "implementation",
      actorType: "agent",
      actorId: "implementer",
      actorName: "Implementer",
      actorTitle: "Senior Developer",
      message: "Running focused tests.",
    });
    expect(store.dashboardRevision()).toBe(board);
    expect(store.events().read({ type: "message.posted" }).at(-1)?.issueId).toBe("issue-1");

    // A todo change shows on the card, so the board must refresh for it.
    new ItemTodos(store.sqlite()).set("issue-1", [{ id: "t1", text: "A", status: "in_progress" }], "run-1", "2026-01-01T00:00:02.000Z");
    const withTodo = store.dashboardRevision();
    expect(withTodo).not.toBe(board);
    new ItemTodos(store.sqlite()).set("issue-1", [{ id: "t1", text: "A", status: "done" }], "run-1", "2026-01-01T00:00:03.000Z");
    expect(store.dashboardRevision()).not.toBe(withTodo);
    store.close();
  });

  test("changes the dashboard revision for criterion approval and evidence updates", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://example.test/12",
      title: "Evidence revision",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });

    const approvals = new CriterionApprovals(store.sqlite());
    const initial = store.dashboardRevision();
    approvals.withdraw("issue-1", "AC-1");
    expect(store.dashboardRevision()).toBe(initial);

    approvals.approve({
      issueId: "issue-1",
      criterionId: "AC-1",
      reviewer: "reviewer",
      headSha: "head-1",
      checkedAt: "2026-01-01T00:00:00.000Z",
      textHash: "text-1",
    });
    const approved = store.dashboardRevision();
    expect(approved).not.toBe(initial);

    approvals.approve({
      issueId: "issue-1",
      criterionId: "AC-1",
      reviewer: "reviewer",
      headSha: "head-2",
      checkedAt: "2026-01-01T00:01:00.000Z",
      textHash: "text-2",
    });
    const replacedApproval = store.dashboardRevision();
    expect(replacedApproval).not.toBe(approved);

    approvals.withdraw("issue-1", "AC-1");
    const withdrawn = store.dashboardRevision();
    expect(withdrawn).not.toBe(replacedApproval);
    approvals.withdraw("issue-1", "AC-1");
    expect(store.dashboardRevision()).toBe(withdrawn);

    const evidence = [
      {
        criterionId: "AC-1",
        manual: false,
        baseSatisfiedReason: null,
        tests: [{ name: "shows evidence", file: "tests/evidence.test.ts", line: 5 }],
        recordedHead: "recorded-head",
        sourceLinkHead: "recorded-head",
        recordedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    store.replaceCriterionTestEvidence("issue-1", evidence);
    const recorded = store.dashboardRevision();
    expect(recorded).not.toBe(withdrawn);
    store.replaceCriterionTestEvidence("issue-1", evidence);
    expect(store.dashboardRevision()).toBe(recorded);

    store.refreshCriterionTestEvidence("issue-1", "verified-head", new Map([["AC-1", [8]]]));
    const refreshed = store.dashboardRevision();
    expect(refreshed).not.toBe(recorded);
    store.refreshCriterionTestEvidence("issue-1", "verified-head", new Map([["AC-1", [8]]]));
    expect(store.dashboardRevision()).toBe(refreshed);
    store.close();
  });

  test("lists active issue runners and complete issue run history", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "Active feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    for (const run of [
      { id: "run-old", status: "succeeded", startedAt: "2026-01-01T00:00:00.000Z" },
      { id: "run-live", status: "running", startedAt: "2026-01-02T00:00:00.000Z" },
    ]) {
      store.createRun({
        id: run.id,
        issueId: "issue-1",
        stageId: "implementation",
        attempt: run.id === "run-old" ? 1 : 2,
        kind: "producer",
        status: run.status,
        configHash: "config-hash",
        startedAt: run.startedAt,
      });
    }
    store.appendRunEvent("run-live", "progress", { message: "editing" });
    store.appendRunEvent("run-live", "progress", { message: "testing" });
    store.appendRunEvent("run-live", "progress", { message: "pushing" });

    expect(store.listActiveIssueRuns()).toEqual([{
      id: "run-live",
      issueId: "issue-1",
      repository: "repo-1",
      issueNumber: 12,
      issueTitle: "Active feature",
      stageId: "implementation",
      kind: "producer",
      startedAt: "2026-01-02T00:00:00.000Z",
    }]);
    expect(store.listIssueRuns("issue-1").map((run) => run.id)).toEqual(["run-live", "run-old"]);
    expect(store.listIssueRuns("issue-1")[0]).toMatchObject({
      status: "running",
      result: null,
    });
    const newestRuns = store.listIssueRunsPage("issue-1", { limit: 1 });
    expect(newestRuns).toMatchObject({ runs: [{ id: "run-live" }], nextBefore: "run-live" });
    expect(store.listIssueRunsPage("issue-1", { before: newestRuns.nextBefore!, limit: 1 })).toMatchObject({
      runs: [{ id: "run-old" }],
      nextBefore: null,
    });
    const newestEvents = store.listRunEventsPage("run-live", { limit: 2 });
    expect(newestEvents).toMatchObject({
      events: [{ sequence: 3 }, { sequence: 2 }],
      nextBefore: 2,
    });
    expect(store.listRunEventsPage("run-live", { before: newestEvents.nextBefore!, limit: 2 })).toMatchObject({
      events: [{ sequence: 1 }],
      nextBefore: null,
    });
    store.close();
  });

  test("keeps running orchestration visible between agent and verifier runs", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 12,
      sourceUrl: "https://github.com/owner/sample/issues/12",
      title: "Active check",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    store.setStageState({
      issueId: "issue-1",
      stageId: "implementation",
      status: "running",
      feedbackCycle: 0,
      configHash: "config-hash",
    });

    expect(store.listActiveIssueRuns()).toMatchObject([{
      id: "orchestration:issue-1:implementation",
      issueId: "issue-1",
      repository: "repo-1",
      issueNumber: 12,
      issueTitle: "Active check",
      stageId: "implementation",
      kind: "orchestration",
    }]);
    store.close();
  });

  test("releases only the fenced execution that still owns a running stage", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1", configName: "sample", source: "github", address: "owner/my-app", folder: "/srv/sample", configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1", repositoryId: "repo-1", sourceNumber: 12, sourceUrl: "https://example.com/issues/12", title: "Fenced run", body: "",
      sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    store.setIssueProjection("issue-1", { stage: "implementation", state: "active", warning: null });
    store.setStageState({ issueId: "issue-1", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: "config-hash" });

    const fencedEpoch = store.claimStageExecution({
      issueId: "issue-1", stageId: "implementation", feedbackCycle: 0, configHash: "config-hash",
    });
    store.setIssueProjection("issue-1", { stage: "implementation", state: "needs-input", warning: "Waiting" });

    expect(store.releaseFencedStageExecution({ issueId: "issue-1", stageId: "implementation", stageEpoch: fencedEpoch })).toBe(true);
    expect(store.getStageState("issue-1")).toMatchObject({ stageId: "implementation", status: "ready" });
    expect(store.listActiveIssueRuns()).toEqual([]);

    store.setIssueProjection("issue-1", { stage: "implementation", state: "active", warning: null });
    const transitionedEpoch = store.claimStageExecution({
      issueId: "issue-1", stageId: "implementation", feedbackCycle: 0, configHash: "config-hash",
    });
    store.setIssueProjection("issue-1", { stage: "review", state: "active", warning: null });
    expect(store.releaseFencedStageExecution({ issueId: "issue-1", stageId: "implementation", stageEpoch: transitionedEpoch })).toBe(true);
    expect(store.getStageState("issue-1")).toMatchObject({ stageId: "review", status: "ready" });
    expect(store.listActiveIssueRuns()).toEqual([]);

    const newerEpoch = store.claimStageExecution({
      issueId: "issue-1", stageId: "review", feedbackCycle: 0, configHash: "config-hash",
    });
    expect(newerEpoch).toBeGreaterThan(transitionedEpoch);
    store.executions().saveCursor({
      issueId: "issue-1", stage: "review", stageEpoch: newerEpoch, attempt: 1, returns: 0,
      list: "actions", taskInstanceId: "agent.run", state: "pending", feedback: null,
      pendingSince: "2026-01-01T00:00:00.000Z", wakeAt: null, deadlineAt: null,
    }, newerEpoch);
    expect(store.releaseFencedStageExecution({ issueId: "issue-1", stageId: "implementation", stageEpoch: transitionedEpoch })).toBe(false);
    expect(store.getStageState("issue-1")).toMatchObject({ stageId: "review", status: "running" });
    expect(store.executions().getCursor("issue-1")).toMatchObject({ stage: "review", stageEpoch: newerEpoch, state: "pending" });
    expect(store.listActiveIssueRuns()).toMatchObject([{ id: "orchestration:issue-1:review" }]);
    expect(store.releaseFencedStageExecution({ issueId: "issue-1", stageId: "review", stageEpoch: newerEpoch })).toBe(false);
    expect(store.getStageState("issue-1")).toMatchObject({ stageId: "review", status: "running" });
    expect(store.executions().getCursor("issue-1")).toMatchObject({ stage: "review", stageEpoch: newerEpoch, state: "pending" });
    store.close();
  });

  test("lists projected issues in durable queue order", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    for (const [id, number, rank] of [
      ["issue-2", 2, 20],
      ["issue-1", 1, 10],
    ] as const) {
      store.upsertIssue({
        id,
        repositoryId: "repo-1",
        sourceNumber: number,
        sourceUrl: `https://example.test/${number}`,
        title: id,
        body: "",
        sourceState: "open",
        labels: ["conveyor"],
        sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
      });
      store.setQueueRank(id, rank);
    }
    store.setIssueProjection("issue-1", {
      stage: "refinement",
      state: "active",
      warning: null,
    });

    expect(store.nextQueueRank()).toBe(30);
    expect(store.listIssues("repo-1").map((issue) => issue.id)).toEqual([
      "issue-1",
      "issue-2",
    ]);
    expect(store.getIssue("issue-1")).toMatchObject({
      projectedStage: "refinement",
      projectedState: "active",
    });
    store.moveQueueIssue("issue-2", "up");
    expect(store.listIssues("repo-1").map((issue) => issue.id)).toEqual([
      "issue-2",
      "issue-1",
    ]);
    store.close();
  });

  test("places a queued issue before another, last, and renumbers when ranks crowd", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1", configName: "sample", source: "github", address: "owner/sample",
      folder: "/srv/sample", configHash: "config-hash",
    });
    for (const [id, number, rank] of [["a", 1, 1], ["b", 2, 2], ["c", 3, 3], ["d", 4, 4]] as const) {
      store.upsertIssue({
        id, repositoryId: "repo-1", sourceNumber: number, sourceUrl: `https://example.test/${number}`,
        title: id, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
      });
      store.setQueueRank(id, rank);
    }
    const order = () => store.listIssues("repo-1").map((issue) => issue.id);

    store.moveQueueIssueBefore("d", "b");
    expect(order()).toEqual(["a", "d", "b", "c"]);
    store.moveQueueIssueBefore("a", null);
    expect(order()).toEqual(["d", "b", "c", "a"]);
    store.moveQueueIssueBefore("c", "d");
    expect(order()).toEqual(["c", "d", "b", "a"]);
    // Repeatedly halving the same gap eventually forces a renumber; order must survive it.
    for (let index = 0; index < 60; index += 1) {
      store.moveQueueIssueBefore(index % 2 === 0 ? "a" : "b", "d");
    }
    expect(order()).toEqual(["c", "a", "b", "d"]);
    expect(() => store.moveQueueIssueBefore("missing", null)).toThrow();
    expect(() => store.moveQueueIssueBefore("a", "missing")).toThrow();
    store.close();
  });

  test("replaces hierarchy and dependency projections transactionally", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    for (const [id, number] of [
      ["parent", 1],
      ["child", 2],
      ["blocker", 3],
    ] as const) {
      store.upsertIssue({
        id,
        repositoryId: "repo-1",
        sourceNumber: number,
        sourceUrl: `https://example.test/${number}`,
        title: id,
        body: "",
        sourceState: "open",
        labels: ["conveyor"],
        sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
      });
    }

    store.replaceRelationships("child", { parentId: "parent", siblingOrder: 2 }, [
      "blocker",
    ]);

    expect(store.getIssue("child")?.parentId).toBe("parent");
    expect(store.listDependencies("child")).toEqual(["blocker"]);
    expect(store.listChildren("parent")).toEqual([
      { issueId: "child", siblingOrder: 2 },
    ]);
    store.close();
  });

  test("a purged issue that is enrolled again continues its enrollment generations, so its branch name is new", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "repo-1", configName: "sample", source: "github", address: "owner/sample", folder: "/srv/sample", configHash: "config-hash" });
    const issue = { id: "issue-1", repositoryId: "repo-1", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: "", sourceState: "open" as const, labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" };
    store.upsertIssue(issue);
    expect(store.activateEnrollment("issue-1").generation).toBe(1);

    store.beginPurge("issue-1");
    store.finishPurge("issue-1");
    expect(store.getIssue("issue-1")).toBeNull();

    store.upsertIssue(issue);
    expect(store.activateEnrollment("issue-1").generation).toBe(2);
    store.close();
  });

  test("a purge drops what the item's jobs on workers were, and a job that still runs keeps its lease", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "repo-1", configName: "sample", source: "github", address: "owner/sample", folder: "/srv/sample", configHash: "config-hash" });
    for (const number of [1, 2]) store.upsertIssue({ id: `issue-${number}`, repositoryId: "repo-1", sourceNumber: number, sourceUrl: `https://example.test/${number}`, title: "Feature", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    const workers = store.workers();
    workers.createEnrollment("pi", "hash", new Date(Date.now() + 60_000).toISOString());
    const { id } = workers.join("hash", "key")!;
    const origin = { repositoryId: "repo-1", itemId: "issue-1", stageId: "verify", stepId: "check" };
    const lease = workers.grantLease(id, "job-1", origin)!;
    workers.grantLease(id, "job-2", { ...origin, itemId: "issue-2" });
    for (const itemId of ["issue-1", "issue-2"]) store.stepExecutions().start({ itemId, stageId: "verify", stepId: "check", kind: "script", machine: { kind: "worker", workerId: id, name: "pi" } });

    store.beginPurge("issue-1");
    store.finishPurge("issue-1");

    expect(store.stepExecutions().ofItem("issue-1")).toEqual([]);
    expect(store.stepExecutions().ofItem("issue-2")).toHaveLength(1);
    expect(workers.activeLeases(id).find((active) => active.id === lease.id)).toMatchObject({ jobId: "job-1", origin: null });
    store.close();
  });

  test("tracks enrollment generations, workspaces, and durable stage state", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 1,
      sourceUrl: "https://example.test/1",
      title: "Feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });

    const first = store.activateEnrollment("issue-1");
    expect(store.activateEnrollment("issue-1")).toEqual(first);
    store.recordWorkspace({
      id: "workspace-1",
      enrollmentId: first.id,
      path: "/tmp/worktree",
      branch: "conveyor/1-r1-feature",
      status: "active",
    });
    store.setStageState({
      issueId: "issue-1",
      stageId: "refinement",
      status: "ready",
      feedbackCycle: 0,
      configHash: "config-hash",
    });

    expect(store.getActiveWorkspace("issue-1")).toMatchObject({
      id: "workspace-1",
      generation: 1,
    });
    expect(store.getStageState("issue-1")).toMatchObject({
      stageId: "refinement",
      status: "ready",
    });
    store.upsertPullRequest({
      issueId: "issue-1",
      id: "github:owner/sample#pr-9",
      number: 9,
      url: "https://example.test/pull/9",
      state: "merged",
      mergedAt: "2026-01-02T00:00:00Z",
    });
    expect(store.getCurrentPullRequest("issue-1")).toMatchObject({
      number: 9,
      url: "https://example.test/pull/9",
      state: "merged",
      mergedAt: "2026-01-02T00:00:00Z",
    });
    expect(store.hasMergedPullRequest("issue-1")).toBe(true);

    store.endActiveEnrollment("issue-1", "offboarded");
    const second = store.activateEnrollment("issue-1");
    expect(second.generation).toBe(2);
    expect(second.id).not.toBe(first.id);
    store.close();
  });

  test("finishes runs with usage and exposes cost totals", async () => {
    const store = await openStore();
    store.createRun({
      id: "run-1",
      issueId: null,
      stageId: "review",
      attempt: 1,
      kind: "verifier",
      status: "running",
      configHash: "config-hash",
      startedAt: "2026-01-01T00:00:00Z",
    });
    store.finishRun("run-1", {
      status: "succeeded",
      exitCode: 0,
      result: { decision: "pass" },
      sessionId: "thread-1",
      finishedAt: "2026-01-01T00:00:01Z",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 5,
        amount: 0,
        currency: "USD",
        source: "unavailable",
        durationMs: 1200,
      },
    });

    expect(store.getRun("run-1")).toMatchObject({
      status: "succeeded",
      sessionId: "thread-1",
      finishedAt: "2026-01-01T00:00:01Z",
      result: { decision: "pass" },
    });
    expect(store.costSummary()).toEqual({
      runs: 1,
      amount: 0,
      currency: "USD",
      durationMs: 1200,
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 5,
      unavailableRuns: 1,
      inexactOutputRuns: 0,
    });
    store.close();
  });

  test("sums usage per stage, for every item or for one item", async () => {
    const store = await openStore();
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "config-hash" });
    for (const [id, number] of [["one", 1], ["two", 2]] as const)
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: "Title", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-20T00:00:00.000Z" });
    const run = (id: string, issueId: string, stageId: string, inputTokens: number) => {
      store.createRun({ id, issueId, stageId, attempt: 1, kind: "producer", status: "running", configHash: "h", startedAt: "2026-10-20T10:00:00.000Z" });
      store.finishRun(id, { status: "succeeded", exitCode: 0, result: {}, sessionId: null, finishedAt: "2026-10-20T10:01:00.000Z",
        usage: { inputTokens, outputTokens: 1, cachedTokens: 0, amount: 0.5, currency: "USD", source: "reported", durationMs: 1000 } });
    };
    run("a", "one", "implementation", 100);
    run("b", "one", "review", 10);
    run("c", "two", "implementation", 1000);

    const all = store.costSummaryByStage();
    expect(all.get("implementation")).toMatchObject({ runs: 2, inputTokens: 1100, amount: 1 });
    const one = store.costSummaryByStage({ issueId: "one" });
    expect([...one.keys()].sort()).toEqual(["implementation", "review"]);
    expect(one.get("implementation")).toMatchObject({ runs: 1, inputTokens: 100, durationMs: 1000, amount: 0.5 });
    store.close();
  });

  test("recovers interrupted runs and makes running stages ready after restart", async () => {
    const store = await openStore();
    store.recordConfigSnapshot("config-hash", { version: 1 });
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 1,
      sourceUrl: "https://example.test/1",
      title: "Feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    store.setStageState({
      issueId: "issue-1",
      stageId: "implementation",
      status: "running",
      feedbackCycle: 1,
      configHash: "old-config-hash",
    });
    store.createRun({
      id: "orphaned-run",
      issueId: "issue-1",
      stageId: "implementation",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: "old-config-hash",
      startedAt: "2026-01-01T00:00:00Z",
    });

    expect(store.recoverInterruptedExecutions("config-hash")).toEqual({
      runs: 1,
      stages: 1,
      recoveredStages: [{ issueId: "issue-1", stageId: "implementation" }],
    });
    expect(store.getRun("orphaned-run")).toMatchObject({
      status: "interrupted",
      result: { reason: "Conveyor restarted before this run completed." },
    });
    expect(store.getStageState("issue-1")).toMatchObject({
      stageId: "implementation",
      status: "ready",
      feedbackCycle: 1,
      configHash: "config-hash",
    });
    expect(store.costSummary()).toMatchObject({ runs: 1, unavailableRuns: 1 });
    expect(store.recoverInterruptedExecutions("config-hash")).toEqual({
      runs: 0,
      stages: 0,
      recoveredStages: [],
    });
    // A stage waiting on an in-memory retry timer or interrupted by shutdown retries after restart.
    store.setStageState({ issueId: "issue-1", stageId: "implementation", status: "error", feedbackCycle: 1, configHash: "config-hash" });
    expect(store.recoverInterruptedExecutions("config-hash")).toEqual({ runs: 0, stages: 1, recoveredStages: [{ issueId: "issue-1", stageId: "implementation" }] });
    expect(store.getStageState("issue-1")).toMatchObject({ stageId: "implementation", status: "ready" });
    store.setStageState({ issueId: "issue-1", stageId: "implementation", status: "interrupted", feedbackCycle: 1, configHash: "config-hash" });
    expect(store.recoverInterruptedExecutions("config-hash")).toEqual({ runs: 0, stages: 1, recoveredStages: [{ issueId: "issue-1", stageId: "implementation" }] });
    expect(store.getStageState("issue-1")).toMatchObject({ stageId: "implementation", status: "ready" });
    // A stage interrupted after the item moved on resumes at the item's current stage.
    store.setIssueProjection("issue-1", { stage: "verify", state: "active", warning: null });
    store.setStageState({ issueId: "issue-1", stageId: "merge", status: "interrupted", feedbackCycle: 0, configHash: "config-hash" });
    const epoch = store.executions().stageEpoch("issue-1");
    expect(store.recoverInterruptedExecutions("config-hash")).toEqual({ runs: 0, stages: 1, recoveredStages: [{ issueId: "issue-1", stageId: "verify" }] });
    expect(store.getStageState("issue-1")).toMatchObject({ stageId: "verify", status: "ready" });
    expect(store.executions().stageEpoch("issue-1")).toBeGreaterThan(epoch);
    store.close();
  });

  test("persists one structured open question per issue and its answer", async () => {
    const store = await openStore();
    store.upsertRepository({
      id: "repo-1",
      configName: "sample",
      source: "github",
      address: "owner/sample",
      folder: "/srv/sample",
      configHash: "config-hash",
    });
    store.upsertIssue({
      id: "issue-1",
      repositoryId: "repo-1",
      sourceNumber: 1,
      sourceUrl: "https://example.test/1",
      title: "Feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });

    const question = store.openQuestion({
      issueId: "issue-1",
      runId: null,
      prompt: "Which layout?",
      reason: "Both are valid",
      options: [{ id: "compact", label: "Compact" }],
    });
    expect(store.listOpenQuestions()).toEqual([question]);
    store.answerQuestion(question.id, "web", { selections: ["compact"] });

    expect(store.listOpenQuestions()).toEqual([]);
    expect(store.getQuestion(question.id)).toMatchObject({
      status: "answered",
      answer: { selections: ["compact"] },
      answerSource: "web",
    });
    const reader = store.createDashboardUser("reader", "hash");
    const attributedQuestion = store.openQuestion({
      issueId: "issue-1",
      runId: null,
      prompt: "Who should approve this?",
      reason: "An owner decision is required",
      options: [{ id: "reader", label: "Reader" }],
    });
    store.answerQuestion(attributedQuestion.id, reader.username, { selections: ["reader"] });
    expect(store.deleteDashboardAccount(reader.id)).toBe("deleted");
    expect(store.getQuestion(attributedQuestion.id)).toMatchObject({
      answer: { selections: ["reader"] },
      answerSource: "reader",
    });
    store.close();
  });

  test("persists isolated push preferences and snapshots only currently opted-in subscriptions per event", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-push-"));
    temporaryDirectories.push(directory);
    const filename = path.join(directory, "conveyor.sqlite");
    let store = await ConveyorStore.open(filename);
    const first = store.createDashboardUser("first", "hash");
    const second = store.createDashboardUser("second", "hash");
    store.upsertRepository({ id: "repo-1", configName: "sample", source: "github", address: "owner/sample", folder: "/srv/sample", configHash: "config-hash" });
    store.upsertIssue({ id: "issue-1", repositoryId: "repo-1", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Private issue title", body: "Private details", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    expect(store.getPushPreferences(first.id)).toEqual({ questions: false, stopped: false, done: false });
    store.putPushSubscription(first.id, "https://push.example/first", { p256dh: "key1", auth: "secret1" });
    store.putPushSubscription(second.id, "https://push.example/second", { p256dh: "key2", auth: "secret2" });
    store.setPushPreferences(first.id, { questions: true, stopped: true, done: true });
    store.setIssueProjection("issue-1", { stage: "implementation", state: "running", warning: null });
    store.setIssueProjection("issue-1", { stage: "done", state: "done", warning: null });
    const doneEvent = store.pendingPushEvents().find((event) => event.category === "done");
    expect(doneEvent).toBeDefined();
    expect(doneEvent).not.toHaveProperty("title");
    expect(store.pushEventSubscriptions(doneEvent!.id).map((subscription) => subscription.accountId)).toEqual([first.id]);
    store.setIssueProjection("issue-1", { stage: "done", state: "done", warning: null });
    expect(store.pendingPushEvents().filter((event) => event.category === "done")).toHaveLength(1);
    store.setIssueProjection("issue-1", { stage: "implementation", state: "blocked", warning: null });
    const stoppedEvent = store.pendingPushEvents().find((event) => event.category === "stopped");
    expect(stoppedEvent).toBeDefined();
    expect(store.pushEventSubscriptions(stoppedEvent!.id).map((subscription) => subscription.accountId)).toEqual([first.id]);
    store.setIssueProjection("issue-1", { stage: "implementation", state: "blocked", warning: null });
    expect(store.pendingPushEvents().filter((event) => event.category === "stopped")).toHaveLength(1);

    store.setPushPreferences(first.id, { questions: false, stopped: true, done: true });
    store.recordPushEvent({ id: "old-question", category: "questions", target: "issue-1" });
    expect(store.pushEventSubscriptions("old-question")).toEqual([]);
    store.setPushPreferences(first.id, { questions: true, stopped: false, done: false });

    store.recordPushEvent({ id: "new-question", category: "questions", target: "issue-1" });
    expect(store.pendingPushEvents().some((event) => event.id === "old-question")).toBe(false);
    expect(store.pendingPushEvents().some((event) => event.id === "new-question")).toBe(true);
    expect(store.pushEventSubscriptions("new-question").map((subscription) => subscription.accountId)).toEqual([first.id]);
    const openedQuestion = store.openQuestion({ issueId: "issue-1", runId: null, prompt: "Choose an option", reason: "Need a decision", options: [{ id: "one", label: "One" }] });
    expect(store.pendingPushEvents().filter((event) => event.category === "questions" && event.target === "issue-1")).toHaveLength(2);
    expect(store.openQuestion({ issueId: "issue-1", runId: null, prompt: "Duplicate question", reason: "Must be ignored", options: [] }).id).toBe(openedQuestion.id);
    expect(store.pendingPushEvents().filter((event) => event.category === "questions" && event.target === "issue-1")).toHaveLength(2);
    expect(store.claimPushDelivery("new-question", store.pushEventSubscriptions("new-question")[0]!.id)).toBe(true);
    expect(store.claimPushDelivery("new-question", store.pushEventSubscriptions("new-question")[0]!.id)).toBe(false);
    expect(store.pendingPushEvents().some((event) => event.id === "new-question")).toBe(false);

    store.close();
    store = await ConveyorStore.open(filename);
    expect(store.getPushPreferences(first.id)).toEqual({ questions: true, stopped: false, done: false });
    expect(store.getPushPreferences(second.id)).toEqual({ questions: false, stopped: false, done: false });
    expect(store.listPushSubscriptions(first.id)).toHaveLength(1);
    expect(store.listPushSubscriptions(second.id)).toHaveLength(1);
    store.setPushPreferences(first.id, { questions: false, stopped: false, done: false });
    expect(store.listPushSubscriptions(first.id)).toHaveLength(0);
    expect(store.listPushSubscriptions(second.id)).toHaveLength(1);
    store.close();
  });

  test("deletes regular accounts with their push data while protecting superusers", async () => {
    const store = await openStore();
    store.seedDashboardSuperuser("admin", "hash");
    const admin = store.dashboardAccountByUsername("admin")!;
    const user = store.createDashboardUser("reader", "hash");
    const other = store.createDashboardUser("other", "hash");
    store.setPushPreferences(user.id, { questions: true, stopped: false, done: false });
    store.putPushSubscription(user.id, "https://push.example/reader", { p256dh: "key", auth: "secret" });
    store.recordPushEvent({ id: "reader-question", category: "questions", target: "issue-1" });

    expect(store.deleteDashboardAccount(admin.id)).toBe("superuser");
    expect(store.dashboardAccountById(admin.id)).not.toBeNull();
    expect(store.deleteDashboardAccount("missing")).toBe("not_found");
    expect(store.deleteDashboardAccount(user.id)).toBe("deleted");
    expect(store.dashboardAccountById(user.id)).toBeNull();
    expect(store.listPushSubscriptions(user.id)).toEqual([]);
    expect(store.pushEventSubscriptions("reader-question")).toEqual([]);
    expect(store.dashboardAccountById(other.id)).not.toBeNull();
    store.close();
  });

  test("moves a browser push endpoint to the account that most recently signed in", async () => {
    const store = await openStore();
    const first = store.createDashboardUser("first-endpoint-owner", "hash");
    const second = store.createDashboardUser("second-endpoint-owner", "hash");
    const endpoint = "https://push.example/shared-browser";
    store.setPushPreferences(first.id, { questions: true, stopped: false, done: false });
    store.setPushPreferences(second.id, { questions: true, stopped: false, done: false });
    store.putPushSubscription(first.id, endpoint, { p256dh: "first-key", auth: "first-auth" });
    store.putPushSubscription(second.id, endpoint, { p256dh: "second-key", auth: "second-auth" });

    expect(store.listPushSubscriptions(first.id)).toEqual([]);
    expect(store.listPushSubscriptions(second.id).map(({ endpoint: savedEndpoint }) => savedEndpoint)).toEqual([endpoint]);
    store.recordPushEvent({ id: "shared-browser-question", category: "questions", target: "issue-1" });
    expect(store.pushEventSubscriptions("shared-browser-question").map(({ accountId }) => accountId)).toEqual([second.id]);
    store.close();
  });
});

describe("when an item entered awaiting-source", () => {
  const V = "2026-10-01T08:00:00.000Z";
  async function waiting() {
    const store = await openStore();
    store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/app", folder: "/tmp/app", configHash: "h" });
    store.upsertIssue({
      id: "i", repositoryId: "app", sourceNumber: 1, sourceUrl: "https://example.com/issues/1", title: "Item", body: "",
      sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: V,
    });
    const write = (stageId: string, status: string) => store.setStageState({ issueId: "i", stageId, status, feedbackCycle: 0, configHash: "h" });
    const backdate = () => store.sqlite().query("UPDATE stage_states SET updated_at = ? WHERE issue_id = 'i'").run(V);
    write("implementation", "awaiting-source");
    backdate();
    return { store, write, backdate, since: () => store.getStageState("i")!.updatedAt };
  }

  test("AC-6.1: repeating the same awaiting-source write keeps the entry time", async () => {
    const { store, write, since } = await waiting();
    for (let repeat = 0; repeat < 3; repeat += 1) {
      write("implementation", "awaiting-source");
      expect(since()).toBe(V);
      expect(store.listStageStates("awaiting-source")).toEqual([
        { issueId: "i", stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: "h", updatedAt: V },
      ]);
    }
    store.close();
  });

  test("AC-6.2: another stage, or leaving and entering again, starts a new entry time", async () => {
    const { store, write, backdate, since } = await waiting();
    write("review", "awaiting-source");
    expect(since() > V).toBe(true);
    backdate();
    write("review", "ready");
    expect(store.listStageStates("awaiting-source")).toEqual([]);
    backdate();
    write("review", "awaiting-source");
    expect(since() > V).toBe(true);
    store.close();
  });
});

describe("listCurrentIssues", () => {
  test("selects in-workflow visible issues in queue order and is the complement of the Done count", async () => {
    const store = await openStore();
    for (const repositoryId of ["a", "b"]) store.upsertRepository({ id: repositoryId, configName: repositoryId, source: "github", address: `o/${repositoryId}`, folder: "/x", configHash: "h" });
    const add = (repositoryId: string, number: number, patch: { closed?: boolean; labels?: string[]; stage?: string | null; state?: string | null; rank?: number }) => {
      const id = `${repositoryId}${number}`;
      store.upsertIssue({ id, repositoryId, sourceNumber: number, sourceUrl: `https://x/${id}`, title: id, body: "", sourceState: patch.closed ? "closed" : "open", sourceStateReason: null, labels: patch.labels ?? [], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setIssueProjection(id, { stage: patch.stage ?? null, state: patch.state ?? null, warning: null });
      if (patch.rank !== undefined) store.setQueueRank(id, patch.rank);
    };
    const label = ["conveyor:build"];
    add("a", 1, { state: "done" });
    add("a", 2, { closed: true, labels: label, stage: "build", state: "blocked", rank: 2 });
    add("a", 3, { closed: true, stage: "build", state: "active", rank: 1 });
    add("a", 4, { closed: true, labels: label, stage: "build", state: "done" });
    add("a", 5, { closed: true, stage: "build", state: "blocked" });
    add("a", 6, { closed: true, labels: label, stage: "build", state: "inconsistent" });
    add("a", 7, { state: "unlisted" });
    add("b", 1, { closed: true, labels: label, stage: "build", state: "active" });
    add("b", 2, {});
    add("a", 8, {});
    add("a", 9, { state: "active" });
    store.replaceRelationships("a9", { parentId: "a8", siblingOrder: null }, []);
    const workflows = [{ repositoryId: "a", stages: ["build"], sourceStageLabels: label }, { repositoryId: "b", stages: [], sourceStageLabels: label }];
    expect(store.listCurrentIssues(workflows).map((issue) => issue.id)).toEqual(["a3", "a2", "a1", "a8", "a9", "b2"]);
    const all = store.listIssues().filter((issue) => issue.projectedState !== "unlisted").length;
    expect(all - store.listCurrentIssues(workflows).length).toBe(store.countFinishedIssues({ repositoryIds: [], words: [], workflows, stageActors: [] }));
  });

describe("the indexes of migration 67 (#966)", () => {
  test("AC-7.3 a populated database from before gets them by migration, and the scheduling and reconcile reads use them", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-store-"));
    temporaryDirectories.push(directory);
    const database = path.join(directory, "conveyor.sqlite");
    const first = await ConveyorStore.open(database);
    first.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: directory, configHash: "h" });
    seedFinishedHistory(first, { count: 2000 });
    first.sqlite().exec("ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; ALTER TABLE step_executions DROP COLUMN reused_from; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered; DELETE FROM schema_migrations WHERE version >= 67;");
    expect(first.schemaVersion()).toBe(66);
    first.close();

    const store = await ConveyorStore.open(database);
    expect(store.schemaVersion()).toBe(87);
    const recorder = recordStatements(store);
    try {
      store.listSchedulableIssues();
      store.listIssuesAtStageStatus({ repositoryId: "repo", status: "awaiting-source", projectedState: "active" });
      store.listInFlightCandidates("repo");
      store.listLiveIssues("repo");
      store.newestSourceUpdatedAt("repo");
      store.listActiveIssueRuns();
      store.listPendingStageTransitions();
      store.getOpenQuestionForIssue("issue-1000");
      store.getLatestSourceMutationByKeyPrefix("web-retry:issue-1000:");
      store.listChildren("issue-1000");
    } finally { recorder.stop(); }
    const plans = plansOf(store, recorder.statements);
    expect(plans.length).toBeGreaterThanOrEqual(9);
    expect(unindexedScans(plans)).toEqual([]);
    store.close();
  });
});

});
