import { describe, expect, test } from "bun:test";

import { checkNeeds } from "../../src/environment/needs";
import type { EnvironmentProbe, ExecutionBackend } from "../../src/execution/types";
import type { PreflightAnswer } from "../../src/worker/job-protocol";
import { localBackend } from "../../src/execution/local";
import { load } from "../config/run-access-fixture";

const answer = (over: Partial<PreflightAnswer> = {}): PreflightAnswer => ({
  imageId: "sha256:aaa", image: { ok: true }, sandbox: { ok: true }, servicesFailed: [], git: true, commands: {}, hosts: {}, harness: null, ...over,
});

function backend(workers: string[], respond: (probe: EnvironmentProbe, worker: string, signal?: AbortSignal) => Promise<PreflightAnswer> | PreflightAnswer) {
  const probes: Array<{ probe: EnvironmentProbe; worker: string }> = [];
  const execution: ExecutionBackend = {
    ...localBackend,
    probeWorkers: () => workers.map((id) => ({ id, name: id, memory: { total: 8 * 1024 ** 3 } })),
    probe: async (probe, worker, signal) => { probes.push({ probe, worker }); return respond(probe, worker, signal); },
  };
  return { execution, probes };
}

/** A repository whose implementation stage (the one gated on a pushed branch) runs the given agents. */
async function world(agents: Record<string, { settings?: Record<string, unknown> }>, run: string[] = Object.keys(agents)) {
  const config = await load({
    root: { agentImage: { reference: "example.com/agent:1" } },
    repositories: { repo: { stages: ["planning", "implementation"], extra: { agentEgress: { httpsHosts: [] } } } },
    agents,
    actions: [{ task: "agent.run", with: { agents: run } }],
  });
  const stage = config.pipelines!.repo!.stages.find((one) => one.id === "implementation")!;
  (stage as { exitGate: unknown }).exitGate = [{ task: "workspace.pushed" }];
  return config;
}

const hostsOf = (names: string[]) => (probe: EnvironmentProbe) => Object.fromEntries(names.map((host) => [host, probe.spec.httpsHosts?.includes(host) ?? false]));

describe("needs check", () => {
  test("AC-2.2 probes each implementation agent under its own network policy", async () => {
    const config = await world({ a: { settings: { httpsHosts: ["pub.dev"] } }, b: {}, planner: { settings: { httpsHosts: ["pub.dev"] } } }, ["a", "b"]);
    const { execution, probes } = backend(["w1"], (probe) => answer({ hosts: hostsOf(["pub.dev"])(probe) }));
    expect(await checkNeeds(config, "repo", execution, { commands: [], hosts: ["pub.dev"] })).toEqual({ status: "missing", commands: [], hosts: ["pub.dev"] });
    expect(probes).toHaveLength(2);
    expect(probes.map(({ probe }) => probe.spec.httpsHosts?.includes("pub.dev")).sort()).toEqual([false, true]);
    const both = await world({ a: { settings: { httpsHosts: ["pub.dev"] } }, b: { settings: { httpsHosts: ["pub.dev"] } } });
    expect(await checkNeeds(both, "repo", backend(["w1"], (probe) => answer({ hosts: hostsOf(["pub.dev"])(probe) })).execution, { commands: [], hosts: ["pub.dev"] })).toEqual({ status: "available" });
  });

  test("AC-2.4 judges needs across workers", async () => {
    const config = await world({ a: {} });
    const found = answer({ commands: { dart: { found: true, version: "3" } } });
    const lacking = answer({ commands: { dart: { found: false } } });
    expect(await checkNeeds(config, "repo", backend(["w1", "w2"], (_, worker) => (worker === "w1" ? lacking : found)).execution, { commands: ["dart"], hosts: [] })).toEqual({ status: "available" });
    expect(await checkNeeds(config, "repo", backend(["w1", "w2"], () => lacking).execution, { commands: ["dart"], hosts: [] })).toEqual({ status: "missing", commands: ["dart"], hosts: [] });
    const third = await checkNeeds(config, "repo", backend(["w1", "w2"], (_, worker) => { if (worker === "w2") throw new Error("gone"); return lacking; }).execution, { commands: ["dart"], hosts: [] });
    expect(third.status).toBe("inconclusive");
    expect(third).not.toHaveProperty("commands");
  });

  test("AC-4.2 an unstartable container is inconclusive", async () => {
    const config = await world({ a: {} });
    const needs = { commands: ["dart"], hosts: ["pub.dev"] };
    const image = await checkNeeds(config, "repo", backend(["w1"], () => answer({ image: { ok: false, message: "no such image", unbuilt: false } })).execution, needs);
    expect(image).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("no such image") });
    const sandbox = await checkNeeds(config, "repo", backend(["w1"], () => answer({ sandbox: { ok: false, message: "no sandbox" } })).execution, needs);
    expect(sandbox).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("no sandbox") });
  });

  test("AC-4.3 a probe that never answers before the run is aborted is inconclusive", async () => {
    const config = await world({ a: {} });
    // The run's own AbortSignal ends the wait (the time limit aborts the same signal), so no clock is involved.
    const run = new AbortController();
    const { execution } = backend(["w1"], (_, __, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
      run.abort();
    }));
    const outcome = await checkNeeds(config, "repo", execution, { commands: ["dart"], hosts: [] }, { signal: run.signal });
    expect(outcome.status).toBe("inconclusive");
    const throwing = await checkNeeds(config, "repo", backend(["w1"], () => { throw new Error("boom"); }).execution, { commands: ["dart"], hosts: [] });
    expect(throwing.status).toBe("inconclusive");
  });

  test("AC-4.4 an unobserved host leaves the check inconclusive", async () => {
    const config = await world({ a: {} });
    const { execution } = backend(["w1"], () => answer({ commands: { dart: { found: false } }, hosts: null }));
    expect(await checkNeeds(config, "repo", execution, { commands: ["dart"], hosts: ["pub.dev"] })).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("pub.dev") });
  });
});
