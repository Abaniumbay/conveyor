// A CI gate world for the flaky-test tests: a real SQLite store, the real task registry and a fake CI provider that serves runs,
// logs, JUnit reports and base-branch results per commit. `visit` is one pass of the item through the gate: the load, then the check.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CiChange, CiDefinition, CiProvider, CiReportReadOptions, CiRun, CiTestReport, CiTestReportLocator } from "../../src/app/ci-provider";
import type { ChangeDelivery, ChangeRequest, CodeHost } from "../../src/codehost/types";
import type { ConveyorConfig } from "../../src/config/load";
import { repositoryCiSchema } from "../../src/config/schema";
import { ConveyorStore } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { CiContext, TaskContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { FlakyIssueFiling, TaskDeps } from "../../src/tasks/deps";

export type Pass = Extract<TaskResult, { status: "pass" }>;
export type Fail = Extract<TaskResult, { status: "fail" }>;
export type Pending = Extract<TaskResult, { status: "pending" }>;

const registry = createTaskRegistry();
export const directories: string[] = [];
export const cleanDirectories = () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));

export const PR_URL = "https://x/pull/5";
const ID = "github:o/r#pr-5";
export const T0 = Date.parse("2026-01-01T00:10:00.000Z");

export class FakeCi implements CiProvider {
  runs: CiRun[] = [];
  byCommit: Record<string, CiRun[]> = {};
  logs: Record<string, string> = {};
  calls: string[] = [];
  definition: CiDefinition = { defined: true, provable: true, summary: "workflow ci.yml (pull_request)" };
  /** What a rerun does: replaces the rerun run's result with the next planned one. */
  onRerun: (run: CiRun) => void = () => {};
  rerunErrors: Array<Error | null> = [];
  lostResponses: Error[] = [];
  reportsByCommit: Record<string, CiTestReport[]> = {};
  reportCalls: Array<{ commit: string; locator: CiTestReportLocator; runs: readonly CiRun[]; options?: CiReportReadOptions }> = [];
  baseCommits: Record<string, string | null> = {};
  /** The workflow each run belongs to; a run not listed has the identity of its name alone. */
  workflows: Record<string, string> = {};
  listFails = new Set<string>();
  async start() { return [] as string[]; }
  async list(_change: CiChange, commit: string) {
    this.calls.push(`list@${commit}`);
    if (this.listFails.has(commit)) throw new Error(`list failed for ${commit}`);
    // A base commit nobody listed has no runs; only the head falls back to the runs the test set.
    return this.byCommit[commit] ?? (Object.values(this.baseCommits).includes(commit) ? [] : this.runs);
  }
  async rerun(_change: CiChange, runId: string) {
    this.calls.push(`rerun ${runId}`);
    const failure = this.rerunErrors.shift();
    if (failure) throw failure;
    const target = this.runs.find((candidate) => candidate.id === runId);
    if (target) this.onRerun(target);
    const lost = this.lostResponses.shift();
    if (lost) throw lost;
  }
  async definitions() { return this.definition; }
  async log(_change: CiChange, runId: string) { return this.logs[runId] ?? ""; }
  /** Runs while a report is read: a stage that moves on in the middle of a visit. */
  onReports: () => void = () => {};
  async reports(_change: CiChange, commit: string, runs: readonly CiRun[], locator: CiTestReportLocator, options?: CiReportReadOptions) {
    this.calls.push(`reports@${commit}`);
    this.onReports();
    this.reportCalls.push({ commit, locator, runs, ...(options === undefined ? {} : { options }) });
    return this.reportsByCommit[commit] ?? [];
  }
  async checkIdentity(_change: CiChange, run: CiRun) { return `${this.workflows[run.id] ?? ""}\u0000${run.name}`; }
  async baseCommit(_change: CiChange, head: string) {
    this.calls.push(`baseCommit@${head}`);
    return this.baseCommits[head] ?? null;
  }
  reruns() { return this.calls.filter((call) => call.startsWith("rerun ")); }
}

export const ciRun = (name: string, state: CiRun["state"], over: Partial<CiRun> = {}): CiRun => ({
  id: `id-${name}`, name, state, url: `https://ci/${name}`, canRerun: true, hasLog: true, ...over,
});

export interface JunitCaseSpec { classname?: string; name: string; file?: string; outcome?: "failed" | "error" | "skipped" | "passed"; message?: string }

export function junit(cases: JunitCaseSpec[]): string {
  const body = cases.map((spec) => {
    const attributes = `${spec.classname === undefined ? "" : ` classname="${spec.classname}"`} name="${spec.name}"${spec.file === undefined ? "" : ` file="${spec.file}"`}`;
    const outcome = spec.outcome ?? "failed";
    const inner = outcome === "failed" ? `<failure message="${spec.message ?? "boom"}">stack</failure>`
      : outcome === "error" ? `<error message="${spec.message ?? "boom"}">stack</error>` : outcome === "skipped" ? "<skipped/>" : "";
    return `<testcase${attributes}>${inner}</testcase>`;
  }).join("");
  return `<testsuite>${body}</testsuite>`;
}

export const report = (runId: string, cases: JunitCaseSpec[], over: Partial<CiTestReport> = {}): CiTestReport => ({ runId, artifactId: "a1", path: "r.xml", content: junit(cases), ...over });

export interface WorldOptions {
  ci?: Record<string, unknown>;
  /** The filing component, or one built over the world's own store. */
  filing?: FlakyIssueFiling | ((store: ConveyorStore) => FlakyIssueFiling);
  /** A fully loaded configuration whose repository `repo` carries the settings, and the address it has there. */
  config?: ConveyorConfig;
  address?: string;
  repositories?: string[];
}

export async function ciWorld(options: WorldOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-ci-flaky-"));
  directories.push(root);
  const dbPath = path.join(root, "db.sqlite");
  const store = await ConveyorStore.open(dbPath);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: options.address ?? "o/r", folder: options.config?.root ?? "/f", configHash: options.config?.hash ?? "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "T", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.activateEnrollment("i1");
  store.upsertPullRequest({ issueId: "i1", id: ID, number: 5, url: PR_URL, state: "open" });
  const provider = new FakeCi();
  const changeState: { change: ChangeRequest } = { change: { id: ID, number: 5, url: PR_URL, state: "open", headSha: "head1", draft: false, mergeable: true } };
  const notes: Array<[string, string]> = [];
  const clock = { now: T0 };
  const host = {
    async getChange() { return changeState.change; },
    async getChangeDelivery(): Promise<ChangeDelivery> {
      const change = changeState.change;
      return { change, checks: [], pullRequest: { number: change.number, url: change.url, state: change.state, merged: false, mergedAt: null, mergeCommitSha: null, draft: false, mergeState: null, headBranch: "conveyor/7", headSha: change.headSha, baseBranch: "main" } };
    },
  } as unknown as CodeHost;
  const parsed = repositoryCiSchema.parse({ mode: "required", ...options.ci, flaky: { maxReruns: 1, ...(options.ci?.flaky as object | undefined) } });
  const config = options.config ?? { repositories: { repo: { ci: parsed } } } as never;
  const deps: TaskDeps = {
    store, config, items: {} as never, repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1", sourceGuidance: "", git: {} as never, workspaces: {} as never, codeHost: host,
    ci: { provider: () => provider, watchAdvisory: () => {} },
    notify: (message, stage) => { notes.push([stage, message]); },
    clock: () => new Date(clock.now),
    ...(options.filing ? { flakyIssues: typeof options.filing === "function" ? options.filing(store) : options.filing } : {}),
  };
  return { store, deps, provider, changeState, notes, clock, dbPath, visits: 0, filings: [] as Array<[string, readonly string[]]> };
}
export type CiWorld = Awaited<ReturnType<typeof ciWorld>>;

/** The same SQLite file reopened with a fresh provider. */
export async function restarted(world: CiWorld): Promise<CiWorld> {
  world.store.close();
  const store = await ConveyorStore.open(world.dbPath);
  const provider = new FakeCi();
  return { ...world, store, provider, deps: { ...world.deps, store, ci: { provider: () => provider, watchAdvisory: () => {} } } as TaskDeps };
}

const change = (headSha: string) => ({
  ref: { provider: "github", id: ID, number: 5 }, url: PR_URL, state: "open", draft: false, headSha, baseBranch: "main", mergeable: "yes", mergeCommitSha: null,
  criteria: [], projectedCriterionIds: [], projectionError: null, findings: [], reviewThreads: { importedHeadSha: headSha, threads: [] },
}) as never;

/** One pass through the gate: load the head's CI, then judge it. Each pass is a new task attempt a minute later. */
export async function visit(world: CiWorld, options: { key?: string; head?: string; epoch?: number } = {}) {
  const head = options.head ?? world.changeState.change.headSha;
  if (world.visits > 0) world.clock.now += 40_000;
  world.visits += 1;
  const loaded = await runTask(registry.require("ci.load"), { config: {}, instance: { id: "ciLoad", stage: "impl", idempotencyKey: "load", resumed: false }, context: { change: change(head) }, deps: world.deps } as never) as Pass;
  const context: Partial<TaskContext> = {
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main", ciMode: "required", systemLabels: [] } as never,
    change: change(head), ci: loaded.output as CiContext,
  };
  return runTask(registry.require("ci.passed"), {
    config: {}, instance: { id: "ciPassed", stage: "impl", idempotencyKey: options.key ?? `visit-${world.visits}`, resumed: false },
    context: options.epoch === undefined ? context : { ...context, run: { stage: "impl", stageEpoch: options.epoch } }, deps: world.deps, issueId: "i1", journal: world.store.executions(),
  } as never);
}

export const flakyOf = (world: CiWorld) => world.store.flakyTests().detections("repo");
export const namesOf = (world: CiWorld) => flakyOf(world).map((entry) => entry.test === null ? `check:${entry.check}` : entry.test.suite ? `${entry.test.suite}#${entry.test.name}` : entry.test.name).sort();
export const messageOf = (result: TaskResult) => "message" in result && typeof result.message === "string" ? result.message : "";
