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
    const w = await deliveryWorld({
      functionGates: {
        scripts,
        enter: [{ id: "entered", gate: "checks.js#always" }],
        exit: [{ id: "checked", gate: "checks.js#always" }],
      },
    });
    worlds.push(w);
    await w.drive();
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
});
