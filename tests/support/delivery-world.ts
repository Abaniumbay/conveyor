// A whole delivery world with fakes at the outside edges only: the packaged default
// configuration (examples/config, included with `!include builtin:`) with one repository, real git (a bare origin, a clone and the real
// WorkspaceManager), a fake code host, CI provider, GitHub items adapter and harness, and real
// `bun run` deploy/verify scripts. `drive` stands in for the reconciler between stages: it applies
// the labels the engine wrote and makes the next stage ready.

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";

import type { CiChange, CiProvider, CiRun, CiTestReport, CiTestReportLocator } from "../../src/app/ci-provider";
import { ConveyorService } from "../../src/app/service";
import { gateRoots } from "../../src/gates/files";
import { InProcessGates } from "./in-process-gates";
import { hostContainerBackend } from "./host-container-backend";
import { CodeHostRegistry } from "../../src/codehost/registry";
import type { ChangeDelivery, ChangeRequest, CodeHost, ReviewArtifact, ReviewThreadState } from "../../src/codehost/types";
import { loadConfig } from "../../src/config/load";
import { DEFAULT_CI_TYPE, type LoginState, type Plugin } from "../../src/core/plugins";
import { PLUGINS } from "../../src/plugins";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { CriterionApprovals, criterionTextHash } from "../../src/db/review-records";
import type { Harness, HarnessRunInput } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { criteriaDigest, parseManagedSections, renderTestPlanSection, upsertManagedSection } from "../../src/source/managed-sections";
import type { SourceIssue } from "../../src/source/types";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { renderBreakdownPlan } from "../../src/tasks/breakdown";
import { dispatchTool } from "../../src/tasks/dispatch";
import { criteriaOf } from "../../src/tasks/item";
import type { WaitEventListenerFactory } from "../../src/source/events";
import { cliGit } from "../../src/workspace/git";
import type { DeployRun } from "../../src/codehost/deploy";
import { githubPlugins } from "./plugins";
import { z } from "zod";

/** A provider schema that accepts any entry: these tests are not about provider configuration. */
const anyProvider = z.object({ type: z.string() }).passthrough();

const EXAMPLES = path.resolve(import.meta.dir, "../../examples");
export const REQUIRED_DESCRIPTION = "The implementation explains how the feature satisfies its pull-request criterion.";
export const CRITERIA_BODY = "<!-- conveyor:acceptance-criteria:start -->\n- [ ] The pull request explains how it works <!-- conveyor:criterion:works -->\n<!-- conveyor:acceptance-criteria:end -->\n";

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", "-c", "user.email=t@example.test", "-c", "user.name=Tests", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

export interface DeliveryWorld {
  root: string;
  config: Awaited<ReturnType<typeof loadConfig>>;
  store: ConveyorStore;
  service: ConveyorService;
  host: FakeHost;
  ci: { runs: CiRun[]; starts: number; reruns: number; lists: number };
  /** Every agent invocation: the stage it ran for, in order. */
  agentRuns: string[];
  /** Every prompt an agent was started with, in order, with the stage it ran for. */
  prompts: Array<{ stage: string; prompt: string }>;
  /** Every read of the quality report locator: the commit asked for, in order. */
  qualityReads: string[];
  /** Every distinct head the fake code host has had, in order. */
  heads: string[];
  /** Every script invocation (`deploy` or `verify`), in order. */
  scriptRuns: string[];
  /** The label sets the engine wrote to the source, in order. */
  labelWrites: string[][];
  /** The stages the item was executed at, one entry per execute call. */
  executed: string[];
  /** Executes the item's current stage once, as the scheduler would; `signal` is the service's shutdown signal. */
  step(signal?: AbortSignal): Promise<void>;
  /** Runs the item until it is done (or the step limit), or until `until` says so before a step; an aborted `signal` stops it too. */
  drive(limit?: number, until?: () => boolean, signal?: AbortSignal): Promise<void>;
  /** Closes the service and its store, reopens the database file and starts a new service over it, as a restart does; the repository and its worktree stay. */
  restart(): Promise<void>;
  /** GitHub closes the source issue, as a person or a late auto-close would, and delivers the signed `issues.closed` webhook. */
  closeIssueOnGitHub(): Promise<void>;
  /** GitHub delivers the signed `issues` webhook of `action` for the issue as it is now. */
  deliverIssueEvent(action: string, deliveryId: string): Promise<void>;
  /** A person edits the issue's labels on GitHub; the next sync reads them. */
  editLabelsOnGitHub(edit: (labels: string[]) => string[]): void;
  /** The labels the source issue carries now. */
  sourceLabels(): string[];
  /** From now on the service reads the source again after its own writes, as it does outside the driver (the driver still schedules nothing). */
  readSourceAfterWrites(): void;
  close(): Promise<void>;
}

/** What a review run does in a test: it approves by default; a finding is recorded through the real `change.comment` task. */
export interface ReviewPlan {
  approve?: boolean;
  status?: "changes-requested";
  /** The review reports `blocked` with this reason; `{finding}` stands for the id of the open finding. */
  blocked?: string;
  finding?: { path?: string; line?: number; type?: string };
}

/** What a test hook is told, and the one thing it may do: push a real new commit, which becomes the head. */
export interface HookEvent { stage: string; count: number; host: FakeHost; pushCommit(name: string): Promise<string> }

export interface FakeHost extends CodeHost {
  headSha: string;
  merges: Array<{ id: string; expectedHeadSha?: string }>;
  state: ChangeRequest["state"];
  descriptionUpdates: number;
  humanBodyEdits: number;
  pushes: number;
  ensures: number;
  checklistUpdates: number;
  /** The native review the host reports: artifacts (findings from people or bots) and threads that are not Conveyor findings'. */
  artifacts: ReviewArtifact[];
  extraThreads: ReviewThreadState[];
  /** The review threads of Conveyor's own findings, by finding id: the host keeps them as `createFinding` made them. */
  findingThreads: Map<string, ReviewThreadState>;
  /** Every finding projection: createFinding inputs, in order. */
  projected: Array<{ findingId: string; projection: string; priority?: string }>;
  /** Every finding the host was told to show as not fixed, in order. */
  advisory: Array<{ findingId: string; projection: string; priority?: string }>;
  /** The finding ids whose thread the host resolved, in order. */
  resolvedThreads: string[];
  /** The next `projectAdvisoryFinding` calls that throw. */
  advisoryFailures: number;
  /** How many `projectAdvisoryFinding` calls the host received, failed ones included. */
  advisoryAttempts: number;
  /** The next `createFinding` calls that throw, as a code host outage does. */
  createFailures: number;
  /** The repository file reads answer "missing", as a head without the linked test does. */
  filesMissing: boolean;
  /** What the host reports of a deploy: the workflow runs by commit, the commits after the merge commit and which of them contain it. */
  deploy: { runs: Record<string, DeployRun[]>; after: string[]; containing: Set<string> };
  /** Someone comments on the thread of a finding. */
  commentOnFindingThread(findingId: string, comment: { counted: boolean; own: boolean }): void;
}

function fakeHost(options: { afterChecklistUpdate?: () => void; onHead?: (sha: string) => void } = {}): FakeHost {
  const id = "github:owner/conveyor#pr-5";
  let body = "";
  let headSha = "";
  const host: FakeHost = {
    get headSha() { return headSha; },
    set headSha(value: string) { headSha = value; if (value) options.onHead?.(value); },
    merges: [],
    state: "open",
    descriptionUpdates: 0,
    humanBodyEdits: 0,
    pushes: 0,
    ensures: 0,
    checklistUpdates: 0,
    artifacts: [],
    extraThreads: [],
    findingThreads: new Map(),
    projected: [],
    advisory: [],
    resolvedThreads: [],
    advisoryFailures: 0,
    advisoryAttempts: 0,
    createFailures: 0,
    filesMissing: false,
    deploy: { runs: {}, after: [], containing: new Set() },
    async deployRuns(input) { return host.deploy.runs[input.commit] ?? []; },
    async commitStatus() { return null; },
    async commitContains(input) { return host.deploy.containing.has(input.candidate); },
    async commitsAfter() { return host.deploy.after; },
    async rerunFailedJobs() {},
    commentOnFindingThread(findingId, comment) {
      const thread = host.findingThreads.get(findingId);
      if (!thread) throw new Error(`no thread for finding ${findingId}`);
      thread.comments.push(comment);
    },
    async pushBranch(input) {
      host.pushes += 1;
      await git(input.workspace.path, "push", "--set-upstream", "origin", input.workspace.branch);
      host.headSha = await git(input.workspace.path, "rev-parse", "HEAD");
      return { pushed: true };
    },
    async ensureChange() { host.ensures += 1; return change(); },
    async getChange() { return change(); },
    async readFileAtRevision() { return host.filesMissing ? null : "feature\n"; },
    async listChangedPaths(input) {
      // The authoritative head read: an expected head that is no longer the head has moved.
      if (input.expectedHeadSha !== undefined && input.expectedHeadSha !== host.headSha) return { available: false, reason: "head-moved" };
      return { available: true, paths: [] };
    },
    sourceFileUrl(input) { return `https://example.com/${input.headSha}/${input.path}#L${input.line}`; },
    async mergeChange(input) {
      host.merges.push({ id: input.id, ...(input.expectedHeadSha ? { expectedHeadSha: input.expectedHeadSha } : {}) });
      host.state = "merged";
      return { merged: true, sha: "merge-sha" };
    },
    async setChangeChecklist(input) {
      host.checklistUpdates += 1;
      body = upsertManagedSection(body, "acceptance-criteria", input.markdown, parseManagedSections(body).revision);
      options.afterChecklistUpdate?.();
    },
    async setChangeDescription(input) {
      const updated = upsertManagedSection(body, "description", input.markdown, parseManagedSections(body).revision);
      if (updated !== body) host.descriptionUpdates += 1;
      body = updated;
      return change();
    },
    async getChangeDelivery(): Promise<ChangeDelivery> {
      const current = change();
      return {
        change: current, checks: [],
        pullRequest: {
          number: 5, url: current.url, state: current.state, merged: current.state === "merged", mergedAt: null,
          mergeCommitSha: current.state === "merged" ? "merge-sha" : null, draft: false, mergeState: "clean",
          headBranch: "", headSha: host.headSha, baseBranch: "main",
        },
      };
    },
    async createFinding(input) {
      if (host.createFailures > 0) { host.createFailures -= 1; throw new Error("GitHub is down"); }
      const n = host.projected.length + 1;
      const projection = input.path !== undefined && input.line !== undefined ? `inline:${n}` : `comment:${n}`;
      host.projected.push({ findingId: input.findingId, projection, ...(input.priority ? { priority: input.priority } : {}) });
      if (projection.startsWith("inline:")) {
        host.findingThreads.set(input.findingId, {
          providerKey: `thread:T${n}`, author: "conveyor", url: `https://example.test/thread/${n}`, counted: true, resolved: false,
          findingId: input.findingId, comments: [{ counted: true, own: true }],
        });
      }
      return { url: `https://example.test/finding/${n}`, projection };
    },
    async resolveFindingProjection(input) {
      const thread = host.findingThreads.get(input.findingId);
      if (thread) { thread.resolved = true; thread.comments.push({ counted: true, own: true }); host.resolvedThreads.push(input.findingId); }
    },
    async resolveNativeFinding() {},
    async projectAdvisoryFinding(input) {
      host.advisoryAttempts += 1;
      if (host.advisoryFailures > 0) { host.advisoryFailures -= 1; throw new Error("GitHub is down"); }
      const thread = host.findingThreads.get(input.findingId);
      // As the GitHub adapter: a counted reply nobody answered is not answered here, and its thread stays open.
      if (thread) {
        const lastOwn = thread.comments.reduce((index, comment, at) => comment.own ? at : index, -1);
        if (thread.comments.slice(lastOwn + 1).some((comment) => comment.counted && !comment.own)) throw new Error("the thread has a reply that is not answered");
      }
      host.advisory.push({ findingId: input.findingId, projection: input.projection, ...(input.priority ? { priority: input.priority } : {}) });
      if (thread && !thread.resolved) { thread.resolved = true; thread.comments.push({ counted: true, own: true }); host.resolvedThreads.push(input.findingId); }
    },
    async deleteBranch() { return "deleted" as const; },
    async listReviewArtifacts() { return host.artifacts; },
    async listReviewThreadStates() { return [...host.findingThreads.values(), ...host.extraThreads].map((thread) => ({ ...thread, comments: [...thread.comments] })); },
  };
  const change = (): ChangeRequest => ({
    id, number: 5, url: "https://github.com/owner/conveyor/pull/5", state: host.state, headSha: host.headSha,
    draft: false, mergeable: true, body,
  });
  return host;
}

const envelope = (summary: string): RunEnvelope => ({
  stageResult: { outcome: "success", status: "done", summary, reason: null, metrics: {} },
  sessionId: null, usage: { ...EMPTY_USAGE }, cost: { ...UNAVAILABLE_COST }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "",
});

/**
 * The repository's `settings.baseTests` with a stub command that reports the linked test `feature` as passed on the base
 * unless `feature.txt` (kept at its change-head content in the copy) says `fails-on-base`, in which case it reports it failed.
 */
/** Whether the review agent approves the criteria: unless the world says otherwise, and when a required description is the one given. */
function approvesCriteria(options: { reviewApproves?: boolean; requireDescription?: boolean }, description: string | undefined): boolean {
  return options.reviewApproves !== false && (!options.requireDescription || description === REQUIRED_DESCRIPTION);
}

async function baseTestsSetting(root: string, settings: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
  const command = path.join(root, "base-tests.ts");
  await writeFile(command, [
    `import { readFileSync, writeFileSync, mkdirSync } from "node:fs";`,
    `const request = JSON.parse(await Bun.stdin.text());`,
    `const outcome = readFileSync("feature.txt", "utf8").includes("fails-on-base") ? "<failure/>" : "";`,
    `mkdirSync(request.report.split("/").slice(0, -1).join("/") || ".", { recursive: true });`,
    `writeFileSync(request.report, \`<testsuite><testcase name="feature">\${outcome}</testcase></testsuite>\`);`,
    "",
  ].join("\n"));
  return { ...settings, baseTests: { command, report: "reports/junit.xml", testFiles: ["feature.txt"] } };
}

/** Replaces the verify stage's script with the built-in deploy check on this workflow. */
interface DeployCheckOption { workflow: string }

/** Puts `change.codeUnchanged` into the review stage's exit gate, returning to `return` when the code changed. */
interface CodeGuardOption { return: string }

/**
 * The stage list with the ids in `renames` changed and every configured reference to them rewritten: the `return` of an `onFail`
 * and the `after` of a `with`. A stage list that refers to an id it does not have is the loader's error to report.
 */
export function renamedStages<T extends RenamableStage>(stages: readonly T[], renames: Record<string, string>): T[] {
  const name = (id: unknown) => (typeof id === "string" ? renames[id] ?? id : id);
  const rewrite = (task: RenamableTask): RenamableTask => ({
    ...task,
    ...(task.with?.after !== undefined ? { with: { ...task.with, after: name(task.with.after) } } : {}),
    ...(task.onFail?.return !== undefined ? { onFail: { ...task.onFail, return: name(task.onFail.return) } } : {}),
  });
  return stages.map((stage) => ({
    ...stage,
    id: name(stage.id) as string,
    ...(stage.actions ? { actions: stage.actions.map(rewrite) } : {}),
    ...(stage["exit-gate"] ? { "exit-gate": stage["exit-gate"].map(rewrite) } : {}),
  }));
}

export interface FunctionGateStage { scripts: Record<string, string>; enter?: unknown[]; exit: unknown[] }

/** The parts of a stage entry a rename reads: the references a task carries are `with.after` and `onFail.return`. */
interface RenamableTask { with?: { after?: unknown; [key: string]: unknown }; onFail?: { return?: unknown; [key: string]: unknown }; [key: string]: unknown }
interface RenamableStage { id: string; actions?: RenamableTask[]; "exit-gate"?: RenamableTask[] }

/** The packaged stage list with the check-only stages a test asks for; the packaged `quality` stage is their model. */
async function stagesWith(options: { checkOnlyStageBefore?: readonly string[]; ciGateStage?: boolean; renameStages?: Record<string, string>; stageDisplayNames?: Record<string, string>; codeGuard?: CodeGuardOption; codeGuardStages?: boolean; preflightBeforeDeploy?: boolean; functionGates?: FunctionGateStage; deployCheck?: DeployCheckOption }): Promise<unknown[]> {
  const packaged = (parse(await readFile(path.join(EXAMPLES, "config/stages.yaml"), "utf8")) as Array<{ id: string; "exit-gate"?: unknown[] }>).map((stage) =>
    // The check goes first in review's exit gate, so a failure of it is the one that decides.
    options.codeGuard && stage.id === "review" ? { ...stage, "exit-gate": [{ id: "codeUnchanged", task: "change.codeUnchanged", onFail: { return: options.codeGuard.return } }, ...stage["exit-gate"]!] } : stage);
  const quality = packaged.find((stage) => stage.id === "quality")!;
  const ciGate = { ...quality, id: "ci-gate", "exit-gate": [{ id: "ciGate", task: "ci.passed", wait: { timeout: "3h", poll: "1m" } }] };
  // Two check-only stages with names of their own, the second guarding the code and returning to the first.
  const polish = { ...quality, id: "polish", "exit-gate": [{ id: "pushed", task: "workspace.pushed" }] };
  const audit = { ...quality, id: "audit", "exit-gate": [{ id: "codeUnchanged", task: "change.codeUnchanged", onFail: { return: "polish" } }] };
  // A script stage of its own after the merge, ahead of the deployment: it checks and replays safely.
  const preflight = { ...quality, id: "preflight", actions: [{ id: "preflightScript", task: "script.run", with: { script: "./stages/verify.ts", recovery: "replay-safe" } }], "exit-gate": [{ id: "preflighted", task: "script.succeeded", with: { run: "preflightScript" }, onFail: { stop: "needs-intervention" } }] };
  const gated = options.functionGates ? { ...quality, id: "gated", ...(options.functionGates.enter ? { "enter-gate": options.functionGates.enter } : {}), "exit-gate": options.functionGates.exit } : null;
  // The verify stage waits for the merged change's deploy with the built-in check instead of running a script.
  const deployed = options.deployCheck ? { id: "deployed", task: "deploy.deployed", with: { workflow: options.deployCheck.workflow }, wait: { timeout: "3h", poll: "1m" } } : null;
  const stages = packaged.map((stage) => deployed && stage.id === "verify" ? { ...stage, actions: [], "exit-gate": [deployed] } : stage).flatMap((stage) => stage.id === "review"
    ? [...(gated ? [gated] : []), ...(options.ciGateStage ? [ciGate] : []), ...(options.codeGuardStages ? [polish, audit] : []), stage]
    : stage.id === "deploy" && options.preflightBeforeDeploy ? [preflight, stage] : [stage]);
  const withChecks = stages.flatMap((stage) => options.checkOnlyStageBefore?.includes(stage.id) ? [{ ...quality, id: `before-${stage.id}` }, stage] : [stage]);
  const named = options.stageDisplayNames ? withChecks.map((stage) => options.stageDisplayNames![(stage as { id: string }).id] ? { ...stage, name: options.stageDisplayNames![(stage as { id: string }).id] } : stage) : withChecks;
  return options.renameStages ? renamedStages(named as RenamableStage[], options.renameStages) : named;
}

/** Every call the service makes to the code host is announced to `onCall` before the host answers it. */
function announceHostCalls(host: object, onCall: ((method: string) => void | Promise<void>) | undefined): void {
  if (!onCall) return;
  for (const [name, member] of Object.entries(host)) {
    if (typeof member !== "function") continue;
    const method = member as (...args: unknown[]) => unknown;
    Object.assign(host, { [name]: async (...args: unknown[]) => { await onCall(name); return method.apply(host, args); } });
  }
}

/** The item Conveyor already knows at its first stage, unless the world has it read for the first time by the first sync. */
function seedIssue(store: ConveyorStore, options: DeliveryWorldOptions, named: (stage: string) => string, configHash: string): void {
  if (options.firstRead) return;
  store.upsertIssue({
    id: "issue", repositoryId: "conveyor", sourceNumber: 1, sourceUrl: "https://github.com/owner/conveyor/issues/1",
    title: "Add the feature", body: "A feature request.", sourceState: "open", labels: ["conveyor", `conveyor:${named("refinement")}`],
    sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.setIssueProjection("issue", { stage: named("refinement"), state: "active", warning: null });
  store.setQueueRank("issue", store.nextQueueRank());
  store.setStageState({ issueId: "issue", stageId: named("refinement"), status: "ready", feedbackCycle: 0, configHash });
}

/** The issue on the fake GitHub at the start. */
function initialSourceIssue(options: DeliveryWorldOptions, named: (stage: string) => string) {
  return {
    id: "issue", number: 1, url: "https://github.com/owner/conveyor/issues/1", title: "Add the feature", body: "A feature request.",
    state: "open" as const, labels: [...(options.sourceLabels ?? ["conveyor", `conveyor:${named("refinement")}`])], updatedAt: "2026-01-01T00:00:00Z",
  };
}

/** The packaged file a section of the configuration includes, or the copy of it in the directory when it carries aliases. */
function includeSource(section: string, aliases: unknown): string {
  return section === "providers" && aliases ? "" : "builtin:";
}

/** The labels block sits on the item providers of the packaged providers file; a copy of it carries the approval aliases. */
async function writeAliasedProviders(directory: string, aliases: Readonly<Record<string, string>> | undefined): Promise<void> {
  if (!aliases) return;
  const providers = parse(await readFile(path.join(EXAMPLES, "config/providers.yaml"), "utf8")) as { items: Record<string, { labels: Record<string, unknown> }> };
  const aliased = { ...providers.items.github!.labels, approvalAliases: aliases };
  for (const entry of Object.values(providers.items)) entry.labels = aliased;
  await writeFile(path.join(directory, "providers.yaml"), stringify(providers));
}

/** Writes the entrypoint: the packaged configuration with one repository and the settings and stages a test asks for. */
async function writeConfiguration(root: string, directory: string, repository: unknown, options: {
  interruptGrace?: string; approvalAliases?: Readonly<Record<string, string>>; settings?: Record<string, unknown>; managedWebhook?: boolean; steering?: boolean; checkOnlyStageBefore?: readonly string[]; ciGateStage?: boolean; codeGuard?: CodeGuardOption; codeGuardStages?: boolean;
  renameStages?: Record<string, string>; stageDisplayNames?: Record<string, string>; preflightBeforeDeploy?: boolean; legacyPipelines?: boolean; functionGates?: FunctionGateStage; deployCheck?: DeployCheckOption;
}): Promise<string> {
  const ownStages = [options.ciGateStage, options.checkOnlyStageBefore, options.codeGuard, options.codeGuardStages, options.renameStages, options.stageDisplayNames, options.preflightBeforeDeploy, options.functionGates, options.deployCheck].some(Boolean) ? await stagesWith(options) : null;
  const entrypoint = path.join(directory, "conveyor.yaml");
  await writeAliasedProviders(directory, options.approvalAliases);
  await writeFile(entrypoint, [
    stringify({
      settings: {
        database: path.join(root, "data/conveyor.sqlite"), logs: path.join(root, "data/logs"),
        workspaces: path.join(root, "data/worktrees"), artifacts: path.join(root, "data/artifacts"),
        ...(options.interruptGrace === undefined ? {} : { interruptGrace: options.interruptGrace }),
        // Every agent run goes to a worker and needs an image; the harness here is a fake that never starts one.
        image: { reference: "example.com/app:1" },
        // The runs that start on the coordinator (the Operator, the gates) need an engine; the gates here are in-process and the harness a fake.
        containerRuntime: { engine: "podman" },
        ...options.settings,
      },
      ...(options.managedWebhook || options.steering
        ? { web: { ...(options.managedWebhook ? { publicUrl: "https://conveyor.example.com" } : {}), ...(options.steering ? { steering: { agent: "kaveh", workspace: path.join(root, "operator") } } : {}) } }
        : {}),
      repositories: { conveyor: repository },
      ...(ownStages ? { stages: ownStages } : {}),
    }),
    // The deprecated `pipelines:` mode carries the packaged reference pipeline in place of the stage list.
    ...["providers", "harnesses", "agents", ...(options.legacyPipelines ? ["pipelines"] : ownStages ? [] : ["stages"])].map((section) => `${section}: !include ${includeSource(section, options.approvalAliases)}${section}.yaml`),
    "",
  ].join("\n"));
  return entrypoint;
}

/** The fake CI at the start: one finished run, and how often the provider was asked. */
function firstCi(state: "passed" | "failed") {
  return {
    runs: [{ id: "1", name: "Tests", url: "https://ci.test/1", state, canRerun: false, hasLog: true }] as CiRun[],
    starts: 0,
    reruns: 0,
    lists: 0,
  };
}

/** Fails the run as the test asked, or as an interrupted one. */
function failIfAsked(options: Parameters<typeof deliveryWorld>[0], stage: string, agentRuns: string[], signal: AbortSignal | undefined): void {
  const failure = options?.failAgent?.({ stage, count: agentRuns.filter((entry) => entry === stage).length }) ?? options?.agentFailure;
  if (failure) throw failure;
  if (signal?.aborted) throw new Error("the run was interrupted");
}

/** A failed attempt waits for its retry timer; this is the timer firing. */
function fireRetryTimer(store: ConveyorStore, stageId: string, configHash: string): void {
  if (store.getStageState("issue")!.status !== "error" || !store.getIssue("issue")!.warning?.includes("will retry in")) return;
  store.setStageState({ issueId: "issue", stageId, status: "ready", feedbackCycle: 0, configHash });
}

/** darya: criteria, a system label, the type, Effort and the Refinement section, as the item.set* tools would write them. */
function recordRefinement(store: ConveyorStore): void {
  const issue = store.getIssue("issue")!;
  let body = `${CRITERIA_BODY}\n<!-- conveyor:refinement:start -->\n## Refinement\n\nA small feature.\n<!-- conveyor:refinement:end -->\n`;
  body = upsertManagedSection(body, "breakdown", renderBreakdownPlan({ decision: "no-split", review: "proposed" }), parseManagedSections(body).revision);
  store.upsertIssue({ ...issue, body, labels: [...issue.labels, "backend"], sourceUpdatedAt: new Date().toISOString() });
  // item.setType / item.setFields keep the type and Effort in the store as well as on GitHub.
  store.setIssueMetadata(issue.id, { type: "Feature", fields: { Effort: "Low" } });
}

/** The refinement review approves the breakdown. */
function approveBreakdown(store: ConveyorStore): void {
  const issue = store.getIssue("issue")!;
  const body = upsertManagedSection(issue.body, "breakdown", renderBreakdownPlan({ decision: "no-split", review: "approved" }), parseManagedSections(issue.body).revision);
  store.upsertIssue({ ...issue, body, sourceUpdatedAt: new Date().toISOString() });
}

/** What a stage records on the item before its own work. */
const RECORDS: Record<string, (store: ConveyorStore) => void> = { refinement: recordRefinement, "refinement-review": approveBreakdown };

export interface DeliveryWorldOptions {
  requireDescription?: boolean;
  pauseBeforeChangeEnsure?: boolean;
  pauseBeforeCiStart?: boolean;
  /** CI fails the first head with this log; the implementation attempt that follows pushes a new head, which passes. */
  ciFailsFirstHead?: string;
  deployScript?: string;
  /** Runs the packaged legacy `pipelines:` configuration (pipeline `delivery`), unchanged, in place of the stage list. */
  legacyPipelines?: boolean;
  /** Puts a script stage `preflight` (replay-safe) directly before the deployment stage, whose deploy step keeps the packaged `reconcile` recovery. */
  preflightBeforeDeploy?: boolean;
  /** The verify stage has no script: its exit gate is the built-in deploy check on this workflow (`host.deploy` scripts what the host reports). */
  deployCheck?: DeployCheckOption;
  /** The verify script, in place of the one that logs and succeeds. */
  verifyScript?: string;
  /**
   * Renames packaged stages: `{ review: "inspect" }` gives the stage that is packaged as `review` the id `inspect`, and every
   * configured reference to it (`onFail.return`, `with.after`, repository overrides) follows. A mapping may swap ids.
   * Hooks, prompts and the executed list carry the new ids.
   */
  renameStages?: Record<string, string>;
  /** Gives packaged stages a configured `name`, keyed by the packaged id: `{ review: "Code review" }`. */
  stageDisplayNames?: Record<string, string>;
  /** Automatic reruns of a failed check (`ci.flaky.maxReruns`). Default none, as for a repository. */
  ciReruns?: number;
  /** Leave the deploy and verify steps on the default sandbox instead of `sandbox: false`. */
  sandboxedScripts?: boolean;
  interruptGrace?: string;
  /** GitHub closes the issue after the merge, as `Closes #n` does. False models a dropped auto-close. Default true. */
  githubClosesIssue?: boolean;
  /** Use the public service scheduling and pause lifecycle instead of the delivery driver. */
  publicLifecycle?: boolean;
  /** Called with the name of every request the service makes to GitHub, as it is made. */
  onGithubCall?: (method: string) => void | Promise<void>;
  /** Conveyor manages the repository's webhook, so periodic ticks do not read the repository. Default: polling. */
  managedWebhook?: boolean; steering?: boolean; // `steering` configures the Operator (`web.steering`), as continuing blocked work needs
  /** Called with the labels the engine asks to write, before GitHub carries them and after the move they belong to was recorded as pending. */
  beforeLabelWrite?: (requested: readonly string[]) => void | Promise<void>;
  /** Called once GitHub carries the labels the engine wrote, before the engine learns that the write succeeded. */
  afterLabelWrite?: (labels: readonly string[]) => void | Promise<void>;
  /** Puts a check-only stage `before-<stage>`, whose gate passes at once, directly before each of these stages. */
  checkOnlyStageBefore?: readonly string[];
  /** The route the implementation stage's `ciGate` takes when CI fails, as a pipeline that hands a CI failure to an earlier stage has it. */
  ciGateOnFail?: { return: string };
  /** Adds a check-only `ci-gate` stage before review, as a repository that gates on CI in its own stage does. */
  ciGateStage?: boolean;
  /** Adds the code guard check, `change.codeUnchanged`, as the first gate of the review stage; a change returns the item to `return`. */
  codeGuard?: CodeGuardOption;
  /** Inserts, before review, the check-only stages `polish` and `audit`; the gate of `audit` is the code guard returning to `polish`. */
  codeGuardStages?: boolean;
  /** Every agent invocation fails with this error before doing any work, as a crashed runner does. */
  agentFailure?: Error;
  /** What Codex's login check answers, in place of the real one. */
  loginState?: () => Promise<LoginState>;
  /** Fails the agent run that starts as `stage` for the `count`th time, as a crashed runner does. */
  failAgent?: (event: { stage: string; count: number }) => Error | undefined;
  /** What the `count`th review run does (default: it approves). */
  review?: (event: { count: number; headSha: string }) => ReviewPlan | undefined;
  /** The summary every agent run reports, in place of "<stage> done". */
  agentSummary?: string;
  /** Extra `settings` entries of the configuration, such as `history` or `retries`. */
  settings?: Record<string, unknown>; baseTests?: boolean; // `baseTests`: configure the repository's base-test setting, see baseTestsSetting.
  /** The service's pull request event listener. */
  waitEvents?: WaitEventListenerFactory;
  /** Reads a commit's CI runs instead of the fake provider, as a test that goes through the GitHub client does. */
  ciList?: CiProvider["list"];
  /** The repository's CI settings: its mode and the quality report locator. Default: required, JUnit only. */
  ci?: { mode?: "required" | "advisory"; quality?: CiTestReportLocator };
  /** The runs CI lists for a head, in place of `world.ci.runs`; `heads` is every head so far, oldest first. */
  ciRunsFor?: (head: string, heads: readonly string[]) => CiRun[] | undefined;
  /** The JUnit reports the provider serves for a head and its runs, in place of `junitReport`'s single one. */
  ciReports?: (head: string, runs: readonly CiRun[]) => CiTestReport[];
  /** The quality report the provider serves for a head (`null`: none; `heads` as above). */
  qualityReport?: (head: string, heads: readonly string[]) => string | null;
  /** The JUnit report the provider serves for a head, in place of the one with the linked test. */
  junitReport?: (head: string) => string;
  /** Implementation runs after the first push a new head, as a fix after a return does: all of them, or those the function accepts (by run number). */
  pushOnReturn?: boolean | ((run: number) => boolean);
  /** The result an agent run reports in place of the ordinary one, when it returns one (`count` as for `onAgent`). */
  agentResult?: (event: { stage: string; count: number }) => RunEnvelope["stageResult"] | undefined;
  /** Called as an agent for `stage` starts, `count` being how many times that stage has run its agent. */
  onAgent?: (event: HookEvent) => void | Promise<void>;
  /** Whether the review agent approves the item's criteria, as the packaged reviewer does. Default true. */
  reviewApproves?: boolean;
  /** The labels the source issue carries from the start (default: the enrollment and refinement labels). */
  sourceLabels?: readonly string[];
  /** Conveyor has not read the source issue yet: the first sync enrolls it, as it does an issue it meets for the first time. */
  firstRead?: boolean;
  /** `labels.approvalAliases`: the label that requires approval at a stage, where the default one cannot be used. */
  approvalAliases?: Readonly<Record<string, string>>;
  /** Called with the name of every read the fake code host answers (`getChange`, ...), as it is made. */
  onHostCall?: (method: string) => void | Promise<void>;
  /** Puts a stage `gated` (no actions) before review with these function gates; `scripts` are written to `<home>/scripts`. */
  functionGates?: FunctionGateStage;
  /** The todo list the implementation agent sets on its `count`th run (default: one finished todo, set whenever the round's list is empty). */
  implementationTodos?: (event: { count: number }) => ReadonlyArray<{ id: string; text: string; status: "pending" | "in_progress" | "done" }> | undefined;
  /** Called as the driver executes `stage`, `count` being how many times it has executed it. */
  onExecute?: (event: HookEvent) => void | Promise<void>;
}

/** Operator scripts are real `bun run` scripts; they record each run in `scriptLog`. */
async function writeOperatorScripts(root: string, scriptLog: string, options: DeliveryWorldOptions): Promise<void> {
  const script = (name: string) => `import { appendFileSync } from "node:fs";\nawait Bun.stdin.text();\nappendFileSync(${JSON.stringify(scriptLog)}, "${name}\\n");\nconsole.log(JSON.stringify({ outcome: "success", summary: "${name} done" }));\n`;
  await writeFile(path.join(root, "deploy.ts"), options.deployScript ?? script("deploy"));
  await writeFile(path.join(root, "verify.ts"), options.verifyScript ?? script("verify"));
  await mkdir(path.join(root, "scripts"), { recursive: true });
  for (const [name, source] of Object.entries(options.functionGates?.scripts ?? {})) await writeFile(path.join(root, "scripts", name), source);
}

/** Sets the implementation agent's todo list on its `count`th run: the test's own, or one finished todo whenever the round's list is empty (the first run, and after each return). */
async function setImplementationTodos(options: DeliveryWorldOptions, count: number, store: ConveyorStore, set: (items: unknown[]) => Promise<unknown>): Promise<void> {
  const todos = options.implementationTodos ? options.implementationTodos({ count }) : (store.todos().get("issue")?.items.length ?? 0) === 0 ? [{ id: "t1", text: "Implement the feature", status: "done" as const }] : undefined;
  if (todos) await set([...todos]);
}

/** The id a packaged stage has in this world, and the packaged stage an id belongs to (the stage's role in the logic below). */
function stageNames(options: DeliveryWorldOptions): { named: (packaged: string) => string; packagedOf: (id: string) => string } {
  const renames = options.renameStages ?? {};
  return {
    named: (packaged) => renames[packaged] ?? packaged,
    packagedOf: (id) => Object.entries(renames).find(([, renamed]) => renamed === id)?.[0] ?? id,
  };
}

/**
 * The repository's overrides: the operator's deploy and verify scripts, and the CI gate's failure route when asked. The delivery flows test
 * delivery, not confinement: their scripts run on the host (and log outside the workspace), unless a test asks for the default sandbox.
 */
function stageOverrides(root: string, options: DeliveryWorldOptions, named: (packaged: string) => string): { stages: Record<string, unknown> } {
  const scriptMode = options.sandboxedScripts ? {} : { sandbox: false };
  return {
    stages: {
      ...(options.ciGateOnFail ? { [named("implementation")]: { "exit-gate": { ciGate: { onFail: options.ciGateOnFail } } } } : {}),
      ...(options.preflightBeforeDeploy ? { preflight: { actions: { preflightScript: { with: { script: path.join(root, "verify.ts"), recovery: "replay-safe", ...scriptMode } } } } } : {}),
      [named("deploy")]: { actions: { deployScript: { with: { script: path.join(root, "deploy.ts"), recovery: options.preflightBeforeDeploy ? "reconcile" : "replay-safe", ...scriptMode } } } },
      ...(options.deployCheck ? {} : { [named("verify")]: { actions: { verifyScript: { with: { script: path.join(root, "verify.ts"), recovery: "replay-safe", ...scriptMode } } } } }),
    },
  };
}

export async function deliveryWorld(options: DeliveryWorldOptions = {}): Promise<DeliveryWorld> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-delivery-world-"));
  const directory = path.join(root, "config");
  await mkdir(directory, { recursive: true });

  // Real git: a bare origin and the repository clone the worktrees are cut from.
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

  const scriptLog = path.join(root, "scripts.log");
  await writeOperatorScripts(root, scriptLog, options);
  const { named, packagedOf } = stageNames(options);

  const example = parse(await readFile(path.join(EXAMPLES, "local/repositories.example.yaml"), "utf8")) as { repositories: Record<string, any> };
  const repository = { ...example.repositories.service, address: "owner/conveyor", folder, ...(options.baseTests ? { settings: await baseTestsSetting(root, example.repositories.service.settings) } : {}) };
  repository.ci = { ...repository.ci, flaky: { maxReruns: options.ciReruns ?? 0, fileIssues: true } };
  if (options.ci) repository.ci = { ...repository.ci, ...(options.ci.mode ? { mode: options.ci.mode } : {}), ...(options.ci.quality ? { quality: options.ci.quality } : {}) };
  if (options.legacyPipelines) repository.pipeline = "delivery";
  repository.overrides = stageOverrides(root, options, named);
  const entrypoint = await writeConfiguration(root, directory, repository, options);
  const config = await loadConfig(entrypoint, undefined, { home: root });
  const openStore = () => ConveyorStore.open(config.settings.database, { contextSummaryBytes: config.settings.history.contextSummaryBytes });
  let store = await openStore();
  store.upsertRepository({ id: "conveyor", configName: "conveyor", source: "github", address: "owner/conveyor", folder, configHash: config.hash });

  const heads: string[] = [];
  const qualityReads: string[] = [];
  const prompts: Array<{ stage: string; prompt: string }> = [];
  let pauseBeforeCiStart = options.pauseBeforeCiStart ?? false;
  const host = fakeHost({
    onHead: (sha) => { if (!heads.includes(sha)) heads.push(sha); },
    afterChecklistUpdate: () => {
      if (!pauseBeforeCiStart) return;
      pauseBeforeCiStart = false;
      store.pauseRepository("conveyor", "operator", "Pause before CI dispatch");
    },
  });
  announceHostCalls(host, options.onHostCall);
  const ci = firstCi(options.ciFailsFirstHead === undefined ? "passed" : "failed");
  const provider: CiProvider = {
    async start() { ci.starts += 1; return []; },
    async list(change: CiChange, commit: string) { ci.lists += 1; return options.ciList ? options.ciList(change, commit) : options.ciRunsFor?.(commit, heads) ?? ci.runs; },
    async rerun() { ci.reruns += 1; },
    async definitions() { return { defined: true, provable: true, summary: "Tests workflow" }; },
    async log() { return options.ciFailsFirstHead ?? ""; },
    async reports(_change: CiChange, commit: string, runs: readonly CiRun[], locator: CiTestReportLocator) {
      if (options.ci?.quality && locator.artifact === options.ci.quality.artifact) {
        qualityReads.push(commit);
        const content = options.qualityReport?.(commit, heads) ?? null;
        return content === null ? [] : [{ runId: "1", artifactId: "2", path: "quality-report.json", content }];
      }
      if (options.ciReports) return options.ciReports(commit, runs);
      return [{ runId: "1", artifactId: "1", path: locator.path, content: options.junitReport?.(commit) ?? '<testsuite><testcase name="feature"/></testsuite>' }];
    },
  };
  const agentRuns: string[] = [];
  let implementationRuns = 0;
  const labelWrites: string[][] = [];
  let sourceIssue: SourceIssue | null = null;
  const github = {
    replaceConveyorLabels: async (_address: string, number: number, requested: string[], preserveLabels: readonly string[] = []) => {
      if (!sourceIssue || sourceIssue.number !== number) throw new Error(`unknown source issue ${number}`);
      await options.beforeLabelWrite?.(requested);
      // Same contract as GitHubAdapter: a preserved label keeps its current presence and
      // cannot be added or removed through the requested list.
      const preserve = new Set(preserveLabels);
      const labels = [
        ...requested.filter((label) => !preserve.has(label)),
        ...sourceIssue.labels.filter((label) => preserve.has(label)),
      ];
      labelWrites.push([...labels]);
      sourceIssue = { ...sourceIssue, labels: [...labels], updatedAt: new Date(Math.max(Date.now(), Date.parse(sourceIssue.updatedAt) + 1)).toISOString() };
      await options.afterLabelWrite?.(labels);
    },
    addComment: async () => 1,
    listIssues: async () => sourceIssue ? [sourceIssue] : [],
    getIssue: async (_address: string, number: number) => {
      if (!sourceIssue || sourceIssue.number !== number) throw new Error(`unknown source issue ${number}`);
      return sourceIssue;
    },
    getIssueProvenance: async () => ({
      enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" },
    }),
    collaboratorPermission: async () => "write" as const,
    listSubIssues: async () => [],
    listDependencies: async () => [],
    upsertStatusComment: async () => 1,
    // The organization defines issue types and the Effort field; mirror the metadata
    // written by the simulated refinement tool as GitHub's current field snapshot.
    listIssueTypes: async () => ["Task", "Bug", "Feature"],
    listIssueFields: async () => [{ id: 1, name: "Effort", dataType: "single_select", options: ["High", "Medium", "Low"] }],
    getIssueFieldValues: async () => store.getIssue("issue")?.metadata.fields ?? {},
  };

  const pushCommit = async (name: string): Promise<string> => {
    const workspace = store.getActiveWorkspace("issue");
    if (!workspace) throw new Error("the item has no workspace to push from");
    await writeFile(path.join(workspace.path, `${name}.txt`), `${name}\n`);
    await git(workspace.path, "add", `${name}.txt`);
    await git(workspace.path, "commit", "-m", `Push ${name}`);
    await git(workspace.path, "push", "origin", workspace.branch);
    host.headSha = await git(workspace.path, "rev-parse", "HEAD");
    return host.headSha;
  };
  /** An agent's call of a task through the real dispatcher, in the run that is running for `stage`. */
  const tool = async (name: string, input: Record<string, unknown>, stage: string, actor: { id: string; name: string; title: string }) => {
    const run = store.listRunsForStage("issue", stage, "producer").find((entry) => entry.status === "running");
    if (!run) throw new Error(`no ${stage} run is running`);
    return dispatchTool(
      { name, input, actor, grant: { runId: run.id, stageId: stage, issueScoped: true, actor, tasks: new Set([name]) } },
      {
        registry: createTaskRegistry(),
        deps: () => ({
          store, config, items: github as never,
          repository: { id: "conveyor", address: "owner/conveyor", folder, baseBranch: "main" },
          issueId: "issue", sourceGuidance: "", git: cliGit, workspaces: {} as never, codeHost: host,
        }),
        liveHeadSha: async () => host.headSha,
        store,
      },
    );
  };
  /** kaveh: closes the open findings a review sent back. */
  const closeFindings = async () => {
    for (const finding of options.review ? store.findings().listVisible("issue").filter((entry) => entry.state === "open") : []) {
      await tool("change.resolveFinding", { findingId: finding.id, verdict: "fixed", comment: "Fixed." }, named("implementation"), { id: "kaveh", name: "Kaveh", title: "Senior Developer" });
    }
  };
  /** One review run: a result of its own when the plan names one, otherwise the ordinary one follows. */
  const reviewRun = async (): Promise<RunEnvelope | undefined> => {
    // shirin approves only after the implementation agent has supplied the requested explanation.
    const issue = store.getIssue("issue")!;
    const body = (await host.getChange({ address: "owner/conveyor", id: "github:owner/conveyor#pr-5" })).body ?? "";
    const description = parseManagedSections(body).sections.description;
    const plan = options.review?.({ count: agentRuns.filter((entry) => entry === named("review")).length, headSha: host.headSha });
    if (plan?.finding) {
      await tool("change.comment", { body: "A problem.", headSha: host.headSha, priority: "P1", ...plan.finding }, named("review"), { id: "shirin", name: "Shirin", title: "Reviewer" });
    }
    if (plan?.blocked) return { ...envelope("blocked"), stageResult: { ...envelope("").stageResult, outcome: "failure", status: "blocked", summary: "review cannot pass", reason: plan.blocked.replace("{finding}", store.findings().listVisible("issue").find((entry) => entry.state === "open")?.id ?? "none") } };
    if (plan?.status) return { ...envelope(options.agentSummary ?? `review done`), stageResult: { ...envelope("").stageResult, status: plan.status, summary: `review found a problem` } };
    if (plan?.approve !== false && approvesCriteria(options, description)) {
      const approvals = new CriterionApprovals(store.sqlite());
      for (const criterion of criteriaOf(issue.body)) {
        approvals.approve({
          issueId: issue.id, criterionId: criterion.id, reviewer: "shirin", headSha: host.headSha,
          checkedAt: new Date().toISOString(), textHash: criterionTextHash(criterion.text),
        });
      }
    }
    return undefined;
  };
  // The legacy pipeline has no planning stage, so its plan is recorded where the item is refined.
  const planningStage = options.legacyPipelines ? "refinement" : "planning";
  const harness: Harness = {
    id: "fake",
    capabilities: { sessionResume: false },
    profile: codexProfile,
    async run(input: HarnessRunInput): Promise<RunEnvelope> {
      const stage = /"stageId": "([\w-]+)"/.exec(input.prompt)?.[1] ?? "unknown";
      agentRuns.push(stage);
      prompts.push({ stage, prompt: input.prompt });
      await options.onAgent?.({ stage, count: agentRuns.filter((entry) => entry === stage).length, host, pushCommit });
      failIfAsked(options, stage, agentRuns, input.signal);
      const reported = options.agentResult?.({ stage, count: agentRuns.filter((entry) => entry === stage).length });
      if (reported) return { ...envelope(`${stage} done`), stageResult: reported };
      RECORDS[packagedOf(stage)]?.(store);
      if (packagedOf(stage) === planningStage) {
        // tara: the plan item.setTestPlan would record, one case for the criterion.
        const issue = store.getIssue("issue")!;
        const plan = renderTestPlanSection({
          criteriaDigest: criteriaDigest(criteriaOf(issue.body)),
          cases: [{ id: "works.1", criterionId: "works", proves: "the pull request explains how it works", boundary: "none", setup: "a change", action: "read the description", expected: "it explains", kind: "behaviour" }],
          constraints: { mustNotTouch: [], reuse: [], redLines: [] },
        });
        const body = upsertManagedSection(issue.body, "test-plan", plan, parseManagedSections(issue.body).revision);
        store.upsertIssue({ ...issue, body, sourceUpdatedAt: new Date().toISOString() });
      } else if (packagedOf(stage) === "implementation") {
        implementationRuns += 1;
        await closeFindings(); await setImplementationTodos(options, implementationRuns, store, (items) => tool("todo.set", { items }, named("implementation"), { id: "kaveh", name: "Kaveh", title: "Senior Developer" }));
        if (implementationRuns === 1) {
          // kaveh: writes a failing-test claim before Conveyor creates the change.
          await writeFile(path.join(input.workspace, "feature.txt"), "feature\n");
          await git(input.workspace, "add", "feature.txt");
          await git(input.workspace, "commit", "-m", "Add the feature");
          const run = store.listRunsForStage("issue", named("implementation"), "producer")[0];
          if (!run) throw new Error("the implementation tool call requires its active run");
          const actor = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };
          await dispatchTool(
            {
              name: "change.recordCriterionTests",
              input: { criteria: [{ criterionId: "works", tests: [{ name: "feature", file: "feature.txt", caseId: "works.1" }] }] },
              actor,
              grant: { runId: run.id, stageId: named("implementation"), issueScoped: true, actor, tasks: new Set(["change.recordCriterionTests"]) },
            },
            {
              registry: createTaskRegistry(),
              deps: () => ({
                store, config, items: github as never,
                repository: { id: "conveyor", address: "owner/conveyor", folder, baseBranch: "main" },
                issueId: "issue", sourceGuidance: "", git: {} as never, workspaces: {} as never,
                codeHost: host,
              }),
              liveHeadSha: async () => store.getCurrentPullRequest("issue") ? host.headSha : null,
              store,
            },
          );
          const branch = await git(input.workspace, "rev-parse", "--abbrev-ref", "HEAD");
          await git(input.workspace, "push", "--set-upstream", "origin", branch);
          host.headSha = await git(input.workspace, "rev-parse", "HEAD");
          if (options.pauseBeforeChangeEnsure) store.pauseRepository("conveyor", "operator", "Pause before opening change");
        } else if ((options.ciFailsFirstHead !== undefined || (typeof options.pushOnReturn === "function" ? options.pushOnReturn(implementationRuns) : options.pushOnReturn)) && implementationRuns >= 2) {
          // kaveh: fixes the failing check and pushes new work, which is a new head whose CI passes.
          await writeFile(path.join(input.workspace, `fix-${implementationRuns}.txt`), "fix\n");
          await git(input.workspace, "add", `fix-${implementationRuns}.txt`);
          await git(input.workspace, "commit", "-m", "Fix the failing check");
          const branch = await git(input.workspace, "rev-parse", "--abbrev-ref", "HEAD");
          await git(input.workspace, "push", "origin", branch);
          host.headSha = await git(input.workspace, "rev-parse", "HEAD");
          if (options.ciFailsFirstHead !== undefined) ci.runs = [{ id: "2", name: "Tests", url: "https://ci.test/2", state: "passed", canRerun: false, hasLog: true }];
        } else if (options.requireDescription) {
          // kaveh: follows the criterion's request through the granted agent tool, not a human body edit.
          const run = store.listRunsForStage("issue", named("implementation"), "producer")[0];
          const pullRequest = store.getCurrentPullRequest("issue");
          if (!run || !pullRequest) throw new Error("the implementation tool call requires its active run and pull request");
          const actor = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };
          await dispatchTool(
            {
              name: "change.setMetadata",
              input: { description: REQUIRED_DESCRIPTION },
              actor,
              grant: { runId: run.id, stageId: named("implementation"), issueScoped: true, actor, tasks: new Set(["change.setMetadata"]) },
            },
            {
              registry: createTaskRegistry(),
              deps: () => ({
                store, config, items: github as never,
                repository: { id: "conveyor", address: "owner/conveyor", folder, baseBranch: "main" },
                issueId: "issue", sourceGuidance: "", git: {} as never, workspaces: {} as never,
                codeHost: host,
              }),
              liveHeadSha: async () => host.headSha,
              store,
            },
          );
        }
      } else if (packagedOf(stage) === "review") {
        const early = await reviewRun();
        if (early) return early;
      }
      return envelope(options.agentSummary ?? `${stage} done`);
    },
  };

  const observed = options.onGithubCall
    ? new Proxy(github, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (...args: unknown[]) => {
          const held = options.onGithubCall!(String(property));
          return held ? held.then(() => value(...args)) : value(...args);
        } : value;
      },
    })
    : github;
  // The public lifecycle reads CI from the simulated GitHub; otherwise the fake CI provider answers.
  const codexPlugin = PLUGINS.find((plugin) => plugin.role === "harness" && plugin.type === "codex");
  const loginOverride: Plugin[] = options.loginState && codexPlugin ? [{ ...codexPlugin, loginState: options.loginState } as Plugin] : [];
  const plugins = options.publicLifecycle
    ? githubPlugins(config, observed as never, undefined, loginOverride)
    : githubPlugins(config, observed as never, undefined, [{ role: "ci", configSchema: anyProvider, type: DEFAULT_CI_TYPE, create: () => provider }, ...loginOverride]);
  const buildService = (forStore: ConveyorStore) => {
    const built = new ConveyorService(config, forStore, observed as never, {
      plugins,
      harnesses: { codex: harness, "claude-code": { ...harness, profile: claudeCodeProfile } },
      codeHosts: new CodeHostRegistry().register("github", host), gates: new InProcessGates(gateRoots(root)), execution: hostContainerBackend,
      ...(options.waitEvents ? { waitEvents: options.waitEvents } : {}),
    });
    if (!options.publicLifecycle) {
      Object.assign(built as object, {
        reconcileRepository: async () => {}, updateStatusComment: async () => {}, schedule: () => {},
      });
    }
    return built;
  };
  let service = buildService(store);

  seedIssue(store, options, named, config.hash);
  sourceIssue = initialSourceIssue(options, named);

  const executed: string[] = [];
  const world: DeliveryWorld = {
    root, config, store, service, host, ci, agentRuns, prompts, qualityReads, heads, labelWrites, executed,
    get scriptRuns() {
      try { return readFileSync(scriptLog, "utf8").split("\n").filter(Boolean); } catch { return []; }
    },
    async step(signal) {
      await (service as unknown as { execute(i: StoredIssue, s: AbortSignal): Promise<void> }).execute(store.getIssue("issue")!, signal ?? new AbortController().signal);
    },
    async drive(limit = 40, until?: () => boolean, signal?: AbortSignal) {
      const controller = signal ? { signal } : new AbortController();
      for (let step = 0; step < limit; step++) {
        if (until?.() || signal?.aborted) return;
        const state = store.getStageState("issue")!;
        if (state.status === "done") return;
        if (state.status === "awaiting-source") {
          // The reconciler: read back the labels the engine wrote and make the next stage ready.
          const labels = labelWrites.at(-1)!;
          const issue = store.getIssue("issue")!;
          store.upsertIssue({ ...issue, labels, sourceUpdatedAt: new Date().toISOString() });
          if (labels.includes("conveyor:done")) {
            store.setIssueProjection("issue", { stage: state.stageId, state: "done", warning: null });
            store.setStageState({ issueId: "issue", stageId: state.stageId, status: "done", feedbackCycle: 0, configHash: config.hash });
          } else {
            store.setIssueProjection("issue", { stage: state.stageId, state: "active", warning: null });
            store.setStageState({ issueId: "issue", stageId: state.stageId, status: "ready", feedbackCycle: 0, configHash: config.hash });
          }
          continue;
        }
        if (host.state === "merged" && options.githubClosesIssue !== false) {
          const issue = store.getIssue("issue")!;
          if (issue.sourceState !== "closed") store.upsertIssue({ ...issue, sourceState: "closed", sourceStateReason: "completed", sourceUpdatedAt: new Date().toISOString() });
        }
        // CI's settle window is wall-clock: age the first sighting instead of waiting for it.
        store.sqlite().query("UPDATE ci_marks SET created_at = ? WHERE kind = 'first-seen'").run("2000-01-01T00:00:00.000Z");
        executed.push(state.stageId);
        await options.onExecute?.({ stage: state.stageId, count: executed.filter((entry) => entry === state.stageId).length, host, pushCommit });
        if (signal?.aborted) return;
        await (service as unknown as { execute(i: StoredIssue, s: AbortSignal): Promise<void> }).execute(store.getIssue("issue")!, controller.signal);
        if (options.failAgent) fireRetryTimer(store, state.stageId, config.hash);
      }
      throw new Error(`the item did not finish in ${limit} steps; at ${JSON.stringify(store.getStageState("issue"))}`);
    },
    async restart() {
      await service.close();
      store = await openStore();
      service = buildService(store);
      world.store = store;
      world.service = service;
    },
    async closeIssueOnGitHub() {
      sourceIssue = { ...sourceIssue!, state: "closed", stateReason: "completed", updatedAt: new Date(Date.now() + 5).toISOString() };
      await world.deliverIssueEvent("closed", "close-1");
    },
    async deliverIssueEvent(action, deliveryId) {
      const body = new TextEncoder().encode(JSON.stringify({
        action, repository: { full_name: "owner/conveyor" }, sender: { login: "maintainer" },
        issue: {
          id: 1, number: 1, html_url: sourceIssue!.url, title: sourceIssue!.title, body: sourceIssue!.body, state: sourceIssue!.state,
          state_reason: sourceIssue!.stateReason ?? null, labels: sourceIssue!.labels, updated_at: sourceIssue!.updatedAt,
        },
      }));
      const secret = "delivery-world-secret";
      const previous = process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET;
      // The driver stubs the reconciler; the retry the webhook triggers needs the real one to read the source back.
      const stub = Object.getOwnPropertyDescriptor(service, "reconcileRepository");
      if (stub) delete (service as unknown as Record<string, unknown>).reconcileRepository;
      process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET = secret;
      try {
        const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
        await service.handleWebhook(body, new Headers({ "x-hub-signature-256": signature, "x-github-delivery": deliveryId, "x-github-event": "issues" }));
        await service.webhooksSettled();
      } finally {
        if (stub) Object.defineProperty(service, "reconcileRepository", stub);
        if (previous === undefined) delete process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET;
        else process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET = previous;
      }
    },
    editLabelsOnGitHub(edit) {
      sourceIssue = { ...sourceIssue!, labels: edit([...sourceIssue!.labels]), updatedAt: new Date(Math.max(Date.now(), Date.parse(sourceIssue!.updatedAt) + 1)).toISOString() };
    },
    sourceLabels() { return [...sourceIssue!.labels]; },
    readSourceAfterWrites() { delete (service as unknown as Record<string, unknown>).reconcileRepository; },
    async close() { await service.close(); await rm(root, { recursive: true, force: true }); },
  };
  return world;
}
