// A service world with several source issues, for what happens after work breakdown creates children:
// the packaged default configuration, the real service (public lifecycle: real scheduler, executor and
// reconciler), the real `breakdown.createChildren` task, and fakes at the outside edges only (the item
// source, the code host and the harness). The reconcile timer and webhooks are never used.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stringify } from "yaml";

import { ConveyorService } from "../../src/app/service";
import { CodeHostRegistry } from "../../src/codehost/registry";
import type { CodeHost } from "../../src/codehost/types";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import type { Harness, HarnessRunInput } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { criteriaDigest, parseManagedSections, renderTestPlanSection, upsertManagedSection } from "../../src/source/managed-sections";
import type { SourceIssue } from "../../src/source/types";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { renderBreakdownPlan, type BreakdownPlan } from "../../src/tasks/breakdown";
import { dispatchTool } from "../../src/tasks/dispatch";
import { criteriaOf } from "../../src/tasks/item";
import { githubPlugins } from "./plugins";
import { CRITERIA_BODY, git } from "./delivery-world";

export interface PlanEntry { id: string; title: string; dependsOn?: string[] }

export interface ChildPlanningOptions {
  /** `settings.runners`. Default 8. */
  runners?: number;
  /** The planning stage's `concurrency`. Default 2, as packaged. */
  planningConcurrency?: number;
  /** The repository's `concurrency`. Default 8. */
  repositoryConcurrency?: number;
  /** The approved split plan of parent #1. Default: entries `a` and `b`, no dependencies. */
  entries?: PlanEntry[];
}

export interface ChildPlanningWorld {
  root: string;
  store: ConveyorStore;
  service: ConveyorService;
  /** The source issues by number. */
  source: Map<number, SourceIssue>;
  /** The numbers of the issues the harness started a planning run for, in order. */
  planningRuns: number[];
  /** Source issues created since the start. */
  created: number[];
  /** Lets the longest-held planning run end; the others stay held. */
  releaseNextPlanning(): void;
  /** Starts parent #1 through the scheduler and resolves once its work-breakdown step ended and all events settled. */
  runBreakdown(): Promise<void>;
  /** As a retry of the parent's work-breakdown step does: marks it ready to retry at work-breakdown and requeues it. Resolves once the step ended. */
  runBreakdownAgain(): Promise<void>;
  /** Someone makes open issue `number` (at implementation) a blocker of the parent. */
  blockParent(number: number): void;
  /** Waits until `condition` holds, settling events between looks. */
  until(condition: () => boolean, what: string): Promise<void>;
  close(): Promise<void>;
}

const envelope = (summary: string): RunEnvelope => ({
  stageResult: { outcome: "success", status: "done", summary, reason: null, metrics: {} },
  sessionId: null, usage: { ...EMPTY_USAGE }, cost: { ...UNAVAILABLE_COST }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "",
});

interface Gate { open: boolean; held: Array<() => void>; planningRuns: number[] }

async function prepareRepository(root: string): Promise<string> {
  const origin = path.join(root, "origin.git");
  const folder = path.join(root, "repos", "conveyor");
  await mkdir(folder, { recursive: true });
  await git(root, "init", "--bare", "-b", "main", origin);
  await git(folder, "init", "-b", "main");
  await git(folder, "remote", "add", "origin", origin);
  await writeFile(path.join(folder, "README.md"), "# repo\n");
  await git(folder, "add", "README.md");
  await git(folder, "commit", "-m", "initial");
  await git(folder, "push", "--set-upstream", "origin", "main");
  return folder;
}

async function loadWorldConfig(root: string, folder: string, options: ChildPlanningOptions) {
  const directory = path.join(root, "config");
  await mkdir(directory, { recursive: true });
  const entrypoint = path.join(directory, "conveyor.yaml");
  await writeFile(entrypoint, [
    stringify({
      settings: {
        database: path.join(root, "data/conveyor.sqlite"), logs: path.join(root, "data/logs"),
        workspaces: path.join(root, "data/worktrees"), artifacts: path.join(root, "data/artifacts"),
        runners: options.runners ?? 8, image: { reference: "example.com/app:1" },
      },
      repositories: { conveyor: { items: "github", code: "github", address: "owner/conveyor", folder, baseBranch: "main", concurrency: options.repositoryConcurrency ?? 8, systemLabels: ["backend"], ci: { provider: "actions", mode: "required", junit: { artifact: "junit", path: "**/junit.xml" } } } },
    }),
    ...["providers", "harnesses", "agents", "stages"].map((section) => `${section}: !include builtin:${section}.yaml`),
    "",
  ].join("\n"));
  const config = await loadConfig(entrypoint, undefined, { home: root });
  if (options.planningConcurrency !== undefined) {
    for (const pipeline of Object.values(config.pipelines)) {
      for (const stage of pipeline.stages) if (stage.id === "planning") stage.concurrency = options.planningConcurrency;
    }
  }
  return config;
}

function sourceFake() {
  const source = new Map<number, SourceIssue>();
  const parentOf = new Map<number, number>();
  const blockers = new Map<number, number[]>();
  const created: number[] = [];
  let tick = 0;
  let next = 100;
  const touch = (issue: SourceIssue): SourceIssue => {
    tick += 1;
    const updated = { ...issue, updatedAt: new Date(Date.parse("2026-01-01T00:00:00Z") + tick * 1000).toISOString() };
    source.set(issue.number, updated);
    return updated;
  };
  const find = (number: number): SourceIssue => {
    const issue = source.get(number);
    if (!issue) throw new Error(`unknown source issue ${number}`);
    return issue;
  };
  const add = (number: number, title: string, body: string, labels: string[]): SourceIssue => {
    const issue: SourceIssue = {
      id: `issue-${number}`, number, url: `https://example.com/owner/conveyor/issues/${number}`, title, body,
      state: "open", labels, updatedAt: "2026-01-01T00:00:00Z",
    };
    source.set(number, issue);
    return touch(issue);
  };
  const github = {
    replaceConveyorLabels: async (_address: string, number: number, requested: string[], preserve: readonly string[] = []) => {
      const issue = find(number);
      const keep = new Set(preserve);
      touch({ ...issue, labels: [...issue.labels.filter((label) => !label.startsWith("conveyor") || keep.has(label)), ...requested.filter((label) => !keep.has(label))] });
    },
    replaceManagedProjectLabels: async (_address: string, number: number, managed: readonly string[], selected: readonly string[]) => {
      const issue = find(number);
      touch({ ...issue, labels: [...issue.labels.filter((label) => !managed.includes(label)), ...selected] });
    },
    addComment: async () => 1,
    listIssues: async () => [...source.values()].map((issue) => ({ ...issue })),
    getIssue: async (_address: string, number: number) => ({ ...find(number), labels: [...find(number).labels] }),
    getIssueProvenance: async () => ({ enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }),
    collaboratorPermission: async () => "write" as const,
    listSubIssues: async (_address: string, number: number) => [...parentOf].filter(([, parent]) => parent === number).map(([child]) => ({ ...find(child) })),
    listDependencies: async (_address: string, number: number) => (blockers.get(number) ?? []).map((blocker) => ({ ...find(blocker) })),
    upsertStatusComment: async () => 1,
    listIssueTypes: async () => ["Task", "Bug", "Feature"],
    listIssueFields: async () => [],
    getIssueFieldValues: async () => ({}),
    managedRevision: (body: string) => parseManagedSections(body).revision,
    updateManagedSection: async (input: { issueNumber: number; section: Parameters<typeof upsertManagedSection>[1]; markdown: string; expectedRevision: string; baseBody: string }) => {
      const issue = find(input.issueNumber);
      if (parseManagedSections(issue.body).revision !== input.expectedRevision) throw new Error("The issue body changed while its managed section was being updated.");
      return touch({ ...issue, body: upsertManagedSection(input.baseBody, input.section, input.markdown, input.expectedRevision) });
    },
    setTitle: async (_address: string, number: number, title: string) => { touch({ ...find(number), title }); },
    setDependencies: async (input: { issueNumber: number; blockerNumbers: readonly number[] }) => {
      blockers.set(input.issueNumber, [...input.blockerNumbers]);
      touch(find(input.issueNumber));
    },
    createChildIssue: async (input: { parentNumber: number; title: string; body: string; labels: readonly string[] }) => {
      const marker = /<!-- conveyor:child-create:([a-f0-9]{64}) -->/.exec(input.body)?.[0];
      const existing = [...parentOf].filter(([, parent]) => parent === input.parentNumber).map(([child]) => find(child)).find((child) => marker && child.body.includes(marker));
      if (existing) return { ...existing };
      next += 1;
      const child = add(next, input.title, input.body, [...input.labels]);
      parentOf.set(next, input.parentNumber);
      created.push(next);
      return { ...child };
    },
  };
  return { github, source, created, add, touch, find };
}

function fakeHarness(store: ConveyorStore, config: Awaited<ReturnType<typeof loadWorldConfig>>, github: unknown, folder: string, gate: Gate): Harness {
  const fakeHost = {} as CodeHost;
  const actor = { id: "roya", name: "Roya", title: "Breakdown" };
  return {
    id: "fake",
    capabilities: { sessionResume: false },
    profile: codexProfile,
    async run(input: HarnessRunInput): Promise<RunEnvelope> {
      const stage = /"stageId": "([\w-]+)"/.exec(input.prompt)?.[1] ?? "unknown";
      if (stage === "work-breakdown") {
        const run = store.listRunsForStage("issue-1", "work-breakdown", "producer")[0];
        if (!run) throw new Error("the breakdown tool call requires its active run");
        await dispatchTool(
          { name: "breakdown.createChildren", input: {}, actor, grant: { runId: run.id, stageId: "work-breakdown", issueScoped: true, actor, tasks: new Set(["breakdown.createChildren"]) } },
          {
            registry: createTaskRegistry(),
            deps: () => ({
              store, config, items: github as never,
              repository: { id: "conveyor", address: "owner/conveyor", folder, baseBranch: "main" },
              issueId: "issue-1", sourceGuidance: "", git: {} as never, workspaces: {} as never, codeHost: fakeHost,
            }),
            liveHeadSha: async () => null,
            store,
          },
        );
      } else if (stage === "planning") {
        const number = Number(/issue-(\d+)/.exec(input.prompt)?.[1] ?? /#(\d+)/.exec(input.prompt)?.[1]);
        gate.planningRuns.push(number);
        if (!gate.open) await new Promise<void>((resolve) => gate.held.push(resolve));
        const issue = store.getIssue(`issue-${number}`)!;
        const criteria = criteriaOf(issue.body);
        const plan = renderTestPlanSection({
          criteriaDigest: criteriaDigest(criteria),
          cases: criteria.map((criterion) => ({ id: `${criterion.id}.1`, criterionId: criterion.id, proves: "it works", boundary: "none", setup: "a change", action: "act", expected: "ok", kind: "behaviour" as const })),
          constraints: { mustNotTouch: [], reuse: [], redLines: [] },
        });
        store.upsertIssue({ ...issue, body: upsertManagedSection(issue.body, "test-plan", plan, parseManagedSections(issue.body).revision), sourceUpdatedAt: new Date().toISOString() });
      }
      return envelope(`${stage} done`);
    },
  };
}

export async function childPlanningWorld(options: ChildPlanningOptions = {}): Promise<ChildPlanningWorld> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-child-planning-"));
  const folder = await prepareRepository(root);
  const config = await loadWorldConfig(root, folder, options);
  const store = await ConveyorStore.open(config.settings.database, { contextSummaryBytes: config.settings.history.contextSummaryBytes });
  store.upsertRepository({ id: "conveyor", configName: "conveyor", source: "github", address: "owner/conveyor", folder, configHash: config.hash });
  const entries: PlanEntry[] = options.entries ?? [{ id: "a", title: "Child A" }, { id: "b", title: "Child B" }];
  const { github, source, created, add, touch, find } = sourceFake();
  const gate: Gate = { open: false, held: [], planningRuns: [] };
  const harness = fakeHarness(store, config, github, folder, gate);
  const fakeHost = {} as CodeHost;
  const service = new ConveyorService(config, store, github as never, {
    plugins: githubPlugins(config, github as never),
    harnesses: { codex: harness, "claude-code": { ...harness, profile: claudeCodeProfile } },
    codeHosts: new CodeHostRegistry().register("github", fakeHost),
  });

  // The parent: an approved split plan at work-breakdown, enrolled as the reconciler would have left it.
  const plan: BreakdownPlan = {
    decision: "split", review: "approved",
    entries: entries.map((entry) => ({ id: entry.id, title: entry.title, scope: `Scope of ${entry.title}`, acceptanceCriteria: [{ id: "works", text: `${entry.title} works` }], covers: ["works"], dependsOn: entry.dependsOn ?? [], systemLabels: ["backend"] })),
  };
  let body = `${CRITERIA_BODY}\n<!-- conveyor:refinement:start -->\n## Refinement\n\nSplit it.\n<!-- conveyor:refinement:end -->\n`;
  body = upsertManagedSection(body, "breakdown", renderBreakdownPlan(plan), parseManagedSections(body).revision);
  const parent = add(1, "Parent", body, ["conveyor", "conveyor:work-breakdown"]);
  const seed = (issue: SourceIssue, stage: string) => {
    store.upsertIssue({ id: issue.id, repositoryId: "conveyor", sourceNumber: issue.number, sourceUrl: issue.url, title: issue.title, body: issue.body, sourceState: "open", labels: issue.labels, sourceUpdatedAt: issue.updatedAt });
    store.setIssueProjection(issue.id, { stage, state: "active", warning: null });
    store.setQueueRank(issue.id, store.nextQueueRank());
    store.setStageState({ issueId: issue.id, stageId: stage, status: "ready", feedbackCycle: 0, configHash: config.hash });
  };
  seed(parent, "work-breakdown");

  const world: ChildPlanningWorld = {
    root, store, service, source, planningRuns: gate.planningRuns, created,
    releaseNextPlanning() { gate.held.shift()?.(); },
    async until(condition, what) {
      for (let attempt = 0; attempt < 400; attempt++) {
        await service.eventsSettled();
        if (condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for ${what}`);
    },
    async runBreakdown() {
      // The scheduler launches the parent, as it would after a reconcile; nothing else is driven.
      store.events().append("item.requeued", { reason: "retry" }, { issueId: "issue-1" });
      await world.until(() => created.length >= entries.length && store.getIssue("issue-1")?.projectedStage !== "work-breakdown", "the work-breakdown step");
    },
    blockParent(number) {
      seed(add(number, `Blocker ${number}`, "", ["conveyor", "conveyor:implementation"]), "implementation");
      store.replaceRelationships("issue-1", null, [`issue-${number}`]);
    },
    async runBreakdownAgain() {
      const parentIssue = store.getIssue("issue-1")!;
      const labels = ["conveyor", "conveyor:work-breakdown"];
      touch({ ...find(1), labels });
      store.upsertIssue({ ...parentIssue, labels, sourceUpdatedAt: find(1).updatedAt });
      store.setIssueProjection("issue-1", { stage: "work-breakdown", state: "active", warning: null });
      store.setStageState({ issueId: "issue-1", stageId: "work-breakdown", status: "retry-ready", feedbackCycle: 0, configHash: config.hash });
      store.events().append("item.requeued", { reason: "retry" }, { issueId: "issue-1" });
      await world.until(() => store.getIssue("issue-1")?.projectedStage !== "work-breakdown", "the second work-breakdown step");
    },
    async close() { gate.open = true; for (const resume of gate.held.splice(0)) resume(); await service.close(); await rm(root, { recursive: true, force: true }); },
  };
  return world;
}
