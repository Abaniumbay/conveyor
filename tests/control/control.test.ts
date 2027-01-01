import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { DiskSnapshot, DISK_SNAPSHOT_INTERVAL_MS, type DirectoryMeasure } from "../../src/app/disk-snapshot";
import { ConveyorService } from "../../src/app/service";
import { EXIT } from "../../src/cli/args";
import { environmentCheck } from "../../src/cli/commands/doctor";
import { systemd } from "../../src/cli/commands/service";
import { runCli } from "../../src/cli/main";
import type { ConveyorConfig } from "../../src/config/load";
import { createControlHandler, serveControlSocket } from "../../src/control/server";
import { GateRuntime } from "../../src/gates/runtime";
import { fakeEngines, IMAGE } from "../support/fake-container-engine";
import { applyStageTransition } from "../../src/core/transition";
import { ConveyorStore } from "../../src/db/store";
import { fallbackSentence, type RecordedExplanation } from "../../src/core/stop-explanation";
import { ReviewFindings } from "../../src/db/review-findings";
import { ConsoleSink, log, type LogRecord } from "../../src/log/logger";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import { CallMeter } from "../../src/source/calls";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { fakeCommandBus } from "../support/web-commands";
import { dashboardViews, webDependenciesOf } from "../support/dashboard";
import { DIRECTORY_SIZE_PROGRAMS, isUnder, observeDirectoryWalks } from "../support/directory-walks";
import { afterReactions, recordTimerDelays, until } from "../support/wait";

const directories: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  log.configure({ sinks: [new ConsoleSink()] });
});

interface FakeIssue { id: string; number: number; url: string; title: string; body: string; state: "open" | "closed"; stateReason: null; labels: string[]; updatedAt: string }

/** `labels.approvalAliases` and the approval labels they make, as the configuration loader resolves them. */
const approvalAliasLabels = (aliases: Record<string, string> = {}) => ({ approvalAliases: aliases, approvals: { ...aliases } });

/** A pipeline of these native stages, which board approvals need, and a second one with a `deploy` stage of its own. */
const nativePipelines = (stages?: readonly string[]) => stages === undefined ? {} : {
  pipelines: {
    default: { stages: stages.map((id) => ({ id, concurrency: 1, actions: [], exitGate: [{ task: "change.mergeable" }] })) },
    other: { stages: [{ id: "deploy", concurrency: 1, actions: [], exitGate: [{ task: "change.mergeable" }] }] },
  },
};

/** A running service with a control socket under a fresh home, two stopped items and a fake GitHub. */
async function running(options: {
  rollup?: boolean;
  childCreationStage?: "implementation" | "refinement" | "work-breakdown";
  childCreationTask?: "item.createChild" | "breakdown.createChildren";
  includeChildImplementationStage?: boolean;
  ciRetryRoute?: boolean; diskSnapshot?: DiskSnapshot; nativeStages?: readonly string[]; approvalAliases?: Record<string, string>; gates?: GateRuntime;
} = {}) {
  const { rollup = false, childCreationStage = "implementation", childCreationTask, includeChildImplementationStage = false, ciRetryRoute = false } = options;
  const stoppedStage = ciRetryRoute ? "ci-gate" : childCreationStage;
  const stoppedState = ciRetryRoute ? "needs-intervention" : "blocked";
  const home = await shortTemporaryDirectory("conveyor-control-", { socketPath: "run/control.sock" });
  directories.push(home);
  log.configure({ sinks: [] });
  const repository = path.join(home, "repository");
  if (childCreationTask) {
    await mkdir(repository);
    Bun.spawnSync(["git", "init", "-q", "-b", "main", repository]);
    Bun.spawnSync(["git", "-C", repository, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "initial"]);
  }
  const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
  const config = {
    hash: "config-hash", root: home,
    settings: { artifacts: path.join(home, "artifacts"), workspaces: path.join(home, "worktrees"), runners: 2, retries: { infrastructureAttempts: 0, usageLimitAttempts: 0, minBackoff: 1, maxBackoff: 1 }, labelPrefix: "conveyor", taskDefaults: { wait: { timeoutMs: 1_800_000, pollMs: 60_000 } }, retention: { runHistoryMs: null, artifactsMs: null, contextHistoryMs: 90 * 86_400_000 } },
    web: { listen: "127.0.0.1:7788" }, sources: { github: { type: "github" } },
    labels: {
      enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
      states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", "needs-intervention": "conveyor:needs-intervention" },
      metadata: { closable: "conveyor:closable", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" }, ...approvalAliasLabels(options.approvalAliases),
    },
    runners: {},
    plans: [],
    pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [
      ...(ciRetryRoute ? [
        { id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
        { id: "ci-gate", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ] : [
        { id: childCreationStage, run: { type: "agent", agent: childCreationTask ? "worker" : "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ]),
      ...(!ciRetryRoute && includeChildImplementationStage && childCreationStage !== "implementation"
        ? [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }]
        : []),
    ] } },
    repositories: { app: { source: "github", address: "owner/app", folder: childCreationTask ? repository : home, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [], ci: { mode: "disabled" } } }, ...nativePipelines(options.nativeStages),
    agents: childCreationTask ? { worker: { runner: "codex", instructions: path.join(home, "worker.md"), name: "Worker", title: "Builder", tasks: [childCreationTask] } } : {},
  } as unknown as ConveyorConfig;
  if (childCreationTask) await writeFile(path.join(home, "worker.md"), "Work.");
  store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/app", folder: childCreationTask ? repository : home, configHash: config.hash });
  const issues: FakeIssue[] = [1, 2].map((number) => ({
    id: `issue-${number}`, number, url: `https://github.com/owner/app/issues/${number}`, title: `Item ${number}`, body: "",
    state: "open", stateReason: null, labels: ["conveyor", `conveyor:${stoppedStage}`, `conveyor:${stoppedState}`], updatedAt: "2026-10-01T00:00:00Z",
  }));
  for (const issue of issues) {
    store.upsertIssue({ id: issue.id, repositoryId: "app", sourceNumber: issue.number, sourceUrl: issue.url, title: issue.title, body: "", sourceState: "open", sourceStateReason: null, labels: issue.labels, sourceUpdatedAt: issue.updatedAt });
    store.setQueueRank(issue.id, issue.number);
    store.setIssueProjection(issue.id, { stage: stoppedStage, state: stoppedState, warning: "The agent needs the API key rotated" });
    store.setStageState({ issueId: issue.id, stageId: stoppedStage, status: stoppedState, feedbackCycle: 0, configHash: config.hash });
  }
  if (ciRetryRoute) {
    const id = "repeated-ci-failure";
    store.beginStageTransition({
      id, issueId: "issue-1", fromStage: "ci-gate", toStage: "ci-gate", kind: "stopped", sourceMutationId: null,
      detail: {
        reason: "The same required CI failure repeated.", requiredFixes: ["Repair the required check."], resultStatus: "needs-intervention",
        retryTargetStage: "implementation",
        retryFeedback: {
          from: { stage: "ci-gate", taskInstanceId: "ci.passed" }, message: "The same required CI failure repeated.",
          details: { evidence: ["required-ci-run"] },
        },
      },
    });
    store.completeStageTransition(id);
  }
  if (rollup) {
    const child: FakeIssue = {
      id: "issue-3", number: 3, url: "https://example.com/issues/3", title: "Child item", body: "",
      state: "open", stateReason: null, labels: ["conveyor", "conveyor:implementation"], updatedAt: "2026-10-01T00:00:00Z",
    };
    issues.push(child);
    store.upsertIssue({ id: child.id, repositoryId: "app", sourceNumber: child.number, sourceUrl: child.url, title: child.title, body: "", sourceState: "open", sourceStateReason: null, labels: child.labels, sourceUpdatedAt: child.updatedAt });
    store.setQueueRank(child.id, child.number);
    store.setIssueProjection(child.id, { stage: "implementation", state: "active", warning: null });
    store.setStageState({ issueId: child.id, stageId: "implementation", status: "active", feedbackCycle: 0, configHash: config.hash });
    store.replaceRelationships(child.id, { parentId: "issue-1", siblingOrder: null }, []);
  }
  const github = {
    async getIssue(_address: string, number: number) { return issues.find((issue) => issue.number === number)!; },
    async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
      const issue = issues.find((candidate) => candidate.number === number)!;
      issue.labels = [...labels, ...issue.labels.filter((label) => !label.startsWith("conveyor:") && label !== "conveyor")];
    },
    async listIssues() { return issues; },
    async getIssueProvenance() {
      return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
    },
    async collaboratorPermission() { return "write" as const; },
    async listSubIssues(_address: string, number: number) { return rollup && number === 1 ? [issues.find((issue) => issue.id === "issue-3")!] : []; }, async listDependencies() { return []; },
    async upsertStatusComment() { return 1; }, async addComment() { return 1; },
  };
  if (childCreationTask) {
    store.activateEnrollment("issue-1");
  }
  const calls = new CallMeter();
  const service = new ConveyorService(config, store, github as never, { githubCalls: calls, diskSnapshot: options.diskSnapshot, gates: options.gates });
  // Most control tests keep admission drained; child-creation retries exercise the scheduler.
  if (!childCreationTask) service.drain("tests");
  const socket = path.join(home, "run/control.sock");
  const control = await serveControlSocket(socket, createControlHandler(service.controlSources(), {
    home, config: path.join(home, "config/conveyor.yaml"), logs: path.join(home, "logs"), database: path.join(home, "state/conveyor.sqlite"),
    dashboardUrl: "http://127.0.0.1:7788/", startedAt: "2026-10-06T10:00:00.000Z", supervised: false,
  }));
  cleanups.push(async () => { await control.stop(); await service.close(); });
  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli([...argv, "--home", home], { out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { home, socket, store, config, service, issues, cli, calls, github };
}

const approvalLabel = (stage: string) => `conveyor:${stage}:approval-required`;

/** The item's history as the CLI prints it as JSON. */
const history = async (cli: Awaited<ReturnType<typeof running>>["cli"], item: string) =>
  (JSON.parse((await cli("item", "history", item, "--json")).out) as { approvals: Array<{ stage: string; required: boolean; createdAt: string }> }).approvals;

describe("conveyor item require-approval", () => {
  test("AC-22.1 adds the stage's approval label, keeps the others and is a command sent by the CLI", async () => {
    const { cli, issues, store } = await running({ nativeStages: ["implementation", "review"] });
    const before = [...issues[1]!.labels];
    const after = store.events().latestSeq();

    const result = await cli("item", "require-approval", "app:2", "--stage", "implementation");

    expect(result.code).toBe(0);
    expect(result.out).toContain("app:2");
    expect(result.out).toContain("implementation");
    expect([...issues[1]!.labels].sort()).toEqual([...before, approvalLabel("implementation")].sort());
    expect(store.events().read({ afterSeq: after, type: "command.accepted" }).map((event) => [event.payload, event.actor.kind])).toEqual([[{ command: "gate.setItemApproval" }, "cli"]]);
  });

  test("AC-22.2 needs --stage and changes no label", async () => {
    const { cli, issues } = await running({ nativeStages: ["implementation", "review"] });
    const before = [...issues[1]!.labels];

    const result = await cli("item", "require-approval", "app:2");

    expect(result.code).toBe(EXIT.usage);
    expect(issues[1]!.labels).toEqual(before);
  });

  test("AC-23.1 --off removes that stage's label and keeps the rest", async () => {
    const { cli, issues, service } = await running({ nativeStages: ["implementation", "review"] });
    issues[1]!.labels.push(approvalLabel("implementation"), approvalLabel("review"));
    await service.syncRepository("app");

    const result = await cli("item", "require-approval", "app:2", "--stage", "implementation", "--off");

    expect(result.code).toBe(0);
    expect(issues[1]!.labels).not.toContain(approvalLabel("implementation"));
    expect(issues[1]!.labels).toEqual(expect.arrayContaining(["conveyor", "conveyor:implementation", "conveyor:blocked", approvalLabel("review")]));
  });

  test("AC-24.1 a stage that is not configured is refused, naming the item's stages, and no label changes", async () => {
    const { cli, issues } = await running({ nativeStages: ["implementation", "review"] });
    const before = [...issues[0]!.labels];

    const result = await cli("item", "require-approval", "app:1", "--stage", "nonesuch");

    expect(result.code).not.toBe(0);
    expect(result.err).toContain("implementation, review");
    expect(issues[0]!.labels).toEqual(before);
  });

  test("AC-24.2 a stage of another pipeline is refused, on and off", async () => {
    const { cli, issues } = await running({ nativeStages: ["implementation", "review"] });
    const before = [...issues[0]!.labels];

    for (const extra of [[], ["--off"]]) {
      const result = await cli("item", "require-approval", "app:1", "--stage", "deploy", ...extra);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("implementation, review");
    }
    expect(issues[0]!.labels).toEqual(before);
  });

  test("AC-25.1 requiring a stage that already requires approval changes no label and adds no history", async () => {
    const { cli, issues } = await running({ nativeStages: ["implementation", "review"] });
    expect((await cli("item", "require-approval", "app:2", "--stage", "implementation")).code).toBe(0);
    const labels = [...issues[1]!.labels];
    const entries = await history(cli, "app:2");
    const updated = issues[1]!.updatedAt;

    const again = await cli("item", "require-approval", "app:2", "--stage", "implementation");

    expect(again.code).toBe(0);
    expect(issues[1]!.labels).toEqual(labels);
    expect(issues[1]!.updatedAt).toBe(updated);
    expect(await history(cli, "app:2")).toEqual(entries);
  });

  test("AC-25.2 --off for a stage that does not require approval is also a no-op", async () => {
    const { cli, issues } = await running({ nativeStages: ["implementation", "review"] });
    const labels = [...issues[1]!.labels];

    const result = await cli("item", "require-approval", "app:2", "--stage", "implementation", "--off");

    expect(result.code).toBe(0);
    expect(issues[1]!.labels).toEqual(labels);
    expect(await history(cli, "app:2")).toEqual([]);
  });

  test("AC-26.1 turning it on for the stage whose move is pending is refused", async () => {
    const { cli, issues, store } = await running({ nativeStages: ["implementation", "review"] });
    store.beginStageTransition({
      id: "advancing", issueId: "issue-1", fromStage: "implementation", toStage: "review", kind: "advance", sourceMutationId: null,
      detail: { reason: "Completed implementation", requiredFixes: [], resultStatus: null },
    });
    const before = [...issues[0]!.labels];

    const result = await cli("item", "require-approval", "app:1", "--stage", "implementation");

    expect(result.code).not.toBe(0);
    expect(result.err).toContain("advancing");
    expect(issues[0]!.labels).toEqual(before);
    expect(await history(cli, "app:1")).toEqual([]);
  });

  test("AC-26.2 the refusal covers only the current stage turned on", async () => {
    const { cli, issues, store, service } = await running({ nativeStages: ["implementation", "review"] });
    issues[0]!.labels.push(approvalLabel("implementation"));
    await service.syncRepository("app");
    store.beginStageTransition({
      id: "advancing", issueId: "issue-1", fromStage: "implementation", toStage: "review", kind: "advance", sourceMutationId: null,
      detail: { reason: "Completed implementation", requiredFixes: [], resultStatus: null },
    });

    expect((await cli("item", "require-approval", "app:1", "--stage", "review")).code).toBe(0);
    expect((await cli("item", "require-approval", "app:1", "--stage", "implementation", "--off")).code).toBe(0);
    expect(issues[0]!.labels).toContain(approvalLabel("review"));
    expect(issues[0]!.labels).not.toContain(approvalLabel("implementation"));
  });

  test("AC-39.1 with an alias the command adds the alias, not the default label", async () => {
    const { cli, issues } = await running({ nativeStages: ["implementation", "review"], approvalAliases: { implementation: "conveyor:signoff" } });

    expect((await cli("item", "require-approval", "app:2", "--stage", "implementation")).code).toBe(0);

    expect(issues[1]!.labels).toContain("conveyor:signoff");
    expect(issues[1]!.labels).not.toContain(approvalLabel("implementation"));
  });
});

describe("the history of the approval requirement", () => {
  test("AC-33.1 AC-34.1 turning it on and off through the CLI is recorded with the stage, in order", async () => {
    const { cli } = await running({ nativeStages: ["implementation", "review"] });
    await cli("item", "require-approval", "app:2", "--stage", "implementation");
    await cli("item", "require-approval", "app:2", "--stage", "implementation", "--off");

    const entries = await history(cli, "app:2");
    expect(entries.map((entry) => [entry.stage, entry.required])).toEqual([["implementation", true], ["implementation", false]]);
    expect(Date.parse(entries[0]!.createdAt)).toBeLessThanOrEqual(Date.parse(entries[1]!.createdAt));
    const text = (await cli("item", "history", "app:2")).out;
    expect(text).toContain(`approval   implementation  approval requirement turned on`);
    expect(text).toContain(`approval   implementation  approval requirement turned off`);
  });

  test("AC-33.2 AC-34.2 a label added or removed on the source is recorded once", async () => {
    const { cli, issues, service } = await running({ nativeStages: ["implementation", "review"] });
    issues[1]!.labels.push(approvalLabel("review"));
    issues[1]!.updatedAt = "2026-10-02T00:00:00Z";
    await service.syncRepository("app");
    await service.syncRepository("app");
    expect((await history(cli, "app:2")).map((entry) => [entry.stage, entry.required])).toEqual([["review", true]]);

    issues[1]!.labels = issues[1]!.labels.filter((label) => label !== approvalLabel("review"));
    issues[1]!.updatedAt = "2026-10-03T00:00:00Z";
    await service.syncRepository("app");
    expect((await history(cli, "app:2")).map((entry) => [entry.stage, entry.required])).toEqual([["review", true], ["review", false]]);
  });

  test("AC-33.3 the command's own write and the syncs that read it back give one entry", async () => {
    const { cli, service } = await running({ nativeStages: ["implementation", "review"] });
    await cli("item", "require-approval", "app:2", "--stage", "implementation");
    await service.syncRepository("app");
    await service.syncRepository("app");

    expect((await history(cli, "app:2")).filter((entry) => entry.required)).toHaveLength(1);
  });
});

describe("conveyor item show and approval labels", () => {
  test("AC-27.1 AC-28.1 lists the stage ids that require approval, in pipeline order, also as JSON", async () => {
    const { cli, issues, service } = await running({ nativeStages: ["implementation", "ci-gate", "review"] });
    issues[0]!.labels.push(approvalLabel("ci-gate"), approvalLabel("implementation"));
    await service.syncRepository("app");

    expect((await cli("item", "show", "app:1")).out).toContain("Approval required at: implementation, ci-gate");
    expect((JSON.parse((await cli("item", "show", "app:1", "--json")).out) as { approvalRequiredStages: string[] }).approvalRequiredStages).toEqual(["implementation", "ci-gate"]);
  });

  test("AC-27.2 AC-28.1 lists nothing without a label, and the JSON field is an empty list", async () => {
    const { cli } = await running({ nativeStages: ["implementation", "ci-gate"] });

    expect((await cli("item", "show", "app:1")).out).not.toContain("Approval required");
    expect((JSON.parse((await cli("item", "show", "app:1", "--json")).out) as { approvalRequiredStages: string[] }).approvalRequiredStages).toEqual([]);
  });

  test("AC-19.1 AC-19.2 warns about a label that names no stage, until the label is removed", async () => {
    const unknown = "conveyor:nonesuch:approval-required";
    const { cli, issues, service } = await running({ nativeStages: ["implementation", "review"] });
    issues[0]!.labels.push(unknown);
    await service.syncRepository("app");

    const shown = await cli("item", "show", "app:1");
    expect(shown.code).toBe(0);
    expect(shown.out.split("\n").some((line) => line.startsWith("Warning:") && line.includes(unknown))).toBe(true);

    issues[0]!.labels = issues[0]!.labels.filter((label) => label !== unknown);
    issues[0]!.updatedAt = "2026-10-05T00:00:00Z";
    await service.syncRepository("app");
    expect((await cli("item", "show", "app:1")).out).not.toContain(unknown);
  });
});

describe("no CLI command or control route gives an approval", () => {
  test("AC-47.1 the only command with approv in its name is item require-approval, and it dispatches no approval", async () => {
    const { cli, store } = await running({ nativeStages: ["implementation", "review"] });
    const help = (await cli("--help")).out;
    const names = [...help.matchAll(/^\s{2}(\S+(?: \S+)?)\s{2,}/gm)].map((match) => match[1]!).filter((name) => name.includes("approv"));
    expect(names).toEqual(["item require-approval"]);

    await cli("item", "require-approval", "app:2", "--stage", "implementation");
    expect(store.events().read({ type: "gate.approved" })).toEqual([]);
    expect(store.events().read({ type: "gate.boardApproved" })).toEqual([]);
  });

  test("AC-47.3 the control socket has no route that approves", async () => {
    const { service, store } = await running({ nativeStages: ["implementation", "review"] });
    const handler = createControlHandler(service.controlSources(), { supervised: false } as never);
    for (const route of ["/v1/items/app:1/approve", "/v1/gate/approve"]) {
      const response = await handler(new Request(`http://x${route}`, { method: "POST", body: "{}" }));
      expect(response.status).toBe(404);
    }
    expect(store.events().read({ type: "gate.approved" })).toEqual([]);
    expect(store.events().read({ type: "gate.boardApproved" })).toEqual([]);
  });
});

describe("control socket", () => {
  test("reports the last hour's GitHub calls of the running service", async () => {
    const { service, calls } = await running();
    calls.record({ method: "GET", route: "repos/:repo/issues", repository: "owner/app", source: "tick", durationMs: 1, ok: true, status: null });
    const handler = createControlHandler(service.controlSources(), { supervised: false } as never);
    const report = await (await handler(new Request("http://x/v1/github-calls"))).json() as { total: number; bySource: Record<string, number>; rateLimit: unknown };
    expect(report).toMatchObject({ total: 1, bySource: { tick: 1 }, rateLimit: null });
  });

  test("AC-51.1 reports the environment check state of every repository, also one that was never checked", async () => {
    const { service, store, config } = await running();
    const [first, ...others] = Object.keys(config.repositories);
    const key = { repositoryId: first!, environment: "script" as const, workerId: "w1", fingerprint: "f", imageId: "" };
    store.environmentChecks().setCurrent(key);
    store.environmentChecks().record({ ...key, startedAt: new Date().toISOString(), result: "failed", prerequisites: [{ id: "command:dart", status: "failed", detail: "the command dart is missing" }] });
    const handler = createControlHandler(service.controlSources(), { supervised: false } as never);
    const report = await (await handler(new Request("http://x/v1/environments"))).json() as Array<{ id: string; status: string; problems: Array<{ detail: string }> }>;
    expect(report.map((repository) => repository.id)).toEqual(Object.keys(config.repositories));
    expect(report.find((repository) => repository.id === first)).toMatchObject({ status: "failed", problems: [{ detail: "the command dart is missing" }] });
    for (const id of others) expect(report.find((repository) => repository.id === id)?.status).toBe("unchecked");
    expect(environmentCheck({ ...report.find((repository) => repository.id === first)! } as never)).toMatchObject({ name: `Environment ${first}`, status: "fail", detail: "the command dart is missing" });
    expect(environmentCheck({ id: "x", status: "unchecked", problems: [], checkedAt: null })).toMatchObject({ status: "warn" });
  });

  test("CLI actions are commands sent by the CLI, and a retry's changes share its correlation id", async () => {
    const { store, cli } = await running();
    const after = store.events().latestSeq();
    expect((await cli("item", "pause", "app:2")).code).toBe(0);
    expect((await cli("item", "retry", "app:1")).code).toBe(0);
    const accepted = store.events().read({ afterSeq: after, type: "command.accepted" });
    expect(accepted.map((event) => [event.payload, event.actor.kind])).toEqual([
      [{ command: "item.pause" }, "cli"],
      [{ command: "item.retry" }, "cli"],
    ]);
    const retry = store.events().read({ correlationId: accepted[1]!.correlationId! }).map((event) => event.type);
    expect(retry).toContain("item.requeued");
    expect(retry.at(-1)).toBe("command.accepted");
  });


  test("is private to the service account and refuses a second live server; a stale socket is replaced", async () => {
    const { home, socket, service } = await running();
    expect((await stat(socket)).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(home, "run"))).mode & 0o777).toBe(0o700);
    await expect(serveControlSocket(socket, createControlHandler(service.controlSources(), {} as never))).rejects.toThrow("another Conveyor is already running");

    const stale = path.join(home, "run/stale.sock");
    const leftover = net.createServer().listen(stale);
    await new Promise((resolve) => leftover.once("listening", resolve));
    await new Promise<void>((resolve) => leftover.close(() => resolve()));
    await writeFile(stale, "").catch(() => {});
    const replaced = await serveControlSocket(stale, async () => new Response("ok"));
    expect(await (await fetch("http://x/", { unix: stale })).text()).toBe("ok");
    await replaced.stop();
  });

  test("a socket nobody listens on, or one the caller may not open, is explained rather than called stopped", async () => {
    const home = await shortTemporaryDirectory("conveyor-control-", { socketPath: "run/control.sock" });
    directories.push(home);
    const socket = path.join(home, "run/control.sock");
    await mkdir(path.dirname(socket), { recursive: true });
    // A process that bound the socket and died: the file stays, nothing listens.
    Bun.spawnSync(["python3", "-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", socket]);
    const err: string[] = [];
    const run = () => runCli(["item", "show", "app:1", "--home", home], { out: () => {}, err: (text) => err.push(text), environment: {}, interactive: false });
    expect(await run()).toBe(EXIT.unavailable);
    expect(err.at(-1)).toContain("nothing is listening (the service stopped without removing its socket)");
    if (process.getuid?.() !== 0) {
      await chmod(path.dirname(socket), 0o000);
      try {
        expect(await run()).toBe(EXIT.unavailable);
        expect(err.at(-1)).toContain("permission denied. Run the command as the account that runs Conveyor");
      } finally {
        await chmod(path.dirname(socket), 0o700);
      }
    }
  });

  test("without a running service, status reports it and exits 4; item commands exit 4", async () => {
    const home = await shortTemporaryDirectory("conveyor-control-", { socketPath: "run/control.sock" });
    directories.push(home);
    const out: string[] = [];
    const code = await runCli(["status", "--home", home], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false });
    expect(code).toBe(EXIT.unavailable);
    expect(out.join("\n")).toContain("Service: not running");
    const err: string[] = [];
    expect(await runCli(["item", "show", "app:1", "--home", home], { out: () => {}, err: (text) => err.push(text), environment: {}, interactive: false })).toBe(EXIT.unavailable);
    expect(err.join("\n")).toContain("Conveyor is not running for this home");
  });
});

describe("finding report", () => {
  async function seeded() {
    const world = await running();
    // The report counts the runs of the stage the configuration marks as the review stage: the one with the review decision gate.
    const { pipelines } = world.service.controlSources().config;
    pipelines.default!.stages.push({ id: "review", actions: [], exitGate: [{ task: "change.findingsResolved" }] } as never);
    const db = world.store.sqlite();
    const run = (id: string, issueId: string, startedAt: string) => db.query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES (?, ?, 'review', 1, 'reviewer', 'succeeded', 'h', ?, ?)").run(id, issueId, startedAt, startedAt);
    const finding = (id: string, issueId: string, runId: string, type: string, at: string) => db.query("INSERT INTO findings(id, issue_id, run_id, provider_key, author, source, head_sha, state, body, created_at, type) VALUES (?, ?, ?, NULL, 'reviewer', 'agent', 'sha', 'open', 'b', ?, ?)").run(id, issueId, runId, at, type);
    run("r1", "issue-1", "2026-09-01T10:00:00.000Z");
    run("r2", "issue-1", "2026-10-02T10:00:00.000Z");
    finding("f1", "issue-1", "r1", "bug", "2026-09-01T10:00:00.000Z");
    finding("f2", "issue-1", "r2", "bug", "2026-10-02T10:00:00.000Z");
    finding("f3", "issue-2", "r2", "docs", "2026-10-02T10:00:00.000Z");
    return world;
  }

  test("prints the shared counts and review-round shares as text", async () => {
    const { cli } = await seeded();
    const result = await cli("report", "findings");
    expect(result.code).toBe(EXIT.ok);
    expect(result.out).toContain("Findings: 3");
    expect(result.out).toContain("Review rounds: 2");
    expect(result.out).toMatch(/bug\s+2\s+2\s+100\.0%/);
    expect(result.out).toMatch(/docs\s+1\s+1\s+50\.0%/);
  });

  test("AC-14.1: the review rounds are the runs of the configured review stage, whatever its id", async () => {
    const { cli, store, service } = await seeded();
    // Rename the configured review stage and the runs stored under it, as a configuration with another id and its history has them.
    const stage = service.controlSources().config.pipelines.default!.stages.find((entry) => "exitGate" in entry && entry.exitGate?.some((task) => task.task === "change.findingsResolved"))!;
    stage.id = "inspect";
    store.sqlite().query("UPDATE runs SET stage_id = 'inspect'").run();
    const result = await cli("report", "findings", "--json");
    expect(JSON.parse(result.out)).toMatchObject({ total: 3, reviewRounds: 2 });
    const { buildFindingReport } = await import("../../src/app/finding-report");
    expect(JSON.parse(result.out)).toEqual(JSON.parse(JSON.stringify(buildFindingReport(store, { config: service.controlSources().config }))));
    expect(buildFindingReport(store).reviewRounds).toBe(0);
  });

  test("--json emits the shared report", async () => {
    const { cli, store } = await seeded();
    const { buildFindingReport } = await import("../../src/app/finding-report");
    const result = await cli("report", "findings", "--json");
    expect(result.code).toBe(EXIT.ok);
    expect(JSON.parse(result.out)).toEqual(JSON.parse(JSON.stringify(buildFindingReport(store))));
    expect(JSON.parse(result.out)).toMatchObject({ total: 3, reviewRounds: 2, byType: { bug: 2, docs: 1 } });
  });

  test("--repository limits the result to that repository and rejects an unknown one", async () => {
    const { cli } = await seeded();
    expect(JSON.parse((await cli("report", "findings", "--repository", "app", "--json")).out)).toMatchObject({ total: 3, byRepository: { app: 3 } });
    const unknown = await cli("report", "findings", "--repository", "nope");
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err).toContain("nope");
  });

  test("--since includes only the selected window, inclusively", async () => {
    const { cli } = await seeded();
    const report = JSON.parse((await cli("report", "findings", "--since", "2026-10-02", "--json")).out) as { total: number; reviewRounds: number };
    expect(report).toMatchObject({ total: 2, reviewRounds: 1 });
    const exact = JSON.parse((await cli("report", "findings", "--since", "2026-10-02T10:00:00Z", "--json")).out) as { total: number };
    expect(exact.total).toBe(2);
    const later = JSON.parse((await cli("report", "findings", "--since", "2026-10-02T10:00:01Z", "--json")).out) as { total: number };
    expect(later.total).toBe(0);
  });

  test("an invalid --since is a CLI input error, and the service rejects one too", async () => {
    const { cli, service } = await seeded();
    for (const value of ["yesterday", "2026-13-45", "2026-10", "2026-02-30", "2026-04-31T10:00:00Z"]) {
      const result = await cli("report", "findings", "--since", value);
      expect(result.code).toBe(EXIT.usage);
      expect(result.err).toContain("ISO 8601");
    }
    const handler = createControlHandler(service.controlSources(), { supervised: false } as never);
    expect((await handler(new Request("http://x/v1/reports/findings?since=yesterday"))).status).toBe(400);
  });
});

describe("delivery report", () => {
  async function seeded() {
    const world = await running();
    const db = world.store.sqlite();
    for (const [id, merged] of [["issue-1", "2026-10-10T12:00:00.000Z"], ["issue-2", "2026-10-11T12:00:00.000Z"]] as const) {
      db.query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES (?, ?, 1, 'active', '2026-10-01T00:00:00.000Z')").run(`e-${id}`, id);
      db.query("INSERT INTO pull_requests(id, enrollment_id, source_number, url, state, merged_at, updated_at) VALUES (?, ?, 50, 'https://x/pr', 'merged', ?, ?)").run(`pr-${id}`, `e-${id}`, merged, merged);
    }
    db.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind, cause) VALUES ('s1', 'issue-2', 'implementation', 'implementation', 'completed', '2026-10-10T00:00:00.000Z', '2026-10-10T00:00:00.000Z', 'stopped', 'Deploy')").run();
    return world;
  }

  test("AC-70.1 AC-71.1 prints the stop-free share, the target and the causes as text for a date range", async () => {
    const { cli } = await seeded();
    const result = await cli("report", "delivery", "--from", "2026-10-01", "--to", "2026-10-31");
    expect(result.code).toBe(EXIT.ok);
    expect(result.out).toContain("Merged without a stop: 50% (1 of 2)");
    expect(result.out).toContain("Target: 90%");
    expect(result.out).toMatch(/Deploy\s+1\s+1/);
  });

  test("AC-72.1 --json equals the delivery figures the dashboard shows for the same range", async () => {
    const { cli, store, service } = await seeded();
    const { buildDelivery } = await import("../../src/app/delivery-report");
    const result = await cli("report", "delivery", "--from", "2026-10-01", "--to", "2026-10-31", "--json");
    expect(result.code).toBe(EXIT.ok);
    const expected = buildDelivery({ store, config: service.controlSources().config, repository: null, now: new Date(), scope: { kind: "dates", from: "2026-10-01", to: "2026-10-31" } });
    expect(JSON.parse(result.out)).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(JSON.parse(result.out)).toMatchObject({ stopFree: { count: 1, of: 2 } });
  });

  test("--repository limits the result and an unknown one is a usage error naming it", async () => {
    const { cli } = await seeded();
    expect(JSON.parse((await cli("report", "delivery", "--repository", "app", "--period", "all", "--json")).out)).toMatchObject({ stopFree: { of: 2 } });
    const unknown = await cli("report", "delivery", "--repository", "nope");
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err).toContain("no configured repository nope");
    const inherited = await cli("report", "delivery", "--repository", "constructor");
    expect(inherited.code).not.toBe(0);
    expect(inherited.err).toContain("no configured repository constructor");
  });

  test("AC-70.2 bad dates, a lone bound, a reversed range and a bad period are usage errors that name the option", async () => {
    const { cli, service } = await seeded();
    const cases: Array<[string[], string]> = [
      [["--from", "yesterday", "--to", "2026-10-31"], "--from"],
      [["--from", "2026-10-01", "--to", "2026-02-30"], "--to"],
      [["--from", "2026-10-01"], "--to"],
      [["--from", "2026-10-31", "--to", "2026-10-01"], "--to"],
      [["--period", "fortnight"], "--period"],
    ];
    for (const [args, option] of cases) {
      const result = await cli("report", "delivery", ...args);
      expect(result.code).toBe(EXIT.usage);
      expect(result.err).toContain(option);
    }
    const handler = createControlHandler(service.controlSources(), { supervised: false } as never);
    expect((await handler(new Request("http://x/v1/reports/delivery?from=2026-10-01"))).status).toBe(400);
  });

  test("AC-73.1 report findings is unchanged by the new command", async () => {
    const { cli, store } = await seeded();
    const { buildFindingReport } = await import("../../src/app/finding-report");
    const result = await cli("report", "findings", "--json");
    expect(JSON.parse(result.out)).toEqual(JSON.parse(JSON.stringify(buildFindingReport(store))));
    expect(Object.keys(JSON.parse(result.out))).not.toContain("stopFree");
  });
});

describe("restart route", () => {
  test("a supervised service refuses to restart over running work unless forced", async () => {
    let restarts = 0;
    const service = { activeWork: () => ({ items: [{ issueId: "i", repositoryId: "app", stageId: "implementation" }], steering: 0 }), commands: fakeCommandBus({}).commands };
    const handler = createControlHandler(service as never, { supervised: true } as never, { restart: () => { restarts += 1; } });
    const restart = (body: unknown) => handler(new Request("http://x/v1/restart", { method: "POST", body: JSON.stringify(body) }));
    const refused = await restart({});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "work is still running: drain first, or force the restart" });
    const forced = await restart({ force: true });
    expect(await forced.json()).toEqual({ restarting: true });
    await until(() => restarts === 1);
    expect(restarts).toBe(1);
  });
});

describe("operating through the CLI", () => {
  test("status lists a stop with no explanation by the plain sentence, not by its reason", async () => {
    const { cli, store } = await running();
    const excerpt = "(fail) dashboard live refresh position > keeps Recent usable";
    store.setIssueProjection("issue-1", { stage: "implementation", state: "blocked", warning: `The same required CI failure repeated. Another automatic retry will not fix it.\n\nFirst failure: https://example.com/pull/1 at abc1234.\n\n\`\`\`\n${excerpt}\n\`\`\`` });
    const result = await cli("status");
    // A stop with no recorded explanation is listed by Conveyor's plain sentence; the reason stays in item show.
    expect(result.out).toContain(`app:1 implementation blocked: ${fallbackSentenceFor("blocked")}`);
    expect(result.out).not.toContain(excerpt);
    expect((await cli("item", "show", "app:1")).out).toContain("The same required CI failure repeated.");
  });

  test("status shows capacity, stopped items with their blocker, and paths", async () => {
    const { cli, home } = await running();
    const result = await cli("status");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Dashboard: http://127.0.0.1:7788/");
    expect(result.out).toContain(`Home: ${home}`);
    expect(result.out).toContain("Runners: 0 of 2 busy");
    expect(result.out).toContain("Stopped items: 2");
    expect(result.out).toContain("app:1 implementation blocked:");
    const json = JSON.parse((await cli("status", "--json")).out) as { running: boolean; service: { stopped: unknown[]; artifacts: string; temporary: string }; disk: Record<string, number>; filesystems: Array<{ name: string; location: string }> };
    expect(json.running).toBe(true);
    expect(json.service.stopped).toHaveLength(2);
    expect(json.filesystems).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "artifacts", location: json.service.artifacts }),
      expect.objectContaining({ name: "temporary", location: json.service.temporary }),
    ]));
    // Nothing has measured the state directories here, so no size is claimed.
    expect(json.disk).toEqual({});
  });

  test("board and item show explain the stage, the concrete blocker and the recovery actions", async () => {
    const { cli } = await running();
    const board = await cli("board");
    expect(board.out).toMatch(/app:1\s+implementation\s+blocked\s+Item 1/);
    const shown = await cli("item", "show", "app:1");
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("Stage: implementation   State: stopped");
    expect(shown.out).toContain("Technical reason:\nThe agent needs the API key rotated");
    expect(shown.out).toContain("retry the implementation stage: conveyor item retry app:1");
    expect(shown.out).toContain("pause it: conveyor item pause app:1");
    expect((await cli("item", "show", "app:99")).code).toBe(EXIT.failure);
  });

  test("item retry follows a repeated CI gate's configured return stage through the control socket", async () => {
    const { cli, issues, service, store } = await running({ ciRetryRoute: true });
    const shown = await cli("item", "show", "app:1");
    expect(shown.out).toContain("retry to implementation: conveyor item retry app:1");
    expect(dashboardViews(service).issueDetails("control-token", "issue-1")).toMatchObject({ retryTargetStage: "implementation" });

    const retried = await cli("item", "retry", "app:1");
    expect(retried.code).toBe(EXIT.ok);
    expect(issues[0]!.labels).toEqual(["conveyor", "conveyor:implementation"]);
    expect(store.getIssue("issue-1")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
  });

  test("the authenticated dashboard retry endpoint follows a repeated CI gate's configured return stage", async () => {
    const { issues, service, store } = await running({ ciRetryRoute: true });
    const auth = createWebAuth({
      passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }),
      sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
    });
    const session = auth.createSession({ id: "operator", username: "operator", role: "superuser", avatar: "🛠️", sessionVersion: 1 })!;
    const handler = createWebHandler(webDependenciesOf(service, auth, "operator"));
    const response = await handler(new Request("http://localhost/api/issues/issue-1/retry", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: session.csrfToken }),
    }));

    expect(response.status).toBe(202);
    expect(issues[0]!.labels).toEqual(["conveyor", "conveyor:implementation"]);
    expect(store.getIssue("issue-1")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
  });

  test("item dismiss-finding dismisses an open finding through the control socket", async () => {
    const { cli, store } = await running();
    const findings = new ReviewFindings(store.sqlite());
    const finding = findings.create({ issueId: "issue-1", runId: null, author: "reviewer", headSha: "h1", body: "Fix this" });

    const dismissed = await cli("item", "dismiss-finding", "app:1", finding.id, "--reason", "  Accepted as a known risk  ");

    expect(dismissed.code).toBe(EXIT.ok);
    expect(dismissed.out).toBe(`app:1: finding ${finding.id} dismissed.`);
    expect(findings.get("issue-1", finding.id)).toMatchObject({ state: "dismissed", dismissal: { reason: "Accepted as a known risk" } });
    expect(store.events().read({ type: "command.accepted" }).map((event) => event.payload)).toContainEqual({ command: "finding.dismiss" });
  });

  test("item dismiss-finding without a reason, or with one over 2,000 characters, is a usage error that sends nothing", async () => {
    const { cli, store } = await running();
    const findings = new ReviewFindings(store.sqlite());
    const finding = findings.create({ issueId: "issue-1", runId: null, author: "reviewer", headSha: "h1", body: "Fix this" });
    const after = store.events().latestSeq();

    for (const reason of [[], ["--reason", "   "], ["--reason", "x".repeat(2_001)]]) {
      expect((await cli("item", "dismiss-finding", "app:1", finding.id, ...reason)).code).toBe(EXIT.usage);
    }

    expect(findings.get("issue-1", finding.id)!.state).toBe("open");
    expect(store.events().read({ afterSeq: after, type: "command.accepted" })).toEqual([]);
  });

  test("the dashboard dismiss route answers a non-superuser session with 403 and leaves the finding open", async () => {
    const { service, store } = await running();
    const findings = new ReviewFindings(store.sqlite());
    const finding = findings.create({ issueId: "issue-1", runId: null, author: "reviewer", headSha: "h1", body: "Fix this" });
    const reader = { id: "reader", username: "reader", role: "user" as const, avatar: "🦊", sessionVersion: 1, passwordHash: "unused" };
    const auth = createWebAuth({
      passwordHash: undefined,
      sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
      accountById: () => reader,
      accountByUsername: () => reader,
    });
    const session = auth.createSession({ id: "reader", username: "reader", role: "user", avatar: "🦊", sessionVersion: 1 })!;
    const handler = createWebHandler(webDependenciesOf(service, auth, "reader"));

    const response = await handler(new Request(`http://localhost/api/issues/issue-1/findings/${finding.id}/dismiss`, {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json", "x-csrf-token": session.csrfToken },
      body: JSON.stringify({ reason: "Accepted as a known risk" }),
    }));

    expect(response.status).toBe(403);
    expect(findings.get("issue-1", finding.id)!.state).toBe("open");
  });

  test("item show reports a pre-stage dependency wait and clears it without changing the projection", async () => {
    const { cli, store } = await running();
    store.setIssueProjection("issue-1", { stage: "implementation", state: "active", warning: null });
    store.setStageState({ issueId: "issue-1", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: "config-hash" });
    store.upsertIssue({
      id: "blocker", repositoryId: "app", sourceNumber: 3, sourceUrl: "https://example.com/3", title: "Blocker", body: "",
      sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("blocker", { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships("issue-1", null, ["blocker"]);
    const before = store.getIssue("issue-1")!;

    const waiting = await cli("item", "show", "app:1");
    expect(waiting.out).toContain("Stage: implementation   State: Waiting");
    expect(waiting.out).toContain("Blocker: Waiting for dependencies: #3");

    store.upsertIssue({
      id: "blocker", repositoryId: "app", sourceNumber: 3, sourceUrl: "https://example.com/3", title: "Blocker", body: "",
      sourceState: "closed", sourceStateReason: null, labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-02T00:00:00Z",
    });
    const cleared = await cli("item", "show", "app:1");
    expect(cleared.out).toContain("Stage: implementation   State: active");
    expect(cleared.out).not.toContain("Waiting for dependencies");
    expect(store.getIssue("issue-1")).toMatchObject({
      projectedStage: before.projectedStage,
      projectedState: before.projectedState,
      labels: before.labels,
    });
  });

  test("dashboard and item show share a full capacity explanation and clear it after release", async () => {
    const { cli, config, service, store } = await running();
    config.settings.runners = 1;
    store.setIssueProjection("issue-1", { stage: "implementation", state: "active", warning: null });
    store.setStageState({ issueId: "issue-1", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.setIssueProjection("issue-2", { stage: "implementation", state: "active", warning: null });
    store.setStageState({ issueId: "issue-2", stageId: "implementation", status: "running", feedbackCycle: 0, configHash: config.hash });
    const reason = "global runner slots 1/1 busy: #2; implementation slots 1/1 busy: #2; app slots 1/1 busy: #2";
    const before = store.getIssue("issue-1")!;

    expect(dashboardViews(service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue-1" }).selectedIssue)
      .toMatchObject({ state: "active", waiting: { kind: "queued", reason }, reason: null });
    expect(dashboardViews(service).issueDetails("csrf", "issue-1")).toMatchObject({ waiting: { kind: "queued", reason }, reason: null });
    const queued = await cli("item", "show", "app:1");
    expect(queued.out).toContain("Stage: implementation   State: Queued");
    expect(queued.out).toContain(`Blocker: ${reason}`);

    store.setStageState({ issueId: "issue-2", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    expect(dashboardViews(service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue-1" }).selectedIssue)
      .toMatchObject({ state: "active", waiting: null, reason: null });
    const cleared = await cli("item", "show", "app:1");
    expect(cleared.out).toContain("Stage: implementation   State: active");
    expect(cleared.out).not.toContain("busy:");
    expect(store.getIssue("issue-1")).toMatchObject({
      projectedStage: before.projectedStage,
      projectedState: before.projectedState,
      labels: before.labels,
    });
  });

  test("roll-up parents advertise and resume waiting rather than retrying a parent stage", async () => {
    const { cli, store, issues } = await running({ rollup: true });
    const shown = await cli("item", "show", "app:1");
    expect(shown.out).toContain("resume waiting for children: conveyor item resume-waiting app:1");
    expect(shown.out).toContain("Children can keep running while this parent waits.");
    expect(shown.out).not.toContain("conveyor item retry app:1");
    expect((await cli("item", "retry", "app:1")).code).toBe(EXIT.rejected);

    const after = store.events().latestSeq();
    const resumed = await cli("item", "resume-waiting", "app:1");
    expect(resumed.out).toBe("app:1: resumed waiting for children at implementation.");
    expect(issues[0]!.labels).toEqual(["conveyor", "conveyor:implementation"]);
    expect(store.getIssue("issue-1")).toMatchObject({ projectedState: "active", projectedStage: "implementation" });
    expect(store.listActiveIssueRuns().filter((run) => run.issueId === "issue-1")).toEqual([]);
    expect(store.getIssue("issue-3")?.projectedState).toBe("active");
    expect(store.events().read({ afterSeq: after, type: "command.accepted" }).map((event) => event.payload)).toEqual([{ command: "item.resumeRollup" }]);
  });

  test("retry starts a stopped custom refinement parent with an existing child", async () => {
    const { cli, service, store } = await running({
      rollup: true,
      childCreationStage: "refinement",
      childCreationTask: "item.createChild",
      includeChildImplementationStage: true,
    });
    const shown = await cli("item", "show", "app:1");
    expect(shown.out).toContain("retry the refinement stage: conveyor item retry app:1");
    expect(shown.out).not.toContain("conveyor item resume-waiting app:1");

    const retried = await cli("item", "retry", "app:1");
    expect(retried.code).toBe(0);
    expect(store.getIssue("issue-1")).toMatchObject({ projectedState: "active" });
    expect(store.getIssue("issue-1")).toMatchObject({ projectedStage: "refinement", labels: ["conveyor", "conveyor:refinement"] });
    expect(service.activeWork().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ issueId: "issue-1", stageId: "refinement" }),
    ]));
  });

  test("retry starts a stopped work-breakdown parent with an existing child", async () => {
    const { cli, service, store } = await running({
      rollup: true,
      childCreationStage: "work-breakdown",
      childCreationTask: "breakdown.createChildren",
      includeChildImplementationStage: true,
    });

    const retried = await cli("item", "retry", "app:1");
    expect(retried.code).toBe(0);
    expect(store.getIssue("issue-1")).toMatchObject({ projectedStage: "work-breakdown", labels: ["conveyor", "conveyor:work-breakdown"] });
    expect(service.activeWork().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ issueId: "issue-1", stageId: "work-breakdown" }),
    ]));
  });

  test("retry reports the stage and whether it started or queued; a refusal exits 5 with the reason", async () => {
    const { cli, store, issues } = await running();
    const retried = await cli("item", "retry", "app:1", "--note", "rotated the key");
    expect(retried.err).toBe("");
    expect(retried.out).toBe("app:1: implementation queued (it starts when capacity and dependencies allow).");
    expect(issues[0]!.labels).toEqual(["conveyor", "conveyor:implementation"]);
    expect(store.listConversationMessages("issue-1").find((message) => message.actorType === "user")).toMatchObject({ message: "rotated the key", actorName: expect.stringContaining("(CLI)") });
    const again = await cli("item", "retry", "app:1");
    expect(again.code).toBe(EXIT.rejected);
    expect(again.err).toContain("refresh before retrying");
  });

  test("pause adds the paused label and keeps the others; resume removes it and reports the stage", async () => {
    const { cli, store, issues } = await running();
    const paused = await cli("item", "pause", "app:2");
    expect(paused.out).toBe("app:2 paused at implementation.");
    expect(issues[1]!.labels).toEqual(["conveyor", "conveyor:implementation", "conveyor:blocked", "conveyor:paused"]);
    expect((await cli("item", "show", "app:2")).out).toContain("resume it: conveyor item resume app:2");
    expect((await cli("item", "pause", "app:2")).code).toBe(EXIT.rejected);
    const resumed = await cli("item", "resume", "app:2", "--json");
    expect(JSON.parse(resumed.out)).toMatchObject({ item: "app:2", stageId: "implementation" });
    expect(issues[1]!.labels).toEqual(["conveyor", "conveyor:implementation", "conveyor:blocked"]);
    expect(store.listConversationMessages("issue-2").map((message) => message.message).join("\n")).toMatch(/Paused by .*\(CLI\)[\s\S]*Resumed by/);
  });

  describe("pausing a stage-less refinement item", () => {
    async function stageless() {
      const world = await running({ childCreationStage: "refinement" });
      const issue = world.issues[0]!;
      issue.labels = ["conveyor"];
      world.store.upsertIssue({ id: issue.id, repositoryId: "app", sourceNumber: 1, sourceUrl: issue.url, title: issue.title, body: "", sourceState: "open", sourceStateReason: null, labels: issue.labels, sourceUpdatedAt: issue.updatedAt });
      await world.service.syncRepository("app");
      const board = async (service = world.service) => {
        const response = await createControlHandler(service.controlSources(), { supervised: false } as never)(new Request("http://x/v1/board"));
        return (await response.json()) as Array<{ item: string; stage: string | null; state: string }>;
      };
      return { ...world, issue, board };
    }

    test("stays listed as paused on the board, and resumes into refinement", async () => {
      const { cli, issue, board, store } = await stageless();
      expect((await board()).find((entry) => entry.item === "app:1")).toMatchObject({ stage: "refinement", state: "active" });
      expect((await cli("item", "pause", "app:1")).code).toBe(0);
      expect(issue.labels).toEqual(["conveyor", "conveyor:paused"]);
      expect((await board()).find((entry) => entry.item === "app:1")).toMatchObject({ state: "paused" });
      expect((await cli("item", "resume", "app:1")).code).toBe(0);
      expect(issue.labels).toEqual(["conveyor"]);
      expect((await board()).find((entry) => entry.item === "app:1")).toMatchObject({ stage: "refinement", state: expect.not.stringMatching(/paused|offboarded/) });
    });

    test("keeps an unanswered question open and the item paused, across pause, restart and resume", async () => {
      const { cli, issue, board, store, home, config } = await stageless();
      const question = store.openQuestion({ issueId: "issue-1", runId: null, prompt: "Which region?", reason: "two are configured", options: ["eu", "us"] });
      expect((await cli("item", "pause", "app:1")).code).toBe(0);
      expect((await board()).find((entry) => entry.item === "app:1")).toMatchObject({ state: "paused" });
      expect(store.getQuestion(question.id)?.status).toBe("open");

      const reopened = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
      const github = { async getIssue() { return issue; }, async listIssues() { return [issue]; }, async listSubIssues() { return []; }, async listDependencies() { return []; }, async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; }, async collaboratorPermission() { return "write" as const; } };
      const restarted = new ConveyorService(config, reopened, github as never);
      restarted.drain("tests");
      cleanups.push(async () => { await restarted.close(); });
      await restarted.syncRepository("app");
      expect((await board(restarted)).find((entry) => entry.item === "app:1")).toMatchObject({ state: "paused" });
      expect(reopened.getQuestion(question.id)?.status).toBe("open");

      expect((await cli("item", "resume", "app:1")).code).toBe(0);
      expect(issue.labels).toContain("conveyor");
      expect(store.getQuestion(question.id)?.status).toBe("open");
    });

    test("is purged when a person removes every label without pausing", async () => {
      const { service, issue, board, store } = await stageless();
      issue.labels = [];
      await service.syncRepository("app");
      await service.purgesSettled();
      expect(store.getIssue("issue-1")).toBeNull();
      expect((await board()).find((entry) => entry.item === "app:1")).toBeUndefined();
    });
  });

  test("questions are listed and answered through the same operation as the dashboard", async () => {
    const { cli, store } = await running();
    const question = store.openQuestion({ issueId: "issue-1", runId: null, prompt: "Which region?", reason: "two are configured", options: ["eu", "us"] });
    const listed = await cli("questions", "list");
    expect(listed.out).toContain(`${question.id}  app:1`);
    expect(listed.out).toContain("options: eu | us");
    const answered = await cli("questions", "answer", question.id, "eu");
    expect(answered.out).toBe(`Answered ${question.id} for app:1.`);
    expect(store.getQuestion(question.id)?.status).not.toBe("open");
    expect(store.listConversationMessages("issue-1").filter((message) => message.questionId === question.id)).toEqual([
      expect.objectContaining({ actorName: expect.stringContaining("(CLI)"), message: expect.stringContaining("**Question:** Which region?\n\n**Accepted answer:** eu") }),
    ]);
    expect((await cli("questions", "answer", question.id, "us")).code).toBe(EXIT.rejected);
  });

  test("questions with legacy value choices accept their value and label through the CLI", async () => {
    const { cli, store } = await running();
    const first = store.openQuestion({
      issueId: "issue-1", runId: null, prompt: "Which commit?", reason: "choose a baseline",
      options: [{ label: "Current main commit", value: "current-main" }], allowFreeText: false,
    });
    expect((await cli("questions", "list")).out).toContain('"value":"current-main"');
    expect((await cli("questions", "answer", first.id, "current-main")).code).toBe(EXIT.ok);
    expect(store.getQuestion(first.id)?.answer).toEqual({ answer: "current-main" });

    const second = store.openQuestion({
      issueId: "issue-1", runId: null, prompt: "Which commit?", reason: "choose a baseline",
      options: [{ label: "Current main commit", value: "current-main" }], allowFreeText: false,
    });
    expect((await cli("questions", "answer", second.id, "Current main commit")).code).toBe(EXIT.ok);
    expect(store.getQuestion(second.id)?.answer).toEqual({ answer: "current-main" });

    const invalid = store.openQuestion({
      issueId: "issue-1", runId: null, prompt: "Which commit?", reason: "choose a baseline",
      options: [{ label: "Current main commit", value: "current-main" }], allowFreeText: false,
    });
    expect((await cli("questions", "answer", invalid.id, "unknown")).code).toBe(EXIT.rejected);
    expect(store.getQuestion(invalid.id)?.status).toBe("open");
  });

  test("questions of an item that left Conveyor are hidden and cannot be answered", async () => {
    const { cli, store, issues } = await running();
    const question = store.openQuestion({ issueId: "issue-1", runId: null, prompt: "Which region?", reason: "two are configured", options: ["eu", "us"] });
    store.setIssueProjection("issue-1", { stage: null, state: "unlisted", warning: null });
    const labelsBefore = [...issues[0]!.labels];

    expect(JSON.parse((await cli("questions", "list", "--json")).out)).toEqual([]);
    expect(JSON.parse((await cli("status", "--json")).out).service).toMatchObject({ openQuestions: 0, stopped: [{ item: "app:2" }] });
    expect((await cli("board")).out).not.toContain("app:1");
    expect((await cli("item", "show", "app:1")).code).toBe(EXIT.failure);

    const answer = await cli("questions", "answer", question.id, "eu");
    expect(answer.code).toBe(EXIT.rejected);
    expect(answer.err).toContain("left Conveyor");
    expect(store.getQuestion(question.id)).toMatchObject({ status: "open", answer: null });
    expect(store.listConversationMessages("issue-1").filter((message) => message.questionId === question.id)).toEqual([]);
    expect(issues[0]!.labels).toEqual(labelsBefore);
  });

  test("item logs prints the run history from a cursor", async () => {
    const { cli, store } = await running();
    store.createRun({ id: "run-1", issueId: "issue-1", stageId: "implementation", attempt: 1, kind: "producer", status: "completed", configHash: "config-hash", startedAt: "2026-10-06T10:00:00Z" });
    store.appendRunEvent("run-1", "report_progress", { message: "tests written" });
    store.appendRunEvent("run-1", "tool", { name: "ci.getLogs" });
    const logs = await cli("item", "logs", "app:1");
    expect(logs.out.split("\n")).toEqual([
      expect.stringMatching(/\[implementation\/producer\] report_progress: tests written$/),
      expect.stringMatching(/\[implementation\/producer\] tool: \{"name":"ci\.getLogs"\}$/),
    ]);
  });

  test("cleanup through the running service reports and reclaims terminal run homes", async () => {
    const { cli, home, store } = await running();
    store.createRun({ id: "finished", issueId: "issue-1", stageId: "implementation", attempt: 1, kind: "implementer", status: "running", configHash: "config-hash", startedAt: "2026-10-06T10:00:00Z" });
    store.finishRun("finished", {
      status: "completed", exitCode: 0, result: { outcome: "success" }, sessionId: null,
      finishedAt: "2026-10-06T10:01:00Z",
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "test", durationMs: 1 },
    });
    store.createRun({ id: "active", issueId: "issue-1", stageId: "implementation", attempt: 2, kind: "implementer", status: "running", configHash: "config-hash", startedAt: "2026-10-06T10:02:00Z" });
    const finishedHome = path.join(home, "artifacts/finished/home");
    const activeHome = path.join(home, "artifacts/active/home");
    await mkdir(finishedHome, { recursive: true });
    await mkdir(activeHome, { recursive: true });
    await writeFile(path.join(finishedHome, "session.jsonl"), "x".repeat(1200));
    await writeFile(path.join(home, "artifacts/finished/result.json"), "recorded result");
    await writeFile(path.join(activeHome, "session.jsonl"), "active");

    const dryRun = await cli("cleanup", "--dry-run");
    expect(dryRun.code).toBe(EXIT.ok);
    expect(dryRun.out).toContain("Would delete 1 run home");
    expect(await readFile(path.join(finishedHome, "session.jsonl"), "utf8")).toHaveLength(1200);

    const reclaimed = await cli("cleanup", "--json");
    expect(reclaimed.code).toBe(EXIT.ok);
    expect(JSON.parse(reclaimed.out)).toMatchObject({ homes: { directories: 1, bytes: 1200, failures: [] } });
    await expect(stat(finishedHome)).rejects.toThrow();
    expect(await readFile(path.join(home, "artifacts/finished/result.json"), "utf8")).toBe("recorded result");
    expect(await readFile(path.join(activeHome, "session.jsonl"), "utf8")).toBe("active");
    expect(store.getRun("finished")).toMatchObject({ status: "completed", result: { outcome: "success" } });
  });

  test("automatic cleanup warns when it cannot reclaim a terminal run home", async () => {
    const { home, service, store } = await running();
    store.createRun({ id: "unreclaimed", issueId: "issue-1", stageId: "implementation", attempt: 1, kind: "implementer", status: "running", configHash: "config-hash", startedAt: "2026-10-06T10:00:00Z" });
    store.finishRun("unreclaimed", {
      status: "completed", exitCode: 0, result: { outcome: "success" }, sessionId: null,
      finishedAt: "2026-10-06T10:01:00Z",
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "test", durationMs: 1 },
    });
    const outside = path.join(home, "outside");
    await mkdir(outside);
    await mkdir(path.join(home, "artifacts"));
    await symlink(outside, path.join(home, "artifacts", "unreclaimed"));
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write: (record) => records.push(record) }] });

    const report = await service.applyRetention();
    const repeated = await service.applyRetention();

    expect(report.homes.failures).toHaveLength(1);
    expect(report.homes.failures[0]).toContain("unreclaimed:");
    expect(repeated.homes.failures).toEqual([]);
    expect(records.filter((record) => record.level === "warn" && record.message === "Could not reclaim some terminal run homes")).toHaveLength(1);
  });

  test("scheduled cleanup applies the configured context history retention and logs its count", async () => {
    const { service, store } = await running();
    const day = 86_400_000;
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write: (record) => records.push(record) }] });
    for (const [id, number, age] of [["ctx-p", 901, 45 * day], ["ctx-q", 902, 100 * day]] as const) {
      store.upsertIssue({ id, repositoryId: "app", sourceNumber: number, sourceUrl: `u/${number}`, title: id, body: "", sourceState: "closed", sourceStateReason: null, labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(id, { stage: "review", state: "done", warning: null });
      store.sqlite().query("UPDATE issues SET projection_changed_at = ? WHERE id = ?").run(new Date(Date.now() - age).toISOString(), id);
      for (let version = 1; version <= 3; version += 1) {
        store.executions().saveContext(id, { schemaVersion: 1, configHash: `h${version}` } as never, { stage: "review", taskInstanceId: `t${version}`, expectedEpoch: store.executions().stageEpoch(id) });
      }
    }
    const count = (id: string) => (store.sqlite().query("SELECT COUNT(*) AS n FROM context_history WHERE issue_id = ?").get(id) as { n: number }).n;

    expect((await service.applyRetention({ dryRun: true })).contextHistory).toEqual({ versions: 2 });
    expect([count("ctx-p"), count("ctx-q")]).toEqual([3, 3]);
    expect((await service.applyRetention()).contextHistory).toEqual({ versions: 2 });
    expect([count("ctx-p"), count("ctx-q")]).toEqual([3, 1]);
    expect(records.find((record) => record.message === "Pruned finished work past retention")).toMatchObject({ contextHistory: 2 });
  });

  test("a drain stops admission and steering until it is lifted; the restart route needs systemd", async () => {
    const { cli, service, socket } = await running();
    expect(service.resumeAdmission()).toBe(true);
    const drained = await fetch("http://x/v1/drain", { unix: socket, method: "POST", body: JSON.stringify({ reason: "upgrade" }) });
    expect(await drained.json()).toMatchObject({ draining: { reason: "upgrade" } });
    expect((await cli("status")).out).toContain("draining since");
    await expect(service.startSteering("hello")).rejects.toThrow("draining");
    const restart = await fetch("http://x/v1/restart", { unix: socket, method: "POST" });
    expect(restart.status).toBe(409);
    expect(await (await fetch("http://x/v1/drain", { unix: socket, method: "DELETE" })).json()).toEqual({ resumed: true });
    expect(service.draining()).toBeNull();
  });

  test("a drained service stop stores the CLI's --reason, which status shows", async () => {
    const original = { ...systemd };
    cleanups.push(() => { Object.assign(systemd, original); });
    const { cli, home, service } = await running();
    expect(service.resumeAdmission()).toBe(true);
    systemd.unitDirectory = path.join(home, "no-units");
    systemd.isRoot = () => true;
    systemd.systemctl = async () => ({ code: 0, stdout: "", stderr: "" });

    expect((await cli("service", "stop", "--drain", "--reason", "apply config change: runners 10")).code).toBe(EXIT.ok);
    expect(service.draining()).toMatchObject({ reason: "apply config change: runners 10" });
    expect((await cli("status")).out).toContain("(apply config change: runners 10)");
  });
});

describe("items that wait too long for their source", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  async function waiting() {
    const world = await running();
    const { store, config } = world;
    const enter = (number: number, status: string, stageId = "implementation") =>
      store.setStageState({ issueId: `issue-${number}`, stageId, status, feedbackCycle: 0, configHash: config.hash });
    /** Adds `app:<number>`, active at implementation, with its stage state entered `minutes` ago; returns that time. */
    const add = (number: number, minutes: number | null, options: { status?: string; stageId?: string; state?: string } = {}): string => {
      const id = `issue-${number}`;
      store.upsertIssue({
        id, repositoryId: "app", sourceNumber: number, sourceUrl: `https://example.com/issues/${number}`, title: `Item ${number}`, body: "",
        sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "implementation", state: options.state ?? "active", warning: null });
      enter(number, options.status ?? "awaiting-source", options.stageId);
      if (minutes === null) return store.getStageState(id)!.updatedAt;
      const since = minutesAgo(minutes);
      store.sqlite().query("UPDATE stage_states SET updated_at = ? WHERE issue_id = ?").run(since, id);
      return since;
    };
    const section = async () => {
      const lines = (await world.cli("status")).out.split("\n");
      const start = lines.findIndex((line) => line.startsWith("Awaiting source:"));
      const rest = lines.slice(start + 1);
      return { lines, heading: lines[start], entries: rest.slice(0, rest.findIndex((line) => !line.startsWith("  "))) };
    };
    const service = async () => (JSON.parse((await world.cli("status", "--json")).out) as {
      service: { awaitingSource: Array<{ item: string; title: string; stage: string; since: string }>; stopped: Array<{ item: string }> };
    }).service;
    return { ...world, add, enter, section, service };
  }

  test("AC-1.1: status lists an item awaiting its source for 16 minutes in a section of its own", async () => {
    const { add, section } = await waiting();
    const since = add(3, 16);
    const { lines, heading, entries } = await section();
    expect(heading).toBe("Awaiting source: 1");
    expect(entries).toEqual([`  app:3 implementation since ${since}: Item 3`]);
    const stopped = lines.indexOf("Stopped items: 2");
    expect(stopped).toBeGreaterThan(-1);
    expect(lines.slice(stopped + 1, stopped + 3)).toEqual([
      `  app:1 implementation blocked: ${fallbackSentenceFor("blocked")}`,
      `  app:2 implementation blocked: ${fallbackSentenceFor("blocked")}`,
    ]);
  });

  test("AC-1.2: each waiting item is listed with its own time and the stage it waits for, not the one it left", async () => {
    const { add, section } = await waiting();
    const third = add(3, 20);
    const fourth = add(4, 40, { stageId: "review" });
    const { heading, entries } = await section();
    expect(heading).toBe("Awaiting source: 2");
    expect(entries).toEqual([`  app:3 implementation since ${third}: Item 3`, `  app:4 review since ${fourth}: Item 4`]);
  });

  test("AC-1.3: other old stage states, and items nobody expects to move, are not listed", async () => {
    const { add, section, service } = await waiting();
    for (const [index, status] of ["ready", "running", "waiting-in-flight", "error"].entries()) add(index + 3, 120, { status });
    for (const [index, state] of ["unlisted", "paused", "closed", "done", "completed"].entries()) add(index + 7, 120, { state });
    const { heading, entries } = await section();
    expect(heading).toBe("Awaiting source: 0");
    expect(entries).toEqual([]);
    expect((await service()).awaitingSource).toEqual([]);
  });

  test("AC-2.1: an item awaiting its source for 14 minutes, or since just now, is not listed", async () => {
    const { add, section } = await waiting();
    add(3, 14);
    add(4, null);
    const { lines, heading, entries } = await section();
    expect(heading).toBe("Awaiting source: 0");
    expect(entries).toEqual([]);
    expect(lines).toContain("Stopped items: 2");
    expect(lines.join("\n")).not.toMatch(/app:[34]/);
  });

  test("AC-2.2: of items at 14 and 16 minutes only the second is listed", async () => {
    const { add, section } = await waiting();
    add(3, 14);
    const since = add(4, 16);
    const { heading, entries } = await section();
    expect(heading).toBe("Awaiting source: 1");
    expect(entries).toEqual([`  app:4 implementation since ${since}: Item 4`]);
  });

  test("AC-2.3: an item that leaves awaiting-source stops being listed", async () => {
    const { add, enter, section } = await waiting();
    add(3, 30);
    expect((await section()).heading).toBe("Awaiting source: 1");
    enter(3, "ready");
    expect((await section()).heading).toBe("Awaiting source: 0");
  });

  test("AC-3.1: status --json carries each long wait with its item, stage and entry time", async () => {
    const { add, service } = await waiting();
    const third = add(3, 20);
    const fourth = add(4, 40, { stageId: "review" });
    add(5, 5);
    const { awaitingSource, stopped } = await service();
    expect(awaitingSource).toEqual([
      { item: "app:3", title: "Item 3", stage: "implementation", since: third },
      { item: "app:4", title: "Item 4", stage: "review", since: fourth },
    ]);
    expect(stopped.map(({ item }) => item)).toEqual(["app:1", "app:2"]);
  });

  test("AC-3.2: with nothing waiting, status --json has an empty list", async () => {
    const { service } = await waiting();
    expect((await service()).awaitingSource).toEqual([]);
  });

  test("AC-3.3: GET /v1/status, which the operator MCP shares, carries the list", async () => {
    const { add, socket } = await waiting();
    const since = add(3, 20);
    const payload = await (await fetch("http://x/v1/status", { unix: socket })).json() as { awaitingSource: unknown };
    expect(payload.awaitingSource).toEqual([{ item: "app:3", title: "Item 3", stage: "implementation", since }]);
  });

  test("AC-6.3: the reported entry time is unchanged after the same state is written again", async () => {
    const { add, enter, service } = await waiting();
    const since = add(3, 20);
    expect((await service()).awaitingSource).toMatchObject([{ item: "app:3", since }]);
    enter(3, "awaiting-source");
    enter(3, "awaiting-source");
    expect((await service()).awaitingSource).toMatchObject([{ item: "app:3", since }]);
  });
});

describe("status disk sizes from the coordinator's snapshot", () => {
  const NAMES = ["state", "logs", "artifacts", "worktrees", "backups"];
  /** A snapshot whose measurer answers from `sizes` (an Error rejects, a missing name is a missing directory) and whose next pass the test triggers. */
  function snapshotOf(sizes: Record<string, number | Error> | (() => Promise<Record<string, number | Error>>)) {
    const counts: Record<string, number> = {};
    const progress = { entered: 0, finished: 0 };
    let fire: (() => void) | null = null;
    let now = 1_000_000;
    const measure: DirectoryMeasure = async (name) => {
      counts[name] = (counts[name] ?? 0) + 1;
      progress.entered += 1;
      try {
        const answers = typeof sizes === "function" ? await sizes() : sizes;
        const answer = answers[name];
        if (answer instanceof Error) throw answer;
        return answer ?? null;
      } finally {
        progress.finished += 1;
      }
    };
    const snapshot = new DiskSnapshot({
      directories: Object.fromEntries(NAMES.map((name) => [name, `/${name}`])), measure,
      now: () => now,
      schedule: (run) => { fire = run; return () => { fire = null; }; },
    });
    progressOf.set(snapshot, progress);
    /** Runs when every directory of the pass was measured and the snapshot took its answers. */
    const passed = async (finished: number) => { await until(() => progress.finished >= finished); await afterReactions(); };
    return { snapshot, counts, passed, nextPass: async () => { now += DISK_SNAPSHOT_INTERVAL_MS; const target = progress.finished + NAMES.length; fire!(); await passed(target); } };
  }
  const progressOf = new WeakMap<DiskSnapshot, { entered: number; finished: number }>();
  /** Starts the snapshot and waits for its first pass; a pass held on its first measurement is waited for only up to that call. */
  const started = async (snapshot: DiskSnapshot, options: { held?: boolean } = {}) => {
    snapshot.start();
    cleanups.push(() => snapshot.stop());
    const progress = progressOf.get(snapshot)!;
    await until(() => progress.entered >= 1);
    if (options.held) return;
    await until(() => progress.finished >= NAMES.length);
    await afterReactions();
  };
  const walksObserved = async () => {
    const walks = await observeDirectoryWalks();
    cleanups.push(() => walks.restore());
    return walks;
  };

  test("AC-3.1 AC-1.1 AC-1.2 AC-1.3: the last measured totals reach status; status itself walks nothing and never measures", async () => {
    const sizes = { state: 4096, logs: 8192, artifacts: 1048576, worktrees: 2097152, backups: 512 };
    const { snapshot, counts } = snapshotOf(sizes);
    const { cli, home } = await running({ diskSnapshot: snapshot });
    await started(snapshot);
    for (const name of NAMES) await mkdir(path.join(home, name, "a/b/c"), { recursive: true });
    const walks = await walksObserved();
    const before = { ...counts };
    const json = JSON.parse((await cli("status", "--json")).out) as { disk: unknown; filesystems: unknown[]; warnings: unknown[] };
    const human = await cli("status");
    expect(json.disk).toEqual(sizes);
    expect(Array.isArray(json.filesystems) && Array.isArray(json.warnings)).toBe(true);
    expect(human.out).toContain("Disk: state 4.0 KB, logs 8.0 KB, artifacts 1.0 MB, worktrees 2.0 MB, backups 512 B");
    // The two answers (the JSON form and the human form) are all the requests there are: neither measured anything.
    expect(counts).toEqual(before);
    expect(await walks.duRuns()).toEqual([]);
    expect(walks.spawned.filter((program) => DIRECTORY_SIZE_PROGRAMS.includes(path.basename(program)))).toEqual([]);
    expect(walks.listed.filter((listed) => isUnder(listed, NAMES.map((name) => path.join(home, name))))).toEqual([]);
  });

  test("AC-4.1: while the first measurement is pending every size is unavailable and status is prompt", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const { snapshot } = snapshotOf(async () => { await gate; return {}; });
    const { cli } = await running({ diskSnapshot: snapshot });
    await started(snapshot, { held: true });
    cleanups.push(() => open());
    // The measurement is still held when both answers return: nothing waited for it.
    const json = JSON.parse((await cli("status", "--json")).out) as { disk: unknown };
    const human = await cli("status");
    expect(human.code).toBe(0);
    expect(json.disk).toEqual({});
    expect(human.out).toContain("Disk: state unavailable, logs unavailable, artifacts unavailable, worktrees unavailable, backups unavailable");
    expect(human.out).not.toContain("nothing yet");
  });

  test("AC-4.2 AC-4.3: unknown is decided per directory, and zero bytes is a known size", async () => {
    const partial = snapshotOf({ state: 2048, logs: 1024, artifacts: new Error("x"), worktrees: new Error("x"), backups: new Error("x") });
    const first = await running({ diskSnapshot: partial.snapshot });
    await started(partial.snapshot);
    expect((JSON.parse((await first.cli("status", "--json")).out) as { disk: unknown }).disk).toEqual({ state: 2048, logs: 1024 });
    expect((await first.cli("status")).out).toContain("Disk: state 2.0 KB, logs 1.0 KB, artifacts unavailable, worktrees unavailable, backups unavailable");
    const zero = snapshotOf({ state: 0 });
    const second = await running({ diskSnapshot: zero.snapshot });
    await started(zero.snapshot);
    const json = JSON.parse((await second.cli("status", "--json")).out) as { disk: Record<string, number> };
    expect(json.disk).toEqual({ state: 0 });
    expect((await second.cli("status")).out).toContain("Disk: state 0 B, logs unavailable");
  });

  test("AC-3.3 AC-5.1: a failed later pass keeps the last good size, and capacity is never shown as a size", async () => {
    let pass = 0;
    const { snapshot, nextPass, counts } = snapshotOf(async () => (++pass <= 5 ? { state: 4096 } : { state: new Error("busy"), logs: 100 }));
    const { cli, service } = await running({ diskSnapshot: snapshot });
    await started(snapshot);
    const disk = async () => JSON.parse((await cli("status", "--json")).out) as { disk: Record<string, number>; filesystems: Array<{ totalBytes?: number; usedBytes?: number }> };
    expect((await disk()).disk).toEqual({ state: 4096 });
    await nextPass();
    const second = await disk();
    expect(second.disk).toEqual({ state: 4096, logs: 100 });
    const capacities = second.filesystems.flatMap((filesystem) => [filesystem.totalBytes, filesystem.usedBytes]);
    for (const bytes of Object.values(second.disk)) expect(capacities).not.toContain(bytes);
    // Fifty reads of the status route cause no further measurement.
    const sources = service.controlSources();
    const before = { ...counts };
    for (let read = 0; read < 50; read += 1) sources.diskUsage();
    for (let run = 0; run < 5; run += 1) await cli("status", "--json");
    expect(counts).toEqual(before);
  });

  test("AC-7.2: the dashboard's system status neither measures nor shows directory sizes", async () => {
    const { snapshot, counts } = snapshotOf({ state: 1, logs: 2, artifacts: 3, worktrees: 4, backups: 5 });
    const { service, cli } = await running({ diskSnapshot: snapshot });
    await started(snapshot);
    const walks = await walksObserved();
    const before = { ...counts };
    const views = dashboardViews(service);
    for (let call = 0; call < 10; call += 1) {
      const system = await views.systemStatus();
      // A capacity reading (or only `available: false` where the path cannot be read), never per-directory bytes.
      for (const key of Object.keys(system.disk)) expect(["available", "availableBytes", "totalBytes", "usedBytes"]).toContain(key);
      expect(JSON.stringify(system)).not.toMatch(/"(state|logs|worktrees|backups)"/);
      await cli("status", "--json");
    }
    expect(counts).toEqual(before);
    expect(await walks.duRuns()).toEqual([]);
  });

  test("AC-3.1 AC-5.5: the real service lifecycle starts the snapshot and close stops it", async () => {
    const { snapshot, counts, nextPass } = snapshotOf({ state: 1, logs: 2, artifacts: 3, worktrees: 4, backups: 5 });
    const snapshotProgress = progressOf.get(snapshot)!;
    const { service, cli } = await running({ diskSnapshot: snapshot });
    service.start();
    await until(() => snapshotProgress.finished >= NAMES.length);
    await afterReactions();
    expect(JSON.parse((await cli("status", "--json")).out).disk).toEqual({ state: 1, logs: 2, artifacts: 3, worktrees: 4, backups: 5 });
    expect(Object.keys(service.controlSources().diskUsage()).sort()).toEqual([...NAMES].sort());
    await service.close();
    const before = { ...counts };
    await expect(nextPass()).rejects.toBeDefined();
    expect(counts).toEqual(before);
  });
});

describe("board scope (#968)", () => {
  type Row = { item: string; title: string; stage: string | null; state: string; warning: string | null; url: string };
  interface Seed { n: number; closed?: boolean; reason?: string; labels?: string[]; stage?: string | null; state?: string | null; rank?: number | null }
  async function world(seeds: Seed[], options: { children?: Array<[number, number]> } = {}) {
    const w = await running();
    for (const s of seeds) {
      const id = `issue-${s.n}`;
      w.store.upsertIssue({ id, repositoryId: "app", sourceNumber: s.n, sourceUrl: `https://example.com/${s.n}`, title: `Item ${s.n}`, body: "", sourceState: s.closed ? "closed" : "open", sourceStateReason: s.reason ?? null, labels: s.labels ?? ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      w.store.setIssueProjection(id, { stage: s.stage ?? null, state: s.state ?? null, warning: s.n === 50 ? "careful" : null });
      if (s.rank !== undefined && s.rank !== null) w.store.setQueueRank(id, s.rank);
    }
    for (const [child, parent] of options.children ?? []) w.store.replaceRelationships(`issue-${child}`, { parentId: `issue-${parent}`, siblingOrder: null }, []);
    const handler = createControlHandler(w.service.controlSources(), { supervised: false } as never);
    const get = async (query = "") => {
      const response = await handler(new Request(`http://x/v1/board${query}`));
      return { status: response.status, rows: (await response.json()) as Row[] };
    };
    const ids = async (query = "") => (await get(query)).rows.map((row) => row.item);
    return { ...w, get, ids, handler };
  }
  const stage = ["conveyor", "conveyor:implementation"];
  const seeds: Seed[] = [
    { n: 10, labels: ["conveyor"], stage: "implementation", state: "active" },
    { n: 11, labels: stage, stage: "implementation", state: "paused" },
    { n: 12, closed: true, reason: "completed", labels: stage, stage: "implementation", state: "active" },
    { n: 13, closed: true, reason: "completed", labels: stage, stage: "implementation", state: "blocked" },
    { n: 14, closed: true, reason: "completed", labels: ["conveyor"], stage: "implementation", state: "active" },
    { n: 20, closed: true, reason: "completed", labels: stage, stage: "implementation", state: "done" },
    { n: 21, closed: true, reason: "not_planned", labels: ["conveyor"], stage: null, state: "offboarded" },
    { n: 22, closed: true, reason: "not_planned", labels: ["conveyor"], stage: "implementation", state: "blocked" },
    { n: 23, closed: true, reason: "not_planned", labels: stage, stage: "retired", state: "blocked" },
    { n: 24, closed: true, reason: "not_planned", labels: stage, stage: "implementation", state: "inconsistent" },
    { n: 26, closed: true, reason: "not_planned", labels: ["conveyor"], stage: null, state: null },
    { n: 30, labels: stage, stage: "implementation", state: "unlisted" },
    { n: 31, closed: true, labels: stage, stage: "implementation", state: "unlisted" },
    { n: 40, labels: stage, stage: "implementation", state: "completed" },
    { n: 41, labels: stage, stage: "implementation", state: "active" },
    { n: 42, labels: stage, stage: "implementation", state: null },
    { n: 43, labels: stage, stage: "implementation", state: "active" },
  ];
  const current = ["app:1", "app:2", "app:10", "app:11", "app:12", "app:13", "app:14", "app:41", "app:42", "app:43"];
  const history = ["app:20", "app:21", "app:22", "app:23", "app:24", "app:26", "app:40"];

  test("the default board lists stopped, paused, backlog and source-closed in-workflow items and omits history and unlisted", async () => {
    const { ids, cli } = await world(seeds, { children: [[41, 40], [43, 42]] });
    const listed = await ids();
    expect([...listed].sort()).toEqual([...current].sort());
    expect(listed).not.toContain("app:30");
    expect(listed).not.toContain("app:31");
    const text = (await cli("board")).out;
    expect(text).toMatch(/app:1\s+implementation\s+blocked\s+Item 1/);
    expect(text).toMatch(/app:11\s+implementation\s+paused/);
    expect(text).toMatch(/app:12\s+implementation\s+active/);
    for (const item of history) expect(text).not.toContain(item);
  });

  test("a closed item with active state and no stage label stays; blocked with none or two labels leaves", async () => {
    const { ids } = await world(seeds);
    const listed = await ids();
    expect(listed).toContain("app:14");
    expect(listed).not.toContain("app:22");
    expect(await ids("?all=1")).toEqual(expect.arrayContaining(["app:14", "app:22"]));
  });

  test("a running item reports running in the default view", async () => {
    const w = await world(seeds);
    const sources = w.service.controlSources();
    const handler = createControlHandler({ ...sources, activeWork: () => ({ ...sources.activeWork(), items: [{ issueId: "issue-11", repositoryId: "app", stageId: "implementation" }] }) }, { supervised: false } as never);
    const rows = (await (await handler(new Request("http://x/v1/board"))).json()) as Row[];
    expect(rows.find((row) => row.item === "app:11")!.state).toBe("running");
    expect(rows.find((row) => row.item === "app:10")!.state).toBe("active");
  });

  test("--all adds the retained history, keeps unlisted out, and the opt-in is strict", async () => {
    const { ids, get, cli } = await world(seeds, { children: [[41, 40], [43, 42]] });
    const all = await ids("?all=1");
    expect([...all].sort()).toEqual([...current, ...history].sort());
    expect(all).not.toContain("app:30");
    expect(await ids()).not.toContain("app:20");
    expect((await get("?all=yes")).status).toBe(400);
    expect((await get("?all=")).status).toBe(400);
    const text = await cli("board", "--all");
    expect(text.code).toBe(0);
    expect(text.out).toMatch(/app:20\s+implementation\s+done/);
    expect(text.out).toMatch(/app:21\s+-\s+offboarded/);
    expect(text.out).toMatch(/app:26\s+-\s+closed/);
    const json = JSON.parse((await cli("board", "--all", "--json")).out) as Row[];
    expect(json.map((row) => row.item)).toEqual(all);
    expect(Array.isArray(json)).toBe(true);
    for (const row of json) {
      expect(Object.keys(row).sort()).toEqual(["item", "stage", "state", "title", "url", "warning"]);
      expect(typeof row.state).toBe("string");
    }
    expect(json.find((row) => row.item === "app:26")!.state).toBe("closed");
    expect(json.find((row) => row.item === "app:21")!.state).toBe("offboarded");
    expect(text.out).toMatch(/app:12 +implementation +active +Item 12/);
  });

  test("prints No items. when nothing is current, and --all still lists the finished rows", async () => {
    const w = await world([]);
    for (const n of [1, 2]) {
      const issue = w.store.getIssue(`issue-${n}`)!;
      w.store.upsertIssue({ id: issue.id, repositoryId: "app", sourceNumber: n, sourceUrl: issue.sourceUrl, title: issue.title, body: "", sourceState: "closed", sourceStateReason: "completed", labels: ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      w.store.setIssueProjection(issue.id, { stage: "implementation", state: "done", warning: null });
    }
    expect((await w.cli("board")).out).toContain("No items.");
    expect((await w.cli("board", "--all")).out).toMatch(/app:1 +implementation +done +Item 1/);
  });

  test("an open parent with no projected state and a child stays on the default board", async () => {
    const { ids } = await world(seeds, { children: [[41, 40], [43, 42]] });
    expect(await ids()).toContain("app:42");
  });

  test("the default board and --all differ by exactly the dashboard's finished items", async () => {
    const w = await world(seeds, { children: [[41, 40], [43, 42]] });
    const finished = (await w.ids("?all=1")).filter((item) => !current.includes(item));
    const done = dashboardViews(w.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 50, runId: null, issueId: null }).done.totalIssues;
    expect([...finished].sort()).toEqual([...history].sort());
    // app:40 is a done roll-up parent whose child is still active: --all lists it, but the Done lane only counts roll-ups whose children are done (#967).
    expect(finished.filter((item) => item !== "app:40")).toHaveLength(done);
  });

  test("keeps queue order with null ranks last and the row shape", async () => {
    const w = await world([
      { n: 60, labels: stage, stage: "implementation", state: "blocked", rank: 30 },
      { n: 61, labels: stage, stage: "implementation", state: "blocked", rank: 10 },
      { n: 62, labels: stage, stage: "implementation", state: "blocked" },
      { n: 63, labels: stage, stage: "implementation", state: "blocked", rank: 20 },
      { n: 64, closed: true, reason: "completed", labels: stage, stage: "implementation", state: "done", rank: 5 },
      { n: 65, closed: true, reason: "completed", labels: stage, stage: "implementation", state: "done", rank: 15 },
      { n: 50, labels: stage, stage: "implementation", state: "blocked", rank: 99 },
    ]);
    const { rows } = await w.get();
    expect(rows.map((row) => row.item)).toEqual(["app:1", "app:2", "app:61", "app:63", "app:60", "app:50", "app:62"]);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(["item", "stage", "state", "title", "url", "warning"]);
    const all = (await w.get("?all=1")).rows.map((row) => row.item);
    expect(all.indexOf("app:64")).toBeLessThan(all.indexOf("app:65"));
    expect(all.indexOf("app:65")).toBeLessThan(all.indexOf("app:63"));
    const text = (await w.cli("board", "--all")).out;
    expect(text).toMatch(/app:50\s+implementation\s+blocked\s+Item 50\n\s+! careful/);
  });

  test("the default board does not load historical issue rows from SQLite", async () => {
    const many: Seed[] = Array.from({ length: 500 }, (_, index) => ({ n: 1000 + index, closed: true, reason: index % 2 ? "completed" : "not_planned", labels: ["conveyor"], stage: index % 2 ? "implementation" : null, state: index % 2 ? "done" : "offboarded" }));
    const w = await world(many);
    const loaded: string[] = [];
    const sources = w.service.controlSources();
    const store = new Proxy(sources.store, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result = value.apply(target, args);
          if (property === "listIssues" || property === "listCurrentIssues") loaded.push(...(result as Array<{ id: string }>).map((issue) => issue.id));
          if (property === "getIssue" && result) loaded.push((result as { id: string }).id);
          return result;
        };
      },
    });
    const handler = createControlHandler({ ...sources, store }, { supervised: false } as never);
    const ids = async (query = "") => ((await (await handler(new Request(`http://x/v1/board${query}`))).json()) as Row[]).map((row) => row.item);
    expect(await ids()).toEqual(["app:1", "app:2"]);
    expect(loaded.filter((id) => Number(id.replace("issue-", "")) >= 1000)).toEqual([]);
    expect(loaded.length).toBe(2);
    expect(await ids("?all=1")).toHaveLength(502);
    expect(loaded.length).toBe(504);
  });
});

describe("promoting an item", () => {
  /** The running service with both items ready, a dashboard handler for each role and what the fake GitHub was asked to change. */
  async function promoting() {
    const context = await running();
    const { store, config, issues } = context;
    for (const id of ["issue-1", "issue-2"]) {
      store.setIssueProjection(id, { stage: "implementation", state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    }
    const source = () => JSON.stringify(issues);
    const sourceBefore = source();
    const web = (role: "superuser" | "user") => {
      const account = { id: role, username: role, role, avatar: "🦊", sessionVersion: 1, passwordHash: "unused" };
      const auth = createWebAuth({ passwordHash: undefined, sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", accountById: () => account, accountByUsername: () => account });
      const session = auth.createSession({ id: role, username: role, role, avatar: "🦊", sessionVersion: 1 })!;
      const handler = createWebHandler(webDependenciesOf(context.service, auth, role));
      const post = (action: "promote" | "unpromote", issue = "issue-1", csrf: string | null = session.csrfToken) => handler(new Request(`http://localhost/api/issues/${issue}/${action}`, {
        method: "POST",
        headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: csrf === null ? "" : new URLSearchParams({ csrf }).toString(),
      }));
      return { post, session };
    };
    const shown = async (reference: string) => JSON.parse((await context.cli("item", "show", reference, "--json")).out) as { promoted: boolean; blocker: string | null };
    const accepted = (after: number) => store.events().read({ afterSeq: after, type: "command.accepted" }).map((event) => event.payload);
    return { ...context, source, sourceBefore, web, shown, accepted };
  }

  test("AC-3.1 AC-41.1 the CLI promotes an item in the running service, writes nothing to the source, and show says so only for that item", async () => {
    const { cli, store, source, sourceBefore, shown, accepted } = await promoting();
    const plain = (await cli("item", "show", "app:2")).out;
    const after = store.events().latestSeq();
    const promoted = await cli("item", "promote", "app:1");
    expect(promoted.code).toBe(0);
    expect(promoted.out).toBe("app:1 promoted.");
    expect(await shown("app:1")).toMatchObject({ promoted: true });
    expect(store.promotionOf("issue-1")).toBe(1);
    expect(store.events().read({ afterSeq: after, type: "command.accepted" }).map((event) => [event.payload, event.actor.kind])).toEqual([[{ command: "item.promote" }, "cli"]]);
    expect(source()).toBe(sourceBefore);
    const text = (await cli("item", "show", "app:1")).out;
    expect(text).toContain("Promoted: it goes first wherever items wait for a slot");
    expect(text).toContain("conveyor item unpromote app:1");
    expect((await cli("item", "show", "app:2")).out).toBe(plain);
    expect(plain).not.toMatch(/promot/i);
    expect(accepted(after)).toHaveLength(1);
  });

  test("AC-4.1 the CLI undoes a promotion", async () => {
    const { cli, store, shown } = await promoting();
    await cli("item", "promote", "app:1");
    const after = store.events().latestSeq();
    const undone = await cli("item", "unpromote", "app:1");
    expect(undone.code).toBe(0);
    expect(undone.out).toBe("app:1 is no longer promoted.");
    expect(await shown("app:1")).toMatchObject({ promoted: false });
    expect(store.promotionOf("issue-1")).toBeNull();
    expect(store.events().read({ afterSeq: after, type: "command.accepted" }).map((event) => event.payload)).toEqual([{ command: "item.unpromote" }]);
  });

  test("AC-4.2 AC-5.1 promoting or undoing an unknown item fails with an item-not-found message and changes nothing", async () => {
    const { cli, store } = await promoting();
    const after = store.events().latestSeq();
    for (const reference of ["app:99", "nonsense"]) {
      for (const action of ["promote", "unpromote"]) {
        const result = await cli("item", action, reference);
        expect(result.code).toBe(EXIT.failure);
        expect(result.err).toContain(`no item ${reference}`);
      }
    }
    expect(store.listPromotions()).toEqual([]);
    expect(store.events().read({ afterSeq: after, type: "command.accepted" })).toEqual([]);
  });

  test("AC-1.3 the CLI refuses an item that is done, and says why", async () => {
    const { cli, store } = await promoting();
    store.setIssueProjection("issue-2", { stage: "implementation", state: "done", warning: null });
    const result = await cli("item", "promote", "app:2");
    expect(result.code).not.toBe(EXIT.ok);
    expect(result.err).toContain("unfinished enrolled item without children");
    expect(store.promotionOf("issue-2")).toBeNull();
  });

  test("AC-14.2 promoting an item again through the CLI keeps its place", async () => {
    const { cli, store } = await promoting();
    for (const reference of ["app:1", "app:2", "app:1"]) expect((await cli("item", "promote", reference)).code).toBe(0);
    expect(store.listPromotions().map((entry) => entry.issueId)).toEqual(["issue-1", "issue-2"]);
    expect(store.events().read({ type: "item.promoted" })).toHaveLength(2);
  });

  test("AC-37.1 item show of a promoted item that waits for a blocker says it is promoted and names the blocker", async () => {
    const { cli, store, shown } = await promoting();
    store.replaceRelationships("issue-2", null, ["issue-1"]);
    await cli("item", "promote", "app:2");
    const text = (await cli("item", "show", "app:2")).out;
    expect(text).toContain("Promoted:");
    expect(text).toContain("Blocker: Waiting for dependencies: #1");
    expect(await shown("app:2")).toMatchObject({ promoted: true, blocker: expect.stringContaining("#1") });
  });

  test("AC-36.1 the item page data of a promoted item that waits for a blocker says so and names the blocker by number", async () => {
    const { cli, service, store } = await promoting();
    store.replaceRelationships("issue-2", null, ["issue-1"]);
    await cli("item", "promote", "app:2");
    const views = dashboardViews(service);
    expect(views.issueDetails("token", "issue-2")).toMatchObject({ promoted: true, waiting: { kind: "waiting", reason: "Waiting for dependencies: #1" } });
    expect(views.issueJourney("issue-2")?.now).toMatchObject({ state: "waiting", reason: "Waiting for dependencies: #1" });
    expect(views.issueDetails("token", "issue-1")).toMatchObject({ promoted: false });
  });

  test("AC-1.1 AC-2.1 a superuser's dashboard request promotes and then undoes the promotion in the running service", async () => {
    const { service, store, web, shown, source, sourceBefore } = await promoting();
    const { post } = web("superuser");
    const after = store.events().latestSeq();
    expect((await post("promote")).status).toBe(202);
    expect(await shown("app:1")).toMatchObject({ promoted: true });
    expect(dashboardViews(service).issueDetails("token", "issue-1")).toMatchObject({ promoted: true });
    expect(store.promotionOf("issue-1")).toBe(1);
    expect((await post("unpromote")).status).toBe(202);
    expect(await shown("app:1")).toMatchObject({ promoted: false });
    expect(dashboardViews(service).issueDetails("token", "issue-1")).toMatchObject({ promoted: false });
    expect(store.promotionOf("issue-1")).toBeNull();
    expect(store.events().read({ afterSeq: after, type: "command.accepted" }).map((event) => event.payload)).toEqual([{ command: "item.promote" }, { command: "item.unpromote" }]);
    expect(source()).toBe(sourceBefore);
  });

  test("AC-6.1 AC-7.1 a signed-in user without the superuser role gets 403 and nothing changes", async () => {
    const { store, web } = await promoting();
    const { post } = web("user");
    const after = store.events().latestSeq();
    expect((await post("promote")).status).toBe(403);
    expect(store.promotionOf("issue-1")).toBeNull();
    store.promoteIssue("issue-1");
    expect((await post("unpromote")).status).toBe(403);
    expect(store.promotionOf("issue-1")).toBe(1);
    expect(store.events().read({ afterSeq: after, type: "command.accepted" })).toEqual([]);
  });

  test("a superuser's request for an item that is not promotable or does not exist is refused", async () => {
    const { store, web } = await promoting();
    const { post } = web("superuser");
    store.setIssueProjection("issue-2", { stage: "implementation", state: "done", warning: null });
    expect((await post("promote", "issue-2")).status).toBe(400);
    expect((await post("promote", "issue-99")).status).toBe(404);
    expect(store.listPromotions()).toEqual([]);
  });

  test("AC-10.2 AC-11.1 a promotion survives a restart over the same database, and an undone one stays undone", async () => {
    const { cli, home, config, store, issues } = await promoting();
    await cli("item", "promote", "app:2");
    await cli("item", "promote", "app:1");
    await cli("item", "unpromote", "app:1");
    store.close();
    const reopened = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    const github = { async getIssue(_address: string, number: number) { return issues.find((issue) => issue.number === number)!; }, async listIssues() { return issues; }, async listSubIssues() { return []; }, async listDependencies() { return []; } };
    const restarted = new ConveyorService(config, reopened, github as never);
    restarted.drain("tests");
    cleanups.push(async () => { await restarted.close(); });
    const handler = createControlHandler(restarted.controlSources(), { supervised: false } as never);
    const read = async (reference: string) => (await (await handler(new Request(`http://x/v1/items/${reference}`))).json()) as { promoted: boolean };
    expect(await read("app:2")).toMatchObject({ promoted: true });
    expect(await read("app:1")).toMatchObject({ promoted: false });
    expect(reopened.listPromotions().map((entry) => entry.issueId)).toEqual(["issue-2"]);
    expect(reopened.events().read({ type: "item.promoted" }).filter((event) => event.issueId === "issue-1")).toHaveLength(1);
  });
});

describe("choosing among a stopped item's options", () => {
  const LONG = `Required check failed: ${"x".repeat(480)}ENDMARK`;
  const EXPLANATION: RecordedExplanation = {
    whatHappened: "The builder stopped before finishing the search page.",
    cause: "The build ran out of memory.", certainty: "likely",
    holdsUp: "Nothing finished is at risk.", whoActs: "You: pick an option below.",
    options: [
      { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "The limit was hit once.", cost: "Uses another agent run." },
      { label: "Try again later", kind: "retry-later", delayMinutes: 30, recommended: false, cost: "The item waits half an hour." },
      { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." },
    ],
  };

  /** Records a stop with its explanation for an item; returns the ids of its options. */
  function stop(store: ConveyorStore, issueId: string, explanation: RecordedExplanation | null = EXPLANATION, reason = LONG) {
    const id = `stop-${issueId}-${store.events().latestSeq()}-${crypto.randomUUID().slice(0, 8)}`;
    const issue = store.getIssue(issueId)!;
    store.beginStageTransition({ id, issueId, fromStage: issue.projectedStage, toStage: issue.projectedStage, kind: "stopped", sourceMutationId: null, detail: { reason, requiredFixes: [], resultStatus: null } });
    store.completeStageTransition(id);
    if (explanation) store.stopExplanations().record(issueId, id, explanation);
    return id;
  }
  const shownJson = async (cli: Awaited<ReturnType<typeof running>>["cli"], ref = "app:1") =>
    JSON.parse((await cli("item", "show", ref, "--json")).out) as { explanation: null | { stopId: string; whatHappened: string; options: Array<{ id: string; label: string; kind: string; recommended: boolean }> }; blocker: string | null };
  const optionId = async (cli: Awaited<ReturnType<typeof running>>["cli"], label: string, ref = "app:1") =>
    (await shownJson(cli, ref)).explanation!.options.find((option) => option.label === label)!.id;

  function web(context: Awaited<ReturnType<typeof running>>, role: "superuser" | "user" = "superuser") {
    const account = { id: role, username: role, role, avatar: "🦊", sessionVersion: 1, passwordHash: "unused" };
    const auth = createWebAuth({ passwordHash: undefined, sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", accountById: () => account, accountByUsername: () => account });
    const session = auth.createSession({ id: role, username: role, role, avatar: "🦊", sessionVersion: 1 })!;
    const handler = createWebHandler(webDependenciesOf(context.service, auth, role));
    const post = (issue: string, action: "choose" | "answer" | "retry", fields: Record<string, string>, options: { csrf?: string | null; cookie?: string | null } = {}) => {
      const csrf = options.csrf === undefined ? session.csrfToken : options.csrf;
      const form = new URLSearchParams(csrf === null ? fields : { csrf, ...fields });
      return handler(new Request(`http://localhost/api/issues/${issue}/${action}`, {
        method: "POST",
        headers: { ...(options.cookie === null ? {} : { cookie: options.cookie ?? session.cookie }), "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
      }));
    };
    return { post, session };
  }
  const messages = (store: ConveyorStore, issueId = "issue-1") => store.listConversationMessages(issueId).map((message) => `${message.actorName}: ${message.message}`).join("\n");

  test("AC-5.1 AC-5.2 AC-6.1 item show prints the five parts, the whole reason and a command for every option", async () => {
    const { store, cli } = await running();
    stop(store, "issue-1");
    store.replaceRelationships("issue-2", null, ["issue-1"]);
    const shown = (await cli("item", "show", "app:1")).out;
    const json = await shownJson(cli);
    // Every option prints its label, the action Conveyor wrote, its cost and its own command together.
    for (const option of (json.explanation as unknown as { options: Array<{ id: string; label: string; action: string; cost: string }> }).options) {
      const block = shown.split("\n").filter((line) => line.includes(option.label) || line.includes(option.action) || line.includes(option.cost) || line.includes(`item choose app:1 ${option.id}`));
      expect(block.join("\n")).toContain(option.action);
      expect(block.join("\n")).toContain(option.cost);
      expect(block.join("\n")).toContain(`conveyor item choose app:1 ${option.id}`);
    }
    expect(shown).toContain("Item 2");
    expect(shown).toContain(EXPLANATION.whoActs);
    expect(shown).toContain(EXPLANATION.holdsUp);
    for (const text of ["What happened", EXPLANATION.whatHappened, "Why", "The Operator says this is likely: The build ran out of memory.", "What it holds up", "Who has to act", "Options", "Run it again", "Try again later", "Pause the item", "Uses another agent run.", "The item waits half an hour.", "recommended", "The limit was hit once."]) {
      expect(shown).toContain(text);
    }
    const ids = [...shown.matchAll(/conveyor item choose app:1 (\S+)/g)].map((match) => match[1]);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(shown).toContain("conveyor item answer app:1 <text>");
    expect(shown).toContain("ENDMARK");
    expect(shown).toContain(LONG);
  });

  test("AC-7.1 AC-7.2 item show --json carries the explanation of a stopped item and null for an active one", async () => {
    const { store, cli, config } = await running();
    stop(store, "issue-1");
    const json = await shownJson(cli);
    expect(json.explanation).toMatchObject({ whatHappened: EXPLANATION.whatHappened });
    expect(json.explanation!.options.map((option) => [option.label, option.kind, option.recommended])).toEqual([["Run it again", "retry-now", true], ["Try again later", "retry-later", false], ["Pause the item", "pause", false]]);
    store.setIssueProjection("issue-2", { stage: "implementation", state: "active", warning: null });
    store.setStageState({ issueId: "issue-2", stageId: "implementation", status: "active", feedbackCycle: 0, configHash: config.hash });
    expect((await shownJson(cli, "app:2")).explanation).toBeNull();
  });

  test("AC-5.2 item show gives a stopped item's wait for the owner apart from its stage time", async () => {
    const { store, cli, config } = await running();
    const stage = store.getIssue("issue-1")!.projectedStage!;
    const id = stop(store, "issue-1");
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    // The stage was entered 2 h 27 m 30 s ago and the item stopped 4 minutes later: the stage's own time is 4 m, the wait 2 h 23 m 30 s.
    store.sqlite().query("UPDATE stage_transitions SET created_at = ?, completed_at = ? WHERE id = ?").run(ago(8610), ago(8610), id);
    store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES ('entered', 'issue-1', NULL, ?, 'completed', ?, ?, 'advance')").run(stage, ago(8850), ago(8850));
    const shown = (await cli("item", "show", "app:1")).out.split("\n");
    expect(shown).toContain("Time in stage: 4m");
    expect(shown).toContain("Waiting for you: 2h 23m");
    const json = JSON.parse((await cli("item", "show", "app:1", "--json")).out) as { waitedSeconds: number | null; stageSeconds: number | null };
    expect(json.waitedSeconds).toBeGreaterThan(8605);
    expect(json.waitedSeconds).toBeLessThan(8615);
    expect(json.stageSeconds).toBeGreaterThan(235);
    expect(json.stageSeconds).toBeLessThan(245);
    store.setIssueProjection("issue-2", { stage: "implementation", state: "active", warning: null });
    store.setStageState({ issueId: "issue-2", stageId: "implementation", status: "active", feedbackCycle: 0, configHash: config.hash });
    expect((await cli("item", "show", "app:2")).out).not.toContain("Waiting for you");
    expect((JSON.parse((await cli("item", "show", "app:2", "--json")).out) as { waitedSeconds: number | null }).waitedSeconds).toBeNull();
  });

  test("AC-8.1 AC-8.2 status shows the whole what-happened sentence, or the fallback sentence", async () => {
    const { store, cli } = await running();
    const long = `${"The builder stopped ".repeat(14)}ENDMARK.`;
    stop(store, "issue-1", { ...EXPLANATION, whatHappened: long });
    stop(store, "issue-2", null);
    const status = (await cli("status")).out;
    expect(status).toContain(long);
    expect(status).not.toContain("ENDMARK…");
    expect(status).not.toContain(LONG.slice(0, 60));
    expect(status).toContain(fallbackSentenceFor("blocked"));
    const parsed = JSON.parse((await cli("status", "--json")).out) as { stopped: Array<{ item: string; whatHappened?: string }> };
    expect(JSON.stringify(parsed)).toContain(long);
  });

  test("AC-24.1 AC-24.2 item show --json carries the action Conveyor wrote, with the delay, whatever the option's label says", async () => {
    const { store, cli } = await running();
    stop(store, "issue-1", {
      ...EXPLANATION,
      options: [
        EXPLANATION.options[0]!,
        { label: "Wait a while", kind: "retry-later", delayMinutes: 90, recommended: false, cost: "Slower." },
        { label: "Close the item", kind: "pause", recommended: false, cost: "Nothing moves." },
      ],
    });
    const json = await shownJson(cli) as unknown as { explanation: { options: Array<{ label: string; action: string; delayMinutes?: number }> } };
    const actions = json.explanation.options.map((option) => option.action);
    expect(new Set(actions).size).toBe(3);
    expect(actions[1]).toContain("90 minutes");
    expect(actions[2]).toContain("Pauses the item");
    expect(actions[2]).not.toContain("Close the item");
  });

  test("AC-31.1 item show says nothing waits for it, with no dependent and with only a closed one", async () => {
    const { store, cli } = await running();
    stop(store, "issue-1");
    expect((await cli("item", "show", "app:1")).out).toContain("Nothing waits");
    store.upsertIssue({ ...store.getIssue("issue-2")!, sourceState: "closed", sourceUpdatedAt: "2026-12-26T00:00:00Z" });
    store.replaceRelationships("issue-2", null, ["issue-1"]);
    const shown = (await cli("item", "show", "app:1")).out;
    expect(shown).toContain("Nothing waits");
    expect(shown).not.toContain("Item 2");
  });

  test("AC-28.1 AC-36.1 item show says the cause is not known for an unknown cause and for the fallback, and points to the technical reason", async () => {
    const { store, cli } = await running();
    stop(store, "issue-1", { ...EXPLANATION, certainty: "unknown", cause: "Perhaps the disk." });
    const unknown = (await cli("item", "show", "app:1")).out;
    expect(unknown).toContain("not known");
    expect(unknown).not.toContain("Perhaps the disk.");
    stop(store, "issue-2", null);
    const fallback = (await cli("item", "show", "app:2")).out;
    expect(fallback).toContain("not known");
    expect(fallback).toContain("technical reason");
  });

  test("AC-33.1 a stop without a recorded explanation shows the fallback with a retry-now and a pause option", async () => {
    const { store, cli } = await running();
    stop(store, "issue-1", null);
    const json = await shownJson(cli);
    expect(json.explanation!.whatHappened).toBe(fallbackSentenceFor("blocked"));
    expect(json.explanation!.options.map((option) => option.kind)).toEqual(["retry-now", "pause"]);
    expect(json.explanation!.options.filter((option) => option.recommended)).toHaveLength(1);
    const shown = (await cli("item", "show", "app:1")).out;
    expect(shown).toContain("Technical reason");
    expect(shown).toContain("ENDMARK");
  });

  test("AC-39.1 AC-39.2 AC-40.1 choosing retry-now is the same retry an item retry makes, and the agent gets the option and the note", async () => {
    const twin = await running();
    stop(twin.store, "issue-1", EXPLANATION);
    const retried = await twin.cli("item", "retry", "app:1", "--note", "Look at it again");
    expect(retried.code).toBe(0);
    const expected = { labels: [...twin.issues[0]!.labels], projection: twin.store.getIssue("issue-1")!.projectedState };

    const { store, cli, issues } = await running();
    stop(store, "issue-1");
    const id = await optionId(cli, "Run it again");
    const chosen = await cli("item", "choose", "app:1", id, "--note", "Use the smaller build");
    expect(chosen.code).toBe(0);
    expect(issues[0]!.labels).toEqual(expected.labels);
    expect(store.getIssue("issue-1")!.projectedState).toBe(expected.projection);
    const conversation = messages(store);
    expect(conversation).toContain("Run it again");
    expect(conversation).toContain("Use the smaller build");
    expect(conversation).toContain("(CLI)");
  });

  test("AC-24.2: choosing an agent's option with `item choose` retries the stage, and the conversation the agent reads names the option, its description and the note", async () => {
    const { store, cli, config } = await running();
    // The stop is journaled by the function the executor uses, with the agent's stop explanation as its facts.
    await applyStageTransition({
      store, source: { replaceConveyorLabels: async () => {} } as never, sourceName: "github", address: "owner/repo", configHash: config.hash, transitionId: "stop-agent",
      issue: store.getIssue("issue-1")!, stages: ["implementation"], labels: config.labels,
      result: {
        kind: "stopped", stageId: "implementation", state: "blocked", reason: "The agent could not go on.", requiredFixes: [], feedbackCycles: 0, result: null,
        facts: { kind: "agent", cause: "The migration needs a decision.", options: [
          { label: "Option D", description: "Drops the old table (D).", recommended: false, recommendedReason: null },
          { label: "Option A", description: "Keeps the old table and adds a view (A).", recommended: true, recommendedReason: "Least risky." },
        ] },
      },
    });
    const shown = (await cli("item", "show", "app:1")).out;
    expect(shown).toContain("The migration needs a decision.");
    expect(shown).toContain("Option A");
    const chosen = await cli("item", "choose", "app:1", await optionId(cli, "Option A"), "--note", "Go on with A");
    expect(chosen.code).toBe(0);
    expect(store.getIssue("issue-1")!.projectedState).toBe("active");
    const conversation = messages(store);
    expect(conversation).toContain('chose "Option A"');
    expect(conversation).toContain("Keeps the old table and adds a view (A).");
    // The agent's next run reads the item's conversation: the choice is a user message in it, with the note after it.
    const delivered = store.listConversationMessages("issue-1").filter((message) => message.actorType === "user");
    expect(delivered.map((message) => message.message).join("\n")).toMatch(/chose "Option A"[\s\S]*Keeps the old table and adds a view \(A\)[\s\S]*Go on with A/);
    expect(conversation).toContain("Go on with A");
    expect(conversation).not.toContain("Drops the old table (D).");
  });

  test("AC-39.1 AC-40.1 in the CI-return setup the dashboard and the CLI choose retry-now with the same result as item retry", async () => {
    const twin = await running({ ciRetryRoute: true });
    await twin.cli("item", "retry", "app:1");
    const expected = { labels: [...twin.issues[0]!.labels], projection: twin.store.getIssue("issue-1")!.projectedState, stage: twin.store.getIssue("issue-1")!.projectedStage };

    const viaCli = await running({ ciRetryRoute: true });
    viaCli.store.stopExplanations().record("issue-1", "repeated-ci-failure", EXPLANATION);
    expect((await viaCli.cli("item", "choose", "app:1", await optionId(viaCli.cli, "Run it again"))).code).toBe(0);

    const viaDashboard = await running({ ciRetryRoute: true });
    viaDashboard.store.stopExplanations().record("issue-1", "repeated-ci-failure", EXPLANATION);
    const id = await optionId(viaDashboard.cli, "Run it again");
    // A successful request with no note at all.
    expect((await web(viaDashboard).post("issue-1", "choose", { optionId: id })).status).toBe(202);

    for (const context of [viaCli, viaDashboard]) {
      expect(context.issues[0]!.labels).toEqual(expected.labels);
      expect(context.store.getIssue("issue-1")).toMatchObject({ projectedState: expected.projection, projectedStage: expected.stage });
      expect(messages(context.store)).toContain("Run it again");
    }
  });

  test("AC-39.3 AC-50.1 the dashboard chooses for a superuser only, needs a session and the token, and refuses a note over 4,000 characters", async () => {
    const context = await running();
    const { store, cli } = context;
    stop(store, "issue-1");
    const id = await optionId(cli, "Run it again");
    const superuser = web(context);
    const reader = web(context, "user");
    expect((await reader.post("issue-1", "choose", { optionId: id })).status).toBe(403);
    expect((await superuser.post("issue-1", "choose", { optionId: id }, { cookie: null })).status).toBe(401);
    expect((await superuser.post("issue-1", "choose", { optionId: id }, { csrf: "wrong" })).status).toBe(403);
    expect((await superuser.post("issue-1", "choose", { optionId: id, note: "x".repeat(4_001) })).status).toBe(400);
    expect((await superuser.post("issue-1", "choose", { note: "no option" })).status).toBe(400);
    expect(messages(store)).not.toContain("Run it again");
    const accepted = await superuser.post("issue-1", "choose", { optionId: id, note: "From the page" });
    expect(accepted.status).toBe(202);
    expect(messages(store)).toContain("From the page");
    expect(messages(store)).toContain("superuser");
  });

  test("AC-40.2 AC-49.1 an option id that is not the current stop's, or a stop that was left, is refused and changes nothing", async () => {
    const context = await running();
    const { store, cli, issues } = context;
    stop(store, "issue-1");
    const stale = await optionId(cli, "Run it again");
    const before = { labels: [...issues[0]!.labels], state: store.getIssue("issue-1")!.projectedState };
    const unknown = await cli("item", "choose", "app:1", "no-such-option");
    expect(unknown.code).not.toBe(0);
    // The item stops again: the earlier stop's option ids no longer apply.
    stop(store, "issue-1");
    const moved = await cli("item", "choose", "app:1", stale);
    expect(moved.code).not.toBe(0);
    expect(moved.err).toContain("moved on");
    const response = await web(context).post("issue-1", "choose", { optionId: stale });
    expect(response.status).toBe(409);
    expect(issues[0]!.labels).toEqual(before.labels);
    expect(store.getIssue("issue-1")!.projectedState).toBe(before.state);
    expect(messages(store)).toBe("");
  });

  test("AC-41.1 AC-42.1 AC-44.1 a retry chosen for later is stored, waits, and runs once the delay has passed", async () => {
    const { store, cli, service, issues } = await running();
    stop(store, "issue-1");
    const id = await optionId(cli, "Try again later");
    const now = Date.now();
    setSystemTime(new Date(now));
    try {
      expect((await cli("item", "choose", "app:1", id, "--note", "After the nightly build")).code).toBe(0);
      expect(store.getIssue("issue-1")!.projectedState).toBe("blocked");
      expect((await shownJson(cli)).explanation).toMatchObject({ retryAt: new Date(now + 30 * 60_000).toISOString() });
      expect(messages(store)).not.toContain("After the nightly build");
      setSystemTime(new Date(now + 29 * 60_000));
      await service.runDueRetries();
      expect(store.getIssue("issue-1")!.projectedState).toBe("blocked");
      setSystemTime(new Date(now + 31 * 60_000));
      await service.runDueRetries();
      expect(issues[0]!.labels).not.toContain("conveyor:blocked");
      expect(store.getIssue("issue-1")!.projectedState).not.toBe("blocked");
      expect(messages(store)).toContain("After the nightly build");
      await service.runDueRetries();
      expect(store.events().read({ type: "item.retryScheduleEnded" })).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });

  test("AC-32.1 AC-32.2 while a retry waits, who-acts says nobody needs to and when Conveyor retries; before it does not", async () => {
    const t0 = new Date("2026-12-26T12:00:00Z");
    setSystemTime(t0);
    try {
      const { store, cli } = await running();
      stop(store, "issue-1");
      const before = (await cli("item", "show", "app:1")).out;
      expect(before).not.toContain("Nobody needs to act");
      expect((await shownJson(cli)).explanation).toMatchObject({ whoActs: "You: pick an option below." });
      await cli("item", "choose", "app:1", await optionId(cli, "Try again later"));
      const retryAt = new Date(t0.getTime() + 30 * 60_000).toISOString();
      const whoActs = ((await shownJson(cli)).explanation as unknown as { whoActs: string }).whoActs;
      expect(whoActs).toContain("Nobody needs to act");
      expect(whoActs).toContain(retryAt);
      const shown = (await cli("item", "show", "app:1")).out;
      expect(shown).toContain("Nobody needs to act");
      expect(shown).toContain(retryAt);
    } finally {
      setSystemTime();
    }
  });

  test("AC-43.1 AC-42.2 a retry chosen for later survives a restart and does nothing when the item was retried by hand before", async () => {
    const first = await running();
    stop(first.store, "issue-1");
    await first.cli("item", "choose", "app:1", await optionId(first.cli, "Try again later"));
    const pending = first.store.sqlite().query("SELECT issue_id FROM item_scheduled_retries").all();
    expect(pending).toHaveLength(1);
    // A second service over the same database: the stored row is what carries the retry.
    const { service: second } = await (async () => {
      const service = new ConveyorService(first.config, first.store, first.github as never, { githubCalls: new CallMeter() });
      service.drain("tests");
      cleanups.push(() => service.close());
      return { service };
    })();
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try {
      await second.runDueRetries();
    } finally {
      setSystemTime();
    }
    expect(first.store.getIssue("issue-1")!.projectedState).not.toBe("blocked");

    const other = await running();
    stop(other.store, "issue-1");
    await other.cli("item", "choose", "app:1", await optionId(other.cli, "Try again later"));
    await other.cli("item", "retry", "app:1");
    const before = other.store.events().read({ type: "item.requeued" }).length;
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try {
      await other.service.runDueRetries();
    } finally {
      setSystemTime();
    }
    expect(other.store.events().read({ type: "item.requeued" }).length).toBe(before);
    expect(other.store.sqlite().query("SELECT issue_id FROM item_scheduled_retries").all()).toHaveLength(0);
  });

  test("AC-46.1 choosing pause pauses the item as item pause does", async () => {
    const twin = await running();
    stop(twin.store, "issue-1");
    await twin.cli("item", "pause", "app:1");
    const expected = [...twin.issues[0]!.labels];
    const { store, cli, issues } = await running();
    stop(store, "issue-1");
    expect((await cli("item", "choose", "app:1", await optionId(cli, "Pause the item"), "--note", "Waiting for the key")).code).toBe(0);
    expect(issues[0]!.labels).toEqual(expected);
    expect(messages(store)).toContain("Waiting for the key");
  });

  test("AC-45.1 AC-45.2 a return option sends the item to the earlier stage, and a stage that is not earlier is never offered", async () => {
    const { store, cli, issues } = await running({ ciRetryRoute: true });
    const explanation: RecordedExplanation = { ...EXPLANATION, options: [
      { label: "Go back to implementation", kind: "return", stage: "implementation", recommended: true, recommendedReason: "The change needs a fix.", cost: "Repeats the implementation." },
      { label: "Run it again", kind: "retry-now", recommended: false, cost: "Repeats the same failure." },
    ] };
    stop(store, "issue-1", explanation);
    const json = await shownJson(cli);
    expect(json.explanation!.options.map((option) => option.label)).toEqual(["Go back to implementation", "Run it again"]);
    expect((await cli("item", "choose", "app:1", json.explanation!.options[0]!.id, "--note", "Fix the lint errors")).code).toBe(0);
    expect(issues[0]!.labels).toContain("conveyor:implementation");
    expect(store.getIssue("issue-1")).toMatchObject({ projectedStage: "implementation" });
    expect(messages(store)).toContain("Fix the lint errors");
  });

  test("AC-47.1 AC-47.2 AC-48.1 AC-48.2 AC-51.1 AC-51.2 an answer in the owner's words retries the stage with those words, and an empty one is a usage error", async () => {
    const context = await running();
    const { store, cli, issues } = context;
    stop(store, "issue-1");
    expect((await cli("item", "answer", "app:1")).code).toBe(EXIT.usage);
    expect((await cli("item", "answer", "app:1", "   ")).code).not.toBe(0);
    expect(messages(store)).toBe("");
    const answered = await cli("item", "answer", "app:1", "Use", "the", "smaller", "build");
    expect(answered.code).toBe(0);
    expect(messages(store)).toContain("Use the smaller build");
    expect(messages(store)).toContain("(CLI): Use the smaller build");
    expect(issues[0]!.labels).not.toContain("conveyor:blocked");

    stop(store, "issue-2", EXPLANATION);
    expect((await web(context).post("issue-2", "answer", { text: "Answer from the page" })).status).toBe(202);
    expect(messages(store, "issue-2")).toContain("Answer from the page");
    expect(messages(store, "issue-2")).toContain("superuser");
    expect((await web(context).post("issue-2", "answer", { text: "" })).status).toBe(400);
  });

  test("AC-44.2 AC-44.3 a retry waiting for its time is dropped when the item is paused", async () => {
    const { store, cli, service } = await running();
    stop(store, "issue-1");
    await cli("item", "choose", "app:1", await optionId(cli, "Try again later"));
    await cli("item", "pause", "app:1");
    const before = store.events().read({ type: "item.requeued" }).length;
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try {
      await service.runDueRetries();
    } finally {
      setSystemTime();
    }
    expect(store.events().read({ type: "item.requeued" }).length).toBe(before);
    expect(store.sqlite().query("SELECT issue_id FROM item_scheduled_retries").all()).toHaveLength(0);
  });

  test("a stop that came from the source's labels, with no journaled transition, shows the fallback explanation", async () => {
    const { cli, store } = await running();
    expect(store.currentStopId("issue-1")).toStartWith("source:issue-1:");
    const explanation = (await shownJson(cli)).explanation as unknown as { source: string; options: Array<{ kind: string; recommended: boolean }> };
    expect(explanation.source).toBe("fallback");
    expect(explanation.options.map((option) => option.kind)).toEqual(["retry-now", "pause"]);
    expect(explanation.options[0]!.recommended).toBe(true);
  });

  test("an option id of the fallback is refused once an explanation was recorded for the stop", async () => {
    const context = await running();
    const { store, cli, issues } = context;
    const stopId = stop(store, "issue-1", null);
    const fallbackPause = await optionId(cli, "Pause");
    store.stopExplanations().record("issue-1", stopId, { ...EXPLANATION, options: [
      { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "Once is rarely a pattern.", cost: "Uses another run." },
      { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves." },
      { label: "Run it again later", kind: "retry-later", delayMinutes: 30, recommended: false, cost: "It waits." },
    ] });
    const labels = [...issues[0]!.labels];
    const refused = await cli("item", "choose", "app:1", fallbackPause);
    expect(refused.code).not.toBe(0);
    expect((await web(context).post("issue-1", "choose", { optionId: fallbackPause })).status).toBe(409);
    expect(issues[0]!.labels).toEqual(labels);
    expect(store.stopExplanations().pendingRetry("issue-1", stopId)).toBeNull();
  });

  test("a note of exactly 4000 characters is carried out, also when the retry waits for later; one more is refused", async () => {
    const context = await running();
    const { store, cli, service } = context;
    stop(store, "issue-1");
    const note = "n".repeat(4_000);
    const later = await optionId(cli, "Try again later");
    expect((await web(context).post("issue-1", "choose", { optionId: later, note: `${note}x` })).status).toBe(400);
    expect((await web(context).post("issue-1", "choose", { optionId: later, note })).status).toBe(202);
    expect(store.stopExplanations().nextRunAt()).not.toBeNull();
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try { await service.runDueRetries(); } finally { setSystemTime(); }
    expect(store.getIssue("issue-1")!.projectedState).not.toBe("blocked");
    expect(messages(store)).toContain(note);
  });

  test("a retry chosen for a time further away than the timer limit waits for that time and then runs, with no delay beyond the limit", async () => {
    const { store, service } = await running();
    const stopId = stop(store, "issue-1");
    const MAX_DELAY_MS = 2_147_483_647;
    const start = Date.parse("2030-01-01T00:00:00.000Z");
    const due = start + MAX_DELAY_MS + 1_000;
    jest.useFakeTimers();
    setSystemTime(new Date(start));
    const recording = recordTimerDelays();
    try {
      store.stopExplanations().schedule({ issueId: "issue-1", stopId, note: "Much later", actor: "superuser", runAt: new Date(due).toISOString() });
      await service.runDueRetries();
      jest.advanceTimersByTime(MAX_DELAY_MS);
      await afterReactions();
      jest.advanceTimersByTime(1_000 - 1);
      await afterReactions();
      expect(store.stopExplanations().nextRunAt()).toBe(new Date(due).toISOString());
      expect(store.getIssue("issue-1")!.projectedState).toBe("blocked");
      expect(Math.max(...recording.delays)).toBeLessThanOrEqual(MAX_DELAY_MS);
      jest.advanceTimersByTime(1 + 50);
      jest.useRealTimers();
      await until(() => store.stopExplanations().nextRunAt() === null);
      expect(store.getIssue("issue-1")!.projectedState).not.toBe("blocked");
    } finally {
      recording.restore();
      jest.useRealTimers();
      setSystemTime();
    }
  });

  test("retry now follows the stopped CI gate's handoff and says so; answering in own words retries the gate itself", async () => {
    const choose = await running({ ciRetryRoute: true });
    expect(((await shownJson(choose.cli)).explanation as unknown as { options: Array<{ action: string }> }).options[0]!.action).toContain("implementation");
    const id = await optionId(choose.cli, "Retry now");
    expect((await web(choose).post("issue-1", "choose", { optionId: id })).status).toBe(202);
    expect(choose.store.getIssue("issue-1")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });

    const answer = await running({ ciRetryRoute: true });
    expect((await answer.cli("item", "answer", "app:1", "Look at the gate again")).code).toBe(0);
    expect(answer.store.getIssue("issue-1")).toMatchObject({ projectedStage: "ci-gate", projectedState: "active" });
  });

  test("a retry chosen for later is kept and tried again when the source cannot be reached at its time", async () => {
    const { store, cli, service, github } = await running();
    stop(store, "issue-1");
    await cli("item", "choose", "app:1", await optionId(cli, "Try again later"));
    const source = github as unknown as { getIssue: (...args: unknown[]) => Promise<unknown> };
    const original = source.getIssue;
    source.getIssue = async () => { throw new Error("the source timed out"); };
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try {
      await service.runDueRetries();
      expect(store.stopExplanations().nextRunAt()).not.toBeNull();
      expect(store.getIssue("issue-1")!.projectedState).toBe("blocked");
      source.getIssue = original;
      setSystemTime(new Date(Date.now() + 6 * 60_000));
      await service.runDueRetries();
      expect(store.getIssue("issue-1")!.projectedState).not.toBe("blocked");
      expect(store.stopExplanations().nextRunAt()).toBeNull();
    } finally {
      source.getIssue = original;
      setSystemTime();
    }
  });


  test("AC-49.1 AC-44.2 a stale choice keeps a pending retry untouched, an older retry does not touch a later stop, and an active item has moved on", async () => {
    const context = await running();
    const { store, cli, issues, service } = context;
    stop(store, "issue-1");
    const later = await optionId(cli, "Try again later");
    const run = await optionId(cli, "Run it again");
    await cli("item", "choose", "app:1", later);
    const scheduled = store.stopExplanations().nextRunAt();
    // A choice of another stop's option is refused and leaves the pending retry in place.
    stop(store, "issue-2");
    const other = await cli("item", "choose", "app:2", run);
    expect(other.code).not.toBe(0);
    expect(store.stopExplanations().nextRunAt()).toBe(scheduled);
    expect(store.sqlite().query("SELECT COUNT(*) AS n FROM item_scheduled_retries").get()).toEqual({ n: 1 });
    // The item stops again, in the same stage and state, before the delay passes: the older retry must not act on it.
    const second = stop(store, "issue-1");
    const labels = [...issues[0]!.labels];
    const written = store.listConversationMessages("issue-1").length;
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try { await service.runDueRetries(); } finally { setSystemTime(); }
    expect(store.currentStopId("issue-1")).toBe(second);
    expect(store.getIssue("issue-1")!.projectedState).toBe("blocked");
    expect(issues[0]!.labels).toEqual(labels);
    expect(store.listConversationMessages("issue-1")).toHaveLength(written);
    expect(store.stopExplanations().nextRunAt()).toBeNull();
    // An item that is no longer stopped has moved on.
    store.setIssueProjection("issue-1", { stage: "implementation", state: "active", warning: null });
    const active = await cli("item", "choose", "app:1", run);
    expect(active.err).toContain("moved on");
    expect((await web(context).post("issue-1", "choose", { optionId: run })).status).toBe(409);
  });

  test("AC-50.1 the answer endpoint has the same permission, session and token rules as the choose endpoint", async () => {
    const context = await running();
    const { store } = context;
    stop(store, "issue-1");
    const superuser = web(context);
    const reader = web(context, "user");
    const before = store.listConversationMessages("issue-1").length;
    expect((await reader.post("issue-1", "answer", { text: "Try it" })).status).toBe(403);
    expect((await superuser.post("issue-1", "answer", { text: "Try it" }, { cookie: null })).status).toBe(401);
    expect((await superuser.post("issue-1", "answer", { text: "Try it" }, { csrf: "wrong" })).status).toBe(403);
    expect((await superuser.post("issue-1", "answer", { text: "x".repeat(4_001) })).status).toBe(400);
    expect(store.getIssue("issue-1")!.projectedState).toBe("blocked");
    expect(store.listConversationMessages("issue-1")).toHaveLength(before);
    expect((await superuser.post("issue-1", "answer", { text: "Try it" })).status).toBe(202);
  });

  test("AC-51.1 AC-46.1 a choice is one message naming who chose which option, and a pause choice does what item pause does and nothing more", async () => {
    const context = await running();
    const { store, cli, issues } = context;
    stop(store, "issue-1");
    stop(store, "issue-2");
    const twin = await running();
    stop(twin.store, "issue-1");
    expect((await twin.cli("item", "pause", "app:1")).code).toBe(0);

    const stopLabels = [...issues[0]!.labels];
    expect((await cli("item", "choose", "app:1", await optionId(cli, "Pause the item"))).code).toBe(0);
    const row = store.listConversationMessages("issue-1").find((message) => message.message.includes("chose"))!;
    expect(row.actorName).toMatch(/ \(CLI\)$/);
    expect(row.message).toContain('chose "Pause the item"');
    expect(issues[0]!.labels).toEqual(twin.issues[0]!.labels);
    expect(issues[0]!.labels).toContain("conveyor:paused");
    expect(issues[0]!.labels.filter((label) => !label.endsWith(":paused"))).toEqual(stopLabels);
    expect(store.getIssue("issue-1")).toMatchObject({ projectedStage: "implementation", projectedState: twin.store.getIssue("issue-1")!.projectedState, sourceState: "open" });
    expect(store.listConversationMessages("issue-1").some((message) => message.message.startsWith("Paused by"))).toBe(true);
    expect(store.listStageTransitions("issue-1").some((transition) => transition.kind === "stopped")).toBe(true);

    const id = await optionId(cli, "Pause the item", "app:2");
    expect((await web(context).post("issue-2", "choose", { optionId: id })).status).toBe(202);
    const chosen = store.listConversationMessages("issue-2").find((message) => message.message.includes("chose"))!;
    expect(chosen.actorName).toBe("superuser");
    expect(chosen.message).toContain('chose "Pause the item"');
    expect(context.issues[1]!.labels).toContain("conveyor:paused");
    expect(context.issues[1]!.state).toBe("open");
  });

});

function fallbackSentenceFor(state: Parameters<typeof fallbackSentence>[0]): string {
  return fallbackSentence(state);
}

describe("conveyor gate try", () => {
  test("gate try runs one gate on a real item without moving it", async () => {
    const home = await shortTemporaryDirectory("conveyor-gate-try-", { socketPath: "run/control.sock" });
    directories.push(home);
    await mkdir(path.join(home, "scripts"), { recursive: true });
    await writeFile(path.join(home, "scripts/todos.js"), [
      "export function finished({ todos }, { maxOpen }) {",
      "  const open = todos.filter((todo) => todo.status !== 'done');",
      "  return { pass: open.length === 0, message: `Finish these todos (limit ${maxOpen}): ${open.map((todo) => todo.text).join(', ')}` };",
      "}",
      "export function boom() { throw new Error('gate exploded'); }",
    ].join("\n"));
    const entry = (id: string, gate: string, withValue: object) => ({ id, task: "gate.function", gate, kind: "check", with: withValue, onFail: null });
    const plans = [{ repositoryId: "app", stages: [{ id: "implementation", skipped: false, actions: [], exitGate: [entry("todos", "todos.js#finished", { maxOpen: 7 }), entry("boom", "todos.js#boom", {})] }] }];
    const engines = await fakeEngines(cleanups);
    // The runner in the container answers for the function the payload names.
    const answer = (value: unknown) => `printf '%s' '${JSON.stringify({ ok: true, returned: { value } })}'`;
    await engines.behave([
      `input=$(cat "${engines.dir}/stdin-$count")`,
      "case \"$input\" in",
      `  *'"fn":"boom"'*) printf '%s' '${JSON.stringify({ ok: false, error: "gate exploded" })}' ;;`,
      `  *) ${answer({ pass: false, message: "Finish these todos (limit 7): write tests, push" })} ;;`,
      "esac",
      "",
    ].join("\n"));
    const { store, cli, issues, config } = await running({ gates: new GateRuntime({ roots: [path.join(home, "scripts")], timeoutMs: 5_000, runtime: { engine: "podman" }, image: { reference: IMAGE, pull: "missing" } }) });
    (config.plans as unknown[]).push(...plans);
    store.todos().set("issue-1", [{ id: "a", text: "write tests", status: "pending" }, { id: "b", text: "push", status: "pending" }], null, "2026-10-01T00:00:00Z");
    const snapshot = () => JSON.stringify([store.getIssue("issue-1"), store.executions().getCursor("issue-1"), store.listStageTransitions("issue-1"), store.gateEvaluations().list("issue-1"), issues[0]!.labels, store.todos().get("issue-1")]);
    const before = snapshot();

    const failed = await cli("gate", "try", "app:1", "implementation", "todos", "--json");
    expect(failed.code).toBe(EXIT.failure);
    expect(JSON.parse(failed.out)).toMatchObject({ kind: "failed", message: "Finish these todos (limit 7): write tests, push" });
    const unknown = await cli("gate", "try", "app:1", "implementation", "nope");
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err).toContain('no function gate "nope"');
    const errored = await cli("gate", "try", "app:1", "implementation", "boom", "--json");
    expect(errored.code).toBe(EXIT.config);
    expect(JSON.parse(errored.out)).toMatchObject({ kind: "error" });
    expect(JSON.parse(errored.out).message).toContain("gate exploded");
    expect(snapshot()).toBe(before);
  });
});
