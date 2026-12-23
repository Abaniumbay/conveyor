// Offline compaction of the coordinator database (`conveyor db vacuum`).

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { migrations } from "./migrations";

const LATEST = Math.max(...migrations.map((migration) => migration.version));
/** How long compaction waits for another connection before it reports the database in use. */
const BUSY_TIMEOUT_MS = 2_000;

/** Why compaction did not run or did not finish; the message tells the operator what to do. */
export class CompactionError extends Error {
  override readonly name = "CompactionError";

  constructor(message: string, readonly kind: "missing" | "schema" | "busy" | "integrity") {
    super(message);
  }
}

export interface CompactionResult {
  bytesBefore: number;
  bytesAfter: number;
  integrity: "ok";
}

const RESTORE = "restore the database from your backup (conveyor rollback --restore-backup, or the copy in <home>/backups)";

function isBusy(error: unknown): boolean {
  const code = (error as { code?: string }).code ?? "";
  return code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED") || /database is locked|database table is locked/.test(String((error as Error).message));
}

function integrityProblems(database: Database): string[] {
  const rows = database.query("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
  const problems = rows.map((row) => row.integrity_check).filter((line) => line !== "ok");
  if (database.query("PRAGMA foreign_key_check").all().length > 0) problems.push("foreign key violations");
  return problems;
}

/**
 * Rewrites the database file without its free pages (a full VACUUM, transactional: the file is never
 * replaced by a partial copy) and checkpoints the write-ahead log into it. Only for a stopped service:
 * it prunes and migrates nothing, and refuses a database that is missing, at another schema, corrupt
 * or in use by another connection.
 */
export function compactDatabase(filename: string): CompactionResult {
  if (!existsSync(filename)) throw new CompactionError(`the database ${filename} does not exist; nothing to compact`, "missing");
  let database: Database;
  try {
    database = new Database(filename, { readwrite: true });
  } catch (error) {
    throw new CompactionError(`cannot open the database ${filename}: ${error instanceof Error ? error.message : String(error)}; ${RESTORE}`, "integrity");
  }
  try {
    database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    try {
      const table = database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
      const version = table ? ((database.query("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number | null }).version ?? 0) : 0;
      if (version !== LATEST) {
        throw new CompactionError(`the database schema (${version}) is not migrated to this Conveyor's (${LATEST}); this command does not migrate it. Use the conveyor that the service runs, or upgrade with conveyor upgrade`, "schema");
      }
      const before = integrityProblems(database);
      if (before.length > 0) throw new CompactionError(`the database failed its integrity check (${before.slice(0, 3).join("; ")}); it was left unchanged. ${RESTORE}`, "integrity");
      // Moves the log into the file; with another connection reading or writing it cannot finish.
      const checkpoint = database.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null;
      if (checkpoint && checkpoint.busy !== 0) throw new Error("SQLITE_BUSY: database is locked");
      const bytesBefore = statSync(filename).size;
      database.exec("VACUUM");
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const after = integrityProblems(database);
      if (after.length > 0) throw new CompactionError(`the compacted database failed its integrity check (${after.slice(0, 3).join("; ")}); ${RESTORE}`, "integrity");
      return { bytesBefore, bytesAfter: statSync(filename).size, integrity: "ok" };
    } catch (error) {
      if (error instanceof CompactionError) throw error;
      if (isBusy(error)) throw new CompactionError("the database is in use by another process; the service and every other process using it must be stopped before compaction", "busy");
      throw new CompactionError(`compaction failed: ${error instanceof Error ? error.message : String(error)}; ${RESTORE}`, "integrity");
    }
  } finally {
    database.close();
  }
}
