import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import type { ExecutionBackend, ExecutionProcess } from "../../src/execution/types";
import type { Harness } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const CRITERIA = "<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:a -->\n<!-- conveyor:acceptance-criteria:end -->\n";
const MEMORY = 64 * 1024 ** 2;
const FAILURE = `{"outcome":"failure","summary":"bad","reason":"two tests failed"}`;
const SUCCESS = `{"outcome":"success","summary":"ok"}`;

/** What a container's process did: what it printed, how it exited and whether the engine reported a kill for memory. */
interface Ending {
  stdout: string;
  exit: number;
  killed: boolean;
}

const streamOf = (text: string) => new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(new TextEncoder().encode(text)); controller.close(); } });

/** The execution port with a container engine behind it that ends every script step as `endings` say (the last one repeats). */
function engine(endings: Ending[]) {
  const started: string[] = [];
  const backend: ExecutionBackend = {
    async agent() { throw new Error("no agent runs here"); },
    async script(job) {
      const ending = endings[Math.min(started.length, endings.length - 1)]!;
      started.push(job.confinement);
      return {
        worker: { id: "w1", name: "pi" },
        container: { engine: "podman", memory: MEMORY },
        start: (): ExecutionProcess => ({ stdout: streamOf(ending.stdout), stderr: streamOf(""), exited: Promise.resolve(ending.exit), memoryKilled: ending.killed, terminate: () => undefined, kill: () => undefined }),
        close: async () => undefined,
      };
    },
  };
  return { backend, started };
}

/** A real service and stage executor over a real configuration; only the container engine is replaced. */
async function setup(endings: Ending[], stages: "alone" | "returns" | "agent") {
  const root = await shortTemporaryDirectory("cv-oom-", { visibleInSandbox: true });
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  await mkdir(repositoryPath);
  await mkdir(path.join(root, "config"));
  await writeFile(path.join(root, "config", "worker.md"), "Work.");
  await writeFile(path.join(root, "config", "check.ts"), "console.log('unused');\n");
  const check = (id: string, onFail: string) => `
          - id: ${id}
            concurrency: 1
            actions:
              - { id: run-${id}, task: script.run, with: { script: ./check.ts, recovery: replay-safe } }
            exit-gate: [{ id: gate-${id}, task: script.succeeded, with: { run: run-${id} }${onFail} }]`;
  await writeFile(path.join(root, "config", "config.yml"), `
settings:
  database: ${root}/state/db.sqlite
  logs: ${root}/state/logs
  workspaces: ${root}/state/workspaces
  artifacts: ${root}/state/artifacts
  image: { reference: example.com/app:1 }
  retries: { infrastructureAttempts: 2, usageLimitAttempts: unlimited, minBackoff: 20ms, maxBackoff: 40ms }
web: {}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./worker.md } }
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", needs-intervention: "conveyor:needs-intervention" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    stages:${stages === "agent" ? `
          - id: implementation
            concurrency: 1
            actions: [{ task: agent.run, with: { agent: worker } }]
            exit-gate: [{ task: item.criteriaDefined }]${check("verify", ", onFail: { return: implementation }")}` : stages === "returns" ? `${check("planning", "")}${check("implementation", ", onFail: { return: planning }")}` : check("implementation", "")}
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
`);
  const config = await loadConfig(path.join(root, "config", "config.yml"), createTaskRegistry());
  const store = await ConveyorStore.open(config.settings.database);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash });
  const labelWrites: string[][] = [];
  const toIssue = () => {
    const issue = store.getIssue("issue")!;
    return {
      id: issue.id, number: issue.sourceNumber, url: issue.sourceUrl, title: issue.title, body: issue.body,
      state: issue.sourceState, stateReason: issue.sourceStateReason, labels: issue.labels, updatedAt: issue.sourceUpdatedAt,
    };
  };
  const github = {
    async listIssues() { return [toIssue()]; },
    async getIssue() { return toIssue(); },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async collaboratorPermission() { return "write" as const; },
    async listSubIssues() { return []; },
    async listDependencies() { return []; },
    async replaceConveyorLabels(_address: string, _number: number, labels: string[]) {
      labelWrites.push([...labels]);
      const issue = store.getIssue("issue")!;
      store.upsertIssue({
        id: issue.id, repositoryId: issue.repositoryId, sourceNumber: issue.sourceNumber, sourceUrl: issue.sourceUrl, title: issue.title,
        body: issue.body, sourceState: issue.sourceState, labels, sourceUpdatedAt: new Date().toISOString(),
      });
    },
    async upsertStatusComment() { return 1; },
    async hasCommentWithMarker() { return false; },
    async addComment() { return 1; },
  };
  const fake = engine(endings);
  const harnessRuns: string[] = [];
  const harness: Harness = {
    id: "fake",
    capabilities: { sessionResume: false },
    profile: codexProfile,
    async run(input): Promise<RunEnvelope> {
      harnessRuns.push(path.basename(input.artifactsDirectory));
      return { stageResult: { outcome: "success", status: "done", summary: "Done", reason: null, metrics: {} }, sessionId: "sess-1", usage: { ...EMPTY_USAGE }, cost: { ...UNAVAILABLE_COST }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "" };
    },
  };
  const service = new ConveyorService(config, store, github as never, { execution: fake.backend, harnesses: { codex: harness } });
  const internals = service as unknown as Record<string, unknown>;
  internals.updateStatusComment = async () => {};
  internals.schedule = () => {};
  // The fixture's workspace lies outside the configured worktree root, so the lifecycle manager is modelled (as the agent service tests do).
  const workspace = path.join(root, "workspace");
  internals.workspaceManager = {
    create: async () => { await mkdir(workspace, { recursive: true }); await mkdir(`${workspace}.tmp`, { recursive: true }); return { path: workspace, branch: "conveyor/1-issue" }; },
    ensureScratch: async (folder: string) => { await mkdir(`${folder}.tmp`, { recursive: true }); },
    restore: async () => {}, remove: async () => {},
  };
  const delays: number[] = [];
  internals.retryLater = (_issueId: string, delayMs: number) => { delays.push(delayMs); };
  store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: CRITERIA,
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
  store.setQueueRank("issue", store.nextQueueRank());
  store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
  const enrollment = store.activateEnrollment("issue");
  await mkdir(workspace);
  await mkdir(`${workspace}.tmp`);
  store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: workspace, branch: "conveyor/1-r1-feature", status: "active" });
  const execute = () =>
    (internals.execute as (i: StoredIssue, s: AbortSignal) => Promise<void>).call(service, store.getIssue("issue")!, new AbortController().signal);
  return { service, store, labelWrites, delays, execute, started: fake.started, harnessRuns };
}

const CRASH: Ending = { stdout: "", exit: 3, killed: true };
const PROTOCOL_FAILURE: Ending = { stdout: FAILURE, exit: 0, killed: true };

describe("a script step whose container was killed for memory, in a real stage", () => {
  test("AC-1.2, AC-3.1, AC-4.1, AC-5.1, AC-6.1: a failed step stops the item for intervention with no retry, and says why", async () => {
    const { service, store, labelWrites, delays, execute, started } = await setup([CRASH], "alone");
    try {
      await execute();
      expect(store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
      expect(labelWrites.at(-1)).toContain("conveyor:needs-intervention");
      expect(labelWrites.at(-1)).not.toContain("conveyor:error");
      expect(delays).toEqual([]);
      expect(store.getIssue("issue")?.warning ?? "").not.toContain("will retry");
      expect(started).toEqual(["container"]);
      const reason = store.listConversationMessages("issue").map((message) => message.message).join("\n");
      expect(reason).toMatch(/out of memory/i);
      expect(reason).toContain("run-implementation");
      expect(reason).toContain("64MiB");
      expect(reason).toContain("settings.resources.memory");
      expect(reason).not.toMatch(/uncommitted changes/);
    } finally {
      await service.close();
    }
  });

  test("AC-2.2, AC-3.1: a reported failure does not follow the gate's route back to an earlier stage", async () => {
    const { service, store, execute, started } = await setup([PROTOCOL_FAILURE], "returns");
    try {
      await execute();
      expect(store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
      expect(started).toEqual(["container"]);
      expect(store.listConversationMessages("issue").map((message) => message.message).join("\n")).toMatch(/out of memory/i);
    } finally {
      await service.close();
    }
  });

  test("AC-7.1, AC-18.1: after the stop nothing is started for the item, where without a kill the item goes back to the earlier stage", async () => {
    const stopped = await setup([PROTOCOL_FAILURE], "returns");
    try {
      await stopped.execute();
      expect(stopped.store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
      expect(stopped.started).toHaveLength(1);
    } finally {
      await stopped.service.close();
    }
    const returned = await setup([{ ...PROTOCOL_FAILURE, killed: false }, { stdout: SUCCESS, exit: 0, killed: false }], "returns");
    try {
      await returned.execute();
      // AC-18.1: without a kill the reported failure follows the gate's route.
      expect(returned.store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "planning" });
      expect(returned.store.events().read({ issueId: "issue" }).filter((event) => event.type === "step.memoryKilled")).toEqual([]);
      expect(returned.started).toHaveLength(1);
    } finally {
      await returned.service.close();
    }
  });

  test("AC-7.1: after the stop no further agent run starts, however often the item is executed again; without a kill the item goes back to the agent", async () => {
    const stopped = await setup([PROTOCOL_FAILURE], "agent");
    try {
      // The agent's stage passes, the script of the next stage fails after a kill.
      for (let pass = 0; pass < 6 && stopped.store.getIssue("issue")?.projectedState === "active"; pass += 1) await stopped.execute();
      expect(stopped.store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "verify" });
      expect(stopped.harnessRuns).toHaveLength(1);
      await stopped.execute();
      await stopped.execute();
      expect(stopped.harnessRuns).toHaveLength(1);
      expect(stopped.started).toEqual(["container"]);
    } finally {
      await stopped.service.close();
    }
    const returned = await setup([{ ...PROTOCOL_FAILURE, killed: false }], "agent");
    try {
      for (let pass = 0; pass < 6 && returned.harnessRuns.length < 2 && returned.store.getIssue("issue")?.projectedState === "active"; pass += 1) await returned.execute();
      expect(returned.harnessRuns).toHaveLength(2);
    } finally {
      await returned.service.close();
    }
  });

  test("AC-19.1: an ordinary exit code 1 without a kill keeps the infrastructure retry", async () => {
    const { service, store, delays, execute } = await setup([{ stdout: "", exit: 1, killed: false }], "alone");
    try {
      await execute();
      expect(delays).toEqual([20]);
      expect(store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "implementation" });
      expect(store.getIssue("issue")?.warning).toContain("will retry");
    } finally {
      await service.close();
    }
  });
});
