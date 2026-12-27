import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { CodeHostRegistry } from "../../src/codehost/registry";
import { configSchema } from "../../src/config/schema";
import type { ConveyorConfig } from "../../src/config/load";
import { localBackend } from "../../src/execution/local";
import type { EnvironmentProbe, ExecutionBackend } from "../../src/execution/types";
import type { PreflightAnswer } from "../../src/worker/job-protocol";
import { load } from "../config/run-access-fixture";

const directories: string[] = [];
const services: ConveyorService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close().catch(() => undefined);
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function configOf(root: string, requires?: Record<string, unknown>, image = true): ConveyorConfig {
  const parsed = configSchema.parse({
    settings: { database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, reconcileInterval: "1m", ...(image ? { image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" } } : {}) },
    sources: { github: { type: "github" } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", concurrency: 1, actions: [], "exit-gate": [{ id: "acknowledge", task: "item.followUps", manual: true }] }] } },
    repositories: { app: { source: "github", address: "owner/my-app", folder: root, pipeline: "default", ...(requires ? { requires } : {}) } },
    agents: {},
  });
  return { ...parsed, hash: "check-test", root, plans: [] };
}

const answer = (over: Partial<PreflightAnswer> = {}): PreflightAnswer => ({ imageId: "sha256:aaa", image: { ok: true }, sandbox: { ok: true }, servicesFailed: [], git: true, commands: {}, hosts: {}, harness: null, ...over });

function backend(workers: string[]) {
  const probed: EnvironmentProbe[] = [];
  const execution: ExecutionBackend = {
    ...localBackend,
    probeWorkers: () => workers.map((id) => ({ id, name: id, memory: undefined })),
    probe: async (probe) => { probed.push(probe); return answer({ commands: Object.fromEntries(probe.spec.commands.map((name) => [name, { found: false as const }])) }); },
  };
  return { execution, probed };
}

const github = { async repositoryVisibility() { return "private" as const; }, async ensureLabels() {}, async listIssues() { return []; }, async listSubIssues() { return []; }, async listDependencies() { return []; } };

async function start(root: string, config: ConveyorConfig, execution: ExecutionBackend) {
  const service = await ConveyorService.create(config, github as never, { codeHosts: new CodeHostRegistry(), execution });
  services.push(service);
  service.start();
  return service;
}

describe("environment checks at the service's start", () => {
  test("AC-1.1 AC-46.1 a repository is checked at start with nothing queued, and a restart that finds the same problem reports it once", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-env-"));
    directories.push(root);
    const first = backend(["w1"]);
    const one = await start(root, configOf(root, { commands: { dart: "any" } }), first.execution);
    await one.checkEnvironments();
    expect(first.probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
    const checks = one.store.environmentChecks();
    expect(checks.latest({ repositoryId: "app", environment: "script", workerId: "w1" })?.result).toBe("failed");
    expect(one.store.listIssues()).toEqual([]);
    await one.close();
    services.splice(0);
    const second = backend(["w1"]);
    const two = await start(root, configOf(root, { commands: { dart: "any" } }), second.execution);
    await two.checkEnvironments();
    // Unchanged configuration and a recent problem: nothing is checked again, nothing is reported again.
    expect(second.probed).toEqual([]);
    expect(two.store.events().read({ type: "environment.problemReported" })).toHaveLength(1);
    await two.close();
    services.splice(0);
    const third = backend(["w1"]);
    const changed = await start(root, configOf(root, { commands: { dart: "any", npm: "any" } }), third.execution);
    await changed.checkEnvironments();
    expect(third.probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
    expect(changed.store.environmentChecks().openProblems("app").map((problem) => problem.prerequisite).sort()).toEqual(["command:dart", "command:npm"]);
    expect(changed.store.events().read({ type: "environment.problemReported" })).toHaveLength(2);
  });

  test("AC-1.2 without a worker or without an image nothing is checked and no problem opens", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-env-"));
    directories.push(root);
    const none = backend([]);
    const service = await start(root, configOf(root), none.execution);
    await service.checkEnvironments();
    expect(none.probed).toEqual([]);
    expect(service.store.environmentChecks().openProblems("app")).toEqual([]);
    expect(service.store.environmentChecks().history("app")).toEqual([]);
    await service.close();
    services.splice(0);
    const imageless = backend(["w1"]);
    const host = await start(root, configOf(root, undefined, false), imageless.execution);
    await host.checkEnvironments();
    expect(imageless.probed).toEqual([]);
  });
});

describe("a restart that changes one environment's image", () => {
  test("AC-2.3 over the same database only the script environment is checked again, at its new image, and the agent's record stays", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-env-"));
    directories.push(root);
    const configured = async (scriptImage: string) => {
      const config = await load({ root: { containerRuntime: { engine: "podman" } }, repositories: { repo: { settings: { image: { reference: scriptImage, pull: "missing" } } } }, stages: { implementation: { image: { reference: "example.com/agent:1", pull: "missing" } } } });
      Object.assign(config.settings, { database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces") });
      return config;
    };
    const first = backend(["w1"]);
    const one = await start(root, await configured("example.com/tools:1"), first.execution);
    await one.checkEnvironments();
    expect(first.probed.map((probe) => `${probe.environment} ${probe.spec.image.reference}`).sort()).toEqual(["agent example.com/agent:1", "script example.com/tools:1"]);
    const checks = one.store.environmentChecks();
    const agentBefore = checks.latest({ repositoryId: "repo", environment: "agent", workerId: "w1" });
    expect(agentBefore).not.toBeNull();
    await one.close();
    services.splice(0);
    const second = backend(["w1"]);
    const two = await start(root, await configured("example.com/tools:2"), second.execution);
    await two.checkEnvironments();
    expect(second.probed.map((probe) => `${probe.environment} ${probe.spec.image.reference}`)).toEqual(["script example.com/tools:2"]);
    expect(two.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: "w1" })).toEqual(agentBefore);
    expect(two.store.environmentChecks().history("repo").filter((check) => check.environment === "script")).toHaveLength(2);
  });
});
