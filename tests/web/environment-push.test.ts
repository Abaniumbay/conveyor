import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CheckInput } from "../../src/db/environment-checks";
import { ConveyorStore } from "../../src/db/store";
import { deliverPushEvents } from "../../src/web/push";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const open = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-env-push-"));
  directories.push(directory);
  return { directory, store: await ConveyorStore.open(path.join(directory, "conveyor.sqlite")) };
};
const configuration = { publicKey: "public", privateKey: "private", subject: "mailto:ops@example.test" };
const check = (detail: string, fingerprint = "f1"): CheckInput => ({
  repositoryId: "app", environment: "agent", workerId: "w1", fingerprint, imageId: "sha256:aaa", startedAt: new Date().toISOString(),
  result: "failed", prerequisites: [{ id: "command:dart", status: "failed", detail }],
});

describe("the owner's report of an environment problem", () => {
  test("AC-42.1: a confirmed problem reaches a subscriber once, naming the repository and the prerequisite, with no Operator", async () => {
    const { store } = await open();
    const account = store.createDashboardUser("owner", "hash");
    store.putPushSubscription(account.id, "https://push.example/a", { p256dh: "k", auth: "s" });
    store.setPushPreferences(account.id, { questions: false, stopped: false, done: true });
    store.environmentChecks().record(check("dart is missing"));
    store.environmentChecks().record(check("dart is missing"));
    const sent: string[] = [];
    const sender = async (_: unknown, payload: string) => { sent.push(payload); };
    await deliverPushEvents(store, () => null, configuration, sender);
    await deliverPushEvents(store, () => null, configuration, sender);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toEqual({ category: "environment", url: "/repositories/app", body: "app: dart is missing" });
    store.close();
  });

  test("AC-2.2: a problem with an engine message reaches push and the event with the short text only", async () => {
    const { store } = await open();
    const account = store.createDashboardUser("owner", "hash");
    store.putPushSubscription(account.id, "https://push.example/a", { p256dh: "k", auth: "s" });
    store.setPushPreferences(account.id, { questions: false, stopped: false, done: true });
    const short = "the sandbox cannot start: the engine reported an error that is not listed here; see the worker's log";
    const input = check(short);
    store.environmentChecks().record({ ...input, prerequisites: [{ id: "script:sandbox", status: "failed", detail: short, engineMessage: "full engine text xyzzy-marker" }] });
    expect(store.environmentChecks().openProblems("app").map((problem) => problem.engineMessage)).toEqual(["full engine text xyzzy-marker"]);
    const sent: string[] = [];
    await deliverPushEvents(store, () => null, configuration, async (_: unknown, payload: string) => { sent.push(payload); });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).body).toBe(`app: ${short}`);
    expect(sent[0]).not.toContain("xyzzy-marker");
    const reported = store.events().read({ type: "environment.problemReported" });
    expect(reported).toHaveLength(1);
    expect(JSON.stringify(reported)).not.toContain("xyzzy-marker");
    store.close();
  });

  test("a harness login failure reaches a subscriber once and links to the dashboard, not a repository page", async () => {
    const { store } = await open();
    const account = store.createDashboardUser("owner", "hash");
    store.putPushSubscription(account.id, "https://push.example/a", { p256dh: "k", auth: "s" });
    store.setPushPreferences(account.id, { questions: false, stopped: false, done: true });
    store.reportHarnessLoginFailure("codex");
    const sent: string[] = [];
    const sender = async (_: unknown, payload: string) => { sent.push(payload); };
    await deliverPushEvents(store, () => null, configuration, sender);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({ category: "environment", url: "/" });
    store.close();
  });

  test("AC-48.1: the same prerequisite failing again after resolution is reported anew", async () => {
    const { store } = await open();
    const account = store.createDashboardUser("owner", "hash");
    store.putPushSubscription(account.id, "https://push.example/a", { p256dh: "k", auth: "s" });
    store.setPushPreferences(account.id, { questions: true, stopped: false, done: false });
    const sent: string[] = [];
    const sender = async (_: unknown, payload: string) => { sent.push(payload); };
    store.environmentChecks().record(check("dart is missing"));
    store.environmentChecks().record({ ...check(""), result: "healthy", prerequisites: [{ id: "command:dart", status: "passed", detail: "dart 3" }] });
    store.environmentChecks().record(check("dart is missing again"));
    await deliverPushEvents(store, () => null, configuration, sender);
    expect(sent.map((payload) => JSON.parse(payload).body)).toEqual(["app: dart is missing", "app: dart is missing again"]);
    store.close();
  });
});

describe("migration 77", () => {
  test("keeps the push events, subscriptions and deliveries of an earlier database; a subscriber then receives the new category", async () => {
    const { Database } = await import("bun:sqlite");
    const { applyMigrationSql, migrations } = await import("../../src/db/migrations");
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-env-push-migrate-"));
    directories.push(directory);
    const file = path.join(directory, "old.sqlite");
    const old = new Database(file, { create: true });
    old.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const migration of migrations.filter((m) => m.version <= 76)) {
      applyMigrationSql(old, migration);
      old.query("INSERT INTO schema_migrations VALUES (?, 'x')").run(migration.version);
    }
    old.exec(`INSERT INTO dashboard_accounts(id, username, password_hash, role, created_at) VALUES ('a1', 'u', 'h', 'user', 'x');
      INSERT INTO push_preferences(account_id, questions, stopped, done, updated_at) VALUES ('a1', 1, 0, 0, 'x');
      INSERT INTO push_subscriptions(id, account_id, endpoint, p256dh, auth, created_at) VALUES ('s1', 'a1', 'https://p/e', 'k', 'a', 'x');
      INSERT INTO push_events(id, category, target, created_at) VALUES ('e1', 'questions', 'issue-1', 'x');
      INSERT INTO push_event_subscriptions VALUES ('e1', 's1');
      INSERT INTO push_deliveries VALUES ('e1', 's1');
      INSERT INTO push_event_stops(event_id, stop_id, held) VALUES ('e1', 'stop-1', 0);
      INSERT INTO push_withheld(event_id) VALUES ('e1');`);
    old.close();
    const store = await ConveyorStore.open(file);
    expect(store.schemaVersion()).toBe(88);
    expect(store.getPushPreferences("a1")).toMatchObject({ questions: true });
    const count = (table: string) => (store.sqlite().query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect([count("push_events"), count("push_event_subscriptions"), count("push_deliveries")]).toEqual([1, 1, 1]);
    expect(count("push_event_stops")).toBe(1);
    expect(count("push_withheld")).toBe(1);
    store.environmentChecks().record(check("dart is missing"));
    expect(store.pendingPushEvents().map((event) => event.category)).toEqual(["environment"]);
    store.close();
  }, 60_000);
});
