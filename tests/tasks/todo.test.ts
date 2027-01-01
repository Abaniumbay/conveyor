import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { ItemTodos, summarizeTodos } from "../../src/db/todos";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();

type Gate = { id: string; task: string; gate?: string; with?: unknown };
const implementationStage = (id: string, gateWith?: unknown) => ({
  id,
  exitGate: [
    { id: "pushed", task: "workspace.pushed" },
    ...(gateWith === undefined ? [] : [{ id: "todos", task: "gate.function", gate: "todos.js#finished", with: gateWith } as Gate]),
  ],
});

async function world(stage?: ReturnType<typeof implementationStage>, planStage?: ReturnType<typeof implementationStage>) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-todo-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://x/1", title: "Issue 1",
    body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const deps = {
    store, issueId: "i1", clock: () => new Date("2026-10-03T10:00:00Z"), run: { id: "run-1", actor: null },
    ...(stage ? {
      config: {
        pipelines: { p: { stages: [{ id: "refinement" }, stage] } }, repositories: { repo: { pipeline: "p" } },
        ...(planStage ? { plans: [{ repositoryId: "repo", stages: [{ id: "refinement" }, planStage] }] } : {}),
      },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    } : {}),
  } as unknown as TaskDeps;
  const call = (name: string, input: unknown) =>
    runTask(registry.require(name), { config: {}, context: {}, deps, input, actor: "kaveh", instance: { id: name, stage: stage?.id ?? "implementation", idempotencyKey: "k", resumed: false } } as never) as Promise<TaskResult>;
  return { store, call };
}

const output = (result: TaskResult) => (result as Extract<TaskResult, { status: "pass" }>).output as { items: Array<Record<string, unknown>>; summary: unknown };

describe("todo tools", () => {
  test("are tools; set and update write state on every call instead of replaying a journaled response", () => {
    expect(registry.require("todo.get")).toMatchObject({ kind: "tool", invalidates: [] });
    expect(registry.require("todo.get").mutating).toBeFalsy();
    for (const name of ["todo.set", "todo.update"]) {
      expect(registry.require(name)).toMatchObject({ kind: "tool", mutating: true, journal: false });
    }
  });

  test("an item starts with an empty list", async () => {
    const w = await world();
    expect(output(await w.call("todo.get", {}))).toEqual({ items: [], summary: null });
  });

  test("set replaces the list, defaults status to pending and records the run; get reads it back with progress", async () => {
    const w = await world();
    const set = await w.call("todo.set", { items: [
      { id: "t1", text: "Shared Category repository", status: "done" },
      { id: "t2", text: "Tenant family settings endpoint", status: "in_progress", note: "admin auth first" },
      { id: "t3", text: "Lobby picker uses the family list" },
    ] });
    expect(set.status).toBe("pass");
    expect(output(await w.call("todo.get", {}))).toEqual({
      items: [
        { id: "t1", text: "Shared Category repository", status: "done" },
        { id: "t2", text: "Tenant family settings endpoint", status: "in_progress", note: "admin auth first" },
        { id: "t3", text: "Lobby picker uses the family list", status: "pending" },
      ],
      summary: { finished: 1, total: 3, percent: 33, skipped: 0, current: "Tenant family settings endpoint" },
    });
    expect(new ItemTodos(w.store.sqlite()).get("i1")).toMatchObject({ runId: "run-1", updatedAt: "2026-10-03T10:00:00.000Z" });
  });

  test("keeps every completed item when replacing a list and leaves state unchanged on rejection", async () => {
    const w = await world();
    const initial = [
      { id: "t1", text: "Completed one", status: "done" },
      { id: "t2", text: "Completed two", status: "done" },
      { id: "t3", text: "Pending work", status: "pending" },
    ];
    await w.call("todo.set", { items: initial });

    expect(await w.call("todo.set", { items: [{ id: "t3", text: "Pending work" }] })).toEqual({
      status: "fail",
      message: 'completed todo ids must be kept: "t1", "t2"; keep completed items and add new work under new ids',
    });
    expect(output(await w.call("todo.get", {})).items).toEqual(initial);
  });

  test("keeps Conveyor-skipped history unchanged and prevents agents creating or editing it", async () => {
    const w = await world();
    const skipped = { id: "old", text: "Closed by the gate", status: "skipped" as const, note: "Closed when the implementation stage passed." };
    new ItemTodos(w.store.sqlite()).set("i1", [skipped], null, "2026-10-02T10:00:00Z");

    expect(output(await w.call("todo.set", { items: [skipped, { id: "new", text: "Returned work" }] }))).toEqual({
      items: [skipped, { id: "new", text: "Returned work", status: "pending" }],
      summary: { finished: 1, total: 2, percent: 50, skipped: 1, current: "Returned work" },
    });
    expect(await w.call("todo.set", { items: [{ ...skipped, note: "changed" }, { id: "new", text: "Returned work" }] })).toEqual({
      status: "fail", message: 'skipped todo id "old" is Conveyor history and must remain unchanged',
    });
    expect(await w.call("todo.set", { items: [skipped, { id: "agent", text: "Agent closeout", status: "skipped" }, { id: "new", text: "Returned work" }] })).toEqual({
      status: "fail", message: 'skipped todo id "agent" can only be created by Conveyor',
    });
    expect(await w.call("todo.set", { items: [skipped, { id: "new", text: "Returned work", status: "skipped" }] })).toEqual({
      status: "fail", message: 'skipped todo id "new" can only be created by Conveyor',
    });
    expect(await w.call("todo.update", { id: "old", note: "changed" })).toEqual({
      status: "fail", message: 'skipped todo id "old" is Conveyor history and cannot be changed',
    });
    expect(await w.call("todo.update", { id: "new", status: "skipped" })).toEqual({
      status: "fail", message: "skipped status is reserved for Conveyor closeout",
    });
  });

  test("keeps text and done status for stored ids when replacing a list", async () => {
    const w = await world();
    const initial = [
      { id: "done", text: "Completed", status: "done" },
      { id: "open", text: "Open work", status: "in_progress", note: "first" },
    ];
    await w.call("todo.set", { items: initial });

    expect(await w.call("todo.set", { items: [
      { id: "done", text: "Completed", status: "done" },
      { id: "open", text: "Renamed", status: "pending" },
    ] })).toEqual({ status: "fail", message: 'todo id "open" must keep its original text' });
    expect(output(await w.call("todo.get", {})).items).toEqual(initial);

    expect(await w.call("todo.set", { items: [
      { id: "done", text: "Completed", status: "pending" },
      { id: "open", text: "Open work", status: "pending" },
    ] })).toEqual({ status: "fail", message: 'completed todo id "done" must remain done' });
    expect(output(await w.call("todo.get", {})).items).toEqual(initial);
  });

  test("allows unfinished status and note changes, reordering, removal, and new ids", async () => {
    const w = await world();
    await w.call("todo.set", { items: [
      { id: "done", text: "Completed", status: "done" },
      { id: "old", text: "Remove me" },
      { id: "open", text: "Open work", note: "old" },
    ] });

    const result = await w.call("todo.set", { items: [
      { id: "open", text: "Open work", status: "in_progress", note: "new" },
      { id: "done", text: "Completed", status: "done" },
      { id: "new", text: "New work" },
    ] });
    expect(result.status).toBe("pass");
    expect(output(await w.call("todo.get", {})).items).toEqual([
      { id: "open", text: "Open work", status: "in_progress", note: "new" },
      { id: "done", text: "Completed", status: "done" },
      { id: "new", text: "New work", status: "pending" },
    ]);
  });

  test("update changes one item's status or note, and the same update can be applied again", async () => {
    const w = await world();
    await w.call("todo.set", { items: [{ id: "t1", text: "A" }, { id: "t2", text: "B", note: "old" }] });
    for (let round = 0; round < 2; round += 1) {
      expect((await w.call("todo.update", { id: "t1", status: "in_progress" })).status).toBe("pass");
      expect((await w.call("todo.update", { id: "t1", status: "done" })).status).toBe("pass");
    }
    await w.call("todo.update", { id: "t2", note: "" });
    expect(output(await w.call("todo.get", {})).items).toEqual([
      { id: "t1", text: "A", status: "done" },
      { id: "t2", text: "B", status: "pending" },
    ]);
  });

  test("refuses duplicate ids, a second in_progress item and unknown ids", async () => {
    const w = await world();
    expect(await w.call("todo.set", { items: [{ id: "t1", text: "A" }, { id: "t1", text: "B" }] })).toEqual({ status: "fail", message: 'todo id "t1" is used twice' });
    expect(await w.call("todo.set", { items: [{ id: "a", text: "A", status: "in_progress" }, { id: "b", text: "B", status: "in_progress" }] }))
      .toEqual({ status: "fail", message: "at most one todo can be in_progress" });
    await w.call("todo.set", { items: [{ id: "a", text: "A", status: "in_progress" }, { id: "b", text: "B" }] });
    expect(await w.call("todo.update", { id: "b", status: "in_progress" })).toEqual({ status: "fail", message: "at most one todo can be in_progress" });
    expect((await w.call("todo.update", { id: "zz", status: "done" })).status).toBe("fail");
    expect(output(await w.call("todo.get", {})).items.map((item) => item.status)).toEqual(["in_progress", "pending"]);
  });

  test("input is validated", async () => {
    const w = await world();
    await expect(w.call("todo.set", { items: [{ id: "t1", text: "" }] })).rejects.toThrow();
    await expect(w.call("todo.update", { id: "t1" })).rejects.toThrow();
  });

  test("allows completed history beyond the limit but rejects more than 40 unfinished items", async () => {
    const w = await world();
    const completed = Array.from({ length: 41 }, (_, i) => ({ id: `done-${i}`, text: `Done ${i}`, status: "done" }));
    const unfinished = Array.from({ length: 40 }, (_, i) => ({ id: `open-${i}`, text: `Open ${i}` }));

    expect((await w.call("todo.set", { items: [...completed, ...unfinished] })).status).toBe("pass");
    expect(await w.call("todo.set", { items: [...completed, ...unfinished, { id: "too-many", text: "Too many" }] })).toEqual({
      status: "fail",
      message: "at most 40 pending or in_progress todos are allowed",
    });
    expect(output(await w.call("todo.get", {})).items).toHaveLength(81);
  });
});

describe("todo rounds", () => {
  test("after a new round starts, todo.get and todo.set see the current round only", async () => {
    const w = await world();
    const todos = new ItemTodos(w.store.sqlite());
    todos.set("i1", [{ id: "t1", text: "One", status: "done" }, { id: "t2", text: "Two", status: "skipped", note: "closed" }], "run-0", "2026-10-01T00:00:00Z");
    todos.startRound("i1");
    expect(output(await w.call("todo.get", {}))).toEqual({ items: [], summary: null });
    expect((await w.call("todo.set", { items: [{ id: "n1", text: "New work" }] })).status).toBe("pass");
    expect(output(await w.call("todo.get", {})).items.map((item) => item.id)).toEqual(["n1"]);
    expect(todos.rounds("i1")).toHaveLength(1);
    expect(todos.rounds("i1")[0]!.items).toEqual([{ id: "t1", text: "One", status: "done" }, { id: "t2", text: "Two", status: "skipped", note: "closed" }]);
  });

  test("todo.set refuses a list over the implementation gate's limit, done and skipped included, and keeps the stored list", async () => {
    for (const gateWith of [{ max: 3 }, { maxOpen: 3 }, { max: 3, maxOpen: 9 }]) {
      const w = await world(implementationStage("implementation", gateWith));
      await w.call("todo.set", { items: [{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "done" }] });
      const refused = await w.call("todo.set", { items: [
        { id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "done" }, { id: "c", text: "C" }, { id: "d", text: "D" },
      ] });
      expect(refused.status).toBe("fail");
      expect((refused as { message: string }).message).toContain("3");
      expect((refused as { message: string }).message).toContain("merge");
      expect((refused as { message: string }).message).toContain("open");
      expect(output(await w.call("todo.get", {})).items.map((item) => item.id)).toEqual(["a", "b"]);
      expect((await w.call("todo.set", { items: [{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "done" }, { id: "c", text: "C" }] })).status).toBe("pass");
    }
  });

  test("the limit comes from the repository's compiled plan, so a repository override wins over the base pipeline", async () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `d-${i}`, text: `Done ${i}`, status: "done" }));
    const lower = await world(implementationStage("implementation", { max: 9 }), implementationStage("implementation", { max: 3 }));
    expect((await lower.call("todo.set", { items: list(4) })).status).toBe("fail");
    expect((await lower.call("todo.set", { items: list(3) })).status).toBe("pass");
    const higher = await world(implementationStage("implementation", { max: 9 }), implementationStage("implementation", { max: 15 }));
    expect((await higher.call("todo.set", { items: list(12) })).status).toBe("pass");
    const skipped = await world(implementationStage("implementation", { max: 3 }), implementationStage("implementation"));
    expect((await skipped.call("todo.set", { items: list(4) })).status).toBe("pass");
  });

  test("without a todos gate in the implementation stage today's rules apply; the stage is found by role, not by name", async () => {
    for (const w of [await world(), await world(implementationStage("implementation"))]) {
      const twelve = Array.from({ length: 12 }, (_, i) => ({ id: `d-${i}`, text: `Done ${i}`, status: "done" }));
      expect((await w.call("todo.set", { items: twelve })).status).toBe("pass");
    }
    const unfinished = Array.from({ length: 41 }, (_, i) => ({ id: `o-${i}`, text: `Open ${i}` }));
    expect((await (await world()).call("todo.set", { items: unfinished })).status).toBe("fail");
    const build = await world(implementationStage("build", { max: 3 }));
    const four = Array.from({ length: 4 }, (_, i) => ({ id: `d-${i}`, text: `Done ${i}`, status: "done" }));
    expect((await build.call("todo.set", { items: four })).status).toBe("fail");
    expect((await build.call("todo.set", { items: four.slice(0, 3) })).status).toBe("pass");
  });
});

describe("summarizeTodos", () => {
  test("counts terminal items and names the item in progress, else the next pending one", () => {
    expect(summarizeTodos([])).toBeNull();
    expect(summarizeTodos([{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "pending" }])).toEqual({ finished: 1, total: 2, percent: 50, skipped: 0, current: "B" });
    expect(summarizeTodos([{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "skipped", note: "Closed when the implementation stage passed." }])).toEqual({ finished: 2, total: 2, percent: 100, skipped: 1, current: null });
  });
});

describe("todo weights", () => {
  const expectRejectedKeepsList = async (weight: unknown) => {
    const w = await world();
    await w.call("todo.set", { items: [{ id: "t1", text: "A", weight: 2 }] });
    const before = await w.call("todo.get", {});
    const stored = new ItemTodos(w.store.sqlite()).get("i1");
    await expect(w.call("todo.set", { items: [{ id: "t1", text: "A", weight }] })).rejects.toThrow(/weight/);
    expect(await w.call("todo.get", {})).toEqual(before);
    expect(new ItemTodos(w.store.sqlite()).get("i1")).toEqual(stored);
    expect(output(before).items[0]!.weight).toBe(2);
  };

  test("AC-1.1: a positive whole weight is stored and read back", async () => {
    const w = await world();
    expect((await w.call("todo.set", { items: [{ id: "t1", text: "A", weight: 3 }, { id: "t2", text: "B", weight: 1, status: "in_progress" }] })).status).toBe("pass");
    const got = output(await w.call("todo.get", {}));
    expect(got.items).toEqual([{ id: "t1", text: "A", status: "pending", weight: 3 }, { id: "t2", text: "B", status: "in_progress", weight: 1 }]);
    expect(new ItemTodos(w.store.sqlite()).get("i1")!.items.map((item) => item.weight)).toEqual([3, 1]);
  });

  test("AC-2.1: an entry without a weight is accepted and counts as 1", async () => {
    const w = await world();
    expect((await w.call("todo.set", { items: [{ id: "t1", text: "Big", weight: 3, status: "done" }, { id: "t2", text: "No weight" }] })).status).toBe("pass");
    const got = output(await w.call("todo.get", {}));
    expect(got.items[1]).toEqual({ id: "t2", text: "No weight", status: "pending" });
    expect(got.summary).toMatchObject({ percent: 75 });
  });

  test("AC-3.1: a todo stored without a weight contributes weight 1", async () => {
    const w = await world();
    const legacy = (id: string, status: "done" | "pending") => ({ id, text: id, status });
    const items = [legacy("t1", "done"), legacy("t2", "pending"), legacy("t3", "pending"), legacy("t4", "pending")];
    new ItemTodos(w.store.sqlite()).set("i1", items, null, "2026-10-02T10:00:00Z");
    expect(output(await w.call("todo.get", {})).summary).toMatchObject({ finished: 1, total: 4, percent: 25 });
    expect(summarizeTodos(items)).toMatchObject({ percent: 25 });
    expect(summarizeTodos([...items.slice(0, 3), { id: "t5", text: "t5", status: "pending", weight: 3 }])).toMatchObject({ percent: 16, finished: 1, total: 4 });
  });

  test("AC-4.1: a weight of 0 is rejected and the list is kept", () => expectRejectedKeepsList(0));
  test("AC-5.1: a negative weight is rejected and the list is kept", () => expectRejectedKeepsList(-2));
  test("AC-6.1: a fractional weight is rejected and the list is kept", () => expectRejectedKeepsList(1.5));
  test("AC-7.1: a string weight is rejected and the list is kept", () => expectRejectedKeepsList("2"));

  test("AC-8.1: todo.update keeps the saved weight", async () => {
    const w = await world();
    await w.call("todo.set", { items: [{ id: "t1", text: "A", weight: 4 }, { id: "t2", text: "B", weight: 1 }] });
    await w.call("todo.update", { id: "t1", status: "done" });
    let got = output(await w.call("todo.get", {}));
    expect(got.items).toEqual([{ id: "t1", text: "A", status: "done", weight: 4 }, { id: "t2", text: "B", status: "pending", weight: 1 }]);
    expect(got.summary).toMatchObject({ percent: 80 });
    await w.call("todo.update", { id: "t2", note: "later" });
    got = output(await w.call("todo.get", {}));
    expect(got.items[1]).toMatchObject({ weight: 1, note: "later" });
  });

  test("AC-9.1: the percentage is rounded down and finished/total stay unweighted counts", () => {
    const list = (weights: number[], done: number[]) => weights.map((weight, index) => ({ id: `t${index}`, text: `T${index}`, weight, status: done.includes(index) ? "done" as const : "pending" as const }));
    const percentOf = (weights: number[], done: number[]) => summarizeTodos(list(weights, done))!.percent;
    expect(percentOf([1, 1, 1], [0])).toBe(33);
    expect(percentOf([2, 1], [0])).toBe(66);
    expect(percentOf([5, 3, 2], [0])).toBe(50);
    expect(percentOf([3, 7], [])).toBe(0);
    expect(percentOf([3, 7], [0, 1])).toBe(100);
    expect(summarizeTodos(list([5, 3, 2], [0]))).toMatchObject({ finished: 1, total: 3 });
  });

  test("AC-10.1: the weight of a Conveyor-skipped todo counts as finished", async () => {
    const w = await world();
    const todos = new ItemTodos(w.store.sqlite());
    todos.set("i1", [{ id: "t1", text: "A", status: "pending", weight: 3 }, { id: "t2", text: "B", status: "done", weight: 1 }, { id: "t3", text: "C", status: "pending", weight: 4 }], null, "2026-10-02T10:00:00Z");
    todos.closeOut("i1");
    const kept = todos.get("i1")!.items;
    expect((await w.call("todo.set", { items: [...kept, { id: "t4", text: "D", weight: 4 }] })).status).toBe("pass");
    expect(output(await w.call("todo.get", {})).summary).toMatchObject({ percent: 66, skipped: 2, finished: 3, total: 4 });
  });
});
