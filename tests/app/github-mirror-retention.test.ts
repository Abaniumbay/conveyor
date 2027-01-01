import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { applyRetention } from "../../src/app/retention";
import { buildReport } from "../../src/app/reports";
import { runCli } from "../../src/cli/main";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import type { GitHubTransport, GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { GITHUB_MIRROR_VERSION, GitHubReadCache } from "../../src/plugins/github/shared/read-cache";

const directories: string[] = [];
afterEach(async () => {
  setSystemTime();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const DAY = 86_400_000;
const NOW = new Date("2026-12-01T00:00:00.000Z");
const ago = (days: number) => NOW.getTime() - days * DAY;
const policy = { runHistoryMs: null, artifactsMs: null };

const kindOf = (key: string) => (/check-runs$/.test(key) ? "checks" : /\/logs$/.test(key) ? "log" : /\/pulls/.test(key) ? "change" : /\/issues/.test(key) ? "issue" : "other");
const issueKey = (number: number, rest = "") => `repos/owner/app/issues/${number}${rest}`;
const pullKey = (number: number, rest = "") => `repos/owner/app/pulls/${number}${rest}`;
const CHECKS = "repos/owner/app/commits/abc123/check-runs";
const LOG = "repos/owner/app/actions/jobs/555/logs raw";

async function world(root?: string) {
  const directory = root ?? await mkdtemp(path.join(tmpdir(), "conveyor-mirror-retention-"));
  if (!root) directories.push(directory);
  const database = path.join(directory, "state/conveyor.sqlite");
  const store = await ConveyorStore.open(database);
  store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/app", folder: directory, configHash: "h" });
  const issue = (number: number, state: "open" | "closed", enroll = false) => {
    const id = `i${number}`;
    store.upsertIssue({ id, repositoryId: "app", sourceNumber: number, sourceUrl: `u/${number}`, title: id, body: "", sourceState: state, sourceStateReason: null, labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    if (enroll) store.sqlite().query("INSERT OR IGNORE INTO enrollments(id, issue_id, generation, status, started_at) VALUES (?, ?, 1, 'active', ?)").run(`e${number}`, id, "2026-01-01T00:00:00Z");
    return id;
  };
  const pull = (issueNumber: number, number: number, state: string) => store.upsertPullRequest({ issueId: `i${issueNumber}`, id: `p${number}`, number, url: `u/p${number}`, state });
  const put = (key: string, days: number, owners?: string[], value: unknown = {}) =>
    store.githubMirror().set(key, { kind: kindOf(key), version: GITHUB_MIRROR_VERSION, value, at: ago(days), ...(owners ? { owners } : {}) });
  const has = (key: string) => store.githubMirror().get(key) !== null;
  const run = async (ms: number | null = 30 * DAY, dryRun = false) => (await applyRetention({ store, artifacts: path.join(directory, "artifacts"), policy, githubMirrorMs: ms, now: NOW, dryRun })).githubMirror.entries;
  const count = () => (store.sqlite().query("SELECT COUNT(*) AS n FROM github_mirror").get() as { n: number }).n;
  return { root: directory, database, store, issue, pull, put, has, run, count };
}

describe("github mirror retention", () => {
  test("AC-1.1 issue-owned entries of a closed item past 30 days are removed, a fresh one stays", async () => {
    const { store, issue, put, has, run, count } = await world();
    issue(7, "closed");
    const aged = [issueKey(7), issueKey(7, "/comments"), issueKey(7, "/events"), issueKey(7, "/timeline")];
    for (const key of aged) put(key, 31);
    put(issueKey(7, "/labels"), 1);
    expect(await run()).toBe(4);
    for (const key of aged) expect(has(key)).toBe(false);
    expect(has(issueKey(7, "/labels"))).toBe(true);
    expect(count()).toBe(1);
    store.close();
  });

  test("AC-1.2 pull request entries of a finished item's merged or closed PR are removed", async () => {
    const { store, issue, pull, put, has, run } = await world();
    issue(7, "closed", true);
    pull(7, 9, "merged");
    const keys = [pullKey(9), pullKey(9, "/reviews"), pullKey(9, "/comments")];
    for (const key of keys) put(key, 31);
    expect(await run()).toBe(3);
    for (const key of keys) expect(has(key)).toBe(false);
    store.close();
  });

  test("AC-1.3/AC-1.4 finished check runs and a job log, whose lifetime is infinite, are removed through recorded provenance", async () => {
    const { store, issue, pull, put, has, run } = await world();
    issue(7, "closed", true);
    pull(7, 9, "merged");
    put(CHECKS, 31, ["change:9"], { check_runs: [{ id: 1, name: "ci", status: "completed" }] });
    put(LOG, 31, ["change:9", "issue:7"], "log text");
    expect(await run(30 * DAY, true)).toBe(2);
    expect(has(CHECKS) && has(LOG)).toBe(true);
    expect(await run()).toBe(2);
    expect(has(CHECKS)).toBe(false);
    expect(has(LOG)).toBe(false);
    store.close();
  });

  test("AC-1.5 the cutoff is strict: exactly 30 days survives, 30 days and 1 ms is removed", async () => {
    const { store, issue, has, run } = await world();
    issue(7, "closed");
    store.githubMirror().set(issueKey(7, "/comments"), { kind: "issue", version: 1, value: {}, at: NOW.getTime() - 30 * DAY });
    store.githubMirror().set(issueKey(7, "/events"), { kind: "issue", version: 1, value: {}, at: NOW.getTime() - 30 * DAY - 1 });
    expect(await run()).toBe(1);
    expect(has(issueKey(7, "/comments"))).toBe(true);
    expect(has(issueKey(7, "/events"))).toBe(false);
    store.close();
  });

  test("AC-1.7 deletes in bounded batches", async () => {
    const { store, issue, put, has } = await world();
    issue(7, "closed");
    for (let index = 0; index < 27; index += 1) put(issueKey(7, `/c${index}`), 40);
    for (let index = 0; index < 3; index += 1) put(issueKey(7, `/new${index}`), 1);
    const deletes: number[] = [];
    const sqlite = store.sqlite();
    const query = sqlite.query.bind(sqlite);
    sqlite.query = ((sql: string) => {
      const statement = query(sql);
      if (!sql.startsWith("DELETE FROM github_mirror")) return statement;
      return new Proxy(statement, { get: (target, key) => key === "run" ? (...args: never[]) => { const result = (target.run as (...a: never[]) => { changes: number })(...args); deletes.push(result.changes); return result; } : (target as never)[key] });
    }) as typeof sqlite.query;
    const before = new Date(NOW.getTime() - 30 * DAY).toISOString();
    const sizes: number[] = [];
    for (;;) {
      const removed = store.pruneGithubMirrorBatch(before, 10);
      sizes.push(removed);
      if (removed < 10) break;
    }
    expect(sizes).toEqual([10, 10, 7]);
    expect(deletes.length).toBe(27);
    for (let index = 0; index < 3; index += 1) expect(has(issueKey(7, `/new${index}`))).toBe(true);
    store.close();
  });

  test("AC-1.8/AC-2.3 cleanup dry run reports without deleting, the real run deletes, and a configured period reaches the CLI", async () => {
    const { root, database, store, issue } = await world();
    issue(7, "closed");
    const wall = Date.now();
    const aged = (key: string, days: number) => store.githubMirror().set(key, { kind: "issue", version: 1, value: {}, at: wall - days * DAY });
    aged(issueKey(7, "/comments"), 40);
    aged(issueKey(7, "/events"), 40);
    aged(issueKey(7, "/timeline"), 1);
    store.close();
    const home = path.join(root, "home");
    await mkdir(path.join(home, "config"), { recursive: true });
    const configure = (retention: string[]) => writeFile(path.join(home, "config/conveyor.yaml"), ["settings:", `  database: ${database}`, `  artifacts: ${path.join(root, "artifacts")}`, ...retention, "providers: !include builtin:providers.yaml", ""].join("\n"));
    const cleanup = async (...args: string[]) => {
      const out: string[] = [];
      expect(await runCli(["cleanup", "--home", home, ...args], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false })).toBe(0);
      return out.join("\n");
    };
    const rows = async () => {
      const reopened = await ConveyorStore.open(database);
      const keys = reopened.githubMirror().keys("repos/").sort();
      reopened.close();
      return keys;
    };
    await configure(["  retention:", "    githubMirror: 90d"]);
    expect(await cleanup()).toContain("Deleted 0 cached GitHub entries past the mirror retention.");
    expect(await rows()).toHaveLength(3);
    await configure([]);
    expect(await cleanup("--dry-run")).toContain("Would delete 2 cached GitHub entries past the mirror retention.");
    expect(await rows()).toHaveLength(3);
    expect(await cleanup()).toContain("Deleted 2 cached GitHub entries past the mirror retention.");
    expect(await rows()).toEqual([issueKey(7, "/timeline")]);
  });

  test("AC-1.9 touches nothing outside github_mirror", async () => {
    const { store, issue, put, run } = await world();
    issue(7, "closed");
    const db = store.sqlite();
    db.query("INSERT INTO item_contexts(issue_id, schema_version, config_hash, version, stage_epoch, context_json, updated_at) VALUES ('i7', 1, 'h', 1, 0, '{}', 'x')").run();
    db.query("INSERT INTO context_history(issue_id, version, stage, stage_epoch, task_instance_id, context_json, created_at) VALUES ('i7', 1, 's', 0, 't', '{}', 'x')").run();
    store.createRun({ id: "r1", issueId: "i7", stageId: "review", attempt: 1, kind: "producer", status: "completed", configHash: "h", startedAt: "2026-01-01T00:00:00Z" });
    store.appendRunEvent("r1", "agent", { text: "x" });
    store.recordSourceEvent({ source: "github", deliveryId: "d", eventType: "issues", payload: {} });
    db.query("UPDATE source_events SET received_at = '2026-01-01T00:00:00Z'").run();
    put(issueKey(7), 40);
    const tables = ["context_history", "item_contexts", "run_events", "source_events", "runs", "usage_cost_entries"];
    const counts = () => tables.map((table) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    const before = counts();
    expect(await run()).toBe(1);
    expect(counts()).toEqual(before);
    expect(before.slice(0, 5).every((n) => n > 0)).toBe(true);
    store.close();
  });

  test("AC-1.10 an entry rewritten through the cache is aged from the rewrite", async () => {
    const { store, issue, run, has } = await world();
    issue(7, "closed");
    const github: GitHubTransport = { async request<T>(_request: GitHubTransportRequest) { return { number: 7, title: "t" } as T; } };
    const cache = new GitHubReadCache(github);
    cache.useStorage(store.githubMirror());
    setSystemTime(new Date(ago(40)));
    await cache.request({ method: "GET", path: issueKey(7) });
    setSystemTime(new Date(ago(2)));
    await cache.request({ method: "GET", path: issueKey(7) });
    setSystemTime();
    expect(await run()).toBe(0);
    expect(has(issueKey(7))).toBe(true);
    store.close();
  });

  test("AC-2.1 a longer period keeps an eligible row, the default then removes it", async () => {
    const { store, issue, put, has, run } = await world();
    issue(7, "closed");
    put(issueKey(7, "/comments"), 40);
    put(issueKey(7, "/events"), 91);
    expect(await run(90 * DAY)).toBe(1);
    expect(has(issueKey(7, "/comments"))).toBe(true);
    expect(has(issueKey(7, "/events"))).toBe(false);
    expect(await run(30 * DAY)).toBe(1);
    expect(has(issueKey(7, "/comments"))).toBe(false);
    store.close();
  });

  test("AC-3.1 entries of an open item survive", async () => {
    const { store, issue, put, run, count } = await world();
    issue(8, "open");
    for (const rest of ["", "/comments", "/timeline"]) put(issueKey(8, rest), 60);
    expect(await run()).toBe(0);
    expect(count()).toBe(3);
    store.close();
  });

  test("AC-3.2/AC-6.2 listings, graphql, permissions, other, unknown owners and malformed keys survive", async () => {
    const { store, issue, put, run, count } = await world();
    issue(7, "closed");
    issue(8, "open");
    const keys = [
      "repos/owner/app/issues?state=all&per_page=100", "repos/owner/app/issues?state=closed&per_page=100",
      'graphql {"query":"q"}', "repos/owner/app/collaborators/someone/permission", "repos/owner/app/contents/.github/workflows/ci.yml",
      issueKey(999, "/comments"), "repos/other/unknown/issues/7", "repos/owner/app/git/refs/heads/x", "not a repo key",
    ];
    for (const key of keys) put(key, 400);
    expect(await run()).toBe(0);
    expect(count()).toBe(keys.length);
    store.close();
  });

  test("AC-3.3/AC-3.4 GitHub decides: reopened keeps entries, projected done does not close an open item", async () => {
    const { store, issue, put, run, has } = await world();
    issue(7, "closed");
    put(issueKey(7, "/comments"), 40);
    issue(7, "open");
    store.setIssueProjection("i7", { stage: "review", state: "done", warning: null });
    expect(await run()).toBe(0);
    expect(has(issueKey(7, "/comments"))).toBe(true);
    issue(7, "closed");
    expect(await run()).toBe(1);
    store.close();
  });

  test("AC-3.5 an entry attributed to a finished and an open item survives until both are finished", async () => {
    const { store, issue, pull, put, has, run } = await world();
    issue(7, "closed", true);
    issue(8, "open", true);
    pull(7, 9, "merged");
    pull(8, 10, "open");
    put(CHECKS, 40, ["change:9", "change:10"], { check_runs: [] });
    expect(await run()).toBe(0);
    expect(has(CHECKS)).toBe(true);
    issue(8, "closed");
    pull(8, 10, "merged");
    expect(await run()).toBe(1);
    store.close();
  });

  test("AC-3.6 a closed child's own entry is removed while the open parent's survive", async () => {
    const { store, issue, put, has, run } = await world();
    issue(20, "open");
    issue(21, "closed");
    put(issueKey(20, "/sub_issues"), 40);
    put(issueKey(20, "/dependencies"), 40);
    put(issueKey(21), 40);
    expect(await run()).toBe(1);
    expect(has(issueKey(20, "/sub_issues")) && has(issueKey(20, "/dependencies"))).toBe(true);
    expect(has(issueKey(21))).toBe(false);
    store.close();
  });

  test("AC-4.1/AC-4.2 an open PR keeps its entries even when its issue is closed, and merging releases them", async () => {
    const { store, issue, pull, put, run, count } = await world();
    issue(7, "closed", true);
    pull(7, 9, "open");
    for (const key of [pullKey(9), pullKey(9, "/reviews"), pullKey(9, "/comments")]) put(key, 40);
    put(CHECKS, 40, ["change:9"]);
    put(LOG, 40, ["change:9"]);
    expect(await run()).toBe(0);
    expect(count()).toBe(5);
    pull(7, 9, "merged");
    expect(await run()).toBe(5);
    store.close();
  });

  test("AC-4.3 a PR of an open item and a PR with no row are kept", async () => {
    const { store, issue, pull, put, run, count } = await world();
    issue(8, "open", true);
    pull(8, 10, "open");
    put(pullKey(10), 40);
    put(pullKey(10, "/reviews"), 40);
    put(pullKey(77), 40);
    expect(await run()).toBe(0);
    expect(count()).toBe(3);
    store.close();
  });

  test("AC-5.1/AC-5.2 a pending question keeps the entries, answering releases them", async () => {
    const { store, issue, pull, put, run, count } = await world();
    issue(7, "closed", true);
    pull(7, 9, "merged");
    const question = store.openQuestion({ issueId: "i7", runId: null, prompt: "?", reason: "r", options: [] });
    for (const key of [issueKey(7), issueKey(7, "/comments"), pullKey(9)]) put(key, 40);
    expect(await run()).toBe(0);
    expect(count()).toBe(3);
    store.answerQuestion(question.id, "web", { text: "ok" });
    expect(await run()).toBe(3);
    store.close();
  });

  test("AC-6.1 legacy rows without provenance survive the migration and stay readable", async () => {
    const first = await world();
    first.issue(7, "closed", true);
    first.pull(7, 9, "merged");
    // Return the database to its shape before provenance existed, so reopening really runs the migration.
    first.store.sqlite().exec("ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json; ALTER TABLE step_executions DROP COLUMN reused_from; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered; DELETE FROM schema_migrations WHERE version >= 65;");
    const insert = first.store.sqlite().query("INSERT INTO github_mirror(key, kind, version, data, updated_at) VALUES (?, ?, 1, ?, ?)");
    insert.run(CHECKS, "checks", '{"check_runs":[]}', new Date(ago(400)).toISOString());
    insert.run(LOG, "log", '"text"', new Date(ago(400)).toISOString());
    first.store.close();
    const second = await world(first.root);
    const columns = second.store.sqlite().query("PRAGMA table_info(github_mirror)").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain("owners_json");
    expect(await second.run()).toBe(0);
    expect(second.store.githubMirror().get(CHECKS)).toEqual({ kind: "checks", version: 1, value: { check_runs: [] }, at: ago(400) });
    expect(second.store.githubMirror().get(LOG)).toEqual({ kind: "log", version: 1, value: "text", at: ago(400) });
    second.store.close();
  });
});

describe("a read after eviction", () => {
  class Github implements GitHubTransport {
    requests = 0;
    answer: unknown = { number: 7, title: "Old" };
    fail = false;
    async request<T>(_request: GitHubTransportRequest): Promise<T> {
      this.requests += 1;
      if (this.fail) throw new Error("GitHub is down");
      return this.answer as T;
    }
  }
  const T0 = new Date("2026-10-18T10:00:00Z");

  test("AC-7.1/AC-7.3/AC-7.4 an evicted entry is fetched again and cached, a failure propagates, a kept entry is served", async () => {
    const { store, issue, has } = await world();
    issue(7, "closed");
    issue(8, "open");
    const github = new Github();
    const cache = new GitHubReadCache(github);
    cache.useStorage(store.githubMirror());
    setSystemTime(T0);
    await cache.request({ method: "GET", path: issueKey(7) });
    await cache.request({ method: "GET", path: issueKey(8) });
    expect(github.requests).toBe(2);
    const later = new Date(T0.getTime() + 31 * DAY);
    // The open item's copy is written again just before the pass, so it is within its lifetime when read.
    setSystemTime(new Date(later.getTime() - 5 * 60_000));
    await cache.request({ method: "GET", path: issueKey(8) });
    expect(github.requests).toBe(3);
    setSystemTime(later);
    const report = await applyRetention({ store, artifacts: "/nonexistent", policy, githubMirrorMs: 30 * DAY });
    expect(report.githubMirror.entries).toBe(1);
    expect(has(issueKey(7))).toBe(false);
    expect(has(issueKey(8))).toBe(true);
    github.fail = true;
    await expect(cache.request({ method: "GET", path: issueKey(7) })).rejects.toThrow("GitHub is down");
    expect(has(issueKey(7))).toBe(false);
    github.fail = false;
    github.answer = { number: 7, title: "New" };
    expect(await cache.request<{ number: number; title: string }>({ method: "GET", path: issueKey(7) })).toEqual({ number: 7, title: "New" });
    expect(github.requests).toBe(5);
    expect(await cache.request<{ number: number; title: string }>({ method: "GET", path: issueKey(7) })).toEqual({ number: 7, title: "New" });
    expect(github.requests).toBe(5);
    expect(store.githubMirror().get(issueKey(7))?.at).toBe(later.getTime());
    // The kept entry is served from the copy.
    await cache.request({ method: "GET", path: issueKey(8) });
    expect(github.requests).toBe(5);
    store.close();
  });

  test("AC-7.2 finished check runs and a job log are fetched again after eviction, and not before", async () => {
    const { store, issue, pull, has } = await world();
    issue(7, "closed", true);
    pull(7, 9, "merged");
    const github = new Github();
    github.answer = { check_runs: [{ id: 1, name: "ci", status: "completed" }] };
    const cache = new GitHubReadCache(github);
    cache.useStorage(store.githubMirror());
    cache.useDeliveries(() => true);
    setSystemTime(T0);
    const checks = { method: "GET" as const, path: CHECKS, owners: ["change:9"] };
    const log = { method: "GET" as const, path: "repos/owner/app/actions/jobs/555/logs", raw: true, owners: ["change:9"] };
    await cache.request(checks);
    await cache.request(log);
    expect(github.requests).toBe(2);
    setSystemTime(new Date(T0.getTime() + 20 * DAY));
    await cache.request(checks);
    await cache.request(log);
    expect(github.requests).toBe(2);
    setSystemTime(new Date(T0.getTime() + 31 * DAY));
    expect((await applyRetention({ store, artifacts: "/nonexistent", policy, githubMirrorMs: 30 * DAY })).githubMirror.entries).toBe(2);
    expect(has(CHECKS)).toBe(false);
    await cache.request(checks);
    await cache.request(log);
    expect(github.requests).toBe(4);
    store.close();
  });

  test("a second piece of work reading a held copy is recorded as an owner, so the copy outlives the first one", async () => {
    const { store, issue, pull, run, has } = await world();
    issue(7, "closed", true);
    issue(8, "open", true);
    pull(7, 9, "merged");
    pull(8, 10, "open");
    const github = new Github();
    github.answer = { check_runs: [] };
    const cache = new GitHubReadCache(github);
    cache.useStorage(store.githubMirror());
    setSystemTime(new Date(ago(40)));
    await cache.request({ method: "GET", path: CHECKS, owners: ["change:9"] });
    await cache.request({ method: "GET", path: CHECKS, owners: ["change:10"] });
    setSystemTime();
    expect(github.requests).toBe(1);
    expect(store.githubMirror().get(CHECKS)?.owners).toEqual(["change:9", "change:10"]);
    expect(await run()).toBe(0);
    expect(has(CHECKS)).toBe(true);
    store.close();
  });
});

describe("reports after mirror retention", () => {
  test("AC-8.1 the same period produces the same aggregates", async () => {
    const { store, issue, put, has, run } = await world();
    issue(1, "closed", true);
    issue(2, "open", true);
    store.createRun({ id: "r1", issueId: "i1", stageId: "implementation", attempt: 1, kind: "producer", status: "completed", configHash: "h", startedAt: "2026-11-01T00:00:00.000Z" });
    store.sqlite().query("UPDATE runs SET finished_at = '2026-11-01T01:00:00.000Z' WHERE id = 'r1'").run();
    store.sqlite().query("INSERT INTO usage_cost_entries(id, run_id, input_tokens, output_tokens, cached_tokens, source, duration_ms, created_at) VALUES ('u1', 'r1', 10, 5, 1, 'unavailable', 0, '2026-11-01T00:00:00.000Z')").run();
    put(issueKey(1), 60);
    put(issueKey(1, "/comments"), 60);
    put(issueKey(2), 60);
    const config = { repositories: { app: { pipeline: "delivery" } }, pipelines: { delivery: { stages: [{ id: "implementation" }] } } } as unknown as ConveyorConfig;
    const tables = ["runs", "stage_transitions", "usage_cost_entries", "enrollments", "findings"];
    const counts = () => tables.map((table) => (store.sqlite().query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    const report = () => buildReport({ store, config, period: "all", repository: null, now: NOW });
    const first = report();
    const before = counts();
    expect(await run()).toBe(2);
    expect(has(issueKey(1))).toBe(false);
    expect(has(issueKey(2))).toBe(true);
    expect(report()).toEqual(first);
    expect(counts()).toEqual(before);
    store.close();
  });
});
