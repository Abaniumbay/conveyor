import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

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
    expect(agentProbes.length).toBe(1);
    expect(owner(agentProbes[0]!)).toBe(w.identity.workerId);
    const agentRun = calls.find((call) => call.some((argument) => argument.startsWith("conveyor-agent-")) && !probes.includes(call))!;
    expect(agentRun).toBeDefined();
    expect(calls.indexOf(agentProbes[0]!)).toBeLessThan(calls.indexOf(agentRun));
    expect(owner(agentRun)).toBe(w.identity.workerId);
    expect(w.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: w.identity.workerId })?.completedAt).toBeTruthy();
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
