import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ExecutionStore } from "../../src/db/journal";
import { StageExecutor, type StageOutcome } from "../../src/engine/stage-executor";
import type { ConveyorConfig } from "../../src/config/load";
import { configSchema } from "../../src/config/schema";
import { ConveyorStore } from "../../src/db/store";
import { ReviewFindings } from "../../src/db/review-findings";
import type { Harness } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskContext } from "../../src/tasks/context";
import type { CompiledPipeline } from "../../src/tasks/plan";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
const compiled = (id: string, task: string, onFail: { return: string } | null = null) => {
  const def = registry.require(task);
  return {
    id, task, kind: def.kind, with: task === "agent.run" ? { agent: "kaveh" } : {}, wait: { timeoutMs: null, pollMs: 60_000 }, onFail,
    reads: [...def.reads, ...(def.continuationReads ?? [])], writes: [...def.writes], invalidates: [...def.invalidates, ...(def.continuationReads ?? []).filter((key) => key !== "item")], implicitLoads: [],
  } as CompiledPipeline["stages"][number]["actions"][number];
};
const stageOf = (id: string, exitGate: ReturnType<typeof compiled>[] = [], retries = 2): CompiledPipeline["stages"][number] => ({
  id, concurrency: 1, retries, childrenStartAt: null, legacy: false, skipped: false, exitGate,
  actions: [compiled("work", "agent.run")],
});
const approval = { reviewer: "shirin", headSha: "h1", checkedAt: "2026-01-01T00:00:00Z" };

interface Options {
  maxReturns?: number; enabled?: boolean; operator?: boolean; retries?: number;
  finding?: boolean; failedCi?: boolean; approved?: string[];
}

async function build(options: Options = {}) {
  const { maxReturns = 5, enabled = true, operator = true, retries = 2, finding = false, failedCi = false, approved = ["AC-1", "AC-2"] } = options;
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-agent-continuation-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.recordConfigSnapshot("hash", {});
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "hash" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body: "Body",
    sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const enrollment = store.activateEnrollment("i1");
  const workspace = path.join(root, "ws");
  await mkdir(workspace);
  store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: workspace, branch: "conveyor/7", status: "active" });
  const instructions = path.join(root, "a.md");
  await writeFile(instructions, "Agent.");
  await mkdir(path.join(root, "artifacts"));

  const findingGate = compiled("findings", "change.findingsResolved", { return: "implementation" });
  const plan: CompiledPipeline = { id: "p", repositoryId: "repo", stages: [stageOf("implementation", [], retries), stageOf("review", [findingGate], retries)] };
  const config: ConveyorConfig = {
    ...configSchema.parse({
      settings: {
        database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"),
        workspaces: path.join(root, "workspaces"), artifacts: path.join(root, "artifacts"),
        image: { reference: "example.com/app:1" }, maxReturns, ...(enabled ? { continueBlockedWork: true } : {}),
      },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      ...(operator ? { web: { steering: { agent: "kaveh", workspace: path.join(root, "operator") } } } : {}),
      agents: { kaveh: { runner: "codex", instructions, tasks: [], name: "Kaveh", title: "T", workspaceAccess: "workspace-write" } },
      runners: { codex: { type: "codex", command: "codex", sandbox: "workspace-write", automaticApprovals: true } },
    }),
    hash: "hash", root, plans: [],
    repositories: { repo: { folder: path.join(root, "repo-folder"), pipeline: "repo" } },
    pipelines: { repo: { stages: plan.stages.map((s) => ({ id: s.id, actions: s.actions, exitGate: s.exitGate, settings: {} })) } },
  } as unknown as ConveyorConfig;

  const findingId = finding ? new ReviewFindings(store.sqlite()).create({ issueId: "i1", runId: "earlier", author: "shirin", headSha: "h1", body: "Rename this" }).id : "F-0";
  let reason = "";
  let harnessRuns = 0;
  const harness: Harness = {
    id: "fake", capabilities: { sessionResume: false }, profile: codexProfile,
    async run() {
      harnessRuns++;
      return {
        stageResult: { outcome: "failure", status: "blocked", summary: "Cannot pass", reason, metrics: {} },
        sessionId: "s", usage: { ...EMPTY_USAGE }, cost: { ...UNAVAILABLE_COST }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "",
      } satisfies RunEnvelope;
    },
  };
  const deps = {
    store, config, items: {} as never, git: {} as never,
    workspaces: { create: async () => { throw new Error("workspace exists"); }, restore: async () => {}, ensureScratch: async (workspacePath: string) => { await mkdir(`${workspacePath}.tmp`, { recursive: true }); }, remove: async () => {} },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1", sourceGuidance: "G", harnesses: { codex: harness },
    mcp: { create: async () => ({ configuration: { command: "bun", args: [] }, close() {} }) },
  };
  const clock = () => new Date("2026-01-01T00:00:00Z");
  const journal = new ExecutionStore(store.sqlite(), { now: clock });
  const notes: string[] = [];
  const executor = new StageExecutor({ registry, journal, clock, notify: (note: string) => { notes.push(note); }, setStatus: () => {}, settings: { maxReturns } });
  const baseContext = (): TaskContext => ({
    schemaVersion: 1, configHash: "hash",
    run: { stage: "", stageEpoch: 0, attempt: 1, maxAttempts: 1, taskInstanceId: "", enteredAt: "2026-01-01T00:00:00.000Z", feedback: null },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] },
    item: {
      id: "i1", number: 7, title: "Fix it", url: "u", labels: [], state: "open", children: [], dependencies: [], systemLabels: [],
      criteria: [{ id: "AC-1", text: "First", manual: false }, { id: "AC-2", text: "Second", manual: false }],
    },
    change: { headSha: "h1", criteria: ["AC-1", "AC-2"].map((id) => ({ id, approval: approved.includes(id) ? approval : null })) } as never,
    ci: { headSha: "h1", runs: [{ id: "r1", name: "unit-tests", state: failedCi ? "failed" : "passed", url: null, rerunnable: true, hasLog: true, log: "FAIL a" }] } as never,
    checkpoints: { ciPassed: null, reviewPassed: null },
  });
  journal.bumpStageEpoch("i1");
  /** Starts the stage with a cursor that already holds `returns` (as the service does after a return). */
  const execute = (stageId: string, returns = 0): Promise<StageOutcome> => {
    const epoch = journal.bumpStageEpoch("i1");
    journal.saveCursor({
      issueId: "i1", stage: stageId, stageEpoch: epoch, attempt: 1, returns, list: "actions",
      taskInstanceId: null, state: "planned", feedback: null, pendingSince: null, wakeAt: null, deadlineAt: null,
    }, epoch);
    return executor.execute({ issueId: "i1", pipeline: plan, stageId, baseContext: baseContext(), deps });
  };
  return {
    execute, journal, notes, findingId,
    say: (text: string) => { reason = text.replace("FID", findingId); return reason; },
    runs: () => harnessRuns,
    returns: () => journal.getContext("i1")!.context.engine!.returns,
  };
}

const ALL = "Remaining work: open finding FID is unresolved; the unit tests fail; AC-2 is not satisfied.";
const FINDING = "Blocked: open review finding FID (Rename this) is still unresolved and must be fixed in the code.";
const everything = { finding: true, failedCi: true, approved: ["AC-1"] };

describe("a blocked agent result under the real stage executor", () => {
  test("an open finding becomes a correction to the stage that fixes findings, with no stop recorded", async () => {
    const h = await build({ finding: true });
    const reason = h.say(FINDING);
    const outcome = await h.execute("review");
    expect(outcome).toMatchObject({ kind: "correction", stageId: "review", targetStageId: "implementation" });
    expect((outcome as { reason: string }).reason).toContain(reason);
    expect(h.journal.getCursor("i1")).toBeNull();
    expect(h.returns()).toBe(1);
    expect(h.runs()).toBe(1);
    expect(h.notes.at(-1)).toContain("returning to implementation");
  });

  test("failing tests in the implementation stage become a correction to the same stage", async () => {
    const h = await build({ failedCi: true });
    h.say("The unit tests fail: parses input in tests/a.test.ts still fails after my change; I ran out of attempts.");
    expect(await h.execute("implementation")).toMatchObject({ kind: "correction", stageId: "implementation", targetStageId: "implementation" });
    expect(h.returns()).toBe(1);
  });

  test("an unsatisfied criterion becomes a correction", async () => {
    const h = await build({ approved: ["AC-1"] });
    h.say("Acceptance criterion AC-2 is not satisfied: the error path is still untested and unimplemented.");
    expect(await h.execute("implementation")).toMatchObject({ kind: "correction", targetStageId: "implementation" });
    expect(h.returns()).toBe(1);
  });

  test("findings, tests and criteria listed together are continued with their evidence", async () => {
    const h = await build(everything);
    h.say(ALL);
    const outcome = await h.execute("implementation") as Extract<StageOutcome, { kind: "correction" }>;
    expect(outcome).toMatchObject({ kind: "correction", targetStageId: "implementation" });
    const listed = [...outcome.requiredFixes, ...outcome.evidence].join("\n");
    for (const needle of [h.findingId, "unit-tests", "AC-2"]) expect(listed).toContain(needle);
  });

  test("at the return limit the stop names maxReturns and the agent's reason", async () => {
    const h = await build({ finding: true, maxReturns: 2 });
    const reason = h.say(FINDING);
    const outcome = await h.execute("review", 2);
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked" });
    expect((outcome as { reason: string }).reason).toContain("maxReturns 2");
    expect((outcome as { reason: string }).reason).toContain(reason);
    expect(h.returns()).toBe(0);
  });

  test("one return below the limit still continues", async () => {
    const h = await build({ finding: true, maxReturns: 2 });
    h.say(FINDING);
    expect(await h.execute("review", 1)).toMatchObject({ kind: "correction" });
    expect(h.returns()).toBe(2);
  });

  test("maxReturns 0 never continues", async () => {
    const h = await build({ finding: true, maxReturns: 0 });
    h.say(FINDING);
    const outcome = await h.execute("review");
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked" });
    expect((outcome as { reason: string }).reason).toContain("maxReturns 0");
    expect(h.runs()).toBe(1);
  });

  test("each continuation consumes one return, then the budget stops it", async () => {
    const h = await build({ finding: true, maxReturns: 3 });
    h.say(FINDING);
    const seen: number[] = [];
    for (let returns = 0; returns < 3; returns++) {
      expect(await h.execute("review", returns)).toMatchObject({ kind: "correction" });
      seen.push(h.returns());
    }
    expect(seen).toEqual([1, 2, 3]);
    const last = await h.execute("review", 3);
    expect(last).toMatchObject({ kind: "stopped", state: "blocked" });
    expect((last as { reason: string }).reason).toContain("maxReturns 3");
  });

  test("a continuation uses the shared return count, not the stage's retries", async () => {
    const h = await build({ finding: true, retries: 0 });
    h.say(FINDING);
    const outcome = await h.execute("review");
    expect(outcome).toMatchObject({ kind: "correction", stageId: "review", targetStageId: "implementation" });
    expect(outcome).not.toHaveProperty("feedbackCycles");
    expect(h.returns()).toBe(1);
  });

  test.each([
    ["an external prerequisite", "Open finding FID is unresolved, and I am also waiting for the vendor to grant API credentials."],
    ["a decision reserved for a person", "Open finding FID is unresolved, but fixing it needs a product decision from the owner."],
  ])("a block that also names %s records the stop", async (_name, text) => {
    const h = await build({ finding: true });
    const reason = h.say(text);
    const outcome = await h.execute("review");
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked" });
    expect((outcome as { reason: string }).reason).toContain(reason);
    expect(h.returns()).toBe(0);
  });

  test("a claim the item's evidence does not back records the stop and consumes no return", async () => {
    const h = await build();
    h.say("Open review finding F-9 is still unresolved.");
    expect(await h.execute("review")).toMatchObject({ kind: "stopped", state: "blocked" });
    expect(h.returns()).toBe(0);
  });

  test.each([
    ["the switch is off", { enabled: false }],
    ["no Operator is configured", { operator: false }],
  ])("when %s an otherwise eligible block records the stop", async (_name, setup) => {
    const h = await build({ ...everything, ...setup });
    const reason = h.say(ALL);
    const outcome = await h.execute("implementation");
    expect(outcome).toMatchObject({ kind: "stopped", state: "blocked" });
    expect((outcome as { reason: string }).reason).toContain(reason);
    expect(h.returns()).toBe(0);
  });
});
