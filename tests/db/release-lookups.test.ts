import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { applyMigrationSql, migrations } from "../../src/db/migrations";
import { ReleaseLookups } from "../../src/db/release-lookups";

const columns = (db: Database) =>
  (db.query("SELECT name FROM pragma_table_info('release_lookups')").all() as Array<{ name: string }>).map((column) => column.name);

describe("release lookups", () => {
  test("AC-6.2: when the upstream answered and when the lookup was made are kept apart, and all else round-trips", () => {
    const db = new Database(":memory:");
    for (const migration of migrations) applyMigrationSql(db, migration);
    const input = {
      runId: "run-1", source: { kind: "github", repository: "owner/my-app" }, sourceName: "owner/my-app",
      options: { includePrereleases: true, count: 2 }, fetchedAt: "2026-12-20T08:00:00.000Z", recordedAt: "2026-12-21T12:00:00.000Z",
      versions: [{ tag: "v1", commitSha: "c".repeat(40), url: "https://example.com/v1", publishedAt: "2026-12-01T00:00:00Z" }, { version: "0.9", url: "https://example.com/0.9" }],
    };
    const lookups = new ReleaseLookups(db);
    const { id } = lookups.record("i", input);
    expect(lookups.list("i")).toEqual([{ id, ...input }]);
  });

  test("AC-6.3: migration 63 adds the table to an existing database, with an index for an item's list", () => {
    const db = new Database(":memory:");
    for (const migration of migrations.filter((entry) => entry.version < 63)) applyMigrationSql(db, migration);
    expect(columns(db)).toEqual([]);
    db.exec(migrations.find((entry) => entry.version === 63)!.sql);
    expect(columns(db)).toEqual(expect.arrayContaining(["id", "issue_id", "run_id", "source_kind", "source_name", "options_json", "fetched_at", "recorded_at", "versions_json"]));
    const plan = db.query("EXPLAIN QUERY PLAN SELECT id FROM release_lookups WHERE issue_id = 'i' ORDER BY recorded_at DESC").all() as Array<{ detail: string }>;
    expect(plan.map((step) => step.detail).join()).toContain("release_lookups_item");
  });
});
