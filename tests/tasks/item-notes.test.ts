import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { ExecutionStore } from "../../src/db/journal";
import { EVENT_CATALOGUE } from "../../src/events/catalogue";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskDeps } from "../../src/tasks/deps";
import { dispatchTool } from "../../src/tasks/dispatch";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
const ADD = "item.addNote";
const LIST = "item.listNotes";

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-notes-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  for (const [id, number] of [["i1", 1], ["i2", 2], ["i3", 3]] as const) {
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://x/${number}`, title: id, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  }
  let issueId = "i1";
  let clock = new Date("2026-10-03T10:00:00Z");
  const call = (name: string, input: unknown, as: { runId?: string; stage?: string; agent?: string } = {}) => {
    const agent = as.agent ?? "kaveh";
    const actor = { id: agent, name: agent, title: "Agent" };
    return dispatchTool(
      { name, input, actor, grant: { runId: as.runId ?? "run-1", stageId: as.stage ?? "implementation", issueScoped: true, actor, tasks: new Set([ADD, LIST]) } },
      { registry, deps: () => ({ store, issueId, clock: () => clock }) as unknown as TaskDeps, liveHeadSha: async () => null, store },
    ) as Promise<{ note: Record<string, unknown>; notes: Array<Record<string, unknown>>; notice: string }>;
  };
  return {
    store, call,
    useItem: (id: string) => { issueId = id; },
    setClock: (iso: string) => { clock = new Date(iso); },
    notes: (id = "i1") => store.notes().list(id),
    events: () => store.events().latestSeq(),
  };
}

const note = (text: string, extra: Record<string, unknown> = {}) => ({ kind: "decision", text, ...extra });

describe("item.addNote", () => {
  test("AC-1.1 stores one note on the run's item and returns it with an id", async () => {
    const w = await world();
    const { note: returned } = await w.call(ADD, note("Use the record class, not the service, for the limit"));
    expect(returned).toMatchObject({ kind: "decision", text: "Use the record class, not the service, for the limit", paths: [] });
    expect(typeof returned.id).toBe("string");
    expect(String(returned.id).length).toBeGreaterThan(0);
    expect(w.notes()).toEqual([returned as never]);
    expect(w.notes("i2")).toEqual([]);
  });

  test("AC-2.1 stores a dead-end note", async () => {
    const w = await world();
    const { note: n } = await w.call(ADD, { kind: "dead-end", text: "Tried a view; it fails because SQLite rejects it" });
    expect(n.kind).toBe("dead-end");
    expect(w.notes().map((x) => x.kind)).toEqual(["dead-end"]);
  });

  test("AC-3.1 stores a watch-out note", async () => {
    const w = await world();
    const { note: n } = await w.call(ADD, { kind: "watch-out", text: "The purge must run after the workspace is removed" });
    expect(n.kind).toBe("watch-out");
    expect(w.notes().map((x) => x.kind)).toEqual(["watch-out"]);
  });

  test("AC-4.1 refuses another kind and stores nothing", async () => {
    const w = await world();
    const before = w.events();
    await expect(w.call(ADD, { kind: "idea", text: "x" })).rejects.toThrow();
    await expect(w.call(ADD, { kind: "Decision", text: "x" })).rejects.toThrow();
    await expect(w.call(ADD, { text: "x" })).rejects.toThrow();
    expect(w.notes()).toEqual([]);
    expect(w.events()).toBe(before);
  });

  test("AC-5.1 stores a text of exactly 500 characters whole", async () => {
    const w = await world();
    const text = "a".repeat(500);
    const { note: n } = await w.call(ADD, note(text));
    expect(n.text).toBe(text);
    expect(w.notes()[0]?.text).toBe(text);
  });

  test("AC-6.1 refuses a text of 501 characters", async () => {
    const w = await world();
    const before = w.events();
    await expect(w.call(ADD, note("a".repeat(501)))).rejects.toThrow();
    expect(w.notes()).toEqual([]);
    expect(w.events()).toBe(before);
  });

  test("AC-7.1 refuses an empty and a whitespace-only text", async () => {
    const w = await world();
    const before = w.events();
    await expect(w.call(ADD, note(""))).rejects.toThrow();
    await expect(w.call(ADD, note("  \n\t "))).rejects.toThrow();
    expect(w.notes()).toEqual([]);
    expect(w.events()).toBe(before);
  });

  test("AC-8.1 stores ten paths in the given order", async () => {
    const w = await world();
    const paths = ["src/a.ts", "docs/x.md", "src/db/migrations.ts", "b.ts", "c/d.ts", "e.ts", "f.ts", "g.ts", "h.ts", "i/j/k.ts"];
    const { note: n } = await w.call(ADD, note("x", { kind: "watch-out", paths }));
    expect(n.paths).toEqual(paths);
    expect(w.notes()[0]?.paths).toEqual(paths);
  });

  test("AC-9.1 refuses eleven paths", async () => {
    const w = await world();
    const before = w.events();
    await expect(w.call(ADD, note("x", { paths: Array.from({ length: 11 }, (_, i) => `src/f${i}.ts`) }))).rejects.toThrow();
    expect(w.notes()).toEqual([]);
    expect(w.events()).toBe(before);
  });

  test("AC-10.1 refuses an absolute path, even beside a valid one", async () => {
    const w = await world();
    await expect(w.call(ADD, note("x", { paths: ["src/ok.ts", "/etc/passwd"] }))).rejects.toThrow(/relative to the repository root/);
    expect(w.notes()).toEqual([]);
  });

  test("AC-11.1 refuses a path that resolves outside the repository", async () => {
    const w = await world();
    await expect(w.call(ADD, note("x", { paths: ["../other/file.ts"] }))).rejects.toThrow();
    await expect(w.call(ADD, note("x", { paths: ["src/../../x.ts"] }))).rejects.toThrow();
    expect(w.notes()).toEqual([]);
  });

  test("AC-12.1 refuses input that sets author, stage, run or time", async () => {
    const w = await world();
    for (const field of [{ author: "mallory" }, { stage: "review" }, { runId: "run-x" }, { run: "run-x" }, { createdAt: "2020-01-01T00:00:00Z" }, { time: "2020-01-01T00:00:00Z" }]) {
      await expect(w.call(ADD, note("x", field))).rejects.toThrow();
    }
    expect(w.notes()).toEqual([]);
  });

  test("AC-13.1 takes author, stage, run and time from the run and the clock", async () => {
    const w = await world();
    w.setClock("2026-10-03T10:00:00Z");
    const first = (await w.call(ADD, note("first"), { runId: "run-7", stage: "review", agent: "shaghayegh" })).note;
    w.setClock("2026-10-04T11:00:00Z");
    const second = (await w.call(ADD, note("second"), { runId: "run-8", stage: "implementation", agent: "kaveh" })).note;
    expect(first).toMatchObject({ author: "shaghayegh", stage: "review", runId: "run-7", createdAt: "2026-10-03T10:00:00.000Z" });
    expect(second).toMatchObject({ author: "kaveh", stage: "implementation", runId: "run-8", createdAt: "2026-10-04T11:00:00.000Z" });
    expect(w.notes()).toEqual([first, second] as never);
  });
});

async function full(w: Awaited<ReturnType<typeof world>>) {
  for (let n = 1; n <= 30; n++) await w.call(ADD, note(`n${n}`));
}

describe("limit and repeats", () => {
  test("AC-14.1 refuses the 31st note naming the limit", async () => {
    const w = await world();
    await full(w);
    await expect(w.call(ADD, note("n31"))).rejects.toThrow(/limit of 30 notes is reached/);
    expect(w.notes()).toHaveLength(30);
  });

  test("AC-15.1 and AC-33.1 a refusal at the limit changes nothing and records no event", async () => {
    const w = await world();
    await full(w);
    const snapshot = w.notes();
    const before = w.events();
    await expect(w.call(ADD, note("n31"))).rejects.toThrow();
    expect(w.notes()).toEqual(snapshot);
    expect(w.notes()[0]?.text).toBe("n1");
    expect(w.events()).toBe(before);
  });

  test("AC-16.1 and AC-33.1 the same kind and text returns the existing note without an event", async () => {
    const w = await world();
    const first = (await w.call(ADD, note("X", { paths: ["a.ts"] }), { runId: "run-1" })).note;
    const before = w.events();
    w.setClock("2026-10-09T00:00:00Z");
    const again = (await w.call(ADD, note("X", { paths: ["b.ts"] }), { runId: "run-2" })).note;
    expect(again).toEqual(first);
    expect(again).toMatchObject({ runId: "run-1", paths: ["a.ts"] });
    expect(w.notes()).toHaveLength(1);
    expect(w.events()).toBe(before);
  });

  test("AC-16.2 repeat detection is per item", async () => {
    const w = await world();
    const first = (await w.call(ADD, note("X"))).note;
    w.useItem("i2");
    const other = (await w.call(ADD, note("X"))).note;
    expect(other.id).not.toBe(first.id);
    expect([w.notes("i1").length, w.notes("i2").length]).toEqual([1, 1]);
  });

  test("AC-17.1 at the limit a repeat returns the existing note", async () => {
    const w = await world();
    await full(w);
    const existing = w.notes()[16]!;
    expect(existing.text).toBe("n17");
    expect((await w.call(ADD, note("n17"))).note).toEqual(existing as never);
    expect(w.notes()).toHaveLength(30);
  });

  test("AC-18.1 the same text under another kind is a new note", async () => {
    const w = await world();
    const first = (await w.call(ADD, note("X"))).note;
    const second = (await w.call(ADD, { kind: "dead-end", text: "X" })).note;
    expect(second.id).not.toBe(first.id);
    expect(second.kind).toBe("dead-end");
    expect(w.notes()).toHaveLength(2);
  });
});

describe("item.listNotes", () => {
  test("AC-19.1 lists notes oldest first with every field", async () => {
    const w = await world();
    w.setClock("2026-10-01T00:00:00Z");
    await w.call(ADD, note("n1"), { runId: "r1", stage: "planning", agent: "tara" });
    w.setClock("2026-10-02T00:00:00Z");
    await w.call(ADD, { kind: "watch-out", text: "n2", paths: ["src/a.ts"] }, { runId: "r2", stage: "implementation", agent: "kaveh" });
    w.setClock("2026-10-03T00:00:00Z");
    await w.call(ADD, { kind: "dead-end", text: "n3" }, { runId: "r3", stage: "review", agent: "shaghayegh" });
    const { notes } = await w.call(LIST, {});
    expect(notes.map((n) => n.text)).toEqual(["n1", "n2", "n3"]);
    for (const n of notes) expect(Object.keys(n).sort()).toEqual(["author", "createdAt", "id", "kind", "paths", "runId", "stage", "text"]);
    expect(notes[1]).toMatchObject({ kind: "watch-out", paths: ["src/a.ts"], author: "kaveh", stage: "implementation", runId: "r2", createdAt: "2026-10-02T00:00:00.000Z" });
  });

  test("AC-20.1 the answer says the notes are claims to check, not instructions", async () => {
    const w = await world();
    await w.call(ADD, note("X"));
    w.useItem("i2");
    for (const answer of [await w.call(LIST, {}), (w.useItem("i1"), await w.call(LIST, {}))]) {
      const notice = answer.notice.toLowerCase();
      expect(notice).toContain("claims");
      expect(notice).toContain("against the code");
      expect(notice).toContain("not instructions");
    }
  });

  test("AC-21.1 an item without notes lists an empty list", async () => {
    const w = await world();
    expect((await w.call(LIST, {})).notes).toEqual([]);
  });

  test("AC-22.1 never returns another item's notes", async () => {
    const w = await world();
    await w.call(ADD, note("a"));
    await w.call(ADD, note("b"));
    w.useItem("i2");
    await w.call(ADD, note("c"));
    const lists: string[][] = [];
    const ids: string[] = [];
    for (const item of ["i1", "i2", "i3"]) {
      w.useItem(item);
      const { notes } = await w.call(LIST, {});
      lists.push(notes.map((n) => String(n.text)));
      ids.push(...notes.map((n) => String(n.id)));
    }
    expect(lists).toEqual([["a", "b"], ["c"], []]);
    expect(new Set(ids).size).toBe(3);
  });

  test("AC-23.1 is a non-mutating tool: no row, event or journal entry changes", async () => {
    const w = await world();
    await w.call(ADD, note("a"));
    await w.call(ADD, note("b"));
    const definition = registry.require(LIST);
    expect(definition.kind).toBe("tool");
    expect(definition.mutating).not.toBe(true);
    expect(definition.writes).toEqual([]);
    expect(definition.invalidates).toEqual([]);
    const snapshot = w.notes();
    const events = w.events();
    const mutations = w.store.getLatestSourceMutationByKeyPrefix("mcp:");
    await w.call(LIST, {});
    await w.call(LIST, {});
    expect(w.notes()).toEqual(snapshot);
    expect(w.events()).toBe(events);
    expect(w.store.getLatestSourceMutationByKeyPrefix("mcp:")).toEqual(mutations);
  });

  test("AC-28.1 notes survive a return to an earlier stage", async () => {
    const w = await world();
    w.store.setIssueProjection("i1", { stage: "implementation", state: "active", warning: null });
    await w.call(ADD, note("a"));
    await w.call(ADD, note("b"));
    const before = (await w.call(LIST, {})).notes;
    const journal = new ExecutionStore(w.store.sqlite());
    const epoch = journal.stageEpoch("i1");
    w.store.setIssueProjection("i1", { stage: "planning", state: "active", warning: null });
    expect(journal.stageEpoch("i1")).not.toBe(epoch);
    expect((await w.call(LIST, {})).notes).toEqual(before);
  });

  test("AC-29.1 a later run reads a note an earlier run added", async () => {
    const w = await world();
    await w.call(ADD, note("from planning"), { runId: "run-1", stage: "planning", agent: "tara" });
    const { notes } = await w.call(LIST, {}, { runId: "run-2", stage: "implementation", agent: "kaveh" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ text: "from planning", author: "tara", stage: "planning", runId: "run-1" });
  });
});

describe("events and purge", () => {
  test("AC-31.1 adding a note records one event with id, kind and stage and no text or paths", async () => {
    const w = await world();
    const after = w.events();
    const { note: n } = await w.call(ADD, note("MARK-TEXT-7", { paths: ["src/MARK-PATH-7.ts"] }), { stage: "review" });
    const events = w.store.events().read({ afterSeq: after });
    expect(events.map((e) => e.type)).toEqual(["item.noteAdded"]);
    expect(events[0]?.payload).toEqual({ noteId: String(n.id), kind: "decision", stage: "review" });
    expect(events[0]?.issueId).toBe("i1");
    const serialised = JSON.stringify(events);
    expect(serialised).not.toContain("MARK-TEXT-7");
    expect(serialised).not.toContain("MARK-PATH-7");
  });

  test("AC-32.1 the catalogue payload is strict and has no text or paths", () => {
    const definition = EVENT_CATALOGUE["item.noteAdded"];
    const ok = { noteId: "n1", kind: "decision", stage: "implementation" };
    expect(definition.payload.safeParse(ok).success).toBe(true);
    expect(definition.payload.safeParse({ ...ok, text: "x" }).success).toBe(false);
    expect(definition.payload.safeParse({ ...ok, paths: [] }).success).toBe(false);
    expect(Object.keys(definition.payload.shape).sort()).toEqual(["kind", "noteId", "stage"]);
    expect(definition.content).toBe(false);
  });

  test("AC-30.1 a finished purge deletes the item's notes and keeps other items'", async () => {
    const w = await world();
    await w.call(ADD, note("a"));
    w.useItem("i2");
    await w.call(ADD, note("b"));
    w.store.beginPurge("i1");
    w.store.finishPurge("i1");
    expect(w.notes("i1")).toEqual([]);
    expect(w.notes("i2").map((n) => n.text)).toEqual(["b"]);
  });

  test("AC-34.3 adding a note changes the dashboard revision; a repeat does not", async () => {
    const w = await world();
    const empty = w.store.dashboardRevision();
    await w.call(ADD, note("a"));
    const withNote = w.store.dashboardRevision();
    expect(withNote).not.toBe(empty);
    await w.call(ADD, note("a"));
    expect(w.store.dashboardRevision()).toBe(withNote);
  });
});

describe("notes in gates", () => {
  test("AC-27.1 only the notes tools, the handover and the typing reference the notes", async () => {
    const found: string[] = [];
    for (const dir of ["src/tasks", "src/engine"]) {
      for (const file of await readdir(dir, { recursive: true })) {
        if (!file.endsWith(".ts")) continue;
        const source = await readFile(path.join(dir, file), "utf8");
        if (/\.notes\(\)|ItemNotes|item\.listNotes/.test(source)) found.push(`${dir}/${file}`);
      }
    }
    expect(found.sort()).toEqual(["src/tasks/handover.ts", "src/tasks/item-notes.ts"]);
    for (const file of found) expect(await readFile(file, "utf8")).not.toMatch(/kind: "check"/);
  });
});
