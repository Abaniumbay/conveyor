import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { OK } from "../support/remote-world";
import { agentWorld } from "../support/remote-agent-world";

setDefaultTimeout(60_000);
const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
});

type World = Awaited<ReturnType<typeof agentWorld>>;
const check = (w: World, environment: "agent" | "script", ...outcomes: Array<[string, "passed" | "failed", string]>) => w.store.environmentChecks().record({
  repositoryId: "repo", environment, workerId: "", fingerprint: `f-${environment}`, imageId: "", startedAt: new Date().toISOString(),
  result: outcomes.some(([, status]) => status === "failed") ? "failed" : "healthy",
  prerequisites: outcomes.map(([id, status, detail]) => ({ id, status, detail })),
});

describe("an agent run whose environment has a confirmed failure", () => {
  test("AC-34.1 it waits before any run or container starts", async () => {
    const w = await agentWorld(cleanups);
    check(w, "agent", ["command:dart", "failed", "the command dart is missing"]);
    for (let pass = 0; pass < 3; pass += 1) {
      expect(await w.run(`printf '{"outcome":"success","summary":"ok"}'`)).toMatchObject({ status: "pending", unlimited: true, message: "Waiting for the environment: the command dart is missing" });
    }
    expect(await w.starts()).toBe(0);
    expect(w.runsOf()).toEqual([]);
    expect(await w.runs()).toEqual([]);
    expect(w.startedHere).toEqual([]);
  });

  test("AC-37.2 an expired agent login does not hold script-only work, while the agent waits naming the login", async () => {
    const w = await agentWorld(cleanups);
    check(w, "agent", ["login:claude-code", "failed", "the claude-code login has expired"]);
    expect(await w.script(OK)).toMatchObject({ status: "pass" });
    expect(await w.run(`printf '{"outcome":"success","summary":"ok"}'`)).toMatchObject({ status: "pending", message: expect.stringContaining("login has expired") });
  });

  test("AC-39.2 it stays waiting while another needed prerequisite still fails, and says which", async () => {
    const w = await agentWorld(cleanups);
    check(w, "agent", ["command:dart", "failed", "the command dart is missing"], ["command:npm", "failed", "the command npm is missing"]);
    expect(await w.run(`true`)).toMatchObject({ status: "pending" });
    check(w, "agent", ["command:dart", "passed", "ok"], ["command:npm", "failed", "the command npm is missing"]);
    const still = await w.run(`true`);
    expect(still).toMatchObject({ status: "pending", message: "Waiting for the environment: the command npm is missing" });
    expect(await w.starts()).toBe(0);
  });
});
