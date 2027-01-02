import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CheckInput } from "../../src/db/environment-checks";
import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  setSystemTime();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const file = async () => path.join(await mkdtemp(path.join(tmpdir(), "conveyor-environment-")).then((directory) => (directories.push(directory), directory)), "db.sqlite");
const KEY = { repositoryId: "app", environment: "agent" as const, workerId: "w1" };
const STATE = { ...KEY, fingerprint: "f1", imageId: "sha256:aaa" };
const check = (...failed: string[]): CheckInput => ({
  ...STATE,
  startedAt: new Date().toISOString(),
  result: failed.length > 0 ? "failed" : "healthy",
  prerequisites: [{ id: "git", status: "passed", detail: "git 2.40" }, ...failed.map((id) => ({ id, status: "failed" as const, detail: `${id} is missing` }))],
});
const reports = (store: ConveyorStore) => store.events().read({ type: "environment.problemReported" });

describe("the engine message of a problem", () => {
  test("AC-1.3 a confirmation replaces it and one without a message clears it", async () => {
    const store = await ConveyorStore.open(await file());
    const record = (engineMessage?: string) => store.environmentChecks().record({ ...STATE, startedAt: new Date().toISOString(), result: "failed", prerequisites: [{ id: "script:image", status: "failed", detail: "the image is unavailable", ...(engineMessage === undefined ? {} : { engineMessage }) }] });
    const seen: Array<string | null> = [];
    for (const message of ["first message", "second message", undefined]) {
      record(message);
      const [problem] = store.environmentChecks().openProblems("app");
      expect(store.environmentChecks().problem(problem!.id)!.engineMessage).toBe(problem!.engineMessage);
      seen.push(problem!.engineMessage);
    }
    expect(seen).toEqual(["first message", "second message", null]);
    const problems = store.environmentChecks().openProblems("app");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ attempts: 3, detail: "the image is unavailable" });
    store.close();
  });
});

describe("environment problems", () => {
  test("AC-42/AC-43: a confirmed problem is reported once and items waiting on it share one record", async () => {
    const store = await ConveyorStore.open(await file());
    const { opened } = store.environmentChecks().record(check("command:dart"));
    expect(opened).toHaveLength(1);
    const [problem] = store.environmentChecks().openProblems("app");
    for (const issue of ["app:1", "app:2", "app:3"]) store.environmentChecks().wait(issue, problem!.id);
    store.environmentChecks().wait("app:1", problem!.id);
    expect(store.environmentChecks().openProblems("app")).toHaveLength(1);
    expect(store.environmentChecks().waiters(problem!.id)).toEqual(["app:1", "app:2", "app:3"]);
    expect(reports(store)).toHaveLength(1);
    expect(reports(store)[0]!.payload).toMatchObject({ prerequisite: "command:dart", detail: "command:dart is missing" });
    store.close();
  });

  test("AC-44/AC-45: another waiter and a repeat check send no further report; the confirmation time advances", async () => {
    const store = await ConveyorStore.open(await file());
    store.environmentChecks().record(check("command:dart"));
    const [first] = store.environmentChecks().openProblems("app");
    setSystemTime(new Date(Date.now() + 5));
    store.environmentChecks().wait("app:9", first!.id);
    store.environmentChecks().record(check("command:dart"));
    const [again] = store.environmentChecks().openProblems("app");
    expect(again!.id).toBe(first!.id);
    expect(again!.attempts).toBe(2);
    expect(again!.lastConfirmedAt > first!.lastConfirmedAt).toBe(true);
    expect(reports(store)).toHaveLength(1);
    store.close();
  });

  test("AC-46: a restart with the problem still open reports nothing again", async () => {
    const name = await file();
    const first = await ConveyorStore.open(name);
    first.environmentChecks().record(check("command:dart"));
    first.close();
    const second = await ConveyorStore.open(name);
    second.environmentChecks().record(check("command:dart"));
    expect(reports(second)).toHaveLength(1);
    expect(second.environmentChecks().openProblems("app")).toHaveLength(1);
    second.close();
  });

  test("AC-47: checks of the agent and script environments confirming the same prerequisite together make one problem and one report", async () => {
    const store = await ConveyorStore.open(await file());
    const script = { ...check("command:dart"), environment: "script" as const };
    await Promise.all([Promise.resolve().then(() => store.environmentChecks().record(check("command:dart"))), Promise.resolve().then(() => store.environmentChecks().record(script))]);
    expect(store.environmentChecks().openProblems("app")).toHaveLength(1);
    expect(reports(store)).toHaveLength(1);
    store.close();
  });

  test("AC-48: the same prerequisite failing again after it was resolved is reported anew and the history keeps both", async () => {
    const store = await ConveyorStore.open(await file());
    store.environmentChecks().record(check("command:dart"));
    const { resolved } = store.environmentChecks().record(check());
    expect(resolved).toHaveLength(0);
    store.environmentChecks().record({ ...check(), prerequisites: [{ id: "command:dart", status: "passed", detail: "dart 3.5" }] });
    expect(store.environmentChecks().openProblems("app")).toHaveLength(0);
    store.environmentChecks().record(check("command:dart"));
    expect(reports(store)).toHaveLength(2);
    expect(store.environmentChecks().occurrences("app", "command:dart").map((problem) => problem.resolvedAt !== null)).toEqual([true, false]);
    store.close();
  });

  test("AC-33: an inconclusive check neither resolves nor reports an open problem", async () => {
    const store = await ConveyorStore.open(await file());
    store.environmentChecks().record(check("command:dart"));
    const [problem] = store.environmentChecks().openProblems("app");
    store.environmentChecks().wait("app:1", problem!.id);
    store.environmentChecks().record({ ...check(), result: "inconclusive", prerequisites: [{ id: "command:dart", status: "passed", detail: "passed" }] });
    expect(store.environmentChecks().openProblems("app")).toHaveLength(1);
    expect(store.environmentChecks().waitsOf("app:1")).toHaveLength(1);
    expect(store.events().read({ type: "environment.problemResolved" })).toHaveLength(0);
    expect(reports(store)).toHaveLength(1);
    expect(store.environmentChecks().latest(KEY)!.result).toBe("inconclusive");
    store.close();
  });

  test("AC-39: a later conclusive pass resolves the problem and the item no longer waits", async () => {
    const store = await ConveyorStore.open(await file());
    store.environmentChecks().record(check("command:dart", "command:npm"));
    for (const problem of store.environmentChecks().openProblems("app")) store.environmentChecks().wait("app:1", problem.id);
    store.environmentChecks().record({ ...check(), prerequisites: [{ id: "command:dart", status: "passed", detail: "ok" }, { id: "command:npm", status: "failed", detail: "command:npm is missing" }], result: "failed" });
    expect(store.environmentChecks().waitsOf("app:1").map((problem) => problem.prerequisite)).toEqual(["command:npm"]);
    store.environmentChecks().record({ ...check(), prerequisites: [{ id: "command:npm", status: "passed", detail: "ok" }] });
    expect(store.environmentChecks().waitsOf("app:1")).toEqual([]);
    store.close();
  });

  test("AC-41: a result for a replaced environment changes nothing for the replacement", async () => {
    const store = await ConveyorStore.open(await file());
    store.environmentChecks().setCurrent(STATE);
    expect(store.environmentChecks().setCurrent(STATE)).toBe(false);
    const replacement = { ...STATE, fingerprint: "f2", imageId: "sha256:bbb" };
    expect(store.environmentChecks().setCurrent(replacement)).toBe(true);
    store.environmentChecks().record({ ...check(), ...replacement });
    // The late failing result of the old environment.
    expect(store.environmentChecks().record(check("command:dart")).recorded).toBe(false);
    expect(store.environmentChecks().openProblems("app")).toHaveLength(0);
    expect(store.environmentChecks().latest(KEY)!.fingerprint).toBe("f2");
    // A failure of the replacement is not cleared by a late pass of the old one.
    store.environmentChecks().record({ ...check("command:dart"), ...replacement });
    expect(store.environmentChecks().record({ ...check(), prerequisites: [{ id: "command:dart", status: "passed", detail: "ok" }] }).recorded).toBe(false);
    expect(store.environmentChecks().openProblems("app")).toHaveLength(1);
    store.close();
  });

  test("AC-3: the record of an earlier digest stays as history", async () => {
    const store = await ConveyorStore.open(await file());
    store.environmentChecks().record(check());
    store.environmentChecks().record({ ...check(), imageId: "sha256:bbb" });
    expect(store.environmentChecks().history("app").map((record) => record.imageId).sort()).toEqual(["sha256:aaa", "sha256:bbb"]);
    store.close();
  });
});

describe("an environment-neutral prerequisite seen by two environments", () => {
  test("AC-47 AC-33: the agent failing and the script passing keeps one open problem, which only the agent's gate meets", async () => {
    const store = await ConveyorStore.open(await file());
    const checks = store.environmentChecks();
    const script = { ...STATE, environment: "script" as const };
    checks.setCurrent(STATE);
    checks.setCurrent(script);
    const host = (status: "passed" | "failed") => [{ id: "host:registry.example.com", status, detail: "registry.example.com is unreachable" }];
    const startedAt = new Date().toISOString();
    checks.record({ ...STATE, startedAt, result: "failed", prerequisites: host("failed") });
    const passed = checks.record({ ...script, startedAt, result: "healthy", prerequisites: host("passed") });
    expect(passed.resolved).toEqual([]);
    expect(checks.openProblems("app").map((problem) => problem.prerequisite)).toEqual(["host:registry.example.com"]);
    const { blockingProblems, workerHasProblem } = await import("../../src/tasks/environment-wait");
    expect(blockingProblems(store, "app", { environment: "agent", services: [] })).toHaveLength(1);
    expect(blockingProblems(store, "app", { environment: "script", services: [] })).toEqual([]);
    expect(workerHasProblem(store, "app", "w1", { environment: "script", services: [] })).toBe(false);
    expect(workerHasProblem(store, "app", "w1", { environment: "agent", services: [] })).toBe(true);
    // Once the agent passes too, the problem resolves.
    const fixed = checks.record({ ...STATE, startedAt, result: "healthy", prerequisites: host("passed") });
    expect(fixed.resolved).toHaveLength(1);
  });
});

describe("what a check did not observe", () => {
  test("AC-33 AC-39 AC-47: a later check of the other environment passing the host, after the agent's sandbox failure hid it, does not close the problem or report it again", async () => {
    const store = await ConveyorStore.open(await file());
    const checks = store.environmentChecks();
    const script = { ...STATE, environment: "script" as const };
    checks.setCurrent(STATE);
    checks.setCurrent(script);
    const host = (status: "passed" | "failed") => [{ id: "host:registry.example.com", status, detail: "registry.example.com is unreachable" }];
    const startedAt = new Date().toISOString();
    checks.record({ ...STATE, startedAt, result: "failed", prerequisites: host("failed") });
    // The agent's sandbox then fails: the check observes no host at all.
    checks.record({ ...STATE, startedAt, result: "failed", prerequisites: [{ id: "agent:sandbox", status: "failed", detail: "cannot start" }] });
    expect(checks.failsIn(STATE, "host:registry.example.com")).toBe(true);
    const passed = checks.record({ ...script, startedAt, result: "healthy", prerequisites: host("passed") });
    expect(passed.resolved).toEqual([]);
    expect(checks.openProblems("app").map((problem) => problem.prerequisite)).toContain("host:registry.example.com");
    // The sandbox recovers and the host is still down: one occurrence, one report.
    checks.record({ ...STATE, startedAt, result: "failed", prerequisites: host("failed") });
    expect(checks.occurrences("app", "host:registry.example.com")).toHaveLength(1);
    expect(store.events().read({ type: "environment.problemReported" }).filter((event) => (event.payload as { prerequisite: string }).prerequisite === "host:registry.example.com")).toHaveLength(1);
    store.close();
  });

  test("AC-33 AC-45: a failed observation stays the latest however many later checks observed nothing of the host", async () => {
    const store = await ConveyorStore.open(await file());
    const checks = store.environmentChecks();
    const script = { ...STATE, environment: "script" as const };
    checks.setCurrent(STATE);
    checks.setCurrent(script);
    const host = (status: "passed" | "failed") => [{ id: "host:registry.example.com", status, detail: "registry.example.com is unreachable" }];
    const startedAt = new Date().toISOString();
    checks.record({ ...STATE, startedAt, result: "failed", prerequisites: host("failed") });
    for (let index = 0; index < 60; index++) checks.record({ ...STATE, startedAt, result: "failed", prerequisites: [{ id: "agent:sandbox", status: "failed", detail: "cannot start" }] });
    expect(checks.failsIn(STATE, "host:registry.example.com")).toBe(true);
    expect(checks.record({ ...script, startedAt, result: "healthy", prerequisites: host("passed") }).resolved).toEqual([]);
    expect(checks.openProblems("app").map((problem) => problem.prerequisite)).toContain("host:registry.example.com");
    store.close();
  });

  test("AC-41 AC-39: a failure seen at a replaced image digest does not keep the problem open against the replacement", async () => {
    const store = await ConveyorStore.open(await file());
    const checks = store.environmentChecks();
    const script = { ...STATE, environment: "script" as const };
    checks.setCurrent(STATE);
    checks.setCurrent(script);
    const host = (status: "passed" | "failed") => [{ id: "host:registry.example.com", status, detail: "registry.example.com is unreachable" }];
    const startedAt = new Date().toISOString();
    checks.record({ ...STATE, startedAt, result: "failed", prerequisites: host("failed") });
    // The same configuration now selects another image digest, which the agent has not been checked at yet.
    checks.setCurrent({ ...STATE, imageId: "sha256:bbb" });
    expect(checks.failsIn(STATE, "host:registry.example.com")).toBeNull();
    expect(checks.record({ ...script, startedAt, result: "healthy", prerequisites: host("passed") }).resolved).toHaveLength(1);
    store.close();
  });

  test("AC-41: a check of an environment replaced since says nothing about the current one", async () => {
    const store = await ConveyorStore.open(await file());
    const checks = store.environmentChecks();
    checks.setCurrent(STATE);
    checks.record({ ...STATE, startedAt: new Date().toISOString(), result: "failed", prerequisites: [{ id: "command:dart", status: "failed", detail: "missing" }] });
    checks.setCurrent({ ...STATE, fingerprint: "f2" });
    expect(checks.failsIn(STATE, "command:dart")).toBeNull();
    store.close();
  });
});

describe("a job that two workers with different failures cannot take", () => {
  test("AC-34 AC-38: it waits when no checked worker is clear of every prerequisite it needs, and goes on when one is", async () => {
    const store = await ConveyorStore.open(await file());
    const checks = store.environmentChecks();
    const w2 = { ...STATE, workerId: "w2" };
    checks.setCurrent(STATE);
    checks.setCurrent(w2);
    const startedAt = new Date().toISOString();
    const result = (state: typeof STATE, failed: string[]) => checks.record({ ...state, startedAt, result: failed.length > 0 ? "failed" : "healthy", prerequisites: ["command:dart", "command:npm"].map((id) => ({ id, status: failed.includes(id) ? "failed" as const : "passed" as const, detail: `${id} is missing` })) });
    result(STATE, ["command:dart"]);
    result(w2, ["command:npm"]);
    const { blockingProblems } = await import("../../src/tasks/environment-wait");
    // Neither worker can take a job that needs both commands.
    expect(blockingProblems(store, "app", { environment: "agent", services: [] }).map((problem) => problem.prerequisite).sort()).toEqual(["command:dart", "command:npm"]);
    result(w2, []);
    expect(blockingProblems(store, "app", { environment: "agent", services: [] })).toEqual([]);
    store.close();
  });
});
