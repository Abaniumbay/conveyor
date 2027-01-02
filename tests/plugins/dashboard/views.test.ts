import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../../src/app/service";
import { createWebAuth, hashPassword } from "../../../src/web/auth";
import { renderDashboard } from "../../support/render-dashboard";
import { configSchema } from "../../../src/config/schema";
import { createWebHandler } from "../../../src/web/server";
import { WORKER_PROTOCOL_VERSION } from "../../../src/worker/protocol";
import type { RuntimeIssueContext, ScopedMcpFactory } from "../../../src/app/runtime";
import type { ConveyorConfig } from "../../../src/config/load";
import { ConveyorStore } from "../../../src/db/store";
import { createDashboard } from "../../../src/plugins/dashboard";
import { DashboardFeed } from "../../../src/plugins/dashboard/feed";
import { DASHBOARD_SNAPSHOT_SELECTION } from "../../../src/plugins/dashboard/views";
import { applyDashboardPatch, normalizeDashboard } from "../../../src/web/model";
import { ReviewFindings } from "../../../src/db/review-findings";
import { stageTimes } from "../../../src/web/stage-time";
import { ItemTodos } from "../../../src/db/todos";
import { createTaskRegistry } from "../../../src/tasks/catalogue";
import { runTask } from "../../../src/tasks/contract";
import { dispatchTool } from "../../../src/tasks/dispatch";
import { ConsoleSink, type LogRecord, log } from "../../../src/log/logger";
import { parseManagedSections } from "../../../src/source/managed-sections";
import { dashboardOf, dashboardViews, webDependenciesOf } from "../../support/dashboard";
import { pluginContext, PluginRegistry } from "../../../src/core/plugins";
import { PLUGINS } from "../../../src/plugins";
import { until as waitUntil, advance, advanceUntil, afterReactions } from "../../support/wait";
import type { SystemStatusViewModel } from "../../../src/web/types";

const temporaryDirectories: string[] = [];

/** The shipped harnesses, which report each runner's quota, as `conveyor serve` registers them. */
const shippedHarnesses = (config: ConveyorConfig) =>
  new PluginRegistry(PLUGINS.filter((plugin) => plugin.role === "harness"), pluginContext(config)).harnesses();

afterEach(async () => {
  jest.useRealTimers();
  log.configure({ sinks: [new ConsoleSink()] });
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

function dashboardResumeConfig(root: string): ConveyorConfig {
  return {
    ...configSchema.parse({
      settings: {
        database: path.join(root, "conveyor.sqlite"),
        logs: path.join(root, "logs"),
        workspaces: path.join(root, "workspaces"),
        artifacts: path.join(root, "artifacts"),
      },
      web: {},
      sources: {
        github: { type: "github" },
      },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: {
          blocked: "conveyor:blocked",
        },
        metadata: {
          closable: "conveyor:closable",
          orderTemplate: "conveyor:order:{number}",
        },
      },
      pipelines: {
        default: {
          successStatuses: ["done"],
          failureStatuses: ["blocked"],
          stages: [
            {
              id: "refinement",
              name: "Refinement",
              run: { agent: "implementer" },
              concurrency: 1,
            },
          ],
        },
      },
      repositories: {
        repo: {
          source: "github",
          address: "owner/my-app",
          folder: root,
          pipeline: "default",
        },
      },
      agents: {},
    }),
    hash: "config-hash",
    root,
    plans: [],
  } satisfies ConveyorConfig;
}

/** The Needs you entry of an item, as the header's menu shows it. */
function needsYouEntry(html: string, number: number): string {
  const menu = html.slice(html.indexOf('class="needs-you-menu'), html.indexOf("</details>", html.indexOf('class="needs-you-menu')));
  const at = menu.indexOf(`data-number="${number}"`);
  return at < 0 ? "" : menu.slice(menu.lastIndexOf("<li", at), menu.indexOf("</li>", at));
}

describe("the Operator's decisions on the dashboard", () => {
  async function decisionWorld() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-decisions-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const number of [1, 2, 3]) {
      store.upsertIssue({ id: `item-${number}`, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: `Item ${number}`, body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-09-29T00:00:00Z" });
      store.setIssueProjection(`item-${number}`, { stage: "implementation", state: "active", warning: null });
      store.activateEnrollment(`item-${number}`);
    }
    const service = new ConveyorService(config, store, {} as never);
    return { store, service };
  }

  test("lists the Operator's answers and approvals newest first, not a person's answer, with whether each can still be changed", async () => {
    const { store, service } = await decisionWorld();
    try {
      expect(dashboardViews(service).dashboard("csrf").steering.decisions).toEqual([]);
      const question = store.openQuestion({ issueId: "item-1", runId: null, prompt: "Which track?", reason: "r", options: ["stable", "beta"] });
      const decisions = store.operatorDecisions();
      decisions.record({ key: "answer:1", issueId: "item-1", kind: "answer", ref: question.id, stageId: "implementation", subject: "Which track?", choice: "beta", reason: "The plan names <b>beta</b>", createdAt: "2026-10-01T00:00:00Z" });
      decisions.record({ key: "approval:1", issueId: "item-2", kind: "approval", ref: "protectedPaths", stageId: "review", subject: "Protected paths gate", choice: "approved head abc123", reason: "A patch bump", headSha: "abc123", stageEpoch: 1, attempt: 1, createdAt: "2026-10-01T00:01:00Z" });
      const person = store.openQuestion({ issueId: "item-3", runId: null, prompt: "Person's question", reason: "r", options: ["a", "b"] });
      store.answerQuestion(person.id, "person", "a");
      store.upsertPullRequest({ issueId: "item-2", id: "pr-2", number: 2, url: "https://example.com/pull/2", state: "merged", mergedAt: "2026-10-02T00:00:00Z" });
      const list = dashboardViews(service).dashboard("csrf").steering.decisions!;
      expect(list.map((entry) => entry.kind)).toEqual(["approval", "answer"]);
      expect(list[0]).toMatchObject({ issueNumber: 2, subject: "Protected paths gate", choice: "approved head abc123", reason: "A patch bump", changeable: false });
      expect(list[1]).toMatchObject({ issueNumber: 1, subject: "Which track?", choice: "beta", reason: "The plan names <b>beta</b>", options: ["stable", "beta"], changeable: true });
      expect(JSON.stringify(list)).not.toContain("Person's question");
    } finally { await service.close(); }
  });

  test("carries a question's handover to its card as category and recommendation", async () => {
    const { store, service } = await decisionWorld();
    try {
      const question = store.openQuestion({ issueId: "item-1", runId: null, prompt: "Drop the table?", reason: "r", options: ["drop-table", "keep-table"] });
      expect(dashboardViews(service).dashboard("csrf").questions[0]!.handover).toBeUndefined();
      store.operatorDecisions().recordHandover({ issueId: "item-1", questionId: question.id, category: "deleting data", recommended: "keep-table", reason: "Rows would be lost", createdAt: "2026-10-01T00:00:00Z" });
      expect(dashboardViews(service).dashboard("csrf").questions[0]!.handover).toEqual({ category: "deleting data", recommended: "keep-table", reason: "Rows would be lost" });
    } finally { await service.close(); }
  });
});

describe("ConveyorService dashboard", () => {
  test("exposes an ordinary drain and a typed upgrade target, then clears them when admission resumes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-drain-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      runners: {}, sources: {}, repositories: {}, agents: {}, pipelines: {},
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable" } },
    } as unknown as ConveyorConfig;
    const service = new ConveyorService(config, store, {} as never);
    try {
      expect(dashboardViews(service).dashboard("csrf").draining).toBeNull();

      service.drain("operator requested <em>maintenance</em>");
      expect(dashboardViews(service).dashboard("csrf").draining).toEqual({
        reason: "operator requested <em>maintenance</em>",
        upgrade: null,
      });

      service.resumeAdmission();
      expect(dashboardViews(service).dashboard("csrf").draining).toBeNull();

      service.drain("upgrade to 9.9.9", { targetVersion: "9.9.9", releaseTag: "v9.9.9" });
      expect(dashboardViews(service).dashboard("csrf").draining).toEqual({
        reason: "upgrade to 9.9.9",
        upgrade: {
          version: "9.9.9",
          releaseUrl: "https://github.com/Abaniumbay/conveyor/releases/tag/v9.9.9",
        },
      });
    } finally {
      store.close();
    }
  });

  test("serves health and login while the dashboard quota is read cold and again after its cache expired", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-quota-http-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      runners: { codex: { type: "codex" } },
      sources: { github: { type: "github" } },
      repositories: {}, agents: {}, pipelines: {},
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable" } },
    } as unknown as ConveyorConfig;
    const service = new ConveyorService(config, store, {} as never, { harnesses: shippedHarnesses(config) });
    const auth = createWebAuth({
      username: "operator",
      passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }),
      sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
      secureCookies: false,
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createWebHandler(webDependenciesOf(service, auth, "operator")) });
    const sessions = path.join(root, "codex", "sessions");
    await mkdir(sessions, { recursive: true });
    const quotaFile = path.join(sessions, "newest.jsonl");
    const reportedAt = new Date();
    /** The newest session record, reporting `used` percent of the weekly window used. */
    const report = async (used: number) => {
      await writeFile(quotaFile, JSON.stringify({ timestamp: reportedAt.toISOString(), payload: { type: "token_count", rate_limits: {
        primary: { used_percent: used, window_minutes: 10080, resets_at: Math.floor(reportedAt.getTime() / 1000) + 7 * 24 * 60 * 60 },
        secondary: { used_percent: 20, window_minutes: 300, resets_at: Math.floor(reportedAt.getTime() / 1000) + 5 * 60 * 60 },
      } } }) + "\n");
      await utimes(quotaFile, reportedAt, reportedAt);
    };
    await report(1);
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(root, "codex");
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const loggedIn = await fetch(`${baseUrl}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username: "operator", password: "correct horse" }),
      });
      const cookie = loggedIn.headers.get("set-cookie")!.split(";")[0]!;
      let now = Date.now();
      const dateNow = spyOn(Date, "now").mockImplementation(() => now);
      try {
        /** The weekly remaining capacity the dashboard model reports now. */
        const weeklyRemaining = () => Object.values(dashboardViews(service).dashboard("csrf").harnessUsage[0]!.windows).map((window) => window.remaining);
        const checkHealthAndLogin = async () => {
          const [health, login] = await Promise.all([fetch(`${baseUrl}/health/live`), fetch(`${baseUrl}/login`)]);
          expect(health.status).toBe(200);
          expect(login.status).toBe(200);
        };
        // Cold: the first read scans the sessions; the snapshot, health and login are asked together.
        const [dashboardResponse, healthResponse, loginResponse] = await Promise.all([
          fetch(`${baseUrl}/api/v1/snapshot`, { headers: { cookie } }), fetch(`${baseUrl}/health/live`), fetch(`${baseUrl}/login`),
        ]);
        expect(dashboardResponse.status).toBe(200);
        const snapshot = await dashboardResponse.json() as { model: { system: { harnessUsage: Array<{ windows: Record<string, { remaining: number }> }> } } };
        expect(Object.values(snapshot.model.system.harnessUsage[0]!.windows).map((window) => window.remaining)).toContain(99);
        expect(healthResponse.status).toBe(200);
        expect(loginResponse.status).toBe(200);
        // Inside the cache window: the session record changed, and the cached read is still served (a reader that scans on every call fails here).
        await report(50);
        expect(weeklyRemaining()).toContain(99);
        await checkHealthAndLogin();
        // Expired: the next read scans again and sees the new record (a cache that never refreshes fails here).
        now += 30_001;
        expect(weeklyRemaining()).toContain(50);
        expect(weeklyRemaining()).not.toContain(99);
        await checkHealthAndLogin();
      } finally {
        dateNow.mockRestore();
      }
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      server.stop(true);
      store.close();
    }
  });

  test("retries stopped issues at their current stage, retaining labels and recording only supplied feedback after source success", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-retry-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", "needs-intervention": "conveyor:needs-intervention" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }, { id: "review", run: { type: "agent", agent: "reviewer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }, { id: "deploy", run: { type: "agent", agent: "deployer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const issues = ["with-note", "without-note", "failed", "stale", "error", "intervention", "closed-merged"].map((id, index) => ({
      id, number: index + 1, url: `https://github.com/owner/repo/issues/${index + 1}`, title: id,
      body: "keep this body", state: id === "closed-merged" ? "closed" as const : "open" as const, stateReason: null,
      labels: ["conveyor", id === "closed-merged" ? "conveyor:deploy" : "conveyor:implementation", `conveyor:${id === "error" ? "error" : id === "intervention" ? "needs-intervention" : "blocked"}`, "conveyor:order:7", "area:web", "priority:high"],
      updatedAt: "2026-10-01T00:00:00Z",
    }));
    const blocker = { id: "blocker", number: 8, url: "https://github.com/owner/repo/issues/8", title: "Blocker", body: "", state: "open" as const, stateReason: null, labels: [], updatedAt: "2026-10-01T00:00:00Z" };
    for (const issue of issues) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: issue.url, title: issue.title, body: issue.body, sourceState: issue.state, sourceStateReason: null, labels: issue.labels, sourceUpdatedAt: issue.updatedAt });
      store.setQueueRank(issue.id, issue.number);
      const stoppedState = issue.id === "error" ? "error" : issue.id === "intervention" ? "needs-intervention" : "blocked";
      const stageId = issue.id === "closed-merged" ? "deploy" : "implementation";
      store.setIssueProjection(issue.id, { stage: stageId, state: stoppedState, warning: null });
      store.setStageState({ issueId: issue.id, stageId, status: stoppedState, feedbackCycle: 2, configHash: config.hash });
    }
    store.upsertIssue({ id: blocker.id, repositoryId: "repo", sourceNumber: blocker.number, sourceUrl: blocker.url, title: blocker.title, body: blocker.body, sourceState: blocker.state, sourceStateReason: null, labels: blocker.labels, sourceUpdatedAt: blocker.updatedAt });
    store.setIssueProjection(blocker.id, { stage: null, state: "unlisted", warning: null });
    for (const issue of issues) store.replaceRelationships(issue.id, null, ["blocker"]);
    store.activateEnrollment("closed-merged");
    store.upsertPullRequest({ issueId: "closed-merged", id: "merged-pr", number: 100, url: "https://github.com/owner/repo/pull/100", state: "merged", mergedAt: "2026-10-01T00:00:00Z" });
    const enrollment = store.activateEnrollment("with-note");
    store.recordWorkspace({ id: "existing-worktree", enrollmentId: enrollment.id, path: path.join(root, "existing-worktree"), branch: "conveyor/1-r1-feature", status: "active" });
    store.createRun({ id: "prior-run", issueId: "with-note", stageId: "implementation", attempt: 1, kind: "producer", status: "completed", configHash: config.hash, startedAt: "2026-09-30T00:00:00Z" });
    const execution = store.executions();
    execution.recordCiGateObservation({
      issueId: "with-note", stage: "implementation", expectedEpoch: execution.stageEpoch("with-note"),
      taskKey: "before-retry", headSha: "old-head", outcome: "failed", fingerprint: "old-fingerprint",
      checkNames: ["Tests"], evidence: ["old evidence"], changeUrl: "https://ci/old",
    });
    const replacements: string[][] = [];
    const github = {
      async getIssue(_address: string, number: number) {
        const issue = issues.find((candidate) => candidate.number === number)!;
        return number === 4 ? { ...issue, state: "closed" as const } : issue;
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        if (number === 3) throw new Error("source label update failed");
        replacements.push([...labels]);
        const issue = issues.find((candidate) => candidate.number === number)!;
        issue.labels = [...labels, ...issue.labels.filter((label) => !label.startsWith("conveyor:") && label !== "conveyor")];
      },
      async listIssues() { return [...issues, blocker]; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues() { return []; }, async listDependencies(_address: string, number: number) { return number <= 7 ? [blocker] : []; },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);
    const before = dashboardViews(service).dashboard("csrf");
    const closedCard = [...before.stages.flatMap((stage) => stage.issues), ...before.attention.issues].find((issue) => issue.id === "closed-merged");
    expect(closedCard?.retryable).toBe(true);
    await expect(service.retryIssue("with-note", "Android run passed", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    expect(execution.recordCiGateObservation({
      issueId: "with-note", stage: "implementation", expectedEpoch: execution.stageEpoch("with-note"),
      taskKey: "after-retry", headSha: "new-head", outcome: "failed", fingerprint: "old-fingerprint",
      checkNames: ["Tests"], evidence: ["new evidence"], changeUrl: "https://ci/new",
    }).previous).toBeNull();
    await expect(service.retryIssue("without-note", "", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    await expect(service.retryIssue("failed", "do not record this", "operator")).rejects.toThrow("source label update failed");
    await expect(service.retryIssue("stale", "do not record this either", "operator")).rejects.toThrow("inconsistent; refresh before retrying");
    await expect(service.retryIssue("error", "runner recovered", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    await expect(service.retryIssue("intervention", "approval is ready", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    await expect(service.retryIssue("closed-merged", "checkout cleaned", "operator")).resolves.toMatchObject({ status: "queued", stageId: "deploy" });
    expect(store.getIssue("closed-merged")).toMatchObject({ sourceState: "closed", projectedState: "active", projectedStage: "deploy" });
    expect(store.getCurrentPullRequest("closed-merged")?.id).toBe("merged-pr");
    expect(store.listConversationMessages("closed-merged").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["checkout cleaned"]);
    expect(replacements).toEqual([
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:deploy", "conveyor:order:7"],
    ]);
    expect(issues[0]!.labels).toContain("priority:high");
    expect(issues[0]!.labels).toContain("area:web");
    expect(store.getIssue("with-note")).toMatchObject({ projectedState: "active", projectedStage: "implementation", body: "keep this body" });
    expect(store.listConversationMessages("with-note").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["Android run passed"]);
    expect(store.listConversationMessages("without-note").filter((message) => message.actorType === "user")).toEqual([]);
    expect(store.getStageState("with-note")).toMatchObject({ stageId: "implementation", status: "ready", feedbackCycle: 0 });
    expect(store.getActiveWorkspace("with-note")).toMatchObject({ id: "existing-worktree", path: path.join(root, "existing-worktree"), branch: "conveyor/1-r1-feature" });
    expect(store.listIssueRuns("with-note").map((run) => run.id)).toContain("prior-run");
    expect(store.getIssue("failed")).toMatchObject({ projectedState: "blocked", labels: expect.arrayContaining(["conveyor:blocked"]) });
    expect(store.listConversationMessages("failed").filter((message) => message.actorType === "user")).toEqual([]);
    expect(store.listConversationMessages("stale").filter((message) => message.actorType === "user")).toEqual([]);
    expect(store.listConversationMessages("error").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["runner recovered"]);
    expect(store.listConversationMessages("intervention").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["approval is ready"]);
    store.close();
  });

  test("marks only eligible stopped dashboard issues retryable and rejects invalid or stale retries without side effects", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-retry-boundaries-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", "needs-intervention": "conveyor:needs-intervention", "needs-input": "conveyor:needs-input", rejected: "conveyor:rejected" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "review"].map((id) => ({ id, run: { type: "agent", agent: id === "refinement" ? "refiner" : "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] })) } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: { refiner: { tasks: ["item.createChild"] } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });

    const cases = [
      ["blocked", "blocked", true],
      ["error", "error", true],
      ["intervention", "needs-intervention", true],
      ["active", "active", true],
      ["needs-input", "needs-input", true],
      ["rejected", "rejected", true],
      ["closed", "blocked", true],
      ["unenrolled", "blocked", false],
      ["running", "blocked", true],
      ["rollup", "blocked", true],
      ["refinement-rollup", "blocked", true],
      ["review-rollup", "error", true],
      ["intervention-rollup", "needs-intervention", true],
      ["unlisted", "unlisted", true],
      ["stale-state", "blocked", true],
      ["stale-stage", "blocked", true],
    ] as const;
    const liveIssues = new Map<number, { id: string; number: number; url: string; title: string; body: string; state: "open" | "closed"; stateReason: string | null; labels: string[]; updatedAt: string }>();
    for (const [index, [id, projectedState, enrolled]] of cases.entries()) {
      const number = index + 1;
      const stop = ["blocked", "error", "needs-intervention"].includes(projectedState) ? projectedState : "blocked";
      const stage = id === "review-rollup" ? "review" : id === "refinement-rollup" ? "refinement" : "implementation";
      const labels = [...(enrolled ? ["conveyor"] : []), `conveyor:${stage}`, `conveyor:${stop}`];
      if (id === "rollup") labels.push("conveyor:order:7", "team:keep");
      const sourceIssue = {
        id, number, url: `https://github.com/owner/repo/issues/${number}`, title: id, body: "",
        state: id === "closed" ? "closed" as const : "open" as const, stateReason: null, labels, updatedAt: "2026-10-01T00:00:00Z",
      };
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: sourceIssue.url, title: id, body: "", sourceState: sourceIssue.state, sourceStateReason: null, labels, sourceUpdatedAt: sourceIssue.updatedAt });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: id === "unlisted" ? null : stage, state: projectedState, warning: null });
      store.setStageState({ issueId: id, stageId: stage, status: projectedState, feedbackCycle: 0, configHash: config.hash });
      const liveLabels = id === "active" || id === "stale-state"
        ? ["conveyor", "conveyor:implementation"]
        : id === "stale-stage"
          ? ["conveyor", "conveyor:review", "conveyor:blocked"]
          : labels;
      liveIssues.set(number, { ...sourceIssue, labels: liveLabels });
    }
    const child = {
      id: "rollup-child", number: 20, url: "https://github.com/owner/repo/issues/20", title: "child", body: "", state: "open" as const, stateReason: null,
      labels: ["conveyor", "conveyor:implementation"], updatedAt: "2026-10-01T00:00:00Z",
    };
    store.upsertIssue({ id: child.id, repositoryId: "repo", sourceNumber: child.number, sourceUrl: child.url, title: child.title, body: child.body, sourceState: child.state, sourceStateReason: null, labels: child.labels, sourceUpdatedAt: child.updatedAt });
    store.setIssueProjection(child.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(child.id, { parentId: "rollup", siblingOrder: null }, []);
    const reviewChild = { ...child, id: "review-rollup-child", number: 21, url: "https://github.com/owner/repo/issues/21", title: "review child" };
    store.upsertIssue({ id: reviewChild.id, repositoryId: "repo", sourceNumber: reviewChild.number, sourceUrl: reviewChild.url, title: reviewChild.title, body: reviewChild.body, sourceState: reviewChild.state, sourceStateReason: null, labels: reviewChild.labels, sourceUpdatedAt: reviewChild.updatedAt });
    store.setIssueProjection(reviewChild.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(reviewChild.id, { parentId: "review-rollup", siblingOrder: null }, []);
    const refinementChild = { ...child, id: "refinement-rollup-child", number: 23, url: "https://github.com/owner/repo/issues/23", title: "refinement child" };
    store.upsertIssue({ id: refinementChild.id, repositoryId: "repo", sourceNumber: refinementChild.number, sourceUrl: refinementChild.url, title: refinementChild.title, body: refinementChild.body, sourceState: refinementChild.state, sourceStateReason: null, labels: refinementChild.labels, sourceUpdatedAt: refinementChild.updatedAt });
    store.setIssueProjection(refinementChild.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(refinementChild.id, { parentId: "refinement-rollup", siblingOrder: null }, []);
    const interventionChild = { ...child, id: "intervention-rollup-child", number: 22, url: "https://example.com/issues/22", title: "intervention child" };
    store.upsertIssue({ id: interventionChild.id, repositoryId: "repo", sourceNumber: interventionChild.number, sourceUrl: interventionChild.url, title: interventionChild.title, body: interventionChild.body, sourceState: interventionChild.state, sourceStateReason: null, labels: interventionChild.labels, sourceUpdatedAt: interventionChild.updatedAt });
    store.setIssueProjection(interventionChild.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(interventionChild.id, { parentId: "intervention-rollup", siblingOrder: null }, []);
    liveIssues.set(child.number, child);
    liveIssues.set(reviewChild.number, reviewChild);
    liveIssues.set(refinementChild.number, refinementChild);
    liveIssues.set(interventionChild.number, interventionChild);
    const sourceChildren = new Map<string, typeof child[]>([
      ["rollup", [child]],
      ["refinement-rollup", [refinementChild]],
      ["review-rollup", [reviewChild]],
      ["intervention-rollup", [interventionChild]],
    ]);
    store.createRun({ id: "active-run", issueId: "running", stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-10-01T00:00:00Z" });

    store.activateEnrollment("closed");
    store.upsertPullRequest({ issueId: "closed", id: "unmerged-pr", number: 101, url: "https://github.com/owner/repo/pull/101", state: "open" });

    const replacements: string[][] = [];
    const closedRollups: number[] = [];
    let loseResumeResponseFor: number | null = null;
    const github = {
      async getIssue(_address: string, number: number) {
        const issue = liveIssues.get(number);
        if (!issue) throw new Error("not found");
        return issue;
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        replacements.push([...labels]);
        const live = liveIssues.get(number)!;
        live.labels = [...labels, ...live.labels.filter((label) => label !== "conveyor" && !label.startsWith("conveyor:"))];
        if (loseResumeResponseFor === number) {
          loseResumeResponseFor = null;
          throw new Error("connection closed after GitHub applied the labels");
        }
      },
      async closeIssue(_address: string, number: number, reason: "completed") {
        const live = liveIssues.get(number)!;
        closedRollups.push(number);
        live.state = "closed";
        live.stateReason = reason;
      },
      async listIssues() { return [...liveIssues.values()]; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues(_address: string, number: number) {
        const parent = [...liveIssues.values()].find((issue) => issue.number === number);
        return sourceChildren.get(parent?.id ?? "") ?? [];
      },
      async listDependencies() { return []; },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const cards = [...dashboard.stages.flatMap((stage) => stage.issues), ...dashboard.attention.issues, ...dashboard.backlog];
    const retryableById = Object.fromEntries(cards.map((issue) => [issue.id, issue.retryable]));
    expect(retryableById).toMatchObject({ blocked: true, error: true, intervention: true, "refinement-rollup": true });
    expect(retryableById).toMatchObject({ active: false, "needs-input": false, rejected: false, closed: false, unenrolled: false, running: false, rollup: false, "review-rollup": false });
    expect(retryableById).not.toHaveProperty("unlisted");

    const resumableRollupById = Object.fromEntries(cards.map((issue) => [issue.id, issue.resumableRollup]));
    expect(resumableRollupById).toMatchObject({ rollup: true, "review-rollup": true, "intervention-rollup": true, "refinement-rollup": false });
    expect(dashboardViews(service).issueDetails("csrf", "rollup")?.resumableRollup).toBe(true);
    const refinementDetails = dashboardViews(service).issueDetails("csrf", "refinement-rollup")!;
    expect(refinementDetails).toMatchObject({ retryable: true, resumableRollup: false });
    const refinementHtml = renderDashboard({ ...dashboard, selectedIssue: refinementDetails });
    // The stop card offers the retry as its Retry now option; a roll-up that cannot resume offers no resume.
    expect(refinementHtml.slice(refinementHtml.indexOf("data-blocking-reason"))).toMatch(/<strong>Retry now<\/strong>[\s\S]*data-choose-form|data-choose-form[\s\S]*<strong>Retry now<\/strong>/);
    expect(refinementHtml).not.toContain("data-resume-rollup-form");

    const rejectedIds = ["active", "needs-input", "rejected", "closed", "unenrolled", "running", "rollup", "review-rollup", "unlisted", "stale-state", "stale-stage"];
    for (const id of rejectedIds) {
      await expect(service.retryIssue(id, "must not be recorded", "operator")).rejects.toThrow();
      expect(store.listConversationMessages(id)).toEqual([]);
    }
    await expect(service.retryIssue("missing", "", "operator")).rejects.toThrow("issue not found");
    await expect(service.retryIssue("blocked", "x".repeat(4_001), "operator")).rejects.toThrow("4000 characters");
    expect(store.listChildren("review-rollup").map((child) => child.issueId)).toEqual(["review-rollup-child"]);
    expect(store.listConversationMessages("blocked")).toEqual([]);
    expect(replacements).toEqual([]);

    const rollup = store.getIssue("rollup")!;
    const rollupLive = liveIssues.get(rollup.sourceNumber)!;
    const sourceStopLabels = [...rollupLive.labels];
    const rollupProjection = { stage: rollup.projectedStage, state: rollup.projectedState };
    const rollupHistory = store.listIssueRuns("rollup");
    sourceChildren.set("rollup", []);
    await expect(service.resumeRollupParent("rollup")).rejects.toThrow("no longer has children");
    expect(rollupLive.labels).toEqual(sourceStopLabels);
    expect(store.getIssue("rollup")).toMatchObject({ projectedStage: rollupProjection.stage, projectedState: rollupProjection.state });
    expect(store.listIssueRuns("rollup")).toEqual(rollupHistory);
    expect(store.getLatestSourceMutationByKeyPrefix("rollup-resume:rollup:")).toBeNull();
    sourceChildren.set("rollup", [child]);
    rollupLive.labels = ["conveyor", "conveyor:implementation", "conveyor:order:7", "team:keep"];
    await expect(service.resumeRollupParent("rollup")).rejects.toThrow("refresh before resuming");
    expect(rollupLive.labels).toEqual(["conveyor", "conveyor:implementation", "conveyor:order:7", "team:keep"]);
    expect(store.getIssue("rollup")).toMatchObject({ projectedStage: rollupProjection.stage, projectedState: rollupProjection.state });
    expect(store.listIssueRuns("rollup")).toEqual(rollupHistory);
    rollupLive.labels = sourceStopLabels;

    const blockedLabels = [...liveIssues.get(store.getIssue("blocked")!.sourceNumber)!.labels];
    const blockedProjection = store.getIssue("blocked")!;
    const blockedHistory = store.listIssueRuns("blocked");
    await expect(service.resumeRollupParent("blocked")).rejects.toThrow("not eligible");
    expect(liveIssues.get(store.getIssue("blocked")!.sourceNumber)!.labels).toEqual(blockedLabels);
    expect(store.getIssue("blocked")).toMatchObject({ projectedStage: blockedProjection.projectedStage, projectedState: blockedProjection.projectedState });
    expect(store.listIssueRuns("blocked")).toEqual(blockedHistory);

    const completedReviewChild = liveIssues.get(reviewChild.number)!;
    completedReviewChild.labels = ["conveyor", "conveyor:implementation", "conveyor:done"];
    completedReviewChild.state = "closed";
    completedReviewChild.stateReason = "completed";
    await service.reconcileAll();
    expect(store.getIssue("review-rollup")?.projectedState).toBe("error");
    expect(liveIssues.get(store.getIssue("review-rollup")!.sourceNumber)?.state).toBe("open");

    const question = store.openQuestion({ issueId: "intervention-rollup", runId: null, prompt: "May children continue?", reason: "Operator decision", options: [] });
    await expect(service.resumeRollupParent("intervention-rollup")).rejects.toThrow("not eligible");
    store.answerQuestion(question.id, "operator", "yes");

    store.createRun({ id: "rollup-live-run", issueId: "rollup", stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-10-01T00:00:00Z" });
    const runningHistory = store.listIssueRuns("rollup");
    await expect(service.resumeRollupParent("rollup")).rejects.toThrow("not eligible");
    expect(store.listIssueRuns("rollup")).toEqual(runningHistory);
    store.finishRun("rollup-live-run", {
      status: "completed", exitCode: 0, result: { outcome: "success" }, sessionId: null, finishedAt: "2026-10-01T00:01:00Z",
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "test", durationMs: 1 },
    });

    for (const [parentId, childId] of [["rollup", "rollup-child"], ["review-rollup", "review-rollup-child"], ["intervention-rollup", "intervention-rollup-child"]] as const) {
      if (parentId === "intervention-rollup") loseResumeResponseFor = store.getIssue(parentId)!.sourceNumber;
      const resumed = await service.commands.dispatch("item.resumeRollup", { issueId: parentId }, {
        kind: "cli", id: null, name: "operator", role: "superuser",
      });
      expect(resumed.result).toEqual({ stageId: parentId === "review-rollup" ? "review" : "implementation" });
      const live = liveIssues.get(store.getIssue(parentId)!.sourceNumber)!;
      expect(live.labels).toContain("conveyor");
      expect(live.labels).toContain(parentId === "review-rollup" ? "conveyor:review" : "conveyor:implementation");
      expect(live.labels).not.toEqual(expect.arrayContaining(["conveyor:blocked", "conveyor:error", "conveyor:needs-intervention"]));
      expect(store.getIssue(parentId)?.projectedState).toBe(parentId === "review-rollup" ? "done" : "active");
      expect(store.listActiveIssueRuns().filter((run) => run.issueId === parentId)).toEqual([]);
      expect(store.getIssue(childId)?.projectedState).toBe(parentId === "review-rollup" ? "done" : "active");
    }
    expect(liveIssues.get(store.getIssue("rollup")!.sourceNumber)?.labels).toEqual(["conveyor", "conveyor:implementation", "conveyor:order:7", "team:keep"]);
    expect(store.getIssue("rollup-child")?.projectedState).toBe("active");
    expect(closedRollups).toContain(store.getIssue("review-rollup")!.sourceNumber);
    expect(store.getLatestSourceMutationByKeyPrefix("rollup-resume:rollup:")?.status).toBe("succeeded");
    expect(store.getLatestSourceMutationByKeyPrefix("rollup-resume:intervention-rollup:")?.status).toBe("succeeded");

    // A process can stop after recording GitHub's completed mutation but before
    // it refreshes this projection. Retrying only needs to reconcile the source;
    // it must not plan a second label update or create a parent run.
    const replacementsBeforeRecovery = replacements.length;
    store.setIssueProjection("rollup", { stage: "implementation", state: "blocked", warning: null });
    await expect(service.resumeRollupParent("rollup")).resolves.toEqual({ stageId: "implementation" });
    expect(replacements).toHaveLength(replacementsBeforeRecovery);
    expect(store.getIssue("rollup")?.projectedState).toBe("active");
    expect(store.listActiveIssueRuns().filter((run) => run.issueId === "rollup")).toEqual([]);
    store.close();
  });

  test("renders Claude quota stored with epoch-seconds resetsAt as remaining capacity, not Stale", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-claude-quota-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      runners: { claude: { type: "claude-code" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: { implementer: { runner: "claude" } },
    } as unknown as ConveyorConfig;
    store.createRun({
      id: "claude-quota-run", issueId: null, stageId: "implementation", attempt: 1,
      kind: "producer", status: "running", configHash: config.hash, startedAt: new Date().toISOString(),
    });
    store.appendRunEvent("claude-quota-run", "execution", { agentId: "implementer" });
    const nowSeconds = Math.floor(Date.now() / 1000);
    store.appendRunEvent("claude-quota-run", "harness", { type: "rate_limit_event", rate_limit_info: {
      status: "allowed", resetsAt: nowSeconds + 3600, rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.18, resetsAt: nowSeconds + 3600 },
        seven_day: { utilization: 0.06, resetsAt: nowSeconds + 86400 },
      },
    } });

    const service = new ConveyorService(config, store, {} as never, { harnesses: shippedHarnesses(config) });
    const html = renderDashboard(dashboardViews(service).dashboard("csrf"));
    // The ring's details list each window with what is left of it.
    expect(html).toContain("<b>82%</b> left");
    expect(html).toContain("<b>94%</b> left");
    expect(html).not.toContain("Stale");
    store.close();
  });

  test("building a dashboard shares one item list and caches per-item lookups", async () => {
    const listings = async (count: number) => {
      const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-cost-"));
      temporaryDirectories.push(root);
      const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
      const config = {
        hash: "config-hash", root,
        settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
        web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
        labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
        pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
        repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
        agents: {},
      } as unknown as ConveyorConfig;
      store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
      for (let number = 1; number <= count; number += 1) {
        const id = `item-${number}`;
        store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
        store.setQueueRank(id, number);
        store.setIssueProjection(id, { stage: "implementation", state: "active", warning: null });
        store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
      }
      const service = new ConveyorService(config, store, {} as never);
      const listIssues = spyOn(store, "listIssues");
      const listBoardIssues = spyOn(store, "listBoardIssues");
      const getIssue = spyOn(store, "getIssue");
      const getStageState = spyOn(store, "getStageState");
      const listChildren = spyOn(store, "listChildren");
      const costSummary = spyOn(store, "costSummary");
      const costSummaryByStage = spyOn(store, "costSummaryByStage");
      const countFinishedIssues = spyOn(store, "countFinishedIssues");
      expect(dashboardViews(service).dashboard("csrf").stages.flatMap((stage) => stage.issues)).toHaveLength(count);
      const calls = {
        listIssues: listIssues.mock.calls.length,
        boardListings: listBoardIssues.mock.calls.length,
        getIssue: getIssue.mock.calls.map(([issueId]) => issueId),
        getStageState: getStageState.mock.calls.map(([issueId]) => issueId),
        listChildren: listChildren.mock.calls.map(([issueId]) => issueId),
        stageCostQueries: costSummary.mock.calls.filter(([filters]) => filters?.stageId !== undefined).length,
        groupedCostQueries: costSummaryByStage.mock.calls.length,
        doneCounts: countFinishedIssues.mock.calls.length,
      };
      const dashboard = spyOn(dashboardViews(service), "dashboard");
      const listCallsBeforeDetails = listIssues.mock.calls.length;
      expect(dashboardViews(service).issueDetails("csrf", "item-1")).toMatchObject({
        id: "item-1",
        title: "item-1",
        csrfToken: "csrf",
      });
      const detailCalls = {
        detailsDashboardCalls: dashboard.mock.calls.length,
        detailsListCalls: listIssues.mock.calls.length - listCallsBeforeDetails,
      };
      store.close();
      return { calls, detailCalls };
    };
    const { calls, detailCalls } = await listings(12);
    // History is never listed: one read of the live items and the Done window shared by the whole build.
    expect(calls.listIssues).toBe(0);
    expect(calls.boardListings).toBe(1);
    expect(calls.getIssue).toHaveLength(0);
    expect(calls.stageCostQueries).toBe(0);
    expect(calls.groupedCostQueries).toBe(1);
    expect(calls.doneCounts).toBe(1);
    expect(detailCalls.detailsDashboardCalls).toBe(0);
    expect(detailCalls.detailsListCalls).toBe(0);
    for (const lookups of [calls.getStageState, calls.listChildren]) {
      expect(new Set(lookups).size).toBe(lookups.length);
    }
  });

  test("a card's time is its current stage's working time, fixed when stopped, the whole time when Done", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-card-time-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "review"].map((id) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] })) } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const T = Date.parse("2026-10-10T10:00:00.000Z");
    const at = (seconds: number) => new Date(T + seconds * 1000).toISOString();
    const add = (id: string, number: number, stage: string | null, state: string, sourceState: "open" | "closed" = "open") => {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body: "", sourceState, sourceStateReason: sourceState === "closed" ? "completed" : null, labels: ["conveyor", ...(stage ? [`conveyor:${stage}`] : [])], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage, state, warning: null });
      if (stage) store.setStageState({ issueId: id, stageId: stage, status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    const moves = new Map<string, number>();
    const move = (issueId: string, kind: string, from: string | null, to: string | null, seconds: number) => {
      const id = `${issueId}-${kind}-${moves.size}`;
      moves.set(id, seconds);
      store.beginStageTransition({ id, issueId, fromStage: from, toStage: to, kind, sourceMutationId: null, detail: { reason: null, requiredFixes: [], resultStatus: null } });
      store.completeStageTransition(id);
      store.sqlite().query("UPDATE stage_transitions SET created_at = ? WHERE id = ?").run(at(seconds), id);
    };
    add("working", 1, "implementation", "active");
    move("working", "advance", null, "refinement", 0);
    move("working", "advance", "refinement", "implementation", 600);
    move("working", "stopped", "implementation", "implementation", 900);
    move("working", "resumed", "implementation", "implementation", 4_500);
    move("working", "correction", "review", "implementation", 4_800);
    add("stopped", 2, "implementation", "needs-intervention");
    move("stopped", "advance", null, "implementation", 0);
    move("stopped", "stopped", "implementation", "implementation", 100);
    add("paused", 3, "implementation", "paused");
    move("paused", "advance", null, "implementation", 0);
    move("paused", "paused", "implementation", "implementation", 200);
    add("done", 4, "review", "done");
    move("done", "advance", null, "refinement", 0);
    move("done", "advance", "refinement", "implementation", 600);
    move("done", "stopped", "implementation", "implementation", 900);
    move("done", "resumed", "implementation", "implementation", 4_500);
    move("done", "advance", "implementation", "review", 5_000);
    move("done", "advance", "review", null, 6_000);

    const views = dashboardViews(new ConveyorService(config, store, {} as never));
    const clock = spyOn(Date, "now");
    const read = (nowSeconds: number) => {
      clock.mockReturnValue(T + nowSeconds * 1000);
      const cards = views.dashboard("csrf").stages.flatMap((stage) => stage.issues);
      return (id: string) => ({ board: cards.find((card) => card.id === id)?.stageTime, details: views.issueDetails("csrf", id)?.stageTime });
    };
    const journey = (id: string, state: string, nowSeconds: number) => {
      const transitions = store.listStageTransitions(id);
      return stageTimes(transitions, { state }, T + nowSeconds * 1000).seconds.get("implementation");
    };

    // Working: the Journey's figure for the stage (the stop left out), counting from its latest entry (the anchor is the same in every build).
    const card = read(5_000);
    expect(journey("working", "active", 5_000)).toBe(800);
    expect(card("working").board).toEqual({ seconds: 600, since: at(4_800) });
    expect(card("working").details).toEqual(card("working").board);

    // Stopped and paused: fixed at the stop, the same at two instants and without a moment to count from.
    for (const id of ["stopped", "paused"]) {
      const fixed = id === "stopped" ? 100 : 200;
      expect(read(1_000)(id).board).toEqual({ seconds: fixed });
      expect(read(90_000)(id).board).toEqual({ seconds: fixed });
      expect(read(90_000)(id).details).toEqual({ seconds: fixed });
    }

    // Resumed: it counts again from the figure it stopped at.
    move("stopped", "resumed", "implementation", "implementation", 400);
    store.setIssueProjection("stopped", { stage: "implementation", state: "active", warning: null });
    expect(read(500)("stopped").board).toEqual({ seconds: 100, since: at(400) });

    // Done: the whole time from the first stage entry to Done, fixed.
    expect(read(7_000)("done").details).toEqual({ seconds: 6_000 });
    expect(read(99_000)("done").details).toEqual({ seconds: 6_000 });
    const onBoard = views.dashboard("csrf").stages.flatMap((stage) => stage.issues).find((item) => item.id === "done");
    expect(onBoard?.stageTime).toEqual({ seconds: 6_000 });
    clock.mockRestore();
    store.close();
  });

  test("a card carries the item's todo list with done/total progress and the current item", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-todos-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "build", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const [id, number] of [["with-todos", 1], ["without", 2]] as const) {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:build"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "build", state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: "build", status: "ready", feedbackCycle: 0, configHash: config.hash });
    }
    const items = [
      { id: "t1", text: "Repository", status: "done" as const },
      { id: "t2", text: "Endpoint", status: "pending" as const },
    ];
    new ItemTodos(store.sqlite()).set("with-todos", items, "run-1", "2026-10-03T10:00:00Z");

    const service = new ConveyorService(config, store, {} as never);
    const cards = dashboardViews(service).dashboard("csrf").stages.flatMap((stage) => stage.issues);
    expect(cards.find((card) => card.id === "with-todos")!.todos).toEqual({ finished: 1, total: 2, percent: 50, skipped: 0, current: "Endpoint", items });
    expect(cards.find((card) => card.id === "without")!.todos).toBeNull();
    store.close();
  });

  test("a card's todo progress counts the current round only and the details carry the earlier rounds", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-todo-rounds-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "build", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    store.upsertIssue({ id: "i", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://github.com/owner/repo/issues/1", title: "i", body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:build"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
    store.setQueueRank("i", 1);
    store.setIssueProjection("i", { stage: "build", state: "active", warning: null });
    store.setStageState({ issueId: "i", stageId: "build", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const todos = new ItemTodos(store.sqlite());
    const earlier = Array.from({ length: 5 }, (_, index) => ({ id: `e${index}`, text: `Earlier ${index}`, status: "done" as const }));
    todos.set("i", earlier, "run-0", "2026-10-01T00:00:00Z");
    todos.startRound("i");
    const service = new ConveyorService(config, store, {} as never);
    const views = dashboardViews(service);
    const card = () => views.dashboard("csrf").stages.flatMap((stage) => stage.issues).find((issue) => issue.id === "i")!;
    expect(card().todos).toBeNull();
    expect(views.issueDetails("csrf", "i")!.todoRounds).toEqual([{ items: earlier }]);
    todos.set("i", [{ id: "a", text: "A", status: "done" }, { id: "b", text: "B", status: "pending" }], "run-1", "2026-10-03T10:00:00Z");
    expect(card().todos).toMatchObject({ finished: 1, total: 2, percent: 50, current: "B" });
    expect(card().todos!.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(views.issueDetails("csrf", "i")!.todoRounds).toHaveLength(1);
    expect(views.issueDetails("csrf", "i")!.todoRounds![0]!.items).toHaveLength(5);
    store.close();
  });

  test("a card carries the item's notes, oldest first, and none without notes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-notes-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "build", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const [id, number] of [["with-notes", 1], ["without", 2]] as const) {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:build"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "build", state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: "build", status: "ready", feedbackCycle: 0, configHash: config.hash });
    }
    const add = (text: string, at: string) =>
      store.notes().add("with-notes", { kind: "dead-end", text, paths: ["src/a.ts"], author: "kaveh", stage: "build", runId: "run-1" }, at);
    // Added out of alphabetical order, so only the order of adding explains the result.
    add("zeta", "2026-10-03T10:00:00.000Z");
    add("alpha", "2026-10-03T11:00:00.000Z");

    const service = new ConveyorService(config, store, {} as never);
    const cards = dashboardViews(service).dashboard("csrf").stages.flatMap((stage) => stage.issues);
    const notes = cards.find((card) => card.id === "with-notes")!.notes!;
    expect(notes.map((note) => note.text)).toEqual(["zeta", "alpha"]);
    expect(notes[0]).toMatchObject({ kind: "dead-end", paths: ["src/a.ts"], author: "kaveh", stage: "build", createdAt: "2026-10-03T10:00:00.000Z" });
    expect(cards.find((card) => card.id === "without")!.notes).toEqual([]);
    store.close();
  });

  test("builds direct Done details with the same relations and presentation as its board card", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-direct-done-details-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const add = (id: string, number: number, sourceState: "open" | "closed", sourceStateReason: string | null, state: string) => {
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`,
        title: id, body: "", sourceState, sourceStateReason, labels: ["conveyor", "conveyor:implementation"],
        sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "implementation", state, warning: null });
      store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    add("done-parent", 1, "closed", "not_planned", "done");
    add("completed-child", 2, "closed", "completed", "done");
    add("offboarded-blocker", 3, "closed", "completed", "unlisted");
    add("ancestor", 4, "open", null, "active");
    store.replaceRelationships("completed-child", { parentId: "done-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("done-parent", { parentId: "ancestor", siblingOrder: 1 }, ["offboarded-blocker"]);
    new ItemTodos(store.sqlite()).set("done-parent", [
      { id: "t1", text: "Keep this detail", status: "in_progress" },
    ], null, "2026-10-01T00:00:00Z");
    store.saveIndicator("done-parent", "head", {
      id: "quality", label: "Quality", state: "passing", detail: "Checks passed", progress: "1/1", url: null,
      observedAt: "2026-10-01T00:00:00Z", entries: [{ name: "Check", state: "passed", url: null, startedAt: "2026-10-01T00:00:00Z", completedAt: "2026-10-01T00:01:00Z" }], reference: null,
    }, true);
    store.openQuestion({ issueId: "done-parent", runId: null, prompt: "Confirm release?", reason: "Owner confirmation", options: [], allowFreeText: true });

    const service = new ConveyorService(config, store, {} as never);
    const boardCard = dashboardViews(service).dashboard("csrf").done.issues.find((card) => card.id === "done-parent");
    expect(boardCard).toBeDefined();
    expect(dashboardViews(service).issueDetails("csrf", "done-parent")).toEqual(boardCard!);
    expect(boardCard).toMatchObject({
      state: "done",
      reason: "GitHub close reason: not planned.",
      parent: { id: "ancestor" },
      children: [{ id: "completed-child" }],
      dependencies: [{ id: "offboarded-blocker" }],
      todos: { current: "Keep this detail" },
      indicators: [{ id: "quality", detail: "Checks passed" }],
      needsAttention: true,
    });
    store.close();
  });

  test("item details carry the recorded test plan, null without one, and drop malformed cases", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-detail-test-plan-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [
        { id: "build", name: "Build", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const bodyWith = (plan: unknown) => `## Test Plan\n\n<!-- conveyor:test-plan:start -->\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n<!-- conveyor:test-plan:end -->`;
    const good = { id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "shows it", boundary: "b", setup: "s", action: "a", expected: "e" };
    const add = (id: string, number: number, body: string) => {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body, sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:build"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "build", state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: "build", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    add("planned", 1, bodyWith({ criteriaDigest: "d", cases: [good], constraints: { mustNotTouch: ["src/engine"], reuse: ["testPlanOf"], redLines: [] } }));
    add("plain", 2, "No plan here");
    add("malformed", 3, bodyWith({ criteriaDigest: "d", cases: [null, 7, "x", { id: "T9" }, good], constraints: { mustNotTouch: "nope", reuse: [1, "ok"] } }));
    add("bad-constraints", 4, bodyWith({ criteriaDigest: "d", cases: [good], constraints: 5 }));

    const service = new ConveyorService(config, store, {} as never);
    const views = dashboardViews(service);
    expect(views.issueDetails("csrf", "planned")?.testPlan).toEqual({
      cases: [{ id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "shows it" }],
      constraints: { mustNotTouch: ["src/engine"], reuse: ["testPlanOf"], redLines: [] },
    });
    expect(views.issueDetails("csrf", "plain")?.testPlan).toBeNull();
    expect(views.issueDetails("csrf", "malformed")?.testPlan).toEqual({
      cases: [{ id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "shows it" }],
      constraints: { mustNotTouch: [], reuse: ["ok"], redLines: [] },
    });
    expect(views.issueDetails("csrf", "bad-constraints")?.testPlan).toBeNull();
    expect(views.dashboard("csrf").stages.flatMap((column) => column.issues)).toHaveLength(4);
    store.close();
  });

  test("projects detail stage badges from board position and recorded stage history", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-detail-stage-badges-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [
        { id: "build", name: "Build", icon: "🛠️", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
        { id: "review", name: "Review", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const add = (id: string, number: number, stage: "build" | "review" | null, state: string, sourceState: "open" | "closed", labels: string[]) => {
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`,
        title: id, body: "", sourceState, sourceStateReason: sourceState === "closed" ? "completed" : null, labels,
        sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage, state, warning: null });
      store.setStageState({ issueId: id, stageId: stage ?? "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    add("in-build", 1, "build", "active", "open", ["conveyor", "conveyor:build"]);
    add("in-review", 2, "review", "active", "open", ["conveyor", "conveyor:review"]);
    add("backlog", 3, "build", "active", "open", ["conveyor"]);
    add("done", 4, "build", "done", "closed", ["conveyor", "conveyor:build"]);
    add("unlisted", 5, null, "unlisted", "closed", ["conveyor"]);

    const service = new ConveyorService(config, store, {} as never);
    const model = dashboardViews(service).dashboard("csrf");
    const staged = model.stages.flatMap((column) => column.issues);
    expect(staged.find((card) => card.id === "in-build")).toMatchObject({ stageBadge: { name: "Build", icon: "🛠️" } });
    expect(staged.find((card) => card.id === "in-review")).toMatchObject({ stageBadge: { name: "Review", icon: null } });
    expect(model.backlog.find((card) => card.id === "backlog")).toMatchObject({ stageBadge: { name: "Backlog", icon: null } });
    expect(model.done.issues.find((card) => card.id === "done")).toMatchObject({ stageBadge: { name: "Done", icon: null } });
    expect(dashboardViews(service).issueDetails("csrf", "in-build")).toMatchObject({ stageBadge: { name: "Build", icon: "🛠️" } });
    expect(dashboardViews(service).issueDetails("csrf", "backlog")).toMatchObject({ stageBadge: { name: "Backlog", icon: null } });
    expect(dashboardViews(service).issueDetails("csrf", "done")).toMatchObject({ stageBadge: { name: "Done", icon: null } });
    expect(dashboardViews(service).issueDetails("csrf", "unlisted")).toBeNull();
    store.close();
  });

  test("marks Conveyor-paused refinement items without a stage label as resumable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-resume-paused-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "paused-refinement", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/issues/1",
      title: "Paused refinement", body: "", sourceState: "open", labels: ["conveyor", "conveyor:paused"], sourceUpdatedAt: "2026-10-21T00:00:00Z",
    });
    store.setIssueProjection("paused-refinement", { stage: null, state: "paused", warning: null });

    const service = new ConveyorService(config, store, {} as never);
    const detail = dashboardViews(service).issueDetails("csrf", "paused-refinement");
    const dashboard = dashboardViews(service).dashboard("csrf");
    const card = [...dashboard.backlog, ...dashboard.attention.issues].find((issue) => issue.id === "paused-refinement");
    expect(detail).toMatchObject({ stage: null, state: "paused", resumable: true });
    expect(card).toMatchObject({ stage: null, state: "paused", resumable: true });
    store.upsertIssue({
      id: "enrolled-paused", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.com/issues/2",
      title: "Enrolled paused", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-21T00:00:00Z",
    });
    store.setIssueProjection("enrolled-paused", { stage: null, state: "paused", warning: null });
    expect(dashboardViews(service).issueDetails("csrf", "enrolled-paused")).toMatchObject({ resumable: false });
    store.close();
  });

  test("marks paused refinement items with retained stage labels as resumable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-resume-staged-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    const sourceIssue = {
      id: "github:owner/my-app#1",
      number: 1,
      url: "https://example.com/issues/1",
      title: "Paused refinement",
      body: "",
      state: "open" as const,
      stateReason: null,
      labels: ["conveyor", "conveyor:refinement", "conveyor:blocked"],
      updatedAt: "2026-10-21T00:00:00Z",
    };
    const source = {
      async getIssue() { return sourceIssue; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { sourceIssue.labels = [...labels]; },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
    };
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "paused-refinement",
      repositoryId: "repo",
      sourceNumber: 1,
      sourceUrl: sourceIssue.url,
      title: sourceIssue.title,
      body: sourceIssue.body,
      sourceState: "open",
      labels: sourceIssue.labels,
      sourceUpdatedAt: sourceIssue.updatedAt,
    });
    store.setIssueProjection("paused-refinement", { stage: "refinement", state: "blocked", warning: null });

    const service = new ConveyorService(config, store, source as never);
    service.drain("tests");
    await service.pauseIssue("paused-refinement", "operator");

    expect(sourceIssue.labels).toEqual(["conveyor", "conveyor:refinement", "conveyor:blocked", "conveyor:paused"]);
    expect(store.getIssue("paused-refinement")).toMatchObject({
      projectedStage: "refinement",
      projectedState: "paused",
    });
    expect(dashboardViews(service).issueDetails("csrf", "paused-refinement")).toMatchObject({
      stage: "refinement",
      state: "paused",
      resumable: true,
    });
    await service.close();
  });

  test("resumes a paused refinement item through the dashboard endpoint", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-resume-endpoint-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    const sourceIssue = {
      id: "github:owner/my-app#1", number: 1, url: "https://example.com/issues/1", title: "Paused refinement", body: "",
      state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:paused"] as string[], updatedAt: "2026-10-21T00:00:00Z",
    };
    const source = {
      async getIssue() { return sourceIssue; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { sourceIssue.labels = [...labels]; },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
    };
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "paused-refinement", repositoryId: "repo", sourceNumber: 1, sourceUrl: sourceIssue.url,
      title: sourceIssue.title, body: "", sourceState: "open", labels: sourceIssue.labels, sourceUpdatedAt: sourceIssue.updatedAt,
    });
    store.setIssueProjection("paused-refinement", { stage: null, state: "paused", warning: null });

    const service = new ConveyorService(config, store, source as never);
    service.drain("tests");
    const auth = createWebAuth({
      username: "operator",
      passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }),
      sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
      secureCookies: false,
    });
    const session = auth.createSession();
    if (!session) throw new Error("expected configured web authentication");
    const handler = createWebHandler(webDependenciesOf(service, auth, "operator"));

    const response = await handler(new Request("https://example.com/api/issues/paused-refinement/resume", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: session.csrfToken }),
    }));

    expect(response.status).toBe(202);
    expect(sourceIssue.labels).toContain("conveyor");
    expect(sourceIssue.labels).not.toContain("conveyor:paused");
    await service.close();
  });

  test("a parent's children carry their station and signal, and each child its parent's progress", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-families-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const stage = (id: string) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] });
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done", blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [stage("refinement"), { ...stage("implementation"), description: "Writes the change.", icon: "🛠️" }, stage("review")] } },
      repositories: {
        repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] },
        other: { source: "github", address: "owner/other", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    store.upsertRepository({ id: "other", configName: "other", source: "github", address: "owner/other", folder: root, configHash: config.hash });
    for (const item of [
      { id: "parent", number: 1, stage: "implementation", state: "active", sourceState: "open" as const },
      { id: "working", number: 2, stage: "implementation", state: "active", sourceState: "open" as const },
      { id: "stopped", number: 3, stage: "review", state: "blocked", sourceState: "open" as const },
      { id: "finished", number: 4, stage: "review", state: "done", sourceState: "closed" as const },
      { id: "unrelated", number: 5, stage: "implementation", state: "active", sourceState: "open" as const },
      { id: "mislabelled", number: 6, stage: "implementation", state: "inconsistent", sourceState: "open" as const },
      { id: "unrelated-history", number: 7, stage: "review", state: "done", sourceState: "closed" as const },
      { id: "completed-dependent", number: 8, stage: "review", state: "done", sourceState: "closed" as const },
      { id: "queued", number: 9, stage: "unstaged", state: "active", sourceState: "open" as const },
      { id: "other", repository: "other", number: 1, stage: "implementation", state: "active", sourceState: "open" as const },
    ]) {
      const repository = item.repository ?? "repo";
      store.upsertIssue({ id: item.id, repositoryId: repository, sourceNumber: item.number, sourceUrl: `https://github.com/owner/${repository}/issues/${item.number}`, title: item.id, body: "", sourceState: item.sourceState, sourceStateReason: item.sourceState === "closed" ? "completed" : null, labels: ["conveyor", `conveyor:${item.stage}`], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(item.id, item.number);
      store.setIssueProjection(item.id, { stage: item.stage, state: item.state, warning: null });
      store.setStageState({ issueId: item.id, stageId: item.stage, status: "ready", feedbackCycle: 0, configHash: config.hash });
    }
    ["queued", "working", "stopped", "finished"].forEach((child, index) => store.replaceRelationships(child, { parentId: "parent", siblingOrder: index + 1 }, []));
    // "unrelated" waits on a stopped item and on a finished one.
    store.replaceRelationships("unrelated", null, ["stopped", "finished", "mislabelled"]);
    // A completed dependent is context for its still-current prerequisite.
    store.replaceRelationships("completed-dependent", null, ["working"]);

    const model = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf");
    const cards = [...model.stages.flatMap((column) => column.issues), ...model.done.issues];
    const card = (id: string) => cards.find((candidate) => candidate.id === id)!;
    // Backlog, the three stages, then Done: five stations.
    expect(card("parent").children.map(({ id, satisfied, station, signal }) => ({ id, satisfied, station, signal }))).toEqual([
      { id: "queued", satisfied: false, station: { index: 0, count: 5, name: "Backlog" }, signal: expect.anything() },
      { id: "working", satisfied: false, station: { index: 2, count: 5, name: "Implementation" }, signal: "wait" },
      { id: "stopped", satisfied: false, station: { index: 3, count: 5, name: "Review" }, signal: "stop" },
      { id: "finished", satisfied: true, station: { index: 4, count: 5, name: "Done" }, signal: undefined },
    ]);
    // The details dialog's view model gives every child the same station.
    expect(dashboardViews(new ConveyorService(config, store, {} as never)).issueDetails("csrf", "parent")!.children.map(({ id, station }) => ({ id, station }))).toEqual([
      { id: "queued", station: { index: 0, count: 5, name: "Backlog" } },
      { id: "working", station: { index: 2, count: 5, name: "Implementation" } },
      { id: "stopped", station: { index: 3, count: 5, name: "Review" } },
      { id: "finished", station: { index: 4, count: 5, name: "Done" } },
    ]);
    expect(card("working").parentProgress).toEqual({ done: 1, total: 4 });
    expect(card("stopped").parent).toMatchObject({ id: "parent", number: 1 });
    expect(card("parent").parentProgress).toBeNull();
    // A stage's configured description reaches its column, for the information dialog.
    expect(model.stages.map((column) => [column.id, column.description])).toEqual([["stage:refinement", null], ["stage:implementation", "Writes the change."], ["stage:review", null]]);
    expect(model.stages.map((column) => column.icon)).toEqual([null, "🛠️", null]);
    expect(card("unrelated").parentProgress).toBeNull();
    // A dependency that is not finished says whether it is moving, and its state in words.
    expect(card("unrelated").dependencies.map(({ id, satisfied, signal, state }) => ({ id, satisfied, signal, state })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "finished", satisfied: true, signal: undefined, state: undefined },
      // Inconsistent labels hold an item until someone repairs them: stopped, like a blocked one.
      { id: "mislabelled", satisfied: false, signal: "stop", state: "Inconsistent" },
      { id: "stopped", satisfied: false, signal: "stop", state: "Blocked" },
    ]);
    store.replaceRelationships("unrelated", null, ["finished"]);
    // The parent's own dependency holds its children back as a status line, not as a dependency of theirs.
    store.replaceRelationships("parent", null, ["mislabelled"]);
    const views = dashboardViews(new ConveyorService(config, store, {} as never));
    const held = [...views.dashboard("csrf").stages.flatMap((column) => column.issues), ...views.dashboard("csrf").done.issues].find((candidate) => candidate.id === "working")!;
    const details = views.issueDetails("csrf", "working")!;
    for (const card of [held, details]) {
      expect(card.dependencies).toEqual([]);
      expect(card.waiting).toMatchObject({ kind: "waiting", reason: "Waiting: parent #1 is blocked by #6" });
      expect("inheritedDependencies" in card).toBe(false);
    }
    store.close();
  });

  test("a user conversation message clears a recoverable stop and queues the current stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-resume-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1 },
      web: { listen: "127.0.0.1:4300" },
      sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: {
          done: "conveyor:done",
          blocked: "conveyor:blocked",
          rejected: "conveyor:reject",
          "needs-input": "conveyor:needs-input",
        },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          successStatuses: ["done"],
          failureStatuses: ["blocked"],
          stages: [{
            id: "implementation",
            run: { type: "agent", agent: "implementer" },
            concurrency: 1,
            failurePolicies: {},
            afterSuccess: [],
          }],
        },
      },
      repositories: {
        repo: {
          source: "github",
          address: "owner/repo",
          folder: root,
          baseBranch: "main",
          pipeline: "default",
          concurrency: 1,
          systemLabels: [],
        },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const sourceIssues = [
      {
        id: "issue",
        number: 1,
        url: "https://github.com/owner/repo/issues/1",
        title: "Feature",
        body: "",
        state: "open",
        stateReason: null,
        labels: ["conveyor", "conveyor:implementation", "conveyor:blocked", "conveyor:order:3"],
        updatedAt: "2026-09-29T00:00:00Z",
      },
      {
        id: "blocker",
        number: 2,
        url: "https://github.com/owner/repo/issues/2",
        title: "Dependency",
        body: "",
        state: "open",
        stateReason: null,
        labels: [],
        updatedAt: "2026-09-29T00:00:00Z",
      },
    ];
    for (const sourceIssue of sourceIssues) {
      store.upsertIssue({
        id: sourceIssue.id,
        repositoryId: "repo",
        sourceNumber: sourceIssue.number,
        sourceUrl: sourceIssue.url,
        title: sourceIssue.title,
        body: sourceIssue.body,
        sourceState: sourceIssue.state,
        sourceStateReason: sourceIssue.stateReason,
        labels: sourceIssue.labels,
        sourceUpdatedAt: sourceIssue.updatedAt,
      });
    }
    store.setQueueRank("issue", 10);
    store.setIssueProjection("issue", { stage: "implementation", state: "blocked", warning: null });
    store.setStageState({ issueId: "issue", stageId: "implementation", status: "blocked", feedbackCycle: 2, configHash: config.hash });
    store.beginStageTransition({
      id: "blocked-transition",
      issueId: "issue",
      fromStage: "implementation",
      toStage: "implementation",
      kind: "stopped",
      sourceMutationId: null,
      detail: {
        reason: "The deployment API rejected the configured token with HTTP 401. A repository owner must replace the expired token before implementation can continue.",
        requiredFixes: ["Replace the expired deployment API token."],
        resultStatus: "blocked",
      },
    });
    store.completeStageTransition("blocked-transition");
    store.setIssueProjection("blocker", { stage: null, state: "unlisted", warning: null });
    store.replaceRelationships("issue", null, ["blocker"]);
    const replaced: string[][] = [];
    const github = {
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) {
        replaced.push([...labels]);
        sourceIssues[0]!.labels = [...labels];
      },
      async listIssues() { return sourceIssues; },
      async getIssue(_address: string, number: number) { return sourceIssues.find((candidate) => candidate.number === number)!; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues() { return []; },
      async listDependencies(_address: string, number: number) {
        return number === 1 ? [sourceIssues[1]!] : [];
      },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);
    store.seedDashboardSuperuser("operator", "persisted-hash");

    expect(dashboardViews(service).dashboard("csrf").stages[0]?.issues[0]).toMatchObject({
      state: "blocked",
      reason: "The deployment API rejected the configured token with HTTP 401. A repository owner must replace the expired token before implementation can continue.",
    });
    expect(dashboardViews(service).issueJourney("issue")?.now).toMatchObject({
      state: "stopped",
      reason: "The deployment API rejected the configured token with HTTP 401. A repository owner must replace the expired token before implementation can continue.",
    });

    await expect(service.postIssueMessage("issue", "The API access blocker is resolved; please continue.", "operator")).resolves.toMatchObject({
      status: "queued",
      stageId: "implementation",
    });

    expect(replaced).toEqual([["conveyor", "conveyor:implementation", "conveyor:order:3"]]);
    expect(store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "implementation" });
    expect(store.getStageState("issue")).toMatchObject({ stageId: "implementation", status: "ready", feedbackCycle: 0 });
    expect(store.listConversationMessages("issue").map((message) => ({ actor: message.actorName, message: message.message }))).toEqual([
      { actor: "operator", message: "The API access blocker is resolved; please continue." },
      { actor: "Conveyor", message: expect.stringContaining("Queued Implementation") },
    ]);
    expect(dashboardViews(service).issueConversation("issue")?.messages[0]).toMatchObject({ actorName: "operator", actorAvatar: "🐼" });
    expect(dashboardViews(service).dashboard("csrf").activeWork.runnerCount).toBe(0);
    store.close();
  });

  test("a conversation message answers an open structured question before resuming", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-answer-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: {
        artifacts: path.join(root, "artifacts"),
        workspaces: path.join(root, "workspaces"),
        runners: 1,
        retries: {
          infrastructureAttempts: 5,
          usageLimitAttempts: "unlimited",
          minBackoff: 30_000,
          maxBackoff: 1_800_000,
        },
      },
      web: { listen: "127.0.0.1:4300" },
      sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", "needs-input": "conveyor:needs-input" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          successStatuses: ["done"],
          failureStatuses: ["needs-input"],
          stages: [{ id: "refinement", run: { type: "agent", agent: "refiner" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }],
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const sourceIssue = {
      id: "issue",
      number: 1,
      url: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      body: "",
      state: "open",
      stateReason: null,
      labels: ["conveyor", "conveyor:refinement", "conveyor:needs-input"],
      updatedAt: "2026-09-29T00:00:00Z",
    };
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: sourceIssue.url, title: sourceIssue.title, body: "", sourceState: "open", labels: sourceIssue.labels, sourceUpdatedAt: sourceIssue.updatedAt });
    store.setIssueProjection("issue", { stage: "refinement", state: "needs-input", warning: null });
    store.setStageState({ issueId: "issue", stageId: "refinement", status: "needs-input", feedbackCycle: 0, configHash: config.hash });
    const question = store.openQuestion({ issueId: "issue", runId: null, prompt: "Which layout?", reason: "A choice is required", options: [], allowFreeText: true });
    const comments: string[] = [];
    const github = {
      async addComment(_address: string, _number: number, markdown: string) { comments.push(markdown); return 1; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { sourceIssue.labels = [...labels]; },
      async listIssues() { return [sourceIssue]; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);

    await service.postIssueMessage("issue", "Use the compact layout.", "operator");

    expect(store.getQuestion(question.id)).toMatchObject({
      status: "answered",
      answer: { answer: "Use the compact layout." },
      answerSource: "operator",
    });
    expect(comments[0]).toContain("Use the compact layout.");
    expect(store.listConversationMessages("issue")[0]).toMatchObject({
      actorType: "user",
      actorName: "operator",
      questionId: question.id,
      message: "**Question:** Which layout?\n\n**Accepted answer:** Use the compact layout.",
    });
    await service.close();
  });

  test("turns explicit MCP progress into shared conversation and exposes live handoff context", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-conversation-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces") },
      web: { listen: "127.0.0.1:4300" },
      repositories: {},
      pipelines: {},
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "issue",
      repositoryId: "repo",
      sourceNumber: 1,
      sourceUrl: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.upsertIssue({
      id: "child",
      repositoryId: "repo",
      sourceNumber: 2,
      sourceUrl: "https://github.com/owner/repo/issues/2",
      title: "Child feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.replaceRelationships("child", { parentId: "issue", siblingOrder: 1 }, []);
    store.createRun({
      id: "run-1",
      issueId: "issue",
      stageId: "implementation",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: config.hash,
      startedAt: "2026-09-29T00:00:00Z",
    });
    const issue = store.getIssue("issue")!;
    const context: RuntimeIssueContext = {
      issue,
      repository: { id: "repo", address: "owner/repo", folder: root, baseBranch: "main" },
      workspace: { path: root, branch: "conveyor/1" },
      sourceGuidance: "Never close issues.",
    };
    const service = new ConveyorService(config, store, {} as never);
    const factory = (service as unknown as { mcpFactory(): ScopedMcpFactory }).mcpFactory();
    const lease = await factory.create({
      runId: "run-1",
      stageId: "implementation",
      context,
      allowedTools: ["conversation.get", "run.report_progress"],
      actor: { id: "implementer", name: "Implementer", title: "Senior Developer" },
    });
    const control = JSON.parse(await readFile(path.join(root, "artifacts/run-1/mcp-context.json"), "utf8")) as {
      control: { token: string };
    };
    await expect(
      service.postIssueMessage("issue", "Keep this backward compatible.", "operator"),
    ).resolves.toEqual({ status: "delivered", stageId: "implementation" });
    await service.handleMcp({
      tool: "run.report_progress",
      input: { message: "Compatibility is preserved; focused tests pass." },
    }, control.control.token);
    expect(await service.handleMcp({ tool: "conversation.get", input: {} }, control.control.token)).toMatchObject({
      messages: [
        { actorType: "user", message: "Keep this backward compatible." },
        { actorName: "Implementer", actorTitle: "Senior Developer", message: "Compatibility is preserved; focused tests pass." },
      ],
    });
    expect(store.listRunEvents("run-1")).toMatchObject([
      { type: "report_progress", payload: { message: "Compatibility is preserved; focused tests pass." } },
    ]);
    await lease.close();
    store.close();
  });

  test("atomically creates child issues with managed criteria and configured system labels", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-child-contract-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces") },
      web: { listen: "127.0.0.1:4300" },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement" },
            { id: "implementation" },
          ],
        },
      },
      repositories: {
        repo: {
          source: "github",
          address: "owner/repo",
          folder: root,
          baseBranch: "main",
          pipeline: "default",
          systemLabels: ["ci", "mobile", "web"],
        },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "parent",
      repositoryId: "repo",
      sourceNumber: 1,
      sourceUrl: "https://github.com/owner/repo/issues/1",
      title: "Parent",
      body: "Parent body",
      sourceState: "open",
      labels: ["conveyor", "conveyor:refinement"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.createRun({
      id: "run-child",
      issueId: "parent",
      stageId: "refinement",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: config.hash,
      startedAt: "2026-09-29T00:00:00Z",
    });
    let createInput: {
      address: string;
      parentNumber: number;
      title: string;
      body: string;
      labels: readonly string[];
    } | null = null;
    const github = {
      async getIssue(_address: string, issueNumber: number) {
        return {
          id: "parent",
          number: issueNumber,
          url: "https://github.com/owner/repo/issues/1",
          title: "Parent",
          body: "Parent body",
          state: "open" as const,
          stateReason: null,
          labels: ["conveyor", "conveyor:refinement"],
          updatedAt: "2026-09-29T00:00:00Z",
        };
      },
      async createChildIssue(input: NonNullable<typeof createInput>) {
        createInput = input;
        return {
          id: "child",
          number: 2,
          url: "https://github.com/owner/repo/issues/2",
          title: input.title,
          body: input.body,
          state: "open" as const,
          stateReason: null,
          labels: [...input.labels],
          updatedAt: "2026-09-29T00:01:00Z",
        };
      },
    };
    const service = new ConveyorService(config, store, github as never);
    const factory = (service as unknown as { mcpFactory(): ScopedMcpFactory }).mcpFactory();
    const lease = await factory.create({
      runId: "run-child",
      stageId: "refinement",
      context: {
        issue: store.getIssue("parent")!,
        repository: { id: "repo", address: "owner/repo", folder: root, baseBranch: "main" },
        workspace: { path: root, branch: "conveyor/1" },
        sourceGuidance: "Create complete child contracts.",
      },
      allowedTools: ["source.create_child"],
      actor: { id: "refiner", name: "Refiner", title: "Product Owner" },
    });
    const control = JSON.parse(await readFile(path.join(root, "artifacts/run-child/mcp-context.json"), "utf8")) as {
      control: { token: string };
    };

    const child = await service.handleMcp({
      tool: "source.create_child",
      input: {
        title: "CI child",
        body: "Human-owned child context.",
        acceptanceCriteria: [
          { id: "AC-1", text: "Runs in GitHub Actions." },
          { id: "AC-2", text: "Uploads diagnostics.", completed: true },
        ],
        systemLabels: ["ci", "mobile", "not-configured"],
      },
    }, control.control.token) as { body: string; labels: string[] };

    expect(createInput).not.toBeNull();
    expect(createInput!.labels).toEqual([
      "conveyor",
      "conveyor:implementation",
      "ci",
      "mobile",
    ]);
    expect(parseManagedSections(createInput!.body).sections["acceptance-criteria"]).toBe(
      "## Acceptance Criteria\n\n- [ ] Runs in GitHub Actions. <!-- conveyor:criterion:AC-1 -->\n" +
      "- [x] Uploads diagnostics. <!-- conveyor:criterion:AC-2 -->",
    );
    expect(child.body).toBe(createInput!.body);
    expect(child.labels).toEqual([...createInput!.labels]);

    await lease.close();
    store.close();
  });

  test("moves a roll-up parent to the leftmost unfinished child stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-relationships-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 3 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement" },
            { id: "implementation" },
            { id: "review" },
          ],
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" },
      },
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    for (const issue of [
      { id: "parent", number: 1, stage: "refinement", state: "active", labels: ["conveyor", "conveyor:refinement", "conveyor:no-split", "conveyor:order:4"] },
      { id: "child", number: 2, stage: "implementation", state: "blocked", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked"] },
      { id: "later-child", number: 3, stage: "review", state: "active", labels: ["conveyor", "conveyor:review"] },
      { id: "done-child", number: 4, stage: "refinement", state: "done", labels: ["conveyor", "conveyor:refinement", "conveyor:done"] },
    ]) {
      store.upsertIssue({
        id: issue.id,
        repositoryId: "repo",
        sourceNumber: issue.number,
        sourceUrl: `https://github.com/owner/repo/issues/${issue.number}`,
        title: issue.id,
        body: "",
        sourceState: "open",
        labels: issue.labels,
        sourceUpdatedAt: "2026-09-29T00:00:00Z",
      });
      store.setIssueProjection(issue.id, {
        stage: issue.stage,
        state: issue.state,
        warning: null,
      });
    }
    store.beginStageTransition({
      id: "parent-refinement-passed",
      issueId: "parent",
      fromStage: "refinement",
      toStage: "implementation",
      kind: "advance",
      sourceMutationId: null,
      detail: { reason: "Refinement complete", requiredFixes: [], resultStatus: "done", actor: null },
    });
    store.completeStageTransition("parent-refinement-passed");
    const sourceIssue = (
      id: string,
      number: number,
      labels: string[],
    ) => ({
      id,
      number,
      url: `https://github.com/new-owner/repo/issues/${number}`,
      title: id,
      body: "",
      state: "open" as const,
      stateReason: null,
      labels,
      updatedAt: "2026-09-29T00:00:00Z",
    });
    const replaced: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1
          ? [
              sourceIssue("github:new-owner/repo#2", 2, ["conveyor", "conveyor:implementation", "conveyor:blocked"]),
              sourceIssue("github:new-owner/repo#3", 3, ["conveyor", "conveyor:review"]),
              sourceIssue("github:new-owner/repo#4", 4, ["conveyor", "conveyor:refinement", "conveyor:done"]),
            ]
          : [];
      },
      async listDependencies(_address: string, number: number) {
        return number === 1
          ? [sourceIssue("github:new-owner/repo#2", 2, ["conveyor", "conveyor:implementation", "conveyor:blocked"])]
          : [];
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        replaced.push({ number, labels });
      },
    };
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write(record) { records.push(record); } }] });
    const service = new ConveyorService(config, store, source as never);

    await (service as unknown as {
      reconcileRelationships(repositoryId: string, address: string): Promise<void>;
    }).reconcileRelationships("repo", "new-owner/repo");

    expect(store.listChildren("parent")).toEqual([
      { issueId: "child", siblingOrder: 1 },
      { issueId: "later-child", siblingOrder: 2 },
      { issueId: "done-child", siblingOrder: 3 },
    ]);
    expect(store.getIssue("child")?.parentId).toBe("parent");
    expect(store.listDependencies("parent")).toEqual(["child"]);
    expect(replaced).toEqual([{
      number: 1,
      labels: ["conveyor", "conveyor:implementation", "conveyor:no-split", "conveyor:order:4"],
    }]);
    expect(store.getStageState("parent")).toMatchObject({
      stageId: "implementation",
      status: "awaiting-source",
    });
    expect(store.listStageTransitions("parent").find((transition) => transition.kind === "rollup")).toMatchObject({
      fromStage: "refinement",
      toStage: "implementation",
      kind: "rollup",
      status: "completed",
    });
    expect(records).toContainEqual(expect.objectContaining({
      message: "Roll-up stage transition completed",
      item: "repo:1",
      sourceStage: "refinement",
      targetStage: "implementation",
      reason: "Following the earliest unfinished child stage: implementation",
    }));
    store.close();
  });

  test("keeps merge-closed descendants in roll-ups through post-merge work", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-rollup-completion-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", "needs-intervention": "conveyor:needs-intervention" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: ["implementation", "review", "deploy"].map((id) => ({
            id,
            run: { type: "agent", agent: "worker" },
          })),
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "merged-child",
      repositoryId: "repo",
      sourceNumber: 3,
      sourceUrl: "https://example.com/3",
      title: "Merged child",
      body: "",
      sourceState: "closed",
      sourceStateReason: null,
      labels: ["conveyor", "conveyor:deploy", "conveyor:needs-intervention"],
      sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("merged-child", { stage: "deploy", state: "needs-intervention", warning: null });
    store.activateEnrollment("merged-child");
    store.upsertPullRequest({
      issueId: "merged-child",
      id: "pr-3",
      number: 30,
      url: "https://example.com/pull/30",
      state: "closed",
      mergedAt: "2026-10-01T00:00:00Z",
    });
    const sourceIssues = [
      { id: "parent", number: 1, title: "Parent", state: "open" as const, labels: ["conveyor", "conveyor:review", "conveyor:done", "conveyor:closable"] },
      { id: "intermediate", number: 2, title: "Intermediate", state: "closed" as const, labels: ["conveyor", "conveyor:review", "conveyor:done"] },
      { id: "merged-child", number: 3, title: "Merged child", state: "closed" as const, labels: ["conveyor", "conveyor:deploy", "conveyor:needs-intervention"] },
      { id: "manual-child", number: 4, title: "Manual child", state: "closed" as const, labels: ["conveyor", "conveyor:review"] },
      { id: "dependent", number: 5, title: "Dependent", state: "open" as const, labels: ["conveyor", "conveyor:implementation"] },
    ].map((issue) => ({
      ...issue,
      url: `https://example.com/${issue.number}`,
      body: "",
      stateReason: null,
      updatedAt: "2026-10-01T00:00:00Z",
    }));
    const replacements: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listIssues() { return sourceIssues; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "admin" as const; },
      async repositoryVisibility() { return "private" as const; },
      async listSubIssues(_address: string, number: number) {
        if (number === 1) return sourceIssues.filter((issue) => [2, 4].includes(issue.number));
        if (number === 2) return sourceIssues.filter((issue) => issue.number === 3);
        return [];
      },
      async listDependencies(_address: string, number: number) {
        return number === 5 ? sourceIssues.filter((issue) => issue.number === 3) : [];
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        replacements.push({ number, labels });
        const issue = sourceIssues.find((candidate) => candidate.number === number);
        if (issue) issue.labels = [...labels];
      },
    };
    const service = new ConveyorService(config, store, source as never);

    await service.reconcileAll();

    expect(replacements).toEqual([{ number: 1, labels: ["conveyor", "conveyor:deploy"] }]);
    expect(store.getStageState("parent")).toMatchObject({ stageId: "deploy", status: "awaiting-source" });

    await service.reconcileAll();

    expect(replacements).toHaveLength(1);
    expect(store.getIssue("parent")).toMatchObject({
      projectedStage: "deploy",
      labels: ["conveyor", "conveyor:deploy"],
    });
    expect(store.listStageTransitions("parent").filter((transition) => transition.kind === "rollup")).toHaveLength(1);

    const board = dashboardViews(service).dashboard("csrf");
    const deploy = board.stages.find((column) => column.id === "stage:deploy")!;
    expect(deploy.issues.find((card) => card.id === "parent")).toMatchObject({
      state: "active",
      closable: false,
      children: expect.arrayContaining([
        expect.objectContaining({ id: "intermediate", satisfied: false }),
        expect.objectContaining({ id: "manual-child", satisfied: true }),
      ]),
    });
    expect(deploy.issues.find((card) => card.id === "merged-child")).toMatchObject({
      state: "needs-intervention",
      parent: expect.objectContaining({ id: "intermediate", satisfied: false }),
    });
    expect(board.done.issues.some((card) => card.id === "parent")).toBe(false);

    const intermediateDetails = dashboardViews(service).issueDetails("csrf", "intermediate")!;
    expect(intermediateDetails.children).toContainEqual(expect.objectContaining({
      id: "merged-child",
      satisfied: false,
      signal: "stop",
      station: expect.objectContaining({ name: "Deploy" }),
    }));
    const dependentDetails = dashboardViews(service).issueDetails("csrf", "dependent")!;
    expect(dependentDetails.dependencies).toContainEqual(expect.objectContaining({
      id: "merged-child",
      satisfied: true,
    }));
    store.close();
  });

  test("keeps ordinary roll-up and child scheduling available without refinement", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-no-refinement-rollup-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { stages: [{ id: "implementation" }, { id: "review" }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const issue of [
      { id: "parent", number: 1, stage: "implementation", labels: ["conveyor", "conveyor:implementation"] },
      { id: "child", number: 2, stage: "review", labels: ["conveyor", "conveyor:review"] },
    ]) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: `https://example.test/${issue.number}`, title: issue.id, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(issue.id, { stage: issue.stage, state: "active", warning: null });
      store.setQueueRank(issue.id, issue.number);
    }
    store.setStageState({ issueId: "child", stageId: "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const writes: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1 ? [{ id: "github:owner/repo#2", number: 2, url: "https://example.test/2", title: "child", body: "", state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:review"], updatedAt: "2026-01-01T00:00:00Z" }] : [];
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) { writes.push({ number, labels }); },
    };
    const service = new ConveyorService(config, store, source as never);
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");

    expect(writes).toEqual([{ number: 1, labels: ["conveyor", "conveyor:review"] }]);
    expect(store.getStageState("parent")).toMatchObject({ stageId: "review", status: "awaiting-source" });
    expect((service as unknown as { schedulerCandidates(): Array<{ id: string; eligible: boolean }> }).schedulerCandidates())
      .toContainEqual(expect.objectContaining({ id: "child", eligible: true }));
    store.close();
  });

  test("keeps ordinary roll-up and child scheduling available after later-stage enrollment", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-later-enrollment-rollup-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { stages: [{ id: "refinement" }, { id: "implementation" }, { id: "review" }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const issue of [
      { id: "parent", number: 1, stage: "implementation", labels: ["conveyor", "conveyor:implementation"] },
      { id: "child", number: 2, stage: "review", labels: ["conveyor", "conveyor:review"] },
    ]) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: `https://example.test/${issue.number}`, title: issue.id, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(issue.id, { stage: issue.stage, state: "active", warning: null });
      store.setQueueRank(issue.id, issue.number);
    }
    store.setStageState({ issueId: "child", stageId: "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const writes: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1 ? [{ id: "github:owner/repo#2", number: 2, url: "https://example.test/2", title: "child", body: "", state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:review"], updatedAt: "2026-01-01T00:00:00Z" }] : [];
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) { writes.push({ number, labels }); },
    };
    const service = new ConveyorService(config, store, source as never);
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");

    expect(writes).toEqual([{ number: 1, labels: ["conveyor", "conveyor:review"] }]);
    expect(store.getStageState("parent")).toMatchObject({ stageId: "review", status: "awaiting-source" });
    expect((service as unknown as { schedulerCandidates(): Array<{ id: string; eligible: boolean }> }).schedulerCandidates())
      .toContainEqual(expect.objectContaining({ id: "child", eligible: true }));
    store.close();
  });

  test("keeps stopped parents parked after a partial split", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-stopped-rollup-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: {
          blocked: "conveyor:blocked",
          error: "conveyor:error",
          "needs-input": "conveyor:needs-input",
          "needs-intervention": "conveyor:needs-intervention",
          rejected: "conveyor:rejected",
          done: "conveyor:done",
        },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { stages: [{ id: "design" }, { id: "build" }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const sourceIssues = [
      { id: "blocked-parent", number: 1, labels: ["conveyor", "conveyor:design", "conveyor:blocked"], state: "blocked" },
      { id: "input-parent", number: 2, labels: ["conveyor", "conveyor:design", "conveyor:needs-input"], state: "needs-input" },
      { id: "child-one", number: 3, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "child-two", number: 4, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "error-parent", number: 5, labels: ["conveyor", "conveyor:design", "conveyor:error"], state: "error" },
      { id: "intervention-parent", number: 6, labels: ["conveyor", "conveyor:design", "conveyor:needs-intervention"], state: "needs-intervention" },
      { id: "rejected-parent", number: 7, labels: ["conveyor", "conveyor:design", "conveyor:rejected"], state: "rejected" },
      { id: "child-three", number: 8, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "child-four", number: 9, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "child-five", number: 10, labels: ["conveyor", "conveyor:build"], state: "active" },
    ];
    for (const issue of sourceIssues) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: `https://example.test/${issue.number}`, title: issue.id, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(issue.id, { stage: issue.id.startsWith("child") ? "build" : "design", state: issue.state, warning: `${issue.state} reason` });
    }
    store.replaceRelationships("child-one", { parentId: "blocked-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-two", { parentId: "input-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-three", { parentId: "error-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-four", { parentId: "intervention-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-five", { parentId: "rejected-parent", siblingOrder: 1 }, []);
    const writes: string[][] = [];
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write(record) { records.push(record); } }] });
    const source = {
      async listSubIssues(_address: string, number: number) {
        const childId = new Map([
          [1, "child-one"], [2, "child-two"], [5, "child-three"], [6, "child-four"], [7, "child-five"],
        ]).get(number);
        return sourceIssues.filter((issue) => issue.id === childId).map((issue) => ({ ...issue, url: `https://example.test/${issue.number}`, title: issue.id, body: "", state: "open" as const, stateReason: null, updatedAt: "2026-01-01T00:00:00Z" }));
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { writes.push([...labels]); },
    };
    const service = new ConveyorService(config, store, source as never);
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");
    expect(writes).toEqual([]);
    for (const [parentId, state, childId] of [
      ["blocked-parent", "blocked", "child-one"],
      ["input-parent", "needs-input", "child-two"],
      ["error-parent", "error", "child-three"],
      ["intervention-parent", "needs-intervention", "child-four"],
      ["rejected-parent", "rejected", "child-five"],
    ] as const) {
      expect(store.getIssue(parentId)).toMatchObject({ projectedStage: "design", projectedState: state, warning: `${state} reason` });
      expect(store.listStageTransitions(parentId)).toEqual([]);
      expect(store.listChildren(parentId).map((child) => child.issueId)).toEqual([childId]);
    }
    expect(records.filter((record) => record.message.includes("roll-up"))).toEqual([]);
    store.close();
  });

  test("leaves an active parent's question and projection untouched while externally linked children reconcile", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-parked-parent-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { "needs-input": "conveyor:needs-input" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "discover", run: { type: "agent", agent: "refiner" } },
            { id: "build", run: { type: "agent", agent: "refiner" } },
          ],
        },
      },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
      sources: {},
      agents: { refiner: { name: "Refiner", title: "Product Owner", runner: "codex" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash,
    });
    for (const issue of [
      { id: "parent", number: 1, title: "Parent", labels: ["conveyor", "conveyor:discover"] },
      { id: "child", number: 2, title: "Child", labels: ["conveyor", "conveyor:build"] },
    ]) {
      store.upsertIssue({
        id: issue.id, repositoryId: "repo", sourceNumber: issue.number,
        sourceUrl: `https://github.com/owner/repo/issues/${issue.number}`,
        title: issue.title, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-09-29T00:00:00Z",
      });
      store.setIssueProjection(issue.id, { stage: issue.id === "parent" ? "discover" : "build", state: "active", warning: null });
    }
    store.createRun({ id: "parent-run", issueId: "parent", stageId: "discover", attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-09-29T00:00:00Z" });
    store.openQuestion({
      issueId: "parent", runId: "parent-run", prompt: "Which scope?", reason: "A decision is needed", options: ["small", "large"], allowFreeText: false,
    });
    const writes: string[][] = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1 ? [{
          id: "github:owner/repo#2", number: 2, url: "https://github.com/owner/repo/issues/2", title: "Child", body: "",
          state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:build"], updatedAt: "2026-09-29T00:00:00Z",
        }] : [];
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { writes.push([...labels]); },
    };
    const service = new ConveyorService(config, store, source as never);

    await (service as unknown as {
      reconcileRelationships(repositoryId: string, address: string): Promise<void>;
    }).reconcileRelationships("repo", "owner/repo");

    expect(store.listChildren("parent")).toEqual([{ issueId: "child", siblingOrder: 1 }]);
    expect(store.getIssue("parent")).toMatchObject({ projectedStage: "discover", projectedState: "active" });
    expect(writes).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").questions.map((question) => question.prompt)).toEqual(["Which scope?"]);

    // Paused, offboarded, or closed items keep their question, but no longer ask the owner.
    const parent = {
      id: "parent", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://github.com/owner/repo/issues/1",
      title: "Parent", body: "", sourceUpdatedAt: "2026-09-29T00:00:00Z",
    };
    store.upsertIssue({ ...parent, sourceState: "open", labels: [] });
    expect(dashboardViews(service).dashboard("csrf").questions).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    store.setIssueProjection("parent", { stage: null, state: "unlisted", warning: null });
    expect(dashboardViews(service).dashboard("csrf").questions).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    const account = store.createDashboardUser("reader", "hash");
    store.putPushSubscription(account.id, "https://push.example/active", { p256dh: "key", auth: "secret" });
    store.setPushPreferences(account.id, { questions: true, stopped: false, done: false });
    store.recordPushEvent({ id: "parent-question", category: "questions", target: "parent" });
    await webDependenciesOf(service, {} as never, "reader", {
      publicKey: "public", privateKey: "private", subject: "mailto:ops@example.test",
    }).dispatchPushEvents?.();
    expect(store.pendingPushEvents()).toEqual([{ id: "parent-question", category: "questions", target: "parent" }]);
    store.upsertIssue({ ...parent, sourceState: "closed", labels: ["conveyor", "conveyor:discover", "conveyor:needs-input"] });
    expect(dashboardViews(service).dashboard("csrf").questions).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    expect(store.listOpenQuestions()).toHaveLength(1);
    store.close();
  });

  test("keeps stopped first-stage backlog items on the board", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-stopped-backlog-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: {
          blocked: "conveyor:blocked",
          error: "conveyor:error",
          "needs-input": "conveyor:needs-input",
          "needs-intervention": "conveyor:needs-intervention",
          rejected: "conveyor:rejected",
        },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement", run: { type: "agent", agent: "refiner" } },
            { id: "implementation", run: { type: "agent", agent: "implementer" } },
          ],
        },
        alternate: {
          stages: [
            { id: "triage", run: { type: "agent", agent: "triager" } },
            { id: "refinement", run: { type: "agent", agent: "refiner" } },
          ],
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" },
        alternate: { source: "github", address: "owner/alternate", folder: root, pipeline: "alternate" },
      },
      sources: {},
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash,
    });
    store.upsertRepository({
      id: "alternate", configName: "alternate", source: "github", address: "owner/alternate", folder: root, configHash: config.hash,
    });

    const stoppedStates = ["needs-input", "needs-intervention", "blocked", "error", "rejected"] as const;
    for (const [index, state] of stoppedStates.entries()) {
      const id = `stopped-${state}`;
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: index + 1, sourceUrl: `https://github.com/owner/repo/issues/${index + 1}`,
        title: `Stopped ${state}`, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setIssueProjection(id, { stage: "refinement", state, warning: null });
      store.setStageState({
        issueId: id,
        stageId: "refinement",
        status: state === "needs-input" ? "ready" : state,
        feedbackCycle: 0,
        configHash: config.hash,
      });
      const enrollment = store.activateEnrollment(id);
      store.recordWorkspace({
        id: `workspace-${state}`,
        enrollmentId: enrollment.id,
        path: path.join(root, `workspace-${state}`),
        branch: `conveyor/${index + 1}-stopped-${state}`,
        status: "active",
      });
    }
    store.openQuestion({
      issueId: "stopped-needs-input", runId: null, prompt: "Which scope?", reason: "A decision is needed", options: [], allowFreeText: true,
    });

    store.upsertIssue({
      id: "conflicting", repositoryId: "repo", sourceNumber: 6, sourceUrl: "https://github.com/owner/repo/issues/6",
      title: "Conflicting labels", body: "", sourceState: "open",
      labels: ["conveyor", "conveyor:refinement", "conveyor:implementation"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("conflicting", { stage: "refinement", state: "blocked", warning: null });
    store.setStageState({ issueId: "conflicting", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.upsertIssue({
      id: "closed", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://github.com/owner/repo/issues/7",
      title: "Closed", body: "", sourceState: "closed", labels: ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("closed", { stage: "refinement", state: "blocked", warning: null });
    store.setStageState({ issueId: "closed", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.upsertIssue({
      id: "unenrolled", repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://github.com/owner/repo/issues/8",
      title: "Unenrolled", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("unenrolled", { stage: "refinement", state: "blocked", warning: null });
    store.setStageState({ issueId: "unenrolled", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.upsertIssue({
      id: "wrong-first-stage", repositoryId: "alternate", sourceNumber: 9, sourceUrl: "https://github.com/owner/alternate/issues/9",
      title: "Stopped at a non-first stage", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("wrong-first-stage", { stage: "refinement", state: "needs-input", warning: null });
    store.setStageState({ issueId: "wrong-first-stage", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const alternateEnrollment = store.activateEnrollment("wrong-first-stage");
    store.recordWorkspace({
      id: "workspace-wrong-first-stage", enrollmentId: alternateEnrollment.id, path: path.join(root, "workspace-wrong-first-stage"),
      branch: "conveyor/9-wrong-first-stage", status: "active",
    });

    const service = new ConveyorService(config, store, {} as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const reloaded = dashboardViews(service).dashboard("csrf");
    const boardCards = [...dashboard.backlog, ...dashboard.stages.flatMap((stage) => stage.issues)];

    expect(dashboard.backlog.map((issue) => issue.id)).toEqual(stoppedStates.map((state) => `stopped-${state}`));
    expect(boardCards).toHaveLength(stoppedStates.length);
    expect(dashboard.attention.issues.map((issue) => issue.id)).toEqual(["wrong-first-stage", "conflicting", "unenrolled"]);
    expect(dashboard.needsYou).toEqual(expect.arrayContaining(stoppedStates.map((state) => expect.objectContaining({
      id: `stopped-${state}`, state,
    }))));
    expect(dashboard.needsYou.filter((issue) => issue.id === "stopped-needs-input")).toHaveLength(1);
    expect(boardCards).toEqual(expect.arrayContaining(stoppedStates.map((state) => expect.objectContaining({
      id: `stopped-${state}`, state, needsAttention: true,
    }))));
    expect(dashboard.questions).toEqual([expect.objectContaining({ issueId: "stopped-needs-input", prompt: "Which scope?" })]);
    expect(dashboard.counts).toEqual({ board: stoppedStates.length, attention: dashboard.attention.totalIssues });
    expect(dashboard.counts.board).toBe(dashboard.backlog.length + dashboard.stages.reduce(
      (total, stage) => total + stage.totalIssues,
      0,
    ));
    expect(dashboard.counts.attention).toBe(dashboard.attention.totalIssues);
    expect(reloaded.backlog.map((issue) => issue.id)).toEqual(dashboard.backlog.map((issue) => issue.id));
    expect(store.getIssue("stopped-needs-input")).toMatchObject({
      labels: ["conveyor"], projectedStage: "refinement", projectedState: "needs-input",
    });
    store.close();
  });

  test("keeps closed post-merge stopped work in Needs you", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-post-merge-attention-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      ...configSchema.parse({
        settings: {
          database: path.join(root, "conveyor.sqlite"),
          logs: path.join(root, "logs"),
          workspaces: path.join(root, "workspaces"),
          artifacts: path.join(root, "artifacts"),
        },
        web: {},
        sources: {},
        agents: {},
        labels: {
          enrollment: "conveyor",
          stageTemplate: "conveyor:{stage}",
          states: {
            blocked: "conveyor:blocked",
            error: "conveyor:error",
            "needs-input": "conveyor:needs-input",
            "needs-intervention": "conveyor:needs-intervention",
            rejected: "conveyor:rejected",
            done: "conveyor:done",
          },
          metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
        },
        pipelines: {
          default: {
            successStatuses: ["done"],
            failureStatuses: ["error"],
            stages: [
              { id: "implementation", run: { agent: "implementer" }, concurrency: 1 },
              { id: "merge", run: { agent: "merger" }, concurrency: 1 },
              { id: "deploy", run: { agent: "deployer" }, concurrency: 1 },
            ],
          },
        },
        repositories: { repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" } },
      }),
      hash: "config-hash",
      root,
      plans: [],
    } satisfies ConveyorConfig;
    store.upsertRepository({
      id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash,
    });

    const add = (input: {
      id: string;
      number: number;
      sourceState: "open" | "closed";
      state: string;
      enrolled: boolean;
      pullRequest: "merged" | "open" | null;
      projectedStage?: string;
    }) => {
      const warning = `Action required for ${input.id}`;
      store.upsertIssue({
        id: input.id,
        repositoryId: "repo",
        sourceNumber: input.number,
        sourceUrl: `https://example.com/issues/${input.number}`,
        title: input.id,
        body: "",
        sourceState: input.sourceState,
        labels: [
          ...(input.enrolled ? ["conveyor"] : []),
          "conveyor:deploy",
          `conveyor:${input.state}`,
        ],
        sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setIssueProjection(input.id, { stage: input.projectedStage ?? "deploy", state: input.state, warning });
      store.setStageState({ issueId: input.id, stageId: "deploy", status: input.state, feedbackCycle: 0, configHash: config.hash });
      if (!input.enrolled) return;
      store.activateEnrollment(input.id);
      if (input.pullRequest) {
        store.upsertPullRequest({
          issueId: input.id,
          id: `pr-${input.id}`,
          number: 100 + input.number,
          url: `https://example.com/pulls/${input.number}`,
          state: input.pullRequest,
          ...(input.pullRequest === "merged" ? { mergedAt: "2026-10-01T00:00:00Z" } : {}),
        });
      }
    };

    const stoppedStates = ["needs-intervention", "blocked", "error", "rejected", "needs-input"] as const;
    for (const [index, state] of stoppedStates.entries()) {
      add({
        id: `closed-${state}`,
        number: index + 1,
        sourceState: "closed",
        state,
        enrolled: true,
        pullRequest: "merged",
      });
    }
    store.openQuestion({
      issueId: "closed-needs-input",
      runId: null,
      prompt: "Which deployment target?",
      reason: "A deployment decision is needed",
      options: [],
      allowFreeText: true,
    });
    add({ id: "open-stopped", number: 6, sourceState: "open", state: "blocked", enrolled: true, pullRequest: null });
    add({ id: "closed-without-pr", number: 7, sourceState: "closed", state: "blocked", enrolled: true, pullRequest: null });
    add({ id: "closed-without-merge", number: 8, sourceState: "closed", state: "blocked", enrolled: true, pullRequest: "open" });
    add({
      id: "closed-without-workflow",
      number: 9,
      sourceState: "closed",
      state: "blocked",
      enrolled: true,
      pullRequest: "merged",
      projectedStage: "retired",
    });
    store.openQuestion({
      issueId: "closed-without-workflow",
      runId: null,
      prompt: "Should this retired work run?",
      reason: "This must not be actionable outside the configured workflow",
      options: [],
      allowFreeText: true,
    });
    add({ id: "paused", number: 10, sourceState: "closed", state: "blocked", enrolled: false, pullRequest: null });
    add({ id: "unlisted", number: 11, sourceState: "closed", state: "unlisted", enrolled: true, pullRequest: "merged" });

    const service = new ConveyorService(config, store, {} as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const filtered = dashboardViews(service).dashboard("csrf", {
      view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null,
      repositoryIds: [], q: "not on this board", state: "running", recentTypes: [], recentCursor: null,
    });

    expect(dashboard.needsYou).toEqual(expect.arrayContaining(stoppedStates.map((state, index) => expect.objectContaining({
      id: `closed-${state}`,
      state,
      reason: state === "needs-input"
        ? "A deployment decision is needed. Answer needed: Which deployment target?"
        : `Action required for closed-${state}`,
      url: `https://example.com/issues/${index + 1}`,
    }))));
    expect(dashboard.needsYou.map((issue) => issue.id).sort()).toEqual([
      ...stoppedStates.map((state) => `closed-${state}`),
      "open-stopped",
    ].sort());
    expect(dashboard.questions).toEqual([expect.objectContaining({ issueId: "closed-needs-input" })]);
    expect(dashboard.needsYou.filter((issue) => issue.id === "closed-needs-input")).toHaveLength(1);
    expect(filtered.needsYou).toEqual(dashboard.needsYou);
    expect(filtered.questions).toEqual(dashboard.questions);
    const html = renderDashboard(dashboard);
    expect(html).toContain('<span class="needs-you-count" data-needs-you-count="true">6</span>');
    expect(html).toContain('<article class="issue needs-you-card needs-you-card--blocked repo-color-1" title="repo" data-issue-id="open-stopped"');
    store.close();
  });

  test("places untouched, staged, closed, and invalid issues in distinct lanes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 3 },
      runners: { codex: { type: "codex" }, claude: { type: "claude-code" } },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement", run: { type: "agent", agent: "refiner" } },
            { id: "implementation", name: "Build", run: { type: "agent", agent: "implementer" } },
            {
              id: "ci",
              actions: [{ task: "agent.run", with: { agents: ["implementer", "refiner"] } }],
              exitGate: [{ task: "change.merged" }],
            },
          ],
        },
      },
      agents: {
        refiner: { name: "Refiner", title: "Product Owner", runner: "codex" },
        implementer: { name: "Implementer", title: "Senior Developer", runner: "claude" },
      },
      repositories: {
        earlier: { source: "github", address: "owner/earlier", folder: root, pipeline: "default" },
        repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default", extraTrustedLogins: ["reviewer[bot]"] },
      },
      sources: { github: { type: "github" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    for (let number = 1; number <= 25; number += 1) {
      const id = `github:owner/repo#${number}`;
      store.upsertIssue({
        id,
        repositoryId: "repo",
        sourceNumber: number,
        sourceUrl: `https://github.com/owner/repo/issues/${number}`,
        title: `Done issue ${number}`,
        body: "",
        sourceState: "closed",
        sourceStateReason: "completed",
        labels: ["conveyor", "conveyor:done"],
        sourceUpdatedAt: `2026-09-29T00:${String(number).padStart(2, "0")}:00Z`,
      });
      store.setIssueProjection(id, {
        stage: null,
        state: "done",
        warning: number === 1
          ? "issue was closed before a correlated Conveyor PR merge"
          : null,
      });
    }
    store.replaceRelationships(
      "github:owner/repo#25",
      { parentId: "github:owner/repo#1", siblingOrder: 1 },
      [],
    );
    store.upsertIssue({
      id: "github:owner/repo#26",
      repositoryId: "repo",
      sourceNumber: 26,
      sourceUrl: "https://github.com/owner/repo/issues/26",
      title: "Untouched backlog issue",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#26", {
      stage: "refinement",
      state: "active",
      warning: null,
    });
    store.setStageState({
      issueId: "github:owner/repo#26",
      stageId: "refinement",
      status: "ready",
      feedbackCycle: 0,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "github:owner/repo#27",
      repositoryId: "repo",
      sourceNumber: 27,
      sourceUrl: "https://github.com/owner/repo/issues/27",
      title: "Implementation issue",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#27", {
      stage: "implementation",
      state: "active",
      warning: null,
    });
    store.replaceRelationships(
      "github:owner/repo#27",
      null,
      ["github:owner/repo#1"],
    );
    store.createRun({
      id: "active-run",
      issueId: "github:owner/repo#27",
      stageId: "implementation",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: config.hash,
      startedAt: "2026-09-29T00:01:00Z",
    });
    store.appendRunEvent("active-run", "execution", { agentId: "implementer" });
    store.appendRunEvent("active-run", "harness", { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
      five_hour: { utilization: 0.14, resetsAt: "2026-10-03T18:30:00.000Z" },
    } } });
    for (let sequence = 1; sequence <= 7; sequence += 1) {
      store.appendRunEvent("active-run", "progress", { message: `Step ${sequence}` });
    }
    store.createRun({
      id: "older-run",
      issueId: "github:owner/repo#27",
      stageId: "implementation",
      attempt: 0,
      kind: "producer",
      status: "succeeded",
      configHash: config.hash,
      startedAt: "2026-09-29T00:00:30Z",
    });
    store.upsertIssue({
      id: "github:owner/repo#28",
      repositoryId: "repo",
      sourceNumber: 28,
      sourceUrl: "https://github.com/owner/repo/issues/28",
      title: "Open done issue without a stage",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:done"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#28", {
      stage: null,
      state: "done",
      warning: null,
    });
    store.upsertIssue({
      id: "github:owner/repo#29",
      repositoryId: "repo",
      sourceNumber: 29,
      sourceUrl: "https://github.com/owner/repo/issues/29",
      title: "Closed by its merged PR while delivery continues",
      body: "",
      sourceState: "closed",
      sourceStateReason: "completed",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-09-29T01:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#29", {
      stage: "implementation",
      state: "active",
      warning: null,
    });
    store.setStageState({
      issueId: "github:owner/repo#29",
      stageId: "implementation",
      status: "running",
      feedbackCycle: 0,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "github:owner/repo#30",
      repositoryId: "repo",
      sourceNumber: 30,
      sourceUrl: "https://github.com/owner/repo/issues/30",
      title: "Finished roll-up parent",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation", "conveyor:done", "conveyor:no-split"],
      sourceUpdatedAt: "2026-09-29T02:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#30", {
      stage: "implementation",
      state: "done",
      warning: null,
    });
    store.replaceRelationships(
      "github:owner/repo#27",
      { parentId: "github:owner/repo#30", siblingOrder: 1 },
      ["github:owner/repo#1"],
    );
    store.upsertIssue({
      id: "github:owner/repo#31",
      repositoryId: "repo",
      sourceNumber: 31,
      sourceUrl: "https://github.com/owner/repo/issues/31",
      title: "Waiting for CI",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-09-29T03:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#31", {
      stage: "implementation",
      state: "active",
      warning: "Waiting for CI for 7c0ea55",
    });
    store.setStageState({
      issueId: "github:owner/repo#31",
      stageId: "implementation",
      status: "ready",
      feedbackCycle: 0,
      configHash: config.hash,
    });
    store.setRepositoryTrustStatus({
      repositoryId: "repo",
      visibility: "public",
      checkedAt: "2026-09-29T03:00:00Z",
      warning: null,
    });
    new ReviewFindings(store.sqlite()).importNative("github:owner/repo#31", [{
      providerKey: "review-1",
      author: "outside-reviewer",
      trusted: false,
      body: "Never expose this skipped review body",
      url: "https://example.com/reviews/1",
      path: null,
      line: null,
      resolved: false,
    }], "head", "2026-09-29T03:00:00Z");
    const journal = store.executions();
    const epoch = journal.stageEpoch("github:owner/repo#31");
    const pending = journal.planExecution({
      itemId: "github:owner/repo#31",
      stage: "implementation",
      stageEpoch: epoch,
      attempt: 1,
      list: "exit-gate",
      taskInstanceId: "ciGate",
    }).record;
    journal.markPending(pending.id, {
      wakeAt: "2099-09-29T03:12:00Z",
      deadlineAt: "2099-09-29T12:00:00Z",
      message: "Waiting for CI for 7c0ea55",
    }, epoch);
    journal.saveCursor({
      issueId: "github:owner/repo#31",
      stage: "implementation",
      stageEpoch: epoch,
      attempt: 1,
      returns: 0,
      list: "exit-gate",
      taskInstanceId: "ciGate",
      state: "pending",
      feedback: null,
      pendingSince: "2026-09-29T03:02:00Z",
      wakeAt: "2099-09-29T03:12:00Z",
      deadlineAt: "2099-09-29T12:00:00Z",
    }, epoch);

    const service = new ConveyorService(config, store, {} as never, { harnesses: shippedHarnesses(config) });
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(root, "empty-codex-home");
    const dashboard = dashboardViews(service).dashboard("csrf", {
      view: "board",
      column: null,
      page: 1,
      doneLimit: 20,
      runId: null,
      issueId: "github:owner/repo#27",
    });
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    const implementation = dashboard.stages.find((column) => column.id === "stage:implementation");
    expect(dashboard.harnessUsage.map((harness) => harness.id)).toEqual(["codex", "claude"]);
    expect(dashboard.harnessUsage[0]?.windows).toEqual({});
    expect(dashboard.harnessUsage[1]?.windows.fiveHour?.remaining).toBeCloseTo(86);

    expect(dashboard.stages.map((column) => column.name)).toEqual(["Refinement", "Build", "CI"]);
    expect(implementation).toMatchObject({
      actors: [{ type: "agent", name: "Implementer", title: "Senior Developer" }],
      totalIssues: 4,
      page: 1,
      totalPages: 1,
    });
    expect(dashboard.stages.find((column) => column.id === "stage:ci")?.actors).toEqual([
      { type: "agent", name: "Implementer", title: "Senior Developer" },
      { type: "agent", name: "Refiner", title: "Product Owner" },
    ]);
    expect(implementation?.issues.map((issue) => issue.number)).toEqual([27, 29, 30, 31]);
    expect(implementation?.issues[0]).toMatchObject({
      dependencies: [{ number: 1, satisfied: true }],
      working: true,
    });
    expect(implementation?.issues[1]).toMatchObject({ working: true });
    expect(implementation?.issues[2]).toMatchObject({
      children: [expect.objectContaining({ number: 27, satisfied: false })],
    });
    expect(implementation?.issues[3]).toMatchObject({
      activity: "implementation › ciGate",
      waiting: {
        reason: "Waiting for CI for 7c0ea55",
        since: "2026-09-29T03:02:00Z",
        nextCheckAt: "2099-09-29T03:12:00Z",
        deadline: "2099-09-29T12:00:00Z",
      },
    });
    expect(dashboardViews(service).issueJourney("github:owner/repo#31")).toMatchObject({
      now: {
        stage: "implementation",
        state: "waiting",
        reason: "Waiting for CI for 7c0ea55",
        since: "2026-09-29T03:02:00Z",
      },
      skippedReviews: [{
        author: "outside-reviewer",
        url: "https://example.com/reviews/1",
        skippedAt: "2026-09-29T03:00:00Z",
        active: true,
      }],
    });
    expect(JSON.stringify(dashboardViews(service).issueJourney("github:owner/repo#31"))).not.toContain("Never expose this skipped review body");
    const findingStore = new ReviewFindings(store.sqlite());
    findingStore.importNative("github:owner/repo#31", [{
      providerKey: "thread:T9", author: "owner", trusted: true, body: "Rename this", url: "https://example.com/reviews/2", path: "a.ts", line: 4, resolved: false,
    }], "head", "2026-09-29T03:01:00Z");
    const finding = findingStore.list("github:owner/repo#31").find((f) => f.providerKey === "thread:T9")!;
    expect(dashboardViews(service).issueJourney("github:owner/repo#31")?.findings).toEqual([
      { id: finding.id, type: "general", state: "open", author: "owner", location: "a.ts:4", url: "https://example.com/reviews/2", summary: "Rename this" },
    ]);
    const reclassifications = () => store.events().read({ type: "finding.changed" }).filter((event) => (event.payload as { change: string }).change === "reclassified");
    const superuser = { kind: "user" as const, id: "operator", name: "operator", role: "superuser" as const };
    await service.commands.dispatch("finding.reclassify", { issueId: "github:owner/repo#31", findingId: finding.id, type: "security" }, superuser);
    expect(findingStore.get("github:owner/repo#31", finding.id)).toMatchObject({ type: "security", body: "Rename this", url: "https://example.com/reviews/2" });
    expect(reclassifications().map((event) => event.payload)).toEqual([{ findingId: finding.id, type: "security", change: "reclassified" }]);
    await service.commands.dispatch("finding.reclassify", { issueId: "github:owner/repo#31", findingId: finding.id, type: "security" }, superuser);
    expect(reclassifications()).toHaveLength(1);
    await expect(service.commands.dispatch("finding.reclassify", { issueId: "github:owner/repo#31", findingId: finding.id, type: "bug" }, { ...superuser, role: "user" })).rejects.toThrow();
    expect(findingStore.get("github:owner/repo#31", finding.id)?.type).toBe("security");
    store.setIssueProjection("github:owner/repo#31", {
      stage: null,
      state: "unlisted",
      warning: null,
    });
    const repositoryDetail = dashboardViews(service).dashboard("csrf", {
      view: "repository",
      repositoryId: "repo",
      column: null,
      page: 1,
      doneLimit: 20,
      runId: null,
      issueId: null,
    }).repositories.find((repository) => repository.id === "repo");
    expect(repositoryDetail?.skippedReviewItems).toContainEqual({
      number: 31,
      title: "Waiting for CI",
      count: 1,
    });
    expect(dashboardViews(service).issueJourney("github:owner/repo#31")).toMatchObject({
      skippedReviews: [{ author: "outside-reviewer", url: "https://example.com/reviews/1" }],
    });
    expect(await webDependenciesOf(service, {} as never, "operator").getIssueRoute({ repository: "repo", number: 31 }))
      .toEqual({ id: "github:owner/repo#31", repository: "repo", number: 31 });
    const offboardedDashboard = dashboardViews(service).dashboard("csrf", {
      view: "repository",
      repositoryId: "repo",
      column: null,
      page: 1,
      doneLimit: 20,
      runId: null,
      issueId: "github:owner/repo#31",
    });
    // An item that left Conveyor has no card, not even a read-only history one.
    expect(offboardedDashboard.selectedIssue).toBeNull();
    expect(dashboardViews(service).issueDetails("csrf", "github:owner/repo#31")).toBeNull();
    expect(dashboard.repositories.find((repository) => repository.id === "repo")?.trust).toEqual({
      visibility: "public",
      checkedAt: "2026-09-29T03:00:00Z",
      warning: null,
      permissionThreshold: "write, maintain, or admin",
      extraTrustedLogins: ["reviewer[bot]"],
      ignoredInputCategories: ["native review findings", "post-enrollment issue title and body edits", "enrollment labels"],
    });
    expect(dashboard.activeWork).toMatchObject({
      runnerCount: 2,
      runnerCapacity: 3,
      runs: [
        { id: "active-run", issueNumber: 27, stageId: "implementation", kind: "producer", repositoryColor: 2 },
        { issueNumber: 29, stageId: "implementation", kind: "orchestration", repositoryColor: 2 },
      ],
    });
    const boardCards = [...dashboard.stages.flatMap((stage) => stage.issues), ...dashboard.backlog];
    const boardCard = boardCards.find((card) => card.repository === "repo");
    expect(boardCard).toBeDefined();
    for (const run of dashboard.activeWork.runs) expect(run.repositoryColor).toBe(boardCard!.repositoryColor);
    expect(dashboard.selectedIssue).toMatchObject({
      id: "github:owner/repo#27",
      repository: "repo",
      repositoryColor: 2,
    });
    const activity = dashboardViews(service).issueActivity("github:owner/repo#27");
    expect(activity).toMatchObject({ issueId: "github:owner/repo#27", runs: [{ id: "active-run" }], nextRunBefore: "active-run" });
    expect(activity?.runs).toHaveLength(1);
    expect(activity?.runs[0]?.events).toHaveLength(5);
    expect(activity?.runs[0]?.events[0]).toMatchObject({ type: "progress", payload: { message: "Step 7" } });
    // The Technical logs load the list first: more runs to a page, and no events until a run is opened.
    const list = dashboardViews(service).issueActivity("github:owner/repo#27", undefined, { runsOnly: true })!;
    expect({ first: list.runs[0]?.id, several: list.runs.length > 1, events: list.runs.flatMap((run) => run.events) }).toEqual({ first: "active-run", several: true, events: [] });
    expect(dashboard.backlog.map((issue) => issue.number)).toEqual([26]);
    expect(dashboard.done).toMatchObject({ totalIssues: 25 });
    expect(dashboard.done.issues).toHaveLength(20);
    expect(dashboard.done.issues[0]).toMatchObject({ number: 25, state: "completed", tone: "success", inconsistent: false, noSplit: false });
    expect(dashboard.done.issues.some((issue) => issue.number === 30)).toBe(false);
    expect(dashboard.attention).toMatchObject({ name: "Label problems", totalIssues: 1 });
    expect(dashboard.attention.issues[0]).toMatchObject({ number: 28, reason: "No valid configured stage label is present." });
    expect(dashboard.counts).toEqual({ board: 5, attention: 1 });
    // An issue whose stage labels cannot be read needs a person: Needs you lists it as blocked, with the label problem as its reason.
    expect(dashboard.needsYou.filter((issue) => issue.number === 28)).toEqual([expect.objectContaining({ number: 28, reason: "No valid configured stage label is present." })]);
    expect(needsYouEntry(renderDashboard(dashboard), 28)).toMatch(/needs-you-kind--blocked">Blocked<[\s\S]*No valid configured stage label is present\./);

    const expanded = dashboardViews(service).dashboard("csrf", {
      view: "board",
      column: null,
      page: 1,
      doneLimit: 40,
      runId: null,
      issueId: null,
    });
    expect(expanded.done.issues).toHaveLength(25);
    await service.close();
    store.close();
  });

  test("shows the jobs of each worker on the item they run for and in the list of workers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-workers-"));
    temporaryDirectories.push(root);
    const config = dashboardResumeConfig(root);
    const store = await ConveyorStore.open(config.settings.database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "github:owner/my-app#31", repositoryId: "repo", sourceNumber: 31, sourceUrl: "https://github.com/owner/my-app/issues/31",
      title: "Runs on a worker", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z",
    });
    store.setIssueProjection("github:owner/my-app#31", { stage: "refinement", state: "active", warning: null });
    const service = new ConveyorService(config, store, {} as never);
    const workers = store.workers();
    for (const name of ["pi", "idle"]) {
      workers.createEnrollment(name, `hash-${name}`, new Date(Date.now() + 60_000).toISOString());
      workers.join(`hash-${name}`, `key-${name}`);
    }
    const pi = workers.list().find(({ name }) => name === "pi")!;
    workers.setPresence(pi.id, "connected", { protocol: 2, version: "1.0.0", architecture: "arm64", slots: 4, engine: null, harnesses: {} });
    const lease = workers.grantLease(pi.id, "job", { repositoryId: "repo", itemId: "github:owner/my-app#31", stageId: "verify", stepId: "check" })!;
    store.stepExecutions().start({ itemId: "github:owner/my-app#31", stageId: "verify", stepId: "check", kind: "script", machine: { kind: "worker", workerId: pi.id, name: "pi" } });
    // The Journey no longer lists steps on workers: Activity does.
    const journey = dashboardViews(service).issueJourney("github:owner/my-app#31");
    expect(journey).not.toHaveProperty("workerJobs");
    const web = createWebHandler(webDependenciesOf(service, createWebAuth({ username: "operator", passwordHash: hashPassword("pw", { salt: "0123456789abcdef" }), sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", secureCookies: false }), "operator"));
    const login = await web(new Request("http://localhost/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: "operator", password: "pw" }) }));
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const route = await web(new Request(`http://localhost/api/issues/${encodeURIComponent("github:owner/my-app#31")}/journey`, { headers: { cookie } }));
    expect(route.status).toBe(200);
    expect(Object.keys(await route.json() as object)).not.toContain("workerJobs");
    Object.assign(config, { workers: { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 15_000, leaseMs: 300_000, machines: { pi: { publicRepositories: false, slots: 2 } } } });
    const listed = dashboardViews(service).dashboard("csrf").workers!;
    expect(listed.find(({ name }) => name === "pi")).toMatchObject({
      slots: 2, architecture: "arm64", jobs: [{ id: lease.id, repository: "repo", issueNumber: 31, stageId: "verify", stepId: "check", since: lease.grantedAt }],
    });
    expect(listed.find(({ name }) => name === "idle")).toMatchObject({ slots: null, jobs: [], drained: false });
    workers.setDrained(pi.id, true);
    expect(dashboardViews(service).dashboard("csrf").workers!.find(({ name }) => name === "pi")).toMatchObject({ presence: "connected", drained: true });
    store.close();
  });

  test("keeps every open card while filtering Done text and repositories before its limit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-board-filters-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "filters", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable" } },
      sources: { github: { type: "github" } }, runners: { codex: { type: "codex" } },
      agents: { worker: { name: "Alice", title: "Backend agent", runner: "codex" }, betaWorker: { name: "Beatrice", title: "Beta agent", runner: "codex" } },
      pipelines: {
        default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "worker" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] },
        beta: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "betaWorker" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] },
      },
      repositories: {
        alpha: { source: "github", address: "owner/alpha", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [], refinement: { fields: ["Effort"] } },
        beta: { source: "github", address: "owner/beta", folder: root, baseBranch: "main", pipeline: "beta", concurrency: 1, systemLabels: [], refinement: { fields: ["Effort"] } },
      },
    } as unknown as ConveyorConfig;
    for (const id of ["alpha", "beta"]) store.upsertRepository({ id, configName: id, source: "github", address: `owner/${id}`, folder: root, configHash: config.hash });
    const add = (id: string, repositoryId: "alpha" | "beta", number: number, state: "open" | "closed", title: string, updatedAt: string) => {
      store.upsertIssue({ id, repositoryId, sourceNumber: number, sourceUrl: `https://github.com/owner/${repositoryId}/issues/${number}`, title, body: "private body phrase", sourceState: state, sourceStateReason: state === "closed" ? "done" : null, labels: ["conveyor", "conveyor:implementation", "backend"], sourceUpdatedAt: updatedAt, issueType: "Feature" });
      store.setIssueMetadata(id, { fields: { Effort: "Large" } });
      store.setIssueProjection(id, { stage: "implementation", state: state === "closed" ? "done" : "active", warning: null });
      store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    for (let index = 1; index <= 21; index += 1) add(`open-${index}`, index % 2 ? "alpha" : "beta", index, "open", `Open ${index}`, "2026-10-01T00:00:00Z");
    add("target", "alpha", 245, "closed", "Needle title", "2026-09-01T00:00:00Z");
    for (let index = 1; index <= 21; index += 1) add(`done-${index}`, "beta", 300 + index, "closed", `Recent ${index}`, `2026-10-${String(index).padStart(2, "0")}T00:00:00Z`);
    const service = new ConveyorService(config, store, {} as never);
    const all = dashboardViews(service).dashboard("csrf");
    expect(all.stages[0]?.issues).toHaveLength(21);
    expect(all.stages[0]?.totalPages).toBe(1);
    expect((all.stages[0]?.issues.find((issue) => issue.repository === "alpha")?.searchActors ?? []).map((actor) => actor.name)).toEqual(["Alice"]);
    expect((all.stages[0]?.issues.find((issue) => issue.repository === "beta")?.searchActors ?? []).map((actor) => actor.name)).toEqual(["Beatrice"]);
    expect(all.done.issues.map((issue) => issue.id)).not.toContain("target");
    const cardCosts = spyOn(store, "costSummary");
    const beforeHistory = dashboardViews(service).dashboard("csrf");
    const cardsBeforeHistory = cardCosts.mock.calls.length;
    const visibleDoneBeforeHistory = beforeHistory.done.issues.map((issue) => issue.id);
    for (let index = 1; index <= 350; index += 1) {
      add(`history-${index}`, "beta", 1_000 + index, "closed", `Archived ${index}`, "2025-01-01T00:00:00Z");
    }
    const afterHistory = dashboardViews(service).dashboard("csrf");
    // Done history affects its count, but not the bounded card work or open-board projections.
    expect(afterHistory.done.totalIssues).toBe(beforeHistory.done.totalIssues + 350);
    expect(afterHistory.done.issues.map((issue) => issue.id)).toEqual(visibleDoneBeforeHistory);
    expect(afterHistory.counts).toEqual(beforeHistory.counts);
    expect(afterHistory.attention.totalIssues).toBe(beforeHistory.attention.totalIssues);
    expect(afterHistory.repositories.map(({ id, backlog, stages, done }) => ({ id, backlog, stages, done: id === "beta" ? done - 350 : done })))
      .toEqual(beforeHistory.repositories.map(({ id, backlog, stages, done }) => ({ id, backlog, stages, done })));
    expect(cardCosts.mock.calls.length - cardsBeforeHistory).toBe(cardsBeforeHistory);
    const filters = (q: string, repositoryIds: string[]) => ({ view: "board" as const, repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null, q, repositoryIds, state: null });
    const byNumber = dashboardViews(service).dashboard("csrf", filters("#245", []));
    expect(byNumber.done.issues.map((issue) => issue.id)).toEqual(["target"]);
    const byFieldsAndAgent = dashboardViews(service).dashboard("csrf", filters("BACKEND feature large alice", ["alpha"]));
    expect(byFieldsAndAgent.done.issues.map((issue) => issue.id)).toEqual(["target"]);
    expect(dashboardViews(service).dashboard("csrf", filters("private body phrase", [])).done.totalIssues).toBe(0);
    // The database count uses the same literal search and enrollment predicates as the rendered
    // Done cards. In particular, closed offboarded relationship stubs are not board items, and
    // SQLite LIKE metacharacters in a user query are ordinary text for the board filter.
    store.upsertIssue({ id: "unlisted", repositoryId: "beta", sourceNumber: 900, sourceUrl: "https://github.com/owner/beta/issues/900", title: "Offboarded history", body: "", sourceState: "closed", sourceStateReason: "done", labels: ["conveyor"], sourceUpdatedAt: "2026-10-03T00:00:00Z" });
    store.setIssueProjection("unlisted", { stage: "implementation", state: "unlisted", warning: null });
    add("literal-query", "beta", 901, "closed", "Literal _% query", "2026-10-03T00:00:00Z");
    add("wildcard-only", "beta", 902, "closed", "Literal AX query", "2026-10-03T00:00:00Z");
    expect(dashboardViews(service).dashboard("csrf").done.totalIssues).toBe(afterHistory.done.totalIssues + 2);
    const literalSearch = dashboardViews(service).dashboard("csrf", filters("literal _%", []));
    expect(literalSearch.done.totalIssues).toBe(1);
    expect(literalSearch.done.issues.map((issue) => issue.id)).toEqual(["literal-query"]);
    // Owner-action work belongs to its panel, not the board filter model.
    expect(byNumber.needsYou).toEqual(all.needsYou);
    store.close();
  });
});

describe("board column order", () => {
  test("columns follow the stage list with skipped stages kept, and ci-gate sits between review and merge across pipelines", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-columns-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const stage = (id: string) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] });
    const repository = (pipeline: string) => ({ source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline, concurrency: 1, systemLabels: [] });
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done", blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: {
        delivery: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "review", "merge", "cleanup"].map(stage) },
        "paid-ci-delivery": { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "review", "ci-gate", "merge", "cleanup"].map(stage) },
      },
      repositories: { one: repository("delivery"), two: repository("paid-ci-delivery") },
      agents: {},
    } as unknown as ConveyorConfig;
    const model = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf");
    expect(model.stages.map((column) => column.id)).toEqual(["refinement", "implementation", "review", "ci-gate", "merge", "cleanup"].map((id) => `stage:${id}`));
  });

  test("two repositories on one stages list, one skipping verify, show the same columns in list order", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-columns-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const stage = (id: string) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] });
    const repository = (extra: object) => ({ source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "stages", concurrency: 1, systemLabels: [], ...extra });
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done", blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { stages: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "verify", "ci-gate", "review", "merge", "cleanup"].map(stage) } },
      repositories: { gated: repository({ overrides: { stages: { "ci-gate": {} } } }), skipping: repository({ overrides: { stages: { verify: { skip: true } } } }) },
      agents: {},
    } as unknown as ConveyorConfig;
    const model = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf");
    expect(model.stages.map((column) => column.id)).toEqual(["refinement", "implementation", "verify", "ci-gate", "review", "merge", "cleanup"].map((id) => `stage:${id}`));
  });
});

describe("pause eligibility", () => {
  test("flags only open enrolled staged items as pausable and paused items as paused and resumable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-pausable-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    const add = (id: string, n: number, labels: string[], sourceState: "open" | "closed", stage: string | null, state: string) => {
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: n, sourceUrl: `https://example.com/issues/${n}`,
        title: id, body: "", sourceState, labels, sourceUpdatedAt: "2026-10-21T00:00:00Z",
      });
      store.setIssueProjection(id, { stage: stage as never, state: state as never, warning: null });
    };
    add("running", 1, ["conveyor"], "open", "refinement", "active");
    add("queued", 2, ["conveyor"], "open", "refinement", "queued");
    add("paused", 3, ["conveyor", "conveyor:paused"], "open", "refinement", "paused");
    add("backlog", 4, ["conveyor"], "open", null, "queued");
    add("closed", 5, ["conveyor"], "closed", "refinement", "active");
    add("done", 6, ["conveyor"], "open", "refinement", "done");

    const service = new ConveyorService(config, store, {} as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const cards = [
      ...dashboard.backlog, ...dashboard.attention.issues, ...dashboard.done.issues,
      ...dashboard.stages.flatMap((stage) => [...stage.issues]),
    ] as Array<{ id: string; pausable: boolean; paused: boolean; resumable: boolean }>;
    const expected: Record<string, { pausable: boolean; paused: boolean; resumable?: boolean }> = {
      running: { pausable: true, paused: false },
      queued: { pausable: true, paused: false },
      paused: { pausable: false, paused: true, resumable: true },
      backlog: { pausable: false, paused: false },
      closed: { pausable: false, paused: false },
      done: { pausable: false, paused: false },
    };
    for (const [id, flags] of Object.entries(expected)) {
      const card = cards.find((c) => c.id === id);
      if (card) expect(card).toMatchObject(flags);
      expect(dashboardViews(service).issueDetails("csrf", id)).toMatchObject(flags);
    }
    expect(cards.find((c) => c.id === "running")).toBeDefined();
    expect(cards.find((c) => c.id === "paused")).toBeDefined();
    store.close();
  });

  test("AC-1.2 AC-40.1 flags an unfinished enrolled leaf item as promotable and a promoted item as promoted, and no other", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-promotable-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    const add = (id: string, n: number, stage: string | null, state: string) => {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: n, sourceUrl: `https://example.com/issues/${n}`, title: id, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-21T00:00:00Z" });
      store.setIssueProjection(id, { stage: stage as never, state: state as never, warning: null });
    };
    add("leaf", 1, "refinement", "active");
    add("promoted", 2, "refinement", "active");
    add("parent", 3, "refinement", "active");
    add("child", 4, "refinement", "active");
    add("done", 5, "refinement", "done");
    add("backlog", 6, null, "queued");
    store.replaceRelationships("child", { parentId: "parent", siblingOrder: null }, []);
    store.promoteIssue("promoted");
    const views = dashboardViews(new ConveyorService(config, store, {} as never));
    const expected: Record<string, { promotable: boolean; promoted: boolean }> = {
      leaf: { promotable: true, promoted: false },
      promoted: { promotable: true, promoted: true },
      parent: { promotable: false, promoted: false },
      child: { promotable: true, promoted: false },
      done: { promotable: false, promoted: false },
      backlog: { promotable: false, promoted: false },
    };
    for (const [id, flags] of Object.entries(expected)) expect(views.issueDetails("csrf", id)).toMatchObject(flags);
    const dashboard = views.dashboard("csrf");
    const cards = [...dashboard.backlog, ...dashboard.attention.issues, ...dashboard.stages.flatMap((stage) => [...stage.issues])] as Array<{ id: string; promoted: boolean; promotable: boolean }>;
    expect(cards.find((card) => card.id === "promoted")).toMatchObject(expected.promoted!);
    expect(cards.find((card) => card.id === "leaf")).toMatchObject(expected.leaf!);
    store.close();
  });
});

describe("the machine of each run and step in an item's activity", () => {
  const ITEM = "github:owner/my-app#31";
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "unavailable", durationMs: 0 };
  const WORKERS = { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 15_000, leaseMs: 300_000, machines: {} };

  async function world(options: { workers: boolean; machines?: Record<string, unknown> }) {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-machines-"));
    temporaryDirectories.push(root);
    const config = dashboardResumeConfig(root);
    if (options.workers) Object.assign(config, { workers: { ...WORKERS, machines: options.machines ?? {} } });
    const store = await ConveyorStore.open(config.settings.database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: ITEM, repositoryId: "repo", sourceNumber: 31, sourceUrl: "https://example.com/31",
      title: "Runs on a worker", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z",
    });
    store.setIssueProjection(ITEM, { stage: "implementation", state: "active", warning: null });
    const service = new ConveyorService(config, store, {} as never);
    const workers = store.workers();
    let joined = 0;
    const join = (name: string) => {
      joined += 1;
      workers.createEnrollment(name, `hash-${joined}`, new Date(Date.now() + 60_000).toISOString());
      return workers.join(`hash-${joined}`, `key-${joined}`)!;
    };
    /** An agent run, recorded as run on `machine` when given. */
    const run = (id: string, startedAt: string, machine: { kind: "coordinator" } | { kind: "worker"; workerId: string; name: string } | null, outcome: "done" | "failed" | "interrupted" | "lost" = "done") => {
      store.createRun({ id, issueId: ITEM, stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: "h", startedAt });
      store.finishRun(id, { status: "succeeded", exitCode: 0, result: null, sessionId: null, usage });
      if (machine) {
        const execution = store.stepExecutions().start({ itemId: ITEM, stageId: "implementation", stepId: "implement", kind: "agent", runId: id, machine });
        store.stepExecutions().finish(execution, outcome);
      }
    };
    const step = (startedAt: string, machine: { kind: "coordinator" } | { kind: "worker"; workerId: string; name: string }, outcome: "done" | "failed" | "interrupted" | "lost" | null = "done") => {
      const id = store.stepExecutions().start({ itemId: ITEM, stageId: "verify", stepId: "check", kind: "script", machine });
      store.sqlite().query("UPDATE step_executions SET started_at = ? WHERE id = ?").run(startedAt, id);
      if (outcome) store.stepExecutions().finish(id, outcome);
      return id;
    };
    const auth = createWebAuth({ username: "operator", passwordHash: hashPassword("pw", { salt: "0123456789abcdef" }), sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", secureCookies: false });
    const web = createWebHandler(webDependenciesOf(service, auth, "operator"));
    const route = async () => {
      const login = await web(new Request("http://localhost/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: "operator", password: "pw" }) }));
      const response = await web(new Request(`http://localhost/api/issues/${encodeURIComponent(ITEM)}/activity`, { headers: { cookie: login.headers.get("set-cookie")!.split(";")[0]! } }));
      return { status: response.status, body: await response.json() as { runs: Array<Record<string, unknown>> } };
    };
    const login = async () => (await web(new Request("http://localhost/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: "operator", password: "pw" }) }))).headers.get("set-cookie")!.split(";")[0]!;
    /** The worker page's data route, signed in. */
    const workerRoute = async (name: string, query = "") => {
      const response = await web(new Request(`http://localhost/api/v1/workers/${name}${query}`, { headers: { cookie: await login() } }));
      return { status: response.status, body: response.status === 200 ? await response.json() as { worker: { id: string; name: string }; steps: Array<Record<string, unknown>>; nextBefore: string | null } : null };
    };
    /** Moves a recorded execution (of a step, or of the run) to a start time. */
    const startAt = (id: string, startedAt: string) => store.sqlite().query("UPDATE step_executions SET started_at = ? WHERE id = ? OR run_id = ?").run(startedAt, id, id);
    const workerPage = (name: string, before?: string) => dashboardViews(service).workerPage(name, before);
    return { store, service, join, run, step, route, workerRoute, workerPage, startAt, login, activity: (before?: string) => dashboardViews(service).issueActivity(ITEM, before)! };
  }

  test("an agent run on a worker names the worker, and its outcome, in the model and on the route", async () => {
    const w = await world({ workers: true });
    const pi = w.join("pi");
    w.run("run-1", "2026-12-20T10:00:00Z", { kind: "worker", workerId: pi.id, name: "pi" });
    const [first] = w.activity().runs;
    expect(first).toMatchObject({ id: "run-1", stageId: "implementation", attempt: 1, kind: "producer", status: "succeeded", outcome: "done", events: [] });
    expect(first!.machine).toEqual({ kind: "worker", name: "pi" });
    const { status, body } = await w.route();
    expect(status).toBe(200);
    expect(body.runs[0]!.machine).toEqual({ kind: "worker", name: "pi" });
    w.store.close();
  });

  test("a script step that reused a result is marked, with the original execution, on the model and on the route [AC-27.1]", async () => {
    const w = await world({ workers: true });
    const original = w.step("2026-12-20T10:00:00Z", { kind: "coordinator" });
    w.run("run-1", "2026-12-20T10:30:00Z", { kind: "coordinator" });
    const reused = w.store.stepExecutions().reuse({ itemId: ITEM, stageId: "verify", stepId: "check", attemptKey: "key-2" }, original);
    w.startAt(reused, "2026-12-20T11:00:00Z");
    const runs: ReturnType<typeof w.activity>["runs"][number][] = [];
    for (let page = w.activity(); ; page = w.activity(page.nextRunBefore!)) {
      runs.push(...page.runs);
      if (!page.nextRunBefore) break;
    }
    expect(runs.find((entry) => entry.id === reused)).toMatchObject({ kind: "script", stepId: "check", stageId: "verify", outcome: "done", reusedFrom: original });
    expect(runs.filter((entry) => entry.reusedFrom !== null).map((entry) => entry.id)).toEqual([reused]);
    expect(runs.find((entry) => entry.id === original)?.reusedFrom).toBeNull();
    expect(runs.find((entry) => entry.id === "run-1")?.reusedFrom).toBeNull();
    const { body } = await w.route();
    expect(body.runs[0]).toMatchObject({ id: reused, reusedFrom: original });
    w.store.close();
  });

  test("an agent run on the coordinator is shown as run there", async () => {
    const w = await world({ workers: true });
    w.run("run-1", "2026-12-20T10:00:00Z", { kind: "coordinator" });
    expect(w.activity().runs[0]).toMatchObject({ machine: { kind: "coordinator" }, outcome: "done" });
    w.store.close();
  });

  test("script steps are entries with stage, step, machine, times and outcome, among the runs, newest first and without gaps when paged", async () => {
    const w = await world({ workers: true });
    const pi = w.join("pi");
    w.run("run-1", "2026-12-20T10:00:00Z", { kind: "coordinator" });
    const script = w.step("2026-12-20T11:00:00Z", { kind: "worker", workerId: pi.id, name: "pi" });
    const [newest, older] = w.activity().runs.concat(w.activity(script).runs);
    expect(newest).toMatchObject({ id: script, kind: "script", stageId: "verify", stepId: "check", machine: { kind: "worker", name: "pi" }, startedAt: "2026-12-20T11:00:00Z", finishedAt: expect.any(String), outcome: "done", events: [] });
    expect(older).toMatchObject({ id: "run-1", stepId: null });

    // Twenty-one entries of both kinds, some with the same start, are each seen once, the newest first.
    const ids: string[] = [script, "run-1"];
    for (let index = 0; index < 19; index += 1) {
      const startedAt = `2026-12-20T12:${String(index - (index % 2)).padStart(2, "0")}:00Z`;
      if (index % 3 === 0) ids.push(w.step(startedAt, { kind: "coordinator" }));
      else { const id = `run-x${index}`; w.run(id, startedAt, { kind: "coordinator" }); ids.push(id); }
    }
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = w.activity(before);
      seen.push(...page.runs.map(({ id }) => id));
      if (page.nextRunBefore === null) break;
      before = page.nextRunBefore;
    }
    const starts = seen.map((id) => w.store.stepExecutions().get(id)?.startedAt ?? w.store.getRun(id)!.startedAt);
    expect(seen).toHaveLength(21);
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(starts).toEqual([...starts].sort().reverse());
    w.store.close();
  });

  test("a step that still runs has no end and no outcome, and one lost with its worker says so", async () => {
    const w = await world({ workers: true });
    const pi = w.join("pi");
    const running = w.step("2026-12-20T11:00:00Z", { kind: "worker", workerId: pi.id, name: "pi" }, null);
    const lost = w.step("2026-12-20T10:00:00Z", { kind: "worker", workerId: pi.id, name: "pi" }, "lost");
    const entries = [...w.activity().runs, ...w.activity(running).runs];
    expect(entries).toMatchObject([{ id: running, finishedAt: null, outcome: null, status: "running" }, { id: lost, outcome: "lost" }]);
    w.store.close();
  });

  test("a revoked worker, a reused name and a lease that ended later change nothing of what an entry shows", async () => {
    const w = await world({ workers: true });
    const first = w.join("pi");
    w.run("run-1", "2026-12-20T10:00:00Z", { kind: "worker", workerId: first.id, name: "pi" });
    const script = w.step("2026-12-20T11:00:00Z", { kind: "worker", workerId: first.id, name: "pi" });
    const lease = w.store.workers().grantLease(first.id, "job", { repositoryId: "repo", itemId: ITEM, stageId: "verify", stepId: "check" })!;
    w.store.workers().endLease(first.id, lease.id, "lost");
    expect(w.store.workers().revoke(first.id)).toBe(true);
    const second = w.join("pi");
    const later = w.step("2026-12-20T12:00:00Z", { kind: "worker", workerId: second.id, name: "pi" });

    const shown = [...w.activity().runs, ...w.activity(later).runs, ...w.activity(script).runs];
    expect(shown.map(({ id, machine, outcome }) => ({ id, machine, outcome }))).toEqual([
      { id: later, machine: { kind: "worker", name: "pi" }, outcome: "done" },
      { id: script, machine: { kind: "worker", name: "pi" }, outcome: "done" },
      { id: "run-1", machine: { kind: "worker", name: "pi" }, outcome: "done" },
    ]);
    expect((await w.route()).body.runs[0]!.machine).toEqual({ kind: "worker", name: "pi" });
    expect(w.store.stepExecutions().ofWorker(first.id, { limit: 20 }).executions.map(({ id }) => id).sort()).toEqual([script, w.store.stepExecutions().ofRun("run-1")!.id].sort());
    expect(w.store.stepExecutions().ofWorker(second.id, { limit: 20 }).executions.map(({ id }) => id)).toEqual([later]);
    w.store.close();
  });

  test("without a workers endpoint no entry shows a machine, whatever was recorded, and the route says null", async () => {
    const w = await world({ workers: false });
    const pi = w.join("pi");
    w.run("run-1", "2026-12-20T10:00:00Z", { kind: "worker", workerId: pi.id, name: "pi" });
    w.run("run-2", "2026-12-20T11:00:00Z", { kind: "coordinator" });
    w.run("run-3", "2026-12-20T12:00:00Z", null);
    const script = w.step("2026-12-20T13:00:00Z", { kind: "coordinator" });
    const entries = w.activity().runs.concat(w.activity(script).runs, w.activity("run-3").runs, w.activity("run-2").runs);
    expect(entries.map(({ id, machine }) => ({ id, machine }))).toEqual([
      { id: script, machine: null }, { id: "run-3", machine: null }, { id: "run-2", machine: null }, { id: "run-1", machine: null },
    ]);
    expect(entries[0]).toMatchObject({ kind: "script", stageId: "verify", stepId: "check", outcome: "done", startedAt: "2026-12-20T13:00:00Z", finishedAt: expect.any(String) });
    const { body } = await w.route();
    expect(body.runs[0]).toHaveProperty("machine", null);
    w.store.close();
  });
  describe("a worker's page", () => {
    const on = (worker: { id: string; name: string }) => ({ kind: "worker", workerId: worker.id, name: worker.name }) as const;
    const stamp = (index: number) => `2026-12-20T${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00Z`;

    test("lists the steps recorded for the worker, newest first, agent runs and scripts, without other machines' steps, on the view and the route", async () => {
      const w = await world({ workers: true });
      const pi = w.join("pi");
      const arm = w.join("arm");
      const first = w.step("2026-12-20T10:00:00Z", on(pi));
      w.run("run-1", "2026-12-20T12:00:00Z", on(pi));
      w.startAt("run-1", "2026-12-20T12:00:00Z");
      const second = w.step("2026-12-20T11:00:00Z", on(pi));
      w.step("2026-12-20T13:00:00Z", on(arm));
      w.step("2026-12-20T14:00:00Z", { kind: "coordinator" });
      const executionId = w.store.stepExecutions().ofRun("run-1")!.id;
      const view = w.workerPage("pi")!;
      expect(view.worker).toMatchObject({ id: pi.id, name: "pi" });
      expect(view.steps.map(({ id }) => id)).toEqual([executionId, second, first]);
      expect(view.steps.map(({ kind }) => kind)).toEqual(["agent", "script", "script"]);
      expect(view.nextBefore).toBeNull();
      const { status, body } = await w.workerRoute("pi");
      expect(status).toBe(200);
      expect(body).toMatchObject({ worker: { name: "pi" }, nextBefore: null });
      expect(body!.steps.map(({ id }) => id)).toEqual([executionId, second, first]);
      expect(body!.steps.map(({ kind }) => kind)).toEqual(["agent", "script", "script"]);
      w.store.close();
    });

    test("is of the worker that was not revoked: a later worker of the same name does not show the old one's steps", async () => {
      const w = await world({ workers: true });
      const old = w.join("pi");
      w.step("2026-12-20T10:00:00Z", on(old));
      w.step("2026-12-20T11:00:00Z", on(old));
      w.store.workers().revoke(old.id);
      const current = w.join("pi");
      const third = w.step("2026-12-20T12:00:00Z", on(current));
      expect(w.workerPage("pi")!.worker.id).toBe(current.id);
      expect(w.workerPage("pi")!.steps.map(({ id }) => id)).toEqual([third]);
      const route = (await w.workerRoute("pi")).body!;
      expect(route.worker.id).toBe(current.id);
      expect(route.steps.map(({ id }) => id)).toEqual([third]);
      expect(route.steps.map(({ kind }) => kind)).toEqual(["script"]);
      w.store.workers().revoke(current.id);
      expect(w.workerPage("pi")).toBeNull();
      expect((await w.workerRoute("pi")).status).toBe(404);
      expect((await w.workerRoute("ghost")).status).toBe(404);
      w.store.close();
    });

    test("AC-1.1, AC-2.1, AC-3.1: the timeline, newest first, on the model and on the route, for that worker only", async () => {
      const w = await world({ workers: true });
      const facts = (version: string) => ({ protocol: WORKER_PROTOCOL_VERSION, version, architecture: "arm64" as const, slots: 2, engine: null, harnesses: {} });
      const pi = w.join("pi");
      const kaveh = w.join("kaveh");
      const workers = w.store.workers();
      workers.setPresence(kaveh.id, "connected", facts("1.0.0"));
      workers.setPresence(pi.id, "connected", facts("1.0.0"));
      workers.setDrained(pi.id, true);
      workers.setDrained(pi.id, false);
      workers.setPresence(pi.id, "lost");
      workers.setPresence(pi.id, "connected", facts("1.1.0"));
      const expected = ["connected", "releaseChanged", "lost", "resumed", "drained", "connected"];
      const page = w.workerPage("pi")!;
      expect(page.timeline.map(({ kind }) => kind)).toEqual(expected as never);
      expect(page.timeline[1]).toMatchObject({ kind: "releaseChanged", from: "1.0.0", to: "1.1.0" });
      expect(page.timeline.every(({ at }) => new Date(at).toISOString() === at)).toBe(true);
      const { status, body } = await w.workerRoute("pi");
      expect(status).toBe(200);
      expect((body as unknown as { timeline: Array<{ kind: string }> }).timeline.map(({ kind }) => kind)).toEqual(expected);
      expect((await w.workerRoute("ghost")).status).toBe(404);
      w.store.close();
    });

    test("AC-3.5: a release from before release changes were recorded shows no release change", async () => {
      const w = await world({ workers: true });
      const pi = w.join("pi");
      w.store.workers().setPresence(pi.id, "connected", { protocol: WORKER_PROTOCOL_VERSION, version: "0.30.0", architecture: "arm64", slots: 2, engine: null, harnesses: {} });
      expect(w.workerPage("pi")!.timeline.map(({ kind }) => kind)).toEqual(["connected"]);
      w.store.close();
    });

    test("a worker that ran nothing has an empty list", async () => {
      const w = await world({ workers: true });
      w.join("pi");
      expect(w.workerPage("pi")).toMatchObject({ steps: [], nextBefore: null });
      w.store.close();
    });

    test("following nextBefore yields every step once, newest first, including steps that started together", async () => {
      const w = await world({ workers: true });
      const pi = w.join("pi");
      const arm = w.join("arm");
      const recorded: string[] = [];
      for (let index = 0; index < 45; index += 1) {
        const startedAt = stamp(Math.floor(index / 3) * 2);
        if (index % 2 === 0) recorded.push(w.step(startedAt, on(pi)));
        else { w.run(`run-${index}`, startedAt, on(pi)); w.startAt(`run-${index}`, startedAt); recorded.push(w.store.stepExecutions().ofRun(`run-${index}`)!.id); }
      }
      for (let index = 0; index < 5; index += 1) w.step(stamp(index * 6 + 1), on(arm));
      const pages: string[][] = [];
      const cursors: Array<string | null> = [];
      let before: string | undefined;
      for (;;) {
        const page = w.workerPage("pi", before)!;
        pages.push(page.steps.map(({ id }) => id));
        cursors.push(page.nextBefore);
        if (page.nextBefore === null) break;
        before = page.nextBefore;
      }
      expect(pages.map((page) => page.length)).toEqual([20, 20, 5]);
      expect(cursors.map((cursor) => cursor !== null)).toEqual([true, true, false]);
      const seen = pages.flat();
      expect(new Set(seen).size).toBe(45);
      expect(new Set(seen)).toEqual(new Set(recorded));
      const starts = seen.map((id) => w.store.stepExecutions().get(id)!.startedAt);
      expect(starts).toEqual([...starts].sort().reverse());
      // The route pages the same way, by the cursors it returns itself.
      const routed: string[][] = [];
      const routeCursors: string[] = [];
      let query = "";
      for (let request = 0; ; request += 1) {
        expect(request).toBeLessThan(10);
        const route = await w.workerRoute("pi", query);
        expect(route.status).toBe(200);
        routed.push(route.body!.steps.map(({ id }) => String(id)));
        if (route.body!.nextBefore === null) break;
        expect(routeCursors).not.toContain(route.body!.nextBefore);
        routeCursors.push(route.body!.nextBefore);
        query = `?before=${route.body!.nextBefore}`;
      }
      expect(routed).toEqual(pages);
      expect(routeCursors).toHaveLength(2);
      w.store.close();
    });

    test("exactly one page offers no older page, one more offers one", async () => {
      const w = await world({ workers: true });
      const pi = w.join("pi");
      const arm = w.join("arm");
      for (let index = 0; index < 20; index += 1) w.step(stamp(index), on(pi));
      for (let index = 0; index < 21; index += 1) w.step(stamp(index), on(arm));
      expect(w.workerPage("pi")).toMatchObject({ nextBefore: null });
      expect(w.workerPage("pi")!.steps).toHaveLength(20);
      const page = w.workerPage("arm")!;
      expect(page.steps).toHaveLength(20);
      expect(page.nextBefore).not.toBeNull();
      const last = w.workerPage("arm", page.nextBefore!)!;
      expect(last.steps).toHaveLength(1);
      expect(last.nextBefore).toBeNull();
      w.store.close();
    });

    test("a cursor that is another worker's step, or unknown, gives an empty page", async () => {
      const w = await world({ workers: true });
      const pi = w.join("pi");
      const arm = w.join("arm");
      w.step("2026-12-20T10:00:00Z", on(pi));
      const foreign = w.step("2026-12-20T11:00:00Z", on(arm));
      for (const before of [foreign, "missing-id"]) {
        expect(w.workerPage("pi", before)).toMatchObject({ steps: [], nextBefore: null });
        const route = await w.workerRoute("pi", `?before=${before}`);
        expect(route.status).toBe(200);
        expect(route.body).toMatchObject({ steps: [], nextBefore: null });
      }
      w.store.close();
    });

    test("each step carries its item, stage, step, start and duration; one that still runs has no end", async () => {
      const w = await world({ workers: true });
      const pi = w.join("pi");
      const finished = w.step("2026-12-20T11:00:00Z", on(pi));
      w.store.sqlite().query("UPDATE step_executions SET finished_at = ? WHERE id = ?").run("2026-12-20T11:01:30Z", finished);
      const running = w.step("2026-12-20T12:00:00Z", on(pi), null);
      const [newest, older] = (await w.workerRoute("pi")).body!.steps;
      expect(older).toMatchObject({ id: finished, repository: "repo", issueNumber: 31, stageId: "verify", stepId: "check", kind: "script", startedAt: "2026-12-20T11:00:00Z", finishedAt: "2026-12-20T11:01:30Z", durationMs: 90_000 });
      expect(newest).toMatchObject({ id: running, finishedAt: null, durationMs: null, outcome: null });
      expect(w.workerPage("pi")!.steps).toEqual([expect.objectContaining({ id: running, durationMs: null }), expect.objectContaining({ id: finished, durationMs: 90_000 })]);
      w.store.close();
    });

    test("each step shows the outcome of its execution record, whatever the agent run says, and a step lost with its worker as lost", async () => {
      const w = await world({ workers: true });
      const pi = w.join("pi");
      const done = w.step("2026-12-20T10:00:00Z", on(pi), "done");
      const failed = w.step("2026-12-20T11:00:00Z", on(pi), "failed");
      const interrupted = w.step("2026-12-20T12:00:00Z", on(pi), null);
      w.store.stepExecutions().interruptUnfinished();
      const lost = w.step("2026-12-20T13:00:00Z", on(pi), "lost");
      w.run("run-1", "2026-12-20T14:00:00Z", on(pi), "failed");
      w.startAt("run-1", "2026-12-20T14:00:00Z");
      expect(w.store.getRun("run-1")!.status).toBe("succeeded");
      const runExecution = w.store.stepExecutions().ofRun("run-1")!.id;
      const expected = [[runExecution, "failed"], [lost, "lost"], [interrupted, "interrupted"], [failed, "failed"], [done, "done"]];
      expect(w.workerPage("pi")!.steps.map(({ id, outcome }) => [id, outcome])).toEqual(expected);
      expect((await w.workerRoute("pi")).body!.steps.map(({ id, outcome }) => [id, outcome])).toEqual(expected);
      w.store.close();
    });

    test("the System panel's line counts the workers that were not revoked and the slots of the connected ones, through slotsOf", async () => {
      const w = await world({ workers: true, machines: { pi: { slots: 1, publicRepositories: false } } });
      const facts = (slots: number) => ({ protocol: 2, version: "1.0.0", architecture: "arm64" as const, slots, engine: null, harnesses: {} });
      const pi = w.join("pi");
      const arm = w.join("arm");
      const old = w.join("old");
      w.store.workers().setPresence(pi.id, "connected", facts(4));
      w.store.workers().setPresence(arm.id, "connected", facts(3));
      w.store.workers().setPresence(old.id, "connected", facts(2));
      w.store.workers().revoke(old.id);
      w.store.workers().grantLease(pi.id, "job", { repositoryId: "repo", itemId: ITEM, stageId: "verify", stepId: "check" });
      w.store.workers().grantLease(arm.id, "orphan");
      const model = dashboardViews(w.service).dashboard("csrf");
      expect(model.workers!.map(({ name }) => name)).toEqual(["arm", "pi"]);
      expect(model.workers!.find(({ name }) => name === "pi")!.slots).toBe(1);
      const html = renderDashboard({ ...model, view: "status" });
      expect(model.workers!.find(({ name }) => name === "arm")).toMatchObject({ leases: 1, jobs: [] });
      // The Status page lists each worker that was not revoked with its jobs out of its slots.
      const entry = (name: string) => html.slice(html.indexOf(`>${name}</a></h3>`), html.indexOf("</article>", html.indexOf(`>${name}</a></h3>`)));
      expect(entry("pi")).toContain("<dt>Jobs</dt><dd>1 of 1</dd>");
      expect(entry("arm")).toContain("<dt>Jobs</dt><dd>1 of 3</dd>");
      expect(html).not.toContain(">old</a></h3>");
      w.store.close();
    });
  });
});

describe("the load of each worker on the dashboard and on its page", () => {
  const sample = (cpuLoad: number, used: number, free: number) => ({ cpuLoad, memoryUsedBytes: used, memoryTotalBytes: 8 * 1024 ** 3, diskFreeBytes: free, diskTotalBytes: 200 * 1024 ** 3 });
  const GIB = 1024 ** 3;
  const HOUR = 3_600_000;
  const NOW = new Date();
  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

  async function world() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-load-"));
    temporaryDirectories.push(root);
    const config = dashboardResumeConfig(root);
    Object.assign(config, { workers: { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 15_000, leaseMs: 300_000, machines: {} } });
    const store = await ConveyorStore.open(config.settings.database);
    const service = new ConveyorService(config, store, {} as never);
    let joined = 0;
    const join = (name: string) => {
      joined += 1;
      store.workers().createEnrollment(name, `hash-${joined}`, new Date(Date.now() + 60_000).toISOString());
      return store.workers().join(`hash-${joined}`, `key-${joined}`)!;
    };
    const views = dashboardViews(service);
    const page = (name: string) => views.workerPage(name, undefined, NOW)!;
    /** The worker's page as the browser draws it. */
    const html = (name: string) => renderDashboard({ ...views.dashboard("csrf"), view: "worker", workerPage: page(name), now: NOW.toISOString() });
    return { store, join, views, page, html };
  }

  test("each worker carries its newest report and the time of it; a worker without reports carries none [AC-1.2, AC-2.3]", async () => {
    const w = await world();
    const pi = w.join("pi");
    w.join("old");
    w.store.workers().recordLoad(pi.id, sample(0.2, 2 * GIB, 100 * GIB), ago(10 * 60_000));
    w.store.workers().recordLoad(pi.id, sample(0.5, 3 * GIB, 120 * GIB), ago(2 * 60_000));
    const workers = w.views.dashboard("csrf").workers!;
    expect(workers.find(({ name }) => name === "pi")!.load).toMatchObject({ at: ago(2 * 60_000), cpuLoad: 0.5, memoryUsedBytes: 3 * GIB, diskFreeBytes: 120 * GIB });
    expect(workers.find(({ name }) => name === "old")!.load).toBeNull();
    w.store.close();
  });

  test("the 24 hour series holds a report 23 h 59 min old and not one 24 h 1 min old [AC-5.2]", async () => {
    const w = await world();
    const pi = w.join("pi");
    w.store.workers().recordLoad(pi.id, sample(0.3, GIB, GIB), ago(23 * HOUR + 59 * 60_000));
    w.store.workers().recordLoad(pi.id, sample(0.9, 7 * GIB, 7 * GIB), ago(24 * HOUR + 60_000));
    const { day } = w.page("pi").history!;
    expect(day.map(({ cpuLoad }) => cpuLoad)).toEqual([0.3]);
    w.store.close();
  });

  test("the 7 day series holds a report 6 d 23 h old and not one 7 d 1 h old [AC-6.2]", async () => {
    const w = await world();
    const pi = w.join("pi");
    w.store.workers().recordLoad(pi.id, sample(0.4, GIB, GIB), ago(6 * 24 * HOUR + 23 * HOUR));
    w.store.workers().recordLoad(pi.id, sample(0.8, GIB, GIB), ago(7 * 24 * HOUR + HOUR));
    expect(w.page("pi").history!.week.map(({ cpuLoad }) => cpuLoad)).toEqual([0.4]);
    w.store.close();
  });

  test("the page lists the last 24 hours and the last 7 days apart, each as a table with plain bars [AC-5.1, AC-6.1]", async () => {
    const w = await world();
    const pi = w.join("pi");
    for (const [age, cpu] of [[3 * HOUR, 0.1], [2 * HOUR, 0.2], [HOUR, 0.3], [30 * HOUR, 0.4], [3 * 24 * HOUR, 0.5], [6 * 24 * HOUR, 0.6], [8 * 24 * HOUR, 0.7]] as const) {
      w.store.workers().recordLoad(pi.id, sample(cpu, 2 * GIB, 100 * GIB), ago(age));
    }
    expect(w.page("pi").history!.day).toHaveLength(3);
    expect(w.page("pi").history!.week).toHaveLength(4);
    const html = w.html("pi");
    const day = html.slice(html.indexOf('aria-label="Last 24 hours"'), html.indexOf('aria-label="Last 7 days"'));
    const week = html.slice(html.indexOf('aria-label="Last 7 days"'), html.indexOf("<h3>Steps it ran"));
    expect(day.match(/<th scope="row"/g)).toHaveLength(3);
    expect(week.match(/<th scope="row"/g)).toHaveLength(4);
    expect(day).toContain('<span class="report-bar" style="width:');
    expect(day).not.toMatch(/<svg|<canvas|<script/);
    expect(week).toContain("50%");
    expect(week).not.toContain("70%");
    expect(day).not.toContain("40%");
    w.store.close();
  });

  test("the page counts the age of a report from the live clock, not from when it was read [AC-4.1]", async () => {
    const w = await world();
    const pi = w.join("pi");
    w.store.workers().recordLoad(pi.id, sample(0.5, GIB, GIB), ago(60_000));
    const later = new Date(NOW.getTime() + 2 * HOUR).toISOString();
    const html = renderDashboard({ ...w.views.dashboard("csrf"), view: "worker", workerPage: w.page("pi"), now: later });
    expect(html).toContain("Reported 2 h ago");
    expect(html).not.toContain("Reported 1 min ago");
    w.store.close();
  });

  test("a worker with no reports shows no values and empty periods; a worker with only recent reports shows them in both [AC-4.2, AC-5.3, AC-6.3]", async () => {
    const w = await world();
    w.join("old");
    const empty = w.html("old");
    expect(empty).toContain("No values known");
    expect(empty.match(/No values in this period/g)).toHaveLength(2);
    expect(empty).not.toContain("Reported");
    expect(empty).not.toContain('class="report-bar"');
    const pi = w.join("pi");
    w.store.workers().recordLoad(pi.id, sample(0, 0, 100 * GIB), ago(30 * 60_000));
    const recent = w.html("pi");
    expect(recent).not.toContain("No values in this period");
    expect(recent).toContain("Reported 30 min ago");
    expect(recent).not.toMatch(/NaN|Infinity|undefined/);
    expect(recent.match(/width:([\d.]+)%/g)!.every((width) => Number.parseFloat(width.slice(6)) <= 100)).toBe(true);
    w.store.close();
  });

  test("a report the store rejects never reaches the page, and reports of one period are averaged [AC-7.2]", async () => {
    const w = await world();
    const pi = w.join("pi");
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5, 1e308]) {
      expect(w.store.workers().recordLoad(pi.id, sample(bad, GIB, GIB), ago(HOUR))).toBe(false);
      expect(w.store.workers().recordLoad(pi.id, sample(0.1, bad, GIB), ago(HOUR))).toBe(false);
      expect(w.store.workers().recordLoad(pi.id, sample(0.1, GIB, bad), ago(HOUR))).toBe(false);
    }
    expect(w.page("pi").history).toEqual({ day: [], week: [] });
    w.store.workers().recordLoad(pi.id, sample(0.2, 2 * GIB, 10 * GIB), ago(30 * 60_000));
    w.store.workers().recordLoad(pi.id, sample(0.4, 4 * GIB, 20 * GIB), ago(20 * 60_000));
    expect(w.page("pi").history!.day).toMatchObject([{ memoryUsedBytes: 3 * GIB, diskFreeBytes: 15 * GIB }]);
    expect(w.page("pi").history!.day[0]!.cpuLoad).toBeCloseTo(0.3);
    w.store.close();
  });
  test("the load signature follows the newest report of any worker and ignores older ones [AC-1.2]", async () => {
    const w = await world();
    const pi = w.join("pi");
    const empty = w.views.loadSignature();
    w.store.workers().recordLoad(pi.id, sample(0.5, GIB, GIB), ago(2 * 60_000));
    const first = w.views.loadSignature();
    expect(first).not.toBe(empty);
    w.store.workers().recordLoad(pi.id, sample(0.1, GIB, GIB), ago(10 * 60_000));
    expect(w.views.loadSignature()).toBe(first);
    w.store.workers().recordLoad(pi.id, sample(0.7, GIB, GIB), ago(60_000));
    expect(w.views.loadSignature()).not.toBe(first);
    w.store.close();
  });

  /**
   * A dashboard feed over the real views whose status read is a promise the test settles itself, on a clock the test moves.
   * Nothing in a run waits on how long a real memory or disk read takes: every step is a clock move or a settled read.
   */
  async function listening() {
    const w = await world();
    const pi = w.join("pi");
    const status = await w.views.systemStatus();
    jest.useFakeTimers();
    const reads: Array<() => void> = [];
    const feed = new DashboardFeed({
      build: () => normalizeDashboard(w.views.dashboard("", { ...DASHBOARD_SNAPSHOT_SELECTION })),
      status: () => new Promise<SystemStatusViewModel>((resolve) => { reads.push(() => resolve(status)); }),
      signature: () => w.views.loadSignature(),
      settleMs: 5, maxWaitMs: 20, statusIntervalMs: 10,
    });
    const model = feed.snapshot().model;
    const loadOf = () => model.system.workers!.find(({ name }) => name === "pi")!.load;
    const kinds: string[] = [];
    const subscription = feed.subscribe((message) => {
      kinds.push(message.kind);
      if (message.kind === "patch") applyDashboardPatch(model, message.patch);
    });
    /** Settles every read that is pending and lets what waited on it run. */
    const release = async () => {
      for (const resolve of reads.splice(0)) resolve();
      await afterReactions();
    };
    const record = () => w.store.workers().recordLoad(pi.id, sample(0.6, 3 * GIB, 120 * GIB), ago(60_000));
    const finish = () => {
      subscription.unsubscribe();
      feed.close();
      w.store.close();
    };
    return { loadOf, kinds, release, record, finish, pending: () => reads.length };
  }

  test("a load report recorded while a dashboard listens reaches it as a patch with the new load [AC-1.2]", async () => {
    const d = await listening();
    expect(d.loadOf()).toBeNull();
    await advance(0);
    expect(d.pending()).toBe(1);
    d.record(); // the first read is still unsettled
    await d.release();
    await advance(10);
    expect(d.pending()).toBe(1);
    await d.release();
    await advance(5);
    expect(d.loadOf()).toMatchObject({ at: ago(60_000), cpuLoad: 0.6, memoryUsedBytes: 3 * GIB });
    d.finish();
  });

  test("the same patch arrives when the first status read had settled before the report was recorded [AC-1.2]", async () => {
    const d = await listening();
    await advance(0);
    await d.release();
    d.record(); // the next status timer is already armed
    await advance(10);
    await d.release();
    await advance(5);
    expect(d.loadOf()).toMatchObject({ at: ago(60_000), cpuLoad: 0.6, memoryUsedBytes: 3 * GIB });
    d.finish();
  });

  test("with no report recorded the same steps deliver no load patch [AC-1.2]", async () => {
    const d = await listening();
    await advance(0);
    await d.release();
    await advance(10);
    await d.release();
    await advance(5);
    expect(d.loadOf()).toBeNull();
    expect(d.kinds).not.toContain("patch");
    d.finish();
  });
});

describe("items that wait too long for their source in Needs you", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  async function world() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-awaiting-source-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), artifacts: path.join(root, "artifacts"), runners: 1 },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { stages: [
        { id: "refinement", run: { type: "agent", agent: "refiner" } },
        { id: "implementation", run: { type: "agent", agent: "implementer" } },
      ] } },
      repositories: { repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" } },
      sources: {}, agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    let number = 0;
    const enter = (id: string, status = "awaiting-source") =>
      store.setStageState({ issueId: id, stageId: "implementation", status, feedbackCycle: 0, configHash: config.hash });
    const backdate = (id: string, minutes: number): string => {
      const since = minutesAgo(minutes);
      store.sqlite().query("UPDATE stage_states SET updated_at = ? WHERE issue_id = ?").run(since, id);
      return since;
    };
    /** Adds an item at implementation whose stage state was entered `minutes` ago (null: now); returns that time. */
    const add = (id: string, minutes: number | null, options: { state?: string; status?: string; labels?: string[]; sourceState?: "open" | "closed" } = {}): string => {
      number += 1;
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/issues/${number}`, title: `Title of ${id}`, body: "",
        sourceState: options.sourceState ?? "open", labels: options.labels ?? ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setIssueProjection(id, { stage: "implementation", state: options.state ?? "active", warning: null });
      enter(id, options.status);
      return minutes === null ? store.getStageState(id)!.updatedAt : backdate(id, minutes);
    };
    const service = new ConveyorService(config, store, {} as never);
    const { views, feed } = dashboardOf(service);
    const needsYou = () => views.dashboard("csrf").needsYou.map((issue) => issue.id);
    const section = () => {
      const html = renderDashboard(views.dashboard("csrf"));
      const start = html.indexOf('class="needs-you-menu');
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf("</details>", start));
    };
    return { store, views, feed, add, enter, backdate, needsYou, section };
  }

  test("AC-4.1: an item awaiting its source for 30 minutes is listed with its stage and entry time", async () => {
    const w = await world();
    const since = w.add("waiting", 30);
    expect(w.needsYou()).toEqual(["waiting"]);
    const section = w.section();
    expect(section).toContain('data-count="1"');
    expect(section).toContain('data-needs-you-count="true">1</span>');
    expect(section).toContain('<span class="issue-number">#1</span> Title of waiting');
    expect(section).toContain(">Waiting for the source to show stage implementation</span>");
    expect(section).toMatch(new RegExp(`<span class="needs-you-since"><time datetime="${since}"`));
    expect(section).not.toContain("No items need your attention");
    // The board's card and the item opened on its own agree that it needs a person.
    const card = w.views.dashboard("csrf").stages.flatMap((stage) => stage.issues).find((issue) => issue.id === "waiting");
    expect(card).toMatchObject({ state: "active", needsAttention: true, awaitingSource: { stage: "implementation", since } });
    expect(w.views.issueDetails("csrf", "waiting")).toMatchObject({ state: "active", needsAttention: true, awaitingSource: { stage: "implementation", since } });
    w.store.close();
  });

  test("AC-4.2: a stopped item that also awaits its source is listed once, with its stop reason and its wait", async () => {
    const w = await world();
    const since = w.add("both", 20, { state: "blocked" });
    w.add("stopped", 20, { state: "blocked", status: "blocked" });
    w.add("ready", 120, { status: "ready" });
    expect(w.needsYou().sort()).toEqual(["both", "stopped"]);
    const section = w.section();
    expect(section).toContain('data-count="2"');
    expect(section).toContain('data-needs-you-count="true">2</span>');
    expect(section.match(/Title of both/g)).toHaveLength(1);
    expect(section.match(/Title of stopped/g)).toHaveLength(1);
    expect(section).not.toContain("Title of ready");
    // Both are marked Blocked; the one that also waits says what it waits for, the other what stopped it.
    expect(section.match(/needs-you-kind--blocked">Blocked</g)).toHaveLength(2);
    expect(section.match(/put right\.<\/span>/g)).toHaveLength(1);
    expect(section.match(/>Waiting for the source to show stage implementation<\/span>/g)).toHaveLength(1);
    expect(section).toContain(since);
    expect(w.views.issueDetails("csrf", "both")).toMatchObject({ blocked: true, awaitingSource: { stage: "implementation", since } });
    w.store.close();
  });

  test("AC-4.3: an item without the enrollment label, a closed one without a merged change and a paused one are not listed", async () => {
    const w = await world();
    w.add("unenrolled", 60, { labels: [] });
    w.add("closed", 60, { sourceState: "closed" });
    w.add("paused", 60, { state: "paused" });
    expect(w.needsYou()).toEqual([]);
    w.store.close();
  });

  test("AC-5.1: items awaiting their source for 14 minutes, or since just now, are not listed", async () => {
    const w = await world();
    w.add("fresh", null);
    w.add("short", 14);
    expect(w.needsYou()).toEqual([]);
    const section = w.section();
    expect(section).toContain('data-count="0"');
    expect(section).not.toContain("data-needs-you-count");
    expect(section).toContain("No items need your attention right now.");
    expect(section).not.toContain("Title of");
    w.store.close();
  });

  test("AC-5.2: the same item is listed once its wait is 16 minutes old, not at 14", async () => {
    const w = await world();
    w.add("waiting", 14);
    expect(w.needsYou()).toEqual([]);
    w.backdate("waiting", 16);
    expect(w.needsYou()).toEqual(["waiting"]);
    w.store.close();
  });

  test("AC-5.3: the live model marks the item at 20 minutes as needing you, and not the one at 5", async () => {
    const w = await world();
    const since = w.add("long", 20);
    w.add("short", 5);
    const { items } = normalizeDashboard(w.views.dashboard("", { ...DASHBOARD_SNAPSHOT_SELECTION }));
    expect(items.long).toMatchObject({ needsYou: true, awaitingSource: { stage: "implementation", since } });
    expect(items.short).toMatchObject({ needsYou: false, awaitingSource: null });
    w.store.close();
  });

  test("AC-5.4: an open dashboard is sent the item when only time has passed, and its removal when the wait ends", async () => {
    jest.useFakeTimers();
    const w = await world();
    w.add("waiting", 14);
    const model = w.feed.snapshot().model;
    // The feed compares what no event reports on each status read, the first of them at once.
    const open = () => w.feed.subscribe((message) => { if (message.kind === "patch") applyDashboardPatch(model, message.patch); });
    const until = async (needsYou: boolean) => {
      await advanceUntil(() => model.items.waiting!.needsYou === needsYou, 100);
      return model.items.waiting!.needsYou;
    };
    const first = open();
    // Let the rebuild that adding the item caused pass, so that only time can cause the next one.
    for (let step = 0; step < 35; step += 1) await advance(20);
    const builds = w.feed.builds;
    for (let step = 0; step < 20; step += 1) await advance(20);
    expect(w.feed.builds).toBe(builds);
    expect(model.items.waiting!.needsYou).toBe(false);
    first.unsubscribe();
    w.backdate("waiting", 16);
    const second = open();
    expect(await until(true)).toBe(true);
    w.enter("waiting", "ready");
    expect(await until(false)).toBe(false);
    second.unsubscribe();
    w.feed.close();
    w.store.close();
  });

  test("AC-6.4: the shown entry time is unchanged after the same state is written again", async () => {
    const w = await world();
    const since = w.add("waiting", 30);
    w.enter("waiting");
    w.enter("waiting");
    expect(w.section()).toContain(`"${since}"`);
    w.store.close();
  });
});

describe("finding priorities on the Journey", () => {
  async function journeyWorld() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-journey-priority-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [
        { id: "review", name: "Review", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
        { id: "merge", name: "Merge", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://github.com/owner/repo/issues/1", title: "Item", body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:review"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
    store.setQueueRank("item", 1);
    store.setIssueProjection("item", { stage: "review", state: "active", warning: null });
    store.setStageState({ issueId: "item", stageId: "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const service = new ConveyorService(config, store, {} as never);
    return { store, service, journey: () => dashboardViews(service).issueJourney("item")! };
  }
  const create = (store: ConveyorStore, body: string, type: "bug" | "style", priority?: "P1" | "P2" | "P3") =>
    store.findings().create({ issueId: "item", runId: null, author: "reviewer", headSha: "head", body, type, ...(priority ? { priority } : {}) });

  test("the journey carries the function gate evaluations of the item", async () => {
    const { store, journey } = await journeyWorld();
    const entry = { stage: "review", list: "exit-gate" as const, gateId: "todos", gate: "todos.js#finished", result: "failed" as const, message: "Finish these todos: a", evaluatedAt: "2026-09-29T03:05:00Z" };
    store.gateEvaluations().record("item", entry);
    expect(journey().gateEvaluations).toEqual([entry]);
    store.close();
  });

  test("AC-41.1: each finding carries its priority, and one without a priority carries none", async () => {
    const { store, journey } = await journeyWorld();
    const first = create(store, "Blocking", "bug", "P1");
    const second = create(store, "Limited impact", "bug", "P2");
    store.findings().importNative("item", [{
      providerKey: "thread:T9", author: "owner", trusted: true, body: "Rename this", url: "https://example.com/reviews/2", path: "a.ts", line: 4, resolved: false,
    }], "head", "2026-09-29T03:01:00Z");
    const entries = new Map(journey().findings.map((entry) => [entry.summary, entry]));
    expect(entries.get("Blocking")!.priority).toBe("P1");
    expect(entries.get("Limited impact")!.priority).toBe("P2");
    expect(entries.get("Rename this")!.priority).toBeUndefined();
    expect([first.id, second.id]).toEqual([entries.get("Blocking")!.id, entries.get("Limited impact")!.id]);
    store.close();
  });

  test("AC-42.1: after review advanced with advisory findings open, they are listed as advisory and a resolved one as resolved", async () => {
    const { store, journey } = await journeyWorld();
    const blocking = create(store, "Blocked round 1", "bug", "P1");
    const advisory = create(store, "Style", "style", "P3");
    const unprioritized = store.findings().create({ issueId: "item", runId: null, author: "reviewer", headSha: "head", body: "Stored before priorities" });
    store.findings().resolve("item", blocking.id, "kaveh");
    // Round 1 decided with the unprioritized finding as its only blocker and the review then advanced to merge.
    store.reviewRounds().record("item", 1, "2026-10-01T01:00:00Z", [unprioritized.id]);
    store.findings().resolve("item", unprioritized.id, "kaveh");
    store.setStageState({ issueId: "item", stageId: "merge", status: "ready", feedbackCycle: 0, configHash: "config-hash" });
    const entries = new Map(journey().findings.map((entry) => [entry.summary, entry]));
    expect(entries.get("Style")).toMatchObject({ id: advisory.id, state: "open", advisory: true, priority: "P3" });
    expect(entries.get("Blocked round 1")).toMatchObject({ state: "resolved" });
    expect(entries.get("Blocked round 1")!.advisory).toBeUndefined();
    store.close();
  });

  test("AC-42.1: a P2 stops blocking after four decided rounds, and a finding reclassified as security blocks again", async () => {
    const { store, journey } = await journeyWorld();
    const p2 = create(store, "Limited", "bug", "P2");
    const listed = () => journey().findings.find((entry) => entry.id === p2.id)!;
    expect(listed().advisory).toBeUndefined();
    for (const round of [1, 2, 3, 4]) store.reviewRounds().record("item", round, "2026-10-01T01:00:00Z", []);
    expect(listed()).toMatchObject({ state: "open", advisory: true });
    store.findings().reclassify("item", p2.id, "security", "human:operator");
    expect(listed()).toMatchObject({ type: "security", priority: "P1" });
    expect(listed().advisory).toBeUndefined();
    store.close();
  });

  test("AC-42.1: a finding that blocked the last decision and is still open is not advisory", async () => {
    const { store, journey } = await journeyWorld();
    const blocker = create(store, "Still blocks", "bug", "P1");
    const p2 = create(store, "Limited", "bug", "P2");
    store.reviewRounds().record("item", 1, "2026-10-01T01:00:00Z", [blocker.id, p2.id]);
    const entries = new Map(journey().findings.map((entry) => [entry.summary, entry]));
    expect(entries.get("Still blocks")!.advisory).toBeUndefined();
    expect(entries.get("Limited")!.advisory).toBeUndefined();
    store.close();
  });
});

describe("time and usage by stage on the Journey", () => {
  async function usageWorld() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-journey-usage-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [
        { id: "build", name: "Build", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
        { id: "check", name: "Check", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const [id, number] of [["item", 1], ["other", 2]] as const) {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: "Item", body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:check"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "check", state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: "check", status: "ready", feedbackCycle: 0, configHash: config.hash });
    }
    const run = (id: string, issueId: string, stageId: string, inputTokens: number, source: "reported" | "unavailable" = "reported") => {
      store.createRun({ id, issueId, stageId, attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-10-01T10:00:00.000Z" });
      store.finishRun(id, { status: "succeeded", exitCode: 0, result: {}, sessionId: null, finishedAt: "2026-10-01T10:01:00.000Z",
        usage: { inputTokens, outputTokens: 2, cachedTokens: 1, amount: source === "reported" ? 0.5 : 0, currency: "USD", source, durationMs: 4000 } });
    };
    const service = new ConveyorService(config, store, {} as never);
    return { store, run, usage: () => dashboardViews(service).issueJourney("item")!.usage };
  }

  test("counts only the item's own runs in each stage", async () => {
    const { store, run, usage } = await usageWorld();
    run("mine", "item", "build", 100);
    run("theirs", "other", "build", 5000);
    expect(usage()).toEqual([{ stageId: "build", runs: 1, runSeconds: 4, inputTokens: 100, outputTokens: 2, cachedTokens: 1, amount: 0.5, unpricedRuns: 0, outputIncomplete: false }]);
    store.close();
  });

  test("AC-6: a stage with some unpriced runs keeps the known amount and counts them; one with none priced has no amount", async () => {
    const { store, run, usage } = await usageWorld();
    run("priced", "item", "build", 100);
    run("unpriced", "item", "check", 10, "unavailable");
    run("priced-check", "item", "check", 10);
    const byStage = new Map(usage().map((row) => [row.stageId, row]));
    expect(byStage.get("build")?.amount).toBe(0.5);
    expect(byStage.get("check")).toMatchObject({ runs: 2, amount: 0.5, unpricedRuns: 1 });
    run("none-priced", "item", "verify", 5, "unavailable");
    expect(new Map(usage().map((row) => [row.stageId, row])).get("verify")).toMatchObject({ amount: null, unpricedRuns: 1 });
    store.close();
  });

  test("AC-5.1: a stage is marked incomplete when any of its runs has a not-exact output count", async () => {
    const { store, run, usage } = await usageWorld();
    run("a", "item", "build", 100);
    run("b", "item", "build", 100);
    run("c", "item", "check", 100);
    store.sqlite().query("UPDATE usage_cost_entries SET output_exact = 0 WHERE run_id = 'b'").run();
    const byStage = new Map(usage().map((row) => [row.stageId, row]));
    expect(byStage.get("build")).toMatchObject({ runs: 2, inputTokens: 200, outputTokens: 4, outputIncomplete: true });
    expect(byStage.get("check")).toMatchObject({ outputIncomplete: false });
    store.close();
  });
});

describe("a stopped item that also has a waiting approval gate", () => {
  const STOPPED = ["blocked", "error", "needs-input", "needs-intervention", "rejected"] as const;
  async function stoppedWorld(state: string) {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-approval-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://github.com/owner/repo/issues/1", title: "Item", body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.setIssueProjection("item", { stage: "implementation", state, warning: "It stopped." });
    store.setStageState({ issueId: "item", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const service = new ConveyorService(config, store, {} as never);
    const sources = {
      ...service.dashboardSources(),
      manualGateViews: () => [{ stageId: "implementation", gateId: "ciGate", kind: "configured" as const, required: true, waiting: true, approvedBy: null, approvedAt: null }],
    };
    const module = createDashboard({ events: service.events, sources });
    return { model: module.views.dashboard("csrf"), store };
  }
  const needsYouOf = (html: string) => html.slice(html.indexOf('class="needs-you-menu'), html.indexOf("</details>", html.indexOf('class="needs-you-menu')));

  test.each(STOPPED)("%s is one stopped row with the stop marker, no Approval needed row, and a card that shows its state", async (state) => {
    const { model, store } = await stoppedWorld(state);
    const html = renderDashboard(model);
    const section = needsYouOf(html);
    expect(section).toContain('data-count="1"');
    expect(section.match(/<li /g)).toHaveLength(1);
    expect(section).toContain("andon--stop");
    expect(section).not.toContain("needs-you-item--approval");
    expect(section).not.toContain("Approval needed");
    expect(model.needsYou.map((issue) => issue.approval ?? null)).toEqual([null]);
    // As a board card the same item shows its state, never the badge: a question waits for a person, every other stop needs attention.
    const cardHtml = renderDashboard({ ...model, needsYou: [], stages: [{ ...model.stages[0]!, issues: [model.needsYou[0]!] }] });
    const start = cardHtml.indexOf('data-issue-id="item"');
    const card = cardHtml.slice(cardHtml.lastIndexOf("<article", start), cardHtml.indexOf("</article>", start));
    expect(card).toContain(state === "needs-input" ? "andon--wait" : "andon--stop");
    expect(card).not.toContain("Approval needed");
    expect(card).toMatch(/data-state-word="(Blocked|Stopped|Error|Needs input|Needs intervention|Rejected)"/);
    store.close();
  });
});

describe("implementation progress on the card", () => {
  const criteriaBody = (...lines: Array<[id: string, text: string]>) => [
    "<!-- conveyor:acceptance-criteria:start -->",
    ...lines.map(([id, text]) => `- [ ] ${text} <!-- conveyor:criterion:${id} -->`),
    "<!-- conveyor:acceptance-criteria:end -->",
  ].join("\n");
  const BODY = criteriaBody(["AC-1", "One"], ["AC-2", "Two"], ["AC-3", "Three"], ["AC-4", "[Manual] Four"]);
  const stage = (id: string, gate: string) => ({ id, run: { type: "agent", agent: "implementer" }, actions: [{ task: "agent.run" }], exitGate: [{ task: gate }], concurrency: 1, failurePolicies: {}, afterSuccess: [] });

  async function world() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-progress-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [stage("build", "workspace.pushed"), stage("inspect", "change.findingsResolved")] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    let number = 0;
    const add = (id: string, options: { body?: string; stage?: string } = {}) => {
      number += 1;
      const at = options.stage ?? "build";
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body: options.body ?? BODY, sourceState: "open", sourceStateReason: null, labels: ["conveyor", `conveyor:${at}`], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: at, state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: at, status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    const link = (id: string, criterionId: string, tests = 1, manual = false) => store.replaceCriterionTestEvidence(id, [{
      criterionId, manual, baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-10-01T00:00:00Z",
      tests: manual ? [] : Array.from({ length: tests }, (_, index) => ({ name: `test ${index}`, file: "tests/a.test.ts", caseId: `${criterionId}.${index}` })),
    }]);
    const todos = new ItemTodos(store.sqlite());
    const service = new ConveyorService(config, store, {} as never);
    const module = dashboardOf(service);
    const card = (id: string) => module.views.dashboard("csrf").stages.flatMap((entry) => entry.issues).find((issue) => issue.id === id)!;
    return { store, config, add, link, todos, module, card, service, root };
  }
  type World = Awaited<ReturnType<typeof world>>;
  const todoList = (weights: number[], done: number[] = [], inProgress?: number) => weights.map((weight, index) => ({
    id: `t${index}`, text: `Todo ${index}`, weight, status: done.includes(index) ? "done" as const : index === inProgress ? "in_progress" as const : "pending" as const,
  }));
  const setTodos = (w: World, id: string, items: ReturnType<typeof todoList>) => w.todos.set(id, items, "run-1", "2026-10-03T10:00:00Z");

  test("AC-9.2: the card carries the weighted whole percentage and its markup shows it", async () => {
    const w = await world();
    w.add("item");
    setTodos(w, "item", todoList([1, 1, 1], [0], 1));
    const card = w.card("item");
    expect(card.todos).toMatchObject({ percent: 33, finished: 1, total: 3 });
    const html = renderDashboard(w.module.views.dashboard("csrf"));
    const block = html.slice(html.indexOf('class="issue-progress"'));
    expect(block.slice(0, block.indexOf("</span>"))).toContain("33%");
    w.store.close();
  });

  test("AC-14.1: completing the last open todo gives 100% and no current todo", async () => {
    const w = await world();
    w.add("item");
    setTodos(w, "item", todoList([3, 1], [0], 1));
    expect(w.card("item").todos).toMatchObject({ percent: 75 });
    setTodos(w, "item", todoList([3, 1], [0, 1]));
    expect(w.card("item").todos).toMatchObject({ percent: 100, current: null, finished: 2, total: 2 });
    w.store.close();
  });

  test("AC-15.1: the details carry the same percentage as the card", async () => {
    const w = await world();
    w.add("item");
    setTodos(w, "item", todoList([1, 1, 1], [0]));
    expect(w.module.views.issueDetails("csrf", "item")!.todos!.percent).toBe(33);
    expect(w.card("item").todos!.percent).toBe(33);
    w.store.close();
  });

  test("AC-18.1: an implementation item without todos shows linked criteria out of the non-manual ones, with no list or an empty one", async () => {
    const w = await world();
    w.add("item");
    w.link("item", "AC-1");
    w.link("item", "AC-4", 0, true);
    expect(w.card("item")).toMatchObject({ todos: null, evidence: { linked: 1, total: 3, percent: 33 } });
    w.todos.set("item", [], null, "2026-10-03T10:00:00Z");
    expect(w.card("item")).toMatchObject({ todos: null, evidence: { linked: 1, total: 3, percent: 33 } });
    w.store.close();
  });

  test("AC-18.2: no evidence with a todo list, or outside the implementation stage", async () => {
    const w = await world();
    w.add("listed");
    w.link("listed", "AC-1");
    setTodos(w, "listed", todoList([1]));
    expect(w.card("listed")).toMatchObject({ evidence: null, todos: { total: 1 } });
    w.add("later", { stage: "inspect" });
    w.link("later", "AC-1");
    expect(w.card("later").evidence).toBeNull();
    w.store.close();
  });

  test("AC-19.1: no list and no links shows 0 of all non-manual criteria", async () => {
    const w = await world();
    w.add("item");
    expect(w.card("item").evidence).toEqual({ linked: 0, total: 3, percent: 0 });
    w.store.close();
  });

  test("AC-20.1: the evidence percentage is rounded down, on the card too", async () => {
    const w = await world();
    w.add("one");
    w.link("one", "AC-1");
    w.add("two");
    w.link("two", "AC-1");
    w.link("two", "AC-2");
    expect(w.card("one").evidence).toMatchObject({ percent: 33 });
    expect(w.card("two").evidence).toMatchObject({ percent: 66 });
    const html = renderDashboard(w.module.views.dashboard("csrf"));
    expect(html).toContain("33%");
    expect(html).toContain("66%");
    w.store.close();
  });

  test("AC-22.1: a [Manual] criterion counts neither as linked nor in the total", async () => {
    const w = await world();
    w.add("item", { body: criteriaBody(["AC-1", "One"], ["AC-2", "[Manual] Two"]) });
    w.link("item", "AC-1");
    w.link("item", "AC-2", 0, true);
    expect(w.card("item").evidence).toEqual({ linked: 1, total: 1, percent: 100 });
    w.add("only-manual-linked", { body: criteriaBody(["AC-1", "One"], ["AC-2", "[Manual] Two"]) });
    w.link("only-manual-linked", "AC-2", 0, true);
    expect(w.card("only-manual-linked").evidence).toEqual({ linked: 0, total: 1, percent: 0 });
    w.store.close();
  });

  test("AC-23.1: several links on one criterion count once", async () => {
    const w = await world();
    w.add("item", { body: criteriaBody(["AC-1", "One"], ["AC-2", "Two"]) });
    w.link("item", "AC-1", 3);
    expect(w.card("item").evidence).toEqual({ linked: 1, total: 2, percent: 50 });
    w.store.close();
  });

  test("AC-24.1: links of a criterion removed from the issue count nowhere", async () => {
    const w = await world();
    w.add("item", { body: criteriaBody(["AC-1", "One"], ["AC-2", "Two"]) });
    w.link("item", "AC-1");
    w.link("item", "AC-9");
    expect(w.card("item").evidence).toMatchObject({ linked: 1, total: 2 });
    w.store.close();
  });

  test("AC-25.1: no non-manual criteria means no evidence meter", async () => {
    const w = await world();
    w.add("manual-only", { body: criteriaBody(["AC-1", "[Manual] One"]) });
    w.add("none", { body: "" });
    expect(w.card("manual-only").evidence).toBeNull();
    expect(w.card("none").evidence).toBeNull();
    const html = renderDashboard(w.module.views.dashboard("csrf"));
    expect(html).not.toContain("criteria with linked tests");
    w.store.close();
  });

  describe("on an open board", () => {
    async function open(w: World) {
      const model = w.module.feed.snapshot().model;
      const subscription = w.module.feed.subscribe((message) => { if (message.kind === "patch") applyDashboardPatch(model, message.patch); });
      return { model, close: () => { subscription.unsubscribe(); w.module.feed.close(); w.store.close(); } };
    }
    const record = (w: World, input: unknown) => dispatchTool(
      { name: "change.recordCriterionTests", input, actor: { id: "kaveh" } as never, grant: { runId: "run-1", stageId: "build", issueScoped: true, actor: null, tasks: new Set(["change.recordCriterionTests"]) } },
      {
        registry: createTaskRegistry(), liveHeadSha: async () => null, store: w.store,
        deps: () => ({ store: w.store, config: w.config, repository: { id: "repo", address: "owner/repo", folder: w.root, baseBranch: "main" }, issueId: "item" }) as never,
      },
    );

    test("AC-16.1: completing a todo moves the percentage without a reload", async () => {
      const w = await world();
      w.add("item");
      setTodos(w, "item", todoList([1, 3], [0], 1));
      const live = await open(w);
      expect(live.model.items.item!.todos!.percent).toBe(25);
      const registry = createTaskRegistry();
      const deps = { store: w.store, issueId: "item", run: { id: "run-1", actor: null } } as never;
      await runTask(registry.require("todo.update"), { config: {}, context: {}, deps, input: { id: "t1", status: "done" }, instance: { id: "todo.update", stage: "build", idempotencyKey: "k", resumed: false } } as never);
      await waitUntil(() => live.model.items.item!.todos!.percent === 100);
      live.close();
    });

    test("AC-17.1: replacing the list with another total weight moves the percentage", async () => {
      const w = await world();
      w.add("item");
      setTodos(w, "item", todoList([1, 1], [0]));
      const live = await open(w);
      expect(live.model.items.item!.todos!.percent).toBe(50);
      const registry = createTaskRegistry();
      const deps = { store: w.store, issueId: "item", run: { id: "run-1", actor: null } } as never;
      const items = [{ id: "t0", text: "Todo 0", status: "done", weight: 1 }, { id: "t1", text: "Todo 1", weight: 1 }, { id: "t2", text: "Todo 2", weight: 2 }];
      const result = await runTask(registry.require("todo.set"), { config: {}, context: {}, deps, input: { items }, instance: { id: "todo.set", stage: "build", idempotencyKey: "k", resumed: false } } as never);
      expect(result.status).toBe("pass");
      await waitUntil(() => live.model.items.item!.todos!.percent === 25);
      expect(live.model.items.item!.todos).toMatchObject({ total: 3 });
      live.close();
    });

    test("AC-26.1: the first link recorded before a pull request exists raises the count", async () => {
      const w = await world();
      w.add("item", { body: criteriaBody(["AC-1", "One"], ["AC-2", "Two"]) });
      const live = await open(w);
      expect(live.model.items.item!.evidence).toEqual({ linked: 0, total: 2, percent: 0 });
      await record(w, { criteria: [{ criterionId: "AC-1", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] });
      await waitUntil(() => live.model.items.item!.evidence?.linked === 1);
      expect(live.model.items.item!.evidence).toEqual({ linked: 1, total: 2, percent: 50 });
      live.close();
    });

    test("AC-27.1: removing the last link of a counted criterion lowers the count", async () => {
      const w = await world();
      w.add("item", { body: criteriaBody(["AC-1", "One"], ["AC-2", "Two"]) });
      await record(w, { criteria: [{ criterionId: "AC-1", tests: [{ name: "does work", file: "tests/a.test.ts" }] }] });
      const live = await open(w);
      expect(live.model.items.item!.evidence).toEqual({ linked: 1, total: 2, percent: 50 });
      await record(w, { remove: [{ criterionId: "AC-1", name: "does work", file: "tests/a.test.ts" }] });
      await waitUntil(() => live.model.items.item!.evidence?.linked === 0);
      expect(live.model.items.item!.evidence).toEqual({ linked: 0, total: 2, percent: 0 });
      live.close();
    });

    test("AC-28.1: saving the first todo list switches the card from evidence to todo progress", async () => {
      const w = await world();
      w.add("item");
      w.link("item", "AC-1");
      const live = await open(w);
      expect(live.model.items.item!.evidence).toMatchObject({ linked: 1, total: 3 });
      setTodos(w, "item", todoList([1]));
      await waitUntil(() => live.model.items.item!.todos !== null);
      expect(live.model.items.item!.todos).toMatchObject({ percent: 0, total: 1 });
      expect(live.model.items.item!.evidence).toBeNull();
      live.close();
    });

    test("AC-29.1: a todo-free item that leaves the implementation stage drops its evidence", async () => {
      const w = await world();
      w.add("item");
      w.link("item", "AC-1");
      const live = await open(w);
      expect(live.model.items.item!.evidence).not.toBeNull();
      w.store.setIssueProjection("item", { stage: "inspect", state: "active", warning: null });
      await waitUntil(() => live.model.items.item!.evidence === null);
      live.close();
    });
  });
});
