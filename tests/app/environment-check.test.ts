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
import { renderStatusComment } from "../../src/source/status-comment";
import { environmentWait } from "../../src/tasks/environment-wait";
import { load } from "../config/run-access-fixture";
import { dashboardViews } from "../support/dashboard";
import { renderDashboard } from "../support/render-dashboard";

const directories: string[] = [];
const services: ConveyorService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close().catch(() => undefined);
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function configOf(root: string, requires?: Record<string, unknown>, image = true, extra: Record<string, unknown> = {}): ConveyorConfig {
  const parsed = configSchema.parse({
    settings: { database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, reconcileInterval: "1m", ...(image ? { image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" } } : {}) },
    sources: { github: { type: "github" } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", concurrency: 1, actions: [], "exit-gate": [{ id: "acknowledge", task: "item.followUps", manual: true }] }] } },
    repositories: { app: { source: "github", address: "owner/my-app", folder: root, pipeline: "default", ...(requires ? { requires } : {}), ...extra } },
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

describe("a restart that changes one environment's configuration", () => {
  test("AC-2.3 over the same database a changed script image rechecks only the script environment, and the agent's record stays", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-env-"));
    directories.push(root);
    const configured = async (scriptImage: string) => {
      const config = await load({ root: { containerRuntime: { engine: "podman" } }, repositories: { repo: { settings: { image: { reference: scriptImage, pull: "missing" }, agentImage: { reference: "example.com/app:1", pull: "missing" } } } }, agents: { worker: {} } });
      Object.assign(config.settings, { database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces") });
      return config;
    };
    const first = backend(["w1"]);
    const one = await start(root, await configured("example.com/tools:1"), first.execution);
    await one.checkEnvironments();
    expect(first.probed.map((probe) => `${probe.environment} ${probe.spec.image.reference}`).sort()).toEqual(["agent example.com/app:1", "script example.com/tools:1"]);
    const agentBefore = one.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: "w1" });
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

describe("the engine's full message", () => {
  test("AC-1.1 AC-2.1 AC-3.1 an engine's full message shows redacted on the Repositories page and nowhere else", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-env-"));
    directories.push(root);
    const secret = "hunter2-very-secret";
    const message = `pull example.com/app:1 failed for admin:${secret}@registry.example.com: weird-failure token=abc123def`;
    const short = "the image example.com/app:1 is unavailable: the engine reported an error that is not listed here; see the worker's log";
    const { execution } = backend(["w1"]);
    execution.probe = async () => answer({ image: { ok: false, message, unbuilt: false } });
    const config = configOf(root, { services: ["db"] }, true, { services: { db: { image: { reference: "example.com/db:1" }, ports: [5432], readiness: { command: ["true"], interval: "1s", timeout: "5s" }, values: { PASSWORD: secret } } } });
    const service = await start(root, config, execution);
    await service.checkEnvironments();

    const view = dashboardViews(service).dashboard("csrf", { view: "repositories", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null, repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null });
    const redacted = "pull example.com/app:1 failed for admin:[redacted]@registry.example.com: weird-failure token=[redacted]";
    const problems = view.repositories!.find((repository) => repository.id === "app")!.environment!.problems;
    expect(problems.find((problem) => problem.prerequisite === "script:image")).toMatchObject({ detail: short, engineMessage: redacted });
    const dialog = renderDashboard({ ...view, view: "setup", repositoryDialog: "app" });
    expect(dialog).toContain(short);
    expect(dialog).toContain(`Engine message: ${redacted}`);
    expect(dialog).not.toContain(secret);
    expect(renderDashboard({ ...view, view: "repositories" })).not.toContain(secret);

    const wait = environmentWait(service.store, { repositoryId: "app", issueId: "app#1", needs: { environment: "script", services: [] } });
    if (wait?.status !== "pending") throw new Error("the item should wait");
    const comment = renderStatusComment({ issue: { number: 1, title: "Add search", state: "open" }, stage: "implementation", state: "Waiting", status: wait.message });
    expect(comment).toContain(`Waiting for the environment: ${short}`);
    for (const other of ["weird-failure", "registry.example.com", "[redacted]", "abc123def", secret]) expect(comment).not.toContain(other);

    const database = service.store.sqlite();
    const dump = JSON.stringify(["environment_checks", "environment_problems", "environment_waits", "events"].map((table) => database.query(`SELECT * FROM ${table}`).all())) + JSON.stringify(service.store.events().read({}));
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain("abc123def");
    expect(JSON.stringify(service.store.events().read({}))).not.toContain("weird-failure");
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(JSON.stringify(view)).not.toContain("abc123def");
  });
});
