import { afterEach, describe, expect, test } from "bun:test";
import { EMPTY_DELIVERY } from "../../support/delivery-fixture";
import { chromium, type Browser, type Page, type Route } from "playwright";

import { DashboardFeed } from "../../../src/plugins/dashboard/feed";
import { createWebAuth, hashPassword } from "../../../src/web/auth";
import { normalizeDashboard } from "../../../src/web/model";
import { createWebHandler } from "../../../src/web/server";
import type { DashboardViewModel, IssueActivityViewModel, IssueCardViewModel, IssueConversationViewModel, IssueJourneyViewModel, WorkerStepViewModel } from "../../../src/web/types";
import { dashboardViews } from "../../support/dashboard";
import { deliveryWorld } from "../../support/delivery-world";
import { fakeCommandBus } from "../../support/web-commands";

const password = "correct horse";
let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

function issue(number: number, title: string, overrides: Partial<IssueCardViewModel> = {}): IssueCardViewModel {
  return {
    id: `github:sample/repo#${number}`, repository: "sample", repositoryPaused: false, repositoryColor: 1, number, title,
    url: `https://github.com/sample/repo/issues/${number}`, state: "active", labels: [], issueType: null, issueFields: [],
    acceptanceCriteria: [], todos: null, indicators: [], activity: null, reason: null, cost: null, duration: null,
    stateChangedAt: null, waiting: null, blocked: false, inconsistent: false, closable: false, noSplit: false, tone: "active",
    parent: null, children: [], dependencies: [], working: false, needsAttention: false, retryable: false, paused: false, pausable: false, promoted: false, promotable: false, resumable: false,
    resumableRollup: false, stoppedRollup: false, stage: "implementation",
    ...overrides,
  };
}

function board(title: string, overrides: Partial<IssueCardViewModel> = {}): DashboardViewModel {
  const column = (id: string, name: string, issues: IssueCardViewModel[]) => ({ id, name, actors: [], cost: null, totalIssues: issues.length, page: 1, totalPages: 1, issues });
  return {
    title: "Conveyor", project: "1 repositories", totalUsage: "0 runs", harnessUsage: [], draining: null,
    updatedAt: "2026-10-20T12:00:00Z", revision: "", view: "board", repositoryId: null,
    counts: { board: 2, attention: 0 },
    activeWork: { runnerCount: 0, runnerCapacity: 2, runs: [] },
    stages: [
      { ...column("stage:implementation", "Implementation", [issue(20, title, overrides)]), description: null, icon: "🛠️" },
      { ...column("stage:review", "Review", [issue(21, "Second item", { stage: "review" })]), description: null, icon: "🔍" },
    ],
    backlog: [], done: column("done", "Done", []), attention: column("attention", "Label problems", []),
    questions: [], needsYou: [], systemWarnings: [], repositories: [{
      id: "sample", address: "owner/sample", addressUrl: null, color: 1, health: "healthy", error: null, errorSummary: null, lastReconciledAt: null, pause: null,
      backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling", webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled", systemLabels: [] },
      trust: { visibility: "unknown", checkedAt: null, warning: null, permissionThreshold: "write", extraTrustedLogins: [], ignoredInputCategories: [] },
      report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
    }], restrictedRepositories: [],
    steering: { enabled: true, agent: "omid", selected: null, recent: [{ id: "run-1", status: "succeeded", startedAt: "2026-10-20T10:00:00Z" }] }, selectedIssue: null, csrfToken: "",
  };
}

const omid = {
  id: "omid", name: "Omid", title: "Operator", harness: "codex", model: null, effort: null, access: "read-only",
  usage: [{ pipeline: null, stage: null, role: "steering" }], tasks: [], instructions: "Watch the board.",
};

const reportTotals = {
  delivered: 3, inProgress: 1, runs: 9, failedRuns: 1, inputTokens: 1000, outputTokens: 200, cachedTokens: 0, agentMs: 60_000,
  avgTokensPerItem: 400, avgRunsPerItem: 3, avgLeadMs: 3_600_000, avgAgentMs: 20_000, avgChecksWaitMs: 0, avgWaitingForYouMs: 0,
  avgQueuedMs: 0, avgReturnsPerItem: 0, avgStopsPerItem: 0, firstPassRate: 1,
};

function startApp(options: { role?: "user" | "superuser"; runs?: DashboardViewModel["activeWork"]["runs"]; issue?: Partial<IssueCardViewModel>; conversation?: IssueConversationViewModel; activity?: IssueActivityViewModel; workers?: boolean; journey?: Partial<IssueJourneyViewModel> } = {}) {
  const role = options.role ?? "superuser";
  const state = { title: "Before", issue: options.issue, workerJobRuns: true, workerDrained: false, workerId: "w-1", workerStepEnded: false };
  const drains: string[] = [], reclassified: unknown[][] = [], dismissed: unknown[][] = [];
  const findings: Array<{ id: string; type: string; state: string; author: string; location: string | null; url: string; summary: string; priority?: string; advisory?: true; dismissal?: { actor: string; reason: string } }> = ["open", "resolved", "dismissed", "withdrawn", "advisory", "wontfix"].map((findingState) => ({
    id: `finding-${findingState}`, type: "general", state: findingState === "advisory" ? "open" : findingState, author: "reviewer", location: null, url: "https://example.com/reviews/1", summary: `A ${findingState} finding`,
    ...(findingState === "open" ? { priority: "P1" } : {}),
    ...(findingState === "advisory" ? { priority: "P3", advisory: true as const } : {}),
    ...(findingState === "wontfix" ? { priority: "P3" } : {}),
    ...(findingState === "dismissed" ? { dismissal: { actor: "human:amir", reason: "Known risk" } } : {}),
  }));
  const passwordHash = hashPassword(password, { salt: "0123456789abcdef" }), account = { id: "operator", username: "operator", role, avatar: "🐼", sessionVersion: 1 };
  const workers = (): Pick<DashboardViewModel, "workers"> => ({ workers: [{
    id: state.workerId, name: "a-worker-with-a-rather-long-name", presence: "connected", since: "2026-10-20T10:00:00Z", architecture: "arm64", slots: 2, drained: state.workerDrained,
    leases: state.workerJobRuns ? 1 : 0,
    jobs: state.workerJobRuns ? [{ id: "job-1", repository: "sample", issueNumber: 20, stageId: "verify", stepId: "check", since: "2026-10-20T12:00:00Z" }] : [],
  }] });
  const feed = new DashboardFeed({ build: () => normalizeDashboard(options.runs ? { ...board(state.title, state.issue), activeWork: { runnerCount: options.runs.length, runnerCapacity: 4, runs: options.runs } } : { ...board(state.title, state.issue), ...(options.workers ? workers() : {}) }), settleMs: 5, maxWaitMs: 20 });
  const auth = createWebAuth({
    passwordHash: role === "superuser" ? passwordHash : undefined,
    sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
    secureCookies: false,
    ...(role === "superuser" ? {} : {
      accountById: (id: string) => id === account.id ? account : null,
      accountByUsername: (username: string) => username === account.username ? { ...account, passwordHash } : null,
    }),
  });
  const { commands } = fakeCommandBus({
    answerQuestion: () => {}, approveManualGate: () => {}, setBoardApprovalRequirement: () => {}, reorderBacklog: () => {},
    moveBacklogIssue: () => {}, startSteering: () => "run-1", postIssueMessage: () => ({}), retryIssue: () => ({}),
    dismissFinding: (...args: unknown[]) => {
      dismissed.push(args);
      const finding = findings.find((candidate) => candidate.id === args[1])!;
      finding.state = "dismissed";
      finding.dismissal = { actor: `human:${String(args[3])}`, reason: String(args[2]) };
    },
    drainWorker: (name: unknown) => { drains.push(`drain ${String(name)}`); state.workerDrained = true; feed.invalidate(); },
    resumeWorker: (name: unknown) => { drains.push(`resume ${String(name)}`); state.workerDrained = false; feed.invalidate(); },
    reclassifyFinding: (...args: unknown[]) => { reclassified.push(args); return { changed: true }; },
  });
  const reportMachines = [
    { key: "coordinator", kind: "coordinator" as const, name: "Coordinator", steps: 3, runMs: 3_600_000, failedShare: 1 / 3, lostShare: 0, avgWaitMs: null },
    { key: "worker:w-pi", kind: "worker" as const, name: "pi", steps: 4, runMs: 10_800_000, failedShare: 0.25, lostShare: 0.25, avgWaitMs: 180_000 },
    { key: "worker:w-long", kind: "worker" as const, name: "a-worker-named-with-forty-characters-xx", steps: 120, runMs: 360_000_000, failedShare: 0, lostShare: 1, avgWaitMs: 4_000 },
  ];
  const handler = createWebHandler({
    auth,
    username: "operator",
    getDashboardSnapshot: () => feed.snapshot(),
    subscribeDashboardFeed: (listener, after) => feed.subscribe(listener, after),
    getDashboardFeedStatus: () => feed.status,
    getRecentActivity: () => ({
      types: ["done"], repositoryIds: [], nextCursor: null, rangeStartedAt: "2026-10-19T12:00:00Z",
      events: [{ id: "e1", occurredAt: "2026-10-20T11:00:00Z", type: "done", repository: "sample", repositoryColor: 1, issueNumber: 19, issueTitle: "Shipped thing", issueUrl: "/issues/sample/19", fromStage: "review", toStage: null, reason: null, summary: null, actor: null }],
    }),
    getSteeringView: () => ({ enabled: true, agent: "omid", selected: { id: "run-1", status: "succeeded", startedAt: "2026-10-20T10:00:00Z", finishedAt: "2026-10-20T10:01:00Z", events: [{ sequence: 1, type: "report", text: "Board checked.", createdAt: "2026-10-20T10:01:00Z" }] }, recent: [{ id: "run-1", status: "succeeded", startedAt: "2026-10-20T10:00:00Z" }] }),
    getReport: ({ period, repository }) => ({ period, range: null, delivery: EMPTY_DELIVERY, since: null, repository, repositories: ["sample"], selected: ["sample"], granularity: "day", trend: [], providers: [], stageTime: [], returns: { distribution: [], most: [] }, calls: [], totals: reportTotals, byRepository: [], byMachine: reportMachines, importedWithoutHistory: 0, generatedAt: "2026-10-20T12:00:00Z" }),
    listAccounts: () => [{ id: "operator", username: "operator", role: "superuser", avatar: "🐼" }],
    getPushPreferences: () => ({ questions: true, stopped: false, done: false }),
    isReady: () => true,
    webhookPath: "/hooks/custom",
    dispatch: (name, input, actor) => commands.dispatch(name, input, actor),
    handleWebhook: () => ({}),
    handleMcp: () => ({}),
    getSteeringRun: () => null,
    getSteeringEvents: () => [],
    getIssueActivity: (issueId) => options.activity && issueId === "github:sample/repo#20" ? { ...options.activity, issueId } : null,
    getWorkerPage: (name, before) => {
      if (!options.workers || name !== "a-worker-with-a-rather-long-name") return null;
      const long = "a-repository-with-a-very-long-identifier-name";
      const step = (id: string, extra: Partial<WorkerStepViewModel> = {}): WorkerStepViewModel => ({
        id, repository: long, issueNumber: 20, stageId: "verify", stepId: "a-step-with-a-rather-long-identifier-name", kind: "script",
        startedAt: "2026-10-20T10:00:00Z", finishedAt: "2026-10-20T10:01:30Z", durationMs: 90_000, outcome: "done", ...extra,
      });
      const worker = workers().workers![0]!;
      if (state.workerId !== "w-1") return { worker, steps: [], nextBefore: null, timeline: [] };
      return before === "step-3"
        ? { worker, steps: [step("step-4"), step("step-5", { outcome: "failed" }), step("step-6", { outcome: "interrupted" })], nextBefore: null, timeline: [] }
        : { worker, steps: [step("step-1", state.workerStepEnded ? {} : { finishedAt: null, durationMs: null, outcome: null }), step("step-2", { outcome: "lost" }), step("step-3")], nextBefore: "step-3", timeline: [] };
    },
    getIssueRunEvents: () => null,
    getIssueConversation: (issueId) => options.conversation && issueId === "github:sample/repo#20" ? { ...options.conversation, issueId } : null,
    getIssueJourney: (issueId) => issueId === "github:sample/repo#20"
      ? { issueId, now: { stage: "implementation", state: "active", reason: null, since: null }, transitions: [], usage: [], ...options.journey, ...({ workerJobs: [{ id: "job-1", worker: "a-worker-with-a-rather-long-name", stageId: "verify", stepId: "check", startedAt: "2026-10-20T12:00:00Z", finishedAt: null, lost: false }] } as object), skippedReviews: [], findings: [{
        id: "finding-1", type: "test-not-discriminating", state: "open", priority: "P2", author: "a-reviewer-with-a-rather-long-login", location: "src/web/app/a/very/long/path/to/a/file-with-a-long-name.tsx:120",
        url: "https://example.com/reviews/1", summary: "A_very_long_unbroken_review_summary_that_must_wrap_instead_of_widening_the_page_".repeat(3),
      }, ...findings] }
      : null,
    getIssueRoute: (reference) => "repository" in reference && reference.repository === "sample" && reference.number === 7 ? { id: "github:sample/repo#7", repository: "sample", number: 7 } : null,
    getIssueDetails: (issueId) => issueId === "github:sample/repo#7" ? { ...issue(7, "Finished long ago", { state: "done", tone: "success" }), csrfToken: "" } : null,
    getAgentProfiles: () => [omid],
    getSetup: () => ({ pipelines: [], repositories: [], runners: [], runnerSlots: 4, workers: null, rules: [] }),
    getAgentProfile: () => omid,
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  return {
    url: `http://127.0.0.1:${server.port}`,
    reclassified,
    dismissed,
    drains,
    /** The step the worker ran ends, and it runs nothing now. */
    endWorkerStep() {
      state.workerStepEnded = true;
      state.workerJobRuns = false;
      feed.invalidate();
    },
    /** The worker is revoked and another enrolled under its name. */
    replaceWorker() {
      state.workerId = "w-2";
      state.workerJobRuns = false;
      feed.invalidate();
    },
    setCriteria(criteria: IssueCardViewModel["acceptanceCriteria"]) { state.issue = { ...state.issue, acceptanceCriteria: criteria }; feed.invalidate(); },
    setIssue(overrides: Partial<IssueCardViewModel>) { state.issue = overrides; feed.invalidate(); },
    rename(title: string) {
      state.title = title;
      feed.invalidate();
    },
    stop() {
      feed.close();
      server.stop(true);
    },
  };
}

async function signIn(page: Page, url: string) {
  const returnTo = encodeURIComponent("/");
  await page.goto(`${url}/login?returnTo=${returnTo}`);
  await page.locator('input[name="username"]').fill("operator");
  await page.locator('input[name="password"]').fill(password);
  await Promise.all([page.waitForURL((url) => url.pathname === "/"), page.locator('button[type="submit"]').click()]);
  await page.locator(".issue-title, .family-title").filter({ hasText: "Before" }).first().waitFor();
}

describe("dashboard application", () => {
  test("draws a change from its patch without requesting anything", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.waitForFunction(() => document.querySelector("[data-server-status]")?.getAttribute("data-connected") === "true");
      const requests: string[] = [];
      page.on("request", (request) => requests.push(request.url()));

      app.rename("After");

      await page.locator(".issue-title", { hasText: "After" }).waitFor();
      expect(requests).toEqual([]);
      expect(await page.locator("[data-app-skeleton]").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("opens an item's details at its own address and closes back to the board", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);

      await page.locator(".issue-title", { hasText: "Before" }).click();

      await page.locator("dialog[open] .details-header h2", { hasText: "Before" }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/issues/sample/20");
      await page.keyboard.press("Escape");
      // The dialog closes first; its close event then moves the address back to the board.
      await page.waitForURL((url) => url.pathname === "/");
      expect(await page.locator("dialog[open]").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a stopped item's wait for the owner is shown apart from its stage time", async () => {
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    const transition = (id: number, kind: string, seconds: number) => ({ id: `t${id}`, fromStage: id === 1 ? null : "implementation", toStage: "implementation", kind, status: "completed", resultStatus: null, reason: null, requiredFixes: [], actor: "Conveyor", createdAt: ago(seconds), completedAt: ago(seconds) });
    const stopped = { now: { stage: "implementation", state: "needs-intervention", reason: "CI failed", since: null }, transitions: [transition(1, "advance", 8_850), transition(2, "stopped", 8_610)] };
    const app = startApp({ journey: stopped });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      await page.locator('dialog[open] [data-detail-tab="journey"]').click();
      const step = page.locator("dialog[open] .journey-step--current");
      await step.waitFor();
      expect(await step.locator(".journey-step-time").innerText()).toBe("4m");
      expect(await step.locator(".journey-step-wait").innerText()).toBe("Waiting for you 2h 23m");
      await page.locator('dialog[open] [data-detail-tab="delivery"]').click();
      const row = page.locator("dialog[open] .stage-usage-row--current");
      await row.waitFor();
      expect(await row.locator(".stage-usage-time > span:not(.stage-usage-bar):not(.stage-usage-wait)").innerText()).toBe("4m");
      expect(await row.locator(".stage-usage-wait").innerText()).toBe("Waiting for you 2h 23m");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("the stage panel marks incomplete output, labels estimates and lists rounds", async () => {
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    const transition = (id: number, stage: string, kind: string, seconds: number, extra: object = {}) => ({ id: `t${id}`, fromStage: null, toStage: stage, kind, status: "completed", resultStatus: null, reason: null, requiredFixes: [], actor: "Conveyor · Orchestrator", createdAt: ago(seconds), completedAt: ago(seconds), ...extra });
    const usage = (stageId: string, extra: object) => ({ stageId, runs: 2, runSeconds: 60, inputTokens: 1000, outputTokens: 500, cachedTokens: 0, amount: 1.5, unpricedRuns: 0, outputIncomplete: false, ...extra });
    const journey = (implementation: object) => ({
      now: { stage: "implementation", state: "active", reason: null, since: null },
      transitions: [
        transition(1, "implementation", "advance", 1_000), transition(2, "review", "advance", 800),
        transition(3, "implementation", "correction", 400, { reason: "Required check lint failed", gate: "ci-gate" }),
      ],
      usage: [usage("review", {}), usage("implementation", implementation)],
    });
    const scenarios: Array<[object, { cost: string; title: string; marker: number }]> = [
      [{ amount: 0.4, unpricedRuns: 1, outputIncomplete: true }, { cost: "$0.40", title: "incomplete", marker: 1 }],
      [{ amount: null, unpricedRuns: 2 }, { cost: "price unknown", title: "", marker: 0 }],
    ];
    for (const [implementation, expected] of scenarios) {
      const app = startApp({ journey: journey(implementation) });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await openDetails(page, app);
        await page.locator('dialog[open] [data-detail-tab="delivery"]').click();
        await page.locator("dialog[open] .stage-usage-row").first().waitFor();
        expect(await page.locator("dialog[open] .stage-usage-note").innerText()).toContain("cover all its rounds");
        const review = page.locator("dialog[open] .stage-usage-row", { hasText: "Review" });
        const work = page.locator("dialog[open] .stage-usage-row", { hasText: "Implementation" });
        expect(await review.locator(".stage-usage-cost").innerText()).toContain("$1.50");
        expect(await review.locator(".stage-usage-cost").getAttribute("title")).toContain("API prices");
        expect(await review.locator(".stage-usage-incomplete").count()).toBe(0);
        expect(await review.locator("[data-stage-rounds]").count()).toBe(0);
        expect(await work.locator(".stage-usage-cost").innerText()).toContain(expected.cost);
        expect(await work.locator(".stage-usage-cost").getAttribute("title") ?? "").toContain(expected.title);
        expect(await work.locator(".stage-usage-incomplete").count()).toBe(expected.marker);
        if (expected.marker === 1) expect(await work.locator(".stage-usage-incomplete").getAttribute("title")).toContain("incomplete");
        const rounds = work.locator("[data-stage-rounds] li");
        expect(await rounds.count()).toBe(2);
        expect(await rounds.nth(1).innerText()).toContain("Required check lint failed");
      } finally {
        app.stop();
        await browser?.close();
        browser = null;
      }
    }
  }, 60_000);

  test("an active item's journey has no wait for the owner", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      await page.locator('dialog[open] [data-detail-tab="journey"]').click();
      await page.locator("dialog[open] [data-journey-status]").first().waitFor();
      expect(await page.locator("dialog[open] .journey-step-wait").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-3.1: the journey lists a finding closed as won't fix with its own status", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      await page.locator('dialog[open] [data-detail-tab="journey"]').click();
      const status = (id: string) => page.locator(`dialog[open] li[data-finding-id="finding-${id}"] [data-finding-status]`).innerText();
      expect(await status("wontfix")).toBe("Won't fix");
      expect(await status("advisory")).toBe("Not fixed");
      expect(await status("open")).toBe("Open");
      expect(await page.locator('dialog[open] li[data-finding-id="finding-wontfix"] [data-finding-dismiss]').count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a repository link inside an item's dialog opens the repository's dialog without reloading, and Escape returns to the item", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.locator(".issue-title", { hasText: "Before" }).click();
      const item = page.locator("dialog[open][data-selected-issue='true']");
      await item.locator(".details-header h2", { hasText: "Before" }).waitFor();
      // A full page load would drop this marker.
      await page.evaluate(() => { (window as Window & { sameDocument?: boolean }).sameDocument = true; });

      await item.locator('a.repository-badge[href="/repositories/sample"]').first().click();

      await page.locator('dialog[open][data-repository-dialog="sample"]').waitFor();
      expect(new URL(page.url()).pathname).toBe("/repositories/sample");
      expect(await page.evaluate(() => (window as Window & { sameDocument?: boolean }).sameDocument)).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForURL((url) => url.pathname === "/issues/sample/20");
      await item.locator(".details-header h2", { hasText: "Before" }).waitFor();
      expect(await page.locator("dialog[open][data-repository-dialog]").count()).toBe(0);
      expect(await page.evaluate(() => (window as Window & { sameDocument?: boolean }).sameDocument)).toBe(true);
    } finally {
      app.stop();
    }
  }, 30_000);

  const criterionRow = (id: string, text: string, extra: Partial<IssueCardViewModel["acceptanceCriteria"][number]> = {}) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
  async function openDetails(page: Page, app: { url: string }) {
    await signIn(page, app.url);
    const family = page.locator(".family-details").first();
    if (await family.count() > 0) await family.click();
    else await page.locator(".issue-title", { hasText: "Before" }).click();
    await page.locator("dialog[open] .details-header h2").waitFor();
  }
  /** Opens the item and its Delivery tab, where the criteria, the plan, the todos, the gates and the facts are. */
  async function openDelivery(page: Page, app: { url: string }) {
    await openDetails(page, app);
    await page.locator('dialog[open] [data-detail-tab="delivery"]').click();
    await page.locator('dialog[open] [data-detail-panel="delivery"]').waitFor({ state: "visible" });
  }
  const section = (page: Page, key: string) => page.locator(`dialog[open] [data-summary-section="${key}"]`);
  const isOpenNow = (page: Page, key: string) => section(page, key).evaluate((element) => (element as HTMLDetailsElement).open);
  const planned = { cases: [
    { id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "the first thing works" },
    { id: "T2", criterionId: "AC-2", kind: "negative", proves: "the second thing is refused" },
  ], constraints: { mustNotTouch: ["src/engine"], reuse: ["testPlanOf"], redLines: ["no mocks"] } };

  test("AC-1.1, AC-2.2: the Todos section starts open on the Delivery tab, a click closes it and a second click opens it", async () => {
    const todos = { finished: 1, skipped: 0, total: 2, percent: 50, current: null, items: [{ id: "a", text: "Write test", status: "done" as const }, { id: "b", text: "Make it pass", status: "pending" as const }] };
    const app = startApp({ issue: { todos } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      expect(await isOpenNow(page, "todos")).toBe(true);
      expect(await page.getByText("Make it pass").isVisible()).toBe(true);
      await section(page, "todos").locator("summary").click();
      expect(await isOpenNow(page, "todos")).toBe(false);
      expect(await page.getByText("Make it pass").isVisible()).toBe(false);
      await section(page, "todos").locator("summary").click();
      expect(await isOpenNow(page, "todos")).toBe(true);
      expect(await page.getByText("Make it pass").isVisible()).toBe(true);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-1.2: Acceptance criteria starts open to its rows on the Delivery tab", async () => {
    const app = startApp({ issue: { acceptanceCriteria: [criterionRow("AC-1", "First criterion"), criterionRow("AC-2", "Second criterion")] } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      expect(await isOpenNow(page, "acceptance-criteria")).toBe(true);
      expect(await page.getByText("First criterion").isVisible()).toBe(true);
      expect(await page.getByText("Second criterion").isVisible()).toBe(true);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-2.1, AC-3.1: a blocked item's stop card on the Item tab shows the stop headline and opens the full result", async () => {
    const app = startApp({ issue: { blocked: true, reason: "long raw text ".repeat(30), stopHeadline: "Review found two blocking findings" } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      const card = page.locator("dialog[open] [data-blocking-reason]");
      expect(await card.locator("h3").innerText()).toContain("Review found two blocking findings");
      await card.getByRole("button", { name: "Full result" }).click();
      const result = page.locator("dialog.full-result[open]");
      await result.waitFor({ state: "visible" });
      expect(await result.innerText()).toContain("long raw text");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-14.1: Item facts on the Delivery tab lists its facts in order", async () => {
    const app = startApp({ issue: { activity: "Running verification", cost: "$0.42", duration: "3m 12s" } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      const facts = await page.locator("dialog[open] [data-item-facts] .item-fact-tiles").innerText();
      expect(facts.indexOf("Current step")).toBeGreaterThanOrEqual(0);
      expect(facts.indexOf("Usage")).toBeGreaterThan(facts.indexOf("Current step"));
      expect(facts.indexOf("Duration")).toBeGreaterThan(facts.indexOf("Usage"));
      expect(facts).toContain("Running verification");
    } finally {
      app.stop();
    }
  }, 30_000);

  const richIssue = (): Partial<IssueCardViewModel> => ({
    blocked: true, reason: "Checks failed", stopHeadline: "Checks failed", activity: "Running verification", cost: "$1", duration: "1m",
    manualGates: [{ stageId: "implementation", gateId: null, kind: "board", required: true, waiting: true, approvedBy: null, approvedAt: null }],
    todos: { finished: 0, skipped: 0, total: 1, percent: 0, current: null, items: [{ id: "a", text: "Todo", status: "pending" }] },
    acceptanceCriteria: [criterionRow("AC-1", "First criterion"), criterionRow("AC-2", "Second criterion")],
    testPlan: { cases: planned.cases, constraints: planned.constraints },
    parent: { id: "p", repository: "sample", number: 5, title: "Parent", url: null, satisfied: false },
    indicators: [{ id: "ci", label: "CI", state: "passing", symbol: "✓", stateWord: "Passing", progress: "1/1", detail: "ok", url: null, observedAt: "2026-10-01T00:00:00Z", reference: null, entries: [] }],
    issueType: "Feature", labels: ["web"],
  });

  test("AC-41.1, AC-41.2: Tab reaches every section heading of the Delivery tab, which shows a focus ring in both themes", async () => {
    const app = startApp({ issue: richIssue() });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      const keys = await page.locator('dialog[open] [data-detail-panel="delivery"] [data-summary-section]').evaluateAll((elements) => elements.map((element) => element.getAttribute("data-summary-section") ?? ""));
      expect(keys).toEqual(expect.arrayContaining(["acceptance-criteria", "constraints", "todos", "manual-gates"]));
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("dialog[open] [data-detail-tab=\"delivery\"]").focus();
        const reached: string[] = [];
        for (let step = 0; step < 80 && reached.length < keys.length; step += 1) {
          await page.keyboard.press("Tab");
          const focused = await page.evaluate(() => {
            const active = document.activeElement;
            const owner = active?.tagName === "SUMMARY" && active.parentElement?.hasAttribute("data-summary-section") ? active.parentElement.getAttribute("data-summary-section") : null;
            if (!owner || !active) return null;
            const style = getComputedStyle(active);
            return { owner, ring: (style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none" };
          });
          if (focused) {
            expect(focused.ring).toBe(true);
            reached.push(focused.owner);
          }
        }
        expect(reached).toEqual(keys);
        expect(new Set(reached)).toEqual(new Set(keys));
      }
    } finally {
      app.stop();
    }
  }, 60_000);

  test("AC-42.1, AC-43.1: Enter and Space each close then open the focused Todos heading without scrolling", async () => {
    const todos = { finished: 0, skipped: 0, total: 1, percent: 0, current: null, items: [{ id: "a", text: "Make it pass", status: "pending" as const }] };
    const app = startApp({ issue: { todos } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      for (const key of ["Enter", "Space"]) {
        await section(page, "todos").locator("summary").focus();
        const before = await page.locator("dialog[open]").evaluate((element) => element.scrollTop);
        await page.keyboard.press(key);
        expect(await isOpenNow(page, "todos")).toBe(false);
        expect(await page.getByText("Make it pass").isVisible()).toBe(false);
        await page.keyboard.press(key);
        expect(await isOpenNow(page, "todos")).toBe(true);
        expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("SUMMARY");
        expect(await page.locator("dialog[open]").evaluate((element) => element.scrollTop)).toBe(before);
      }
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a worker's page opens from the Status page, lists its steps, pages to older ones and fits 360 px in light and dark", async () => {
    const app = startApp({ workers: true });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      await page.evaluate(() => { document.documentElement.dataset.sameDocument = "yes"; });
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(`${app.url}/status`);
        expect(await page.locator(".status-machine", { hasText: "a-worker-with-a-rather-long-name" }).locator(".status-facts").textContent()).toContain("Jobs1 of 2");
        expect(await overflow()).toBeLessThanOrEqual(0);
        await page.evaluate(() => { document.documentElement.dataset.sameDocument = "yes"; });
        await page.locator(".status-machine a", { hasText: "a-worker-with-a-rather-long-name" }).click();
        await page.locator(".worker-page .worker-step").first().waitFor();
        expect(new URL(page.url()).pathname).toBe("/workers/a-worker-with-a-rather-long-name");
        expect(await page.evaluate(() => document.documentElement.dataset.sameDocument)).toBe("yes");
        expect(await page.locator(".worker-page h2").textContent()).toBe("a-worker-with-a-rather-long-name");
        const stepIds = () => page.locator(".worker-step").evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-step")));
        const newer = await stepIds();
        expect(newer).toEqual(["step-1", "step-2", "step-3"]);
        const first = await page.locator(".worker-step").first().textContent();
        expect(first).toContain("running");
        expect(await page.locator(".worker-step").nth(1).textContent()).toContain("lost with the worker");
        expect(await overflow()).toBeLessThanOrEqual(0);

        await page.getByRole("link", { name: "Older steps" }).click();
        await page.locator('[data-step="step-4"]').waitFor();
        const ids = await stepIds();
        expect(ids).toEqual(["step-4", "step-5", "step-6"]);
        expect(new Set([...newer, ...ids]).size).toBe(6);
        expect(await page.getByRole("link", { name: "Older steps" }).count()).toBe(0);
        expect(await overflow()).toBeLessThanOrEqual(0);
      }
    } finally {
      app.stop();
    }
  }, 60_000);

  test("a delayed answer for an earlier visit never replaces the page of the current one", async () => {
    const app = startApp({ workers: true });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/status`);
      const held = Promise.withResolvers<Route>();
      const workerRequests = "**/api/v1/workers/**";
      await page.route(workerRequests, held.resolve, { times: 1 });
      const workerLink = page.locator(".status-machine a", { hasText: "a-worker-with-a-rather-long-name" });
      const firstRequest = page.waitForRequest(workerRequests, { timeout: 10_000 });
      await Promise.all([firstRequest, workerLink.click()]);
      const firstRoute = await held.promise;
      await page.goBack();
      // The board draw clears the first visit's data URL before the second visit requests it again.
      await page.locator('body[data-dashboard-view="status"]').waitFor({ timeout: 10_000 });
      await workerLink.click();
      await page.locator('[data-step="step-1"]').waitFor({ timeout: 10_000 });
      const late = {
        worker: { id: "w-1", name: "a-worker-with-a-rather-long-name", presence: "connected", since: "2026-10-20T10:00:00Z", architecture: "arm64", slots: 2, drained: false, leases: 1, jobs: [] },
        steps: [{ id: "late-1", repository: "sample", issueNumber: 20, stageId: "verify", stepId: "check", kind: "script", startedAt: "2026-10-20T09:00:00Z", finishedAt: null, durationMs: null, outcome: null }],
        nextBefore: null,
      };
      await firstRoute.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(late) });
      // Two frames of the page: what it was going to do with the answer has been done.
      await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
      expect(await page.locator(".worker-step").evaluateAll((entries) => entries.map((entry) => entry.getAttribute("data-step")))).toEqual(["step-1", "step-2", "step-3"]);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a card's time counts only while the item is active and Done shows a fixed total", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.clock.install({ time: new Date("2026-10-20T11:59:00Z") });
      await signIn(page, app.url);
      await page.waitForFunction(() => document.querySelector("[data-server-status]")?.getAttribute("data-connected") === "true");
      // Between scenarios the clock runs so the board can draw; while a card is read it is paused, and it moves only when the test moves it.
      let clockNow = Date.parse("2026-10-20T12:00:00Z");
      await page.clock.pauseAt(new Date(clockNow));
      const old = "2026-10-01T00:00:00Z";
      const queued = { kind: "queued" as const, reason: "Waiting for a free runner", since: old, nextCheckAt: null, deadline: null };
      const card = page.locator('article.issue[data-issue-id="github:sample/repo#20"]');
      const read = async () => ({
        card: await card.locator(".issue-status time[data-card-time]").textContent(),
        tip: await page.locator("#card-tip-float time[data-card-time]").textContent(),
      });
      const scenario = async (overrides: (since: string) => Partial<IssueCardViewModel>, before: string, after: string, advance: number) => {
        await page.mouse.move(2, 2);
        clockNow += 600_000;
        app.setIssue({ stateChangedAt: old, ...overrides(new Date(clockNow).toISOString()) });
        await page.clock.resume();
        await card.locator(".issue-status time[data-card-time]").waitFor();
        await card.hover();
        await page.locator("#card-tip-float time[data-card-time]").waitFor();
        await page.clock.pauseAt(new Date(clockNow));
        await page.clock.runFor(1_000);
        clockNow += 1_000;
        // One second has passed for an active card; a fixed one cannot show it.
        expect(await read()).toEqual({ card: before, tip: before });
        await page.clock.fastForward(advance);
        clockNow += advance;
        expect(await read()).toEqual({ card: after, tip: after });
      };

      await scenario((since) => ({ working: true, stageTime: { seconds: 124, since } }), "2m 05s", "2m 15s", 10_000);
      await scenario((since) => ({ waiting: queued, stageTime: { seconds: 124, since } }), "2m 05s", "2m 15s", 10_000);
      await scenario(() => ({ blocked: true, state: "needs-intervention", tone: "danger", stageTime: { seconds: 240 } }), "4m 00s", "4m 00s", 3_600_000);
      await scenario(() => ({ paused: true, state: "paused", tone: "warning", stageTime: { seconds: 240 } }), "4m 00s", "4m 00s", 3_600_000);
      await scenario(() => ({ state: "done", tone: "success", stageTime: { seconds: 12_000 } }), "3h 20m 00s", "3h 20m 00s", 86_400_000);
    } finally {
      app.stop();
    }
  }, 60_000);

  test("an idle dashboard sends no requests", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      // The page's clock is the test's: its timers (the five-second stream check among them) run only when the test moves it.
      await page.clock.install();
      await signIn(page, app.url);
      await page.waitForFunction(() => document.querySelector("[data-server-status]")?.getAttribute("data-connected") === "true");
      // The observer is in place before the clock moves.
      const requests: string[] = [];
      page.on("request", (request) => requests.push(request.url()));

      // Longer than the stream check's period: it has run (twice with this much time), and the page asked for nothing.
      await page.clock.runFor(11_000);

      expect(requests).toEqual([]);
      expect(await page.locator("[data-server-status]").getAttribute("data-connected")).toBe("true");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("shows report-supplied markup in a quality gate diagnostic as literal text", async () => {
    const title = "<img src=x onerror=alert(1)>";
    const summary = "<script>alert(1)</script>";
    const message = "[click](javascript:alert(1)) <b>bold</b>";
    const failing = JSON.stringify({ version: 1, checks: [{ id: "markup", title, status: "fail", summary, violations: [{ file: "src/a.ts", line: 3, message }] }] });
    const world = await deliveryWorld({ ci: { quality: { artifact: "quality-report", path: "quality-report.json" } }, qualityReport: () => failing });
    try {
      const stored = () => world.store.listStageTransitions("issue").some((transition) => transition.fromStage === "quality" && transition.kind === "correction");
      for (let step = 0; step < 80 && !stored(); step++) {
        try { await world.drive(1); } catch (error) { if (!/did not finish/.test(String(error))) throw error; }
      }
      expect(stored()).toBe(true);
      const conversation = dashboardViews(world.service).issueConversation("issue")!;
      expect(conversation.messages.filter((entry) => entry.stageId === "quality").map((entry) => entry.message).join("\n")).toContain(title);

      const app = startApp({ conversation });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        const dialogs: string[] = [];
        page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
        await signIn(page, app.url);
        await page.locator(".issue-title", { hasText: "Before" }).click();
        await page.locator("dialog[open] [data-detail-tab='conversation']").click();
        const entry = page.locator("dialog[open] .conversation-message", { hasText: "quality failed" }).locator(".markdown");
        await entry.waitFor();
        const text = (await entry.textContent()) ?? "";
        for (const literal of [title, summary, "<b>bold</b>"]) expect(text).toContain(literal);
        for (const markup of ["img", "script", "b", "a[href^='javascript:']"]) expect(await entry.locator(markup).count()).toBe(0);
        expect(await entry.locator("[onerror]").count()).toBe(0);
        expect(dialogs).toEqual([]);
      } finally {
        app.stop();
      }
    } finally {
      await world.close();
    }
  }, 60_000);

  test("opens a long conversation at its newest message", async () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({
      id: index + 1, stageId: null, actorType: "agent", actorId: "builder", actorName: "Builder", actorTitle: null,
      message: `Message number ${index + 1}`, createdAt: "2026-09-29T11:30:00Z",
    }));
    const app = startApp({ conversation: { issueId: "github:sample/repo#20", messages } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, app.url);
      await page.locator(".issue-title", { hasText: "Before" }).click();
      await page.locator("dialog[open] [data-detail-tab='conversation']").click();

      // Without the fix the thread stays at its oldest message, scrolled to the top.
      await page.waitForFunction(() => {
        const list = document.querySelector("dialog[open] [data-conversation-messages]");
        return list !== null && list.children.length === 30 && list.scrollTop > 0 && list.scrollHeight - list.scrollTop - list.clientHeight < 2;
      }, undefined, { timeout: 5_000 });
    } finally {
      app.stop();
    }
  }, 30_000);

  test("moves between its views without loading another page", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.evaluate(() => { Reflect.set(window, "stayed", true); });

      await page.locator(".tabs a", { hasText: "Activity" }).click();
      await page.locator(".recent-feed, main", { hasText: "Shipped thing" }).first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/activity");

      await page.locator(".tabs a", { hasText: "Setup" }).click();
      await page.locator("#repositories", { hasText: "owner/sample" }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/setup");

      expect(await page.evaluate(() => Reflect.get(window, "stayed"))).toBe(true);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("opens a team member's profile at its own address and closes back to Setup", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.locator(".tabs a", { hasText: "Setup" }).click();
      await page.locator(".team-card .card-open", { hasText: "Omid" }).click();
      await page.locator("dialog[open][data-agent-id='omid']").waitFor();
      expect(new URL(page.url()).pathname).toBe("/team/omid");
      await page.keyboard.press("Escape");
      await page.waitForURL((url) => url.pathname === "/setup");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("the board's line stays open at the top above the board, and Setup's panels are always open", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      expect(await page.locator("nav.line button[aria-expanded]").count()).toBe(0);
      // The line comes first in the page, then the board's columns; neither folds.
      expect(await page.evaluate(() => {
        const line = document.querySelector("nav.line"), column = document.querySelector("section.stage");
        return line !== null && column !== null && (line.compareDocumentPosition(column) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      })).toBe(true);
      expect(await page.locator("[data-fold-toggle]").count()).toBe(0);

      await page.locator(".tabs a", { hasText: "Setup" }).click();
      const heading = (panel: string) => page.locator(`section#${panel} > header h2`);
      await heading("team").waitFor();
      expect(await heading("team").innerText()).toContain("Team");
      expect(await heading("repositories").innerText()).toContain("Repositories");
      expect(await page.locator("[data-fold-toggle]").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("shows Reports from its own data, and the Operator as a chat over the view", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.locator(".tabs a", { hasText: "Reports" }).click();
      await page.locator("main", { hasText: "sample" }).first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/reports");
      await page.locator('[data-fold-panel="report-stops"]').waitFor();
      expect(await page.locator(".report-tile").count()).toBe(8);
      expect(await page.locator(".tabs a", { hasText: "Operator" }).count()).toBe(0);
      await page.getByRole("button", { name: "Chat with the Operator" }).click();
      await page.locator("#operator-chat .agent-event", { hasText: "Board checked." }).waitFor();
      // The chat opens over the view it was opened from, and a reload keeps it open.
      expect(new URL(page.url()).pathname).toBe("/reports");
      await page.reload();
      await page.locator("#operator-chat .agent-event", { hasText: "Board checked." }).waitFor();
      await page.keyboard.press("Escape");
      await page.locator("#operator-chat").waitFor({ state: "detached" });
      // An Operator address opens the chat over the board.
      await page.goto(`${app.url}/operator/runs/run-1`);
      await page.locator("#operator-chat .agent-event", { hasText: "Board checked." }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/board");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("says a view could not be loaded instead of showing the Board", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.route("**/api/v1/views/reports*", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));

      await page.locator(".tabs a", { hasText: "Reports" }).click();
      await page.locator("main [role='alert']", { hasText: "Reports could not be loaded." }).waitFor();
      expect(await page.locator(".stage").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("opens Reports on 30 days and loads all time on request, without sideways scrolling", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      const requests: string[] = [];
      page.on("request", (request) => { if (request.url().includes("/api/v1/views/reports")) requests.push(new URL(request.url()).search); });
      const periods: string[] = [];
      page.on("response", async (response) => {
        if (response.url().includes("/api/v1/views/reports")) periods.push(((await response.json()) as { report: { period: string } }).report.period);
      });
      await page.goto(`${app.url}/reports`);
      const duration = page.locator(".report-filters [data-filter-menu]").filter({ hasText: "Duration" });
      await duration.locator("summary b", { hasText: "Last 30 days" }).waitFor();
      expect(requests[0]).toBe("");
      expect(periods[0]).toBe("30d");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

      await duration.locator("summary").click();
      await duration.getByLabel("All time").check();
      await page.waitForURL(/period=all/);
      await duration.locator("summary b", { hasText: "All time" }).waitFor();
      expect(requests.some((search) => search.includes("period=all"))).toBe(true);
      await duration.locator("summary").click();
      await duration.getByLabel("Last 30 days").check();
      await duration.locator("summary b", { hasText: "Last 30 days" }).waitFor();
      expect(new URL(page.url()).search).toBe("?period=30d");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("shows Reports at 360 px without sideways page scrolling", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      await page.goto(`${app.url}/reports`);
      await page.locator('[data-fold-panel="report-stops"]').waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const overflowing = await page.evaluate(() => [...document.querySelectorAll(".report *")]
        .filter((element) => element.getBoundingClientRect().right > window.innerWidth + 1 && !element.closest(".report-table-wrap")).length);
      expect(overflowing).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("keeps the running list on the Status page with a long repository id and title inside a 360 px screen in both themes", async () => {
    const longRepository = "RepositoryIdentifierThatIsFarTooLongToFitOnAPhoneWithoutWrapping";
    const longTitle = "AVeryLongTitleWithoutAnySpacesThatMustWrapInsteadOfCreatingASidewaysScrollbarOnPhones";
    const run = (id: string, repository: string, repositoryColor: number) => ({
      id, issueId: `github:${repository}#7`, repository, repositoryColor, issueNumber: 7, issueTitle: longTitle,
      stageId: "implementation", kind: "producer", startedAt: "2026-10-20T12:00:00Z",
    });
    const app = startApp({ runs: [run("a", longRepository, 3), run("b", "other", 5)] });
    try {
      browser = await chromium.launch();
      for (const colorScheme of ["light", "dark"] as const) {
        const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, colorScheme });
        await signIn(page, app.url);
        await page.goto(`${app.url}/status`);
        await page.locator(".status-running").waitFor();
        const colours = await page.locator(".status-running-repo").evaluateAll((nodes) =>
          nodes.map((node) => getComputedStyle(node).color));
        expect(new Set(colours).size).toBe(2);
        const overflow = await page.evaluate(() => ({
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          // A long line ends in an ellipsis inside the list instead of leaving it.
          list: Math.max(...[...document.querySelectorAll<HTMLElement>(".status-running, .status-running li")].map((element) => Math.ceil(element.getBoundingClientRect().right - innerWidth)), 0),
        }));
        expect({ colorScheme, ...overflow }).toEqual({ colorScheme, page: 0, list: 0 });
        await page.close();
      }
    } finally {
      app.stop();
    }
  }, 30_000);

  test("the old Profile, Accounts, Notifications and About addresses open their dialog over the board", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      for (const [path, tab] of [["/profile", "Profile"], ["/accounts", "Users"], ["/settings/notifications", "Notifications"]] as const) {
        await page.goto(`${app.url}${path}`);
        const settings = page.locator('dialog[data-app-dialog="settings"][open]');
        await settings.waitFor();
        expect({ path, tab: await settings.locator('[data-settings-tab][aria-selected="true"]').textContent(), address: new URL(page.url()).pathname }).toEqual({ path, tab, address: "/board" });
      }
      await page.goto(`${app.url}/about`);
      const about = page.locator('dialog[data-app-dialog="about"][open]');
      await about.locator(".about-facts").waitFor();
      expect(await about.textContent()).toContain("MIT licence");
      expect(new URL(page.url()).pathname).toBe("/board");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("an ordinary account's Settings has no Users tab", async () => {
    const app = startApp({ role: "user" });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.locator(".account-menu > summary").click();
      await page.locator('[data-open-dialog="settings"]').click();
      const settings = page.locator('dialog[data-app-dialog="settings"][open]');
      await settings.waitFor();
      expect(await settings.locator("[data-settings-tab]").allTextContents()).toEqual(["Notifications", "Theme", "Profile"]);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("fits a phone screen without horizontal scrolling", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      for (const path of ["/", "/activity", "/setup", "/repositories", "/repositories/sample", "/team", "/reports", "/operator", "/status", "/accounts", "/profile", "/settings/notifications", "/about"]) {
        await page.goto(`${app.url}${path}`);
        await page.locator("main.dashboard").waitFor();
        // Two animation frames have drawn the page.
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect({ path, overflow }).toEqual({ path, overflow: 0 });
      }
    } finally {
      app.stop();
    }
  }, 30_000);
  // First content below the sticky header: the stage line on the board, otherwise the first visible child of the page section.
  const measure = () => {
    const sticky = document.querySelector(".dashboard-sticky") as HTMLElement;
    const visible = (el: Element) => !el.classList.contains("sr-only") && (el as HTMLElement).offsetParent !== null;
    const line = document.querySelector("main.dashboard > .line");
    let section = (document.querySelector("#content") as Element).nextElementSibling;
    while (section && !visible(section)) section = section.nextElementSibling;
    const first = line ?? Array.from(section?.children ?? []).find(visible);
    const stickyBox = sticky.getBoundingClientRect();
    return {
      gap: (first as Element).getBoundingClientRect().top - stickyBox.bottom,
      height: stickyBox.height,
      custom: parseFloat(getComputedStyle(document.querySelector("main.dashboard") as Element).getPropertyValue("--dashboard-sticky-height")),
    };
  };
  const measurePages = async (viewport: { width: number; height: number }, mobile: boolean, paths: string[]) => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage(mobile ? { viewport, isMobile: true } : { viewport });
      await signIn(page, app.url);
      const results: Array<{ path: string; gap: number; height: number; custom: number }> = [];
      for (const path of paths) {
        await page.goto(`${app.url}${path}`);
        await page.locator("main.dashboard").waitFor();
        if (path === "/activity") await page.locator(".recent-activity").waitFor();
        if (path === "/reports") await page.locator(".report").first().waitFor();
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        results.push({ path, ...(await page.evaluate(measure)) });
      }
      return results;
    } finally {
      app.stop();
    }
  };
  test("keeps the same space below the navigation on every page at 390 px", async () => {
    const results = await measurePages({ width: 390, height: 844 }, true, ["/", "/activity", "/setup", "/reports", "/status"]);
    for (const { path, gap, height, custom } of results) {
      expect({ path, gap }).toEqual({ path, gap: expect.any(Number) });
      expect(gap).toBeCloseTo(10.5, 1);
      expect(height).toBeCloseTo(91.875, 1); // 6.125rem at the 15px root size
      expect({ path, custom }).toEqual({ path, custom: expect.closeTo(height, 1) });
    }
  }, 60_000);
  test("leaves the space below the navigation at 1400 px unchanged", async () => {
    const results = await measurePages({ width: 1400, height: 900 }, false, ["/setup", "/reports", "/status"]);
    for (const { gap, height, custom } of results) {
      expect(gap).toBeCloseTo(12, 1);
      expect(height).toBeCloseTo(98, 1);
      expect(custom).toBeCloseTo(height, 1);
    }
  }, 60_000);
  const entry = (id: string, over: Partial<IssueActivityViewModel["runs"][number]>): IssueActivityViewModel["runs"][number] => ({
    id, stageId: "implementation", stepId: null, attempt: 1, kind: "producer", status: "succeeded", machine: null, outcome: null,
    startedAt: "2026-10-20T10:00:00Z", finishedAt: "2026-10-20T10:05:00Z", result: null, events: [], nextEventBefore: null, reusedFrom: null, ...over,
  });
  const script = (id: string, over: Partial<IssueActivityViewModel["runs"][number]>) => entry(id, { kind: "script", stageId: "verify", stepId: "check", attempt: 0, status: "done", outcome: "done", ...over });
  const LONG = "a-worker-with-a-rather-long-name";
  const activity: IssueActivityViewModel = {
    issueId: "github:sample/repo#20", nextRunBefore: null,
    runs: [
      entry("run-worker", { machine: { kind: "worker", name: LONG }, outcome: "done" }),
      entry("run-coordinator", { machine: { kind: "coordinator" }, outcome: "done" }),
      entry("run-old", {}),
      script("script-done", { machine: { kind: "worker", name: "pi" } }),
      script("script-lost", { machine: { kind: "worker", name: "pi" }, status: "lost", outcome: "lost" }),
      script("script-running", { machine: { kind: "worker", name: "pi" }, status: "running", outcome: null, finishedAt: null }),
      script("script-here", { machine: { kind: "coordinator" }, stepId: "a-step-with-a-rather-long-identifier-too" }),
    ],
  };
});

describe("Implementation progress", () => {
  const longTodo = "A very long current todo that goes on and on ".repeat(8);
  const todos = {
    finished: 30, total: 30, percent: 100, skipped: 0, current: longTodo,
    items: Array.from({ length: 12 }, (_, index) => ({ id: `t${index}`, text: `${longTodo}${index}`, status: "pending" as const })),
  };
  const todoCard = { working: true, todos };
  const evidenceCard = { working: true, todos: null, evidence: { linked: 12345, total: 23456, percent: 52 } };
  const pageOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const progressRight = (page: Page) => page.evaluate(() => Math.max(...[...document.querySelectorAll(".issue-progress")].map((element) => element.getBoundingClientRect().right)));
});
