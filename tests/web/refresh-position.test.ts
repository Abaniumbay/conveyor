import { afterEach, describe, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright";
import { DashboardFeed } from "../../src/plugins/dashboard/feed";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { normalizeDashboard } from "../../src/web/model";
import { createWebHandler } from "../../src/web/server";
import type { DashboardPageSelection, DashboardViewModel, IssueCardViewModel, RecentActivityType, StageColumnViewModel, SystemStatusViewModel, WorkerLoadViewModel, WorkerPageViewModel } from "../../src/web/types";
import { fakeCommandBus } from "../support/web-commands";

const password = "correct horse";
let browser: Browser | null = null;

function issue(id: string, number: number, title = id): IssueCardViewModel {
  return {
    id,
    repository: "sample",
    repositoryPaused: false,
    repositoryColor: 1,
    number,
    title,
    url: `https://github.com/sample/repo/issues/${number}`,
    state: "active",
    labels: [],
    issueType: null,
    issueFields: [],
    acceptanceCriteria: [],
    todos: null,
    indicators: [],
    activity: null,
    reason: null,
    cost: null,
    duration: null,
    stateChangedAt: null,
    waiting: null,
    blocked: false,
    inconsistent: false,
    closable: false,
    noSplit: false,
    tone: "active",
    parent: null,
    children: [],
    dependencies: [],
   
    working: false,
    needsAttention: false,
    retryable: false,
    paused: false,
    pausable: false, promoted: false, promotable: false,
    resumable: false,
    resumableRollup: false,
    stoppedRollup: false,
  };
}

function repository(id: string, color: number): DashboardViewModel["repositories"][number] {
  return {
    id, address: `owner/${id}`, addressUrl: null, color, health: "healthy", error: null, errorSummary: null, lastReconciledAt: null, pause: null,
    backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
    setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling", webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled", systemLabels: [] },
    trust: { visibility: "unknown", checkedAt: null, warning: null, permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: [] },
    report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
  };
}

function stage(id: string, name: string, issues: readonly IssueCardViewModel[]): StageColumnViewModel {
  return { id, name, actors: [], cost: null, totalIssues: issues.length, page: 1, totalPages: 1, issues };
}

function dashboard(
  revision: string,
  middleIssues: readonly IssueCardViewModel[],
  beforeIssues: readonly IssueCardViewModel[] = [issue("before-card", 1)],
): DashboardViewModel {
  const empty = stage("done", "Done", []);
  return {
    title: "Refresh position test",
    project: "sample/repo",
    totalUsage: "0 tokens",
    harnessUsage: [],
    draining: null,
    updatedAt: "2026-10-12T12:00:00Z",
    revision,
    view: "board",
    repositoryId: null,
    counts: { board: middleIssues.length, attention: 0 },
    activeWork: { runnerCount: 0, runnerCapacity: 1, runs: [] },
    stages: [
      stage("before", "Before", beforeIssues),
      stage("reader", "Reader", middleIssues),
      stage("after", "After", [issue("after-card", 99)]),
    ],
    backlog: [],
    done: empty,
    attention: stage("attention", "Attention", []),
    questions: [],
    needsYou: [],
    systemWarnings: [],
    repositories: [],
    restrictedRepositories: [],
    steering: { enabled: false, agent: null, selected: null, recent: [] },
    selectedIssue: null,
    csrfToken: "filled-by-handler",
  };
}

function recentDashboard(selection: DashboardPageSelection): DashboardViewModel {
  const types: readonly RecentActivityType[] = selection.recentTypes?.length
    ? selection.recentTypes
    : ["done", "stopped", "sent-back", "moved-forward", "new", "resumed"];
  const repositoryIds = selection.repositoryIds ?? [];
  const hasOlderPage = selection.recentCursor !== null && selection.recentCursor !== undefined;
  const title = "A realistic issue title that is deliberately long enough to prove that the Recent page stays inside a phone viewport without horizontal scrolling";
  const reason = "A realistic transition reason with enough operational detail to stay on one collapsed summary line before the reader expands it in place on their phone.";
  return {
    ...dashboard("recent-1", []),
    view: "recent",
    repositories: [{
      id: "sample", address: "owner/sample", addressUrl: "https://github.com/owner/sample", color: 1,
      health: "healthy", error: null, errorSummary: null, lastReconciledAt: null, backlog: 0,
      stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling", webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled", systemLabels: [] },
      trust: { visibility: "unknown", checkedAt: null, warning: "Repository visibility has not yet been checked.", permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: ["native review findings", "post-enrollment issue title and body edits", "enrollment labels"] },
      report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
    }],
    recent: {
      types,
      repositoryIds,
      rangeStartedAt: hasOlderPage ? null : "2026-10-14T12:00:00.000Z",
      nextCursor: hasOlderPage ? null : { occurredAt: "2026-10-15T11:00:00.000Z", id: "transition:older" },
      events: repositoryIds.length > 0 && !repositoryIds.includes("sample") ? [] : [{
        id: hasOlderPage ? "transition:older" : "transition:newer", occurredAt: "2026-10-15T12:00:00.000Z", type: "stopped",
        repository: "sample", repositoryColor: 1, issueNumber: 72, issueTitle: title, issueUrl: "/issues/sample/72",
        fromStage: "review", toStage: "implementation", reason, summary: null, actor: null,
      }],
    },
  };
}

function dashboardIssues(model: DashboardViewModel): IssueCardViewModel[] {
  return [
    ...model.stages.flatMap((column) => column.issues),
    ...model.backlog,
    ...model.done.issues,
    ...model.attention.issues,
    ...model.needsYou,
  ];
}

function cardPositions(page: Awaited<ReturnType<Browser["newPage"]>>) {
  return page.evaluate(() => {
    const card = document.querySelector('article.issue[data-issue-id="target"]');
    const stage = document.querySelector('[data-station-cell="stage:reader"]');
    const board = document.querySelector<HTMLElement>(".board");
    return {
      cardTop: card?.getBoundingClientRect().top ?? null,
      stageLeft: stage?.getBoundingClientRect().left ?? null,
      scrollX: board?.scrollLeft ?? 0,
      scrollY: window.scrollY,
      path: location.pathname + location.search + location.hash,
    };
  });
}

/** Counts the application's redraws from now on; a live change is drawn by a redraw. */
async function armReplacement(page: Awaited<ReturnType<Browser["newPage"]>>) {
  await page.evaluate(() => {
    const counted = window as typeof window & { redraws?: number };
    if (counted.redraws === undefined) document.addEventListener("conveyor:dashboard-rendered", () => { counted.redraws = (counted.redraws ?? 0) + 1; });
    counted.redraws = 0;
  });
}

async function waitForArmedReplacement(
  page: Awaited<ReturnType<Browser["newPage"]>>,
  changedCard?: { id: string; present: boolean },
) {
  await page.waitForFunction((expected) => {
    const redrawn = ((window as typeof window & { redraws?: number }).redraws ?? 0) > 0;
    if (!redrawn || !expected) return redrawn;
    return (document.querySelector(`article.issue[data-issue-id="${expected.id}"]`) !== null) === expected.present;
  }, changedCard);
}

const BOARD_SELECTION: DashboardPageSelection = { view: "board", column: null, page: 1, doneLimit: 100, runId: null, issueId: null };
const EMPTY_RECENT = { types: [], repositoryIds: [], rangeStartedAt: null, nextCursor: null, events: [] };
const DEFAULT_STATUS: SystemStatusViewModel = {
  memory: { usedBytes: 1, totalBytes: 2, processBytes: 1 },
  disk: { available: true, usedBytes: 1, totalBytes: 2, availableBytes: 1 },
  storage: { artifacts: { available: true, usedBytes: 1, totalBytes: 2, availableBytes: 1 }, temporaryDirectory: { available: false }, workspaceScratch: { available: false } },
  uptimeSeconds: 1,
};

/**
 * A dashboard server whose board the test controls. Changing what `revision` returns is a change of
 * state: like the service, the live feed then rebuilds the model and streams the patches.
 */
function startDashboard(state: {
  dashboard: (selection: DashboardPageSelection) => DashboardViewModel;
  revision: () => string;
  /** How long a command takes to be accepted. */
  commandDelayMs?: () => number;
  answerQuestion?: (questionId: string, answer: string) => Promise<void>;
  approveManualGate?: () => Promise<void>;
  setBoardApprovalRequirement?: (required: boolean) => void;
  systemStatus?: () => SystemStatusViewModel;
  workerPage?: (name: string) => WorkerPageViewModel | null;
}) {
  const auth = createWebAuth({
    passwordHash: hashPassword(password, { salt: "0123456789abcdef" }),
    sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
    secureCookies: false,
  });
  const board = () => state.dashboard(BOARD_SELECTION);
  const feed = new DashboardFeed({
    build: () => normalizeDashboard(board()),
    status: async () => state.systemStatus?.() ?? DEFAULT_STATUS,
    settleMs: 5,
    maxWaitMs: 20,
    statusIntervalMs: 200,
  });
  let published = state.revision();
  const watcher = setInterval(() => {
    const current = state.revision();
    if (current === published) return;
    published = current;
    feed.invalidate();
  }, 50);
  const delayed = async <T,>(work: () => T | Promise<T>): Promise<T> => {
    const delay = state.commandDelayMs?.() ?? 0;
    if (delay > 0) await Bun.sleep(delay);
    return work();
  };
  const { commands } = fakeCommandBus({
    answerQuestion: (questionId: string, answer: string) => delayed(() => state.answerQuestion?.(questionId, answer)), approveManualGate: () => delayed(() => state.approveManualGate?.()),
    setBoardApprovalRequirement: (_issueId: string, _stageId: string, required: boolean) => delayed(() => state.setBoardApprovalRequirement?.(required)),
    reorderBacklog: () => {}, moveBacklogIssue: () => {}, startSteering: () => "run-1",
    postIssueMessage: () => ({}), retryIssue: () => ({}), resumeIssue: () => ({}), pauseIssue: () => ({}), resumeRollupParent: () => ({}), dismissFinding: () => {},
  });
  const handler = createWebHandler({
    auth,
    username: "operator",
    getDashboardSnapshot: () => feed.snapshot(),
    subscribeDashboardFeed: (listener, after) => feed.subscribe(listener, after),
    getDashboardFeedStatus: () => feed.status,
    getRecentActivity: (selection) => state.dashboard(selection).recent ?? EMPTY_RECENT,
    getDashboardDone: ({ limit, q, repositoryIds }) => Object.values(normalizeDashboard(state.dashboard({ ...BOARD_SELECTION, doneLimit: limit, q, repositoryIds: [...repositoryIds] })).items)
      .filter((item) => item.placement === "done"),
    isReady: () => true,
    webhookPath: "/hooks/custom",
    dispatch: (name, input, actor) => commands.dispatch(name, input, actor),
    handleWebhook: () => ({}),
    handleMcp: () => ({}),
    getSteeringRun: () => null,
    getSteeringEvents: () => [],
    getIssueActivity: () => null,
    getWorkerPage: (name) => state.workerPage?.(name) ?? null,
    getIssueRunEvents: () => null,
    getIssueConversation: () => null,
    getIssueJourney: () => null,
    getIssueRoute: (reference) => {
      const card = dashboardIssues(board()).find((candidate) => "id" in reference
        ? candidate.id === reference.id
        : candidate.repository === reference.repository && candidate.number === reference.number);
      return card ? { id: card.id, repository: card.repository, number: card.number } : null;
    },
    getAgentProfiles: () => [],
    getAgentProfile: () => null,
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const stop = server.stop.bind(server);
  return Object.assign(server, {
    stop: (force?: boolean) => {
      clearInterval(watcher);
      feed.close();
      return stop(force);
    },
    /** Resolves once the latest change has been streamed, with the sequence of its last patch. */
    published: async () => {
      while (published !== state.revision()) await Bun.sleep(10);
      return feed.snapshot().seq;
    },
  });
}

/** Loads a dashboard address and waits for the application to draw it. */
async function openView(page: Awaited<ReturnType<Browser["newPage"]>>, port: number | undefined, path: string) {
  await page.goto(`http://127.0.0.1:${port}${path}`);
  await page.locator("main.dashboard").waitFor();
}

const sampleQuestion = (id: string) => ({
  id, issueId: "card-1", repository: "sample", repositoryColor: 1, issueNumber: 3, issueTitle: "Card",
  prompt: `Which database (${id})?`, reason: "It decides the schema.", options: [{ id: "postgres", label: "PostgreSQL" }], allowFreeText: false,
});

/** Opens the Needs you list from its button in the header. */
async function openNeedsYou(page: Awaited<ReturnType<Browser["newPage"]>>) {
  const menu = page.locator("details[data-needs-you]");
  if (!(await menu.evaluate((element) => (element as HTMLDetailsElement).open))) await menu.locator(":scope > summary").click();
  await page.locator("details[data-needs-you][open] .needs-you-popover").waitFor({ state: "visible" });
}

/** Opens Needs you and the first question's answer dialog from its card. */
async function openQuestion(page: Awaited<ReturnType<Browser["newPage"]>>) {
  await openNeedsYou(page);
  await page.locator(".needs-you-item--question .card-open").first().click();
  await page.locator("dialog.needs-you-answer[open]").waitFor();
}

async function signIn(page: Awaited<ReturnType<Browser["newPage"]>>, port: number | undefined) {
  await page.goto(`http://127.0.0.1:${port}/login`);
  await page.locator('input[name="username"]').fill("operator");
  await page.locator('input[name="password"]').fill(password);
  await Promise.all([page.waitForURL("**/board"), page.locator('button[type="submit"]').click()]);
  await page.locator("main.dashboard").waitFor();
}

afterEach(async () => {
  await browser?.close();
  browser = null;
});

describe("dashboard live refresh position", () => {

  test("pauses a running item from its inspector through the CSRF-checked endpoint", async () => {
    const running = { ...issue("running-1", 61, "A running item"), pausable: true };
    const server = startDashboard({ dashboard: () => dashboard("pausable", [running]), revision: () => "pausable" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await page.locator('article[data-issue-id="running-1"] .card-open').click();
      const form = page.locator('dialog[data-issue-id="running-1"] [data-pause-form]');
      await form.waitFor();
      const request = page.waitForRequest((candidate) => candidate.url().endsWith("/api/issues/running-1/pause"));
      const response = page.waitForResponse((candidate) => candidate.url().endsWith("/api/issues/running-1/pause"));
      await form.locator("[data-pause-submit]").click();
      expect((await request).method()).toBe("POST");
      expect((await response).status()).toBe(202);
      await page.waitForFunction(() => document.querySelector("[data-pause-status]")?.textContent === "Item paused.");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  type Stop = { r: number; g: number; b: number; a: number };
  const parseStops = (image: string): Stop[] => {
    const stops: Stop[] = [];
    for (const match of image.matchAll(/(?:color\(srgb|rgba?\()\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[/,]\s*([\d.]+))?\)/g)) {
      const scale = match[0].startsWith("color(") ? 255 : 1;
      stops.push({ r: Number(match[1]) * scale, g: Number(match[2]) * scale, b: Number(match[3]) * scale, a: match[4] === undefined ? 1 : Number(match[4]) });
    }
    return stops;
  };

  test("restores a hidden dropped stream and receives a later update without reloading", async () => {
    let revision = "reconnect-1";
    let title = "Before reconnect";
    const server = startDashboard({
      dashboard: () => dashboard(revision, [issue("target", 20, title)]),
      revision: () => revision,
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "light" });
      await page.addInitScript(() => {
        const NativeEventSource = window.EventSource;
        const sources: EventSource[] = [];
        class TrackedEventSource extends NativeEventSource {
          constructor(url: string | URL, init?: EventSourceInit) {
            super(url, init);
            if (new URL(String(url), location.href).pathname === "/api/v1/stream") sources.push(this);
          }
        }
        Object.defineProperty(window, "EventSource", { configurable: true, writable: true, value: TrackedEventSource });
        (window as typeof window & { dashboardEventSources: EventSource[] }).dashboardEventSources = sources;
      });
      await signIn(page, server.port);
      await page.waitForFunction(() => {
        const sources = (window as typeof window & { dashboardEventSources: EventSource[] }).dashboardEventSources;
        return sources.length === 1 && document.querySelector("[data-server-status]")?.getAttribute("data-connected") === "true";
      });

      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        const sources = (window as typeof window & { dashboardEventSources: EventSource[] }).dashboardEventSources;
        sources.at(-1)?.close();
      });
      await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
      title = "Missed while hidden";
      revision = "reconnect-2";
      await server.published();
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForFunction(() => {
        const sources = (window as typeof window & { dashboardEventSources: EventSource[] }).dashboardEventSources;
        return sources.length === 2
          && document.querySelector("[data-server-status]")?.getAttribute("data-connected") === "true"
          && document.querySelector('article.issue[data-issue-id="target"]')?.textContent?.includes("Missed while hidden");
      });

      title = "After reconnect";
      revision = "reconnect-3";
      await server.published();
      await page.waitForFunction(() => document.querySelector('article.issue[data-issue-id="target"]')?.textContent?.includes("After reconnect"));
      expect(await page.evaluate(() => performance.getEntriesByType("navigation").length)).toBe(1);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("sends the reader to sign in, back to the same view, when the dashboard session expires", async () => {
    const server = startDashboard({ dashboard: () => dashboard("expired-session", []), revision: () => "expired-session" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.addInitScript(() => {
        const NativeEventSource = window.EventSource;
        const sources: EventSource[] = [];
        class TrackedEventSource extends NativeEventSource {
          constructor(url: string | URL, init?: EventSourceInit) {
            super(url, init);
            if (new URL(String(url), location.href).pathname === "/api/v1/stream") sources.push(this);
          }
        }
        Object.defineProperty(window, "EventSource", { configurable: true, writable: true, value: TrackedEventSource });
        (window as typeof window & { dashboardEventSources: EventSource[] }).dashboardEventSources = sources;
      });
      await signIn(page, server.port);
      await page.waitForFunction(() => (window as typeof window & { dashboardEventSources: EventSource[] }).dashboardEventSources.length === 1);

      await page.context().clearCookies();
      await Promise.all([
        page.waitForURL("**/login?returnTo=%2Fboard"),
        page.evaluate(() => {
          const sources = (window as typeof window & { dashboardEventSources: EventSource[] }).dashboardEventSources;
          sources.at(-1)?.close();
          window.dispatchEvent(new Event("focus"));
        }),
      ]);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("keeps Activity usable at phone width while filtering, expanding a reason, and paging", async () => {
    const server = startDashboard({ dashboard: recentDashboard, revision: () => "recent-1" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await openView(page, server.port, "/activity");
      // Each choice in the filter menus changes the address at once.
      await page.locator(".activity-filters summary", { hasText: "Kinds" }).click();
      for (const type of ["sent-back", "moved-forward", "new", "resumed"]) await page.locator(`input[name="type"][value="${type}"]`).uncheck();
      await page.locator(".activity-filters summary", { hasText: "Kinds" }).click();
      await page.locator(".activity-filters summary", { hasText: "Repository" }).click();
      // The filtered page loads after the address changes; the unfiltered page shows the same item,
      // so wait for the filtered page's own request rather than for the item.
      const filtered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/recent" && url.searchParams.get("repo") === "sample";
      });
      await Promise.all([
        page.waitForURL("**/activity?type=done&type=stopped&repo=sample"),
        page.locator('input[name="repo"][value="sample"]').check(),
      ]);
      await page.locator(".activity-filters summary", { hasText: "Repository" }).click();
      await filtered;
      await page.locator('a[href="/issues/sample/72"]').waitFor();
      expect(await page.locator('input[name="type"][value="done"]').isChecked()).toBe(true);
      expect(await page.locator('input[name="type"][value="stopped"]').isChecked()).toBe(true);
      expect(await page.locator('input[name="repo"][value="sample"]').isChecked()).toBe(true);
      expect(await page.locator('a[href="/issues/sample/72"]').isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await page.locator(".recent-reason summary").click();
      expect(await page.locator(".recent-reason").getAttribute("open")).not.toBeNull();
      await Promise.all([
        page.waitForURL("**/activity?type=done&type=stopped&repo=sample&beforeAt=2026-10-15T11%3A00%3A00.000Z&beforeId=transition%3Aolder"),
        page.locator(".recent-load-more").click(),
      ]);
      // The older page loads after the address changes.
      await page.locator(".recent-load-more").waitFor({ state: "detached" });
      await page.locator('a[href="/issues/sample/72"]').waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("the Status page shows a storage warning from a live status event without reloading", async () => {
    let status: SystemStatusViewModel = {
      memory: { usedBytes: 1, totalBytes: 2, processBytes: 1 },
      disk: { available: true, usedBytes: 1, totalBytes: 2, availableBytes: 1 },
      storage: {
        artifacts: { available: true, usedBytes: 50, totalBytes: 100, availableBytes: 50 },
        temporaryDirectory: { available: false },
        workspaceScratch: { available: false },
      },
      uptimeSeconds: 1,
    };
    const server = startDashboard({
      dashboard: () => dashboard("revision-1", [issue("card-1", 3, "Card")]),
      revision: () => "revision-1",
      systemStatus: () => status,
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      await signIn(page, server.port);
      await page.goto(`http://127.0.0.1:${server.port}/status`);
      const chip = page.locator('[aria-labelledby="status-coordinator"] .status-chip');
      const artifacts = page.locator('[aria-labelledby="status-coordinator"] .status-meter', { hasText: "Artifacts" });
      await artifacts.waitFor();
      expect(await chip.textContent()).toBe("Running");
      expect(await artifacts.getAttribute("class")).not.toContain("status-meter--high");
      await page.evaluate(() => { (document.querySelector("main.dashboard") as HTMLElement).dataset.statusTestMarker = "kept"; });

      status = {
        ...status,
        storage: {
          artifacts: { available: true, usedBytes: 8_504, totalBytes: 10_000, availableBytes: 1_496 },
          temporaryDirectory: { available: true, usedBytes: 8_504, totalBytes: 10_000, availableBytes: 1_496, sharesFilesystemWithArtifacts: true },
          workspaceScratch: { available: false },
        },
      };
      await page.waitForFunction(() => document.querySelector('[aria-labelledby="status-coordinator"] .status-chip')?.textContent === "Storage running short", undefined, { timeout: 15_000 });

      expect(await artifacts.getAttribute("class")).toContain("status-meter--high");
      expect(await artifacts.textContent()).toContain("8.3 KB of 9.8 KB");
      // The temporary directory is on the artifacts' filesystem: one meter tells both.
      expect(await page.locator('[aria-labelledby="status-coordinator"] .status-meter', { hasText: "Temporary files" }).count()).toBe(0);
      expect(await page.locator('[aria-labelledby="status-coordinator"] .status-meter', { hasText: "Agent scratch" }).textContent()).toContain("unavailable");
      expect(await page.evaluate(() => document.querySelector("main.dashboard")?.getAttribute("data-status-test-marker"))).toBe("kept");

      status = {
        ...status,
        storage: {
          artifacts: { available: true, usedBytes: 8_500, totalBytes: 10_000, availableBytes: 1_500 },
          temporaryDirectory: { available: false },
          workspaceScratch: { available: false },
        },
      };
      await page.waitForFunction(() => document.querySelector('[aria-labelledby="status-coordinator"] .status-chip')?.textContent === "Running", undefined, { timeout: 15_000 });

      expect(await artifacts.getAttribute("class")).not.toContain("status-meter--high");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("keeps a phone reader's card in place, then bounds offsets when the card disappears", async () => {
    const original = Array.from({ length: 8 }, (_, index) => issue(`above-${index}`, index + 2));
    const target = issue("target", 20, "Target card");
    const below = Array.from({ length: 8 }, (_, index) => issue(`below-${index}`, index + 30));
    const offscreenIssues = Array.from({ length: 10 }, (_, index) => issue(`before-${index}`, index + 100));
    let revision = "revision-1";
    let currentDashboard = dashboard(revision, [...original, target, ...below], offscreenIssues);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      const baseUrl = `http://127.0.0.1:${server.port}`;
      await page.goto(`${baseUrl}/login`);
      await page.locator('input[name="username"]').fill("operator");
      await page.locator('input[name="password"]').fill(password);
      await Promise.all([page.waitForURL("**/board"), page.locator('button[type="submit"]').click()]);

      await page.locator('article.issue[data-issue-id="target"]').evaluate((element) => element.scrollIntoView({ block: "center", inline: "center" }));
      const before = await cardPositions(page);
      expect(before.cardTop).not.toBeNull();
      expect(before.stageLeft).not.toBeNull();
      // On a phone the board lists its stages top to bottom: nothing scrolls sideways.
      expect(before.scrollX).toBe(0);

      const inserted = Array.from({ length: 5 }, (_, index) => issue(`inserted-${index}`, index + 60));
      await armReplacement(page);
      currentDashboard = dashboard(
        "revision-2",
        [...original, ...inserted, target, ...below],
        [issue("before-inserted", 200), ...offscreenIssues],
      );
      revision = "revision-2";
      await waitForArmedReplacement(page, { id: "inserted-0", present: true });
      const afterInsert = await cardPositions(page);
      expect(Math.abs(afterInsert.cardTop! - before.cardTop!)).toBeLessThanOrEqual(24);
      expect(Math.abs(afterInsert.stageLeft! - before.stageLeft!)).toBeLessThanOrEqual(24);
      expect(afterInsert.path).toBe(before.path);

      const priorOffsets = await cardPositions(page);
      await armReplacement(page);
      currentDashboard = dashboard(
        "revision-3",
        [...original, ...inserted, ...below],
        [issue("before-inserted", 200), ...offscreenIssues],
      );
      revision = "revision-3";
      await waitForArmedReplacement(page, { id: "target", present: false });
      const afterRemoval = await page.evaluate(() => {
        const board = document.querySelector<HTMLElement>(".board");
        return {
          scrollX: board?.scrollLeft ?? 0,
          maxScrollX: board ? board.scrollWidth - board.clientWidth : 0,
          scrollY: window.scrollY,
          maxScrollY: document.documentElement.scrollHeight - window.innerHeight,
        };
      });
      expect(afterRemoval.scrollY).toBeGreaterThan(0);
      expect(afterRemoval.scrollX).toBe(0);
      expect(afterRemoval.scrollY).toBeLessThanOrEqual(Math.max(0, afterRemoval.maxScrollY));
      expect(afterRemoval.scrollX).toBeLessThanOrEqual(Math.max(0, afterRemoval.maxScrollX));
      expect(Math.abs(afterRemoval.scrollY - Math.min(priorOffsets.scrollY, Math.max(0, afterRemoval.maxScrollY)))).toBeLessThanOrEqual(24);
      expect(Math.abs(afterRemoval.scrollX - Math.min(priorOffsets.scrollX, Math.max(0, afterRemoval.maxScrollX)))).toBeLessThanOrEqual(24);

      // A reader who scrolls stays where they scrolled to when a change is drawn.
      const scrolledTo = await page.evaluate(() => {
        const maximum = document.documentElement.scrollHeight - window.innerHeight;
        window.scrollBy(0, window.scrollY >= 150 ? -150 : Math.min(150, maximum - window.scrollY));
        return window.scrollY;
      });
      expect(Math.abs(scrolledTo - afterRemoval.scrollY)).toBeGreaterThan(60);
      await armReplacement(page);
      currentDashboard = dashboard(
        "revision-3-renamed",
        [...original, ...inserted, ...below.map((card, index) => index === 0 ? { ...card, title: "Renamed below" } : card)],
        [issue("before-inserted", 200), ...offscreenIssues],
      );
      revision = "revision-3-renamed";
      await waitForArmedReplacement(page);
      expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrolledTo)).toBeLessThanOrEqual(24);

      await page.locator('article.issue[data-issue-id="above-0"] .card-open').click();
      await page.waitForFunction(() => document.querySelector("dialog[open]"));
      expect(await page.locator("dialog[open]").count()).toBe(1);
      expect(await page.locator("dialog[open] [role=tab][aria-selected=true]").evaluate((element) => document.activeElement === element)).toBe(true);
      await page.locator('dialog[open] [data-detail-tab="conversation"]').click();
      const draft = page.locator('dialog[open] textarea[name="message"]');
      await draft.fill("Keep this draft while the board changes");
      await armReplacement(page);
      currentDashboard = dashboard(
        "revision-4",
        [...inserted, ...original, ...below],
        [issue("before-inserted", 200), ...offscreenIssues],
      );
      revision = "revision-4";
      // The board redraws around the open dialog, which keeps its tab and the draft.
      await waitForArmedReplacement(page);
      expect(await page.locator("dialog[open]").count()).toBe(1);
      expect(await page.locator('dialog[open] [data-detail-tab="conversation"]').getAttribute("aria-selected")).toBe("true");
      expect(await draft.inputValue()).toBe("Keep this draft while the board changes");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("refreshes the open item's stage and keeps item details usable at phone width in both themes", async () => {
    let revision = "stage-badge-1";
    let target: IssueCardViewModel = {
      ...issue("target", 20, "Target item"),
      stageBadge: { name: "Build", icon: "🛠️" },
    };
    const server = startDashboard({ dashboard: () => dashboard(revision, [target]), revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "light" });
      await signIn(page, server.port);

      await page.locator('article.issue[data-issue-id="target"] .card-open').click();
      await page.waitForURL("**/issues/sample/20");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open] [data-item-stage] .item-stage-name')?.textContent?.includes("Build"));
      await page.getByRole("tab", { name: "Conversation" }).click();

      target = { ...target, stageBadge: { name: "Review", icon: "🔍" } };
      revision = "stage-badge-2";
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open] [data-item-stage] .item-stage-name')?.textContent?.includes("Review"));

      expect(await page.getByRole("tab", { name: "Conversation" }).getAttribute("aria-selected")).toBe("true");
      expect(await page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>("dialog.issue-details[open]");
        return document.documentElement.scrollWidth <= window.innerWidth && (dialog === null || dialog.scrollWidth <= dialog.clientWidth);
      })).toBe(true);

      await page.reload({ waitUntil: "commit" });
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open] [data-item-stage] .item-stage-name')?.textContent?.includes("Review"));

      const darkPage = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
      await signIn(darkPage, server.port);
      await darkPage.locator('article.issue[data-issue-id="target"] .card-open').click();
      await darkPage.waitForFunction(() => document.querySelector('dialog.issue-details[open] [data-item-stage] .item-stage-name')?.textContent?.includes("Review"));
      expect(await darkPage.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>("dialog.issue-details[open]");
        return document.documentElement.scrollWidth <= window.innerWidth && (dialog === null || dialog.scrollWidth <= dialog.clientWidth);
      })).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  const criterion = (id: string, text: string, extra: Partial<IssueCardViewModel["acceptanceCriteria"][number]> = {}) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
  const sectionIn = (page: Awaited<ReturnType<Browser["newPage"]>>, key: string) => page.locator(`dialog.issue-details[open] [data-summary-section="${key}"]`);
  const openNow = (page: Awaited<ReturnType<Browser["newPage"]>>, key: string) => sectionIn(page, key).evaluate((element) => (element as HTMLDetailsElement).open);
  async function openTarget(page: Awaited<ReturnType<Browser["newPage"]>>, port: number | undefined) {
    await signIn(page, port);
    await page.locator('article.issue[data-issue-id="target"] .card-open').click();
    await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));
  }
  /** Shows one tab of the open item: `summary` is the Item tab, `delivery` holds the criteria, the plan, the todos and the gates. */
  async function showTab(page: Awaited<ReturnType<Browser["newPage"]>>, tab: "summary" | "delivery") {
    await page.locator(`dialog.issue-details[open] [data-detail-tab="${tab}"]`).click();
    await page.locator(`dialog.issue-details[open] [data-detail-panel="${tab}"]`).waitFor({ state: "visible" });
  }
  const todo = (id: string, text: string, status: "done" | "pending" = "pending") => ({ id, text, status });
  const todosOf = (...items: ReturnType<typeof todo>[]) => ({ finished: items.filter((item) => item.status === "done").length, skipped: 0, total: items.length, percent: Math.floor((100 * items.filter((item) => item.status === "done").length) / items.length), current: null, items });
  const rel = (number: number, title: string) => ({ id: `rel-${number}`, repository: "sample", number, title, url: null, satisfied: false });

  test("AC-44.1: a tap closes and reopens headings on a 360 px touch phone, each a usable target", async () => {
    const target = issue("target", 20, "Target item");
    target.todos = todosOf(todo("a", "Tap todo"));
    target.acceptanceCriteria = [criterion("AC-1", "Tap criterion")];
    const server = startDashboard({ dashboard: () => dashboard("r1", [target]), revision: () => "r1" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      await signIn(page, server.port);
      await page.locator('article.issue[data-issue-id="target"] .card-open').tap();
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));
      await page.locator('dialog.issue-details[open] [data-detail-tab="delivery"]').tap();
      await page.locator('dialog.issue-details[open] [data-detail-panel="delivery"]').waitFor({ state: "visible" });
      await page.evaluate(() => Promise.all(document.querySelector("dialog.issue-details[open]")!.getAnimations().map((animation) => animation.finished)));
      for (const [key, text] of [["todos", "Tap todo"], ["acceptance-criteria", "Tap criterion"]] as const) {
        const heading = sectionIn(page, key).locator(":scope > summary");
        expect((await heading.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(24);
        expect(await page.getByText(text).isVisible()).toBe(true);
        await heading.tap();
        expect(await openNow(page, key)).toBe(false);
        expect(await page.getByText(text).isVisible()).toBe(false);
        await heading.tap();
        expect(await openNow(page, key)).toBe(true);
        expect(await page.getByText(text).isVisible()).toBe(true);
      }
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("a live update leaves the scroll position alone when nothing moved, so a scroll in progress finishes", async () => {
    const cards = Array.from({ length: 40 }, (_, index) => issue(`card-${index}`, index + 2, `Card ${index}`));
    let revision = "revision-1";
    let currentDashboard = dashboard(revision, cards);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "no-preference" });
      await signIn(page, server.port);
      const destination = await page.evaluate(() => Math.floor((document.documentElement.scrollHeight - innerHeight) * 0.8));
      expect(destination).toBeGreaterThan(1500);

      // A change below the fold is drawn while a long smooth scroll is under way.
      await page.evaluate((top) => {
        (window as unknown as { scrollWrites: number }).scrollWrites = 0;
        const original = window.scrollTo.bind(window);
        window.scrollTo = ((...args: Parameters<typeof window.scrollTo>) => {
          (window as unknown as { scrollWrites: number }).scrollWrites++;
          return original(...args);
        }) as typeof window.scrollTo;
        original({ top, behavior: "smooth" });
      }, destination);
      currentDashboard = dashboard("revision-2", cards.map((card) => card.id === "card-39" ? { ...card, title: "Card 39 renamed" } : card));
      revision = "revision-2";
      await page.locator('[data-issue-id="card-39"] .issue-title').filter({ hasText: "Card 39 renamed" }).waitFor();
      await page.waitForFunction((top) => Math.abs(window.scrollY - top) <= 2, destination, { timeout: 5_000 });

      expect(await page.evaluate(() => (window as unknown as { scrollWrites: number }).scrollWrites)).toBe(0);
      expect(Math.abs((await page.evaluate(() => window.scrollY)) - destination)).toBeLessThanOrEqual(2);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("filters board cards in the browser, keeps filters through a live update, and collapses them on a phone", async () => {
    const alpha = {
      ...issue("alpha-card", 245, "Find the alpha item"), repository: "alpha", labels: ["backend"],
      issueType: "Feature", issueFields: [{ name: "Effort", value: "Large" }], searchActors: [{ type: "agent" as const, name: "Ada Lovelace", title: null }],
      acceptanceCriteria: [{ id: "private-criterion", text: "Private criterion text", approved: false, manual: false, baseSatisfiedReason: null, tests: [] }], needsAttention: true, tone: "danger" as const,
    };
    const beta = { ...issue("beta-card", 246, "Keep the beta item"), repository: "beta", working: true };
    const family = {
      ...issue("family-card", 249, "Running family"), repository: "alpha", working: true,
      children: [{ id: "family-done", repository: "alpha", number: 250, title: "Completed family child", url: null, satisfied: true, station: { index: 4, count: 4, name: "Done" } }],
    };
    const closed = [
      { ...issue("done-alpha", 247, "Find the completed alpha item"), repository: "alpha", state: "closed", tone: "success" as const },
      { ...issue("done-beta", 248, "Completed beta item"), repository: "beta", state: "closed", tone: "success" as const },
    ];
    const repository = (id: string, color: number) => ({
      id, address: `owner/${id}`, addressUrl: null, color, health: "healthy" as const, error: null, errorSummary: null,
      lastReconciledAt: null, backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
      setup: { pipeline: "default", baseBranch: "main", itemProvider: "github", itemSync: "webhook" as const, webhooks: "healthy" as const, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled" as const, systemLabels: [] },
      trust: { visibility: "unknown" as const, checkedAt: null, warning: "Repository visibility has not yet been checked.", permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: ["native review findings", "post-enrollment issue title and body edits", "enrollment labels"] },
      report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
    });
    let revision = "filters-1";
    const doneQueries: string[] = [];
    const board = (selection: DashboardPageSelection) => {
      if (selection.q) doneQueries.push(selection.q);
      const repositories = new Set(selection.repositoryIds ?? []);
      const words = (selection.q ?? "").toLowerCase().trim().split(/\s+/).filter(Boolean);
      const matchesDone = (card: IssueCardViewModel) =>
        (repositories.size === 0 || repositories.has(card.repository)) &&
        words.every((word) => [card.title, card.number, `#${card.number}`, card.repository, ...card.labels, card.issueType ?? "", ...card.issueFields.map((field) => field.value)].join(" ").toLowerCase().includes(word));
      const later = revision === "filters-2" ? [{ ...issue("later-card", 251, "Later item"), repository: "beta" }] : [];
      const base = dashboard(revision, [alpha, beta, family, ...later]);
      return {
        ...base,
        revision,
        done: stage("done", "Done", closed.filter(matchesDone)),
        counts: { ...base.counts, attention: 1 },
        needsYou: [alpha],
        repositories: [repository("alpha", 1), repository("beta", 2)],
        boardFilters: { repositories: [...repositories], q: selection.q ?? "", state: selection.state ?? null },
      };
    };
    const server = startDashboard({ dashboard: board, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      doneQueries.length = 0;

      const doneSearch = (matches: (parameters: URLSearchParams) => boolean) => page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/done" && matches(url.searchParams);
      });
      const initialDoneResponse = doneSearch((parameters) => parameters.get("repo") === "alpha" && !parameters.has("q"));
      await page.locator("[data-filter-menu] summary").click();
      await page.locator(".repository-filter").filter({ hasText: "alpha" }).click();
      await page.waitForFunction(() => location.search === "?repo=alpha");
      await initialDoneResponse;
      doneQueries.length = 0;
      expect(await page.locator('.board article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-board-filters] a[href^="/repositories/"]').count()).toBe(0);

      await page.locator('[data-filter-clear]').click();
      // Typing searches finished items on the server once the reader pauses, not on every key.
      await page.locator('[data-filter-search]').fill("F");
      await page.locator('[data-filter-search]').fill("Fi");
      const firstDoneResponse = doneSearch((parameters) => parameters.get("q") === "Find");
      await page.locator('[data-filter-search]').fill("Find");
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      await firstDoneResponse;
      await page.locator('.board article.issue[data-issue-id="done-alpha"]').waitFor();
      expect(await page.locator('.board article.issue[data-issue-id="done-alpha"]').isVisible()).toBe(true);
      const doneResponse = doneSearch((parameters) => parameters.get("q") === "#245");
      await page.locator('[data-filter-search]').fill("#245");
      await doneResponse;
      expect(doneQueries).toEqual(["Find", "#245"]);
      expect(await page.locator('.board article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-board-station-count="stage:reader"]').first().textContent()).toBe("1 of 3");
      expect(await page.locator('[data-board-line-count="stage:reader"]').first().textContent()).toBe("1 of 3");
      expect(await page.locator('[data-board-station-count="done"]').first().textContent()).toBe("0 of 2");
      expect(await page.locator('[data-filter-summary]').textContent()).toContain("Showing 1 of 5 active board items");
      await page.locator('.board article.issue[data-issue-id="alpha-card"] .card-open').click();
      expect(new URL(page.url()).search).toBe("?q=%23245");
      await page.getByRole("button", { name: "Close" }).click();
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => location.search === "");
      expect(await page.locator('[data-filter-search]').inputValue()).toBe("");
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isVisible()).toBe(true);

      await page.locator('[data-filter-search]').fill("BACKEND Feature Large Ada");
      expect(await page.locator('.board article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      await page.locator('[data-filter-search]').fill("Private criterion");
      expect(await page.locator('.board article.issue[data-issue-id="alpha-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-filter-summary]').textContent()).toContain("Showing 0 of 5 active board items");
      // A filter never hides what needs the person: Needs you stays in the header.
      expect(await page.locator("details[data-needs-you] > summary").isVisible()).toBe(true);
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => location.search === "");

      // The same search again, after clearing it, asks the server again.
      const repeatedDoneResponse = doneSearch((parameters) => parameters.get("q") === "#245");
      await page.locator('[data-filter-search]').fill("#245");
      await repeatedDoneResponse;
      await page.locator('[data-filter-clear]').click();

      await page.locator("[data-filter-state-select]").selectOption("attention");
      await page.waitForFunction(() => location.search === "?state=attention");
      expect(await page.locator('.board article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-family-row="family-card"] .family-head').isHidden()).toBe(true);
      expect(await page.locator('[data-family-row="family-card"] .issue--compact').isHidden()).toBe(true);
      expect(await page.locator('[data-board-station-count="done"]').first().textContent()).toBe("0 of 2");
      await armReplacement(page);
      revision = "filters-2";
      await waitForArmedReplacement(page, { id: "later-card", present: true });
      expect(await page.locator('.board article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="later-card"]').isHidden()).toBe(true);

      await page.locator('[data-filter-clear]').click();
      await page.locator('[data-filter-search]').fill("Running family");
      expect(await page.locator('[data-family-row="family-card"] .family-head').isVisible()).toBe(true);
      expect(await page.locator('[data-family-row="family-card"] .issue--compact').isHidden()).toBe(true);

      // A card's repository badge chooses its repository and is lit while it is chosen; a second click shows every repository again.
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => location.search === "");
      const alphaBadge = page.locator('.board article.issue[data-issue-id="alpha-card"] .repository-badge');
      await alphaBadge.click();
      await page.waitForFunction(() => location.search === "?repo=alpha");
      expect(new URL(page.url()).pathname).toBe("/board");
      expect(await alphaBadge.getAttribute("data-filter-chosen")).toBe("");
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      await alphaBadge.click();
      await page.waitForFunction(() => location.search === "");
      expect(await alphaBadge.getAttribute("data-filter-chosen")).toBeNull();
      expect(await page.locator('.board article.issue[data-issue-id="beta-card"]').isVisible()).toBe(true);

      const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(phone, server.port);
      const collapsed = await phone.evaluate(() => {
        const form = document.querySelector('[data-filter-form]')!;
        const visible = [...form.children].filter((child) => getComputedStyle(child).display !== "none");
        return new Set(visible.map((child) => Math.round(child.getBoundingClientRect().bottom))).size;
      });
      expect(collapsed).toBeLessThanOrEqual(2);
      await phone.locator("[data-filter-menu] summary").click();
      expect(await phone.locator(".repository-filter").filter({ hasText: "alpha" }).isVisible()).toBe(true);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    } finally {
      server.stop(true);
    }
  }, 60_000);
  /** A dashboard whose answer request is held at the server: `arrived` resolves when it reaches it, `finish` lets it complete. */
  function heldAnswer() {
    let finish!: () => void;
    let arrive!: () => void;
    const arrived = new Promise<void>((resolve) => { arrive = resolve; });
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let revision = "revision-1";
    let answered = false;
    const question = { id: "q-1", issueId: "card-1", repository: "sample", repositoryColor: 1, issueNumber: 3, issueTitle: "Card", prompt: "Which database?", reason: "It decides the schema.", options: [{ id: "postgres", label: "PostgreSQL" }], allowFreeText: false };
    const build = () => ({ ...dashboard(revision, [issue("card-1", 3, "Card")]), questions: answered ? [] : [question] });
    const server = startDashboard({
      dashboard: build, revision: () => revision,
      answerQuestion: async () => { arrive(); await finished; answered = true; revision = "revision-2"; },
    });
    return { server, arrived, finish };
  }

  /** Opens the page on the question with the option chosen and a marker on the page, and clicks the answer button. */
  async function sendAnswer(port: number) {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    await signIn(page, port);
    await openQuestion(page);
    await page.evaluate(() => { (document.querySelector("main.dashboard") as unknown as { untouched: boolean }).untouched = true; });
    await page.locator('input[name="answer"][value="postgres"]').check();
    await page.locator(".answer-button").click();
    return page;
  }

  test("while an answer is held at the server its button shows that it is sending", async () => {
    const { server, arrived, finish } = heldAnswer();
    try {
      const page = await sendAnswer(server.port!);
      await arrived;
      await page.waitForFunction(() => document.querySelector(".answer-button")?.textContent === "Answering…");
      expect(await page.locator(".answer-button").isDisabled()).toBe(true);
      finish();
    } finally {
      finish();
      server.stop(true);
    }
  }, 30_000);

  test("when the held answer completes the board refreshes in place", async () => {
    const { server, arrived, finish } = heldAnswer();
    try {
      const page = await sendAnswer(server.port!);
      await arrived;
      finish();
      await page.waitForFunction(() => !document.querySelector(".needs-you-item--question"));
      // Patched in place: the page was not reloaded.
      expect(await page.evaluate(() => (document.querySelector("main.dashboard") as unknown as { untouched?: boolean }).untouched === true)).toBe(true);
    } finally {
      finish();
      server.stop(true);
    }
  }, 30_000);
  test("question forms require an answer and submit the most recently chosen value", async () => {
    const answers: string[] = [];
    const question = {
      id: "q-1", issueId: "card-1", repository: "sample", repositoryColor: 1, issueNumber: 3, issueTitle: "Card",
      prompt: "Which behavior?", reason: "It decides the schema.",
      options: [
        { id: "keep_today", label: "Keep today's behavior", description: "Keep the current behavior." },
        { id: "adopt_issue", label: "Use issue behavior", description: "Use the issue behavior." },
      ], allowFreeText: true,
    };
    const server = startDashboard({
      dashboard: () => ({ ...dashboard("question-form", [issue("card-1", 3, "Card")]), questions: [question] }),
      revision: () => "question-form",
      answerQuestion: async (_questionId, answer) => { answers.push(answer); },
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      await signIn(page, server.port);
      await openQuestion(page);
      const form = page.locator("[data-answer-form]");
      const submit = form.locator(".answer-button");

      await submit.click();
      await page.waitForFunction(() => document.querySelector("[data-answer-status]")?.textContent === "An answer is required.");
      expect(await form.locator("[data-answer-status]").getAttribute("data-error")).toBe("true");
      expect(answers).toEqual([]);

      await form.locator('[data-answer-choice][value="keep_today"]').check();
      await submit.click();
      await page.waitForFunction(() => document.querySelector("[data-answer-form] .answer-button")?.textContent === "Answered");
      expect(answers).toEqual(["keep_today"]);

      await page.reload();
      await openQuestion(page);
      await form.locator("[data-answer-free-text]").fill(" A custom answer ");
      await submit.click();
      await page.waitForFunction(() => document.querySelector("[data-answer-form] .answer-button")?.textContent === "Answered");
      expect(answers).toEqual(["keep_today", " A custom answer "]);

      await page.reload();
      await openQuestion(page);
      await form.locator('[data-answer-choice][value="keep_today"]').check();
      await form.locator("[data-answer-free-text]").fill("A later custom answer");
      await submit.click();
      await page.waitForFunction(() => document.querySelector("[data-answer-form] .answer-button")?.textContent === "Answered");
      expect(answers).toEqual(["keep_today", " A custom answer ", "A later custom answer"]);

      await page.reload();
      await openQuestion(page);
      await form.locator("[data-answer-free-text]").fill("An earlier custom answer");
      await form.locator('[data-answer-choice][value="adopt_issue"]').check();
      await submit.click();
      await page.waitForFunction(() => document.querySelector("[data-answer-form] .answer-button")?.textContent === "Answered");
      expect(answers).toEqual(["keep_today", " A custom answer ", "A later custom answer", "adopt_issue"]);
    } finally {
      server.stop(true);
    }
  }, 30_000);
  test("question forms fit a phone viewport in light and dark themes", async () => {
    const question = {
      id: "q-1", issueId: "card-1", repository: "sample", repositoryColor: 1, issueNumber: 3, issueTitle: "Card",
      prompt: "Which behavior?", reason: "It decides the schema.",
      options: [{ id: "keep_today", label: "Keep today's behavior", description: "Averylongdescriptionwithoutspacesmuststillwrapatthephoneviewportwidth." }],
      allowFreeText: true,
    };
    const server = startDashboard({
      dashboard: () => ({ ...dashboard("question-layout", [issue("card-1", 3, "Card")]), questions: [question] }),
      revision: () => "question-layout",
    });
    try {
      browser = await chromium.launch({ headless: true });
      for (const colorScheme of ["light", "dark"] as const) {
        const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme });
        await signIn(page, server.port);
        await openQuestion(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expect(await page.locator("dialog.needs-you-answer[open]").evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth && dialog.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
        await page.close();
      }
    } finally {
      server.stop(true);
    }
  }, 30_000);
  test("keeps a newly opened item visible when a slow approval's change arrives", async () => {
    let revision = "approval-1";
    let approved = false;
    let commandDelay = 0;
    const build = () => {
      const approvedCard = { ...issue("approved", 3, "Approval item"), state: approved ? "active" : "needs-input" };
      approvedCard.manualGates = [{ stageId: "review", gateId: null, kind: "board", required: false, waiting: !approved, approvedBy: approved ? "operator" : null, approvedAt: approved ? "2026-10-17T00:00:00.000Z" : null }];
      return dashboard(revision, [approvedCard, issue("next", 4, "Next item")]);
    };
    const server = startDashboard({
      dashboard: build, revision: () => revision, commandDelayMs: () => commandDelay,
      approveManualGate: async () => { approved = true; revision = "approval-2"; },
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await signIn(page, server.port);

      commandDelay = 1_000;
      await page.locator('article.issue[data-issue-id="approved"] .card-open').click();
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open] .manual-gate-approve"));
      await page.locator('dialog.issue-details[open] [data-detail-tab="delivery"]').click();
      await page.locator("dialog.issue-details[open] .manual-gate-approve").click();
      await Promise.all([page.waitForURL("**/board"), page.keyboard.press("Escape")]);
      await page.locator('article.issue[data-issue-id="next"] .card-open').click();
      await page.waitForURL("**/issues/sample/4");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]')?.getAttribute('data-issue-id') === 'next');
      expect(await page.locator('article.issue[data-issue-id="approved"]').getAttribute("data-state-word")).toBe("Needs input");

      // The approval lands while the next item is open: its card changes behind the dialog.
      await page.locator('article.issue[data-issue-id="approved"][data-state-word="Queued"]').waitFor({ state: "attached" });
      expect(await page.locator('dialog.issue-details[open]').getAttribute('data-issue-id')).toBe("next");
      expect(page.url()).toContain("/issues/sample/4");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("the line is always open at the top, and on a phone it scrolls sideways inside itself", async () => {
    const server = startDashboard({ dashboard: () => dashboard("revision-1", [issue("card-1", 3, "Card")]), revision: () => "revision-1" });
    try {
      browser = await chromium.launch({ headless: true });
      const lineState = (page: Awaited<ReturnType<Browser["newPage"]>>) => page.evaluate(() => {
        const stations = document.getElementById("line-stations")!;
        return {
          first: document.querySelector("main.dashboard nav.line, main.dashboard [data-fold-panel]")?.matches("nav.line"),
          height: stations.getBoundingClientRect().height,
          pageFits: document.documentElement.scrollWidth <= window.innerWidth,
          rowFits: stations.scrollWidth <= stations.clientWidth,
        };
      });
      const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(desktop, server.port);
      expect(await lineState(desktop)).toMatchObject({ first: true, pageFits: true, rowFits: true });
      expect((await lineState(desktop)).height).toBeGreaterThan(20);

      const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(phone, server.port);
      // One row of stations: its height stays that of a single station, the page never scrolls
      // sideways, and the row itself does when the stations do not fit.
      const state = await lineState(phone);
      expect(state).toMatchObject({ first: true, pageFits: true });
      expect(state.height).toBeGreaterThan(20);
      expect(state.height).toBeLessThan(120);
    } finally {
      server.stop(true);
    }
  }, 30_000);
  test("the Board stacks the line and the filters above the columns, and the header's Needs you counts what waits for the viewer", async () => {
    let revision = "empty";
    let questions: ReturnType<typeof sampleQuestion>[] = [];
    const server = startDashboard({
      dashboard: () => ({ ...dashboard(revision, [issue("card-1", 3, "Card")]), questions }),
      revision: () => revision,
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const tops = await page.evaluate(() => [".line", "[data-board-filters]", ".board"].map((selector) => document.querySelector(selector)!.getBoundingClientRect().top));
      expect(tops).toEqual([...tops].sort((a, b) => a - b));
      expect(new Set(tops).size).toBe(3);
      const needsYou = page.locator("details[data-needs-you]");
      const button = needsYou.locator(":scope > summary");
      expect(await button.getAttribute("aria-label")).toBe("Needs you: Nothing needs you");
      expect(await needsYou.locator("[data-needs-you-count]").count()).toBe(0);

      // Something starts needing the viewer: the count appears, and the list stays closed until asked for.
      questions = [sampleQuestion("q-1")];
      revision = "one";
      await page.locator("details[data-needs-you] [data-needs-you-count]", { hasText: "1" }).waitFor();
      expect(await button.getAttribute("aria-label")).toBe("Needs you: 1 waiting for your input");
      expect(await needsYou.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);

      // Opened, the list follows a live update and stays open.
      await button.click();
      await needsYou.locator(".needs-you-item--question").first().waitFor();
      questions = [sampleQuestion("q-1"), sampleQuestion("q-2")];
      revision = "two";
      await page.locator("details[data-needs-you] [data-needs-you-count]", { hasText: "2" }).waitFor();
      expect(await needsYou.locator(".needs-you-item--question").count()).toBe(2);
      expect(await needsYou.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("a card a live update moves to another column glides there from where it was, and stays still when the reader asks for less motion", async () => {
    const glides: Record<string, unknown[]> = {};
    for (const reducedMotion of ["no-preference", "reduce"] as const) {
      let revision = `glide-${reducedMotion}`;
      let moved = false;
      const card = issue("card-1", 3, "Card");
      const server = startDashboard({ dashboard: () => (moved ? dashboard(revision, [], [card]) : dashboard(revision, [card])), revision: () => revision });
      try {
        browser = await chromium.launch({ headless: true });
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion });
        // Every animation the page starts is recorded, so the test does not race a 650 ms glide.
        await page.addInitScript(() => {
          const calls: { item: string | null; id: string | undefined; transform: unknown }[] = [];
          Object.assign(window, { glideCalls: calls });
          const animate = Element.prototype.animate;
          Element.prototype.animate = function (this: Element, keyframes, options) {
            const first = Array.isArray(keyframes) ? keyframes[0] : undefined;
            calls.push({ item: this.getAttribute("data-issue-id"), id: typeof options === "object" ? options.id : undefined, transform: first?.transform });
            return animate.call(this, keyframes, options);
          };
        });
        await signIn(page, server.port);
        await page.waitForFunction(() => document.body.classList.contains("board-motion"));
        moved = true;
        revision = `${revision}-moved`;
        await page.waitForFunction(() => document.querySelector('[data-station-cell="stage:before"] article[data-issue-id="card-1"]') !== null);
        glides[reducedMotion] = await page.evaluate(() => (window as unknown as { glideCalls: { item: string | null; id: string | undefined; transform: unknown }[] }).glideCalls
          .filter((call) => call.item === "card-1" && call.id === "card-move").map((call) => call.transform));
      } finally {
        server.stop(true);
        await browser?.close();
      }
    }
    // It starts where it was, to the right in the later column, and travels left to its new place.
    expect(glides["no-preference"]).toHaveLength(1);
    expect(String(glides["no-preference"]![0])).toMatch(/^translate\([1-9][\d.]*px, -?[\d.]+px\)$/);
    expect(glides.reduce).toEqual([]);
  }, 60_000);

  test("a blocked card keeps its repository's colour on its left side and shows red on the other three", async () => {
    const blocked: IssueCardViewModel = { ...issue("blocked-1", 7, "Blocked"), state: "blocked", tone: "danger", needsAttention: true, reason: "Tests failed" };
    const server = startDashboard({ dashboard: () => dashboard("blocked", [blocked]), revision: () => "blocked" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const card = page.locator('article.issue[data-issue-id="blocked-1"]');
      await card.waitFor();
      const colours = await card.evaluate((element) => {
        const probe = (value: string) => {
          const span = document.createElement("span");
          span.style.color = value;
          document.body.append(span);
          const colour = getComputedStyle(span).color;
          span.remove();
          return colour;
        };
        const style = getComputedStyle(element);
        return { left: style.borderLeftColor, top: style.borderTopColor, repository: probe("var(--repo-1)"), stop: probe("var(--stop)") };
      });
      expect(await card.locator(".issue-blocked-badge").textContent()).toBe("Blocked");
      expect(colours.left).toBe(colours.repository);
      expect(colours.top).toBe(colours.stop);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("a card's hover card opens beside it, stays open through a live update with the new progress, and closes when the pointer leaves", async () => {
    let revision = "tip";
    let finished = 1;
    const working = (): IssueCardViewModel => ({
      ...issue("card-1", 3, "Card"),
      working: true,
      todos: { finished, total: 4, percent: finished * 25, skipped: 0, current: "Next step", items: [] },
    });
    const server = startDashboard({ dashboard: () => dashboard(revision, [working()]), revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const card = page.locator('article.issue[data-issue-id="card-1"]');
      await card.hover();
      const tip = page.locator("#card-tip-float");
      await tip.waitFor();
      expect(await tip.textContent()).toContain("1 of 4 todos finished");
      const box = (await tip.boundingBox())!;
      expect(box.x >= 0 && box.x + box.width <= 1280 && box.y >= 0 && box.y + box.height <= 900).toBe(true);

      finished = 2;
      revision = "tip-2";
      await page.waitForFunction(() => document.querySelector("#card-tip-float")?.textContent?.includes("2 of 4 todos finished"));
      expect(await tip.isVisible()).toBe(true);

      await page.mouse.move(2, 2);
      await tip.waitFor({ state: "detached" });
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("a station on the line shows that station alone until it is chosen again, a click on an empty spot or Escape, and keeps it through a live update", async () => {
    let revision = "stations";
    let otherTitle = "Other";
    const server = startDashboard({
      dashboard: (selection: DashboardPageSelection) => ({
        ...dashboard(revision, [issue("card-1", 3, "Card")], [issue("card-2", 4, otherTitle)]),
        boardFilters: { repositories: [], q: "", state: null, stage: selection.stageFilter ?? null },
      }),
      revision: () => revision,
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const station = page.locator('[data-line-stage="stage:before"]');
      const shown = async () => ({
        card1: await page.locator('article.issue[data-issue-id="card-1"]').isVisible(),
        card2: await page.locator('article.issue[data-issue-id="card-2"]').isVisible(),
        pressed: await station.getAttribute("aria-pressed"),
        select: await page.locator("[data-filter-stage-select]").inputValue(),
      });
      await station.click();
      await page.waitForFunction(() => new URL(location.href).searchParams.get("stage") === "stage:before");
      expect(await shown()).toEqual({ card1: false, card2: true, pressed: "true", select: "stage:before" });
      expect(await page.locator('.board-head > .stage[data-board-filter-station="stage:reader"]').isVisible()).toBe(false);

      // A live redraw keeps the chosen station.
      otherTitle = "Other redrawn";
      revision = "stations-2";
      await page.waitForFunction(() => document.querySelector('article.issue[data-issue-id="card-2"]')?.textContent?.includes("Other redrawn"));
      expect(await shown()).toEqual({ card1: false, card2: true, pressed: "true", select: "stage:before" });

      await station.click();
      await page.waitForFunction(() => location.search === "");
      expect(await shown()).toEqual({ card1: true, card2: true, pressed: "false", select: "" });

      // Working with what the station shows keeps it; a click on an empty spot lets go of it.
      await station.click();
      await page.waitForFunction(() => location.search !== "");
      await page.locator("[data-filter-search]").click();
      expect((await shown()).pressed).toBe("true");
      await page.locator(".line").click({ position: { x: 600, y: 4 } });
      await page.waitForFunction(() => location.search === "");
      expect(await shown()).toEqual({ card1: true, card2: true, pressed: "false", select: "" });

      await station.click();
      await page.waitForFunction(() => location.search !== "");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => location.search === "");
      expect(await shown()).toEqual({ card1: true, card2: true, pressed: "false", select: "" });

      // The Stage filter chooses the same station, and its All lets go of it.
      await page.locator("[data-filter-stage-select]").selectOption("stage:before");
      await page.waitForFunction(() => location.search !== "");
      expect(await shown()).toEqual({ card1: false, card2: true, pressed: "true", select: "stage:before" });
      await page.locator("[data-filter-stage-select]").selectOption("");
      await page.waitForFunction(() => location.search === "");
      expect(await shown()).toEqual({ card1: true, card2: true, pressed: "false", select: "" });

      // The station's hover card stays open on the way into it, and its items open the item.
      await station.hover();
      const stationBox = (await station.boundingBox())!;
      await page.mouse.move(stationBox.x + stationBox.width / 2, stationBox.y + stationBox.height + 16, { steps: 6 });
      const tipLink = page.locator('[data-line-station="stage:before"] .line-tip-items a').filter({ hasText: "#4" });
      expect(await tipLink.isVisible()).toBe(true);
      await tipLink.click();
      await page.locator("dialog.issue-details[open]").waitFor();
      expect(new URL(page.url()).pathname).toBe("/issues/sample/4");

      for (const colorScheme of ["light", "dark"] as const) {
        const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme, reducedMotion: "reduce" });
        await signIn(phone, server.port);
        expect(await phone.locator("details[data-needs-you]").evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
        expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await openNeedsYou(phone);
        expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await phone.locator("details[data-needs-you] > summary").click();
        await phone.locator("[data-filter-menu] summary").click();
        expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await phone.close();
      }
    } finally {
      server.stop(true);
    }
  }, 40_000);
});

describe("dashboard stop summary and full result", () => {
  const FULL = `Required check failed: ${"averyveryverylongunbrokenlogtoken".repeat(8)}\nsecond line\n\nFirst failure: https://example.com/pull/1 at abc1234\n(fail) keeps Recent usable`;
  const stopped = (summary: string | null): IssueCardViewModel => ({
    ...issue("stopped", 30, "Stopped item with a deliberately long title that must stay inside the phone viewport"),
    state: "blocked", blocked: true, needsAttention: true, tone: "danger", reason: FULL, stopExplanation: summary === null ? null : { stopId: "s", source: "operator", whatHappened: summary, why: "It is likely so.", certainty: "likely", cause: "x", holdsUp: { waiting: [], summary: "Nothing waits for it." }, whoActs: "You.", retryAt: null, options: [] },
    stopHeadline: FULL.split("\n")[0]!.slice(0, 300),
  });
  const withNeedsYou = (item: IssueCardViewModel) => ({ ...dashboard("stop-summary", [item]), needsYou: [item] });

  test("Full result opens a separate view with the full reason, and closing it leaves the box unchanged", async () => {
    const item = stopped("CI failed; fix the check.");
    const server = startDashboard({ dashboard: () => withNeedsYou(item), revision: () => "stop-summary" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 900, height: 800 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await openNeedsYou(page);
      await page.locator('details[data-needs-you] article.issue[data-issue-id="stopped"] .card-open').click();
      await page.waitForURL("**/issues/sample/30");
      const box = page.locator("dialog.issue-details[open] [data-blocking-reason]");
      await box.waitFor();
      const before = await box.innerText();
      expect(before).toContain("CI failed; fix the check.");
      expect(before).not.toContain("First failure");

      await page.getByRole("tabpanel", { name: "Item" }).getByRole("button", { name: "Full result" }).click();
      const full = page.locator("dialog.full-result[open]");
      await full.waitFor();
      expect(await full.evaluate((element) => element.closest("[data-blocking-reason]") === null)).toBe(true);
      expect(await full.locator(".full-result-text").textContent()).toBe(FULL);
      expect(await box.innerText()).toBe(before);

      await full.getByRole("button", { name: "Close full result" }).click();
      expect(await page.locator("dialog.full-result[open]").count()).toBe(0);
      expect(page.url()).toContain("/issues/sample/30");
      expect(await page.locator("dialog.issue-details[open]").count()).toBe(1);
      expect(await box.innerText()).toBe(before);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  async function expectNoSidewaysScroll(theme: "light" | "dark"): Promise<void> {
    const item = stopped(null);
    const server = startDashboard({ dashboard: () => withNeedsYou(item), revision: () => "stop-summary" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: theme });
      await signIn(page, server.port);
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      await openNeedsYou(page);
      await page.locator("[data-needs-you] .needs-you-item").waitFor();
      expect(await fits()).toBe(true);
      expect(await page.locator("details[data-needs-you] .needs-you-popover").evaluate((element) => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
      await page.locator('details[data-needs-you] article.issue[data-issue-id="stopped"] .card-open').click();
      const box = page.locator("dialog.issue-details[open] [data-blocking-reason]");
      await box.waitFor();
      expect(await fits()).toBe(true);
      expect(await box.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.getByRole("tabpanel", { name: "Item" }).getByRole("button", { name: "Full result" }).click();
      const full = page.locator("dialog.full-result[open]");
      await full.waitFor();
      expect(await full.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect(await fits()).toBe(true);
    } finally {
      server.stop(true);
    }
  }
});

describe("a worker's load at 360 px", () => {
  const GIB = 1024 ** 3;
  const NAME = "w".repeat(62);
  const reported = (index: number): WorkerLoadViewModel => ({
    at: new Date(Date.parse("2026-12-22T12:00:00Z") - index * 3_600_000).toISOString(), cpuLoad: 0.3 + (index % 5) / 10,
    memoryUsedBytes: (7 + (index % 3) / 10) * GIB, memoryTotalBytes: 8 * GIB, diskFreeBytes: 1023.9 * GIB, diskTotalBytes: 2000 * GIB,
  });
  const worker = { id: "w-1", name: NAME, presence: "connected" as const, since: "2026-12-20T10:00:00Z", architecture: "arm64", slots: 2, drained: false, leases: 0, jobs: [], load: reported(0) };
  const workerPage: WorkerPageViewModel = {
    worker, steps: [], nextBefore: null, timeline: [], now: "2026-12-22T12:00:00Z",
    history: { day: Array.from({ length: 24 }, (_, index) => reported(23 - index)), week: Array.from({ length: 7 }, (_, index) => reported((6 - index) * 24)) },
  };

  const checkScheme = async (scheme: "light" | "dark") => {
    {
      const server = startDashboard({
        dashboard: () => ({ ...dashboard("workers", []), workers: [worker] }), revision: () => "workers", workerPage: (name) => (name === NAME ? workerPage : null),
      });
      try {
        browser = await chromium.launch({ headless: true });
        const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: scheme });
        await signIn(page, server.port);
        const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

        await page.goto(`http://127.0.0.1:${server.port}/status`);
        await page.locator(".status-machine--connected").waitFor();
        expect(await page.locator(".status-machine--connected .status-facts").getByText("Reported", { exact: true }).count()).toBe(1);
        expect(await fits()).toBe(true);

        await Promise.all([page.waitForURL(`**/workers/${NAME}`), page.locator(`.status-machine a[href="/workers/${NAME}"]`).click()]);
        await page.locator(".load-table").first().waitFor();
        expect(await page.locator(".load-table tbody tr").count()).toBe(31);
        expect(await fits()).toBe(true);

        const colours = await page.evaluate(() => {
          const style = (element: Element, property: "backgroundColor" | "color") => getComputedStyle(element)[property];
          const bar = document.querySelector(".load-table .report-bar")!;
          const track = document.querySelector(".load-table .report-bar-track")!;
          const cell = document.querySelector(".load-table td")!;
          const wrap = document.querySelector(".report-table-wrap")!;
          return { bar: style(bar, "backgroundColor"), track: style(track, "backgroundColor"), text: style(cell, "color"), panel: style(wrap, "backgroundColor") };
        });
        expect(colours.bar).not.toBe("rgba(0, 0, 0, 0)");
        expect(colours.bar).not.toBe(colours.panel);
        expect(colours.text).not.toBe(colours.panel);
      } finally {
        server.stop(true);
      }
    }
  };

  test("the Status page and the worker's page stay within the screen and keep their colours in the light theme", () => checkScheme("light"), 60_000);
  test("the Status page and the worker's page stay within the screen and keep their colours in the dark theme", () => checkScheme("dark"), 60_000);
});

describe("Approval needed in a real browser", () => {
  const MESSAGE = "The change has new commits since this page was shown. It must be reviewed again before it can be approved.";
  const LONG = (letter: string) => `quality/${letter.repeat(52)}.yml`;
  /** An item whose protected-paths gate waits for a person, until `world.approved`. */
  function world(options: { paths?: string[]; stageName?: string } = {}) {
    const state = { revision: "approval-1", approved: false, calls: 0, approve: null as null | (() => Promise<void>) };
    const approvalCard = () => {
      const card = issue("approval", 3, "Protected change");
      card.manualGates = [{ stageId: "review", gateId: "protectedPaths", kind: "configured", required: true, waiting: !state.approved, approvedBy: state.approved ? "operator" : null, approvedAt: null, headSha: "a1a1a1a" }];
      if (state.approved) return card;
      card.needsAttention = true;
      card.approval = {
        kind: "protected-paths", stageId: "review", gateId: "protectedPaths", headSha: "a1a1a1a",
        reason: `This change modifies protected files, so the configuration requires a person's approval before the item leaves ${options.stageName ?? "Review"}.`,
        paths: options.paths ?? ["quality/rules.yml", "bunfig.toml", ".github/workflows/ci.yml"], changeUrl: "https://example.com/pull/5",
      };
      card.todos = { done: 1, total: 12, items: Array.from({ length: 12 }, (_, index) => ({ id: `t${index}`, text: `Todo ${index}`, status: index === 0 ? "done" : "pending", note: null })) } as never;
      card.acceptanceCriteria = Array.from({ length: 12 }, (_, index) => ({ id: `AC-${index}`, text: `Criterion ${index}`, approved: false, manual: false, baseSatisfiedReason: null, tests: [] }));
      return card;
    };
    const build = () => {
      const card = approvalCard();
      const plain = issue("plain", 4, "Plain waiting");
      return { ...dashboard(state.revision, [card, plain]), needsYou: card.approval ? [card] : [] };
    };
    const server = startDashboard({
      dashboard: build, revision: () => state.revision,
      approveManualGate: async () => {
        state.calls += 1;
        if (state.approve) return state.approve();
        state.approved = true;
        state.revision = "approval-2";
      },
    });
    return Object.assign(server, { state });
  }
  const mark = (page: Awaited<ReturnType<Browser["newPage"]>>) => page.evaluate(() => { (document.querySelector("main.dashboard") as unknown as { untouched: boolean }).untouched = true; });
  const untouched = (page: Awaited<ReturnType<Browser["newPage"]>>) => page.evaluate(() => (document.querySelector("main.dashboard") as unknown as { untouched?: boolean }).untouched === true);

  test("the Needs you card has no Approve and opens the item, whose Approve takes the card away through the live update", async () => {
    const server = world();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await openNeedsYou(page);
      const card = page.locator(".needs-you-item--approval");
      expect(await card.locator("button, form").evaluateAll((elements) => elements.map((element) => element.className))).toEqual(["card-open"]);
      await card.locator(".card-open").click();
      await page.waitForURL("**/issues/sample/3");
      await mark(page);
      await page.locator("dialog.issue-details[open] [data-approval-banner] .approval-approve").click();
      await page.waitForFunction(() => document.querySelectorAll(".needs-you-item--approval").length === 0);
      expect(server.state.calls).toBe(1);
      // With nothing left, the header's Needs you shows no count.
      await page.waitForFunction(() => document.querySelector("[data-needs-you-count]") === null);
      expect(await page.locator("details[data-needs-you] > summary").getAttribute("aria-label")).toBe("Needs you: Nothing needs you");
      expect(await untouched(page)).toBe(true);
    } finally { server.stop(true); }
  }, 30_000);

  test("a refused approval shows the plain message in the banner and the button is usable again", async () => {
    const server = world();
    server.state.approve = async () => { throw new Error(MESSAGE); };
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await page.locator('.board article.issue[data-issue-id="approval"] .card-open').click();
      const banner = page.locator("dialog.issue-details[open] [data-approval-banner]");
      await banner.locator(".approval-approve").click();
      await page.waitForFunction((text) => document.querySelector("dialog.issue-details[open] [data-approval-banner] [role=status]")?.textContent?.includes(text), MESSAGE);
      expect(await banner.locator(".approval-approve").isEnabled()).toBe(true);
      expect(await banner.locator(".approval-approve").textContent()).toBe("Approve");
    } finally { server.stop(true); }
  }, 30_000);

  test("an item waiting for approval filters as Needs attention, and a plain waiting item as Waiting", async () => {
    const server = world();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await page.goto(`http://127.0.0.1:${server.port}/board?state=waiting`);
      await page.locator("main.dashboard").waitFor();
      expect(await page.locator('.board article.issue[data-issue-id="approval"]').isVisible()).toBe(false);
      expect(await page.locator('.board article.issue[data-issue-id="plain"]').isVisible()).toBe(true);
      await page.locator("[data-filter-state-select]").selectOption("attention");
      await page.waitForFunction(() => location.search === "?state=attention");
      expect(await page.locator('.board article.issue[data-issue-id="approval"]').isVisible()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="plain"]').isVisible()).toBe(false);
    } finally { server.stop(true); }
  }, 30_000);
});
