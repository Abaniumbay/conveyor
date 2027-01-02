import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { ConveyorService } from "../../src/app/service";
import { DEFAULT_CI_TYPE } from "../../src/core/plugins";
import type { SteeringRunInput } from "../../src/harness/types";
import type { ChangedPathsResult, CodeHost } from "../../src/codehost/types";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { ConsoleSink, log } from "../../src/log/logger";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import { githubPlugins } from "../support/plugins";
import { dashboardViews } from "../support/dashboard";
import { UNDO_HEAD_APPROVALS } from "../support/schema-rollback";

const directories: string[] = [];
afterEach(async () => {
  log.configure({ sinks: [new ConsoleSink()] });
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const H1 = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const H2 = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const PATTERNS = '[".github/workflows/**", "quality/**", "bunfig.toml"]';
const PR = "github:owner/repo#pr-5";
const ADMIN = { id: "admin-1", username: "admin" };

interface Options {
  override?: string;
  /** Replaces the review exit gate's protected-path entry with this entry (for the upgrade test). */
  gate?: string;
  /** Adds the packaged shape of a merge stage after review. */
  merge?: boolean;
  /** Lets the Operator approve dependency updates up to this size (the Operator's run body is `operator.body`). */
  operator?: "patch" | "minor";
}

async function setup(options: Options = {}, existingRoot?: string) {
  const root = existingRoot ?? await mkdtemp(path.join(tmpdir(), "conveyor-protected-paths-"));
  if (!existingRoot) directories.push(root);
  log.configure({ sinks: [] });
  const repositoryPath = path.join(root, "repo");
  await mkdir(repositoryPath, { recursive: true });
  await writeFile(path.join(root, "instructions.md"), "Work.");
  await writeFile(path.join(root, "config.yml"), `
settings: { database: ${root}/db.sqlite, logs: ${root}/logs, workspaces: ${root}/workspaces, artifacts: ${root}/artifacts, retries: { infrastructureAttempts: 6, usageLimitAttempts: unlimited, minBackoff: 1s, maxBackoff: 4s } }
web: ${options.operator ? `{ steering: { agent: operator, workspace: ${root}/steering, recovery: { enabled: true, window: 1m, decide: { dependencyUpdates: ${options.operator}, minPackageAge: 3d } } } }` : "{}"}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./instructions.md }${options.operator ? ", operator: { runner: codex, instructions: ./instructions.md, workspaceAccess: read-only, tasks: [operator.getBoard] }" : ""} }
checks: {}
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    successStatuses: [done]
    failureStatuses: [blocked, error]
    stages:
      - id: implementation
        concurrency: 1
        actions: []
        exit-gate:
          - { id: pushed, task: change.mergeable }
      - id: review
        concurrency: 1
        actions: []
        exit-gate:
          - { id: findings, task: change.findingsResolved }
          - ${options.gate ?? `{ id: protectedPaths, task: change.protectedPathsApproved, with: { paths: ${PATTERNS} } }`}
${options.merge ? `      - id: merge
        concurrency: 1
        actions:
          - { id: mergeReviewedHead, task: change.merge, with: { method: squash }, onFail: { return: implementation } }
        exit-gate:
          - { id: merged, task: change.merged, onFail: { return: implementation } }` : ""}
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
    ${options.operator ? "ci: { mode: required }" : "ci: { mode: disabled }"}
${options.override ? `    overrides: { stages: { review: { exit-gate: { protectedPaths: { with: { paths: ${options.override} } } } } } }\n` : ""}`);
  const config = await loadConfig(path.join(root, "config.yml"));
  const store = await ConveyorStore.open(config.settings.database);
  store.recordConfigSnapshot(config.hash, config);
  if (!existingRoot) {
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash });
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "u", title: "F", body: "", sourceState: "open", labels: ["conveyor", "conveyor:review"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.setIssueProjection("issue", { stage: "review", state: "active", warning: null });
    store.setStageState({ issueId: "issue", stageId: "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.activateEnrollment("issue");
    store.upsertPullRequest({ issueId: "issue", id: "pr-5", number: 5, url: "https://x/pull/5", state: "open" });
  }
  return { root, config, store, ...wire(config, store, hostState(), options.operator !== undefined) };
}

/** The fake edges: the code host (head, inventory) and the GitHub issue adapter; everything else is real. */
function wire(config: Awaited<ReturnType<typeof loadConfig>>, store: ConveyorStore, host = hostState(), withOperator = false) {
  // The issue adapter keeps the labels Conveyor writes, so a stage change shows in the next read of the item.
  let labels = ["conveyor", `conveyor:${store.getIssue("issue")?.projectedStage ?? "review"}`];
  const sourceIssue = () => ({ id: "issue", number: 1, url: "u", title: "F", body: "", state: "open", labels, updatedAt: "2026-01-01T00:00:00Z" });
  const github = {
    async replaceConveyorLabels(_address: string, _number: number, next: readonly string[]) { labels = [...next]; },
    async upsertStatusComment() { return 1; },
    async collaboratorPermission() { return "write" as const; },
    async getIssue() { return sourceIssue(); },
    async listIssues() { return [sourceIssue()]; },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async listSubIssues() { return []; },
    async listDependencies() { return []; },
  };
  // The Operator of the tests that let it decide: a scripted run body, a registry that dates versions and a CI provider with the checks of the head.
  const operator = {
    body: async (_call: (tool: string, input: Record<string, unknown>) => Promise<unknown>): Promise<void> => undefined,
    runs: 0,
    published: {} as Record<string, string | null>,
    checks: [{ id: "id-build", name: "build", state: "passed", url: "https://ci.example.com/build", canRerun: true, hasLog: true }] as Array<Record<string, unknown>>,
  };
  const registry = { role: "packages", type: "npm", create: () => ({
    async latestVersions() { return { found: false, reason: "no-versions" }; },
    async publishedAt({ name, version }: { name: string; version: string }) { return operator.published[`${name}@${version}`] ?? null; },
  }) } as never;
  const ciProvider = { role: "ci", type: DEFAULT_CI_TYPE, configSchema: z.object({ type: z.string() }).passthrough(), create: () => ({ async list() { return operator.checks; } }) } as never;
  const service = new ConveyorService(config, store, github as never, {
    plugins: githubPlugins(config, github as never, undefined, withOperator ? [registry, ciProvider] : []),
    ...(withOperator ? { steering: async (input: SteeringRunInput) => {
      const contextFile = input.mcp!.args[input.mcp!.args.indexOf("--context") + 1]!;
      const context = JSON.parse(await readFile(contextFile, "utf8")) as { control: { token: string } };
      operator.runs += 1;
      await operator.body((tool, toolInput) => service.handleMcp({ tool, input: toolInput }, context.control.token));
      return { summary: "done", sessionId: null, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, durationMs: 1, exitCode: 0, stderr: "" };
    } } : {}),
  });
  service.drain("tests: nothing executes");
  const internals = service as unknown as {
    codeHostFor: () => CodeHost;
    retryLater: (issueId: string, delayMs: number) => void;
    execute(issue: StoredIssue, signal: AbortSignal): Promise<boolean>;
  };
  internals.codeHostFor = () => host.codeHost;
  const retries: number[] = [];
  internals.retryLater = (_issueId, delayMs) => { retries.push(delayMs); };
  // The retry timer is replaced by the test: it only records the delay, and the next step starts from ready.
  const execute = async () => {
    store.setStageState({ issueId: "issue", stageId: store.getIssue("issue")!.projectedStage ?? "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    await internals.execute(store.getIssue("issue")!, new AbortController().signal);
  };
  const cursor = () => store.executions().getCursor("issue");
  const gates = () => dashboardViews(service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue?.manualGates ?? [];
  const protectedGate = () => gates().find((gate) => gate.gateId === "protectedPaths");
  const epoch = () => store.executions().stageEpoch("issue");
  // A receipt belongs to one visit; the epoch moves when the stage advances, so look across the visits so far.
  const headReceipt = (head: string) => {
    for (let visit = epoch(); visit >= 0; visit -= 1) {
      const receipt = store.manualGates().getHeadApproval("issue", "review", "protectedPaths", visit, 1, head);
      if (receipt) return receipt;
    }
    return null;
  };
  const receipts = () => [H1, H2].filter((head) => headReceipt(head) !== null).map((head_sha) => ({ head_sha }));
  const plain = () => ([...Array(epoch() + 1).keys()].filter((visit) => store.manualGates().getApproval("issue", "review", "protectedPaths", visit, 1) !== null).length);
  return { service, host, execute, cursor, gates, protectedGate, receipts, headReceipt, plain, retries, operator, epoch };
}

function hostState() {
  const state = {
    head: H1, paths: [] as string[], unavailable: null as null | "head-moved" | "incomplete" | "failed", throws: false,
    listed: [] as Array<{ id: string; expectedHeadSha: string }>, merges: 0,
    /** The repository files a dependency update reads: the base branch's and the head's. */
    files: {} as Record<string, { base?: string; head?: string }>,
  };
  const codeHost = {
    async getChangeDelivery() {
      return { change: { id: PR, number: 5, url: "https://x/pull/5", state: "open", headSha: state.head, draft: false, mergeable: true, body: "" }, checks: [] };
    },
    async getChange() { return { id: PR, number: 5, url: "https://x/pull/5", state: "open", headSha: state.head, draft: false, mergeable: true }; },
    async readFileAtRevision(input: { path: string; headSha: string }) { return state.files[input.path]?.[input.headSha === "main" ? "base" : "head"] ?? null; },
    async listReviewArtifacts() { return []; },
    async listReviewThreadStates() { return []; },
    async mergeChange() { state.merges += 1; return { merged: true, sha: "c".repeat(40) }; },
    async listChangedPaths(input: { id: string; expectedHeadSha: string }): Promise<ChangedPathsResult> {
      state.listed.push({ id: input.id, expectedHeadSha: input.expectedHeadSha });
      if (state.throws) throw new Error("socket closed");
      return state.unavailable ? { available: false, reason: state.unavailable } : { available: true, paths: state.paths };
    },
  } as unknown as CodeHost;
  return Object.assign(state, { codeHost });
}

const approve = (w: { service: ConveyorService }, headSha?: string) => w.service.approveManualGate("issue", "review", "protectedPaths", ADMIN, headSha);

test("a complete inventory that matches nothing passes without a receipt, asking the host for the current head", async () => {
  for (const paths of [["src/a.ts", ".github/workflows-notes.md", "quality-other/x"], []]) {
    const w = await setup();
    w.host.paths = paths;
    await w.execute();
    expect(w.cursor()).toBeNull();
    expect(w.plain()).toBe(0);
    expect(w.receipts()).toEqual([]);
    expect(w.protectedGate()?.waiting ?? false).toBe(false);
    expect(w.store.listStageTransitions("issue")).toContainEqual(expect.objectContaining({ fromStage: "review", kind: "advance", status: "completed" }));
    expect(w.host.listed).toEqual([{ id: PR, expectedHeadSha: H1 }]);
    await w.service.close();
  }
});

test("a protected path parks the gate for configured approval without manual: true, naming every matching path", async () => {
  const w = await setup();
  w.host.paths = ["src/a.ts", ".github/workflows/ci.yml", "quality/rules.yml", "bunfig.toml", "README.md"];
  await w.execute();
  expect(w.cursor()).toMatchObject({ list: "exit-gate", taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  expect(w.protectedGate()).toMatchObject({ stageId: "review", gateId: "protectedPaths", kind: "configured", waiting: true, approvedBy: null, headSha: H1 });
  const message = w.store.executions().pendingMessage("issue") ?? "";
  for (const path of [".github/workflows/ci.yml", "quality/rules.yml", "bunfig.toml"]) expect(message).toContain(path);
  expect(message).not.toContain("src/a.ts");
  expect(message).not.toContain("README.md");
  await w.service.close();
});

test("a protected path on either side of a rename, or a deleted one, parks the gate", async () => {
  for (const paths of [["docs/new.md", "quality/old.md"], ["bunfig.toml"]]) {
    const w = await setup();
    w.host.paths = paths;
    await w.execute();
    expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
    await w.service.close();
  }
});

test("each wake re-reads the inventory for the current head and creates no receipt", async () => {
  const w = await setup();
  w.host.paths = ["bunfig.toml"];
  await w.execute();
  await w.execute();
  await w.execute();
  expect(w.host.listed).toHaveLength(3);
  expect(w.cursor()).toMatchObject({ state: "pending", wakeAt: null });
  expect(w.receipts()).toEqual([]);
  expect(w.plain()).toBe(0);
  await w.service.close();
});

test("a repository override replaces the configured patterns", async () => {
  const w = await setup({ override: '["docs/**"]' });
  expect(w.service.config.plans[0]!.stages.find((stage) => stage.id === "review")!.exitGate[1]!.with).toEqual({ paths: ["docs/**"] });
  w.host.paths = [".github/workflows/ci.yml"];
  await w.execute();
  expect(w.cursor()).toBeNull();
  await w.service.close();
  const other = await setup({ override: '["docs/**"]' });
  other.host.paths = ["docs/a.md"];
  await other.execute();
  expect(other.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending" });
  await other.service.close();
});

test("an inventory the host cannot verify is retried as infrastructure, never passed, parked or failed", async () => {
  const w = await setup();
  w.host.paths = ["bunfig.toml"];
  for (const reason of ["head-moved", "incomplete", "failed"] as const) {
    w.host.unavailable = reason;
    await w.execute();
    expect(w.store.getStageState("issue")).toMatchObject({ status: "error" });
  }
  w.host.unavailable = null;
  w.host.throws = true;
  await w.execute();
  expect(w.retries).toHaveLength(4);
  expect(w.cursor()).not.toMatchObject({ state: "pending", wakeAt: null });
  expect(w.cursor()?.stage).toBe("review");
  expect(w.protectedGate()).toMatchObject({ waiting: false });
  expect(w.store.getIssue("issue")!.projectedStage).toBe("review");
  w.host.throws = false;
  await w.execute();
  expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  await w.service.close();
});

const SECRET = "session-secret-that-is-at-least-thirty-two-bytes";

/** The real route and command bus over the real service; only accounts and sessions are stubbed. */
function web(w: { service: ConveyorService }) {
  const accounts = [
    { id: "admin-1", username: "admin", role: "superuser" as const, avatar: "🐼", sessionVersion: 1, passwordHash: hashPassword("admin password", { salt: "0123456789abcdef" }) },
    { id: "reader-1", username: "reader", role: "user" as const, avatar: "🦊", sessionVersion: 1, passwordHash: hashPassword("reader password", { salt: "abcdef0123456789" }) },
  ];
  const auth = createWebAuth({
    passwordHash: undefined, sessionSecret: SECRET,
    accountById: (id) => accounts.find((account) => account.id === id) ?? null,
    accountByUsername: (username) => accounts.find((account) => account.username === username) ?? null,
  });
  const handler = createWebHandler({
    auth, username: "operator", isReady: () => true, webhookPath: "/hooks/github", maxBodyBytes: 4096,
    dispatch: (name: never, input: never, actor: never) => w.service.commands.dispatch(name, input, actor),
  } as never);
  const cookieOf = (index: number) => auth.createSession(accounts[index]!)!.cookie.split(";", 1)[0]!;
  const csrfOf = (cookie: string) => auth.getSession(cookie)!.csrfToken;
  /** POSTs the approval form for the gate as the board shows it now. */
  const post = (fields: Record<string, string>, session: { cookie?: string; csrf?: string | null } = {}) => {
    const cookie = session.cookie ?? cookieOf(0);
    const body = new URLSearchParams(fields);
    const csrf = session.csrf === undefined ? csrfOf(cookie) : session.csrf;
    if (csrf !== null) body.set("csrf", csrf);
    return handler(new Request("http://localhost/manual-gates/approve", {
      method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body,
    }));
  };
  return { post, cookieOf, handler };
}

/** The hidden fields of the approval form the board renders for the waiting protected-path gate. */
const formOf = (w: { protectedGate: () => { stageId: string; gateId: string | null; headSha?: string } | undefined }) => {
  const gate = w.protectedGate()!;
  return { issueId: "issue", stageId: gate.stageId, gateId: gate.gateId!, headSha: gate.headSha! };
};

async function parked(options: Options = {}) {
  const w = await setup(options);
  w.host.paths = ["quality/rules.yml"];
  await w.execute();
  expect(w.protectedGate()).toMatchObject({ waiting: true, headSha: H1 });
  return w;
}

test("a superuser's approval through the board route lets the shown head pass without a second approval", async () => {
  const w = await parked();
  const { post } = web(w);
  const response = await post(formOf(w));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, correlationId: expect.any(String) });
  expect(w.receipts()).toEqual([{ head_sha: H1 }]);
  expect(w.headReceipt(H1)).toMatchObject({ accountId: "admin-1", accountName: "admin" });
  expect(w.store.listConversationMessages("issue").at(-1)).toMatchObject({ actorType: "user", actorId: "admin-1", message: 'Approved configured manual gate "protectedPaths".' });
  await w.service.eventsSettled();
  expect(w.cursor()?.wakeAt).toEqual(expect.any(String));
  await w.execute();
  expect(w.cursor()).toBeNull();
  expect(w.receipts()).toEqual([{ head_sha: H1 }]);
  await w.service.close();
});

test("the approval route refuses a non-superuser and a superuser without a valid CSRF token, and records nothing", async () => {
  const w = await parked();
  const { post, cookieOf, handler } = web(w);
  const reader = cookieOf(1);
  expect((await post(formOf(w), { cookie: reader })).status).toBe(403);
  expect((await post(formOf(w), { csrf: null })).status).toBe(403);
  expect((await post(formOf(w), { csrf: "invalid" })).status).toBe(403);
  const anonymous = await handler(new Request("http://localhost/manual-gates/approve", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams(formOf(w)),
  }));
  expect(anonymous.status).toBe(401);
  expect(w.receipts()).toEqual([]);
  expect(w.store.events().read({ type: "gate.approved" })).toEqual([]);
  expect(w.protectedGate()).toMatchObject({ waiting: true, approvedBy: null });
  expect(w.cursor()).toMatchObject({ state: "pending", wakeAt: null });
  await w.service.close();
});

test("a receipt for an earlier head does not satisfy a new protected head in the same visit", async () => {
  const w = await parked();
  approve(w, H1);
  await w.service.eventsSettled();
  w.host.head = H2;
  w.host.paths = ["quality/x.yml"];
  await w.execute();
  expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  expect(w.protectedGate()).toMatchObject({ waiting: true, approvedBy: null, headSha: H2 });
  expect(w.receipts()).toEqual([{ head_sha: H1 }]);
  approve(w, H2);
  await w.service.eventsSettled();
  await w.execute();
  expect(w.cursor()).toBeNull();
  expect(w.receipts()).toEqual([{ head_sha: H1 }, { head_sha: H2 }]);
  await w.service.close();
});

test("a new head that no longer touches a protected path needs no approval", async () => {
  const w = await parked();
  w.host.head = H2;
  w.host.paths = ["src/a.ts"];
  await w.execute();
  expect(w.cursor()).toBeNull();
  expect(w.receipts()).toEqual([]);
  await w.service.close();
});

test("a stale form for an earlier head is refused and records no receipt for the new head", async () => {
  const w = await parked();
  const { post } = web(w);
  const stale = formOf(w);
  w.host.head = H2;
  w.host.paths = ["quality/x.yml"];
  await w.execute();
  expect(w.protectedGate()).toMatchObject({ waiting: true, headSha: H2 });
  const wakeBefore = w.cursor()!.wakeAt;
  const refused = await post(stale);
  expect(refused.status).toBe(409);
  const message = ((await refused.json()) as { error: string }).error;
  expect(message).toContain("new commits");
  expect(message).toContain("reviewed again");
  expect(message).not.toContain("different head");
  expect(message).not.toContain("manual gate is waiting");
  expect(w.receipts()).toEqual([]);
  expect(w.protectedGate()).toMatchObject({ waiting: true, approvedBy: null });
  expect(w.cursor()!.wakeAt).toBe(wakeBefore);
  expect(w.store.events().read({ type: "gate.approved" })).toEqual([]);

  expect((await post(formOf(w))).status).toBe(200);
  await w.service.eventsSettled();
  await w.execute();
  expect(w.cursor()).toBeNull();
  expect(w.receipts()).toEqual([{ head_sha: H2 }]);
  await w.service.close();
});

test("a submission racing a push binds the receipt only to the head its form was shown for", async () => {
  const w = await parked();
  const shown = formOf(w);
  // The head moved after the form was shown, but the gate has not re-evaluated yet.
  w.host.head = H2;
  w.host.paths = ["quality/x.yml"];
  const { post } = web(w);
  expect((await post(shown)).status).toBe(200);
  expect(w.receipts()).toEqual([{ head_sha: H1 }]);
  await w.service.eventsSettled();
  await w.execute();
  expect(w.protectedGate()).toMatchObject({ waiting: true, approvedBy: null, headSha: H2 });
  expect(w.receipts()).toEqual([{ head_sha: H1 }]);
  approve(w, H2);
  await w.service.eventsSettled();
  await w.execute();
  expect(w.cursor()).toBeNull();
  expect(w.receipts()).toEqual([{ head_sha: H1 }, { head_sha: H2 }]);
  await w.service.close();
});

test("a head receipt saved in the visit survives a restart and still gates only its own head", async () => {
  for (const movedHead of [false, true]) {
    const w = await parked();
    approve(w, H1);
    const before = w.headReceipt(H1);
    expect(before).not.toBeNull();
    await w.service.close();
    const store = await ConveyorStore.open(w.config.settings.database);
    const reopened = wire(w.config, store);
    if (movedHead) { reopened.host.head = H2; reopened.host.paths = ["quality/x.yml"]; } else reopened.host.paths = ["quality/rules.yml"];
    await reopened.execute();
    if (movedHead) {
      expect(reopened.protectedGate()).toMatchObject({ waiting: true, approvedBy: null, headSha: H2 });
    } else {
      expect(reopened.cursor()).toBeNull();
      expect(reopened.headReceipt(H1)).toEqual(before);
    }
    await reopened.service.close();
  }
});

test("a duplicate submission after the first woke the item is a no-op", async () => {
  const w = await parked();
  approve(w, H1);
  await w.service.eventsSettled();
  expect(() => w.service.approveManualGate("issue", "review", "protectedPaths", { id: "admin-2", username: "other" }, H1)).not.toThrow();
  expect(w.receipts()).toEqual([{ head_sha: H1 }]);
  expect(w.headReceipt(H1)).toMatchObject({ accountName: "admin" });
  await w.service.close();
});

test("without a head the approval applies to the head the gate waits on", async () => {
  const w = await parked();
  approve(w);
  expect(w.receipts()).toEqual([{ head_sha: H1 }]);
  await w.service.close();
});

test("a manual: true flag on the protected-path entry adds no second approval", async () => {
  const w = await setup({ gate: `{ id: protectedPaths, task: change.protectedPathsApproved, manual: true, with: { paths: ${PATTERNS} } }` });
  w.host.paths = ["quality/rules.yml"];
  await w.execute();
  approve(w, H1);
  await w.service.eventsSettled();
  await w.execute();
  expect(w.cursor()).toBeNull();
  await w.service.close();
});

test("a configured manual approval recorded before the upgrade stays valid for its original visit only", async () => {
  const w = await setup({ gate: "{ id: ciGate, task: change.mergeable, manual: true }" });
  await w.execute();
  expect(w.cursor()).toMatchObject({ taskInstanceId: "ciGate", state: "pending", wakeAt: null });
  const epoch = w.store.executions().stageEpoch("issue");
  w.service.approveManualGate("issue", "review", "ciGate", ADMIN);
  const receipt = w.store.manualGates().getApproval("issue", "review", "ciGate", epoch, 1)!;
  expect(receipt).toMatchObject({ accountId: "admin-1", accountName: "admin" });
  await w.service.close();

  // The database as the previous release left it: the receipt exists, migration 52 has not run.
  let store = await ConveyorStore.open(w.config.settings.database);
  store.sqlite().exec(`ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; ${UNDO_HEAD_APPROVALS} DROP INDEX issues_live_idx; DROP INDEX issue_relationships_child_idx; DROP INDEX issues_source_updated_idx; DROP INDEX enrollments_active_idx; DROP INDEX stage_transitions_pending_idx; DROP INDEX stage_states_status_idx; DROP INDEX github_mirror_updated_idx; ALTER TABLE github_mirror DROP COLUMN owners_json; ALTER TABLE criterion_test_evidence DROP COLUMN base_satisfied_reason; ALTER TABLE source_events DROP COLUMN repository_id; ALTER TABLE source_events DROP COLUMN item_number; DROP TABLE criterion_test_evidence_lookups; DROP TABLE release_lookups; ALTER TABLE findings DROP COLUMN priority; ALTER TABLE findings DROP COLUMN escalation; DROP TABLE review_gate_decisions; ALTER TABLE review_thread_evidence DROP COLUMN finding_id; ALTER TABLE review_thread_evidence DROP COLUMN unanswered; DELETE FROM schema_migrations WHERE version >= 52;`);
  store.close();

  store = await ConveyorStore.open(w.config.settings.database);
  expect(store.schemaVersion()).toBe(88);
  expect(store.manualGates().getApproval("issue", "review", "ciGate", epoch, 1)).toEqual(receipt);
  expect(store.manualGates().getApproval("issue", "review", "ciGate", epoch, 2)).toBeNull();
  expect(store.manualGates().getApproval("issue", "review", "ciGate", epoch + 1, 1)).toBeNull();
  const upgraded = wire(w.config, store);
  await upgraded.execute();
  expect(upgraded.cursor()).toBeNull();
  expect(store.manualGates().getApproval("issue", "review", "ciGate", epoch, 1)).toEqual(receipt);
  await upgraded.service.close();

  store = await ConveyorStore.open(w.config.settings.database);
  expect(store.schemaVersion()).toBe(88);
  expect(store.manualGates().getApproval("issue", "review", "ciGate", epoch, 1)).toEqual(receipt);
  store.close();
});

test("in the documented pipeline a head published after review passed cannot be merged before review passes for it", async () => {
  const w = await setup({ merge: true });
  w.host.paths = ["quality/rules.yml"];
  const checkpoint = () => w.store.executions().getContext("issue")?.context.checkpoints.reviewPassed ?? null;

  await w.execute();
  // While approval is pending, the review checkpoint is not recorded.
  expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  expect(checkpoint()).toBeNull();
  approve(w, H1);
  await w.service.eventsSettled();
  await w.execute();
  expect(checkpoint()?.sha).toBe(H1);
  expect(w.store.getIssue("issue")!.projectedStage).toBe("merge");

  // A new head arrives before the merge stage's action runs.
  w.host.head = H2;
  await w.execute();
  expect(w.host.merges).toBe(0);
  expect(w.store.getIssue("issue")!.projectedStage).toBe("implementation");

  // Review runs again for the new head and holds for its own approval before recording a checkpoint for it.
  await w.execute();
  expect(w.store.getIssue("issue")!.projectedStage).toBe("review");
  await w.execute();
  expect(w.cursor()).toMatchObject({ stage: "review", taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  expect(w.protectedGate()).toMatchObject({ waiting: true, headSha: H2 });
  expect(checkpoint()?.sha).toBe(H1);
  expect(w.host.merges).toBe(0);
  await w.service.close();
});

// ---- The Operator approves small dependency updates for the owner -----------------------------------

const DAY = 86_400_000;
const manifestOf = (version: string, extra: Record<string, string> = {}) => JSON.stringify({ name: "app", dependencies: { "left-pad": `^${version}`, ...extra } });
const lockOf = (version: string) => `{\n  "lockfileVersion": 1,\n  "packages": {\n    "left-pad": ["left-pad@${version}", "", {}, "sha512-x"],\n  },\n}\n`;
const DEPENDENCY_PATHS = '["package.json", "bun.lock"]';

/** A gate that waits on a patch bump of left-pad, published five days ago, with every check green. */
async function dependencyWorld(options: Options = {}) {
  const w = await setup({ operator: "minor", override: DEPENDENCY_PATHS, ...options });
  w.host.paths = ["package.json", "bun.lock"];
  w.host.files = { "package.json": { base: manifestOf("1.3.0"), head: manifestOf("1.3.1") }, "bun.lock": { base: lockOf("1.3.0"), head: lockOf("1.3.1") } };
  w.operator.published["left-pad@1.3.1"] = new Date(Date.now() - 5 * DAY).toISOString();
  return w;
}
type Call = (tool: string, input: Record<string, unknown>) => Promise<unknown>;
const attempt = async (call: Call, tool: string, input: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> => {
  try { await call(tool, input); return { ok: true }; } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
};
const approvalInput = (headSha: string) => ({ itemId: "issue", headSha, reason: "A patch bump of left-pad" });

test("the Operator approves a small dependency update it verified, as itself, and the item passes the gate", async () => {
  const w = await dependencyWorld();
  w.operator.body = async (call) => { expect((await attempt(call, "operator.approveDependencyUpdate", approvalInput(H1))).ok).toBe(true); };
  await w.execute();
  expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending" });
  await w.service.waitForRecoveryRuns();
  expect(w.operator.runs).toBe(1);
  const receipt = w.headReceipt(H1);
  expect(receipt).toMatchObject({ accountId: "conveyor-operator", accountName: "Conveyor Operator" });
  expect(w.protectedGate()).toMatchObject({ approvedBy: "Conveyor Operator" });
  const message = w.store.listConversationMessages("issue").find((entry) => entry.message.includes("Approved configured manual gate"))!;
  expect(message).toMatchObject({ actorType: "conveyor", actorTitle: "Conveyor Operator" });
  expect(message.message).toContain("left-pad 1.3.0 to 1.3.1");
  expect(w.store.operatorDecisions().list()).toMatchObject([{ kind: "approval", ref: "protectedPaths", headSha: H1, choice: `approved head ${H1}` }]);
  await w.execute();
  expect(w.cursor()).toBeNull();
  expect(w.store.listStageTransitions("issue")).toContainEqual(expect.objectContaining({ fromStage: "review", kind: "advance", status: "completed" }));
  await w.service.close();
});

test("a head that changed, or a change Conveyor cannot verify, is refused with a reason and the gate keeps waiting for the owner", async () => {
  const w = await dependencyWorld();
  const results: Array<{ ok: true } | { ok: false; error: string }> = [];
  w.operator.body = async (call) => {
    w.host.head = H2;
    results.push(await attempt(call, "operator.approveDependencyUpdate", approvalInput(H1)));
    results.push(await attempt(call, "operator.approveDependencyUpdate", approvalInput(H2)));
  };
  await w.execute();
  await w.service.waitForRecoveryRuns();
  expect(results.map((result) => !result.ok && result.error)).toEqual([expect.stringContaining("the change's head is now"), expect.stringContaining("the gate waits on")]);
  expect(w.receipts()).toEqual([]);
  expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  expect(w.protectedGate()).toMatchObject({ waiting: true, approvedBy: null });
  const refusals = w.store.listConversationMessages("issue").filter((entry) => entry.message.includes("could not approve"));
  expect(refusals).toHaveLength(2);
  expect(refusals[0]!.message).toContain("waits for the owner");
  await w.service.close();
  // A major update, an added direct dependency and a young version are refused the same way.
  for (const [files, published] of [
    [{ "package.json": { base: manifestOf("1.3.0"), head: manifestOf("2.0.0") }, "bun.lock": { base: lockOf("1.3.0"), head: lockOf("2.0.0") } }, null],
    [{ "package.json": { base: manifestOf("1.3.0"), head: manifestOf("1.3.1", { "new-lib": "^1.0.0" }) }, "bun.lock": { base: lockOf("1.3.0"), head: lockOf("1.3.1") } }, null],
    [null, new Date(Date.now() - DAY).toISOString()],
  ] as const) {
    const other = await dependencyWorld();
    if (files) other.host.files = { ...files };
    if (published) other.operator.published["left-pad@1.3.1"] = published;
    else if (files) other.operator.published["left-pad@2.0.0"] = new Date(Date.now() - 5 * DAY).toISOString();
    let result: { ok: true } | { ok: false; error: string } | undefined;
    other.operator.body = async (call) => { result = await attempt(call, "operator.approveDependencyUpdate", approvalInput(H1)); };
    await other.execute();
    await other.service.waitForRecoveryRuns();
    expect(result).toMatchObject({ ok: false });
    expect(other.receipts()).toEqual([]);
    await other.service.close();
  }
});

test("a required check that is failed, running or missing refuses the approval and the gate keeps waiting", async () => {
  const w = await dependencyWorld();
  const build = w.operator.checks[0]!;
  const results: Array<{ ok: true } | { ok: false; error: string }> = [];
  w.operator.body = async (call) => {
    for (const checks of [[{ ...build, state: "failed" }], [{ ...build, state: "running" }], []]) {
      w.operator.checks = checks;
      results.push(await attempt(call, "operator.approveDependencyUpdate", { ...approvalInput(H1), reason: `Checks ${results.length}` }));
    }
  };
  await w.execute();
  await w.service.waitForRecoveryRuns();
  expect(results).toHaveLength(3);
  expect(results.every((result) => !result.ok)).toBe(true);
  expect(w.receipts()).toEqual([]);
  expect(w.protectedGate()).toMatchObject({ waiting: true, approvedBy: null });
  await w.service.close();
});

test("an approval covers only its head: a new head parks the gate again with no receipt", async () => {
  const w = await dependencyWorld();
  w.operator.body = async (call) => { if (w.operator.runs === 1) await call("operator.approveDependencyUpdate", approvalInput(H1)); };
  await w.execute();
  await w.service.waitForRecoveryRuns();
  expect(w.headReceipt(H1)).not.toBeNull();
  w.host.head = H2;
  await w.execute();
  await w.service.waitForRecoveryRuns();
  expect(w.headReceipt(H2)).toBeNull();
  expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  expect(w.store.executions().approvalHead({ issueId: "issue", stage: "review", stageEpoch: w.epoch(), attempt: w.cursor()!.attempt, taskInstanceId: "protectedPaths" })).toBe(H2);
  expect(w.protectedGate()).toMatchObject({ waiting: true, approvedBy: null, headSha: H2 });
  await w.service.close();
});

test("without the decide setting the Operator is not asked and the gate waits for the owner", async () => {
  const w = await setup({ override: DEPENDENCY_PATHS });
  w.host.paths = ["package.json"];
  await w.execute();
  expect(w.cursor()).toMatchObject({ state: "pending" });
  expect(w.receipts()).toEqual([]);
  await w.service.close();
});

const OWNER = { kind: "user" as const, id: "owner-1", name: "owner", role: "superuser" as const };

test("withdrawing the Operator's approval removes its receipt, the gate waits again, the Operator cannot approve that head again, and a person still can", async () => {
  const w = await dependencyWorld();
  const second: Array<{ ok: true } | { ok: false; error: string }> = [];
  const withdrawn = Promise.withResolvers<void>();
  const approved = Promise.withResolvers<void>();
  w.operator.body = async (call) => {
    expect((await attempt(call, "operator.approveDependencyUpdate", approvalInput(H1))).ok).toBe(true);
    approved.resolve();
    await withdrawn.promise;
    // A call with the same input as an earlier one returns its recorded result, so the second asks with a new reason.
    second.push(await attempt(call, "operator.approveDependencyUpdate", { ...approvalInput(H1), reason: "Approving again" }));
  };
  await w.execute();
  await approved.promise;
  const [decision] = w.store.operatorDecisions().list();
  await w.service.commands.dispatch("decision.withdraw", { decisionId: decision!.id }, OWNER);
  expect(w.headReceipt(H1)).toBeNull();
  expect(w.store.operatorDecisions().get(decision!.id)).toMatchObject({ state: "withdrawn" });
  expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "review", projectedState: "active" });
  await w.execute();
  expect(w.cursor()).toMatchObject({ taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  withdrawn.resolve();
  await w.service.waitForRecoveryRuns();
  expect(second).toMatchObject([{ ok: false, error: expect.stringContaining("withdrew") }]);
  expect(w.headReceipt(H1)).toBeNull();
  approve(w, H1);
  expect(w.headReceipt(H1)).toMatchObject({ accountName: "admin" });
  await w.execute();
  expect(w.cursor()).toBeNull();
  await w.service.close();
});

test("for a merged item the approval cannot be withdrawn: the server refuses and the receipt stays", async () => {
  const w = await dependencyWorld();
  w.operator.body = async (call) => { await call("operator.approveDependencyUpdate", approvalInput(H1)); };
  await w.execute();
  await w.service.waitForRecoveryRuns();
  const [decision] = w.store.operatorDecisions().list();
  expect(dashboardViews(w.service).dashboard("csrf").steering.decisions).toMatchObject([{ id: decision!.id, changeable: true }]);
  w.store.upsertPullRequest({ issueId: "issue", id: "pr-5", number: 5, url: "https://x/pull/5", state: "merged", mergedAt: "2027-01-01T00:00:00Z" });
  await expect(w.service.commands.dispatch("decision.withdraw", { decisionId: decision!.id }, OWNER)).rejects.toThrow("merged");
  expect(w.headReceipt(H1)).not.toBeNull();
  expect(w.store.operatorDecisions().get(decision!.id)).toMatchObject({ state: "decided" });
  expect(dashboardViews(w.service).dashboard("csrf").steering.decisions).toMatchObject([{ id: decision!.id, changeable: false }]);
  await w.service.close();
});
