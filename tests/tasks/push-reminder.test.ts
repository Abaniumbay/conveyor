import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { ItemTodos } from "../../src/db/todos";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskDeps } from "../../src/tasks/deps";
import { dispatchTool, type DispatchEnv } from "../../src/tasks/dispatch";
import { cliGit } from "../../src/workspace/git";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(cwd: string, args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

async function commit(workspace: string, filename: string, message: string): Promise<string> {
  await writeFile(path.join(workspace, filename), `${message}\n`);
  await git(workspace, ["add", filename]);
  await git(workspace, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", message]);
  return git(workspace, ["rev-parse", "HEAD"]);
}

const actor = { id: "kaveh", name: "Kaveh", title: "Implementer" };
const stages = [
  { id: "build", actions: [{ task: "agent.run" }], exitGate: [{ task: "workspace.pushed" }] },
  { id: "inspect", actions: [], exitGate: [{ task: "change.findingsResolved" }] },
];

/** A real workspace and bare remote, the real dispatcher and a configuration where `build` is the implementation stage. */
async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-push-reminder-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const workspace = path.join(root, "workspace");
  const branch = "conveyor/7-r1-push";
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["clone", remote, workspace]);
  await commit(workspace, "base.txt", "base");
  await git(workspace, ["push", "origin", "main"]);
  await git(workspace, ["checkout", "-b", branch]);
  await commit(workspace, "a.txt", "a");

  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "hash" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/issues/7", title: "Push", body: "",
    sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const enrollment = store.activateEnrollment("i1");
  store.recordWorkspace({ id: "workspace", enrollmentId: enrollment.id, path: workspace, branch, status: "active" });
  const deps: TaskDeps = {
    store, items: {} as never, config: { pipelines: { p: { stages } }, repositories: { repo: { pipeline: "p" } } } as never,
    repository: { id: "repo", address: "owner/my-app", folder: root, baseBranch: "main" },
    issueId: "i1", sourceGuidance: "", git: cliGit, workspaces: {} as never,
  };
  const env: DispatchEnv = { registry: createTaskRegistry(), deps: () => deps, store, liveHeadSha: async () => null };
  const push = (input: Record<string, unknown>, stageId = "build") => dispatchTool({
    name: "workspace.push", input, actor,
    grant: { runId: "run-1", stageId, issueScoped: true, actor, tasks: new Set(["workspace.push"]) },
  }, env) as Promise<Record<string, unknown>>;
  const todos = new ItemTodos(store.sqlite());
  const todoEvents = () => (store.sqlite().query("SELECT COUNT(*) AS n FROM events WHERE type = 'todo.changed'").get() as { n: number }).n;
  return { workspace, branch, push, todos, todoEvents, remoteHead: () => git(remote, ["rev-parse", `refs/heads/${branch}`]) };
}

const set = (w: Awaited<ReturnType<typeof world>>, items: Array<{ id: string; text: string; status: "pending" | "in_progress" | "done" }>) =>
  w.todos.set("i1", items, "run-1", "2026-10-03T10:00:00.000Z");

describe("workspace.push todo reminder", () => {
  test("AC-36.1: a plain push names the current todo", async () => {
    const w = await world();
    set(w, [{ id: "t1", text: "Done one", status: "done" }, { id: "t2", text: "Wire the feed", status: "in_progress" }]);
    const reply = await w.push({});
    expect(reply).toMatchObject({ accepted: true });
    expect(reply.todoReminder).toContain('"Wire the feed"');
  });

  test("AC-36.2: a lease push adds the reminder too", async () => {
    const w = await world();
    set(w, [{ id: "t1", text: "Done one", status: "done" }, { id: "t2", text: "Wire the feed", status: "in_progress" }]);
    await w.push({});
    await commit(w.workspace, "b.txt", "b");
    const reply = await w.push({ forceWithLease: true, headSha: await w.remoteHead() });
    expect(reply).toMatchObject({ accepted: true });
    expect(reply.todoReminder).toContain('"Wire the feed"');
  });

  test("AC-36.3: a rejected push gives no reminder", async () => {
    const w = await world();
    set(w, [{ id: "t1", text: "Wire the feed", status: "in_progress" }]);
    await w.push({});
    const error = await w.push({ forceWithLease: true, headSha: "f".repeat(40) }).catch((caught: Error) => caught);
    expect((error as Error).message).toContain("The remote branch moved to");
    expect((error as Error).message).not.toContain("Wire the feed");
    expect((error as Error).message).not.toContain("todo");
  });

  test("AC-37.1: the reply reports how many todos are still open", async () => {
    const w = await world();
    set(w, [{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "in_progress" }, { id: "c", text: "C", status: "pending" }]);
    expect((await w.push({})).todoReminder).toContain("2 still open");
    set(w, [{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "done" }]);
    expect((await w.push({})).todoReminder).toContain("0 still open");
  });

  test("AC-38.1: one line to mark finished todos done, identical for the same list", async () => {
    const w = await world();
    set(w, [{ id: "t1", text: "Only", status: "in_progress" }]);
    const first = (await w.push({})).todoReminder as string;
    expect(first).not.toContain("\n");
    expect(first).toContain("Mark finished todos done with todo.update");
    expect((await w.push({})).todoReminder).toBe(first);
  });

  test("the reminder counts the current todo round only", async () => {
    const w = await world();
    set(w, [{ id: "old", text: "Old open work", status: "in_progress" }]);
    w.todos.startRound("i1");
    const empty = (await w.push({})).todoReminder as string;
    expect(empty).toContain("no todo list");
    expect(empty).not.toContain("Old open work");
    set(w, [{ id: "n1", text: "New work", status: "in_progress" }, { id: "n2", text: "More", status: "pending" }]);
    const reminder = (await w.push({})).todoReminder as string;
    expect(reminder).toContain('Todos: current "New work"; 2 still open.');
    expect(reminder).not.toContain("Old open work");
  });

  test("AC-39.1: without a todo list the reply asks for one", async () => {
    const w = await world();
    for (const prepare of [() => {}, () => set(w, [])]) {
      prepare();
      const text = (await w.push({})).todoReminder as string;
      expect(text).toContain("no todo list");
      expect(text).toContain("todo.set");
      expect(text).not.toContain("still open");
    }
  });

  test("AC-40.1: outside the implementation stage the reply is exactly accepted", async () => {
    const w = await world();
    set(w, [{ id: "t1", text: "Only", status: "in_progress" }]);
    expect(await w.push({}, "inspect")).toEqual({ accepted: true });
    w.todos.set("i1", [], null, "2026-10-03T10:00:00.000Z");
    expect(await w.push({}, "inspect")).toEqual({ accepted: true });
    expect(await w.push({}, "elsewhere")).toEqual({ accepted: true });
  });

  test("AC-41.1: the reminder leaves the stored list and the event log unchanged", async () => {
    const w = await world();
    set(w, [{ id: "t1", text: "Only", status: "in_progress" }]);
    const before = w.todos.get("i1");
    const events = w.todoEvents();
    expect(await w.push({})).toHaveProperty("todoReminder");
    expect(w.todos.get("i1")).toEqual(before);
    expect(w.todoEvents()).toBe(events);
  });
});
