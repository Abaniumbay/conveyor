// A world for autonomous stop recovery: the real service on a temporary SQLite store, with fakes only at its
// edges: the Operator's harness (a scripted run body), the item source, the CI provider, the code host and the
// push sender.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { CiLinkNotFoundError, type CiChange, type CiLinkedTarget, type CiProvider, type CiRun } from "../../src/app/ci-provider";
import type { ConveyorConfig } from "../../src/config/load";
import { CodeHostRegistry } from "../../src/codehost/registry";
import type { CodeHost } from "../../src/codehost/types";
import { ConveyorStore } from "../../src/db/store";
import type { Harness, SteeringRunInput } from "../../src/harness/types";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { codexProfile } from "../../src/plugins/codex/profile";
import { githubPlugins } from "./plugins";
import { DEFAULT_CI_TYPE } from "../../src/core/plugins";
import { z } from "zod";

export type SourceIssue = { id: string; number: number; url: string; title: string; body: string; state: "open"; stateReason: null; labels: string[]; updatedAt: string; author?: string };

export class FakeRecoveryCi implements CiProvider {
  runs: CiRun[] = [];
  byCommit: Record<string, CiRun[]> = {};
  logs: Record<string, string> = {};
  fullLogs: Record<string, string> = {};
  reads: string[] = [];
  reruns: string[] = [];
  rerunError: Error | null = null;
  /** When set, reading a complete log waits for it. */
  fullLogGate: Promise<void> | null = null;
  /** When set, listing the checks of a head waits for it. */
  listGate: Promise<void> | null = null;
  /** How many listings reached the gate. */
  listArrivals = 0;
  /** Jobs and runs a link or an id can name, by the text that names them, and the repository they belong to. */
  targets: Array<{ repository: string; references: string[]; target: CiLinkedTarget }> = [];
  async linked(repository: string, reference: string): Promise<CiLinkedTarget> {
    this.reads.push(`linked ${repository} ${reference}`);
    const found = this.targets.find((entry) => entry.repository === repository && entry.references.includes(reference));
    if (!found) throw new CiLinkNotFoundError(`${reference} is not a job or run of ${repository}`);
    return found.target;
  }
  /** Checks started through a trigger, as [name, commit]. */
  starts: Array<[string, string]> = [];
  startError: Error | null = null;
  async startCheck(_change: CiChange, commit: string, name: string) {
    if (this.startError) throw this.startError;
    this.starts.push([name, commit]);
    this.runs.push(ciRun(name, "queued"));
  }
  async start() { return []; }
  async list(_change: CiChange, commit: string) { if (this.listGate) { this.listArrivals += 1; await this.listGate; } return this.byCommit[commit] ?? this.runs; }
  async rerun(_change: CiChange, runId: string) {
    this.reruns.push(runId);
    if (this.rerunError) throw this.rerunError;
    const run = this.runs.find((candidate) => candidate.id === runId);
    if (run) run.state = "running";
  }
  async definitions() { return { defined: true, provable: true, summary: "ci" }; }
  async log(_change: CiChange, runId: string) { this.reads.push(`log ${runId}`); if (!(runId in this.logs)) throw new Error("404 not found"); return this.logs[runId]!; }
  async fullLog(_change: CiChange, runId: string) {
    this.reads.push(`full ${runId}`);
    if (this.fullLogGate) await this.fullLogGate;
    if (!(runId in this.fullLogs)) throw new Error("404 not found");
    return this.fullLogs[runId]!;
  }
}

export const ciRun = (name: string, state: CiRun["state"], over: Partial<CiRun> = {}): CiRun => ({
  id: `id-${name}`, name, state, url: `https://ci.example.com/${name}`, canRerun: true, hasLog: true, ...over,
});

/** A harness whose stop-explanation run ends without recording an explanation (a failed run that is not a setup failure). */
function explanationHarness(profile: Harness["profile"]): Harness {
  return {
    id: profile.name, capabilities: { sessionResume: false }, profile,
    run: async () => ({ sessionId: null, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, durationMs: 1, exitCode: 0, stderr: "", stageResult: { outcome: "failure", summary: "no explanation", reason: "no explanation" } }) as never,
    steer: async () => { throw new Error("the recovery world scripts the Operator's chat runs"); },
  };
}

export interface RunContext {
  input: SteeringRunInput;
  /** Which agent's runner this run is on. */
  agent: "primary" | "fallback";
  index: number;
  allowedTools: string[];
  call(tool: string, input: Record<string, unknown>): Promise<unknown>;
  attempt(tool: string, input: Record<string, unknown>): Promise<{ ok: true; value: unknown } | { ok: false; error: string }>;
}

export type RunBody = (context: RunContext) => Promise<void> | void;

export interface RecoveryOptions {
  /** The agent that is the Operator; the default runs on Codex, `standby` on Claude Code. */
  primary?: "operator" | "standby";
  /** No steering agent at all. */
  steering?: false;
  recovery?: boolean | { enabled?: boolean; fallbackAgent?: string; trackingRepository?: string; windowMs?: number; decide?: { questions: boolean; dependencyUpdates: "none" | "patch" | "minor"; minPackageAgeMs: number } };
  periodic?: boolean;
  harnesses?: Record<string, import("../../src/harness/types").Harness>;
  /** Where agent steps are placed: the backend's own check of a worker. */
  execution?: import("../../src/execution/types").ExecutionBackend;
  /** Sets the retry backoff in ms. */
  backoff?: number;
  /** The world's directory, when the test needs one the sandbox can see (not under /tmp). */
  root?: string;
  /** The Claude Code runner's command and login directory (`fallback`, and `standby`'s runner). */
  claude?: { command: string; configDir?: string };
  /** The time and delays of stop recovery; the real clock by default. */
  clock?: import("../../src/app/clock").Clock;
  /** The pipeline's stages, instead of implementation, review and merge. */
  stages?: unknown[];
  /** Run the Operator on its real harness (`harnesses`) instead of the scripted run body. */
  realOperator?: true;
}

const SUMMARY = { summary: "done", sessionId: null, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, durationMs: 1, exitCode: 0, stderr: "" };

/** The configuration of a recovery world: a steering Operator, a fallback on another harness, two repositories. */
function recoveryConfig(root: string, options: RecoveryOptions): ConveyorConfig {
  const instructions = path.join(root, "operator.md");
  const recovery = options.recovery === false ? undefined : typeof options.recovery === "object" ? options.recovery : {};
  return {
    hash: "config-hash", root,
    settings: {
      database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), workspaces: path.join(root, "worktrees"), artifacts: path.join(root, "artifacts"), interruptGraceMs: 100, labelPrefix: "conveyor",
      // The Operator's runs start in a container of the root image; the stop-explanation runs of this world end on their stub harness below.
      containerRuntime: { engine: "podman" }, image: { reference: "example.com/agent:1", pull: "missing" },
      retention: { runHistoryMs: null, artifactsMs: null }, retries: { minBackoff: options.backoff ?? 5, maxBackoff: (options.backoff ?? 5) * 4, infrastructureAttempts: 3, usageLimitAttempts: 3 },
    },
    web: {
      listen: "127.0.0.1:4300",
      ...(options.steering === false ? {} : { steering: {
        agent: options.primary ?? "operator", workspace: root,
        ...(options.periodic ? { periodic: { intervalMs: 60_000 } } : {}),
        ...(options.recovery === undefined || options.recovery ? { recovery: { enabled: true, windowMs: 1_500, ...recovery } } : {}),
      } }),
    },
    runners: {
      codex: { type: "codex", command: "codex", sandbox: "workspace-write", automaticApprovals: true },
      fallback: { type: "claude-code", command: options.claude?.command ?? "claude", ...(options.claude?.configDir ? { configDir: options.claude.configDir } : {}) },
    },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked", error: "conveyor:error", "needs-intervention": "conveyor:needs-intervention", done: "conveyor:done" }, metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" } },
    agents: {
      operator: { runner: "codex", model: "model", effort: "high", instructions, workspaceAccess: "read-only", tasks: ["operator.getBoard"] },
      standby: { runner: "fallback", model: "model", effort: "high", instructions, workspaceAccess: "read-only", tasks: ["operator.getBoard"] },
    },
    pipelines: { default: { stages: options.stages ?? [options.execution ? { id: "implementation", run: { type: "agent", agent: "operator" }, exitGate: [{ task: "workspace.pushed" }] } : { id: "implementation", exitGate: [{ task: "workspace.pushed" }] }, { id: "review" }, { id: "merge" }] } },
    repositories: {
      repo: { source: "github", address: "owner/my-app", folder: root, baseBranch: "main", pipeline: "default", concurrency: 0, systemLabels: [], ci: { ignoreChecks: ["lint"] } },
      tracker: { source: "github", address: "owner/tracker", folder: root, baseBranch: "main", pipeline: "default", concurrency: 0, systemLabels: [], ci: {} },
    },
    sources: { github: { type: "github" } }, checks: {}, ci: {},
  } as unknown as ConveyorConfig;
}

export async function recoveryWorld(options: RecoveryOptions = {}) {
  const root = options.root ?? await mkdtemp(path.join(tmpdir(), "conveyor-recovery-"));
  const instructions = path.join(root, "operator.md");
  await writeFile(instructions, "Recover stops.");
  const databasePath = path.join(root, "conveyor.sqlite");
  const config = recoveryConfig(root, options);

  const sourceIssues = new Map<number, SourceIssue>();
  const created: Array<{ address: string; title: string; body: string; labels: readonly string[]; number: number }> = [];
  const comments: Array<{ address: string; number: number; body: string }> = [];
  const labelWrites: Array<{ number: number; labels: string[] }> = [];
  const gates = { getIssue: null as null | Promise<void>, createIssue: null as null | Promise<void>, labels: null as null | Promise<void>, /** How many calls reached a gate that was set. */ arrivals: 0, /** When set, only reads of this source issue wait for `getIssue`. */ only: null as null | number };
  let nextCreated = 100;
  /** What the code host says about people's permission, and whom it was asked about. */
  const access = { permission: "write" as "admin" | "maintain" | "write" | "triage" | "read" | "none", error: null as Error | null, lookups: [] as string[] };
  const github = {
    async listIssues(address: string) { return address === "owner/my-app" ? [...sourceIssues.values()] : []; },
    async getIssue(_address: string, number: number) {
      if (gates.getIssue && (gates.only === null || gates.only === number)) { gates.arrivals += 1; await gates.getIssue; }
      const issue = sourceIssues.get(number);
      if (!issue) throw new Error(`no source issue ${number}`);
      return { ...issue, labels: [...issue.labels] };
    },
    async listSubIssues() { return []; },
    async listDependencies() { return []; },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async collaboratorPermission(_address: string, login: string) {
      access.lookups.push(login);
      if (access.error) throw access.error;
      return access.permission;
    },
    async repositoryVisibility() { return "private" as const; },
    async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
      if (gates.labels) { gates.arrivals += 1; await gates.labels; }
      labelWrites.push({ number, labels: [...labels] });
      const issue = sourceIssues.get(number)!;
      issue.labels = [...labels];
      issue.updatedAt = new Date(Date.now() + labelWrites.length * 1000).toISOString();
    },
    async hasCommentWithMarker() { return false; },
    async addComment(address: string, number: number, body: string) { comments.push({ address, number, body }); return 1; },
    async upsertStatusComment() { return "status-comment"; },
    async findIssueByMarker(address: string, marker: string) {
      const found = created.find((issue) => issue.address === address && issue.body.includes(marker));
      return found ? { id: `created-${found.number}`, number: found.number, url: `https://example.com/${found.address}/issues/${found.number}`, title: found.title, body: found.body, state: "open" as const, stateReason: null, labels: [], updatedAt: new Date().toISOString() } : null;
    },
    async createIssue(input: { address: string; title: string; body: string; labels: readonly string[] }) {
      if (gates.createIssue) { gates.arrivals += 1; await gates.createIssue; }
      nextCreated += 1;
      created.push({ ...input, number: nextCreated });
      return { id: `created-${nextCreated}`, number: nextCreated, url: `https://example.com/${input.address}/issues/${nextCreated}`, title: input.title, body: input.body, state: "open" as const, stateReason: null, labels: [...input.labels], updatedAt: new Date().toISOString() };
    },
  };

  const ci = new FakeRecoveryCi();
  const changes = { head: "head-0001" };
  /** What the code host reports about deployments and the branch, and what was asked of it. */
  const hostState = {
    mergeCommit: null as string | null,
    /** Deploy runs by `address|workflow|commit`. */
    runs: {} as Record<string, import("../../src/codehost/deploy").DeployRun[]>,
    after: [] as string[],
    /** `commit>candidate` pairs the host says are contained. */
    contains: {} as Record<string, boolean>,
    reruns: [] as Array<{ address: string; runId: string }>,
    behind: false,
    conflict: false as boolean | null,
    updates: [] as Array<{ address: string; id: string; expectedHeadSha: string }>,
    merges: 0,
  };
  const host = {
    async baseSha() { return null; },
    async deployRuns(input: { address: string; workflow: string; commit: string }) { return hostState.runs[`${input.address}|${input.workflow}|${input.commit}`] ?? []; },
    async commitStatus() { return null; },
    async commitContains(input: { commit: string; candidate: string }) { return hostState.contains[`${input.commit}>${input.candidate}`] ?? false; },
    async commitsAfter() { return hostState.after; },
    async rerunFailedJobs(input: { address: string; runId: string }) { hostState.reruns.push(input); },
    async changeBranchState() { return { headSha: changes.head, behind: hostState.behind, conflict: hostState.conflict }; },
    async updateChangeBranch(input: { address: string; id: string; expectedHeadSha: string }) { hostState.updates.push(input); changes.head = "head-0002"; return { updated: true as const }; },
    async mergeChange() { hostState.merges += 1; return { merged: false, refusal: "blocked" as const }; },
    async getChange() { return { id: "pr-5", number: 5, url: "https://example.com/owner/my-app/pull/5", state: "open", headSha: changes.head, draft: false, mergeable: true }; },
    async getChangeDelivery() {
      return {
        change: { id: "pr-5", number: 5, url: "https://example.com/owner/my-app/pull/5", state: "open", headSha: changes.head, draft: false, mergeable: true }, checks: [],
        pullRequest: { number: 5, url: "https://example.com/owner/my-app/pull/5", state: "open", merged: false, mergedAt: null, mergeCommitSha: hostState.mergeCommit, draft: false, mergeState: null, headBranch: "conveyor/1", headSha: changes.head, baseBranch: "main" },
      };
    },
  } as unknown as CodeHost;

  const runs: Array<{ agent: "primary" | "fallback"; prompt: string; runId: string }> = [];
  let body: RunBody = () => undefined;
  let release: (() => void) | null = null;
  let store = await ConveyorStore.open(databasePath);
  for (const [id, address] of [["repo", "owner/my-app"], ["tracker", "owner/tracker"]] as const) {
    store.upsertRepository({ id, configName: id, source: "github", address, folder: root, configHash: config.hash });
    store.setRepositoryTrustStatus({ repositoryId: id, visibility: "private", checkedAt: new Date().toISOString(), warning: null });
  }
  const service = build(store);

  function build(forStore: ConveyorStore) {
    const plugins = githubPlugins(config, github as never, undefined, [{ role: "ci", configSchema: z.object({ type: z.string() }).passthrough(), type: DEFAULT_CI_TYPE, create: () => ci }]);
    return new ConveyorService(config, forStore, github as never, {
      plugins,
      ...(options.clock ? { clock: options.clock } : {}),
      harnesses: options.harnesses ?? { codex: explanationHarness(codexProfile), "claude-code": explanationHarness(claudeCodeProfile) },
      ...(options.execution ? { execution: options.execution } : {}),
      codeHosts: new CodeHostRegistry().register("github", host),
      ...(options.realOperator ? {} : { steering: async (input: SteeringRunInput) => {
        const contextFile = input.mcp!.args[input.mcp!.args.indexOf("--context") + 1]!;
        const context = JSON.parse(await readFile(contextFile, "utf8")) as { control: { token: string }; allowedTools: string[] };
        const agent = input.command === (options.primary === "standby" ? "codex" : "claude") ? "fallback" : "primary";
        const runId = path.basename(input.artifactsDirectory);
        runs.push({ agent, prompt: input.prompt, runId });
        const call = (tool: string, toolInput: Record<string, unknown>) => current().handleMcp({ tool, input: toolInput }, context.control.token);
        const attempt = async (tool: string, toolInput: Record<string, unknown>) => {
          try { return { ok: true as const, value: await call(tool, toolInput) }; }
          catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
        };
        if (!/autonomous stop recovery|dependency update approval/.test(input.prompt)) return SUMMARY;
        // A run still going when it is interrupted (the recovery window ended) ends with a failure, as a harness's does.
        const interrupted = new Promise<never>((_, reject) => input.signal?.addEventListener("abort", () => reject(new Error("the run was interrupted")), { once: true }));
        await Promise.race([body({ input, agent, index: runs.length - 1, allowedTools: context.allowedTools, call, attempt }), interrupted]);
        return SUMMARY;
      } }),
    });
  }
  let live: ConveyorService = service;
  const current = () => live;

  /** Seeds the stopped item `number` with labels and a source issue; the stop itself is recorded by `stop`. */
  function seed(id: string, number: number, extra: { author?: string; body?: string; labels?: string[]; repository?: string; stage?: string; updatedAt?: string } = {}) {
    const labels = extra.labels ?? ["conveyor", `conveyor:${extra.stage ?? "implementation"}`, "conveyor:blocked"];
    const updatedAt = extra.updatedAt ?? "2026-01-01T00:00:00Z";
    store.upsertIssue({ id, repositoryId: extra.repository ?? "repo", sourceNumber: number, sourceUrl: `https://example.com/owner/my-app/issues/${number}`, title: id, body: extra.body ?? "", sourceState: "open", labels, sourceUpdatedAt: updatedAt });
    store.setIssueProjection(id, { stage: extra.stage ?? "implementation", state: "active", warning: null });
    store.setStageState({ issueId: id, stageId: extra.stage ?? "implementation", status: "blocked", feedbackCycle: 0, configHash: config.hash });
    store.setIssueProjection(id, { stage: extra.stage ?? "implementation", state: "blocked", warning: "stopped" });
    store.setQueueRank(id, store.nextQueueRank());
    store.activateEnrollment(id);
    sourceIssues.set(number, { id, number, url: `https://example.com/owner/my-app/issues/${number}`, title: id, body: extra.body ?? "", state: "open", stateReason: null, labels, updatedAt, author: extra.author ?? "maintainer" });
  }
  function stop(id: string, issueId: string, reason = "CI failed: build", stage = "implementation", body = "") {
    store.beginStageTransition({
      id, issueId, fromStage: stage, toStage: stage, kind: "stopped", sourceMutationId: null,
      detail: { reason, requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: issueId, body } },
    });
    store.completeStageTransition(id);
  }
  /** Records a completed stop with no event, as if the initial recovery run was missed. */
  function stopQuietly(id: string, issueId: string, reason = "CI failed: build", stage = "implementation") {
    store.beginStageTransition({
      id, issueId, fromStage: stage, toStage: stage, kind: "stopped", sourceMutationId: null,
      detail: { reason, requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: issueId, body: "" } },
    });
    store.sqlite().exec(`UPDATE stage_transitions SET status = 'completed', completed_at = created_at WHERE id = '${id}'`);
  }
  /** A change request for the item with the given checks on the current head. */
  function withChange(issueId: string) {
    // The code host fake answers for pull request 5 whichever item asks; the stored id is only the item's own handle.
    store.upsertPullRequest({ issueId, id: issueId === "item" ? "pr-5" : `pr-5-${issueId}`, number: 5, url: "https://example.com/owner/my-app/pull/5", state: "open" });
  }
  async function settle() {
    await store.events().settled();
    await current().waitForRecoveryRuns();
    await current().waitForStopSummaryRuns();
    await store.events().settled();
  }

  return {
    root, config, access, get store() { return store; }, github, ci, host, changes, sourceIssues, created, comments, labelWrites, gates, runs, instructions,
    get service() { return live; },
    setBody(next: RunBody) { body = next; },
    hostState,
    seed, stop, stopQuietly, withChange, settle,
    /** `started` resolves when a run body first waits on `gate`, so a test can wait for the run to be held. */
    holdRuns() {
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const reached = Promise.withResolvers<void>();
      return { get gate() { reached.resolve(); return gate; }, started: reached.promise, open: () => release?.() };
    },
    /** Closes the service and store and opens both again on the same file. */
    async restart() {
      await live.close();
      const reopened = await ConveyorStore.open(databasePath);
      store = reopened;
      live = build(reopened);
      return { store: reopened, service: live };
    },
    async close() {
      await live.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export type RecoveryWorld = Awaited<ReturnType<typeof recoveryWorld>>;
