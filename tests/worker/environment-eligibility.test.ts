import { afterEach, describe, expect, test } from "bun:test";

import { EnvironmentChecker } from "../../src/environment/checker";
import { localBackend } from "../../src/execution/local";
import type { ExecutionBackend } from "../../src/execution/types";
import { joinCoordinator } from "../../src/worker/client";
import type { MachineSettings } from "../../src/worker/selection";
import { load } from "../config/run-access-fixture";
import { jobRequest, until, WORKER_FACTS, workerWorld } from "../support/worker-world";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe("which workers are checked", () => {
  test("AC-4.2 a worker that cannot take the repository's jobs is not checked and no problem is opened", async () => {
    const config = await load({ repositories: { repo: {} }, root: { image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" } } });
    const machines: Record<string, MachineSettings> = {};
    let visibility: "public" | "private" = "private";
    const w = await workerWorld(cleanups, { machines, visibility: () => visibility });
    const probed: string[] = [];
    const execution: ExecutionBackend = {
      ...localBackend,
      probeWorkers: () => w.coordinator.eligibleWorkers(jobRequest("check")),
      probe: async (_probe, worker) => { probed.push(worker); throw new Error("not reached"); },
    };
    const checker = new EnvironmentChecker({ config: () => config, checks: () => w.store.environmentChecks(), execution });

    // One without Podman, one draining, one for a public repository without `publicRepositories`.
    const bare = w.start(await joinCoordinator(w.url, w.enroll("bare")), { facts: { ...WORKER_FACTS, engine: null } });
    await bare.connected();
    const drained = await joinCoordinator(w.url, w.enroll("drained"));
    const draining = w.start(drained);
    await draining.connected();
    draining.client.drain();
    await until(() => w.presence(drained.workerId) === "draining");
    expect(w.coordinator.eligibleWorkers(jobRequest("check")).map((worker) => worker.name)).toEqual([]);
    await checker.pass();
    expect(probed).toEqual([]);
    expect(w.store.environmentChecks().history("repo")).toEqual([]);
    expect(w.store.environmentChecks().openProblems()).toEqual([]);

    visibility = "public";
    machines.pi = { publicRepositories: false };
    const pi = w.start(await joinCoordinator(w.url, w.enroll("pi")));
    await pi.connected();
    expect(w.coordinator.eligibleWorkers(jobRequest("check")).map((worker) => worker.name)).toEqual([]);
    await checker.pass();
    expect(probed).toEqual([]);
    expect(w.store.environmentChecks().history("repo")).toEqual([]);
    // The control: the same worker, once it accepts public repositories, is one to check.
    machines.pi = { publicRepositories: true };
    expect(w.coordinator.eligibleWorkers(jobRequest("check")).map((worker) => worker.name)).toEqual(["pi"]);
  });
});
