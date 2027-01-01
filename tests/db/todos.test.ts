import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ItemTodos, TODO_CLOSEOUT_NOTE } from "../../src/db/todos";
import { applyMigrationSql, migrations } from "../../src/db/migrations";

describe("todo closeout", () => {
  test("skips unfinished entries once and leaves done and skipped entries alone", () => {
    const db = new Database(":memory:");
    for (const migration of migrations) applyMigrationSql(db, migration);
    const todos = new ItemTodos(db);
    todos.set("i", [
      { id: "a", text: "A", status: "done", note: "kept" },
      { id: "b", text: "B", status: "pending" },
      { id: "c", text: "C", status: "in_progress", note: "wip" },
      { id: "d", text: "D", status: "skipped", note: "older" },
    ], "run", "2026-10-01T00:00:00Z");
    todos.closeOut("i");
    const closed = todos.get("i")!.items;
    expect(closed).toEqual([
      { id: "a", text: "A", status: "done", note: "kept" },
      { id: "b", text: "B", status: "skipped", note: TODO_CLOSEOUT_NOTE },
      { id: "c", text: "C", status: "skipped", note: TODO_CLOSEOUT_NOTE },
      { id: "d", text: "D", status: "skipped", note: "older" },
    ]);
    todos.closeOut("i");
    expect(todos.get("i")!.items).toEqual(closed);
  });

  test("the migration closes lists of items past implementation or done, once", () => {
    // Migration 17 ran on databases that existed then; its note text is fixed history.
    const MIGRATION_17_NOTE = "Closed by Conveyor when the implementation stage passed its gate.";
    const db = new Database(":memory:");
    db.exec("CREATE TABLE issues (id TEXT PRIMARY KEY, projected_stage TEXT, projected_state TEXT)");
    db.exec("CREATE TABLE item_todos (issue_id TEXT PRIMARY KEY, items_json TEXT NOT NULL, run_id TEXT, updated_at TEXT NOT NULL)");
    const open = JSON.stringify([{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "pending" }]);
    for (const [id, stage, state] of [["impl", "implementation", "active"], ["review", "review", "active"], ["done", "deploy", "done"], ["completed", "implementation", "completed"]] as [string, string, string][]) {
      db.query("INSERT INTO issues VALUES (?, ?, ?)").run(id, stage, state);
      db.query("INSERT INTO item_todos VALUES (?, ?, NULL, 'x')").run(id, open);
    }
    const sql = migrations.find((m) => m.version === 17)!.sql;
    db.exec(sql);
    const read = (id: string) => JSON.parse((db.query("SELECT items_json FROM item_todos WHERE issue_id = ?").get(id) as { items_json: string }).items_json);
    expect(read("impl")).toEqual(JSON.parse(open));
    for (const id of ["review", "done", "completed"]) {
      expect(read(id)).toEqual([{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "skipped", note: MIGRATION_17_NOTE }]);
    }
    db.exec(sql);
    expect(read("review")[1]).toEqual({ id: "b", text: "B", status: "skipped", note: MIGRATION_17_NOTE });
    expect(read("completed")[1]).toEqual({ id: "b", text: "B", status: "skipped", note: MIGRATION_17_NOTE });
  });

  test("migration 38 drops the todo list's stage and keeps the list", () => {
    const db = new Database(":memory:");
    for (const migration of migrations.filter((m) => m.version < 38)) applyMigrationSql(db, migration);
    db.exec("INSERT INTO item_todos(issue_id, items_json, run_id, stage_id, updated_at) VALUES ('i', '[{\"id\":\"a\",\"text\":\"A\",\"status\":\"pending\"}]', 'run', 'build', 'x')");
    db.exec(migrations.find((m) => m.version === 38)!.sql);
    const columns = (db.query("SELECT name FROM pragma_table_info('item_todos')").all() as Array<{ name: string }>).map((column) => column.name);
    expect(columns).not.toContain("stage_id");
    expect(new ItemTodos(db).get("i")!.items).toEqual([{ id: "a", text: "A", status: "pending" }]);
  });
});

describe("todo rounds", () => {
  test("a list stored before the rounds table becomes the current round; starting a round archives in order and never stores an empty list", () => {
    const db = new Database(":memory:");
    for (const migration of migrations.filter((m) => m.version <= 82)) applyMigrationSql(db, migration);
    db.exec("INSERT INTO item_todos(issue_id, items_json, run_id, updated_at) VALUES ('i', '[{\"id\":\"a\",\"text\":\"A\",\"status\":\"done\"}]', 'run', 'x')");
    db.exec(migrations.find((m) => m.version === 83)!.sql);
    const todos = new ItemTodos(db);
    expect(todos.get("i")).toEqual({ items: [{ id: "a", text: "A", status: "done" }], runId: "run", updatedAt: "x" });
    expect(todos.rounds("i")).toEqual([]);
    todos.startRound("j");
    expect(todos.rounds("j")).toEqual([]);
    for (const id of ["b", "c"]) {
      todos.startRound("i");
      todos.startRound("i");
      todos.set("i", [{ id, text: id.toUpperCase(), status: "pending" }], "r2", "y");
    }
    todos.startRound("i");
    expect(todos.get("i")).toBeNull();
    expect(todos.rounds("i").map((round) => round.items.map((item) => item.id))).toEqual([["a"], ["b"], ["c"]]);
  });
});
