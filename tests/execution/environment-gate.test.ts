import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { OK, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";

setDefaultTimeout(60_000);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const world = (options?: RemoteWorldOptions) => remoteWorld(cleanups, options);

const state = { repositoryId: "repo", environment: "script" as const, workerId: "", fingerprint: "f", imageId: "" };
const outcome = (id: string, status: "passed" | "failed") => ({ id, status, detail: status === "failed" ? `the command ${id.slice(8)} is missing` : "ok" });
const record = (w: Awaited<ReturnType<typeof world>>, ...outcomes: ReturnType<typeof outcome>[]) =>
  w.store.environmentChecks().record({ ...state, startedAt: new Date().toISOString(), result: outcomes.some((entry) => entry.status === "failed") ? "failed" : "healthy", prerequisites: outcomes });

describe("a step whose environment has a confirmed failure", () => {
  test("AC-34.2: it waits before anything starts and names the failed prerequisite, without a stop", async () => {
    const w = await world();
    record(w, outcome("command:lizard", "failed"));
    const result = await w.run(OK);
    expect(result).toMatchObject({ status: "pending", unlimited: true, message: "Waiting for the environment: the command lizard is missing" });
    expect(await w.runs()).toEqual([]);
    expect(w.executions()).toEqual([]);
    expect(w.store.workers().activeLeases()).toEqual([]);
    expect(w.startedHere).toEqual([]);
    expect(w.store.events().read({ type: "step.started" })).toEqual([]);
  });

  test("AC-36.1: waiting passes through no stop: nothing is recorded as stopped and the item stays active", async () => {
    const w = await world();
    record(w, outcome("command:lizard", "failed"));
    for (let pass = 0; pass < 3; pass += 1) expect(await w.run(OK)).toMatchObject({ status: "pending", unlimited: true });
    expect(w.store.events().read({}).filter((event) => /stop|retry|fail/i.test(event.type) && !event.type.startsWith("environment.")).map((event) => event.type)).toEqual([]);
  });

  test("AC-43: items waiting on the same problem share its one record", async () => {
    const w = await world();
    record(w, outcome("command:lizard", "failed"));
    await w.run(OK);
    expect(w.store.environmentChecks().openProblems("repo")).toHaveLength(1);
    expect(w.store.environmentChecks().waiters(w.store.environmentChecks().openProblems("repo")[0]!.id)).toEqual(["i1"]);
  });

  test("AC-39: once a recheck passes the prerequisite the step runs", async () => {
    const w = await world();
    record(w, outcome("command:lizard", "failed"));
    expect(await w.run(OK)).toMatchObject({ status: "pending" });
    record(w, outcome("command:lizard", "passed"));
    expect(await w.run(OK)).toMatchObject({ status: "pass" });
    expect(w.store.environmentChecks().waitsOf("i1")).toEqual([]);
  });

  test("AC-37: a failure of a service the step does not list leaves it eligible", async () => {
    const w = await world();
    record(w, outcome("service:postgres", "failed"));
    expect(await w.run(OK)).toMatchObject({ status: "pass" });
  });

  test("AC-29: a host-only step is unaffected by container problems, a sandboxed one of the same repository waits", async () => {
    const w = await world();
    record(w, outcome("script:image", "failed"), outcome("script:sandbox", "failed"));
    expect(await w.run(OK)).toMatchObject({ status: "pending", message: expect.stringContaining("Waiting for the environment") });
    expect(await w.run(OK, { step: { sandbox: false } })).toMatchObject({ status: "pass" });
  });

  test("AC-38: a failure of another worker leaves the step eligible while every worker failing makes it wait", async () => {
    const w = await world();
    const other = { ...state, workerId: "worker-a" };
    const mine = { ...state, workerId: "worker-b" };
    const failed = { startedAt: new Date().toISOString(), result: "failed" as const, prerequisites: [outcome("command:dart", "failed")] };
    w.store.environmentChecks().record({ ...other, ...failed });
    w.store.environmentChecks().record({ ...mine, startedAt: failed.startedAt, result: "healthy", prerequisites: [outcome("command:dart", "passed")] });
    expect(await w.run(OK)).toMatchObject({ status: "pass" });
    w.store.environmentChecks().record({ ...mine, ...failed });
    expect(await w.run(OK)).toMatchObject({ status: "pending", message: expect.stringContaining("dart") });
    expect(w.store.environmentChecks().openProblems("repo").length).toBe(2);
  });
});
