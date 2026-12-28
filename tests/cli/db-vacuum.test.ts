import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { EXIT } from "../../src/cli/args";
import { runCli } from "../../src/cli/main";
import { renderCliDocs } from "../../scripts/generate-cli-docs";
import { ConveyorStore, LATEST_SCHEMA_VERSION } from "../../src/db/store";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function initialisedHome(): Promise<string> {
  const root = await shortTemporaryDirectory("conveyor-vac-", { socketPath: "home/run/control.sock" });
  directories.push(root);
  const home = path.join(root, "home");
  await writeFile(path.join(root, "password"), "correct horse battery\n");
  const result = await cli("init", "--home", home, "--admin-username", "admin", "--admin-password-file", path.join(root, "password"));
  expect(result.code).toBe(EXIT.ok);
  return home;
}

const dbFile = (home: string) => path.join(home, "state/conveyor.sqlite");
const hash = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
const issue = (number: number, extra = "") => ({ id: `i${number}`, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: `Title ${number}`, body: `Body ${number}${extra}`, sourceState: "open" as const, labels: [`l${number}`], sourceUpdatedAt: "2020-01-01T00:00:00.000Z" });

/** Fills a table with large payloads and drops it, leaving many free pages in the main file. */
async function withFreePages(home: string, setup?: (store: ConveyorStore) => void): Promise<void> {
  const store = await ConveyorStore.open(dbFile(home), { migrateExisting: false });
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "h" });
  setup?.(store);
  store.sqlite().exec("CREATE TABLE ballast(payload BLOB)");
  const insert = store.sqlite().query("INSERT INTO ballast VALUES (zeroblob(65536))");
  for (let index = 0; index < 100; index += 1) insert.run();
  store.sqlite().exec("DROP TABLE ballast; PRAGMA wal_checkpoint(TRUNCATE)");
  store.close();
}

function freelist(home: string): number {
  const raw = new Database(dbFile(home), { readonly: true });
  try {
    return (raw.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
  } finally {
    raw.close();
  }
}

async function liveServe(home: string): Promise<{ kill: () => Promise<void> }> {
  const run = path.join(home, "run");
  const owner = Bun.spawn([process.execPath, "-e", `const { claimPidFile } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/cli/process-lock.ts"))}); await claimPidFile(${JSON.stringify(run)}); console.log("claimed"); setInterval(() => {}, 1000); await new Promise(() => {});`, "serve"], { stdout: "pipe" });
  expect(new TextDecoder().decode((await owner.stdout.getReader().read()).value)).toContain("claimed");
  return { kill: async () => { owner.kill("SIGKILL"); await owner.exited; } };
}

describe("conveyor db vacuum", () => {
  test("AC-1.1 AC-3.1 shrinks a stopped home's database, reports sizes and passes integrity checks", async () => {
    const home = await initialisedHome();
    await withFreePages(home);
    const before = (await stat(dbFile(home))).size;
    expect(freelist(home)).toBeGreaterThan(500);
    const result = await cli("db", "vacuum", "--home", home);
    expect(result.code).toBe(EXIT.ok);
    const after = (await stat(dbFile(home))).size;
    expect(after).toBeLessThan(before / 2);
    expect(freelist(home)).toBe(0);
    expect(result.out).toContain("Compacted");
    const json = await cli("db", "vacuum", "--home", home, "--json");
    expect(JSON.parse(json.out)).toMatchObject({ bytesBefore: after, bytesAfter: after, integrity: "ok" });
    const raw = new Database(dbFile(home), { readonly: true });
    expect(raw.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    raw.close();
    const store = await ConveyorStore.open(dbFile(home), { migrateExisting: false });
    expect(store.pragma("journal_mode")).toEqual([{ journal_mode: "wal" }]);
    store.close();
  });

  test("AC-1.3 prunes nothing and leaves the artifacts alone", async () => {
    const home = await initialisedHome();
    await mkdir(path.join(home, "artifacts/old"), { recursive: true });
    await writeFile(path.join(home, "artifacts/old/file"), "x");
    await withFreePages(home, (store) => {
      store.upsertIssue(issue(1));
      store.sqlite().query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES ('r', 'i1', 's', 1, 'producer', 'succeeded', 'h', '2015-01-01T00:00:00.000Z', '2015-01-01T00:05:00.000Z')").run();
    });
    const counts = () => {
      const raw = new Database(dbFile(home), { readonly: true });
      try {
        const tables = (raw.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((row) => row.name);
        return Object.fromEntries(tables.map((name) => [name, (raw.query(`SELECT COUNT(*) AS count FROM "${name}"`).get() as { count: number }).count]));
      } finally {
        raw.close();
      }
    };
    const before = counts();
    expect((await cli("db", "vacuum", "--home", home)).code).toBe(EXIT.ok);
    expect(counts()).toEqual(before);
    expect(await readFile(path.join(home, "artifacts/old/file"), "utf8")).toBe("x");
  });

  test("AC-1.4 reports a missing database without creating it, and refuses an unmigrated schema", async () => {
    const home = await initialisedHome();
    await rm(dbFile(home));
    await rm(`${dbFile(home)}-wal`, { force: true });
    await rm(`${dbFile(home)}-shm`, { force: true });
    const missing = await cli("db", "vacuum", "--home", home);
    expect(missing.code).toBe(EXIT.failure);
    expect(missing.err).toContain("does not exist");
    expect(await Bun.file(dbFile(home)).exists()).toBe(false);

    const other = await initialisedHome();
    const raw = new Database(dbFile(other));
    raw.exec(`DELETE FROM schema_migrations WHERE version = ${LATEST_SCHEMA_VERSION}`);
    const rows = raw.query("SELECT * FROM schema_migrations ORDER BY version").all();
    raw.close();
    const old = await cli("db", "vacuum", "--home", other);
    expect(old.code).toBe(EXIT.failure);
    expect(old.err).toContain("not migrated");
    const again = new Database(dbFile(other), { readonly: true });
    expect(again.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(rows);
    again.close();
  });

  test("AC-2.1 keeps stored items and accounts readable", async () => {
    const home = await initialisedHome();
    await withFreePages(home, (store) => {
      for (let number = 1; number <= 20; number += 1) store.upsertIssue(issue(number, "x".repeat(number * 100)));
    });
    let store = await ConveyorStore.open(dbFile(home), { migrateExisting: false });
    const snapshot = store.listIssues();
    const version = store.schemaVersion();
    store.close();
    expect(snapshot).toHaveLength(20);
    expect((await cli("db", "vacuum", "--home", home)).code).toBe(EXIT.ok);
    store = await ConveyorStore.open(dbFile(home), { migrateExisting: false });
    expect(store.listIssues()).toEqual(snapshot);
    for (const stored of snapshot) expect(store.getIssue(stored.id)).toEqual(stored);
    expect(store.dashboardAccountByUsername("admin")?.passwordHash).toBeTruthy();
    expect(store.schemaVersion()).toBe(version);
    store.close();
  });

  test("AC-2.2 keeps an item that was committed but not yet checkpointed", async () => {
    const home = await initialisedHome();
    const store = await ConveyorStore.open(dbFile(home), { migrateExisting: false });
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "repository", configHash: "h" });
    store.upsertIssue(issue(7));
    store.close();
    expect((await cli("db", "vacuum", "--home", home)).code).toBe(EXIT.ok);
    const reopened = await ConveyorStore.open(dbFile(home), { migrateExisting: false });
    expect(reopened.getIssue("i7")?.title).toBe("Title 7");
    reopened.close();
    const raw = new Database(dbFile(home), { readonly: true });
    expect(raw.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    raw.close();
  });

  test("AC-3.2 fails clearly on a corrupt or non-SQLite database and leaves the file alone", async () => {
    const home = await initialisedHome();
    await writeFile(dbFile(home), "not a database");
    await rm(`${dbFile(home)}-wal`, { force: true });
    await rm(`${dbFile(home)}-shm`, { force: true });
    const result = await cli("db", "vacuum", "--home", home);
    expect(result.code).toBe(EXIT.failure);
    expect(result.err).toContain("not a database");
    expect(result.err).toContain("backup");
    expect(result.out).not.toContain("Compacted");
    expect(await readFile(dbFile(home), "utf8")).toBe("not a database");

    const damaged = await initialisedHome();
    await withFreePages(damaged);
    const bytes = new Uint8Array(await readFile(dbFile(damaged)));
    const store = await ConveyorStore.open(dbFile(damaged), { migrateExisting: false });
    store.close();
    bytes.fill(0xff, 20_000, 40_000);
    await writeFile(dbFile(damaged), bytes);
    await rm(`${dbFile(damaged)}-wal`, { force: true });
    await rm(`${dbFile(damaged)}-shm`, { force: true });
    const before = await hash(dbFile(damaged));
    const second = await cli("db", "vacuum", "--home", damaged);
    expect(second.code).toBe(EXIT.failure);
    expect(second.err).toContain("backup");
    expect(second.out).not.toContain("Compacted");
    expect(await hash(dbFile(damaged))).toBe(before);
  });

  test("AC-4.1 refuses while a live serve process holds the home, touching nothing", async () => {
    const home = await initialisedHome();
    await withFreePages(home);
    const before = { stat: await stat(dbFile(home)), hash: await hash(dbFile(home)) };
    const owner = await liveServe(home);
    try {
      const result = await cli("db", "vacuum", "--home", home);
      expect(result.code).toBe(EXIT.rejected);
      expect(result.err).toContain("must be stopped");
      expect(result.err).toContain("conveyor service stop");
      const json = await cli("db", "vacuum", "--home", home, "--json");
      expect(json.code).toBe(EXIT.rejected);
    } finally {
      await owner.kill();
    }
    const after = await stat(dbFile(home));
    expect(after.size).toBe(before.stat.size);
    expect(after.mtimeMs).toBe(before.stat.mtimeMs);
    expect(await hash(dbFile(home))).toBe(before.hash);
  });

  test("AC-4.2 refuses a service answering on its control socket", async () => {
    const home = await initialisedHome();
    await withFreePages(home);
    const before = await hash(dbFile(home));
    await mkdir(path.join(home, "run"), { recursive: true });
    const server = Bun.serve({ unix: path.join(home, "run/control.sock"), fetch: () => Response.json({ ready: true }) });
    try {
      const result = await cli("db", "vacuum", "--home", home);
      expect(result.code).toBe(EXIT.rejected);
      expect(result.err).toContain("must be stopped");
    } finally {
      await server.stop(true);
    }
    expect(await hash(dbFile(home))).toBe(before);
  });

  test("AC-4.3 a stale or reused pid does not block compaction", async () => {
    const home = await initialisedHome();
    await withFreePages(home);
    const gone = Bun.spawn([process.execPath, "-e", "0"]);
    await gone.exited;
    await mkdir(path.join(home, "run"), { recursive: true });
    await writeFile(path.join(home, "run/conveyor.pid"), `${gone.pid}\n`);
    const before = (await stat(dbFile(home))).size;
    expect((await cli("db", "vacuum", "--home", home)).code).toBe(EXIT.ok);
    const mid = (await stat(dbFile(home))).size;
    expect(mid).toBeLessThan(before);

    await withFreePages(home);
    const grown = (await stat(dbFile(home))).size;
    expect(grown).toBeGreaterThan(mid);
    await writeFile(path.join(home, "run/conveyor.pid"), `${process.pid}\n`);
    expect((await cli("db", "vacuum", "--home", home)).code).toBe(EXIT.ok);
    expect((await stat(dbFile(home))).size).toBeLessThan(grown);
    expect(freelist(home)).toBe(0);
  });

  test("AC-4.4 fails without changing the file while another connection holds the database", async () => {
    const home = await initialisedHome();
    await withFreePages(home);
    const before = await hash(dbFile(home));
    const other = new Database(dbFile(home));
    other.exec("BEGIN IMMEDIATE");
    // The second connection keeps the lock for the whole call; how long SQLite waits for it is its own business.
    const result = await cli("db", "vacuum", "--home", home);
    expect(result.code).toBe(EXIT.failure);
    expect(result.err).toContain("in use");
    other.exec("ROLLBACK");
    other.close();
    expect(await hash(dbFile(home))).toBe(before);
    expect((await cli("db", "vacuum", "--home", home)).code).toBe(EXIT.ok);
  });

  test("AC-4.5 opening the store and cleanup never compact", async () => {
    const home = await initialisedHome();
    await withFreePages(home);
    const size = (await stat(dbFile(home))).size;
    const free = freelist(home);
    (await ConveyorStore.open(dbFile(home), { migrateExisting: false })).close();
    expect((await cli("cleanup", "--home", home)).code).toBe(EXIT.ok);
    expect((await stat(dbFile(home))).size).toBeGreaterThanOrEqual(size);
    expect(freelist(home)).toBeGreaterThanOrEqual(free);
  });

  test("AC-5.2 is listed in help and the generated docs", async () => {
    expect((await cli("--help")).out).toContain("db vacuum");
    const help = await cli("db", "vacuum", "--help");
    expect(help.out).toContain("Usage: conveyor db vacuum");
    expect(help.out).toContain("stopped");
    expect(help.out).toContain("free disk space");
    expect(renderCliDocs()).toContain("### `conveyor db vacuum");
  });
});
