import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { InfrastructureError } from "../../src/tasks/contract";
import { IssueExecutor } from "../../src/app/issue-executor";
import { ConveyorService } from "../../src/app/service";
import { deliveryWorld } from "../support/delivery-world";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup(contextSummaryBytes?: number) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-infra-retry-"));
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  await mkdir(repositoryPath);
  await writeFile(path.join(root, "instructions.md"), "Work.");
  await writeFile(path.join(root, "config.yml"), `
settings:
  database: ${root}/db.sqlite
  logs: ${root}/logs
  workspaces: ${root}/workspaces
  artifacts: ${root}/artifacts
  ${contextSummaryBytes ? `history: { contextSummaryBytes: ${contextSummaryBytes} }\n  ` : ""}retries: { infrastructureAttempts: 2, usageLimitAttempts: unlimited, minBackoff: 1s, maxBackoff: 4s }
web: {}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./instructions.md } }
checks: {}
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", needs-intervention: "conveyor:needs-intervention" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    successStatuses: [done]
    failureStatuses: [blocked, error]
    stages:
      - id: implementation
        run: { agent: worker }
        concurrency: 1
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
`);
  const config = await loadConfig(path.join(root, "config.yml"));
  const store = await ConveyorStore.open(config.settings.database, { contextSummaryBytes: config.settings.history.contextSummaryBytes });
  const labels: string[][] = [];
  const github = {
    async replaceConveyorLabels(_address: string, _number: number, next: readonly string[]) { labels.push([...next]); },
  };
  const service = new ConveyorService(config, store, github as never);
  const internals = service as unknown as Record<string, unknown>;
  internals.updateStatusComment = async () => {};
  internals.schedule = () => {};
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash });
  store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: "",
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
  store.setStageState({ issueId: "issue", stageId: "implementation", status: "error", feedbackCycle: 0, configHash: config.hash });
  const execute = (issue: StoredIssue) =>
    (internals.execute as (i: StoredIssue, s: AbortSignal) => Promise<void>).call(service, issue, new AbortController().signal);
  return { service, store, labels, execute, internals };
}

describe("infrastructure failures", () => {
  test("back off, then stop the item as error with the reason once the attempts are used up", async () => {
    const { service, store, labels, execute, internals } = await setup();
    const delays: number[] = [];
    internals.retryLater = (_issueId: string, delayMs: number) => { delays.push(delayMs); };
    const spy = spyOn(IssueExecutor.prototype, "execute").mockRejectedValue(new Error("conversation message must not exceed 4000 characters"));
    try {
      await execute(store.getIssue("issue")!);
      await execute(store.getIssue("issue")!);
      expect(delays).toEqual([1_000, 2_000]);
      expect(labels).toEqual([]);
      await execute(store.getIssue("issue")!);
      expect(delays).toEqual([1_000, 2_000]);
      expect(labels).toEqual([["conveyor", "conveyor:error", "conveyor:implementation"]]);
      const notes = store.listConversationMessages("issue").map((message) => message.message);
      expect(notes).toEqual([expect.stringContaining("stopped after 3 failed attempts")]);
      expect(notes[0]).toContain("conversation message must not exceed 4000 characters");
    } finally {
      spy.mockRestore();
      await service.close();
    }
  });

  test("a context over its byte limit stops the item as error on the first failure and names the key and the setting", async () => {
    for (const key of ["change", "agent"] as const) {
      const { service, store, labels, execute, internals } = await setup(4096);
      const retries: number[] = [];
      internals.retryLater = (_issueId: string, delayMs: number) => { retries.push(delayMs); };
      const big = { summary: "x".repeat(5000) };
      const context = {
        schemaVersion: 1, configHash: "h", checkpoints: { ciPassed: null, reviewPassed: null },
        ...(key === "agent" ? { agent: { agentId: "a", status: "s", summary: big.summary, reason: null, sessionId: null, runId: "r" } } : { change: { url: big.summary } }),
      } as never;
      const saved = () => store.executions().saveContext("issue", context, { stage: "implementation", taskInstanceId: "t", expectedEpoch: store.executions().stageEpoch("issue") });
      const failure = (() => { try { saved(); } catch (error) { return error; } })();
      const spy = spyOn(IssueExecutor.prototype, "execute").mockRejectedValue(failure);
      try {
        await execute(store.getIssue("issue")!);
        expect(retries).toEqual([]);
        expect(labels).toEqual([["conveyor", "conveyor:error", "conveyor:implementation"]]);
        const [note] = store.listConversationMessages("issue").map((message) => message.message);
        expect(note).toContain(`largest key is "${key}"`);
        expect(note).toMatch(/is \d+ bytes, over the 4096 byte limit/);
        expect(note).toContain("settings.history.contextSummaryBytes");
        expect(note).not.toContain("failed attempts");
      } finally {
        spy.mockRestore();
        await service.close();
      }
    }
  });

  test("the configured contextSummaryBytes is the limit the store enforces", async () => {
    const { service, store } = await setup(4096);
    try {
      const context = (size: number) => ({
        schemaVersion: 1, configHash: "h", checkpoints: { ciPassed: null, reviewPassed: null },
        agent: { agentId: "a", status: "s", summary: "x".repeat(size), reason: null, sessionId: null, runId: "r" },
      }) as never;
      const meta = () => ({ stage: "implementation", taskInstanceId: "t", expectedEpoch: store.executions().stageEpoch("issue") });
      expect(() => store.executions().saveContext("issue", context(6000), meta())).toThrow("4096 byte limit");
      expect(store.executions().saveContext("issue", context(3000), meta())).toBe(1);
    } finally {
      await service.close();
    }
  });

  test("a sandbox setup failure is retried like other infrastructure failures and the stop reason names the sandbox error", async () => {
    const error = new InfrastructureError("Codex sandbox could not start commands: bwrap: No permissions to create a new namespace");
    const world = await deliveryWorld({ agentFailure: error });
    try {
      const attempts = world.config.settings.retries.infrastructureAttempts;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        await world.step();
        expect(world.store.getIssue("issue")!.warning).toContain("will retry");
        expect(world.labelWrites).toEqual([]);
        // The backoff timer's resume: the stage is ready to run again.
        world.store.setStageState({ issueId: "issue", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
      }
      await world.step();
      expect(world.agentRuns.length).toBeGreaterThan(0);
      expect(world.labelWrites.at(-1)).toContain("conveyor:error");
      const notes = world.store.listConversationMessages("issue").map((message) => message.message);
      expect(notes.at(-1)).toContain("bwrap: No permissions to create a new namespace");
    } finally {
      await world.close();
    }
  });

  test("a success resets the count", async () => {
    const { service, store, execute, internals } = await setup();
    const delays: number[] = [];
    internals.retryLater = (_issueId: string, delayMs: number) => { delays.push(delayMs); };
    internals.reconcileRepository = async () => {};
    const spy = spyOn(IssueExecutor.prototype, "execute").mockRejectedValueOnce(new Error("boom"));
    try {
      await execute(store.getIssue("issue")!);
      spy.mockResolvedValueOnce({ kind: "parked", stageId: "implementation", reason: "pending", wakeAt: null });
      await execute(store.getIssue("issue")!);
      spy.mockRejectedValueOnce(new Error("boom"));
      await execute(store.getIssue("issue")!);
      expect(delays).toEqual([1_000, 1_000]);
    } finally {
      spy.mockRestore();
      await service.close();
    }
  });
});
