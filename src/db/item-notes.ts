// An item's notes: short claims agents leave for the agents that work on it later. Conveyor owns them:
// agents add through the note tool only, nothing is edited or dropped, and a gate never reads them.

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { eventLog } from "./event-log";

export const NOTE_KINDS = ["decision", "dead-end", "watch-out"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

/** How many notes one item holds. */
export const NOTE_LIMIT = 30;

export interface ItemNote {
  id: string;
  kind: NoteKind;
  text: string;
  paths: string[];
  author: string;
  stage: string;
  runId: string;
  createdAt: string;
}

export type NoteAdd =
  | { status: "added"; note: ItemNote }
  | { status: "existing"; note: ItemNote }
  | { status: "full" };

interface Row { id: string; kind: string; text: string; paths_json: string; author: string; stage: string; run_id: string; created_at: string }

const COLUMNS = "id, kind, text, paths_json, author, stage, run_id, created_at";

const toNote = (row: Row): ItemNote => ({
  id: row.id,
  kind: row.kind as NoteKind,
  text: row.text,
  paths: JSON.parse(row.paths_json) as string[],
  author: row.author,
  stage: row.stage,
  runId: row.run_id,
  createdAt: row.created_at,
});

export class ItemNotes {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** The item's notes, oldest first (insertion order breaks ties between equal times). */
  list(issueId: string): ItemNote[] {
    return (this.#db.query(`SELECT ${COLUMNS} FROM item_notes WHERE issue_id = ? ORDER BY seq`).all(issueId) as Row[]).map(toNote);
  }

  count(issueId: string): number {
    return (this.#db.query("SELECT COUNT(*) AS n FROM item_notes WHERE issue_id = ?").get(issueId) as { n: number }).n;
  }

  /**
   * Stores a note unless the item already has one with the same kind and text (that note is returned and
   * nothing changes) or already holds the limit. An added note records its event in the same transaction.
   */
  add(issueId: string, input: Omit<ItemNote, "id" | "createdAt">, at: string): NoteAdd {
    return this.#db.transaction((): NoteAdd => {
      const existing = this.#db.query(`SELECT ${COLUMNS} FROM item_notes WHERE issue_id = ? AND kind = ? AND text = ?`)
        .get(issueId, input.kind, input.text) as Row | null;
      if (existing) return { status: "existing", note: toNote(existing) };
      if (this.count(issueId) >= NOTE_LIMIT) return { status: "full" };
      const note: ItemNote = { ...input, id: randomUUID(), createdAt: at };
      this.#db
        .query(`INSERT INTO item_notes(id, issue_id, kind, text, paths_json, author, stage, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(note.id, issueId, note.kind, note.text, JSON.stringify(note.paths), note.author, note.stage, note.runId, note.createdAt);
      eventLog(this.#db).append("item.noteAdded", { noteId: note.id, kind: note.kind, stage: note.stage }, { issueId });
      return { status: "added", note };
    })();
  }
}
