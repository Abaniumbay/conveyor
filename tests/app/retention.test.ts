import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { applyRetention } from "../../src/app/retention";
import { runCli } from "../../src/cli/main";
import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const DAY = 86_400_000;
const NOW = new Date();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

/** A store with runs of a closed, a done, an open and no item, old and new, each with events and an artifact directory. */
async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-retention-"));
  directories.push(root);
  const database = path.join(root, "state/conveyor.sqlite");
  const store = await ConveyorStore.open(database);
  const artifacts = path.join(root, "artifacts");
  store.upsertRepository({ id: "app", configName: "app", source: "github", address: "o/app", folder: root, configHash: "h" });
  const issue = (id: string, number: number, state: "open" | "closed", projected: string) => {
    store.upsertIssue({ id, repositoryId: "app", sourceNumber: number, sourceUrl: `u/${number}`, title: id, body: "", sourceState: state, sourceStateReason: null, labels: [], sourceUpdatedAt: daysAgo(100) });
    store.setIssueProjection(id, { stage: "review", state: projected, warning: null });
  };
  issue("closed", 1, "closed", "done");
  issue("done", 2, "open", "done");
  issue("parked", 3, "open", "needs-input");
  const run = async (id: string, issueId: string | null, finishedDaysAgo: number | null) => {
    const status = finishedDaysAgo === null ? "running" : id === "parked-old" ? "failed" : id === "steering-old" ? "interrupted" : "completed";
    store.createRun({ id, issueId, stageId: "review", attempt: 1, kind: "producer", status, configHash: "h", startedAt: daysAgo((finishedDaysAgo ?? 0) + 1) });
    if (finishedDaysAgo !== null) store.sqlite().query("UPDATE runs SET finished_at = ? WHERE id = ?").run(daysAgo(finishedDaysAgo), id);
    store.appendRunEvent(id, "agent", { text: `transcript of ${id}` });
    store.appendRunEvent(id, "tool", { name: "x" });
    await mkdir(path.join(artifacts, id, "home"), { recursive: true });
    await writeFile(path.join(artifacts, id, "home/session.jsonl"), "x".repeat(1000));
  };
  await run("closed-old", "closed", 60);
  await run("closed-new", "closed", 2);
  await run("done-old", "done", 60);
  await run("parked-old", "parked", 60);
  await run("running", "parked", null);
  await run("steering-old", null, 60);
  return { root, database, store, artifacts };
}

describe("retention", () => {
  test("prunes retired history by age while reclaiming every terminal run home", async () => {
    const { store, artifacts } = await world();
    const dry = await applyRetention({ store, artifacts, policy: { runHistoryMs: 30 * DAY, artifactsMs: 30 * DAY }, now: NOW, dryRun: true });
    expect(dry).toEqual({ dryRun: true, runHistory: { runs: 3, events: 6 }, artifacts: { directories: 3, bytes: 0 }, homes: { directories: 5, bytes: 5000, failures: [] }, eventLog: { events: 0 }, webhookDeliveries: { deliveries: 0 }, contextHistory: { versions: 0 }, githubMirror: { entries: 0 } });
    expect(store.listRunEvents("closed-old")).toHaveLength(2);

    const report = await applyRetention({ store, artifacts, policy: { runHistoryMs: 30 * DAY, artifactsMs: 30 * DAY }, now: NOW });
    expect(report.runHistory).toEqual({ runs: 3, events: 6 });
    expect(report.homes).toEqual({ directories: 5, bytes: 5000, failures: [] });
    expect(report.artifacts).toEqual(dry.artifacts);
    for (const pruned of ["closed-old", "done-old", "steering-old"]) {
      expect(store.listRunEvents(pruned)).toEqual([]);
      expect(store.getRun(pruned)).not.toBeNull();
    }
    for (const kept of ["closed-new", "parked-old", "running"]) expect(store.listRunEvents(kept)).toHaveLength(2);
    expect((await readdir(artifacts)).sort()).toEqual(["closed-new", "parked-old", "running"]);
    // A second pass finds nothing more to delete in any category.
    expect(await applyRetention({ store, artifacts, policy: { runHistoryMs: 30 * DAY, artifactsMs: 30 * DAY, contextHistoryMs: 30 * DAY }, now: NOW })).toEqual({ dryRun: false, runHistory: { runs: 0, events: 0 }, artifacts: { directories: 0, bytes: 0 }, homes: { directories: 0, bytes: 0, failures: [] }, eventLog: { events: 0 }, webhookDeliveries: { deliveries: 0 }, contextHistory: { versions: 0 }, githubMirror: { entries: 0 } });
    store.close();
  });

  test("an unlimited retention policy keeps history but reclaims terminal homes", async () => {
    const { store, artifacts } = await world();
    expect(await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW })).toEqual({ dryRun: false, runHistory: { runs: 0, events: 0 }, artifacts: { directories: 0, bytes: 0 }, homes: { directories: 5, bytes: 5000, failures: [] }, eventLog: { events: 0 }, webhookDeliveries: { deliveries: 0 }, contextHistory: { versions: 0 }, githubMirror: { entries: 0 } });
    const report = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: DAY }, now: NOW });
    expect(report.artifacts.directories).toBe(4);
    expect(store.listRunEvents("closed-new")).toHaveLength(2);
    store.close();
  });

  test("conveyor cleanup works with the service stopped, through the same operation", async () => {
    const { root, store } = await world();
    store.close();
    const home = path.join(root, "home");
    await mkdir(path.join(home, "config"), { recursive: true });
    await writeFile(path.join(home, "config/conveyor.yaml"), [
      "settings:", `  database: ${path.join(root, "state/conveyor.sqlite")}`, `  artifacts: ${path.join(root, "artifacts")}`,
      "  retention: { runHistory: 30d }", "providers: !include builtin:providers.yaml", "",
    ].join("\n"));
    const out: string[] = [];
    const code = await runCli(["cleanup", "--home", home, "--dry-run"], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false });
    expect(code).toBe(0);
    expect(out.join("\n")).toBe("Would delete 6 run event(s) of 3 finished run(s).\nWould delete 0 artifact directories (0 B).\nWould delete 5 run homes (4.9 KB).\nWould delete 0 recorded events past the event log's retention.\nWould delete 0 stored webhook deliveries past the webhook retention.\nWould delete 0 superseded context versions of finished items past the context history retention.\nWould delete 0 cached GitHub entries past the mirror retention.");
    const json: string[] = [];
    await runCli(["cleanup", "--home", home, "--artifacts", "30d", "--json"], { out: (text) => json.push(text), err: () => {}, environment: {}, interactive: false });
    expect(JSON.parse(json.join(""))).toMatchObject({ dryRun: false, runHistory: { events: 6 }, artifacts: { directories: 3 }, homes: { directories: 5, bytes: 5000, failures: [] } });
  });

  test("reclaims only terminal run homes without following links and continues after a deletion failure", async () => {
    const { store, artifacts, root } = await world();
    const external = path.join(root, "shared-cache");
    await mkdir(external);
    await writeFile(path.join(external, "keep"), "cache");
    await rm(path.join(artifacts, "closed-new", "home"), { recursive: true });
    await symlink(external, path.join(artifacts, "closed-new", "home"));
    const linkedBytes = (await lstat(path.join(artifacts, "closed-new", "home"))).size;
    store.createRun({ id: "linked-directory", issueId: "closed", stageId: "review", attempt: 2, kind: "producer", status: "completed", configHash: "h", startedAt: daysAgo(2) });
    store.sqlite().query("UPDATE runs SET finished_at = ? WHERE id = ?").run(daysAgo(1), "linked-directory");
    const linkedDirectory = path.join(root, "linked-run-directory");
    await mkdir(path.join(linkedDirectory, "home"), { recursive: true });
    await writeFile(path.join(linkedDirectory, "home", "keep"), "outside");
    await symlink(linkedDirectory, path.join(artifacts, "linked-directory"));
    const locked = path.join(artifacts, "done-old");
    await chmod(locked, 0o500);
    try {
      const report = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW });
      expect(report.homes.directories).toBe(4);
      expect(report.homes.bytes).toBe(3000 + linkedBytes);
      expect(report.homes.failures).toHaveLength(2);
      expect(await readFile(path.join(external, "keep"), "utf8")).toBe("cache");
      expect(await readFile(path.join(linkedDirectory, "home", "keep"), "utf8")).toBe("outside");
      expect(await readdir(path.join(artifacts, "running", "home"))).not.toEqual([]);
      expect(store.getRun("parked-old")).not.toBeNull();
      expect(store.listRunEvents("parked-old")).toHaveLength(2);
    } finally {
      await chmod(locked, 0o700);
    }
    store.close();
  });

  test("reclaims completed, failed and interrupted homes with restricted directories", async () => {
    const { store, artifacts } = await world();
    const restricted = [
      path.join(artifacts, "closed-old", "home"),
      path.join(artifacts, "done-old", "home", "read-only"),
      path.join(artifacts, "parked-old", "home", "execute-only"),
      path.join(artifacts, "steering-old", "home", "hidden"),
    ];
    for (const directory of restricted) await mkdir(directory, { recursive: true });
    await chmod(restricted[0]!, 0o500);
    await chmod(restricted[1]!, 0o300);
    await chmod(restricted[2]!, 0o400);
    await chmod(restricted[3]!, 0o000);

    try {
      const report = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW });

      expect(report.homes).toEqual({ directories: 5, bytes: 5000, failures: [] });
      for (const directory of restricted) await expect(lstat(directory)).rejects.toThrow();
    } finally {
      await Promise.all(restricted.map(async (directory) => {
        const parent = path.dirname(directory);
        if ((await lstat(parent).catch(() => null))?.isDirectory()) await chmod(parent, 0o700);
      }));
    }
    store.close();
  });

  test("removes home links without traversing their targets", async () => {
    const { store, artifacts, root } = await world();
    const external = path.join(root, "external");
    await mkdir(external);
    await writeFile(path.join(external, "keep"), "outside");
    await chmod(external, 0o500);
    const home = path.join(artifacts, "closed-old", "home");
    await rm(home, { recursive: true });
    await symlink(external, home);
    const nested = path.join(artifacts, "done-old", "home", "external");
    await symlink(external, nested);

    try {
      await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW, dryRun: true });
      expect((await lstat(home)).isSymbolicLink()).toBe(true);
      expect(await readFile(path.join(external, "keep"), "utf8")).toBe("outside");
      expect((await stat(external)).mode & 0o777).toBe(0o500);

      await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW });

      await expect(lstat(home)).rejects.toThrow();
      expect(await readFile(path.join(external, "keep"), "utf8")).toBe("outside");
      expect((await stat(external)).mode & 0o777).toBe(0o500);
    } finally {
      await chmod(external, 0o700);
    }
    store.close();
  });

  test("leaves a running restricted home unchanged and keeps dry runs read-only", async () => {
    const { store, artifacts } = await world();
    const runningHome = path.join(artifacts, "running", "home");
    const terminalHome = path.join(artifacts, "closed-old", "home");
    const hidden = path.join(runningHome, "tmp", "hidden");
    const readOnly = path.join(runningHome, "cache", "read-only");
    await mkdir(hidden, { recursive: true });
    await mkdir(readOnly, { recursive: true });
    await writeFile(path.join(hidden, "keep"), "hidden");
    await writeFile(path.join(readOnly, "keep"), "read-only");
    await chmod(hidden, 0o000);
    await chmod(readOnly, 0o400);
    await chmod(runningHome, 0o500);
    await chmod(terminalHome, 0o000);
    try {
      const report = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW, dryRun: true });

      expect(report.homes.directories).toBe(4);
      expect(await lstat(runningHome)).toMatchObject({ mode: expect.any(Number) });
      expect((await lstat(runningHome)).mode & 0o777).toBe(0o500);
      expect((await lstat(hidden)).mode & 0o777).toBe(0);
      expect((await lstat(readOnly)).mode & 0o777).toBe(0o400);
      expect((await lstat(terminalHome)).mode & 0o777).toBe(0);
      expect(await lstat(terminalHome)).toMatchObject({ isDirectory: expect.any(Function) });

      const actual = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW });

      expect(actual.homes).toEqual({ directories: 5, bytes: 5000, failures: [] });
      expect((await lstat(runningHome)).mode & 0o777).toBe(0o500);
      expect((await lstat(hidden)).mode & 0o777).toBe(0);
      expect((await lstat(readOnly)).mode & 0o777).toBe(0o400);
      await expect(lstat(terminalHome)).rejects.toThrow();
    } finally {
      await chmod(runningHome, 0o700).catch(() => {});
      await chmod(hidden, 0o700).catch(() => {});
      await chmod(readOnly, 0o700).catch(() => {});
      await chmod(terminalHome, 0o700).catch(() => {});
    }
    expect(await readFile(path.join(runningHome, "session.jsonl"), "utf8")).toHaveLength(1000);
    expect(await readFile(path.join(hidden, "keep"), "utf8")).toBe("hidden");
    expect(await readFile(path.join(readOnly, "keep"), "utf8")).toBe("read-only");
    store.close();
  });

  test("reports each unreclaimed terminal home only once across store restarts", async () => {
    const { database, store, artifacts } = await world();
    const createUnreclaimedRun = async (activeStore: ConveyorStore, id: string, attempt: number) => {
      activeStore.createRun({ id, issueId: "closed", stageId: "review", attempt, kind: "producer", status: "completed", configHash: "h", startedAt: daysAgo(2) });
      activeStore.sqlite().query("UPDATE runs SET finished_at = ? WHERE id = ?").run(daysAgo(1), id);
      await mkdir(path.join(artifacts, id, "home"), { recursive: true });
      await writeFile(path.join(artifacts, id, "home", "keep"), "unreclaimed");
      await chmod(path.join(artifacts, id), 0o500);
    };
    await createUnreclaimedRun(store, "unreclaimed-one", 2);
    try {
      const first = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW });

      expect(first.homes.failures).toHaveLength(1);
      expect(first.homes.failures[0]).toContain("unreclaimed-one:");
      expect(first.homes.failures[0]).toContain("permission denied");
      store.close();
      const restarted = await ConveyorStore.open(database);
      try {
        expect((await applyRetention({ store: restarted, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW })).homes.failures).toEqual([]);
        await createUnreclaimedRun(restarted, "unreclaimed-two", 3);
        const next = await applyRetention({ store: restarted, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, now: NOW });
        expect(next.homes.failures).toHaveLength(1);
        expect(next.homes.failures[0]).toContain("unreclaimed-two:");
      } finally {
        await chmod(path.join(artifacts, "unreclaimed-one"), 0o700);
        await chmod(path.join(artifacts, "unreclaimed-two"), 0o700).catch(() => {});
        restarted.close();
      }
    } catch (error) {
      await chmod(path.join(artifacts, "unreclaimed-one"), 0o700).catch(() => {});
      store.close();
      throw error;
    }
  });
});

describe("conveyor diagnostics export", () => {
  test("writes a redacted bundle with a manifest of what it holds and what it leaves out", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-diagnostics-"));
    directories.push(root);
    const home = path.join(root, "home");
    await mkdir(path.join(home, "config"), { recursive: true });
    await mkdir(path.join(home, "logs"), { recursive: true });
    await writeFile(path.join(home, "config/secrets.yaml"), "hook: hook-secret-from-file\n");
    await writeFile(path.join(home, "config/conveyor.yaml"), [
      "web:", `  sessionSecret: ${"p".repeat(40)}`,
      "providers:", "  items:", "    github: { type: github, webhookSecret: !secret hook, labels: { enrollment: conveyor, stageTemplate: \"conveyor:{stage}\", states: { done: conveyor:done }, metadata: { closable: conveyor:closable, orderTemplate: \"conveyor:order:{number}\" } } }", "",
    ].join("\n"));
    await writeFile(path.join(home, "logs/conveyor.log"), `${JSON.stringify({ time: "t", level: "error", message: "push failed with hook-secret-from-file and ghp_abcdefghijklmnopqrstuvwxyz0123456789", item: "app:1" })}\n`);
    const output = path.join(root, "bundle.tar.gz");
    const out: string[] = [];
    const code = await runCli(["diagnostics", "export", "--home", home, "--output", output], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Review it before sharing; it may contain:");
    expect(out.join("\n")).toContain("private issue content");

    const extracted = path.join(root, "x");
    await mkdir(extracted);
    Bun.spawnSync(["tar", "-C", extracted, "-xzf", output]);
    const [bundle] = await readdir(extracted);
    const files = (await readdir(path.join(extracted, bundle!), { recursive: true })).filter((file) => file.includes("."));
    expect(files.sort()).toEqual(["README.txt", "config.yaml", "doctor.json", "logs/conveyor.log", "manifest.json", "status.json", "version.json"]);
    for (const file of files) {
      const text = await readFile(path.join(extracted, bundle!, file), "utf8");
      expect(text).not.toContain("hook-secret-from-file");
      expect(text).not.toContain("p".repeat(40));
      expect(text).not.toContain("ghp_abcdefghij");
    }
    const manifest = JSON.parse(await readFile(path.join(extracted, bundle!, "manifest.json"), "utf8")) as { files: Array<{ file: string; mayContain: string[] }>; excluded: string[] };
    expect(manifest.excluded.join(" ")).toContain("the database");
    expect(manifest.files.find((entry) => entry.file === "config.yaml")?.mayContain.join(" ")).toContain("repository details");
    expect(await readFile(path.join(extracted, bundle!, "config.yaml"), "utf8")).toContain("webhookSecret: <redacted>");
  }, 20_000);
});

describe("webhook delivery retention", () => {
  const WEEK = 7 * DAY;
  async function deliveries() {
    const { root, database, store, artifacts } = await world();
    for (const [id, days] of [["old-1", 30], ["old-2", 8], ["new-1", 6], ["new-2", 0.5]] as const) {
      store.recordSourceEvent({ source: "github", deliveryId: id, eventType: "issues", payload: { id } });
      store.sqlite().query("UPDATE source_events SET received_at = ? WHERE delivery_id = ?").run(daysAgo(days), id);
    }
    return { root, database, store, artifacts };
  }

  test("deletes deliveries past the retention, keeps newer ones and reports the count", async () => {
    const { store, artifacts } = await deliveries();
    const report = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, webhookDeliveriesMs: WEEK, now: NOW });
    expect(report.webhookDeliveries).toEqual({ deliveries: 2 });
    expect(store.hasSourceEvent("github", "old-1")).toBe(false);
    expect(store.hasSourceEvent("github", "old-2")).toBe(false);
    expect(store.hasSourceEvent("github", "new-1")).toBe(true);
    expect(store.hasSourceEvent("github", "new-2")).toBe(true);
  });

  test("a dry run reports the count and deletes nothing", async () => {
    const { store, artifacts } = await deliveries();
    const report = await applyRetention({ store, artifacts, policy: { runHistoryMs: null, artifactsMs: null }, webhookDeliveriesMs: WEEK, now: NOW, dryRun: true });
    expect(report.webhookDeliveries).toEqual({ deliveries: 2 });
    expect(store.hasSourceEvent("github", "old-1")).toBe(true);
    expect(store.hasSourceEvent("github", "old-2")).toBe(true);
  });

  test("deletes more rows than one batch over several statements", async () => {
    const { store } = await deliveries();
    for (let index = 0; index < 25; index += 1) {
      store.recordSourceEvent({ source: "github", deliveryId: `bulk-${index}`, eventType: "issues", payload: {} });
      store.sqlite().query("UPDATE source_events SET received_at = ? WHERE delivery_id = ?").run(daysAgo(40), `bulk-${index}`);
    }
    const statements: string[] = [];
    const sqlite = store.sqlite();
    const query = sqlite.query.bind(sqlite);
    sqlite.query = ((sql: string) => { if (sql.startsWith("DELETE FROM source_events")) statements.push(sql); return query(sql); }) as typeof sqlite.query;
    const deleted = store.pruneSourceEventsBatch(daysAgo(7), 10) + store.pruneSourceEventsBatch(daysAgo(7), 10) + store.pruneSourceEventsBatch(daysAgo(7), 10);
    expect(deleted).toBe(27);
    expect(statements.length).toBe(3);
    expect(store.hasSourceEvent("github", "new-1")).toBe(true);
  });

  test("conveyor cleanup prunes with the 7d default and prints the counts", async () => {
    const { root, store } = await deliveries();
    store.close();
    const home = path.join(root, "home");
    await mkdir(path.join(home, "config"), { recursive: true });
    await writeFile(path.join(home, "config/conveyor.yaml"), [
      "settings:", `  database: ${path.join(root, "state/conveyor.sqlite")}`, `  artifacts: ${path.join(root, "artifacts")}`,
      "providers: !include builtin:providers.yaml", "",
    ].join("\n"));
    const run = async (...args: string[]) => {
      const out: string[] = [];
      expect(await runCli(["cleanup", "--home", home, ...args], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false })).toBe(0);
      return out.join("\n");
    };
    expect(await run("--dry-run")).toContain("Would delete 2 stored webhook deliveries past the webhook retention.");
    expect(await run()).toContain("Deleted 2 stored webhook deliveries past the webhook retention.");
    const reopened = await ConveyorStore.open(path.join(root, "state/conveyor.sqlite"));
    expect(reopened.hasSourceEvent("github", "old-1")).toBe(false);
    expect(reopened.hasSourceEvent("github", "new-1")).toBe(true);
    reopened.close();
  });
});

describe("webhook delivery retention batches", () => {
  const WEEK = 7 * DAY;
  const policy = { runHistoryMs: null, artifactsMs: null };
  const changed = (number: number, pullRequest = false) => ({ type: "itemSource.itemChanged" as const, payload: { repository: "o/app", number, action: "edited", pullRequest, item: null, actors: null } });
  const record = (store: ConveyorStore, id: string, number: number | null, ago: number) => {
    store.recordSourceEvent({ source: "github", deliveryId: id, eventType: "issues", payload: {}, ...(number === null ? {} : { repositoryId: "app", observations: [changed(number)] }) });
    store.sqlite().query("UPDATE source_events SET received_at = ? WHERE delivery_id = ?").run(new Date(NOW.getTime() - ago).toISOString(), id);
  };
  const bulk = (store: ConveyorStore, count: number, prefix: string, ago: number, number: number | null = null) => {
    const insert = store.sqlite().query("INSERT INTO source_events(source, delivery_id, event_type, payload_json, received_at, repository_id, item_number) VALUES ('github', ?, 'issues', '{}', ?, ?, ?)");
    store.sqlite().transaction(() => { for (let index = 0; index < count; index += 1) insert.run(`${prefix}-${index}`, new Date(NOW.getTime() - ago).toISOString(), number === null ? null : "app", number); })();
  };
  const count = (reader: Database) => (reader.query("SELECT COUNT(*) AS n FROM source_events").get() as { n: number }).n;
  const reader = (database: string) => new Database(database, { readonly: true });
  /** Records each delete's row count; `afterFirst` queues a macrotask (like a request arriving) the moment the first batch has run. */
  const spyDeletes = (store: ConveyorStore, afterFirst?: () => void) => {
    const changes: number[] = [];
    const sqlite = store.sqlite();
    const query = sqlite.query.bind(sqlite);
    sqlite.query = ((sql: string) => {
      const statement = query(sql);
      if (!sql.startsWith("DELETE FROM source_events")) return statement;
      return new Proxy(statement, { get: (target, key) => key === "run" ? (...args: never[]) => { const result = (target.run as (...a: never[]) => { changes: number })(...args); changes.push(result.changes); if (changes.length === 1 && afterFirst) setTimeout(afterFirst, 0); return result; } : (target as never)[key] });
    }) as typeof sqlite.query;
    return changes;
  };
  const run = (store: ConveyorStore, artifacts: string, extra: { webhookDeliveriesMs?: number; dryRun?: boolean } = {}) => applyRetention({ store, artifacts, policy, webhookDeliveriesMs: WEEK, now: NOW, ...extra });

  async function cli(root: string, retention: string, ...args: string[]) {
    const home = path.join(root, "home");
    await mkdir(path.join(home, "config"), { recursive: true });
    await writeFile(path.join(home, "config/conveyor.yaml"), ["settings:", `  database: ${path.join(root, "state/conveyor.sqlite")}`, `  artifacts: ${path.join(root, "artifacts")}`, ...(retention ? ["  retention:", `    webhookDeliveries: ${retention}`] : []), "providers: !include builtin:providers.yaml", ""].join("\n"));
    const out: string[] = [];
    expect(await runCli(["cleanup", "--home", home, ...args], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false })).toBe(0);
    return out.join("\n");
  }

  test("AC-1.1 deliveries of finished items past 7 days are deleted, newer ones kept, CLI text unchanged", async () => {
    const { root, store, artifacts } = await world();
    record(store, "fin-old", 1, 8 * DAY);
    record(store, "done-old", 2, 8 * DAY);
    record(store, "fin-new", 1, 6 * DAY);
    const report = await run(store, artifacts);
    expect(report.webhookDeliveries).toEqual({ deliveries: 2 });
    expect(store.hasSourceEvent("github", "fin-old")).toBe(false);
    expect(store.hasSourceEvent("github", "done-old")).toBe(false);
    expect(store.hasSourceEvent("github", "fin-new")).toBe(true);
    record(store, "cli-old", 1, 9 * DAY);
    record(store, "cli-old-2", 2, 9 * DAY);
    store.close();
    expect(await cli(root, "")).toContain("Deleted 2 stored webhook deliveries past the webhook retention.");
  });

  test("AC-1.2 evidence an open item, open pull request or open question needs is kept; unassociated rows expire", async () => {
    const { store, artifacts } = await world();
    store.upsertIssue({ id: "pr", repositoryId: "app", sourceNumber: 4, sourceUrl: "u/4", title: "pr", body: "", sourceState: "closed", sourceStateReason: null, labels: [], sourceUpdatedAt: daysAgo(100) });
    store.setIssueProjection("pr", { stage: "review", state: "done", warning: null });
    store.activateEnrollment("pr");
    store.upsertPullRequest({ issueId: "pr", id: "pr-1", number: 40, url: "u/pull/40", state: "open" });
    store.upsertIssue({ id: "asking", repositoryId: "app", sourceNumber: 5, sourceUrl: "u/5", title: "asking", body: "", sourceState: "open", sourceStateReason: null, labels: [], sourceUpdatedAt: daysAgo(100) });
    store.setIssueProjection("asking", { stage: "review", state: "done", warning: null });
    store.openQuestion({ issueId: "asking", runId: null, prompt: "?", reason: "r", options: [] });
    for (const [id, number] of [["closed", 1], ["parked", 3], ["pr", 4], ["asking", 5], ["orphan", null]] as const) record(store, id, number, 30 * DAY);
    const before = JSON.stringify(store.sqlite().query("SELECT delivery_id FROM source_events ORDER BY id").all());
    expect((await run(store, artifacts, { dryRun: true })).webhookDeliveries).toEqual({ deliveries: 2 });
    expect(JSON.stringify(store.sqlite().query("SELECT delivery_id FROM source_events ORDER BY id").all())).toBe(before);
    expect((await run(store, artifacts)).webhookDeliveries).toEqual({ deliveries: 2 });
    for (const kept of ["parked", "pr", "asking"]) expect(store.hasSourceEvent("github", kept)).toBe(true);
    for (const gone of ["closed", "orphan"]) expect(store.hasSourceEvent("github", gone)).toBe(false);
    store.close();
  });

  test("a delivery about a change request is not tied to an item and expires by age", async () => {
    const { store, artifacts } = await world();
    store.recordSourceEvent({ source: "github", deliveryId: "pr-delivery", eventType: "pull_request", payload: {}, repositoryId: "app", observations: [changed(3, true)] });
    store.sqlite().query("UPDATE source_events SET received_at = ?").run(daysAgo(30));
    expect((await run(store, artifacts)).webhookDeliveries).toEqual({ deliveries: 1 });
    store.close();
  });

  test("AC-2.1 a configured longer period keeps deliveries inside it and deletes older ones", async () => {
    const { root, store, artifacts } = await world();
    record(store, "d10", 1, 10 * DAY); record(store, "d13", 1, 13 * DAY); record(store, "d15", 1, 15 * DAY);
    expect((await run(store, artifacts, { webhookDeliveriesMs: 14 * DAY })).webhookDeliveries).toEqual({ deliveries: 1 });
    expect(["d10", "d13", "d15"].map((id) => store.hasSourceEvent("github", id))).toEqual([true, true, false]);
    expect((await run(store, artifacts)).webhookDeliveries).toEqual({ deliveries: 2 });
    record(store, "c10", 1, 10 * DAY); record(store, "c15", 1, 15 * DAY);
    store.close();
    expect(await cli(root, "14d")).toContain("Deleted 1 stored webhook delivery past the webhook retention.");
  });

  test("AC-2.2 the 24 hour minimum keeps a delivery just inside it", async () => {
    const { store, artifacts } = await world();
    record(store, "edge-in", 1, DAY - 60_000); record(store, "edge-out", 1, DAY + 3_600_000);
    expect((await run(store, artifacts, { webhookDeliveriesMs: DAY })).webhookDeliveries).toEqual({ deliveries: 1 });
    expect([store.hasSourceEvent("github", "edge-in"), store.hasSourceEvent("github", "edge-out")]).toEqual([true, false]);
    store.close();
  });

  test("AC-3.1 a delivery inside the redelivery window is recognized after cleanup, even with a period below 24h", async () => {
    const { store, artifacts } = await world();
    record(store, "in-window", 1, 23 * 3_600_000); record(store, "ancient", 1, 30 * DAY);
    for (const period of [WEEK, 3_600_000]) {
      await run(store, artifacts, { webhookDeliveriesMs: period });
      expect(store.hasSourceEvent("github", "in-window")).toBe(true);
      expect(store.recordSourceEvent({ source: "github", deliveryId: "in-window", eventType: "issues", payload: {} })).toBe(false);
    }
    expect(store.hasSourceEvent("github", "ancient")).toBe(false);
    expect(store.events().read({ type: "webhook.received" }).filter((event) => (event.payload as { deliveryId: string }).deliveryId === "in-window")).toHaveLength(1);
    store.close();
  });

  test("AC-3.2 a delivery inside the window survives a pass of several batches", async () => {
    const { store, artifacts } = await world();
    bulk(store, 2500, "bulk", 40 * DAY);
    record(store, "window", 1, 2 * 3_600_000);
    expect((await run(store, artifacts)).webhookDeliveries).toEqual({ deliveries: 2500 });
    expect(store.hasSourceEvent("github", "window")).toBe(true);
    expect(store.recordSourceEvent({ source: "github", deliveryId: "window", eventType: "issues", payload: {} })).toBe(false);
    store.close();
  });

  test("AC-4.1 no transaction deletes more than 1,000 rows and each batch is committed before the next", async () => {
    const { database, store, artifacts } = await world();
    bulk(store, 2500, "bulk", 40 * DAY); bulk(store, 3, "fresh", DAY);
    const seen = spyDeletes(store);
    const second = reader(database);
    const counts = [count(second)];
    let done = false;
    const poll = () => { if (done) return; const now = count(second); if (now !== counts[counts.length - 1]) counts.push(now); setTimeout(poll, 0); };
    setTimeout(poll, 0);
    const report = await run(store, artifacts);
    done = true;
    if (count(second) !== counts[counts.length - 1]) counts.push(count(second));
    expect(report.webhookDeliveries).toEqual({ deliveries: 2500 });
    expect(seen.every((changes) => changes <= 1000)).toBe(true);
    expect(counts).toEqual([2503, 1503, 503, 3]);
    second.close(); store.close();
  });

  test("AC-4.1 the 1,000 boundary: 1000 rows take one batch, 1001 take two", async () => {
    for (const [rows, batches] of [[1000, [1000]], [1001, [1000, 1]]] as const) {
      const { store, artifacts } = await world();
      bulk(store, rows, "bulk", 40 * DAY);
      const seen = spyDeletes(store);
      expect((await run(store, artifacts)).webhookDeliveries).toEqual({ deliveries: rows });
      expect(seen.filter((changes) => changes > 0)).toEqual([...batches]);
      store.close();
    }
  });

  test("AC-4.2 report keys and dry-run text are unchanged", async () => {
    const { root, store, artifacts } = await world();
    record(store, "old", 1, 30 * DAY);
    expect(Object.keys(await run(store, artifacts, { dryRun: true })).sort()).toEqual(["artifacts", "contextHistory", "dryRun", "eventLog", "githubMirror", "homes", "runHistory", "webhookDeliveries"]);
    store.close();
    expect(await cli(root, "", "--dry-run")).toContain("Would delete 1 stored webhook delivery past the webhook retention.");
  });

  test("AC-5.1 a queued task runs after the first batch commits and before the second deletes", async () => {
    const { database, store, artifacts } = await world();
    bulk(store, 2500, "bulk", 40 * DAY);
    const second = reader(database);
    let resolveTask!: (value: { remaining: number; deletes: number }) => void;
    const task = new Promise<{ remaining: number; deletes: number }>((resolve) => { resolveTask = resolve; });
    const seen: number[] = spyDeletes(store, () => resolveTask({ remaining: count(second), deletes: seen.length }));
    expect((await run(store, artifacts)).webhookDeliveries).toEqual({ deliveries: 2500 });
    expect(await task).toEqual({ remaining: 1500, deletes: 1 });
    second.close(); store.close();
  });

  test("AC-6.1 a pass interrupted between batches leaves whole batches and the next run finishes", async () => {
    const { database, store, artifacts } = await world();
    bulk(store, 2500, "bulk", 40 * DAY); bulk(store, 5, "fresh", DAY);
    spyDeletes(store, () => store.close());
    await run(store, artifacts).catch(() => null);
    const second = reader(database);
    expect(count(second)).toBe(1505);
    second.close();
    const reopened = await ConveyorStore.open(database);
    expect((await run(reopened, artifacts)).webhookDeliveries).toEqual({ deliveries: 1500 });
    expect(reopened.sqlite().query("SELECT delivery_id FROM source_events WHERE delivery_id NOT LIKE 'fresh-%'").all()).toEqual([]);
    expect((await run(reopened, artifacts)).webhookDeliveries).toEqual({ deliveries: 0 });
    reopened.close();
  });

  test("AC-6.2 rows whose item reopened between batches are not deleted and the report counts only real deletions", async () => {
    const { database, store, artifacts } = await world();
    bulk(store, 1500, "item", 40 * DAY, 1); bulk(store, 1500, "plain", 40 * DAY);
    spyDeletes(store, () => {
      store.sqlite().query("UPDATE issues SET source_state = 'open', projected_state = 'executing' WHERE id = 'closed'").run();
      store.recordSourceEvent({ source: "github", deliveryId: "late", eventType: "issues", payload: {} });
    });
    const second = reader(database);
    const before = count(second);
    const report = await run(store, artifacts);
    const survivors = (store.sqlite().query("SELECT COUNT(*) AS n FROM source_events WHERE delivery_id LIKE 'item-%'").get() as { n: number }).n;
    expect(survivors).toBeGreaterThanOrEqual(500);
    expect(report.webhookDeliveries.deliveries).toBe(before + 1 - count(second));
    expect(report.webhookDeliveries.deliveries).toBe(3000 - survivors);
    expect(store.hasSourceEvent("github", "late")).toBe(true);
    second.close(); store.close();
  });

  test("AC-7.1 a dry run leaves every delivery in place and reports what a pass would delete", async () => {
    const { root, database, store, artifacts } = await world();
    bulk(store, 2500, "bulk", 40 * DAY); record(store, "fin", 1, 30 * DAY); record(store, "open", 3, 30 * DAY); record(store, "fresh", 1, DAY / 2);
    const snapshot = JSON.stringify(store.sqlite().query("SELECT delivery_id FROM source_events ORDER BY id").all());
    const seen = spyDeletes(store);
    const report = await run(store, artifacts, { dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.webhookDeliveries).toEqual({ deliveries: 2501 });
    expect(seen).toEqual([]);
    expect(JSON.stringify(store.sqlite().query("SELECT delivery_id FROM source_events ORDER BY id").all())).toBe(snapshot);
    store.close();
    expect(await cli(root, "", "--dry-run")).toContain("Would delete 2501 stored webhook deliveries past the webhook retention.");
    const after = reader(database);
    expect(JSON.stringify(after.query("SELECT delivery_id FROM source_events ORDER BY id").all())).toBe(snapshot);
    after.close();
  });
});
