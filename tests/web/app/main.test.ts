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
      ? { issueId, now: { stage: "implementation", state: "active", reason: null, since: null }, transitions: [], usage: [], ...({ workerJobs: [{ id: "job-1", worker: "a-worker-with-a-rather-long-name", stageId: "verify", stepId: "check", startedAt: "2026-10-20T12:00:00Z", finishedAt: null, lost: false }] } as object), skippedReviews: [], findings: [{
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

  test("AC-30.2, AC-31.2, AC-36.1: criterion rows open to their own cases, the text shows once, Constraints is its own section", async () => {
    const app = startApp({ issue: { acceptanceCriteria: [criterionRow("AC-1", "First criterion"), criterionRow("AC-2", "Second criterion")], testPlan: planned } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      const first = page.locator('dialog[open] [data-criterion-id="AC-1"]');
      await first.locator("summary").click();
      const firstText = await first.innerText();
      expect(firstText).toContain("T1");
      expect(firstText).toContain("the first thing works");
      expect(firstText).not.toContain("T2");
      const second = page.locator('dialog[open] [data-criterion-id="AC-2"]');
      await second.locator("summary").click();
      const secondText = await second.innerText();
      expect(secondText).toContain("T2");
      expect(secondText).toContain("the second thing is refused");
      expect(secondText).not.toContain("T1");
      // Every section open: the criterion text is shown once.
      for (const element of await page.locator("dialog[open] [data-summary-section]:not([open])").all()) await element.locator("summary").first().click();
      expect(await page.locator("dialog[open]").getByText("First criterion").locator("visible=true").count()).toBe(1);
      const constraints = section(page, "constraints");
      expect(await constraints.evaluate((element) => element.parentElement?.getAttribute("data-detail-panel"))).toBe("delivery");
      expect(await constraints.evaluate((element) => element.closest("[data-test-plan]") === null)).toBe(true);
      expect(await page.locator('dialog[open] [data-summary-section="test-plan"]').count()).toBe(0);
      const text = await constraints.innerText();
      for (const expected of ["Must not touch", "Reuse", "Red lines", "src/engine", "testPlanOf", "no mocks"]) expect(text).toContain(expected);
    } finally {
      app.stop();
    }
  }, 30_000);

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

  test("AC-4.1: the collapsed Manual gate approvals heading counts only waiting approvals", async () => {
    const gate = (stageId: string, waiting: boolean) => ({ stageId, gateId: null, kind: "board" as const, required: true, waiting, approvedBy: null, approvedAt: null });
    const app = startApp({ issue: { manualGates: [gate("a", true), gate("b", true), gate("c", false)] } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      expect(await isOpenNow(page, "manual-gates")).toBe(true);
      await section(page, "manual-gates").locator("summary").click();
      const heading = await section(page, "manual-gates").locator("summary").innerText();
      expect(heading).toContain("2 waiting");
      expect(heading).not.toContain("3 waiting");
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

  test("AC-32.2: a roll-up item's Test plan fallback opens to its cases grouped by criterion", async () => {
    const child = { id: "c1", repository: "sample", number: 99, title: "Child", url: null, satisfied: false };
    const cases = [
      { id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "one" }, { id: "T2", criterionId: "AC-1", kind: "edge", proves: "two" },
      { id: "T3", criterionId: "AC-2", kind: "negative", proves: "three" },
    ];
    const app = startApp({ issue: { children: [child], acceptanceCriteria: [criterionRow("AC-1", "First criterion"), criterionRow("AC-2", "Second criterion")], testPlan: { cases, constraints: { mustNotTouch: [], reuse: [], redLines: [] } } } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDelivery(page, app);
      expect(await isOpenNow(page, "test-plan")).toBe(true);
      const text = await section(page, "test-plan").innerText();
      const order = ["AC-1", "T1", "T2", "AC-2", "T3"].map((needle) => text.indexOf(needle));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((left, right) => left - right)).toEqual(order);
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

  test("shows no test plan section for an item without a plan in a browser", async () => {
    const app = startApp({ issue: { acceptanceCriteria: [{ id: "AC-1", text: "First criterion", approved: false, manual: false, baseSatisfiedReason: null, tests: [] }], testPlan: null } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.locator(".issue-title", { hasText: "Before" }).click();
      await page.locator("dialog[open] .details-header h2").waitFor();
      await page.locator("dialog[open]", { hasText: "First criterion" }).waitFor();
      expect(await page.locator("dialog[open] [data-test-plan]").count()).toBe(0);
      expect(await page.locator("dialog[open]").getByText("Test plan").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("names the open item in the title and returns to the view's name when it closes", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      expect(await page.title()).toBe("Board · Conveyor");

      await page.locator(".issue-title", { hasText: "Before" }).click();
      await page.locator("dialog[open]").waitFor();
      expect(await page.title()).toBe("#20 Before · Conveyor");
      await page.keyboard.press("Escape");
      // The board redraws on the next frame after the address changes.
      await page.waitForFunction(() => document.title === "Board · Conveyor");
      expect(new URL(page.url()).pathname).toBe("/");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("opens an older item address on the tab it names", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);

      await page.goto(`${app.url}/issues/sample/20/journey`);

      await page.locator("dialog[open] .details-header h2", { hasText: "Before" }).waitFor();
      expect(await page.locator("dialog[open] [role='tab'][aria-selected='true']").textContent()).toBe("Journey");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("shows a finding's type and lets a superuser change it at 360 px without sideways scrolling", async () => {
    const app = startApp({ workers: true });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);

      await page.goto(`${app.url}/issues/sample/20/journey`);

      const finding = page.locator("dialog[open] [data-finding-id='finding-1']");
      await finding.waitFor();
      expect(await finding.locator("[data-finding-type]").textContent()).toBe("Test Not Discriminating");
      // The Journey does not list steps on workers, even when the server still sends them: Activity does.
      expect(await page.locator("dialog[open] [data-worker-jobs]").count()).toBe(0);
      expect(await page.locator("dialog[open]").getByText("Steps on workers").count()).toBe(0);
      const select = finding.locator("select[name='type']");
      const button = finding.getByRole("button", { name: "Change type" });
      expect(await select.isVisible() && await button.isVisible()).toBe(true);
      const overflow = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("dialog[open], dialog[open] *")]
        .some((element) => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX === "visible" && element.getBoundingClientRect().right > window.innerWidth + 1));
      expect(overflow).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const box = await button.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(360);

      await select.selectOption("security");
      await button.click();
      await page.waitForFunction(() => document.querySelector("[data-finding-id='finding-1'] [data-finding-type]")?.textContent === "Security");
      expect(app.reclassified).toEqual([["github:sample/repo#20", "finding-1", "security", "operator"]]);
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

  test("an open worker page follows the worker: a step that ends is shown as ended, and a worker enrolled under the name does not show the old one's steps", async () => {
    const app = startApp({ workers: true });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/workers/a-worker-with-a-rather-long-name`);
      const first = page.locator('[data-step="step-1"]');
      await first.waitFor();
      expect(await first.textContent()).toContain("running");
      app.endWorkerStep();
      await page.waitForFunction(() => !document.querySelector('[data-step="step-1"]')?.textContent?.includes("running"));
      expect(await first.textContent()).toContain("done");
      app.replaceWorker();
      await page.getByText("ran no steps yet").waitFor();
      expect(await page.locator(".worker-step").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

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

  test("AC-41.2 and AC-42.2: the Journey shows each finding's priority beside its type and labels an unfixed advisory finding Not fixed at 360 px", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20/journey`);
      const row = (id: string) => page.locator(`dialog[open] [data-finding-id='${id}']`);
      await row("finding-1").waitFor();
      expect(await row("finding-1").locator("[data-finding-priority]").textContent()).toBe("P2");
      expect(await row("finding-1").locator("[data-finding-type]").textContent()).toBe("Test Not Discriminating");
      expect(await row("finding-advisory").locator("[data-finding-priority]").textContent()).toBe("P3");
      expect(await row("finding-advisory").locator("[data-finding-status]").textContent()).toBe("Not fixed");
      expect(await row("finding-open").locator("[data-finding-status]").textContent()).toBe("Open");
      expect(await row("finding-resolved").locator("[data-finding-status]").textContent()).toBe("Resolved");
      expect(await row("finding-resolved").locator("[data-finding-priority]").count()).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a superuser dismisses only open findings, with a bounded required reason, and sees the result live", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20/journey`);
      const open = page.locator("dialog[open] [data-finding-id='finding-open']");
      await open.waitFor();
      expect(await open.getByRole("button", { name: "Dismiss", exact: true }).count()).toBe(1);
      for (const state of ["resolved", "dismissed", "withdrawn"]) {
        expect(await page.locator(`dialog[open] [data-finding-id='finding-${state}'] [data-finding-dismiss]`).count()).toBe(0);
      }
      const reason = open.locator("textarea[name='reason']");
      const button = open.getByRole("button", { name: "Dismiss", exact: true });
      expect(await reason.getAttribute("maxlength")).toBe("2000");
      expect(await button.isDisabled()).toBe(true);
      await reason.fill("   ");
      expect(await button.isDisabled()).toBe(true);
      await reason.evaluate((element) => { (element as HTMLTextAreaElement).value = "x".repeat(2001); element.dispatchEvent(new Event("input", { bubbles: true })); });
      await open.locator("[data-finding-dismiss]").evaluate((form) => (form as HTMLFormElement).requestSubmit());
      // Nothing was sent for the invalid reason: the one valid dismissal below is the only request and the only record.
      const requests: Array<{ url: string; csrf: string | undefined; body: string | null }> = [];
      page.on("request", (request) => { if (request.method() === "POST") requests.push({ url: request.url(), csrf: request.headers()["x-csrf-token"], body: request.postData() }); });
      await reason.fill("Accepted as a known risk");
      await button.click();
      await page.locator("dialog[open] [data-finding-id='finding-open'] [data-finding-dismissal]").waitFor();
      expect(await page.locator("dialog[open] [data-finding-id='finding-open'] [data-finding-dismissal]").textContent()).toContain("Accepted as a known risk");
      expect(app.dismissed).toEqual([["github:sample/repo#20", "finding-open", "Accepted as a known risk", "operator"]]);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe(`${app.url}/api/issues/github%3Asample%2Frepo%2320/findings/finding-open/dismiss`);
      expect(JSON.parse(requests[0]!.body!)).toEqual({ reason: "Accepted as a known risk" });
      expect(requests[0]!.csrf).toBeTruthy();
      expect(await open.locator("[data-finding-dismiss]").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a non-superuser sees no Dismiss action on an open finding", async () => {
    const app = startApp({ role: "user" });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20/journey`);
      await page.locator("dialog[open] [data-finding-id='finding-open']").waitFor();
      expect(await page.getByRole("button", { name: "Dismiss", exact: true }).count()).toBe(0);
      expect(await page.locator("[data-finding-dismiss]").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("opens an item the board no longer holds from its own address", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);

      await page.goto(`${app.url}/issues/sample/7`);

      await page.locator("dialog[open] .details-header h2", { hasText: "Finished long ago" }).waitFor();
      expect(await page.locator(".issue-title", { hasText: "Finished long ago" }).count()).toBe(0);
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

  test("sends a message from an open item's conversation", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.locator(".issue-title", { hasText: "Before" }).click();
      await page.locator("dialog[open] [data-detail-tab='conversation']").click();

      await page.locator("dialog[open] textarea[name='message']").fill("Use the existing helper.");
      const [response] = await Promise.all([
        page.waitForResponse((candidate) => candidate.request().method() === "POST" && new URL(candidate.url()).pathname === "/api/issues/github%3Asample%2Frepo%2320/conversation"),
        page.locator("dialog[open] .conversation-compose button[type='submit']").click(),
      ]);

      expect(response.status()).toBe(201);
      expect(new URLSearchParams(response.request().postData() ?? "").get("message")).toBe("Use the existing helper.");
      expect(await page.locator("dialog[open] textarea[name='message']").inputValue()).toBe("");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("keeps a stage's information open while a change is drawn", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await signIn(page, app.url);
      await page.getByRole("button", { name: "About Implementation" }).first().click();
      await page.waitForFunction(() => document.querySelector("#stage-info-stage-implementation")?.hasAttribute("open"));

      app.rename("After");

      await page.locator(".issue-title", { hasText: "After" }).waitFor();
      expect(await page.locator("#stage-info-stage-implementation").getAttribute("open")).not.toBeNull();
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

  test("shows that a view is loading, not the Board, until its own data arrives", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/v1/views/reports*", async (route) => {
        await held;
        await route.continue();
      });

      await page.locator(".tabs a", { hasText: "Reports" }).click();
      await page.locator("main [role='status'].status--loading", { hasText: "Loading Reports…" }).waitFor();
      expect(await page.locator(".stage").count()).toBe(0);

      release();
      await page.locator("main", { hasText: "sample" }).first().waitFor();
      expect(await page.locator("main .status--loading").count()).toBe(0);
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

  test("an item's Activity shows where each run and script step ran, and shows nothing for what has no machine", async () => {
    const app = startApp({ activity });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20/logs`);
      await page.locator("[data-run-id='run-worker']").waitFor();
      const text = (id: string) => page.locator(`[data-run-id='${id}']`).innerText();

      expect(await text("run-worker")).toContain(LONG);
      expect(await text("run-coordinator")).toContain("Coordinator");
      // A run from before machines were recorded shows none: no element, and no placeholder word.
      expect(await page.locator("[data-run-id='run-old'] [data-run-machine]").count()).toBe(0);
      expect(await text("run-old")).not.toMatch(/Coordinator|unknown|null|undefined/i);
      // The row names the stage, then the step.
      expect(await text("script-done")).toMatch(/Verify\s+script · check/);
      expect(await text("script-done")).toContain("pi");
      expect(await text("script-done")).toContain("done");
      expect(await text("script-lost")).toContain("pi · lost with the worker");
      expect(await text("script-lost")).toContain("lost");
      expect(await text("script-running")).toMatch(/so far/);
      expect(await text("script-here")).toContain("Coordinator");
      expect(await text("script-here")).toContain("a-step-with-a-rather-long-identifier-too");
      // A script step has no event log to load.
      expect(await page.locator("[data-run-id='script-done'] .activity-events").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("an item's Activity marks a reused result and names the original execution [AC-27.2][AC-28.1]", async () => {
    const original = script("exec-original", { startedAt: "2026-10-20T09:00:00Z", finishedAt: "2026-10-20T09:30:00Z" });
    const reused = script("script-reused", { reusedFrom: "exec-original", machine: { kind: "coordinator" } });
    const app = startApp({ activity: { ...activity, runs: [reused, original, entry("run-plain", {})] } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20/logs`);
      await page.locator("[data-run-id='script-reused']").waitFor();
      // A row opens to its result and where it came from.
      for (const id of ["script-reused", "exec-original", "run-plain"]) await page.locator(`[data-run-id='${id}'] > summary`).click();
      const text = (id: string) => page.locator(`[data-run-id='${id}']`).innerText();
      expect(await text("script-reused")).toContain("Reused");
      expect(await text("script-reused")).toContain("exec-original");
      expect(await text("script-reused")).not.toMatch(/script-reused|run-plain/);
      expect(await text("exec-original")).not.toContain("Reused");
      expect(await text("run-plain")).not.toContain("Reused");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a reuse whose original is not on the loaded page still shows the original's id [AC-28.2]", async () => {
    const app = startApp({ activity: { issueId: activity.issueId, nextRunBefore: "exec-older", runs: [script("script-reused", { reusedFrom: "exec-not-loaded" })] } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20/logs`);
      await page.locator("[data-run-id='script-reused']").waitFor();
      await page.locator("[data-run-id='script-reused'] > summary").click();
      expect(await page.locator("[data-run-id='script-reused']").innerText()).toContain("exec-not-loaded");
      expect(await page.locator("[data-run-id='exec-not-loaded']").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("Activity without any machine looks as it did before, with no machine element", async () => {
    const app = startApp({ activity: { ...activity, runs: [entry("run-a", {}), entry("run-b", { status: "failed" })] } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20/logs`);
      await page.locator("[data-run-id='run-a']").waitFor();
      expect(await page.locator("[data-run-machine]").count()).toBe(0);
      expect(await page.locator("[data-run-id='run-a'] .log-run-title").innerText()).toMatch(/^Implementation\s+producer · attempt 1$/);
      expect(await page.locator("[data-run-id='run-a'] .log-run-time").count()).toBe(1);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("Activity with long machine and step names fits 360 px in light and dark", async () => {
    const app = startApp({ activity });
    try {
      browser = await chromium.launch();
      for (const colorScheme of ["light", "dark"] as const) {
        const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, colorScheme, reducedMotion: "reduce" });
        await signIn(page, app.url);
        await page.goto(`${app.url}/issues/sample/20/logs`);
        await page.locator("[data-run-id='script-here']").waitFor();
        const fit = await page.evaluate(() => ({
          page: document.documentElement.scrollWidth - window.innerWidth,
          right: Math.max(...[...document.querySelectorAll("[data-run-id]")].map((article) => article.getBoundingClientRect().right - window.innerWidth)),
        }));
        expect({ colorScheme, page: Math.max(0, fit.page), right: Math.max(0, fit.right) }).toEqual({ colorScheme, page: 0, right: 0 });
        await page.close();
      }
    } finally {
      app.stop();
    }
  }, 30_000);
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

  test("AC-44.1: at 360 px a todo card and an evidence card add no horizontal scroll", async () => {
    browser = await chromium.launch();
    for (const overrides of [todoCard, evidenceCard]) {
      const app = startApp({ issue: overrides });
      try {
        const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true });
        await signIn(page, app.url);
        await page.goto(app.url);
        await page.locator(".issue-progress").first().waitFor({ state: "attached" });
        expect(Math.max(0, await pageOverflow(page))).toBe(0);
        expect(await progressRight(page)).toBeLessThanOrEqual(360);
        await page.close();
      } finally {
        app.stop();
      }
    }
  }, 30_000);

  test("AC-45.1: at 360 px the Todos section with its percentage adds no horizontal scroll", async () => {
    const app = startApp({ issue: todoCard });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true });
      await signIn(page, app.url);
      // The Todos section is on the Delivery tab and starts open.
      await page.goto(`${app.url}/issues/sample/20/delivery`);
      await page.locator("dialog[open] .details-header h2").waitFor();
      await page.evaluate(() => Promise.all(document.querySelector("dialog[open]")!.getAnimations().map((animation) => animation.finished)));
      const section = page.locator('dialog[open] [data-summary-section="todos"]');
      expect(await section.innerText()).toContain("100%");
      const fit = await page.evaluate(() => {
        const dialog = document.querySelector("dialog[open]")!;
        const heading = document.querySelector('dialog[open] [data-summary-section="todos"] summary')!.getBoundingClientRect();
        return { page: document.documentElement.scrollWidth - document.documentElement.clientWidth, dialog: dialog.scrollWidth - dialog.clientWidth, right: heading.right };
      });
      expect({ page: Math.max(0, fit.page), dialog: Math.max(0, fit.dialog) }).toEqual({ page: 0, dialog: 0 });
      expect(fit.right).toBeLessThanOrEqual(360);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-46.1 and AC-47.1: progress text uses the themed foreground in the light and the dark theme", async () => {
    browser = await chromium.launch();
    const inks: string[] = [];
    for (const colorScheme of ["light", "dark"] as const) {
      // The progress text is in the card's hover card.
      for (const overrides of [todoCard, evidenceCard]) {
        const selectors = [".card-tip-progress strong", ".card-tip-progress p span"];
        const app = startApp({ issue: overrides });
        try {
          const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme });
          await signIn(page, app.url);
          await page.goto(app.url);
          await page.locator("article.issue--progress").first().hover();
          await page.locator("#card-tip-float").waitFor();
          const colors = await page.evaluate((names) => {
            const probe = document.createElement("span");
            probe.style.color = "var(--ink)";
            document.body.append(probe);
            const ink = getComputedStyle(probe).color;
            probe.remove();
            return { ink, text: names.map((name) => [name, getComputedStyle(document.querySelector(`#card-tip-float ${name}`)!).color]) };
          }, [...selectors]);
          for (const [name, color] of colors.text) expect({ colorScheme, name, color }).toEqual({ colorScheme, name, color: colors.ink });
          inks.push(`${colorScheme}:${colors.ink}`);
          await page.close();
        } finally {
          app.stop();
        }
      }
    }
    expect(new Set(inks.filter((entry) => entry.startsWith("light")).map((entry) => entry.slice(6))).size).toBe(1);
    expect(inks.find((entry) => entry.startsWith("dark"))!.slice(5)).not.toBe(inks.find((entry) => entry.startsWith("light"))!.slice(6));
  }, 60_000);
});
