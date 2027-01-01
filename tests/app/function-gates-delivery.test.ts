// Function gates through the whole service: they run in the service itself (no worker, no backend job), are recorded in the
// item's history, and the packaged implementation exit gate sends a run that leaves todos open back to the agent.
import { afterEach, describe, expect, test } from "bun:test";

import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

const worlds: DeliveryWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map((w) => w.close())); });

const scripts = {
  "checks.js": [
    "export function always() { return { pass: true, message: 'fine' }; }",
    "export function explode() { throw new Error('boom'); }",
  ].join("\n"),
};

describe("function gates through the service", () => {
  test("function gates run in the service with no worker and are recorded in the item history", async () => {
    // Every job a stage can start is an agent run or a script run; count both before each execution of a stage.
    let world: DeliveryWorld | undefined;
    const jobs: Array<{ stage: string; started: number }> = [];
    const w = await deliveryWorld({
      onExecute: ({ stage }) => { jobs.push({ stage, started: (world?.agentRuns.length ?? 0) + (world?.scriptRuns.length ?? 0) }); },
      functionGates: {
        scripts,
        enter: [{ id: "entered", gate: "checks.js#always" }],
        exit: [{ id: "checked", gate: "checks.js#always" }],
      },
    });
    world = w;
    worlds.push(w);
    await w.drive();
    // The gated stage started no job: the count is the same at the next execution as at the gated stage's own.
    const at = jobs.findIndex((entry) => entry.stage === "gated");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(jobs[at + 1]).toBeDefined();
    expect(jobs[at + 1]!.started).toBe(jobs[at]!.started);
    // The stage has no agent and no worker job of its own.
    expect(w.agentRuns).not.toContain("gated");
    expect(w.store.listRunsForStage("issue", "gated", "producer")).toEqual([]);
    expect(w.store.listIssueRuns("issue").filter((run) => run.stageId === "gated")).toEqual([]);
    const gated = w.store.gateEvaluations().list("issue").filter((entry) => entry.stage === "gated");
    expect(gated.map((entry) => [entry.list, entry.gateId, entry.gate, entry.result])).toEqual([
      ["enter-gate", "entered", "checks.js#always", "passed"],
      ["exit-gate", "checked", "checks.js#always", "passed"],
    ]);
  });

  test("a gate that throws is recorded as an error and stops the item as blocked", async () => {
    const w = await deliveryWorld({ functionGates: { scripts, exit: [{ id: "bad", gate: "checks.js#explode" }] } });
    worlds.push(w);
    await expect(w.drive(25)).rejects.toThrow();
    const entries = w.store.gateEvaluations().list("issue").filter((entry) => entry.stage === "gated");
    expect(entries.map((entry) => [entry.gateId, entry.result])).toEqual([["bad", "error"]]);
    expect(entries[0]!.message).toContain("boom");
    expect(w.store.getStageState("issue")!.stageId).toBe("gated");
    expect(w.store.getStageState("issue")!.status).not.toBe("done");
  });

  test("an implementation run that leaves todos open runs again and the todos are not skipped", async () => {
    const w = await deliveryWorld({
      implementationTodos: ({ count }) => count === 1
        ? [{ id: "t1", text: "Write the feature", status: "done" }, { id: "t2", text: "Write the docs", status: "pending" }]
        : [{ id: "t1", text: "Write the feature", status: "done" }, { id: "t2", text: "Write the docs", status: "done" }],
    });
    worlds.push(w);
    await w.drive();
    const prompts = w.prompts.filter((entry) => entry.stage === "implementation");
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[1]!.prompt).toContain("todos (todos.js#finished) failed");
    expect(prompts[1]!.prompt).toContain("Write the docs");
    const todos = w.store.todos().get("issue")!.items;
    expect(todos.every((todo) => todo.status === "done")).toBe(true);
    const results = w.store.gateEvaluations().list("issue").filter((entry) => entry.gateId === "todos").map((entry) => entry.result);
    expect(results).toEqual(["failed", "passed"]);
  });

  test("a return to implementation starts a new todo round and the gate looks at it", async () => {
    const w = await deliveryWorld({
      review: ({ count }) => count === 1 ? { status: "changes-requested", finding: { path: "feature.txt", line: 1 } } : undefined,
      implementationTodos: ({ count }) => count === 1 ? [{ id: "t1", text: "First round work", status: "done" }]
        : count === 2 ? undefined
        : count === 3 ? [{ id: "n1", text: "Fix the finding", status: "done" }, { id: "n2", text: "Update the docs", status: "pending" }]
        : [{ id: "n1", text: "Fix the finding", status: "done" }, { id: "n2", text: "Update the docs", status: "done" }],
    });
    worlds.push(w);
    await w.drive();
    expect(w.store.todos().get("issue")!.items.map((todo) => [todo.id, todo.status])).toEqual([["n1", "done"], ["n2", "done"]]);
    // The failed gate runs of the second round continued its list and started no round of their own.
    expect(w.store.todos().rounds("issue").map((round) => round.items.map((todo) => [todo.id, todo.status]))).toEqual([[["t1", "done"]]]);
    const results = w.store.gateEvaluations().list("issue").filter((entry) => entry.gateId === "todos");
    expect(results.map((entry) => entry.result)).toEqual(["passed", "failed", "failed", "passed"]);
    expect(results[1]!.message).toBe("Write a todo list first.");
    const prompts = w.prompts.filter((entry) => entry.stage === "implementation");
    expect(prompts[2]!.prompt).toContain("Write a todo list first.");
  });
});
