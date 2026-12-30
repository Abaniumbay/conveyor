import { afterEach, describe, expect, test } from "bun:test";
import { EMPTY_DELIVERY } from "../../support/delivery-fixture";
import { chromium, type Browser, type Page, type Route } from "playwright";

import { DashboardFeed } from "../../../src/plugins/dashboard/feed";
import { createWebAuth, hashPassword } from "../../../src/web/auth";
import { normalizeDashboard } from "../../../src/web/model";
import { createWebHandler } from "../../../src/web/server";
import type { DashboardViewModel, IssueActivityViewModel, IssueCardViewModel, IssueConversationViewModel, IssueJourneyTransitionViewModel, WorkerStepViewModel } from "../../../src/web/types";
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
    steering: { enabled: true, agent: "operator", selected: null, recent: [] }, selectedIssue: null, csrfToken: "",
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

/** The board with the sample repository's pipeline stages replaced, for a test that draws an item's track. */
function withTrack(track: { stages: DashboardViewModel["repositories"][number]["stages"] } | undefined, model: DashboardViewModel): DashboardViewModel {
  return track ? { ...model, repositories: model.repositories.map((repository) => ({ ...repository, stages: track.stages })) } : model;
}

function startApp(options: { role?: "user" | "superuser"; runs?: DashboardViewModel["activeWork"]["runs"]; questions?: DashboardViewModel["questions"]; issue?: Partial<IssueCardViewModel>; conversation?: IssueConversationViewModel; activity?: IssueActivityViewModel; workers?: boolean; track?: { stages: DashboardViewModel["repositories"][number]["stages"]; transitions: IssueJourneyTransitionViewModel[] } } = {}) {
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
  const feed = new DashboardFeed({ build: () => normalizeDashboard(withTrack(options.track, { ...(options.runs ? { ...board(state.title, state.issue), activeWork: { runnerCount: options.runs.length, runnerCapacity: 4, runs: options.runs } } : { ...board(state.title, state.issue), ...(options.workers ? workers() : {}) }), ...(options.questions ? { questions: options.questions } : {}) })), settleMs: 5, maxWaitMs: 20 });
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
      ? { issueId, now: { stage: "implementation", state: "active", reason: null, since: null }, transitions: options.track?.transitions ?? [], ...({ workerJobs: [{ id: "job-1", worker: "a-worker-with-a-rather-long-name", stageId: "verify", stepId: "check", startedAt: "2026-10-20T12:00:00Z", finishedAt: null, lost: false }] } as object), skippedReviews: [], findings: [{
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

/** Follows a link of the Setup menu, opening the menu first. */
async function openSetupLink(page: Page, label: string) {
  const setup = page.locator(".setup-menu");
  if (!(await setup.evaluate((menu) => (menu as HTMLDetailsElement).open))) await setup.locator(":scope > summary").click();
  await setup.locator(".setup-popover a:visible", { hasText: label }).first().click();
}

/** Opens Setup, then the System panel inside it, the way a person reaches the server's state. */
async function openSystem(page: Page) {
  const setup = page.locator(".setup-menu");
  if (!(await setup.evaluate((menu) => (menu as HTMLDetailsElement).open))) await setup.locator(":scope > summary").click();
  await page.locator("[data-server-status] > summary").click();
  await page.locator(".setup-system-panel").waitFor();
}

/** Opens the item's Findings tab (its row on a phone), as a reader does from the item page. */
async function openFindings(page: Page, url: string) {
  await page.goto(`${url}/issues/sample/20`);
  await page.locator("dialog[open] [data-detail-tab='findings'], dialog[open] [data-summary-section='findings'] > summary").click();
}

async function signIn(page: Page, url: string) {
  const returnTo = encodeURIComponent("/");
  await page.goto(`${url}/login?returnTo=${returnTo}`);
  await page.locator('input[name="username"]').fill("operator");
  await page.locator('input[name="password"]').fill(password);
  await Promise.all([page.waitForURL((url) => url.pathname === "/"), page.locator('button[type="submit"]').click()]);
  // The board holds Before, under the track or, while it needs the reader, in Needs you.
  await page.locator('[data-item-title="Before"], .parent-chip, .needs-you-entry').first().waitFor({ state: "attached" });
}

/** Where the board shows the item titled Before: its card under the track, its parent chip, or its Needs you card. */
function beforeOnBoard(page: Page) {
  return page.locator('article.issue[data-item-title="Before"] .card-open:visible, .parent-chip:has(.parent-chip-title:text-is("Before")):visible, .needs-you-entry:has(.needs-you-title:text-is("Before")) a[href^="/issues/"]:visible, .phone-row:has(.phone-row-title:text-is("Before")):visible').first();
}

/** Opens Before from the board: a card's first click chooses it and the second opens it; a chip, a Needs you card's link or a phone row opens at once. */
async function openBefore(page: Page) {
  const target = beforeOnBoard(page);
  await target.waitFor();
  if (await target.evaluate((element) => element.matches(".card-open"))) await target.dblclick();
  else await target.click();
}

const option = (id: string, label: string, kind: "retry-now" | "return" | "pause", recommended: boolean) => ({
  id, label, kind, action: `${label} does this.`, cost: `${label} costs that.`, recommended, recommendedReason: recommended ? "It is the safest." : null, delayMinutes: null, stage: null,
});
/** A stopped item with an Operator's explanation and three options, the second one recommended. */
const stoppedItem = {
  blocked: true, reason: "long raw text ".repeat(30), stopHeadline: "Review found two blocking findings", stopCause: "Return limit" as const,
  stopExplanation: {
    stopId: "stop-1", source: "operator" as const, whatHappened: "It was sent back three times.", why: "The plan and the criterion disagree.", certainty: "likely" as const, cause: "Return limit",
    holdsUp: { waiting: ["Build search UI"], summary: "One item waits for it." }, whoActs: "You: pick an option.", retryAt: null,
    options: [option("again", "Retry now", "retry-now", false), option("back", "Send back to Planning", "return", true), option("hold", "Pause", "pause", false)],
  },
};
const stateCard = (page: Page) => page.locator("dialog[open] [data-state-card]");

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

      await page.locator('article.issue[data-item-title="After"], .parent-chip:has(.parent-chip-title:text-is("After"))').first().waitFor({ state: "attached" });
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

      await openBefore(page);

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

  test("shows the item as a page under a usable header, with the board behind it inert, and Back returns to the board", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, app.url);

      await openBefore(page);
      const itemPage = page.locator("dialog.item-page[open]");
      await itemPage.locator(".details-header h2", { hasText: "Before" }).waitFor();
      // The page starts right below the header, also when the header grows while it is open, and fills the width.
      const pageMeetsHeader = () => page.waitForFunction(() => {
        const header = document.querySelector(".dashboard-sticky")?.getBoundingClientRect();
        const item = document.querySelector("dialog.item-page[open]")?.getBoundingClientRect();
        return header !== undefined && item !== undefined && Math.abs(item.top - header.bottom) < 1;
      }, undefined, { timeout: 3000 });
      await pageMeetsHeader();
      await page.addStyleTag({ content: ".dashboard-sticky{padding-bottom:24px}" });
      await pageMeetsHeader();
      expect(Math.round((await itemPage.boundingBox())?.width ?? 0)).toBe(1280);
      // Nothing behind it takes a click.
      expect(await page.evaluate(() => document.querySelector("dialog.item-page")?.matches(":modal"))).toBe(false);
      expect(await page.locator("main.dashboard > [inert]").count()).toBeGreaterThan(0);

      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.waitForURL((url) => url.pathname === "/");
      expect(await page.locator("dialog[open]").count()).toBe(0);
      await page.waitForFunction(() => document.querySelector("main.dashboard > [inert]") === null, undefined, { timeout: 3000 });

      // The header stays in reach while an item is open: its navigation leaves the item for another view.
      await openBefore(page);
      await itemPage.waitFor();
      await page.locator(".app-nav-link", { hasText: "History" }).click();
      await page.waitForURL((url) => url.pathname === "/recent");
      await page.waitForFunction(() => document.querySelector("dialog[open]") === null && !document.documentElement.hasAttribute("data-item-open"), undefined, { timeout: 3000 });
    } finally {
      app.stop();
    }
  }, 30_000);

  test("the Story lists messages and moves newest first, opens only the newest message, and its filters separate them", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 9, 20, 10, minute)).toISOString();
    const move = (id: string, fromStage: string | null, toStage: string, minute: number, kind = "advance") =>
      ({ id, fromStage, toStage, kind, status: "completed", resultStatus: null, reason: kind === "correction" ? "Two blocking findings" : null, requiredFixes: kind === "correction" ? ["Fix the reruns"] : [], actor: "Conveyor", createdAt: at(minute), completedAt: at(minute) });
    const message = (id: number, minute: number, text: string) => ({ id, stageId: "implementation", actorType: "agent", actorId: "omid", actorName: "Omid", actorTitle: "Developer", message: text, createdAt: at(minute) });
    const app = startApp({
      conversation: { issueId: "github:sample/repo#20", messages: [message(1, 5, "## Plan\nFirst message"), message(2, 30, "**Second** message\nwith more")] },
      track: {
        stages: [{ id: "implementation", name: "Implementation", count: 1 }, { id: "review", name: "Review", count: 0 }],
        transitions: [move("t1", null, "implementation", 0, "onboarded"), move("t2", "implementation", "review", 20), move("t3", "review", "implementation", 25, "correction")],
      },
    });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20`);
      const rows = page.locator("dialog[open] [data-story-list] > [data-story-row]");
      await rows.nth(4).waitFor();
      expect(await rows.locator("summary .story-line").allTextContents()).toEqual(["Second message", "Sent back: Review to Implementation", "Moved on: Implementation to Review", "Plan", "Entered Implementation"]);
      expect(await rows.locator("details").evaluateAll((elements) => elements.map((element) => (element as HTMLDetailsElement).open))).toEqual([true, false, false, false, false]);
      expect(await rows.nth(0).locator(".markdown strong").textContent()).toBe("Second");
      expect(await page.locator("dialog[open] [data-detail-tab='story'] [data-tab-count]").textContent()).toBe(" 5");
      await rows.nth(1).locator("summary").click();
      expect(await rows.nth(1).innerText()).toContain("Two blocking findings");
      expect(await rows.nth(1).innerText()).toContain("Fix the reruns");
      await page.locator("dialog[open] [data-story-filter='messages']").click();
      expect(await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-story-row")))).toEqual(["message", "message"]);
      await page.locator("dialog[open] [data-story-filter='moves']").click();
      expect(await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-story-row")))).toEqual(["move", "move", "move"]);
      expect(await page.locator("dialog[open] [data-story-filter][aria-pressed='true']").textContent()).toBe("Moves");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a parent's track shows how many of its children stand at each station", async () => {
    const child = (number: number, index: number, name: string) => ({ id: `c${number}`, repository: "sample", number, title: `Part ${number}`, url: null, satisfied: index === 3, station: { index, count: 4, name } });
    const app = startApp({
      issue: { children: [child(51, 1, "Implementation"), child(52, 1, "Implementation"), child(53, 3, "Done")] },
      track: { stages: [{ id: "implementation", name: "Implementation", count: 1 }, { id: "review", name: "Review", count: 0 }], transitions: [] },
    });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20`);
      await page.locator("dialog[open] [data-item-track]").waitFor();
      expect(await page.locator("dialog[open] [data-item-station]").evaluateAll((stations) => stations.map((station) => station.querySelector("[data-station-parts]")?.textContent ?? ""))).toEqual(["", "2 parts", "", "1 part"]);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("the item page's state card shows the agent's open question from the live model, and the run of a working item", async () => {
    const question = { id: "q-7", issueId: "github:sample/repo#20", repository: "sample", repositoryColor: 1, issueNumber: 20, issueTitle: "Before", prompt: "Which layout should the page use?", reason: "The issue names two.", options: [{ id: "compact", label: "Compact" }], allowFreeText: false, answerError: null };
    const asked = startApp({ questions: [question], issue: { blocked: true, state: "needs-input" } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, asked.url);
      await page.goto(`${asked.url}/issues/sample/20`);
      const card = page.locator("dialog[open] [data-state-card]");
      await card.waitFor();
      expect(await card.getAttribute("data-state-card")).toBe("question");
      expect(await card.locator("h3").innerText()).toBe("Which layout should the page use?");
      expect(await card.locator("form[data-answer-form]").getAttribute("action")).toBe("/questions/q-7/answer");
    } finally {
      asked.stop();
    }
    const working = startApp({ runs: [{ id: "run-9", issueId: "github:sample/repo#20", repository: "sample", repositoryColor: 1, issueNumber: 20, issueTitle: "Before", stageId: "implementation", kind: "agent", startedAt: "2026-10-20T12:00:00Z", agent: "Kaveh", machine: "worker-2" }], issue: { working: true, activity: "Writing the parser" } });
    try {
      const page = await browser!.newPage();
      await signIn(page, working.url);
      await page.goto(`${working.url}/issues/sample/20`);
      const card = page.locator("dialog[open] [data-state-card='working']");
      await card.waitFor();
      expect(await card.locator(".state-card-run").innerText()).toContain("Kaveh");
      expect(await card.locator(".state-card-run").innerText()).toContain("on worker-2");
      expect(await card.locator("h3").innerText()).toBe("Writing the parser");
    } finally {
      working.stop();
    }
  }, 30_000);

  test("on a phone the item page is one column of closed rows, with the message field at the bottom and the item's actions in Details", async () => {
    const app = startApp({ issue: {
      pausable: true, working: true,
      acceptanceCriteria: [{ id: "AC-1", text: "First criterion", approved: false, manual: false, baseSatisfiedReason: null, tests: [] }], testPlan: null,
      todos: { finished: 0, total: 1, skipped: 0, current: "Write it", items: [{ id: "t-1", text: "Write it", status: "in_progress" }] },
    } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
      await signIn(page, app.url);
      await page.goto(`${app.url}/issues/sample/20`);
      await page.locator("dialog[open] [data-summary-section='findings'] .summary-meta").waitFor();
      const rows = await page.evaluate(() => [...document.querySelectorAll("dialog[open] .item-body > * > [data-summary-section]")]
        .sort((first, second) => first.getBoundingClientRect().top - second.getBoundingClientRect().top)
        .map((row) => ({ name: row.getAttribute("data-summary-section"), open: (row as HTMLDetailsElement).open })));
      expect(rows.map((row) => row.name)).toEqual(["story", "findings", "acceptance-criteria", "todos", "details", "activity"]);
      // The facts keep their own defaults; Story, Findings and Logs start closed unless the address names one.
      expect(rows.filter((row) => row.open).map((row) => row.name)).toEqual(["acceptance-criteria", "todos"]);
      expect(await page.locator("dialog[open] [role='tablist']").count()).toBe(0);

      // The page slides in as it opens; measure where it comes to rest.
      await page.evaluate(() => Promise.all(document.querySelector("dialog[open]")!.getAnimations().map((animation) => animation.finished)));
      const edges = await page.evaluate(() => ({
        compose: document.querySelector("dialog[open] [data-conversation-form]")!.getBoundingClientRect().bottom,
        nav: document.querySelector(".app-nav")!.getBoundingClientRect().top,
      }));
      expect(Math.abs(edges.compose - edges.nav)).toBeLessThanOrEqual(1);

      expect(await page.locator("dialog[open] .details-header [data-pause-form]").count()).toBe(0);
      expect(await page.locator("dialog[open] [data-summary-section='details'] [data-pause-form]").count()).toBe(1);

      // Wider than a phone the page has its tabs again, and the actions go back to the header.
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator("dialog[open] [role='tablist']").waitFor();
      expect(await page.locator("dialog[open] .details-header [data-pause-form]").count()).toBe(1);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("draws the item's own track with the time at each stage and the returns between them", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 9, 20, 10, minute)).toISOString();
    const move = (id: string, fromStage: string | null, toStage: string, minute: number, kind = "advance") =>
      ({ id, fromStage, toStage, kind, status: "completed", resultStatus: null, reason: null, requiredFixes: [], actor: "Conveyor", createdAt: at(minute), completedAt: at(minute) });
    const app = startApp({
      track: {
        stages: [{ id: "plan", name: "Planning", count: 0 }, { id: "implementation", name: "Implementation", count: 1 }, { id: "review", name: "Review", count: 1 }],
        transitions: [
          move("t1", null, "plan", 0), move("t2", "plan", "implementation", 10), move("t3", "implementation", "review", 40),
          move("t4", "review", "implementation", 45, "correction"), move("t5", "implementation", "review", 50), move("t6", "review", "implementation", 52, "correction"),
        ],
      },
    });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, app.url);
      await openBefore(page);
      const track = page.locator("dialog.item-page[open] [data-item-track]");
      await track.locator("[data-item-return]").waitFor();

      expect(await track.locator("[data-item-station] .item-station-name").allTextContents()).toEqual(["Backlog", "Planning", "Implementation", "Review", "Done"]);
      expect(await track.locator('[aria-current="step"]').getAttribute("data-item-station")).toBe("implementation");
      expect(await track.locator('[data-item-station="plan"] .item-station-time').textContent()).toBe("10m");
      expect(await track.locator('[data-item-station="review"] .item-station-time').textContent()).toBe("7m");
      expect(await track.locator('[data-item-station="backlog"] .item-station-time').count()).toBe(0);
      expect(await track.locator('[data-item-return="review:implementation"]').textContent()).toBe("2× sent back from Review to Implementation");
      expect(await track.getAttribute("class")).toContain("item-track--waiting");
    } finally {
      app.stop();
    }
  }, 30_000);

  const criterionRow = (id: string, text: string, extra: Partial<IssueCardViewModel["acceptanceCriteria"][number]> = {}) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
  async function openDetails(page: Page, app: { url: string }) {
    await signIn(page, app.url);
    await openBefore(page);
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
    }
    const all = ["Crit A", "Crit B", "Crit C", "Crit D", "Crit E", "Crit F", "Crit G"];
    const needing = ["Crit A", "Crit B", "Crit C", "Crit E", "Crit G"];

    test("AC-1.2, AC-2.1, AC-3.1 to AC-12.3: a new panel is unfiltered; the filter keeps what needs attention, counts it and restores the list", async () => {
      const app = startApp({ issue: { acceptanceCriteria: mixed(), testPlan: plan } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await open(page, app);
        expect(await texts(page)).toEqual(all);
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
        expect(await control(page).innerText()).toContain("5");
        expect(await section(page, "acceptance-criteria").innerText()).not.toContain("No criteria need attention");
        await control(page).click();
        expect(await control(page).getAttribute("aria-pressed")).toBe("true");
        expect(await texts(page)).toEqual(needing);
        expect(await control(page).innerText()).toContain("5");
        expect(await section(page, "acceptance-criteria").innerText()).not.toContain("No criteria need attention");
        await control(page).click();
        expect(await texts(page)).toEqual(all);
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
        await control(page).click();
        await page.keyboard.press("Escape");
        await page.waitForURL((url) => url.pathname === "/");
        await openBefore(page);
        await page.locator("dialog[open] .details-header h2").waitFor();
        expect(await texts(page)).toEqual(all);
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
      } finally {
        app.stop();
      }
    }, 30_000);

    test("AC-12.1 and AC-12.2: when nothing needs attention the section says so, with the filter off and on", async () => {
      const app = startApp({ issue: { acceptanceCriteria: [criterionRow("AC-1", "Crit D", { approved: true, tests: [aTest] }), criterionRow("AC-2", "Crit F", { manual: true, approved: true })] } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await open(page, app);
        expect(await section(page, "acceptance-criteria").innerText()).toContain("No criteria need attention");
        expect(await control(page).innerText()).toContain("0");
        expect(await texts(page)).toEqual(["Crit D", "Crit F"]);
        await control(page).click();
        expect(await crit(page).count()).toBe(0);
        expect(await section(page, "acceptance-criteria").innerText()).toContain("No criteria need attention");
      } finally {
        app.stop();
      }
    }, 30_000);

    test("AC-13.1, AC-14.1: a live patch keeps the filter as the person set it", async () => {
      const app = startApp({ issue: { acceptanceCriteria: mixed() } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await open(page, app);
        await control(page).click();
        app.rename("After");
        await page.locator("dialog[open] .details-header h2", { hasText: "After" }).waitFor();
        expect(await control(page).getAttribute("aria-pressed")).toBe("true");
        expect(await texts(page)).toEqual(needing);
        await control(page).click();
        app.rename("Later");
        await page.locator("dialog[open] .details-header h2", { hasText: "Later" }).waitFor();
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
        expect(await texts(page)).toEqual(all);
      } finally {
        app.stop();
      }
    }, 30_000);

    test("AC-17.1: the count rises while the filter is off, then falls while it is on, with the exact label each time", async () => {
      const app = startApp({ issue: { acceptanceCriteria: mixed() } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await open(page, app);
        const label = async () => (await control(page).innerText()).trim();
        expect(await label()).toBe("Needs attention (5)");
        const [a, b, c, d, e, f, g] = mixed();
        app.setCriteria([a!, b!, c!, { ...d!, approved: false }, e!, f!, g!]);
        await page.waitForFunction(() => document.querySelector("dialog[open] [data-summary-section='acceptance-criteria'] button[aria-pressed]")?.textContent?.includes("(6)"));
        expect(await label()).toBe("Needs attention (6)");
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
        await control(page).click();
        expect(await label()).toBe("Needs attention (6)");
        app.setCriteria([{ ...a!, tests: [aTest] }, { ...b!, approved: true }, c!, { ...d!, approved: false }, e!, f!, g!]);
        await page.waitForFunction(() => document.querySelector("dialog[open] [data-summary-section='acceptance-criteria'] button[aria-pressed]")?.textContent?.includes("(4)"));
        expect(await label()).toBe("Needs attention (4)");
        expect(await control(page).getAttribute("aria-pressed")).toBe("true");
      } finally {
        app.stop();
      }
    }, 30_000);

    test("AC-15.1, AC-16.1: live patches move criteria in and out of the filtered list and update the count", async () => {
      const app = startApp({ issue: { acceptanceCriteria: mixed() } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await open(page, app);
        expect(await control(page).innerText()).toContain("5");
        await control(page).click();
        const [a, b, c, d, e, f, g] = mixed();
        app.setCriteria([{ ...a!, tests: [aTest] }, b!, c!, d!, e!, f!, g!]);
        await page.waitForFunction(() => [...document.querySelectorAll("dialog[open] [data-criterion-id]")].length === 4);
        expect(await texts(page)).toEqual(["Crit B", "Crit C", "Crit E", "Crit G"]);
        expect(await control(page).innerText()).toContain("4");
        expect(await control(page).getAttribute("aria-pressed")).toBe("true");
        app.setCriteria([{ ...a!, tests: [aTest] }, b!, c!, { ...d!, approved: false }, e!, f!, g!]);
        await page.waitForFunction(() => [...document.querySelectorAll("dialog[open] [data-criterion-id]")].length === 5);
        expect(await texts(page)).toEqual(["Crit B", "Crit C", "Crit D", "Crit E", "Crit G"]);
        expect(await control(page).innerText()).toContain("5");
        await control(page).click();
        app.setCriteria([{ ...a!, tests: [aTest] }, { ...b!, approved: true }, { ...c!, approved: true, tests: [aTest] }, d!, e!, f!, g!]);
        await page.waitForFunction(() => document.querySelector("dialog[open] [data-summary-section='acceptance-criteria'] button[aria-pressed]")?.textContent?.includes("2"));
        expect(await control(page).innerText()).toContain("2");
      } finally {
        app.stop();
      }
    }, 30_000);

    test("AC-17.2: a live patch that clears the last one says none need attention", async () => {
      const app = startApp({ issue: { acceptanceCriteria: [criterionRow("AC-1", "Crit A", { approved: true })] } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage();
        await open(page, app);
        await control(page).click();
        app.setCriteria([criterionRow("AC-1", "Crit A", { approved: true, tests: [aTest] })]);
        await section(page, "acceptance-criteria").getByText("No criteria need attention").waitFor();
        expect(await crit(page).count()).toBe(0);
        expect(await control(page).innerText()).toContain("0");
      } finally {
        app.stop();
      }
    }, 30_000);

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

    test("AC-20.1, AC-21.1, AC-21.2: at 360 px a tap toggles the filter and nothing scrolls sideways", async () => {
      const long = "word ".repeat(30) + "x".repeat(80);
      const longTest = { ...aTest, name: "a_very_long_test_name_".repeat(5), file: "tests/web/" + "deeply/".repeat(10) + "sample.test.ts" };
      const rows = Array.from({ length: 12 }, (_, index) => index < 10
        ? criterionRow(`AC-${index + 1}`, index === 0 ? long : `Crit ${index + 1}`, index === 1 ? { tests: [longTest] } : {})
        : criterionRow(`AC-${index + 1}`, `Crit ${index + 1}`, { approved: true, tests: [aTest] }));
      const app = startApp({ issue: { acceptanceCriteria: rows } });
      try {
        browser = await chromium.launch();
        const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
        await open(page, app);
        const measure = () => page.evaluate(() => {
          const sectionElement = document.querySelector("dialog[open] [data-summary-section='acceptance-criteria']")!;
          sectionElement.querySelectorAll("details.criterion-evidence").forEach((details) => { (details as HTMLDetailsElement).open = true; });
          const dialog = document.querySelector("dialog[open]")!;
          const dialogStyle = getComputedStyle(dialog);
          const dialogEdge = dialog.getBoundingClientRect().right - parseFloat(dialogStyle.paddingRight) - parseFloat(dialogStyle.borderRightWidth);
          const button = sectionElement.querySelector("button[aria-pressed]")!.getBoundingClientRect();
          return { section: sectionElement.scrollWidth - sectionElement.clientWidth, right: sectionElement.getBoundingClientRect().right, dialogEdge, dialog: dialog.scrollWidth - dialog.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth, buttonRight: button.right, buttonLeft: button.left, buttonHeight: button.height, minTarget: 2.75 * parseFloat(getComputedStyle(document.documentElement).fontSize) };
        });
        const fits = (m: Awaited<ReturnType<typeof measure>>) => { expect(m.section).toBeLessThanOrEqual(0); expect(m.right).toBeLessThanOrEqual(m.dialogEdge + 0.5); expect(m.right).toBeLessThanOrEqual(360); expect(m.dialog).toBeLessThanOrEqual(0); expect(m.page).toBeLessThanOrEqual(0); expect(m.buttonRight).toBeLessThanOrEqual(360); expect(m.buttonLeft).toBeGreaterThanOrEqual(0); };
        fits(await measure());
        expect((await control(page).innerText()).trim()).toBe("Needs attention (10)");
        await control(page).tap();
        expect(await control(page).getAttribute("aria-pressed")).toBe("true");
        expect(await crit(page).count()).toBe(10);
        const filtered = await measure();
        fits(filtered);
        expect(filtered.buttonHeight).toBeGreaterThanOrEqual(filtered.minTarget - 0.5);
        await control(page).tap();
        expect(await control(page).getAttribute("aria-pressed")).toBe("false");
        expect(await crit(page).count()).toBe(12);
        app.setCriteria(rows.map((row) => ({ ...row, approved: true, tests: [aTest] })));
        await section(page, "acceptance-criteria").getByText("No criteria need attention").waitFor();
        fits(await measure());
        await control(page).tap();
        fits(await measure());
      } finally {
        app.stop();
      }
    }, 30_000);
  });

  test("AC-30.2, AC-31.2, AC-36.1: criterion rows open to their own cases, the text shows once, Constraints is its own section", async () => {
    const app = startApp({ issue: { acceptanceCriteria: [criterionRow("AC-1", "First criterion"), criterionRow("AC-2", "Second criterion")], testPlan: planned } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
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
      expect(await constraints.evaluate((element) => element.parentElement?.hasAttribute("data-item-facts"))).toBe(true);
      expect(await constraints.evaluate((element) => element.closest("[data-test-plan]") === null)).toBe(true);
      expect(await page.locator('dialog[open] [data-summary-section="test-plan"]').count()).toBe(0);
      const text = await constraints.innerText();
      for (const expected of ["Must not touch", "Reuse", "Red lines", "src/engine", "testPlanOf", "no mocks"]) expect(text).toContain(expected);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-1.1, AC-2.2: a click opens a collapsed Todos section and a second click closes it", async () => {
    const todos = { finished: 1, skipped: 0, total: 2, current: null, items: [{ id: "a", text: "Write test", status: "done" as const }, { id: "b", text: "Make it pass", status: "pending" as const }] };
    const app = startApp({ issue: { todos } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      expect(await isOpenNow(page, "todos")).toBe(false);
      expect(await page.getByText("Make it pass").isVisible()).toBe(false);
      await section(page, "todos").locator("summary").click();
      expect(await isOpenNow(page, "todos")).toBe(true);
      expect(await page.getByText("Make it pass").isVisible()).toBe(true);
      await section(page, "todos").locator("summary").click();
      expect(await isOpenNow(page, "todos")).toBe(false);
      expect(await page.getByText("Make it pass").isVisible()).toBe(false);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-1.2: Criteria starts open with its rows, and its heading closes it", async () => {
    const app = startApp({ issue: { acceptanceCriteria: [criterionRow("AC-1", "First criterion"), criterionRow("AC-2", "Second criterion")] } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      expect(await isOpenNow(page, "acceptance-criteria")).toBe(true);
      expect(await page.getByText("First criterion").isVisible()).toBe(true);
      expect(await page.getByText("Second criterion").isVisible()).toBe(true);
      await section(page, "acceptance-criteria").locator("summary").first().click();
      expect(await isOpenNow(page, "acceptance-criteria")).toBe(false);
      expect(await page.getByText("First criterion").isVisible()).toBe(false);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("a stopped item's card stands under the track on every tab, with its cause, the full result and what it holds up", async () => {
    const app = startApp({ issue: stoppedItem });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      expect(await stateCard(page).getAttribute("data-state-card")).toBe("stopped");
      expect(await stateCard(page).locator("h3").innerText()).toBe("Return limit");
      expect(await stateCard(page).locator('[data-stop-part="why"]').innerText()).toBe("The plan and the criterion disagree.");
      await page.locator("dialog[open] [data-detail-tab='findings']").click();
      expect(await stateCard(page).isVisible()).toBe(true);
      await stateCard(page).getByText("Holds up 1").click();
      expect(await stateCard(page).getByText("Build search UI").isVisible()).toBe(true);
      await stateCard(page).getByRole("button", { name: "Full result" }).click();
      expect(await page.locator("dialog.full-result[open]").innerText()).toContain("long raw text");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("the stop card chooses the recommended option first, sends the option a person picks with their note, and takes their own words", async () => {
    const app = startApp({ issue: stoppedItem });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      const sent: { path: string; fields: URLSearchParams }[] = [];
      await page.route("**/api/issues/*/{choose,answer}", (route: Route) => {
        sent.push({ path: new URL(route.request().url()).pathname, fields: new URLSearchParams(route.request().postData() ?? "") });
        return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      });
      await openDetails(page, app);
      const submit = stateCard(page).locator("[data-stop-submit]");
      const shownDetail = stateCard(page).locator("[data-stop-option-detail]:visible");
      expect(await stateCard(page).locator("input[name='optionId']:checked").getAttribute("value")).toBe("back");
      expect(await submit.innerText()).toBe("Send back to Planning");
      expect(await shownDetail.innerText()).toContain("It is the safest.");
      await stateCard(page).locator('[data-stop-option="hold"]').click();
      expect(await submit.innerText()).toBe("Pause");
      expect(await shownDetail.innerText()).toBe("Pause does this. Cost: Pause costs that.");
      await stateCard(page).getByPlaceholder("Note for the agent, optional").fill("Hold until Monday.");
      await submit.click();
      await stateCard(page).getByText("Done. Conveyor is carrying it out.").waitFor();
      expect(sent.map(({ path, fields }) => [path, fields.get("optionId"), fields.get("note")])).toEqual([["/api/issues/github%3Asample%2Frepo%2320/choose", "hold", "Hold until Monday."]]);
      await stateCard(page).getByRole("button", { name: "Answer in my own words" }).click();
      expect(await stateCard(page).locator("[data-stop-option]").count()).toBe(0);
      await stateCard(page).getByLabel("Your answer").fill("Split it into two items.");
      await Promise.all([
        page.waitForResponse((response) => response.url().endsWith("/answer")),
        stateCard(page).getByRole("button", { name: "Send answer" }).click(),
      ]);
      expect(sent.at(-1)?.path.endsWith("/answer")).toBe(true);
      expect(sent.at(-1)?.fields.get("text")).toBe("Split it into two items.");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-4.1: the collapsed Approvals heading counts the required and only the waiting approvals", async () => {
    const gate = (stageId: string, waiting: boolean) => ({ stageId, gateId: null, kind: "board" as const, required: true, waiting, approvedBy: null, approvedAt: null });
    const app = startApp({ issue: { manualGates: [gate("a", true), gate("b", true), gate("c", false)] } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      expect(await isOpenNow(page, "manual-gates")).toBe(true);
      await section(page, "manual-gates").locator("summary").click();
      const heading = await section(page, "manual-gates").locator("summary").innerText();
      expect(heading).toContain("3 required, 2 waiting");
      expect(heading).not.toContain("3 waiting");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-14.1: the Details row starts closed and lists its facts in order", async () => {
    const app = startApp({ issue: { activity: "Running verification", cost: "$0.42", duration: "3m 12s" } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      expect(await isOpenNow(page, "details")).toBe(false);
      expect(await page.getByText("Running verification").isVisible()).toBe(false);
      await section(page, "details").locator("summary").click();
      const text = await section(page, "details").innerText();
      expect(text.indexOf("Current step")).toBeGreaterThanOrEqual(0);
      expect(text.indexOf("Usage")).toBeGreaterThan(text.indexOf("Current step"));
      expect(text.indexOf("Duration")).toBeGreaterThan(text.indexOf("Usage"));
      expect(await page.getByText("Running verification").isVisible()).toBe(true);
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
      await openDetails(page, app);
      await section(page, "test-plan").locator("summary").click();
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
    todos: { finished: 0, skipped: 0, total: 1, current: null, items: [{ id: "a", text: "Todo", status: "pending" }] },
    acceptanceCriteria: [criterionRow("AC-1", "First criterion"), criterionRow("AC-2", "Second criterion")],
    testPlan: { cases: planned.cases, constraints: planned.constraints },
    parent: { id: "p", repository: "sample", number: 5, title: "Parent", url: null, satisfied: false },
    indicators: [{ id: "ci", label: "CI", state: "passing", symbol: "✓", stateWord: "Passing", progress: "1/1", detail: "ok", url: null, observedAt: "2026-10-01T00:00:00Z", reference: null, entries: [] }],
    issueType: "Feature", labels: ["web"],
  });

  test("AC-41.1, AC-41.2: Tab reaches every section heading, which shows a focus ring in both themes", async () => {
    const app = startApp({ issue: richIssue() });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      const keys = await page.locator("dialog[open] [data-summary-section]").evaluateAll((elements) => elements.map((element) => element.getAttribute("data-summary-section") ?? ""));
      expect(keys).toEqual(["acceptance-criteria", "todos", "indicator-ci", "manual-gates", "relationships", "constraints", "details"]);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("dialog[open] [role='tab'][aria-selected='true']").focus();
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

  test("AC-42.1, AC-43.1: Enter and Space each open then close the focused Todos heading without scrolling", async () => {
    const todos = { finished: 0, skipped: 0, total: 1, current: null, items: [{ id: "a", text: "Make it pass", status: "pending" as const }] };
    const app = startApp({ issue: { todos } });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await openDetails(page, app);
      for (const key of ["Enter", "Space"]) {
        await section(page, "todos").locator("summary").focus();
        const before = await page.locator("dialog[open]").evaluate((element) => element.scrollTop);
        await page.keyboard.press(key);
        expect(await isOpenNow(page, "todos")).toBe(true);
        expect(await page.getByText("Make it pass").isVisible()).toBe(true);
        await page.keyboard.press(key);
        expect(await isOpenNow(page, "todos")).toBe(false);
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
      await openBefore(page);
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

      await openBefore(page);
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
      expect(await page.locator("dialog[open] [role='tab'][aria-selected='true']").getAttribute("data-detail-tab")).toBe("story");
      expect(await page.locator("dialog[open] [data-story-filter][aria-pressed='true']").textContent()).toBe("Moves");
      await page.goto(`${app.url}/issues/sample/20/conversation`);
      await page.locator("dialog[open] .details-header h2", { hasText: "Before" }).waitFor();
      expect(await page.locator("dialog[open] [data-story-filter][aria-pressed='true']").textContent()).toBe("Messages");
      await page.goto(`${app.url}/issues/sample/20/logs`);
      await page.locator("dialog[open] .details-header h2", { hasText: "Before" }).waitFor();
      expect(await page.locator("dialog[open] [role='tab'][aria-selected='true']").getAttribute("data-detail-tab")).toBe("activity");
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

      await openFindings(page, app.url);

      const finding = page.locator("dialog[open] [data-finding-id='finding-1']");
      await finding.waitFor();
      await finding.locator("summary").click();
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

  test("a superuser drains a worker and resumes it at 360 px, and the list follows without a reload", async () => {
    const app = startApp({ workers: true });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      await page.evaluate(() => { document.documentElement.dataset.sameDocument = "yes"; });
      await openSystem(page);

      const worker = page.locator(".worker-list li", { hasText: "a-worker-with-a-rather-long-name" }).first();
      await worker.getByRole("button", { name: "Drain a-worker-with-a-rather-long-name" }).click();
      const resume = worker.getByRole("button", { name: "Resume a-worker-with-a-rather-long-name" });
      await resume.waitFor();
      expect(await worker.textContent()).toContain("takes no new jobs");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

      await resume.click();
      await worker.getByRole("button", { name: "Drain a-worker-with-a-rather-long-name" }).waitFor();
      expect(await worker.textContent()).not.toContain("takes no new jobs");
      expect(app.drains).toEqual(["drain a-worker-with-a-rather-long-name", "resume a-worker-with-a-rather-long-name"]);
      expect(await page.evaluate(() => document.documentElement.dataset.sameDocument)).toBe("yes");
    } finally {
      app.stop();
    }
  }, 30_000);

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
        await openSystem(page);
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
      await page.goto(`${app.url}/board`);
      const held = Promise.withResolvers<Route>();
      const workerRequests = "**/api/v1/workers/**";
      await page.route(workerRequests, held.resolve, { times: 1 });
      await openSystem(page);
      const workerLink = page.locator(".worker-list a", { hasText: "a-worker-with-a-rather-long-name" });
      const firstRequest = page.waitForRequest(workerRequests, { timeout: 10_000 });
      await Promise.all([firstRequest, workerLink.click()]);
      const firstRoute = await held.promise;
      await page.goBack();
      // The board draw clears the first visit's data URL before the second visit requests it again.
      await page.locator('body[data-dashboard-view="board"]').waitFor({ timeout: 10_000 });
      await openSystem(page);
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
      await openFindings(page, app.url);
      const row = (id: string) => page.locator(`dialog[open] [data-finding-id='${id}']`);
      await row("finding-1").waitFor();
      // Open findings come first, by priority; P1 is filled while open; the tab counts them all.
      expect(await page.locator("dialog[open] [data-finding-id]").evaluateAll((rows) => rows.map((element) => element.getAttribute("data-finding-id")))).toEqual(["finding-open", "finding-1", "finding-advisory", "finding-resolved", "finding-dismissed", "finding-withdrawn"]);
      expect(await row("finding-open").locator(".finding-priority--urgent").count()).toBe(1);
      // At phone width the Findings tab is a row, and the row carries the count.
      expect(await page.locator("dialog[open] [data-summary-section='findings'] .summary-meta").textContent()).toBe("6");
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
      await openFindings(page, app.url);
      const open = page.locator("dialog[open] [data-finding-id='finding-open']");
      await open.waitFor();
      await open.locator("summary").click();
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
      await openFindings(page, app.url);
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
      expect(await page.locator('.board article.issue[data-item-title="Finished long ago"]').count()).toBe(0);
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

  test("the header's theme button switches between light and dark from the theme shown, and remembers it", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ colorScheme: "dark" });
      await signIn(page, app.url);
      const toggle = page.locator("[data-theme-toggle]");
      const shown = () => page.evaluate(() => ({ theme: document.documentElement.dataset.theme ?? null, stored: localStorage.getItem("conveyor-theme") }));
      expect(await toggle.getAttribute("aria-label")).toBe("Switch to the light theme");

      await toggle.click();
      expect(await shown()).toEqual({ theme: "light", stored: "light" });
      expect(await toggle.getAttribute("aria-label")).toBe("Switch to the dark theme");
      expect(await page.locator('[data-theme-choice="light"]').getAttribute("aria-pressed")).toBe("true");

      await toggle.click();
      expect(await shown()).toEqual({ theme: "dark", stored: "dark" });
      expect(await toggle.getAttribute("aria-label")).toBe("Switch to the light theme");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("the header says nothing while the stream is live and Reconnecting… when it drops", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.waitForFunction(() => document.querySelector("[data-connection-state]")?.textContent === "Connected");
      expect(await page.locator("[data-connection-alert]").isHidden()).toBe(true);

      app.stop();
      const alert = page.locator(".app-header [data-connection-alert]");
      await alert.waitFor({ state: "visible", timeout: 15_000 });
      expect(await alert.locator("[data-connection-alert-text]").textContent()).toBe("Reconnecting…");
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
        await openBefore(page);
        await page.locator("dialog[open] [data-detail-tab='story']").click();
        const row = page.locator("dialog[open] [data-story-row='message']", { hasText: "quality failed" }).first();
        if (!(await row.locator("details").evaluate((element) => (element as HTMLDetailsElement).open))) await row.locator("summary").click();
        const entry = row.locator(".conversation-message .markdown");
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

  test("sends a message from an open item's conversation", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await openBefore(page);
      await page.locator("dialog[open] [data-detail-tab='story']").click();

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

  test("a message that could not be sent stays in the box with the reason under it", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.route("**/api/issues/*/conversation", (route: Route) => route.request().method() === "POST"
        ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "The service is restarting." }) })
        : route.fallback());
      await openBefore(page);
      const field = page.locator("dialog[open] textarea[name='message']");
      await field.fill("Use the existing helper.");
      await page.locator("dialog[open] .conversation-compose button[type='submit']").click();
      await page.locator("dialog[open] [data-conversation-status]", { hasText: "The service is restarting." }).waitFor();
      expect(await field.inputValue()).toBe("Use the existing helper.");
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
      await page.locator('[data-station="stage:implementation"] .track-station-button').click();
      await page.waitForFunction(() => document.querySelector("#stage-info-stage-implementation")?.hasAttribute("open"));
      // The items by state line up with the panel's other sections.
      const lefts = await page.locator("#stage-info-stage-implementation").evaluate((dialog) => [".stage-dialog-count", ".station-group h3"].map((selector) => dialog.querySelector(selector)!.getBoundingClientRect().left));
      expect(lefts[1]).toBe(lefts[0]!);

      app.rename("After");

      await page.locator('article.issue[data-item-title="After"], .parent-chip:has(.parent-chip-title:text-is("After"))').first().waitFor({ state: "attached" });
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

      await openSetupLink(page, "Graph");
      await page.locator("[data-graph-node]").first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/graph");
      expect(await page.locator("[data-graph-node]").count()).toBe(2);

      await page.locator(".app-nav a", { hasText: "History" }).click();
      await page.locator(".recent-feed, main", { hasText: "Shipped thing" }).first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/recent");

      await openSetupLink(page, "Repositories");
      await page.locator("main", { hasText: "owner/sample" }).first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/repositories");

      expect(await page.evaluate(() => Reflect.get(window, "stayed"))).toBe(true);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("filters the Graph by stage and shows related items as context", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.goto(`${app.url}/graph`);
      await page.locator("[data-graph-node]").first().waitFor();
      await page.locator("select[name='stage']").selectOption("review");
      await page.locator(".graph-view button[type='submit']").click();
      await page.waitForURL((url) => url.search === "?stage=review");
      await page.locator(".graph-node--context").waitFor();
      expect(await page.locator(".graph-node--context").count()).toBe(1);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("opens a team member's profile at its own address and closes back to Team", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await openSetupLink(page, "Team");
      await page.locator(".team-card .card-open", { hasText: "Omid" }).click();
      await page.locator("dialog[open][data-agent-id='omid']").waitFor();
      expect(new URL(page.url()).pathname).toBe("/team/omid");
      await page.keyboard.press("Escape");
      await page.waitForURL((url) => url.pathname === "/team");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("shows Reports and the Operator from their own data", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await signIn(page, app.url);
      await page.locator(".app-nav a:visible", { hasText: "Reports" }).click();
      await page.locator("main", { hasText: "sample" }).first().waitFor();
      expect(new URL(page.url()).pathname).toBe("/reports");
      await page.locator("#report-machines").waitFor();
      expect(await page.locator("#report-machines").locator("xpath=..").locator("tbody tr").count()).toBe(3);
      await page.getByRole("link", { name: "Ask the Operator" }).click();
      await page.locator(".agent-event", { hasText: "Board checked." }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/operator");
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

      await page.locator(".app-nav a:visible", { hasText: "Reports" }).click();
      await page.locator("main [role='status'].status--loading", { hasText: "Loading Reports…" }).waitFor();
      expect(await page.locator(".track-station").count()).toBe(0);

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

      await page.locator(".app-nav a:visible", { hasText: "Reports" }).click();
      await page.locator("main [role='alert']", { hasText: "Reports could not be loaded." }).waitFor();
      expect(await page.locator(".track-station").count()).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("opens Reports on 30 days, loads all time on request, and shows the weekly table without sideways scrolling", async () => {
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
      const active = page.locator(".report-chip--active").first();
      await active.waitFor();
      expect(await active.innerText()).toBe("30 days");
      expect(requests[0]).toBe("");
      expect(periods[0]).toBe("30d");

      const table = page.locator('section[aria-labelledby="report-weeks"] table');
      await table.waitFor();
      expect(await table.locator("thead th").allInnerTexts()).toEqual(["Week", "Delivered", "First-pass rate", "Average returns per item"]);
      expect(await table.locator("tbody th").allInnerTexts()).toEqual(["2026-W43", "2026-W42"]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

      await page.locator("nav[aria-label='Period'] a", { hasText: "All time" }).click();
      await page.waitForURL(/period=all/);
      await page.locator("nav[aria-label='Period'] a.report-chip--active", { hasText: "All time" }).waitFor();
      expect(requests.some((search) => search.includes("period=all"))).toBe(true);
      await page.locator("nav[aria-label='Period'] a", { hasText: "30 days" }).click();
      await page.locator("nav[aria-label='Period'] a.report-chip--active", { hasText: "30 days" }).waitFor();
      expect(new URL(page.url()).search).toBe("?period=30d");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("shows the finding report readably at 360 px without sideways page scrolling", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true });
      await signIn(page, app.url);
      await page.goto(`${app.url}/reports`);
      const section = page.locator('section[aria-labelledby="report-findings"]');
      await section.waitFor();
      await section.scrollIntoViewIfNeeded();
      expect(await section.getByText("criterion-not-met").count()).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const box = await section.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(360);
      const overflowing = await page.evaluate(() => [...document.querySelectorAll('section[aria-labelledby="report-findings"] *')]
        .filter((element) => element.getBoundingClientRect().right > window.innerWidth + 1 && !element.closest(".report-table-wrap")).length);
      expect(overflowing).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("shows each machine's steps at 360 px without any sideways scrolling, a long name wrapping", async () => {
    const app = startApp();
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true });
      await signIn(page, app.url);
      await page.goto(`${app.url}/reports?period=30d`);
      const section = page.locator('section[aria-labelledby="report-machines"]');
      await section.waitFor();
      await section.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
      expect(await section.locator(".report-table-wrap").evaluate((wrap) => wrap.scrollWidth <= wrap.clientWidth)).toBe(true);
      const long = section.locator("tbody th", { hasText: "a-worker-named-with-forty-characters-xx" });
      expect((await long.boundingBox())!.x + (await long.boundingBox())!.width).toBeLessThanOrEqual(360);
      // All five figures stay visible for the machine, each with its label.
      const row = section.locator("tbody tr").nth(1);
      const figures = await row.locator("td").evaluateAll((cells) => cells.map((cell) => ({
        label: cell.getAttribute("data-label"), text: (cell as HTMLElement).innerText.replace(/\s+/g, " ").trim(), visible: cell.getBoundingClientRect().width > 0 && cell.getBoundingClientRect().right <= window.innerWidth,
      })));
      expect(figures.map((figure) => figure.label)).toEqual(["Steps", "Run time", "Failed", "Lost with the worker", "Average wait for a worker"]);
      expect(figures.every((figure) => figure.visible)).toBe(true);
      expect(await row.innerText()).toContain("3 min");
    } finally {
      app.stop();
    }
  }, 30_000);

  test("keeps the Active work list with a long repository id and title inside a 360 px screen in both themes", async () => {
    const longRepository = "RepositoryIdentifierThatIsFarTooLongToFitOnAPhoneWithoutWrapping";
    const longTitle = "AVeryLongTitleWithoutAnySpacesThatMustWrapInsteadOfCreatingASidewaysScrollbarOnPhones";
    const run = (id: string, repository: string, repositoryColor: number) => ({
      id, issueId: `github:${repository}#7`, repository, repositoryColor, issueNumber: 7, issueTitle: longTitle,
      stageId: "implementation", kind: "producer", startedAt: "2026-10-20T12:00:00Z", agent: "Kaveh",
    });
    const app = startApp({ runs: [run("a", longRepository, 3), run("b", "other", 5)] });
    try {
      browser = await chromium.launch();
      for (const colorScheme of ["light", "dark"] as const) {
        const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, colorScheme });
        await signIn(page, app.url);
        await page.goto(app.url);
        await openSystem(page);
        const dots = await page.locator(".runner-status .repository-dot").evaluateAll((nodes) =>
          nodes.map((node) => getComputedStyle(node).backgroundColor));
        expect(new Set(dots).size).toBe(2);
        const overflow = await page.evaluate(() => ({
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          list: Math.max(...[...document.querySelectorAll<HTMLElement>(".runner-status, .runner-status *")].map((element) => element.scrollWidth - element.clientWidth)),
        }));
        expect({ colorScheme, ...overflow }).toEqual({ colorScheme, page: 0, list: 0 });
        await page.close();
      }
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
    id, stageId: "implementation", stepId: null, agent: "Kaveh", attempt: 1, kind: "producer", status: "succeeded", machine: null, outcome: null,
    startedAt: "2026-10-20T10:00:00Z", finishedAt: "2026-10-20T10:05:00Z", result: null, events: [], nextEventBefore: null, reusedFrom: null, ...over,
  });
  const script = (id: string, over: Partial<IssueActivityViewModel["runs"][number]>) => entry(id, { kind: "script", stageId: "verify", stepId: "check", agent: null, attempt: 0, status: "done", outcome: "done", ...over });
  const LONG = "a-worker-with-a-rather-long-name";
  const activity: IssueActivityViewModel = {
    issueId: "github:sample/repo#20", nextRunBefore: null,
    runs: [
      entry("run-worker", { machine: { kind: "worker", name: LONG }, outcome: "done", result: "Prepared the change for review" }),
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
      expect(await text("script-done")).toMatch(/verify · script · check/);
      expect(await text("script-done")).toContain("pi");
      expect(await text("script-done")).toContain("done");
      expect(await text("script-lost")).toContain("pi · lost with the worker");
      expect(await text("script-lost")).toContain("lost");
      expect(await text("script-running")).toMatch(/→ now/);
      expect(await text("script-here")).toContain("Coordinator");
      expect(await text("script-here")).toContain("a-step-with-a-rather-long-identifier-too");
      // A script step has no event log to load.
      expect(await page.locator("[data-run-id='script-done'] .activity-events").count()).toBe(0);
      // Each run is a closed row, except one that still runs; opened, a row shows the run's result.
      const open = (id: string) => page.locator(`[data-run-id='${id}'] > details`).evaluate((element) => (element as HTMLDetailsElement).open);
      expect(await open("run-worker")).toBe(false);
      expect(await open("script-running")).toBe(true);
      expect(await text("run-worker")).not.toContain("Prepared the change for review");
      await page.locator("[data-run-id='run-worker'] summary").click();
      expect(await text("run-worker")).toContain("Prepared the change for review");
      // How a run ended is a word, and a lost, failed or interrupted run's word is in the blocked colour.
      expect(await page.locator("[data-run-id='script-lost'] .run-status").evaluate((element) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--block)";
        element.append(probe);
        const blocked = getComputedStyle(probe).color;
        probe.remove();
        return getComputedStyle(element).color === blocked;
      })).toBe(true);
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
      for (const id of ["script-reused", "exec-original", "run-plain"]) await page.locator(`[data-run-id='${id}'] summary`).click();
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
      await page.locator("[data-run-id='script-reused'] summary").click();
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
      expect(await page.locator("[data-run-id='run-a'] h3").innerText()).toBe("implementation · producer · attempt 1");
      expect(await page.locator("[data-run-id='run-a'] .activity-run-time").count()).toBe(1);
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

describe("the item page's facts column", () => {
  const criterion = (id: string, text: string) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [] });
  const todoItems = Array.from({ length: 30 }, (_, index) => ({ id: `t${index}`, text: `Todo number ${index}`, status: "pending" as const }));
  const long = (extra: Partial<IssueCardViewModel> = {}): Partial<IssueCardViewModel> => ({
    working: false, labels: ["web"], activity: "Running verification", todos: { items: todoItems, total: 30, finished: 0, skipped: 0, current: null },
    acceptanceCriteria: Array.from({ length: 20 }, (_, index) => criterion(`AC-${index + 1}`, `Criterion number ${index + 1}`)), ...extra,
  });
  /** Every row at once, one of them with a long unbroken name. */
  const everything = (): Partial<IssueCardViewModel> => long({
    blocked: true, reason: "Stopped", activity: "Running verification", duration: "3m 12s", issueType: "Feature", issueFields: [{ name: "Effort", value: "Medium" }],
    dependencies: [{ id: "dep", repository: "foundation", number: 40, title: "Required foundation", url: null, satisfied: true }],
    indicators: [{ id: "long", label: "A".repeat(60), state: "passing" as const, symbol: "✓", stateWord: "passing", progress: "1/1", detail: "ok", url: null, observedAt: "2026-09-29T11:59:00Z", reference: null, entries: [] }],
    manualGates: [{ stageId: "review", kind: "board", gateId: null, required: true, waiting: true, approvedBy: null, approvedAt: null }],
    testPlan: { cases: [{ id: "T1", criterionId: "AC-404", kind: "behaviour", proves: "strays" }], constraints: { mustNotTouch: ["src/engine"], reuse: ["a"], redLines: ["b"] } },
  });
  const constraints = { cases: [], constraints: { mustNotTouch: ["src/engine"], reuse: [], redLines: [] } };
  const titles = (page: Page) => page.locator("dialog[open] [data-item-facts] > [data-summary-section] > summary .summary-title").allInnerTexts();
  const sectionOf = (page: Page, key: string) => page.locator(`dialog[open] [data-summary-section="${key}"]`);
  const isOpenNow = (page: Page, key: string) => sectionOf(page, key).evaluate((element) => (element as HTMLDetailsElement).open);
  async function open(page: Page, app: { url: string }, path = "/issues/sample/20") {
    await signIn(page, app.url);
    await page.goto(`${app.url}${path}`);
    await page.locator("dialog[open] .details-header h2").waitFor();
    await page.evaluate(() => Promise.all(document.querySelector("dialog[open]")!.getAnimations().map((animation) => animation.finished)));
  }
  /** Opens or closes a row with the disclosure control a reader uses, then checks it got there. */
  async function setOpen(page: Page, key: string, want: boolean) {
    if ((await isOpenNow(page, key)) !== want) await sectionOf(page, key).locator("summary").first().click();
    expect(await isOpenNow(page, key)).toBe(want);
  }
  const flag = (page: Page) => page.evaluate(() => { (document.documentElement as HTMLElement & { flag?: boolean }).flag = true; });
  const flagKept = (page: Page) => page.evaluate(() => (document.documentElement as HTMLElement & { flag?: boolean }).flag);

  test("AC-1.2, AC-5.1, AC-9: on a wide screen the facts stand beside every tab and scroll on their own", async () => {
    const app = startApp({ issue: everything() });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await open(page, app);
      expect(await page.locator("dialog[open] [role='tab'][aria-selected='true']").getAttribute("data-detail-tab")).toBe("story");
      for (const tab of ["story", "findings", "activity"]) {
        await page.locator(`dialog[open] [data-detail-tab='${tab}']`).click();
        const boxes = await page.evaluate(() => {
          const tabs = document.querySelector("dialog[open] .item-tabs")!.getBoundingClientRect();
          const facts = document.querySelector("dialog[open] [data-item-facts]")!.getBoundingClientRect();
          return { tabsRight: tabs.right, factsLeft: facts.left, factsRight: facts.right, factsTop: facts.top, tabsTop: tabs.top, width: window.innerWidth };
        });
        expect(boxes.factsLeft).toBeGreaterThan(boxes.tabsRight);
        expect(boxes.factsRight).toBeLessThanOrEqual(boxes.width);
        expect(Math.abs(boxes.factsTop - boxes.tabsTop)).toBeLessThanOrEqual(1);
      }
      for (const key of ["todos", "constraints", "details"]) await setOpen(page, key, true);
      const scroll = await page.evaluate(() => {
        const facts = document.querySelector("dialog[open] [data-item-facts]")!;
        const dialog = document.querySelector("dialog[open]")!;
        const title = document.querySelector("dialog[open] .details-header h2")!;
        const before = title.getBoundingClientRect().top;
        facts.scrollTop = facts.scrollHeight;
        return { scrolled: facts.scrollTop, dialog: dialog.scrollTop, moved: title.getBoundingClientRect().top - before };
      });
      expect(scroll.scrolled).toBeGreaterThan(0);
      expect(scroll.dialog).toBe(0);
      expect(scroll.moved).toBe(0);
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-13: at 360 px the facts follow the tabs, every row fits and is a touch target, in both themes", async () => {
    const app = startApp({ issue: everything() });
    try {
      browser = await chromium.launch();
      const context = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
      const page = await context.newPage();
      await open(page, app);
      expect(await titles(page)).toEqual(["Criteria", "Todos", "A".repeat(60), "Approvals", "Linked items", "Constraints", "Test plan", "Details"]);
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        const fit = await page.evaluate(() => ({
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          tabsBottom: document.querySelector("dialog[open] .item-tabs")!.getBoundingClientRect().bottom,
          factsTop: document.querySelector("dialog[open] [data-item-facts]")!.getBoundingClientRect().top,
          rows: [...document.querySelectorAll("dialog[open] [data-item-facts] > [data-summary-section] > summary")].map((summary) => { const r = summary.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height }; }),
        }));
        expect(fit.page).toBeLessThanOrEqual(0);
        expect(fit.factsTop).toBeGreaterThanOrEqual(fit.tabsBottom - 1);
        for (const row of fit.rows) {
          expect(row.left).toBeGreaterThanOrEqual(0);
          expect(row.right, JSON.stringify(fit.rows)).toBeLessThanOrEqual(360);
          expect(row.height).toBeGreaterThanOrEqual(44);
        }
      }
    } finally {
      app.stop();
    }
  }, 30_000);

  test("AC-15, AC-16: a live update adds and removes rows, keeps the tab and what the reader opened or closed", async () => {
    const app = startApp({ issue: long() });
    try {
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await open(page, app);
      await flag(page);
      await page.locator("dialog[open] [data-detail-tab='findings']").click();
      expect(await titles(page)).toEqual(["Criteria", "Todos", "Details"]);
      // The reader closes the default-open row and opens a default-closed one, through the controls.
      await setOpen(page, "acceptance-criteria", false);
      await setOpen(page, "todos", true);
      await setOpen(page, "details", true);
      await setOpen(page, "details", false);
      app.setIssue(long({ testPlan: constraints }));
      await sectionOf(page, "constraints").waitFor();
      expect(await titles(page)).toEqual(["Criteria", "Todos", "Constraints", "Details"]);
      expect(await page.locator('dialog[open] [id$="-section-constraints"]').count()).toBe(1);
      expect(await isOpenNow(page, "constraints")).toBe(false);
      await setOpen(page, "constraints", true);
      app.setIssue(long());
      await page.waitForFunction(() => document.querySelector('dialog[open] [data-summary-section="constraints"]') === null);
      expect(await titles(page)).toEqual(["Criteria", "Todos", "Details"]);
      expect(await flagKept(page)).toBe(true);
      expect(await page.locator("dialog[open] [role='tab'][aria-selected='true']").getAttribute("data-detail-tab")).toBe("findings");
      expect(await isOpenNow(page, "acceptance-criteria")).toBe(false);
      expect(await isOpenNow(page, "todos")).toBe(true);
      expect(await isOpenNow(page, "details")).toBe(false);
    } finally {
      app.stop();
    }
  }, 30_000);
});
