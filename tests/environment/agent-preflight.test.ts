import path from "node:path";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { joinCoordinator } from "../../src/worker/client";
import { agentWorld } from "../support/remote-agent-world";

setDefaultTimeout(60_000);
const cleanups: (() => unknown)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const result = JSON.stringify({ type: "result", session_id: "s1", structured_output: { version: 1, outcome: "success", status: "done", summary: "done", reason: null, metrics: {}, artifacts: [] }, usage: {} });
const owner = (call: string[]) => call.find((argument) => argument.startsWith("conveyor.owner="))?.slice("conveyor.owner=".length);

describe("the preflight of an agent run", () => {
  test("AC-7.1 an agent run first waits for its environment's check, which runs in the worker's own podman before the run's container and never on the coordinator", async () => {
    const w = await agentWorld(cleanups, { environment: true });
    expect(await w.run(`cat > /dev/null; printf '%s\\n' '${result}'`)).toMatchObject({ status: "pass" });
    const calls = (await w.podman.calls()).filter((call) => call[0] === "run");
    const probes = await w.probes();
    const agentProbes = probes.filter((call) => call.some((argument) => argument.startsWith("conveyor-agent-")));
    // The check's probe and the start of the harness through the run's own launch.
    expect(agentProbes.length).toBe(2);
    expect(owner(agentProbes[0]!)).toBe(w.identity.workerId);
    const agentRun = calls.find((call) => call.some((argument) => argument.startsWith("conveyor-agent-")) && !probes.includes(call))!;
    for (const probe of agentProbes) expect(owner(probe)).toBe(w.identity.workerId);
    expect(agentRun).toBeDefined();
    for (const probe of agentProbes) expect(calls.indexOf(probe)).toBeLessThan(calls.indexOf(agentRun));
    expect(owner(agentRun)).toBe(w.identity.workerId);
    expect(w.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: w.identity.workerId })?.completedAt).toBeTruthy();
    expect(w.startedHere).toEqual([]);
  });

  test("AC-11.1 the agent preflight mounts the working folder as the agent run does: writable for a workspace-write agent", async () => {
    const w = await agentWorld(cleanups, { environment: true });
    expect(await w.run(`cat > /dev/null; printf '%s\\n' '${result}'`)).toMatchObject({ status: "pass" });
    const calls = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    const workspace = (call: string[]) => call.filter((argument, at) => call[at - 1] === "--volume" && argument.split(":")[1] === "/workspace").map((argument) => (argument.endsWith(":ro") ? "read-only" : "writable"));
    const isProbe = (call: string[]) => call.some((argument) => /^conveyor-pod-agentcheck-/.test(argument));
    const probe = calls.find(isProbe)!;
    const run = calls.find((call) => !isProbe(call))!;
    expect(workspace(run)).toEqual(["writable"]);
    expect(workspace(probe)).toEqual(workspace(run));
  });

  test("AC-7.1 with two workers only the one that has the run's harness is checked, and no run container starts on either until its check ends", async () => {
    const w = await agentWorld(cleanups, { environment: true });
    // A second worker that has no harness at all: it cannot take the run, so it must never be asked to check it.
    const pi = await joinCoordinator(w.url, w.enroll("bare"));
    await w.startWorker(pi, path.join(w.base, "second"), {});
    const running = w.run(`${w.wait("go")}; cat > /dev/null; printf '%s\\n' '${result}'`);
    // The check holds in the harness's start through the run's launch, which waits for the test.
    for (let waited = 0; (await w.starts()) === 0; waited += 20) {
      if (waited > 20_000) throw new Error("the harness check never started");
      await Bun.sleep(20);
    }
    const during = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    const isProbe = (call: string[]) => call.some((argument) => /^conveyor-pod-agentcheck-/.test(argument));
    expect(during.filter((call) => !isProbe(call) && call.some((argument) => argument.startsWith("conveyor-agent-")))).toEqual([]);
    expect(new Set(during.map(owner))).toEqual(new Set([w.identity.workerId]));
    await w.tell("go");
    expect(await running).toMatchObject({ status: "pass" });
    const all = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    expect(all.some((call) => owner(call) === pi.workerId)).toBe(false);
    expect(w.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: pi.workerId })).toBeNull();
    expect(w.startedHere).toEqual([]);
  });

  test("AC-7.2 with no worker the agent run waits with the worker message and no preflight runs, here or anywhere", async () => {
    const w = await agentWorld(cleanups, { environment: true, noWorker: true });
    expect(await w.run(`cat > /dev/null; printf '%s\\n' '${result}'`)).toMatchObject({ status: "pending", message: expect.stringContaining("Waiting for a worker") });
    expect(w.startedHere).toEqual([]);
    expect(await w.probes()).toEqual([]);
    expect(w.store.environmentChecks().history("repo")).toEqual([]);
  });
});
