import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { applyRetention, type RetentionPolicy } from "../../src/app/retention";
import { runCli } from "../../src/cli/main";
import { configSchema } from "../../src/config/schema";
import { ConveyorStore } from "../../src/db/store";
import type { TaskContext } from "../../src/tasks/context";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const DAY = 86_400_000;
const NOW = new Date("2026-10-20T00:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

const LABELS = { enrollment: "delivery", stageTemplate: "delivery:{stage}", states: { done: "delivery:done" }, metadata: { closable: "delivery:closable", orderTemplate: "delivery:order:{number}" } };

/** The retention policy the default configuration yields, optionally with settings.retention overridden. */
function policyFrom(retention: object = {}): RetentionPolicy {
  const parsed = configSchema.parse({ settings: { database: "/d", logs: "/l", workspaces: "/w", artifacts: "/a", retention }, labels: LABELS });
  return parsed.settings.retention;
}

function context(configHash: string): TaskContext {
  return {
    schemaVersion: 1, configHash,
    run: { stage: "review", stageEpoch: 0, attempt: 1, maxAttempts: 3, taskInstanceId: "t", enteredAt: "2026-01-01T00:00:00.000Z", feedback: null },
    repository: { id: "app", address: "o/app", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
    item: { id: "x", number: 1, title: "T", url: "u", labels: [], state: "closed", criteria: [], children: [], dependencies: [], systemLabels: [] },
    checkpoints: { ciPassed: null, reviewPassed: null },
  } as unknown as TaskContext;
}

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-context-retention-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "state/conveyor.sqlite"));
  for (const id of ["app", "other"]) store.upsertRepository({ id, configName: id, source: "github", address: `o/${id}`, folder: root, configHash: "h" });
  let number = 0;
  const db = store.sqlite();
  /** An item with `versions` saved context versions; closed at the source and done for `finishedMs` unless told otherwise. */
  const item = (id: string, options: { finishedMs?: number; source?: "open" | "closed"; state?: string; versions?: number; repository?: string; number?: number } = {}) => {
    const repository = options.repository ?? "app";
    store.upsertIssue({ id, repositoryId: repository, sourceNumber: options.number ?? ++number, sourceUrl: `u/${id}`, title: id, body: "", sourceState: options.source ?? "closed", sourceStateReason: null, labels: [], sourceUpdatedAt: ago(DAY) });
    store.setIssueProjection(id, { stage: "review", state: options.state ?? "done", warning: null });
    db.query("UPDATE issues SET projection_changed_at = ? WHERE id = ?").run(ago(options.finishedMs ?? 31 * DAY), id);
    for (let version = 1; version <= (options.versions ?? 4); version += 1) {
      store.executions().saveContext(id, context(`hash-${version}`), { stage: "review", taskInstanceId: `t${version}`, expectedEpoch: store.executions().stageEpoch(id) });
    }
  };
  const versions = (id: string) => (db.query("SELECT version FROM context_history WHERE issue_id = ? ORDER BY version").all(id) as Array<{ version: number }>).map((row) => row.version);
  const run = (policy: RetentionPolicy = policyFrom(), dryRun = false) => applyRetention({ store, artifacts: path.join(root, "artifacts"), policy, now: NOW, dryRun });
  return { root, store, db, item, versions, run };
}

describe("context history retention", () => {
  test("AC-1.1 an item finished 31 days ago keeps only its highest version, and a dry run removes nothing", async () => {
    const w = await world();
    w.item("old", { versions: 4 });
    expect((await w.run(policyFrom(), true)).contextHistory).toEqual({ versions: 3 });
    expect(w.versions("old")).toEqual([1, 2, 3, 4]);
    expect((await w.run()).contextHistory).toEqual({ versions: 3 });
    expect(w.versions("old")).toEqual([4]);
  });

  test("AC-1.2 the clock is the terminal projection time, not the edit or write time", async () => {
    const w = await world();
    w.item("first", { finishedMs: 31 * DAY });
    w.item("twin", { finishedMs: 29 * DAY });
    w.db.query("UPDATE issues SET updated_at = ?").run(ago(DAY));
    w.db.query("UPDATE context_history SET created_at = ? WHERE issue_id = 'first'").run(ago(DAY));
    w.db.query("UPDATE context_history SET created_at = ? WHERE issue_id = 'twin'").run(ago(60 * DAY));
    await w.run();
    expect(w.versions("first")).toEqual([4]);
    expect(w.versions("twin")).toEqual([1, 2, 3, 4]);
  });

  test("AC-1.3 the boundary is exact and a prune call removes at most the batch size", async () => {
    const w = await world();
    for (const [id, age] of [["a", 31 * DAY], ["b", 31 * DAY], ["c", 31 * DAY], ["d", 30 * DAY], ["e", 30 * DAY - 1000]] as const) w.item(id, { versions: 3, finishedMs: age });
    const before = ago(30 * DAY);
    const executions = w.store.executions();
    expect(executions.countExpiredContextHistory(before)).toBe(8);
    let total = 0;
    const sizes: number[] = [];
    for (;;) {
      const deleted = executions.pruneContextHistoryBatch(before, 2);
      sizes.push(deleted);
      total += deleted;
      if (deleted < 2) break;
    }
    expect(Math.max(...sizes)).toBe(2);
    expect(total).toBe(8);
    for (const id of ["a", "b", "c", "d"]) expect(w.versions(id)).toEqual([3]);
    expect(w.versions("e")).toEqual([1, 2, 3]);
  });

  test("AC-2.1 the highest version, current context, journal and epochs are untouched", async () => {
    const w = await world();
    w.item("old", { versions: 5 });
    const db = w.db;
    const executions = w.store.executions();
    executions.bumpStageEpoch("old");
    db.query("INSERT INTO task_executions(id, issue_id, stage, stage_epoch, attempt, list, task_instance_id, idempotency_key, state, recovery_state, started_at, updated_at) VALUES ('x1', 'old', 'review', 1, 1, 'actions', 't', 'k', 'completed', 'not-needed', ?, ?)").run(ago(40 * DAY), ago(40 * DAY));
    db.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES ('s1', 'old', 'a', 'b', 'completed', ?, ?, 'advance')").run(ago(40 * DAY), ago(40 * DAY));
    const tables = ["task_executions", "stage_cursors", "item_contexts", "stage_transitions", "issues"];
    const snapshot = () => tables.map((table) => db.query(`SELECT * FROM ${table} ORDER BY 1`).all());
    const last = executions.contextHistory("old").at(-1);
    const current = executions.getContext("old");
    const epoch = executions.stageEpoch("old");
    const rows = snapshot();
    await w.run();
    expect(executions.contextHistory("old")).toEqual([last!]);
    expect(executions.contextHistory("old")[0]!.version).toBe(5);
    expect(executions.getContext("old")).toEqual(current);
    expect(executions.stageEpoch("old")).toBe(epoch);
    expect(snapshot()).toEqual(rows);
  });

  test("AC-2.2 highest means highest version; single-version and history-less items are left alone, and a second run removes nothing", async () => {
    const w = await world();
    w.item("x", { versions: 0 });
    w.item("y", { versions: 1 });
    w.item("z", { versions: 0 });
    for (const version of [3, 1, 2]) w.db.query("INSERT INTO context_history(issue_id, version, stage, stage_epoch, task_instance_id, context_json, created_at) VALUES ('x', ?, 's', 0, 't', '{}', ?)").run(version, ago(DAY));
    expect((await w.run()).contextHistory.versions).toBe(2);
    expect(w.versions("x")).toEqual([3]);
    expect(w.versions("y")).toEqual([1]);
    expect(w.versions("z")).toEqual([]);
    expect((await w.run()).contextHistory.versions).toBe(0);
  });

  test("AC-2.3 another item's history is not touched, even with the same version numbers", async () => {
    const w = await world();
    w.item("gone", { versions: 3 });
    w.item("open-one", { versions: 3, source: "open" });
    await w.run();
    expect(w.versions("gone")).toEqual([3]);
    expect(w.versions("open-one")).toEqual([1, 2, 3]);
  });

  test("AC-3.1 and AC-3.2 an item finished 29 days ago keeps all history, however old the rows are", async () => {
    const w = await world();
    w.item("recent", { finishedMs: 29 * DAY });
    w.db.query("UPDATE context_history SET created_at = ?").run(ago(200 * DAY));
    expect((await w.run(policyFrom(), true)).contextHistory.versions).toBe(0);
    expect((await w.run()).contextHistory.versions).toBe(0);
    expect(w.versions("recent")).toEqual([1, 2, 3, 4]);
  });

  test("AC-4.1 a longer configured duration protects an item between the default and the configured age", async () => {
    const long = await world();
    long.item("p", { versions: 3, finishedMs: 45 * DAY });
    long.item("q", { versions: 3, finishedMs: 100 * DAY });
    await long.run(policyFrom({ contextHistory: "90d" }));
    expect(long.versions("p")).toEqual([1, 2, 3]);
    expect(long.versions("q")).toEqual([3]);
    const short = await world();
    short.item("p", { versions: 3, finishedMs: 45 * DAY });
    await short.run();
    expect(short.versions("p")).toEqual([3]);
  });

  test("AC-4.2 conveyor cleanup applies the configured duration, as a dry run and for real", async () => {
    const w = await world();
    w.item("p", { versions: 3 });
    w.item("q", { versions: 3 });
    // The command runs at the real time, so age the items against it.
    for (const [id, age] of [["p", 45 * DAY], ["q", 100 * DAY]] as const) w.db.query("UPDATE issues SET projection_changed_at = ? WHERE id = ?").run(new Date(Date.now() - age).toISOString(), id);
    w.store.close();
    const home = path.join(w.root, "home");
    await mkdir(path.join(home, "config"), { recursive: true });
    await writeFile(path.join(home, "config/conveyor.yaml"), [
      "settings:", `  database: ${path.join(w.root, "state/conveyor.sqlite")}`, `  artifacts: ${path.join(w.root, "artifacts")}`,
      "  retention: { contextHistory: 90d }", "providers: !include builtin:providers.yaml", "",
    ].join("\n"));
    const io = (out: string[]) => ({ out: (text: string) => out.push(text), err: () => {}, environment: {}, interactive: false });
    const dry: string[] = [];
    expect(await runCli(["cleanup", "--home", home, "--dry-run"], io(dry))).toBe(0);
    expect(dry.join("\n")).toContain("Would delete 2 superseded context versions of finished items past the context history retention.");
    const json: string[] = [];
    await runCli(["cleanup", "--home", home, "--json"], io(json));
    expect(JSON.parse(json.join(""))).toMatchObject({ dryRun: false, contextHistory: { versions: 2 } });
    const store = await ConveyorStore.open(path.join(w.root, "state/conveyor.sqlite"));
    const rows = (id: string) => (store.sqlite().query("SELECT version FROM context_history WHERE issue_id = ?").all(id) as unknown[]).length;
    expect([rows("p"), rows("q")]).toEqual([3, 1]);
    store.close();
  });

  test("AC-5.1 an item open at the source keeps every version", async () => {
    const w = await world();
    w.item("open-done", { source: "open", finishedMs: 400 * DAY, versions: 5 });
    expect((await w.run()).contextHistory.versions).toBe(0);
    expect((await w.run(policyFrom({ contextHistory: "24h" }))).contextHistory.versions).toBe(0);
    expect(w.versions("open-done")).toEqual([1, 2, 3, 4, 5]);
  });

  test("AC-5.2 an item closed at the source but still in active workflow keeps every version", async () => {
    const w = await world();
    const states = ["active", "needs-input", "waiting", "blocked", "error", "stopped"];
    for (const state of states) w.item(`s-${state}`, { state, finishedMs: 400 * DAY, versions: 3 });
    w.item("control", { finishedMs: 400 * DAY, versions: 3 });
    await w.run();
    for (const state of states) expect(w.versions(`s-${state}`)).toEqual([1, 2, 3]);
    expect(w.versions("control")).toEqual([3]);
  });

  test("AC-5.3 an item reopened or restarted after the dry run is protected by the write itself", async () => {
    const w = await world();
    w.item("e1", { versions: 3 });
    w.item("e2", { versions: 3 });
    const before = ago(30 * DAY);
    const executions = w.store.executions();
    expect(executions.countExpiredContextHistory(before)).toBe(4);
    w.store.upsertIssue({ id: "e1", repositoryId: "app", sourceNumber: (w.db.query("SELECT source_number AS n FROM issues WHERE id = 'e1'").get() as { n: number }).n, sourceUrl: "u", title: "e1", body: "", sourceState: "open", sourceStateReason: null, labels: [], sourceUpdatedAt: ago(0) });
    expect(executions.pruneContextHistoryBatch(before, 1_000)).toBe(2);
    expect(w.versions("e1")).toEqual([1, 2, 3]);
    expect(w.versions("e2")).toEqual([3]);

    const second = await world();
    second.item("e1", { versions: 3 });
    second.item("e2", { versions: 3 });
    const executionsTwo = second.store.executions();
    expect(executionsTwo.pruneContextHistoryBatch(before, 1)).toBe(1);
    // E1 is pruned one row at a time (oldest first); restart E2 between batches.
    second.store.setIssueProjection("e2", { stage: "review", state: "active", warning: null });
    for (let batch = 0; batch < 5; batch += 1) executionsTwo.pruneContextHistoryBatch(before, 1);
    expect(second.versions("e1")).toEqual([3]);
    expect(second.versions("e2")).toEqual([1, 2, 3]);
  });

  test("AC-6.1 an open pull request protects the item; merged and closed ones do not", async () => {
    const w = await world();
    for (const [id, state] of [["pr-open", "open"], ["pr-merged", "merged"], ["pr-closed", "closed"]] as const) {
      w.item(id, { versions: 4 });
      w.store.activateEnrollment(id);
      w.store.upsertPullRequest({ issueId: id, id: `pr-${id}`, number: 5, url: "https://x/pull/5", state, mergedAt: state === "merged" ? ago(35 * DAY) : null });
    }
    await w.run();
    expect(w.versions("pr-open")).toEqual([1, 2, 3, 4]);
    expect(w.versions("pr-merged")).toEqual([4]);
    expect(w.versions("pr-closed")).toEqual([4]);
  });

  test("AC-6.2 a pull request opened after the dry run protects the item", async () => {
    const w = await world();
    w.item("late", { versions: 3 });
    w.store.activateEnrollment("late");
    const before = ago(30 * DAY);
    expect(w.store.executions().countExpiredContextHistory(before)).toBe(2);
    w.store.upsertPullRequest({ issueId: "late", id: "pr-late", number: 5, url: "https://x/pull/5", state: "open" });
    expect(w.store.executions().pruneContextHistoryBatch(before, 1_000)).toBe(0);
    expect(w.versions("late")).toEqual([1, 2, 3]);
  });

  test("AC-6.3 the pull request check is scoped to the item, across repositories and enrollments", async () => {
    const w = await world();
    w.item("a", { versions: 3, number: 7 });
    w.item("b", { versions: 3, number: 7, repository: "other" });
    w.store.activateEnrollment("b");
    w.store.upsertPullRequest({ issueId: "b", id: "pr-b", number: 7, url: "https://x/pull/7", state: "open" });
    w.item("c", { versions: 3 });
    w.store.activateEnrollment("c");
    w.store.upsertPullRequest({ issueId: "c", id: "pr-c", number: 8, url: "https://x/pull/8", state: "open" });
    w.db.query("UPDATE enrollments SET status = 'ended' WHERE issue_id = 'c'").run();
    w.store.activateEnrollment("c");
    await w.run();
    expect(w.versions("a")).toEqual([3]);
    expect(w.versions("b")).toEqual([1, 2, 3]);
    // An open pull request in any enrollment of the item protects it.
    expect(w.versions("c")).toEqual([1, 2, 3]);
  });

  test("AC-7.1 an open question protects the item; an answered one does not", async () => {
    const w = await world();
    w.item("asking", { versions: 3 });
    w.item("answered", { versions: 3 });
    w.store.openQuestion({ issueId: "asking", runId: null, prompt: "p", reason: "r", options: [] });
    const question = w.store.openQuestion({ issueId: "answered", runId: null, prompt: "p", reason: "r", options: [] });
    w.store.answerQuestion(question.id, "test", { text: "ok" });
    await w.run();
    expect(w.versions("asking")).toEqual([1, 2, 3]);
    expect(w.versions("answered")).toEqual([3]);
  });

  test("AC-7.2 a question opened after the dry run protects the item", async () => {
    const w = await world();
    w.item("late", { versions: 3 });
    const before = ago(30 * DAY);
    expect(w.store.executions().countExpiredContextHistory(before)).toBe(2);
    w.store.openQuestion({ issueId: "late", runId: null, prompt: "p", reason: "r", options: [] });
    expect(w.store.executions().pruneContextHistoryBatch(before, 1_000)).toBe(0);
    expect(w.versions("late")).toEqual([1, 2, 3]);
  });
});
