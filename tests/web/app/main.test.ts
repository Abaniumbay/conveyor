import { afterEach, describe, expect, test } from "bun:test";
import { EMPTY_DELIVERY } from "../../support/delivery-fixture";
import { chromium, type Browser, type Page, type Route } from "playwright";

import { DashboardFeed } from "../../../src/plugins/dashboard/feed";
import { createWebAuth, hashPassword } from "../../../src/web/auth";
import { normalizeDashboard } from "../../../src/web/model";
import { createWebHandler } from "../../../src/web/server";
import type { DashboardViewModel, IssueActivityViewModel, IssueCardViewModel, IssueConversationViewModel, WorkerStepViewModel } from "../../../src/web/types";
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
    graph: {
      nodes: [
        { id: "github:sample/repo#20", repository: "sample", repositoryColor: 1, number: 20, title, state: "Active", stage: "Implementation", stageId: "implementation", context: false, signal: null },
        { id: "github:sample/repo#21", repository: "sample", repositoryColor: 1, number: 21, title: "Second item", state: "Active", stage: "Review", stageId: "review", context: false, signal: null },
      ],
      relationships: [{ kind: "dependency", from: "github:sample/repo#21", to: "github:sample/repo#20", status: "outstanding" }],
    },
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
    steering: { enabled: false, agent: null, selected: null, recent: [] }, selectedIssue: null, csrfToken: "",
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

function startApp(options: { role?: "user" | "superuser"; runs?: DashboardViewModel["activeWork"]["runs"]; issue?: Partial<IssueCardViewModel>; conversation?: IssueConversationViewModel; activity?: IssueActivityViewModel; workers?: boolean } = {}) {
  const role = options.role ?? "superuser";
  const state = { title: "Before", issue: options.issue, workerJobRuns: true, workerDrained: false, workerId: "w-1", workerStepEnded: false };
  const drains: string[] = [], reclassified: unknown[][] = [], dismissed: unknown[][] = [];
  const findings: Array<{ id: string; type: string; state: string; author: string; location: string | null; url: string; summary: string; priority?: string; advisory?: true; dismissal?: { actor: string; reason: string } }> = ["open", "resolved", "dismissed", "withdrawn", "advisory"].map((findingState) => ({
    id: `finding-${findingState}`, type: "general", state: findingState === "advisory" ? "open" : findingState, author: "reviewer", location: null, url: "https://example.com/reviews/1", summary: `A ${findingState} finding`,
    ...(findingState === "open" ? { priority: "P1" } : {}),
    ...(findingState === "advisory" ? { priority: "P3", advisory: true as const } : {}),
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
  const reportFindings = {
    total: 5, reviewRounds: 9,
    byType: [{ type: "criterion-not-met", findings: 3, rounds: 2, share: 2 / 9 }, { type: "test-not-discriminating", findings: 2, rounds: 2, share: 2 / 9 }, { type: "general", findings: 0, rounds: 0, share: 0 }],
    byRepository: [{ key: "a-repository-with-a-very-long-identifier-name", count: 5 }],
    byAuthor: [{ key: "codex-reviewer[bot]-with-a-long-author-name", count: 5 }],
    byWeek: [{ key: "2026-W43", count: 5 }],
  };
  const reportMachines = [
    { key: "coordinator", kind: "coordinator" as const, name: "Coordinator", steps: 3, runMs: 3_600_000, failedShare: 1 / 3, lostShare: 0, avgWaitMs: null },
    { key: "worker:w-pi", kind: "worker" as const, name: "pi", steps: 4, runMs: 10_800_000, failedShare: 0.25, lostShare: 0.25, avgWaitMs: 180_000 },
    { key: "worker:w-long", kind: "worker" as const, name: "a-worker-named-with-forty-characters-xx", steps: 120, runMs: 360_000_000, failedShare: 0, lostShare: 1, avgWaitMs: 4_000 },
  ];
  const reportWeeks = [{ week: "2026-W43", delivered: 2, firstPassRate: 0.5, avgReturnsPerItem: 0.5 }, { week: "2026-W42", delivered: 1, firstPassRate: 1, avgReturnsPerItem: 0 }];
  const handler = createWebHandler({
    auth,
    username: "operator",
    getDashboardSnapshot: () => feed.snapshot(),
    subscribeDashboardFeed: (listener, after) => feed.subscribe(listener, after),
    getDashboardFeedStatus: () => feed.status,
    getRecentActivity: () => ({
      types: ["done"], repositoryIds: [], nextCursor: null, rangeStartedAt: "2026-10-19T12:00:00Z",
      events: [{ id: "e1", occurredAt: "2026-10-20T11:00:00Z", type: "done", repository: "sample", repositoryColor: 1, issueNumber: 19, issueTitle: "Shipped thing", issueUrl: "/issues/sample/19", fromStage: "review", toStage: null, reason: null }],
    }),
    getSteeringView: () => ({ enabled: true, agent: "omid", selected: { id: "run-1", status: "succeeded", startedAt: "2026-10-20T10:00:00Z", finishedAt: "2026-10-20T10:01:00Z", events: [{ sequence: 1, type: "report", text: "Board checked.", createdAt: "2026-10-20T10:01:00Z" }] }, recent: [{ id: "run-1", status: "succeeded", startedAt: "2026-10-20T10:00:00Z" }] }),
    getReport: ({ period, repository }) => ({ period, range: null, delivery: EMPTY_DELIVERY, since: null, repository, repositories: ["sample"], totals: reportTotals, byRepository: [], byMonth: [], byWeek: reportWeeks, byStage: [], byMachine: reportMachines, items: [], findings: reportFindings, importedWithoutHistory: 0, generatedAt: "2026-10-20T12:00:00Z" }),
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
      ? { issueId, now: { stage: "implementation", state: "active", reason: null, since: null }, transitions: [], ...({ workerJobs: [{ id: "job-1", worker: "a-worker-with-a-rather-long-name", stageId: "verify", stepId: "check", startedAt: "2026-10-20T12:00:00Z", finishedAt: null, lost: false }] } as object), skippedReviews: [], findings: [{
        id: "finding-1", type: "test-not-discriminating", state: "open", priority: "P2", author: "a-reviewer-with-a-rather-long-login", location: "src/web/app/a/very/long/path/to/a/file-with-a-long-name.tsx:120",
        url: "https://example.com/reviews/1", summary: "A_very_long_unbroken_review_summary_that_must_wrap_instead_of_widening_the_page_".repeat(3),
      }, ...findings] }
      : null,
    getIssueRoute: (reference) => "repository" in reference && reference.repository === "sample" && reference.number === 7 ? { id: "github:sample/repo#7", repository: "sample", number: 7 } : null,
    getIssueDetails: (issueId) => issueId === "github:sample/repo#7" ? { ...issue(7, "Finished long ago", { state: "done", tone: "success" }), csrfToken: "" } : null,
    getAgentProfiles: () => [omid],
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
      await page.waitForFunction(() => document.querySelector("[data-connection-state]")?.textContent === "Connected");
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

  const criterionRow = (id: string, text: string, extra: Partial<IssueCardViewModel["acceptanceCriteria"][number]> = {}) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
  async function openDetails(page: Page, app: { url: string }) {
    await signIn(page, app.url);
    const family = page.locator(".family-details").first();
    if (await family.count() > 0) await family.click();
    else await page.locator(".issue-title", { hasText: "Before" }).click();
    await page.locator("dialog[open] .details-header h2").waitFor();
  }
  const section = (page: Page, key: string) => page.locator(`dialog[open] [data-summary-section="${key}"]`);
  const isOpenNow = (page: Page, key: string) => section(page, key).evaluate((element) => (element as HTMLDetailsElement).open);
  const planned = { cases: [
    { id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "the first thing works" },
    { id: "T2", criterionId: "AC-2", kind: "negative", proves: "the second thing is refused" },
  ], constraints: { mustNotTouch: ["src/engine"], reuse: ["testPlanOf"], redLines: ["no mocks"] } };

  describe("the Needs attention filter", () => {
    const aTest = { name: "a linked test", file: "tests/sample.test.ts", line: 3, description: "proves it", sourceUrl: null };
    const mixed = () => [
      criterionRow("AC-1", "Crit A", { approved: true }),
      criterionRow("AC-2", "Crit B", { tests: [aTest] }),
      criterionRow("AC-3", "Crit C"),
      criterionRow("AC-4", "Crit D", { approved: true, tests: [aTest, aTest] }),
      criterionRow("AC-5", "Crit E", { manual: true }),
      criterionRow("AC-6", "Crit F", { manual: true, approved: true }),
      criterionRow("AC-7", "Crit G", { approved: true }),
    ];
    const plan = { cases: [{ id: "AC-7.1", criterionId: "AC-7", kind: "behaviour", proves: "G is proven" }], constraints: { mustNotTouch: [], reuse: [], redLines: [] } };
    const crit = (page: Page) => page.locator('dialog[open] [data-summary-section="acceptance-criteria"] [data-criterion-id]');
    const control = (page: Page) => page.locator('dialog[open] [data-summary-section="acceptance-criteria"] button[aria-pressed]');
    const texts = async (page: Page) => (await crit(page).locator(".criterion-text").allInnerTexts());
    async function open(page: Page, app: { url: string }) {
      await openDetails(page, app);
      await section(page, "acceptance-criteria").locator("summary").first().click();
    }
    const all = ["Crit A", "Crit B", "Crit C", "Crit D", "Crit E", "Crit F", "Crit G"];
    const needing = ["Crit A", "Crit B", "Crit C", "Crit E", "Crit G"];

    test("AC-18.1, AC-19.1, AC-19.2: Tab reaches the control with a focus indicator; Enter and Space toggle it", async () => {
      const app = startApp({ issue: { acceptanceCriteria: mixed() } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await open(page, app);
        await page.locator("dialog[open]").evaluate((element) => (element as HTMLElement).focus());
        let reached = false;
        for (let presses = 0; presses < 60 && !reached; presses++) {
          await page.keyboard.press("Tab");
          reached = await page.evaluate(() => document.activeElement?.matches("[data-summary-section='acceptance-criteria'] button[aria-pressed]") ?? false);
        }
        expect(reached).toBe(true);
        const indicator = await control(page).evaluate((element) => { const style = getComputedStyle(element); return { outline: parseFloat(style.outlineWidth), shadow: style.boxShadow }; });
        expect(indicator.outline > 0 || indicator.shadow !== "none").toBe(true);
        await page.keyboard.press("Enter");
        expect(await control(page).getAttribute("aria-pressed")).toBe("true");
        expect(await crit(page).count()).toBe(5);
        await page.keyboard.press("Enter");
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
        expect(await crit(page).count()).toBe(7);
        const scrollTop = () => page.locator("dialog[open]").evaluate((element) => element.scrollTop);
        const inView = () => control(page).evaluate((element) => { const box = element.getBoundingClientRect(); return box.top >= 0 && box.bottom <= window.innerHeight; });
        const before = await scrollTop();
        await page.keyboard.press("Space");
        expect(await control(page).getAttribute("aria-pressed")).toBe("true");
        expect(await crit(page).count()).toBe(5);
        expect(await scrollTop()).toBe(before);
        expect(await inView()).toBe(true);
        await page.keyboard.press("Space");
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
        expect(await crit(page).count()).toBe(7);
        expect(await scrollTop()).toBe(before);
        expect(await inView()).toBe(true);
        expect(await page.evaluate(() => document.activeElement?.hasAttribute("aria-pressed"))).toBe(true);
      } finally {
        app.stop();
      }
    }, 30_000);
  });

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

  test("a worker's page opens from the System panel, lists its steps, pages to older ones and fits 360 px in light and dark", async () => {
    const app = startApp({ workers: true });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      await page.evaluate(() => { document.documentElement.dataset.sameDocument = "yes"; });
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto(`${app.url}/board`);
        await page.locator("[data-server-status] > summary").click();
        expect(await page.locator(".worker-summary").textContent()).toBe("1 of 1 workers connected, 1 of 2 slots in use");
        expect(await overflow()).toBeLessThanOrEqual(0);
        await page.evaluate(() => { document.documentElement.dataset.sameDocument = "yes"; });
        await page.locator(".worker-list a", { hasText: "a-worker-with-a-rather-long-name" }).click();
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
      await page.goto(`${app.url}/board`);
      const held = Promise.withResolvers<Route>();
      const workerRequests = "**/api/v1/workers/**";
      await page.route(workerRequests, held.resolve, { times: 1 });
      await page.locator("[data-server-status] > summary").click();
      const workerLink = page.locator(".worker-list a", { hasText: "a-worker-with-a-rather-long-name" });
      const firstRequest = page.waitForRequest(workerRequests, { timeout: 10_000 });
      await Promise.all([firstRequest, workerLink.click()]);
      const firstRoute = await held.promise;
      await page.goBack();
      // The board draw clears the first visit's data URL before the second visit requests it again.
      await page.locator('body[data-dashboard-view="board"]').waitFor({ timeout: 10_000 });
      await page.locator("[data-server-status] > summary").click();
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

  test("an idle dashboard sends no requests", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      // The page's clock is the test's: its timers (the five-second stream check among them) run only when the test moves it.
      await page.clock.install();
      await signIn(page, app.url);
      await page.waitForFunction(() => document.querySelector("[data-connection-state]")?.textContent === "Connected");
      // The observer is in place before the clock moves.
      const requests: string[] = [];
      page.on("request", (request) => requests.push(request.url()));

      // Longer than the stream check's period: it has run (twice with this much time), and the page asked for nothing.
      await page.clock.runFor(11_000);

      expect(requests).toEqual([]);
      expect(await page.locator("[data-connection-state]").textContent()).toBe("Connected");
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

  test("moves between its views without loading another page", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.evaluate(() => { Reflect.set(window, "stayed", true); });

      await page.locator(".tabs a", { hasText: "Graph" }).click();
      await page.locator("[data-graph-node]").first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/graph");
      expect(await page.locator("[data-graph-node]").count()).toBe(2);

      await page.locator(".tabs a", { hasText: "Recent" }).click();
      await page.locator(".recent-feed, main", { hasText: "Shipped thing" }).first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/recent");

      await page.locator(".tabs a", { hasText: "Repositories" }).click();
      await page.locator("main", { hasText: "owner/sample" }).first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/repositories");

      expect(await page.evaluate(() => Reflect.get(window, "stayed"))).toBe(true);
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

  test("fits a phone screen without horizontal scrolling", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      for (const path of ["/", "/graph", "/recent", "/attention", "/repositories", "/repositories/sample", "/team", "/reports", "/operator", "/accounts", "/profile", "/settings/notifications", "/about"]) {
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

describe("Summary jump links", () => {
  const criterion = (id: string, text: string) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [] });
  const todoItems = Array.from({ length: 30 }, (_, index) => ({ id: `t${index}`, text: `Todo number ${index}`, status: "pending" as const }));
  const long = (extra: Partial<IssueCardViewModel> = {}): Partial<IssueCardViewModel> => ({
    labels: ["web"], activity: "Running verification", todos: { items: todoItems, total: 30, finished: 0, percent: 0, skipped: 0, current: null },
    acceptanceCriteria: Array.from({ length: 20 }, (_, index) => criterion(`AC-${index + 1}`, `Criterion number ${index + 1}`)), ...extra,
  });
  /** Every top-level section at once, one of them with a long unbroken name. */
  const everything = (): Partial<IssueCardViewModel> => long({
    blocked: true, reason: "Stopped", activity: "Running verification", duration: "3m 12s", issueType: "Feature", issueFields: [{ name: "Effort", value: "Medium" }],
    dependencies: [{ id: "dep", repository: "foundation", number: 40, title: "Required foundation", url: null, satisfied: true }],
    indicators: [{ id: "long", label: "A".repeat(60), state: "passing" as const, symbol: "✓", stateWord: "passing", progress: "1/1", detail: "ok", url: null, observedAt: "2026-09-29T11:59:00Z", reference: null, entries: [] }],
    manualGates: [{ stageId: "review", kind: "board", gateId: null, required: true, waiting: true, approvedBy: null, approvedAt: null }],
    testPlan: { cases: [{ id: "T1", criterionId: "AC-404", kind: "behaviour", proves: "strays" }], constraints: { mustNotTouch: ["src/engine"], reuse: ["a"], redLines: ["b"] } },
  });
  const everyLabel = ["Blocking reason", "Item facts", "Relationships", "A".repeat(60), "Manual gate approvals", "Todos", "Acceptance criteria", "Constraints", "Test plan", "Issue type and fields", "Source labels"];
  const row = (page: Page) => page.locator("dialog[open] [data-summary-links]");
  const link = (page: Page, label: string) => row(page).getByRole("link", { name: label, exact: true });
  const sectionOf = (page: Page, key: string) => page.locator(`dialog[open] [data-summary-section="${key}"]`);
  const panelOf = (page: Page) => page.locator("dialog[open] [data-detail-panel='summary']");
  const isOpenNow = (page: Page, key: string) => sectionOf(page, key).evaluate((element) => (element as HTMLDetailsElement).open);
  async function open(page: Page, app: { url: string }, path = "/issues/sample/20") {
    await signIn(page, app.url);
    await page.goto(`${app.url}${path}`);
    await page.locator("dialog[open] .details-header h2").waitFor();
    // The panel slides in; measure once it has arrived.
    await page.evaluate(() => Promise.all(document.querySelector("dialog[open]")!.getAnimations().map((animation) => animation.finished)));
  }
  /** Opens or closes a section with the disclosure control a reader uses, then checks it got there. */
  async function setOpen(page: Page, key: string, want: boolean, tap = false) {
    if ((await isOpenNow(page, key)) !== want) {
      const heading = sectionOf(page, key).locator("summary").first();
      if (tap) await heading.tap(); else await heading.click();
    }
    expect(await isOpenNow(page, key)).toBe(want);
  }
  async function expandAll(page: Page) {
    for (const key of await page.locator("dialog[open] [data-summary-section]").evaluateAll((elements) => elements.map((element) => element.getAttribute("data-summary-section")!))) await setOpen(page, key, true);
  }
  /** Where the section's heading sits against the link row and the visible panel. */
  const geometry = (page: Page, key: string) => page.evaluate((name) => {
    const heading = document.querySelector(`dialog[open] [data-summary-section="${name}"] summary`)!.getBoundingClientRect();
    const nav = document.querySelector("dialog[open] [data-summary-links]")!.getBoundingClientRect();
    const panel = document.querySelector("dialog[open] [data-detail-panel='summary']")!.getBoundingClientRect();
    return { top: heading.top, bottom: heading.bottom, rowTop: nav.top, rowBottom: nav.bottom, panelTop: panel.top, panelBottom: panel.bottom };
  }, key);
  /** Waits until the heading has landed clear of the row and inside the panel, then checks it. */
  const expectClear = async (page: Page, key: string) => {
    await page.waitForFunction((name) => {
      const heading = document.querySelector(`dialog[open] [data-summary-section="${name}"] summary`)!.getBoundingClientRect();
      const nav = document.querySelector("dialog[open] [data-summary-links]")!.getBoundingClientRect();
      const panel = document.querySelector("dialog[open] [data-detail-panel='summary']")!.getBoundingClientRect();
      return heading.top >= nav.bottom - 1 && heading.bottom <= panel.bottom + 1;
    }, key);
    const g = await geometry(page, key);
    expect(g.top).toBeGreaterThanOrEqual(g.rowBottom - 1);
    expect(g.bottom).toBeLessThanOrEqual(g.panelBottom + 1);
  };
  const activeSection = (page: Page) => page.evaluate(() => document.activeElement?.closest("[data-summary-section]")?.getAttribute("data-summary-section") ?? null);
  /** Scrolls the panel to its start (opening a section scrolls its heading into view) and checks the section starts below the visible part. */
  const belowTheFold = async (page: Page, key: string) => {
    await panelOf(page).evaluate((panel) => { panel.scrollTop = 0; });
    const g = await geometry(page, key);
    expect(g.top).toBeGreaterThan(g.panelBottom);
  };
  /** Presses Tab from the selected tab until the link with this label has focus. */
  async function tabTo(page: Page, label: string) {
    await page.locator("dialog[open] [role='tab'][aria-selected='true']").focus();
    const count = await row(page).locator("a").count();
    for (let step = 0; step < count; step += 1) {
      await page.keyboard.press("Tab");
      if ((await page.evaluate(() => document.activeElement?.closest("[data-summary-links]") !== null && document.activeElement?.tagName === "A")) && (await page.evaluate(() => document.activeElement?.textContent)) === label) return;
    }
    throw new Error(`Tab never reached the ${label} link`);
  }
  const flag = (page: Page) => page.evaluate(() => { (document.documentElement as HTMLElement & { flag?: boolean }).flag = true; });
  const flagKept = (page: Page) => page.evaluate(() => (document.documentElement as HTMLElement & { flag?: boolean }).flag);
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
  const progressRight = (page: Page) => page.evaluate(() => Math.max(...[...document.querySelectorAll(".todo-progress")].map((element) => element.getBoundingClientRect().right)));
});
