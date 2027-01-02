import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { displayName } from "../../src/config/stage-name";
import { ReviewRounds } from "../../src/db/review-rounds";
import { ExecutionStore } from "../../src/db/journal";
import { ConveyorStore } from "../../src/db/store";
import { StageExecutor, type StageOutcome } from "../../src/engine/stage-executor";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskContext } from "../../src/tasks/context";
import { pass } from "../../src/tasks/contract";
import type { CompiledPipeline } from "../../src/tasks/plan";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/;
const names: Record<string, string> = { review: "Code review" };

function gate(id: string, task: string, onFail: { return: string } | { stop: string }) {
  const def = registry.require(task);
  return {
    id, task, kind: def.kind, with: {}, wait: { timeoutMs: null, pollMs: 60_000 }, onFail,
    reads: [...def.reads], writes: [...def.writes], invalidates: [...def.invalidates], implicitLoads: [],
  } as CompiledPipeline["stages"][number]["actions"][number];
}

const stage = (id: string, exitGate: ReturnType<typeof gate>[]): CompiledPipeline["stages"][number] =>
  ({ id, concurrency: 1, retries: 0, childrenStartAt: null, legacy: false, skipped: false, actions: [], exitGate });

async function run(stageId: string, exitGate: ReturnType<typeof gate>, change: Record<string, unknown>) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-gate-message-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.recordConfigSnapshot("hash", {});
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "hash" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body: "Body",
    sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const plan: CompiledPipeline = { id: "p", repositoryId: "repo", stages: [stage("implementation", []), stage(stageId, [exitGate])] };
  const clock = () => new Date("2026-01-01T00:00:00Z");
  const journal = new ExecutionStore(store.sqlite(), { now: clock });
  const notes: string[] = [];
  // The change snapshot is the test's own: the loader that reads the code host answers with it.
  const loader = registry.loaderFor("change")!;
  const served = Object.create(registry, {
    loaderFor: { value: (key: string) => (key === "change" ? { ...loader, run: async () => pass({ headSha: "h1", criteria: [], ...change }) } : registry.loaderFor(key as never)) },
  });
  const executor = new StageExecutor({
    registry: served, journal, clock, notify: (note: string) => { notes.push(note); }, setStatus: () => {}, settings: { maxReturns: 5 },
    stageName: (id) => names[id] ?? displayName(id),
  });
  const baseContext = (): TaskContext => ({
    schemaVersion: 1, configHash: "hash",
    run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: "2026-01-01T00:00:00.000Z", feedback: null },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
    item: { id: "i1", number: 7, title: "Fix it", url: "u", labels: [], state: "open", children: [], dependencies: [], systemLabels: [], criteria: [] },
    checkpoints: { ciPassed: null, reviewPassed: null },
  });
  journal.bumpStageEpoch("i1");
  const outcome: StageOutcome = await executor.execute({ issueId: "i1", pipeline: plan, stageId, baseContext: baseContext(), deps: {} as never });
  return { outcome, notes, journal, store };
}

describe("a gate failure is reported in words", () => {
  test("an open-findings gate failure is reported in words, without ids", async () => {
    const ids = ["3867e287-cb23-4d04-acad-5e1114aebf53", "5a1f0c1e-73a9-4c6b-8a52-0d5a4b3a6f10"];
    const findings = [
      { id: ids[0], state: "open", priority: "P1", path: "tests/control/machines.test.ts", line: 16, author: "shaghayegh", url: "https://github.com/owner/repo/pull/5#discussion_r1" },
      { id: ids[1], state: "open", priority: "P1", author: "shirin", url: "https://github.com/owner/repo/pull/5#discussion_r2" },
    ];
    const { outcome, notes, store } = await run("review", gate("findings", "change.findingsResolved", { return: "implementation" }), { findings, reviewRound: 1 });
    expect(outcome).toMatchObject({ kind: "correction", targetStageId: "implementation" });
    expect(notes).toHaveLength(1);
    const note = notes[0]!;
    expect(note).toContain("Code review");
    expect(note).toContain("2 review findings are still open");
    expect(note).toContain("- tests/control/machines.test.ts:16 by shaghayegh: https://github.com/owner/repo/pull/5#discussion_r1");
    expect(note).toContain("by shirin: https://github.com/owner/repo/pull/5#discussion_r2");
    expect(note).toContain("returning to Implementation");
    expect(note).not.toMatch(UUID);
    expect(note).not.toContain("findings:");
    expect(note).not.toContain("change.findingsResolved");
    // The ids stay with the recorded decision for the next agent.
    expect(new ReviewRounds(store.sqlite()).latest("i1")?.blockers.sort()).toEqual([...ids].sort());
  });

  test("an open-threads gate failure is reported in words, without ids", async () => {
    const threads = [
      { id: "t1", findingId: "8c31ce94-eb3a-49ab-a555-fc9347e7f0f7", url: "https://github.com/owner/repo/pull/5#discussion_r3", author: "shaghayegh", resolved: false, counted: true },
      { id: "t2", findingId: "ba709a7d-6e15-49f8-a328-f641efa53393", url: "https://github.com/owner/repo/pull/5#discussion_r4", resolved: true, newComment: true, counted: true },
    ];
    const { outcome, notes } = await run("merge", gate("threads", "change.reviewThreadsResolved", { stop: "blocked" }), {
      findings: [], reviewThreads: { importedHeadSha: "h1", threads },
    });
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked" });
    const note = notes[0]!;
    expect(note).toContain("Merge");
    expect(note).toContain("2 review threads are still open on the code host");
    expect(note).toContain("by shaghayegh");
    expect(note).toContain("by an unknown account");
    expect(note).toContain("https://github.com/owner/repo/pull/5#discussion_r3");
    expect(note).toContain("https://github.com/owner/repo/pull/5#discussion_r4");
    expect(note).toContain("stopping as blocked");
    expect(note).not.toMatch(UUID);
    expect(note).not.toContain("change.reviewThreadsResolved");
    expect(note).not.toContain("threads:");
  });
});
