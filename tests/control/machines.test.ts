import { afterEach, describe, expect, test } from "bun:test";

import { itemTransitions } from "../../src/app/item-history";
import { runCli } from "../../src/cli/main";
import { createControlHandler, serveControlSocket } from "../../src/control/server";
import type { ExecutionMachine, ExecutionOutcome } from "../../src/db/step-executions";
import { cleanFixtures, fixture, id } from "../support/machines-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

cleanFixtures();
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

/** A fixture served over a real control socket, with `cli(...)` running the command line against it. */
async function served(options: { workers?: boolean; active?: Array<{ number: number; stageId: string }> } = {}) {
  const t = await fixture(options.workers === undefined ? {} : { workers: options.workers });
  const home = await shortTemporaryDirectory("conveyor-machines-", { socketPath: "run/control.sock" });
  const sources = t.service.controlSources();
  const active = options.active;
  const handler = createControlHandler(active ? { ...sources, activeWork: () => ({ items: active.map(({ number, stageId }) => ({ issueId: id(number), repositoryId: "repo", stageId })), steering: 0 }) } : sources, {
    home, config: `${home}/config.yaml`, logs: `${home}/logs`, database: t.config.settings.database,
    dashboardUrl: "http://127.0.0.1:7788/", startedAt: "2026-10-06T10:00:00.000Z", supervised: false,
  });
  const control = await serveControlSocket(`${home}/run/control.sock`, handler);
  stops.push(async () => { await control.stop(); await t.service.close(); });
  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const code = await runCli([...argv, "--home", home], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false });
    return { code, out: out.join("\n"), lines: out.join("\n").split("\n") };
  };
  const at = (n: number) => new Date(Date.UTC(2020, 0, 1, 0, 0, n)).toISOString().replace(".000", "");
  /** A run of the item with its step record. `machine: undefined` records no step at all. */
  const run = (number: number, runId: string, start: number, machine: ExecutionMachine | null | undefined, outcome: ExecutionOutcome | null = "done", attempt = 1) => {
    t.issue(number);
    t.store.createRun({ id: runId, issueId: id(number), stageId: "refinement", attempt, kind: "producer", status: "completed", configHash: "h", startedAt: at(start) });
    if (machine === undefined) return;
    const execution = t.store.stepExecutions().start({ itemId: id(number), stageId: "refinement", stepId: null, kind: "agent", runId, machine });
    if (outcome) t.store.stepExecutions().finish(execution, outcome);
  };
  const script = (number: number, machine: ExecutionMachine | null, outcome: ExecutionOutcome | null) => {
    t.issue(number);
    const execution = t.store.stepExecutions().start({ itemId: id(number), stageId: "refinement", stepId: "runScript", kind: "script", machine });
    if (outcome) t.store.stepExecutions().finish(execution, outcome);
    return execution;
  };
  const transition = (number: number, key: string) => {
    t.issue(number);
    t.store.beginStageTransition({ id: key, issueId: id(number), fromStage: null, toStage: "refinement", kind: "advance", sourceMutationId: null, detail: {} } as never);
    t.store.completeStageTransition(key);
  };
  return { ...t, cli, run, script, transition, at };
}

const pi = (t: { worker: (name: string) => { id: string } }, name = "pi"): ExecutionMachine => ({ kind: "worker", workerId: t.worker(name).id, name });
const COORD: ExecutionMachine = { kind: "coordinator" };

/** Item 31 as AC-1.1 describes it. */
async function history31(options: { workers?: boolean } = {}) {
  const t = await served(options);
  t.transition(31, "t31");
  t.run(31, "run-a", 1, pi(t), "done");
  t.script(31, COORD, "failed");
  t.run(31, "run-c", 1_000_000_000, pi(t, "alpha"), "interrupted", 2);
  return { t };
}

describe("item history", () => {
  test("AC-1.1 lists runs and steps with outcome, times and machine", async () => {
    const { t } = await history31();
    const result = await t.cli("item", "history", "repo:31");
    expect(result.code).toBe(0);
    expect(result.out).toContain("-> refinement");
    const runs = result.lines.filter((line) => /^\s+\d{4}-/.test(line));
    expect(runs).toHaveLength(3);
    const byMachine = (name: string) => runs.find((line) => line.includes(`on ${name}`))!;
    expect(byMachine("pi")).toMatch(/done \d{4}-/);
    expect(byMachine("pi")).toContain(t.at(1));
    expect(byMachine("coordinator")).toMatch(/runScript.*failed \d{4}-/);
    expect(byMachine("alpha")).toMatch(/interrupted \d{4}-/);
    expect(runs.map((line) => line.match(/\d{4}-\S+/)![0])).toEqual([...runs.map((line) => line.match(/\d{4}-\S+/)![0])].sort());
  });

  test("AC-1.2 an item with runs but no transitions still shows them; an empty one says so", async () => {
    const t = await served();
    t.run(32, "run-32", 1, pi(t), "done");
    t.issue(38);
    expect((await t.cli("item", "history", "repo:32")).out).toContain("on pi");
    expect((await t.cli("item", "history", "repo:32")).out).not.toContain("has no transitions yet");
    expect((await t.cli("item", "history", "repo:38")).out).toBe("repo:38 has no transitions yet.");
  });

  test("AC-1.3 lists all runs and steps, not one page", async () => {
    const t = await served();
    for (let index = 0; index < 25; index += 1) t.run(33, `run-${String(index).padStart(2, "0")}`, index * 2, COORD, "done", index + 1);
    for (let index = 0; index < 3; index += 1) t.script(33, COORD, "done");
    const json = JSON.parse((await t.cli("item", "history", "repo:33", "--json")).out) as { runs: Array<{ startedAt: string }> };
    expect(json.runs).toHaveLength(28);
    expect(json.runs.map((entry) => entry.startedAt)).toEqual(json.runs.map((entry) => entry.startedAt).sort());
    expect((await t.cli("item", "history", "repo:33")).lines.filter((line) => /^\s+\d{4}-/.test(line))).toHaveLength(28);
  });

  test("AC-1.4 a running step says running with its machine, and only this item's runs show", async () => {
    const t = await served();
    t.script(34, pi(t), null);
    t.run(35, "run-35", 1, pi(t, "alpha"), "done");
    const out = (await t.cli("item", "history", "repo:34")).out;
    const lines = out.split("\n").filter((line) => /^\s+\d{4}-/.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("running");
    expect(lines[0]).toContain("on pi");
    expect(lines[0]).not.toMatch(/done|failed/);
    expect(out).not.toContain("alpha");
  });

  test("AC-1.5 shows the name recorded at the time, not the worker's current one", async () => {
    const t = await served();
    const machine = pi(t);
    t.script(36, machine, "done");
    t.workers.revoke((machine as { workerId: string }).workerId);
    expect((await t.cli("item", "history", "repo:36")).out).toContain("on pi");
  });

  test("AC-1.6 and AC-2.3 name no machine without a workers endpoint", async () => {
    const { t } = await history31({ workers: false });
    const text = await t.cli("item", "history", "repo:31");
    expect(text.lines.filter((line) => /^\s+\d{4}-/.test(line))).toHaveLength(3);
    expect(text.out).not.toContain("pi");
    expect(text.out).not.toContain("coordinator");
    const json = JSON.parse((await t.cli("item", "history", "repo:31", "--json")).out) as { runs: Array<Record<string, unknown>> };
    expect(json.runs).toHaveLength(3);
    for (const entry of json.runs) expect(entry.machine).toBeNull();
  });

  test("AC-2.1 --json carries runs with machine and keeps transitions", async () => {
    const { t } = await history31();
    const json = JSON.parse((await t.cli("item", "history", "repo:31", "--json")).out) as { item: string; transitions: unknown[]; runs: Array<Record<string, unknown>> };
    expect(json.item).toBe("repo:31");
    expect(json.transitions.length).toBeGreaterThan(0);
    expect(json.runs.map((entry) => entry.machine)).toEqual([{ kind: "worker", name: "pi" }, { kind: "coordinator" }, { kind: "worker", name: "alpha" }]);
    for (const entry of json.runs) expect(Object.keys(entry).sort()).toEqual(["finishedAt", "id", "kind", "machine", "outcome", "stageId", "startedAt", "stepId"]);
    expect(json.runs.find((entry) => entry.kind === "script")).toMatchObject({ stepId: "runScript", outcome: "failed" });
    expect(json.runs.find((entry) => entry.id === "run-a")).toMatchObject({ stepId: null, kind: "agent", outcome: "done" });
  });

  test("AC-2.2 transitions are unchanged, with and without runs", async () => {
    const t = await served();
    t.issue(41);
    t.transition(41, "t41a");
    t.transition(41, "t41b");
    t.transition(31, "t31");
    t.run(31, "run-a", 1, COORD);
    for (const number of [41, 31]) {
      const json = JSON.parse((await t.cli("item", "history", `repo:${number}`, "--json")).out) as { item: string; transitions: unknown; runs: unknown[] };
      expect(json.transitions).toEqual(JSON.parse(JSON.stringify(itemTransitions(t.config, t.store, id(number)))));
      expect(json.item).toBe(`repo:${number}`);
      if (number === 41) expect(json.runs).toEqual([]);
    }
  });

  test("AC-7.1 and AC-7.2 a run without a recorded machine names none and is null in JSON", async () => {
    const t = await served();
    t.script(40, null, "done");
    t.run(40, "old-run", 5, undefined);
    t.run(40, "new-run", 9, pi(t), "done", 2);
    const lines = (await t.cli("item", "history", "repo:40")).lines.filter((line) => /^\s+\d{4}-/.test(line));
    expect(lines).toHaveLength(3);
    for (const line of lines.filter((candidate) => !candidate.includes("on pi"))) expect(line).not.toMatch(/pi|coordinator/);
    expect(lines.filter((line) => line.includes("on pi"))).toHaveLength(1);
    const json = JSON.parse((await t.cli("item", "history", "repo:40", "--json")).out) as { runs: Array<{ id: string; machine: unknown }> };
    expect(json.runs.filter((entry) => entry.id !== "new-run").map((entry) => ("machine" in entry ? entry.machine : undefined))).toEqual([null, null]);
    expect(json.runs.find((entry) => entry.id === "new-run")!.machine).toEqual({ kind: "worker", name: "pi" });
  });
});

/** Item 31's logs as AC-3.1 describes them. */
async function logs31(options: { workers?: boolean } = {}) {
  const t = await served(options);
  t.run(31, "run-1", 1, pi(t), "done", 1);
  t.run(31, "run-2", 2, COORD, "done", 2);
  t.run(31, "run-3", 3, pi(t, "alpha"), "done", 3);
  t.store.appendRunEvent("run-1", "report_progress", { message: "one" });
  t.store.appendRunEvent("run-1", "report_progress", { message: "two" });
  t.store.appendRunEvent("run-2", "report_progress", { message: "three" });
  t.store.appendRunEvent("run-3", "report_progress", { message: "four" });
  return t;
}

describe("item logs", () => {
  test("AC-3.1 each event names the machine of its own run", async () => {
    const t = await logs31();
    const { lines } = await t.cli("item", "logs", "repo:31");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\S+ \[refinement\/producer\] on pi report_progress: one$/);
    expect(lines[1]).toMatch(/ on pi report_progress: two$/);
    expect(lines[2]).toMatch(/ on coordinator report_progress: three$/);
    expect(lines[3]).toMatch(/ on alpha report_progress: four$/);
    expect(lines[0]).not.toContain("coordinator");
  });

  test("AC-3.2 every event of a long log names the machine", async () => {
    const t = await served();
    t.run(37, "run-37", 1, pi(t));
    for (let index = 0; index < 501; index += 1) t.store.appendRunEvent("run-37", "tool", { n: index });
    const { lines } = await t.cli("item", "logs", "repo:37");
    expect(lines).toHaveLength(501);
    expect(lines.every((line) => line.includes(" on pi "))).toBe(true);
  });

  test("AC-3.3 and AC-4.2 name no machine without a workers endpoint", async () => {
    const t = await logs31({ workers: false });
    const { lines } = await t.cli("item", "logs", "repo:31");
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).toMatch(/^\S+ \[refinement\/producer\] report_progress: \w+$/);
    const events = (await t.cli("item", "logs", "repo:31", "--json")).lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const event of events) expect(event.machine).toBeNull();
  });

  test("AC-4.1 each --json line carries the machine and keeps its fields", async () => {
    const t = await logs31();
    const events = (await t.cli("item", "logs", "repo:31", "--json")).lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((event) => event.machine)).toEqual([{ kind: "worker", name: "pi" }, { kind: "worker", name: "pi" }, { kind: "coordinator" }, { kind: "worker", name: "alpha" }]);
    for (const event of events) expect(Object.keys(event).sort()).toEqual(["createdAt", "id", "kind", "machine", "payload", "runId", "stageId", "type"]);
  });

  test("AC-7.3 events of runs without a recorded machine name none", async () => {
    const t = await served();
    t.run(40, "old-run", 1, undefined);
    t.run(40, "null-run", 2, null, "done", 2);
    t.run(40, "new-run", 3, pi(t), "done", 3);
    t.store.appendRunEvent("old-run", "tool", { a: 1 });
    t.store.appendRunEvent("old-run", "tool", { a: 2 });
    t.store.appendRunEvent("null-run", "tool", { a: 3 });
    t.store.appendRunEvent("new-run", "tool", { a: 4 });
    const { lines } = await t.cli("item", "logs", "repo:40");
    for (const line of lines.slice(0, 3)) expect(line).toMatch(/^\S+ \[refinement\/producer\] tool: \{"a":\d\}$/);
    expect(lines[3]).toContain(" on pi tool:");
    const events = (await t.cli("item", "logs", "repo:40", "--json")).lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.slice(0, 3).every((event) => "machine" in event && event.machine === null)).toBe(true);
    expect(events[3]!.machine).toEqual({ kind: "worker", name: "pi" });
  });
});

describe("status", () => {
  /** Items 31 (leased by pi), 32 (no lease) and 33 (leased by alpha), all running in refinement. */
  async function active(options: { workers?: boolean } = {}) {
    const t = await served({ ...options, active: [31, 32, 33].map((number) => ({ number, stageId: "refinement" })) });
    for (const number of [31, 32, 33]) t.running(number);
    t.lease(t.worker("pi").id, 31);
    t.lease(t.worker("alpha").id, 33);
    return t;
  }

  test("AC-5.1 names the machine of each running entry", async () => {
    const t = await active();
    const { lines } = await t.cli("status");
    expect(lines).toContain("  running repo:31 refinement on pi");
    expect(lines).toContain("  running repo:32 refinement on coordinator");
    expect(lines).toContain("  running repo:33 refinement on alpha");
  });

  test("AC-5.2 a stale or foreign lease names the coordinator", async () => {
    const t = await served({ active: [27, 29].map((number) => ({ number, stageId: "refinement" })) });
    t.running(27);
    t.running(29);
    const pi = t.worker("pi");
    t.issue(99);
    t.lease(pi.id, 99);
    t.lease(pi.id, 27, "verify");
    t.lease(pi.id, 29);
    t.current(29, null);
    const { out } = await t.cli("status");
    expect(out).toContain("running repo:27 refinement on coordinator");
    expect(out).toContain("running repo:29 refinement on coordinator");
    expect(out).not.toContain("on pi");
  });

  test("AC-5.3 an entry with no run row is the coordinator", async () => {
    const t = await served({ active: [{ number: 29, stageId: "refinement" }] });
    t.issue(29);
    expect((await t.cli("status")).lines).toContain("  running repo:29 refinement on coordinator");
  });

  test("AC-5.4 and AC-6.2 name no machine without a workers endpoint", async () => {
    const t = await served({ workers: false, active: [{ number: 27, stageId: "refinement" }] });
    t.running(27);
    t.lease(t.worker("pi").id, 27);
    expect((await t.cli("status")).lines).toContain("  running repo:27 refinement");
    const service = (JSON.parse((await t.cli("status", "--json")).out) as { service: { active: Array<Record<string, unknown>> } }).service;
    expect(service.active).toHaveLength(1);
    expect(service.active[0]).toMatchObject({ item: "repo:27", stage: "refinement" });
    expect(service.active[0]!.machine ?? null).toBeNull();
  });

  test("AC-6.1 --json carries machine per active entry and keeps the other keys", async () => {
    const t = await active();
    const { service } = JSON.parse((await t.cli("status", "--json")).out) as { service: Record<string, unknown> & { active: Array<Record<string, unknown>> } };
    expect(service.active).toEqual([
      { item: "repo:31", stage: "refinement", machine: { kind: "worker", name: "pi" } },
      { item: "repo:32", stage: "refinement", machine: { kind: "coordinator" } },
      { item: "repo:33", stage: "refinement", machine: { kind: "worker", name: "alpha" } },
    ]);
    for (const key of ["runners", "stopped", "steering", "openQuestions", "artifacts", "temporary"]) expect(service).toHaveProperty(key);
  });
});
