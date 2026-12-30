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

/** An item being worked on, which the board draws as a card under its station. */
function workingIssue(id: string, number: number, title = id): IssueCardViewModel {
  return { ...issue(id, number, title), working: true };
}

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
    graph: { nodes: [], relationships: [] },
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
        fromStage: "review", toStage: "implementation", reason,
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
    // The reader sees the card under the wide track, or on a phone its row and its station on the phone's track.
    const visible = (selector: string) => [...document.querySelectorAll(selector)].find((element) => element.getClientRects().length > 0) ?? null;
    const card = visible('article.issue[data-issue-id="target"], [data-phone-row="target"]');
    const stage = visible('[data-station="stage:reader"], [data-phone-station="stage:reader"]');
    const board = document.querySelector<HTMLElement>(".board .track");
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

/** Opens a Board section that starts folded (Needs you and the filters do on a phone). */
async function openFold(page: Awaited<ReturnType<Browser["newPage"]>>, name: "needs-you" | "filters") {
  const toggle = page.locator(`[data-fold-toggle="${name}"]`);
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await page.waitForFunction((section) => document.querySelector(`[data-fold-toggle="${section}"]`)?.getAttribute("aria-expanded") === "true", name);
}

/** Opens the item from its question's Needs you card, on the page that holds the answer form. */
async function openQuestion(page: Awaited<ReturnType<Browser["newPage"]>>) {
  await page.locator(".needs-you-entry--question a.needs-you-main").click();
  await page.locator("[data-answer-form]").waitFor();
}

/** Opens the board's repository menu and ticks one repository. */
async function chooseRepository(page: Awaited<ReturnType<Browser["newPage"]>>, name: string) {
  await page.locator("[data-repository-menu] > summary").click();
  await page.locator(".repository-menu-entry").filter({ hasText: name }).click();
}

/** Whether the element, or the row that holds it, is faded by the state filter and out of the tab order. */
/** Opens an item from the board by touch: a card's first tap chooses it and the second opens it; a parent's chip opens at once. */
async function tapOpen(page: Awaited<ReturnType<Browser["newPage"]>>, id: string) {
  // On a phone the item is a row of the listed state, a link that opens it with one tap.
  const target = page.locator(`article.issue[data-issue-id="${id}"] .card-open:visible, [data-parent-chip="${id}"]:visible, [data-phone-row="${id}"]:visible`).first();
  await target.waitFor();
  const card = await target.evaluate((element) => element.matches(".card-open"));
  await target.tap();
  if (card) await target.tap();
}

/** Opens an item from the board: its row on a phone, where a row is a link, otherwise its card, chosen then opened. */
async function openItem(page: Awaited<ReturnType<Browser["newPage"]>>, id: string) {
  const row = page.locator(`[data-phone-row="${id}"]`);
  await page.locator(`[data-phone-row="${id}"]:visible, article.issue[data-issue-id="${id}"] .card-open:visible`).first().waitFor();
  if (await row.isVisible()) await row.click();
  else await page.locator(`article.issue[data-issue-id="${id}"] .card-open`).dblclick();
}

function isFaded(page: Awaited<ReturnType<Browser["newPage"]>>, selector: string) {
  return page.locator(selector).evaluate((element) => {
    const holder = element.closest<HTMLElement>("[data-faded]");
    return holder !== null && holder.inert && getComputedStyle(holder).opacity === "0.22";
  });
}

/** The phone's repository menu and Find each take the width of the filters, one under the other. */
async function expectStackedPhoneFilters(phone: Awaited<ReturnType<Browser["newPage"]>>) {
  const fields = await phone.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    return { menu: box("[data-repository-menu]"), find: box(".board-find"), width: box("[data-filter-form]").width };
  });
  expect(Math.abs(fields.menu.width - fields.find.width)).toBeLessThan(5);
  expect(fields.find.width).toBeGreaterThan(fields.width - 10);
  expect(fields.find.top).toBeGreaterThanOrEqual(fields.menu.bottom);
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
  test("keeps a paused refinement item's Resume action within a 360 px dashboard", async () => {
    const paused = {
      ...issue("paused-refinement", 58, "A paused refinement item with a deliberately long title that must remain inside the phone viewport"),
      state: "paused" as const,
      paused: true,
      resumable: true,
    };
    const server = startDashboard({ dashboard: () => dashboard("paused-resume", [paused]), revision: () => "paused-resume" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);

      // On a phone the item's row opens its page, which offers Resume.
      await openItem(page, "paused-refinement");
      const form = page.locator('dialog[data-issue-id="paused-refinement"] [data-resume-form]');
      await form.waitFor();
      expect(await form.locator("[data-resume-submit]").isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await form.locator("[data-resume-submit]").click();
      await page.waitForFunction(() => document.querySelector("[data-resume-status]")?.textContent === "Item resumed. It will begin or queue shortly.");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("pauses a running item from its selection bar and its inspector through the CSRF-checked endpoint", async () => {
    const running = { ...issue("running-1", 61, "A running item"), pausable: true };
    const server = startDashboard({ dashboard: () => dashboard("pausable", [running]), revision: () => "pausable" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await page.locator('article[data-issue-id="running-1"] .card-open').click();
      const card = page.locator("[data-selection-pause]");
      await card.waitFor();
      const request = page.waitForRequest((candidate) => candidate.url().endsWith("/api/issues/running-1/pause"));
      const response = page.waitForResponse((candidate) => candidate.url().endsWith("/api/issues/running-1/pause"));
      await card.click();
      expect((await request).method()).toBe("POST");
      expect((await response).status()).toBe(202);
      await page.waitForFunction(() => document.querySelector("[data-selection-pause]")?.textContent === "Item paused");

      // The item is chosen already, so choosing it again opens it.
      await page.locator('article[data-issue-id="running-1"] .card-open').click();
      const form = page.locator('dialog[data-issue-id="running-1"] [data-pause-form]');
      await form.waitFor();
      const second = page.waitForResponse((candidate) => candidate.url().endsWith("/api/issues/running-1/pause"));
      await form.locator("[data-pause-submit]").click();
      expect((await second).status()).toBe(202);
      await page.waitForFunction(() => document.querySelector("[data-pause-status]")?.textContent === "Item paused.");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("draws a paused item's row with the pause sign and Paused, the sign in the theme's grey, in both themes at 360 px", async () => {
    const paused = { ...issue("paused-1", 62, "A paused item with a deliberately long title that must stay inside the phone viewport"), paused: true, resumable: true };
    const server = startDashboard({ dashboard: () => dashboard("striped", [paused]), revision: () => "striped" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const card = page.locator('[data-phone-row="paused-1"]');
      await card.waitFor();
      const seen: Record<string, string> = {};
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
        const drawn = await card.evaluate((element) => {
          const steel = document.createElement("i");
          steel.style.color = "var(--steel)";
          document.body.append(steel);
          const expected = getComputedStyle(steel).color;
          steel.remove();
          const icon = element.querySelector(".phone-row-icon .chip-icon");
          return { icon: icon ? getComputedStyle(icon).color : null, expected, reason: element.querySelector(".phone-row-side")?.textContent ?? null, sign: icon?.querySelector("path")?.getAttribute("d") ?? null };
        });
        expect(drawn.sign).toBe("M5.5 3v10M10.5 3v10");
        expect(drawn.reason).toBe("Paused");
        expect(drawn.icon).toBe(drawn.expected);
        expect(await card.locator(".phone-row-side").isVisible()).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        seen[theme] = drawn.icon ?? "";
      }
      expect(seen.light).not.toBe(seen.dark);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("resumes a paused item from its inspector", async () => {
    const paused = {
      ...issue("paused-refinement", 58, "Paused refinement item"),
      state: "paused" as const,
      paused: true,
      resumable: true,
    };
    const server = startDashboard({ dashboard: () => dashboard("inspector-resume", [paused]), revision: () => "inspector-resume" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: "reduce" });
      await signIn(page, server.port);

      await page.locator('article[data-issue-id="paused-refinement"] .card-open').dblclick();
      const form = page.locator('dialog[data-issue-id="paused-refinement"] [data-resume-form]');
      await form.waitFor();
      expect(await form.isVisible()).toBe(true);

      const request = page.waitForRequest((candidate) => candidate.url().endsWith("/api/issues/paused-refinement/resume"));
      await form.locator("[data-resume-submit]").click();
      expect((await request).method()).toBe("POST");
      await page.waitForFunction(() => document.querySelector("[data-resume-status]")?.textContent === "Item resumed. It will begin or queue shortly.");
    } finally {
      server.stop(true);
    }
  }, 30_000);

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
        return sources.length === 1 && document.querySelector("[data-connection-state]")?.textContent === "Connected";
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
          && document.querySelector("[data-connection-state]")?.textContent === "Connected"
          && document.querySelector('article.issue[data-issue-id="target"]')?.getAttribute("data-item-title") === "Missed while hidden";
      });

      title = "After reconnect";
      revision = "reconnect-3";
      await server.published();
      await page.waitForFunction(() => document.querySelector('article.issue[data-issue-id="target"]')?.getAttribute("data-item-title") === "After reconnect");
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

  test("keeps Recent usable at phone width while filtering, expanding a reason, and paging", async () => {
    const server = startDashboard({ dashboard: recentDashboard, revision: () => "recent-1" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await openView(page, server.port, "/recent");
      for (const type of ["sent-back", "moved-forward", "new", "resumed"]) await page.locator(`input[name="type"][value="${type}"]`).uncheck();
      await page.locator('input[name="repo"][value="sample"]').check();
      // The filtered page loads after the address changes; the unfiltered page shows the same item,
      // so wait for the filtered page's own request rather than for the item.
      const filtered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/recent" && url.searchParams.get("repo") === "sample";
      });
      await Promise.all([
        page.waitForURL("**/recent?type=done&type=stopped&repo=sample"),
        page.locator(".recent-filter-submit").click(),
      ]);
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
        page.waitForURL("**/recent?type=done&type=stopped&repo=sample&beforeAt=2026-10-15T11%3A00%3A00.000Z&beforeId=transition%3Aolder"),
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

  test("keeps the Graph usable at 360 px without horizontal page scrolling", async () => {
    const repositories = [repository("sample", 1), repository("foundation", 2)];
    const server = startDashboard({
      dashboard: () => ({
        ...dashboard("graph-1", []),
        stages: [
          stage("implementation", "Implementation", [issue("parent", 41)]),
          stage("review", "Review", [issue("child", 42), { ...issue("prerequisite", 7), repository: "foundation-with-a-deliberately-long-name" }]),
        ],
        repositories,
        graph: {
          nodes: [
            { id: "parent", repository: "sample", repositoryColor: 1, number: 41, title: "A deliberately long parent title that must wrap inside a phone viewport", state: "Active", stage: "Implementation", stageId: "implementation", context: false, signal: "run" },
            { id: "child", repository: "sample", repositoryColor: 1, number: 42, title: "A deliberately long child title that must also wrap inside a phone viewport", state: "Blocked", stage: "Review", stageId: "review", context: false, signal: "stop" },
            { id: "prerequisite", repository: "foundation-with-a-deliberately-long-name", repositoryColor: 2, number: 7, title: "Context prerequisite", state: "Done", stage: null, context: true, signal: null },
          ],
          relationships: [
            { kind: "parent-child", from: "parent", to: "child", status: null },
            { kind: "dependency", from: "prerequisite", to: "child", status: "stopped" },
          ],
        },
      }),
      revision: () => "graph-1",
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await openView(page, server.port, "/graph");

      const sampleRepository = page.getByRole("checkbox", { name: "sample" });
      const foundationRepository = page.getByRole("checkbox", { name: "foundation" });
      await sampleRepository.focus();
      await page.keyboard.press("Space");
      expect(await sampleRepository.isChecked()).toBe(true);
      await foundationRepository.focus();
      await page.keyboard.press("Space");
      expect(await foundationRepository.isChecked()).toBe(true);
      await page.getByLabel("Graph stage").selectOption("review");
      await Promise.all([
        page.waitForURL("**/graph?repo=sample&repo=foundation&stage=review"),
        page.getByRole("button", { name: "Apply filters" }).click(),
      ]);
      expect(await sampleRepository.isChecked()).toBe(true);
      expect(await foundationRepository.isChecked()).toBe(true);
      expect(await page.getByLabel("Graph stage").inputValue()).toBe("review");

      expect(await page.locator(".graph-node").count()).toBe(3);
      expect(await page.locator(".graph-relationship--dependency").textContent()).toContain("Status: stopped prerequisite");
      expect(await page.locator(".graph-canvas").evaluate((canvas) => canvas.scrollWidth > canvas.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await page.locator(".graph-node text").evaluateAll((texts) => texts.every((text) => {
        const node = text.closest(".graph-node");
        if (!node) return false;
        const textBounds = text.getBoundingClientRect();
        const nodeBounds = node.getBoundingClientRect();
        return textBounds.left >= nodeBounds.left && textBounds.right <= nodeBounds.right
          && textBounds.top >= nodeBounds.top && textBounds.bottom <= nodeBounds.bottom;
      }))).toBe(true);

      await page.locator('[data-graph-node="child"]').click({ noWaitAfter: true });
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]')?.getAttribute('data-issue-id') === 'child');
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('dialog.issue-details[open]'));
      // Closing goes back in history to the Graph; the next item opens from there.
      await page.waitForFunction(() => location.pathname === "/graph" && document.activeElement?.getAttribute("data-graph-node") === "child");

      const prerequisiteNode = page.locator('[data-graph-node="prerequisite"]');
      await prerequisiteNode.focus();
      await prerequisiteNode.press("Enter", { noWaitAfter: true });
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]')?.getAttribute('data-issue-id') === 'prerequisite');
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('dialog.issue-details[open]'));

      await Promise.all([
        page.waitForURL("**/graph"),
        page.getByRole("link", { name: "Clear" }).click(),
      ]);
      // The view redraws on the next frame after the address changes.
      await page.waitForFunction(() => document.querySelector("input[name=\"repo\"]:checked") === null);
      expect(await sampleRepository.isChecked()).toBe(false);
      expect(await foundationRepository.isChecked()).toBe(false);
      expect(await page.getByLabel("Graph stage").inputValue()).toBe("");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("refreshes Graph nodes and relationship status in place without duplicates", async () => {
    let revision = "graph-live-1";
    let currentDashboard: DashboardViewModel = {
      ...dashboard(revision, []),
      view: "graph",
      graph: {
        nodes: [
          { id: "prerequisite", repository: "foundation", repositoryColor: 2, number: 7, title: "Prerequisite", state: "Active", stage: "Review", stageId: "review", context: false, signal: "run" },
          { id: "waiting", repository: "sample", repositoryColor: 1, number: 42, title: "Waiting item", state: "Blocked", stage: "Implementation", stageId: "implementation", context: false, signal: "stop" },
          { id: "retired", repository: "foundation", repositoryColor: 2, number: 8, title: "Removed context", state: "Done", stage: null, context: true, signal: null },
        ],
        relationships: [
          { kind: "dependency", from: "prerequisite", to: "waiting", status: "outstanding" },
          { kind: "parent-child", from: "retired", to: "waiting", status: null },
        ],
      },
    };
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await openView(page, server.port, "/graph?stage=implementation");
      expect(await page.locator('[data-graph-node="retired"]').count()).toBe(1);
      expect(await page.locator(".graph-relationship--dependency").textContent()).toContain("Status: outstanding prerequisite");

      let navigations = 0;
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) navigations += 1;
      });
      await armReplacement(page);
      revision = "graph-live-2";
      currentDashboard = {
        ...dashboard(revision, []),
        view: "graph",
        graph: {
          nodes: [
            { id: "waiting", repository: "sample", repositoryColor: 1, number: 42, title: "Waiting item", state: "Active", stage: "Implementation", stageId: "implementation", context: false, signal: "run" },
            { id: "prerequisite", repository: "foundation", repositoryColor: 2, number: 7, title: "Prerequisite", state: "Done", stage: "Review", stageId: "review", context: false, signal: "run" },
            { id: "added", repository: "sample", repositoryColor: 1, number: 43, title: "New dependent", state: "Active", stage: "Implementation", stageId: "implementation", context: false, signal: "run" },
          ],
          relationships: [
            { kind: "dependency", from: "prerequisite", to: "waiting", status: "satisfied" },
          ],
        },
      };

      await page.waitForFunction(() =>
        document.querySelector('[data-graph-node="added"]') !== null &&
        document.querySelector('[data-graph-node="retired"]') === null &&
        document.querySelector(".graph-relationship--dependency")?.textContent?.includes("Status: satisfied prerequisite"),
      );

      const graphIds = await page.locator("[data-graph-node]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-graph-node")));
      expect(await page.locator('[data-graph-node="retired"]').count()).toBe(0);
      expect(await page.locator('[data-graph-node="added"]').count()).toBe(1);
      expect(await page.locator(".graph-relationship--parent-child").count()).toBe(0);
      expect(await page.locator(".graph-relationship--dependency").textContent()).toContain("Status: satisfied prerequisite");
      expect(new Set(graphIds).size).toBe(graphIds.length);
      expect(navigations).toBe(0);
      expect(await page.evaluate(() => location.pathname + location.search)).toBe("/graph?stage=implementation");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("shows a distinct storage warning from a live status event without reloading", async () => {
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
      await page.waitForFunction(() => document.querySelector('[data-server-metrics]')?.textContent?.includes("artifacts 50% used"));
      expect(await page.locator('[data-storage-warning]').isVisible()).toBe(false);
      await page.evaluate(() => { (document.querySelector("main.dashboard") as HTMLElement).dataset.statusTestMarker = "kept"; });

      status = {
        ...status,
        storage: {
          artifacts: { available: true, usedBytes: 8_504, totalBytes: 10_000, availableBytes: 1_496 },
          temporaryDirectory: { available: true, usedBytes: 8_504, totalBytes: 10_000, availableBytes: 1_496, sharesFilesystemWithArtifacts: true },
          workspaceScratch: { available: false },
        },
      };
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-server-status]')?.dataset.storagePressure === "true", undefined, { timeout: 15_000 });

      expect(await page.locator('[data-storage-warning]').isVisible()).toBe(true);
      expect(await page.locator('[data-server-metrics]').textContent()).toContain("Warning: artifacts and temporary directory 85% used");
      expect(await page.locator('[data-server-metrics]').textContent()).toContain("agent scratch unavailable");
      expect(await page.locator('[data-server-metrics]').getAttribute("class")).toContain("server-status-metrics--warning");
      expect(await page.locator('[data-server-status] summary').getAttribute("aria-label")).toContain("storage pressure warning");
      expect(await page.evaluate(() => document.querySelector("main.dashboard")?.getAttribute("data-status-test-marker"))).toBe("kept");

      status = {
        ...status,
        storage: {
          artifacts: { available: true, usedBytes: 8_500, totalBytes: 10_000, availableBytes: 1_500 },
          temporaryDirectory: { available: false },
          workspaceScratch: { available: false },
        },
      };
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-server-status]')?.dataset.storagePressure === "false", undefined, { timeout: 15_000 });

      expect(await page.locator('[data-storage-warning]').isVisible()).toBe(false);
      expect(await page.locator('[data-server-metrics]').getAttribute("class")).not.toContain("server-status-metrics--warning");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("keeps a phone reader's card in place, then bounds offsets when the card disappears", async () => {
    const original = Array.from({ length: 8 }, (_, index) => workingIssue(`above-${index}`, index + 2));
    const target = workingIssue("target", 20, "Target card");
    const below = Array.from({ length: 8 }, (_, index) => workingIssue(`below-${index}`, index + 30));
    const offscreenIssues = Array.from({ length: 10 }, (_, index) => workingIssue(`before-${index}`, index + 100));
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

      await page.locator('[data-phone-row="target"]').evaluate((element) => element.scrollIntoView({ block: "center", inline: "center" }));
      const before = await cardPositions(page);
      expect(before.cardTop).not.toBeNull();
      expect(before.stageLeft).not.toBeNull();
      // On a phone the board lists its stages top to bottom: nothing scrolls sideways.
      expect(before.scrollX).toBe(0);

      const inserted = Array.from({ length: 5 }, (_, index) => workingIssue(`inserted-${index}`, index + 60));
      await armReplacement(page);
      currentDashboard = dashboard(
        "revision-2",
        [...original, ...inserted, target, ...below],
        [workingIssue("before-inserted", 200), ...offscreenIssues],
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
        [workingIssue("before-inserted", 200), ...offscreenIssues],
      );
      revision = "revision-3";
      await waitForArmedReplacement(page, { id: "target", present: false });
      const afterRemoval = await page.evaluate(() => {
        const board = document.querySelector<HTMLElement>(".board .track");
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
        [workingIssue("before-inserted", 200), ...offscreenIssues],
      );
      revision = "revision-3-renamed";
      await waitForArmedReplacement(page);
      expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrolledTo)).toBeLessThanOrEqual(24);

      await openItem(page, "above-0");
      await page.waitForFunction(() => document.querySelector("dialog[open]"));
      expect(await page.locator("dialog[open]").count()).toBe(1);
      // On a phone the item's tabs are rows: the first row's heading has the focus.
      expect(await page.locator('dialog[open] [data-summary-section="story"] > summary').evaluate((element) => document.activeElement === element)).toBe(true);
      await page.locator('dialog[open] [data-summary-section="story"] > summary').click();
      const draft = page.locator('dialog[open] textarea[name="message"]');
      await draft.fill("Keep this draft while the board changes");
      await armReplacement(page);
      currentDashboard = dashboard(
        "revision-4",
        [...inserted, ...original, ...below],
        [workingIssue("before-inserted", 200), ...offscreenIssues],
      );
      revision = "revision-4";
      // The board redraws around the open dialog, which keeps its open row and the draft.
      await waitForArmedReplacement(page);
      expect(await page.locator("dialog[open]").count()).toBe(1);
      expect(await page.locator('dialog[open] [data-summary-section="story"]').evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
      expect(await draft.inputValue()).toBe("Keep this draft while the board changes");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("keeps a phone reader's Setup menu and System panel open across a live refresh", async () => {
    let revision = "revision-1";
    const current = (nextRevision: string) => dashboard(nextRevision, [issue("card-1", 1, `Card ${nextRevision}`)]);
    let currentDashboard = current(revision);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });

    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
      await signIn(page, server.port);
      await page.locator(".setup-menu > summary").click();
      await page.locator("[data-server-status] > summary").click();
      await page.locator(".setup-system-panel").waitFor();

      await armReplacement(page);
      revision = "revision-2";
      currentDashboard = current(revision);
      await waitForArmedReplacement(page);
      await page.locator('article.issue[data-item-title="Card revision-2"]').waitFor({ state: "attached" });

      expect(await page.locator(".setup-menu").evaluate((menu) => (menu as HTMLDetailsElement).open)).toBe(true);
      expect(await page.locator("[data-server-status]").evaluate((panel) => (panel as HTMLDetailsElement).open)).toBe(true);
      expect(await page.locator(".setup-system-panel").isVisible()).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("opens card details at their own address and keeps history and focus in sync", async () => {
    let revision = "revision-1";
    const target = issue("target", 20, "Target item");
    const server = startDashboard({ dashboard: () => dashboard(revision, [target]), revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await signIn(page, server.port);
      expect(await page.locator("dialog.issue-details").count()).toBe(0);

      await openItem(page, "target");
      await page.waitForURL("**/issues/sample/20");
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));

      await page.goBack();
      await page.waitForURL("**/board");
      await page.waitForFunction(() => !document.querySelector("dialog.issue-details[open]"));
      // On a phone the item's row opened it, and the focus goes back there.
      expect(await page.locator('[data-phone-row="target"]').evaluate((element) => document.activeElement === element)).toBe(true);

      await page.goForward();
      await page.waitForURL("**/issues/sample/20");
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));
      expect(await page.locator("dialog.issue-details[open]").count()).toBe(1);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("returns from an item page to the same place on the board", async () => {
    const revision = "revision-1";
    const items = Array.from({ length: 24 }, (_, index) => workingIssue(`item-${index}`, 100 + index, `Item ${index}`));
    const server = startDashboard({ dashboard: () => dashboard(revision, items), revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await signIn(page, server.port);
      // On a phone the item is a row of the listed state, a link that opens it.
      const card = page.locator('[data-phone-row="item-18"]');
      await card.scrollIntoViewIfNeeded();
      const before = await page.evaluate(() => window.scrollY);
      expect(before).toBeGreaterThan(0);

      await card.click();
      await page.waitForURL("**/issues/sample/118");
      await page.waitForFunction(() => document.querySelector("dialog.item-page[open]"));
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.waitForURL("**/board");
      await page.waitForFunction(() => !document.documentElement.hasAttribute("data-item-open"));

      expect(await page.evaluate(() => window.scrollY)).toBe(before);
      expect(await card.evaluate((element) => document.activeElement === element)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("Escape returns from an item page also when nothing has the focus", async () => {
    const server = startDashboard({ dashboard: () => dashboard("revision-1", [issue("card-1", 3, "Card")]), revision: () => "revision-1" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await signIn(page, server.port);
      await openItem(page, "card-1");
      await page.waitForFunction(() => document.querySelector("dialog.item-page[open]"));
      // A focused button that becomes disabled, such as a switch while it is saved, leaves the focus on the body.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
      await Promise.all([page.waitForURL("**/board"), page.keyboard.press("Escape")]);
      await page.waitForFunction(() => !document.querySelector("dialog.item-page[open]"));
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("refreshes the open stage badge and keeps item details usable at phone width in both themes", async () => {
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

      await openItem(page, "target");
      await page.waitForURL("**/issues/sample/20");
      await page.waitForFunction(() => document.querySelector('[data-details-stage-badge]')?.textContent?.includes("Stage: Build"));
      await page.locator('[data-summary-section="story"] > summary').click();

      target = { ...target, stageBadge: { name: "Review", icon: "🔍" } };
      revision = "stage-badge-2";
      await page.waitForFunction(() => document.querySelector('[data-details-stage-badge]')?.textContent?.includes("Stage: Review"));

      expect(await page.locator('[data-summary-section="story"]').evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
      expect(await page.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>("dialog.issue-details[open]");
        return document.documentElement.scrollWidth <= window.innerWidth && (dialog === null || dialog.scrollWidth <= dialog.clientWidth);
      })).toBe(true);

      await page.reload({ waitUntil: "commit" });
      await page.waitForFunction(() => document.querySelector('[data-details-stage-badge]')?.textContent?.includes("Stage: Review"));

      const darkPage = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
      await signIn(darkPage, server.port);
      await openItem(darkPage, "target");
      await darkPage.waitForFunction(() => document.querySelector('[data-details-stage-badge]')?.textContent?.includes("Stage: Review"));
      expect(await darkPage.evaluate(() => {
        const dialog = document.querySelector<HTMLElement>("dialog.issue-details[open]");
        return document.documentElement.scrollWidth <= window.innerWidth && (dialog === null || dialog.scrollWidth <= dialog.clientWidth);
      })).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("keeps drain details accessible at phone width and clears them through live refresh", async () => {
    let revision = "draining-1";
    let currentDashboard: DashboardViewModel = {
      ...dashboard(revision, []),
      draining: {
        reason: "upgrade to 9.9.9",
        upgrade: {
          version: "9.9.9",
          releaseUrl: "https://github.com/Abaniumbay/conveyor/releases/tag/v9.9.9",
        },
      },
    };
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "light" });
      await signIn(page, server.port);

      const release = page.getByRole("link", { name: "View release 9.9.9" });
      await page.waitForFunction(() => document.querySelector(".drain-notice")?.textContent?.includes("Draining"));
      expect(await page.locator(".drain-notice").textContent()).toContain("Work already running continues.");
      expect(await release.getAttribute("href")).toBe("https://github.com/Abaniumbay/conveyor/releases/tag/v9.9.9");
      await release.focus();
      expect(await release.evaluate((element) => document.activeElement === element)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      const darkPage = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
      await signIn(darkPage, server.port);
      expect(await darkPage.locator(".drain-notice").textContent()).toContain("Reason: upgrade to 9.9.9");
      expect(await darkPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await armReplacement(page);
      revision = "draining-2";
      currentDashboard = { ...dashboard(revision, []), draining: null };
      await waitForArmedReplacement(page);
      expect(await page.locator(".drain-notice").count()).toBe(0);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("keeps repository actions touch-sized, keyboard-focusable, and within a phone viewport in both themes", async () => {
    const repository = {
      id: "sample", address: "owner/sample", addressUrl: "https://github.com/owner/sample", color: 1,
      health: "healthy" as const, error: null, errorSummary: null, lastReconciledAt: null, pause: null,
      backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling" as const, webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled" as const, systemLabels: [] },
      trust: { visibility: "unknown" as const, checkedAt: null, warning: "Repository visibility has not yet been checked.", permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: ["native review findings"] },
      report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
    };
    const server = startDashboard({
      dashboard: (selection) => ({ ...dashboard("repository-actions", []), repositoryId: selection.repositoryId ?? null, repositories: [repository] }),
      revision: () => "repository-actions",
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "light" });
      await signIn(page, server.port);
      await openView(page, server.port, "/repositories/sample");

      const sync = page.locator("[data-repository-sync-submit]");
      const pause = page.getByRole("button", { name: "Pause repository" });
      await sync.focus();
      expect(await sync.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
      const touchTarget = await sync.evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        minimum: Number.parseFloat(getComputedStyle(element).minHeight),
        root: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
      }));
      expect(touchTarget.minimum).toBe(touchTarget.root * 2.75);
      expect(touchTarget.height).toBeGreaterThanOrEqual(touchTarget.minimum);
      expect(await pause.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(touchTarget.minimum);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      const darkPage = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
      await signIn(darkPage, server.port);
      await openView(darkPage, server.port, "/repositories/sample");
      expect(await darkPage.locator("[data-repository-sync-submit]").evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(touchTarget.minimum);
      expect(await darkPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("shows an item's current details when it is opened again after a change", async () => {
    let revision = "revision-1";
    let currentDashboard = dashboard(revision, [issue("target", 20, "Original item")]);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await signIn(page, server.port);

      await openItem(page, "target");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]'));
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('dialog.issue-details'));

      revision = "revision-2";
      currentDashboard = dashboard(revision, [issue("target", 20, "Updated item")]);
      await page.locator('.phone-row-title:text-is("Updated item")').waitFor();
      await openItem(page, "target");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]'));

      expect(await page.locator('dialog.issue-details[open] .details-header h2').textContent()).toBe("Updated item");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("refreshes criterion evidence and approval state in an open phone detail dialog", async () => {
    let revision = "criterion-evidence-1";
    const initial = issue("target", 20, "Target item");
    initial.acceptanceCriteria = [
      { id: "AC-1", text: "Evidence criterion", approved: false, manual: false, baseSatisfiedReason: null, tests: [] },
      { id: "AC-2", text: "Manual criterion", approved: false, manual: true, baseSatisfiedReason: null, tests: [] },
    ];
    let currentDashboard = dashboard(revision, [initial]);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      await signIn(page, server.port);

      await openItem(page, "target");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]'));
      const evidence = page.locator('[data-summary-section="acceptance-criteria"]');
      expect(await evidence.textContent()).toContain("no tests linked");
      expect(await evidence.textContent()).toContain("manual");
      expect(await evidence.getByLabel("Waiting").count()).toBe(1);
      expect(await evidence.getByLabel("Manual").count()).toBe(1);
      expect(await evidence.locator(".criterion-list > li").evaluateAll((items) => items.every((item) => getComputedStyle(item, "::before").content === "none"))).toBe(true);

      const refreshed = issue("target", 20, "Target item");
      refreshed.acceptanceCriteria = [
        {
          id: "AC-1", text: "Evidence criterion", approved: true, manual: false, baseSatisfiedReason: null,
          tests: [{
            name: "refreshes evidence", file: "tests/web/refresh-position.test.ts", line: 579,
            description: "Uses the verified source revision.",
            sourceUrl: "https://example.com/owner/repo/blob/verified-head/tests/web/refresh-position.test.ts#L579",
          }],
        },
        { id: "AC-2", text: "Manual criterion", approved: false, manual: true, baseSatisfiedReason: null, tests: [] },
      ];
      revision = "criterion-evidence-2";
      currentDashboard = dashboard(revision, [refreshed]);
      await page.waitForFunction(() => document.querySelector('[data-summary-section="acceptance-criteria"]')?.textContent?.includes("refreshes evidence"));

      expect(await evidence.textContent()).toContain("☑☑ Approved");
      expect(await evidence.getByLabel("Approved").count()).toBe(1);
      expect(await evidence.getByLabel("Manual").count()).toBe(1);
      expect(await evidence.locator("a.criterion-test-location").getAttribute("href")).toContain("/blob/verified-head/tests/web/refresh-position.test.ts#L579");
      // AC-35.2: the link is reachable once the person opens the row; the section starts open.
      expect(await evidence.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
      await evidence.locator('[data-criterion-id="AC-1"] summary').tap();
      expect(await evidence.locator("a.criterion-test-location").isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  const criterion = (id: string, text: string, extra: Partial<IssueCardViewModel["acceptanceCriteria"][number]> = {}) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
  const sectionIn = (page: Awaited<ReturnType<Browser["newPage"]>>, key: string) => page.locator(`dialog.issue-details[open] [data-summary-section="${key}"]`);
  const openNow = (page: Awaited<ReturnType<Browser["newPage"]>>, key: string) => sectionIn(page, key).evaluate((element) => (element as HTMLDetailsElement).open);
  async function openTarget(page: Awaited<ReturnType<Browser["newPage"]>>, port: number | undefined) {
    await signIn(page, port);
    await openItem(page, "target");
    await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));
  }
  const todo = (id: string, text: string, status: "done" | "pending" = "pending") => ({ id, text, status });
  const todosOf = (...items: ReturnType<typeof todo>[]) => ({ finished: items.filter((item) => item.status === "done").length, skipped: 0, total: items.length, current: null, items });
  const rel = (number: number, title: string) => ({ id: `rel-${number}`, repository: "sample", number, title, url: null, satisfied: false });

  test("AC-27.1, AC-27.2: sections the person expanded stay expanded across live patches", async () => {
    let revision = "r1";
    const base = () => {
      const target = issue("target", 20, "Target item");
      target.todos = todosOf(todo("a", "First todo"));
      target.acceptanceCriteria = [criterion("AC-1", "Criterion one")];
      target.parent = rel(5, "Parent item");
      return target;
    };
    let currentDashboard = dashboard(revision, [base()]);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await openTarget(page, server.port);
      expect(await openNow(page, "acceptance-criteria")).toBe(true);
      for (const key of ["todos", "relationships"]) await sectionIn(page, key).locator(":scope > summary").click();

      const patched = base();
      patched.todos = todosOf(todo("a", "First todo"), todo("b", "Added later"));
      patched.acceptanceCriteria = [criterion("AC-1", "Criterion one", { approved: true })];
      revision = "r2";
      currentDashboard = dashboard(revision, [patched]);
      await page.locator("dialog.issue-details[open]").getByText("Added later").waitFor();
      for (const key of ["todos", "acceptance-criteria", "relationships"]) expect(await openNow(page, key)).toBe(true);
      expect(await page.getByText("Criterion one").isVisible()).toBe(true);

      const retitled = base();
      retitled.title = "Target item renamed";
      revision = "r3";
      currentDashboard = dashboard(revision, [retitled]);
      await page.locator("dialog.issue-details[open] .details-header h2", { hasText: "renamed" }).waitFor();
      const labelled = base();
      labelled.title = "Target item renamed";
      labelled.labels = ["new-label"];
      revision = "r4";
      currentDashboard = dashboard(revision, [labelled]);
      await page.locator("dialog.issue-details[open] [data-source-labels]", { hasText: "new-label" }).waitFor({ state: "attached" });
      for (const key of ["todos", "acceptance-criteria", "relationships"]) expect(await openNow(page, key)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("AC-28.1: sections the person collapsed stay collapsed across a live patch", async () => {
    let revision = "r1";
    const base = (activity: string, reason: string) => {
      const target = issue("target", 20, "Target item");
      target.blocked = true;
      target.reason = reason;
      target.activity = activity;
      return target;
    };
    let currentDashboard = dashboard(revision, [base("Step one", "First reason")]);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await openTarget(page, server.port);
      expect(await openNow(page, "acceptance-criteria")).toBe(true);
      await sectionIn(page, "acceptance-criteria").locator(":scope > summary").click();

      revision = "r2";
      currentDashboard = dashboard(revision, [base("Step two", "Second reason")]);
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open] [data-summary-section="details"] dd')?.textContent === "Step two");
      expect(await openNow(page, "acceptance-criteria")).toBe(false);
      // The stop card has nothing to collapse: it follows the patch.
      expect(await page.locator("dialog.issue-details[open] [data-state-card] h3").innerText()).toBe("Second reason");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("AC-29.1: the criteria heading a reader collapsed follows approval progress and stays collapsed", async () => {
    let revision = "r1";
    const withApproved = (approved: number) => {
      const target = issue("target", 20, "Target item");
      target.acceptanceCriteria = [criterion("AC-1", "One", { approved: approved >= 1 }), criterion("AC-2", "Two", { approved: approved >= 2 })];
      return target;
    };
    let currentDashboard = dashboard(revision, [withApproved(0)]);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await openTarget(page, server.port);
      const heading = sectionIn(page, "acceptance-criteria").locator(":scope > summary");
      expect(await heading.innerText()).toContain("0 of 2 approved");
      await heading.click();
      expect(await openNow(page, "acceptance-criteria")).toBe(false);
      for (const [count, text] of [[1, "1 of 2 approved"], [2, "2 of 2 approved"]] as const) {
        revision = `r${count + 1}`;
        currentDashboard = dashboard(revision, [withApproved(count)]);
        await page.waitForFunction((expected) => document.querySelector('dialog.issue-details[open] [data-summary-section="acceptance-criteria"] summary')?.textContent?.includes(expected), text);
        expect(await openNow(page, "acceptance-criteria")).toBe(false);
      }
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("AC-44.1: a tap opens collapsed headings on a 360 px touch phone, each a usable target", async () => {
    const target = issue("target", 20, "Target item");
    target.todos = todosOf(todo("a", "Tap todo"));
    target.acceptanceCriteria = [criterion("AC-1", "Tap criterion")];
    target.activity = "Tap step";
    const server = startDashboard({ dashboard: () => dashboard("r1", [target]), revision: () => "r1" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      await signIn(page, server.port);
      await tapOpen(page, "target");
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));
      for (const [key, text] of [["todos", "Tap todo"], ["details", "Tap step"]] as const) {
        const heading = sectionIn(page, key).locator(":scope > summary");
        expect((await heading.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(24);
        expect(await page.getByText(text).isVisible()).toBe(false);
        await heading.tap();
        expect(await openNow(page, key)).toBe(true);
        expect(await page.getByText(text).isVisible()).toBe(true);
      }
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("AC-45.1: with every section open and long unbroken content nothing overflows 360 px, also for a roll-up", async () => {
    const long = (word: string) => `${word}${"x".repeat(130)}`;
    const target = issue("target", 20, "Target item");
    Object.assign(target, {
      blocked: true, reason: long("reason"), stopHeadline: long("headline"), activity: long("activity"), labels: [long("label")],
      issueType: long("type"), issueFields: [{ name: "Field", value: long("value") }], todos: todosOf(todo("a", long("todo"))),
      parent: rel(5, long("parent")), dependencies: [rel(6, long("blocker"))],
      acceptanceCriteria: [criterion("AC-1", long("criterion"), { tests: [{ name: long("name"), file: `tests/${long("file")}.test.ts`, line: 3, description: long("description"), sourceUrl: null }] })],
      testPlan: { cases: [{ id: "T1", criterionId: "AC-1", kind: "behaviour", proves: long("proves") }, { id: "T2", criterionId: "AC-9", kind: "edge", proves: long("orphan") }], constraints: { mustNotTouch: [long("keep")], reuse: [long("reuse")], redLines: [long("line")] } },
      manualGates: [{ stageId: long("stage"), gateId: null, kind: "board", required: true, waiting: true, approvedBy: null, approvedAt: null }],
    });
    const rolled = issue("target", 20, "Target item");
    Object.assign(rolled, { children: [rel(7, long("child"))], testPlan: { cases: [{ id: "T1", criterionId: "AC-1", kind: "behaviour", proves: long("proves") }], constraints: { mustNotTouch: [long("keep")], reuse: [], redLines: [] } } });
    for (const subject of [target, rolled]) {
      const server = startDashboard({ dashboard: () => dashboard("r1", [subject]), revision: () => "r1" });
      try {
        browser = await chromium.launch({ headless: true });
        const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
        await signIn(page, server.port);
        await tapOpen(page, "target");
        await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));
        // Opening one section never closes another, so tapping the first closed heading until none is left opens them all.
        for (const closed of ["[data-summary-section]:not([open]) > summary", "details.criterion-evidence:not([open]) > summary"]) {
          const headings = page.locator(`dialog.issue-details[open] ${closed}`);
          for (let remaining = await headings.count(); remaining > 0; remaining -= 1) await headings.first().tap();
          expect(await headings.count()).toBe(0);
        }
        const widths = await page.evaluate(() => {
          const dialog = document.querySelector("dialog.issue-details[open]") as HTMLElement;
          const edges = [...dialog.querySelectorAll("[data-summary-section], [data-summary-section] > summary")].map((element) => element.getBoundingClientRect().right);
          return { document: document.documentElement.scrollWidth, dialog: dialog.scrollWidth, innerWidth: window.innerWidth, widest: Math.max(...edges) };
        });
        expect(widths.document).toBeLessThanOrEqual(widths.innerWidth);
        expect(widths.dialog).toBeLessThanOrEqual(widths.innerWidth);
        expect(widths.widest).toBeLessThanOrEqual(widths.innerWidth);
      } finally {
        server.stop(true);
        await browser?.close();
        browser = null;
      }
    }
  }, 60_000);

  test("a live update leaves the scroll position alone when nothing moved, so a scroll in progress finishes", async () => {
    const cards = Array.from({ length: 60 }, (_, index) => workingIssue(`card-${index}`, index + 2, `Card ${index}`));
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
      await page.locator('[data-phone-row="card-39"] .phone-row-title:text-is("Card 39 renamed")').waitFor();
      await page.waitForFunction((top) => Math.abs(window.scrollY - top) <= 2, destination, { timeout: 5_000 });

      expect(await page.evaluate(() => (window as unknown as { scrollWrites: number }).scrollWrites)).toBe(0);
      expect(Math.abs((await page.evaluate(() => window.scrollY)) - destination)).toBeLessThanOrEqual(2);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("a live update replaces only the cards that changed and keeps the rest of the page", async () => {
    const cards = Array.from({ length: 6 }, (_, index) => workingIssue(`card-${index}`, index + 2, `Card ${index}`));
    let revision = "revision-1";
    let currentDashboard = dashboard(revision, cards);
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      // The cards under the wide track; on a phone the same items are rows.
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await signIn(page, server.port);
      // Marks that only survive on nodes that are never replaced.
      await page.evaluate(() => {
        for (const selector of ["main.dashboard", '[data-issue-id="card-1"]', '[data-issue-id="card-3"]', '[data-issue-id="card-5"]']) {
          (document.querySelector(selector) as unknown as { untouched: boolean }).untouched = true;
        }
      });
      const changed = cards.map((card) => card.id === "card-3" ? { ...card, title: "Card 3 renamed" } : card);
      currentDashboard = dashboard("revision-2", [changed[0]!, changed[2]!, changed[1]!, ...changed.slice(3, 5), workingIssue("card-new", 90, "New card")]);
      revision = "revision-2";
      await page.locator('[data-issue-id="card-3"][data-item-title="Card 3 renamed"]').waitFor();

      const after = await page.evaluate(() => ({
        dashboardKept: (document.querySelector("main.dashboard") as unknown as { untouched?: boolean }).untouched === true,
        unchangedKept: (document.querySelector('[data-issue-id="card-1"]') as unknown as { untouched?: boolean }).untouched === true,
        removedGone: document.querySelector('[data-issue-id="card-5"]') === null,
        order: [...document.querySelectorAll('[data-station="stage:reader"] article.issue')].map((card) => card.getAttribute("data-issue-id")),
        titles: [...document.querySelectorAll('[data-station="stage:reader"] article.issue .work-title')].map((title) => title.textContent),
      }));
      expect(after).toEqual({
        dashboardKept: true, unchangedKept: true, removedGone: true,
        order: ["card-0", "card-2", "card-1", "card-3", "card-4", "card-new"],
        titles: ["Card 0", "Card 2", "Card 1", "Card 3 renamed", "Card 4", "New card"],
      });

      // A freshly loaded page is the same as the live-updated one.
      const live = await page.locator('[data-station="stage:reader"] .station-items').innerHTML();
      await page.reload();
      await page.locator('[data-issue-id="card-new"]').waitFor();
      expect(await page.locator('[data-station="stage:reader"] .station-items').innerHTML()).toBe(live);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("filters board cards in the browser, keeps filters through a live update, and collapses them on a phone", async () => {
    const alpha = {
      ...issue("alpha-card", 245, "Find the alpha item"), repository: "alpha", labels: ["backend"],
      issueType: "Feature", issueFields: [{ name: "Effort", value: "Large" }], searchActors: [{ type: "agent" as const, name: "Ada Lovelace", title: null }],
      acceptanceCriteria: [{ id: "private-criterion", text: "Private criterion text", approved: false, manual: false, baseSatisfiedReason: null, tests: [] }],
    };
    const beta = { ...issue("beta-card", 246, "Keep the beta item"), repository: "beta", working: true };
    const urgent = { ...issue("urgent-card", 252, "Answer the urgent item"), repository: "beta", needsAttention: true, tone: "danger" as const };
    const family = {
      ...issue("family-card", 249, "Running family"), repository: "alpha", working: true,
      children: [{ id: "family-done", repository: "alpha", number: 250, title: "Completed family child", url: null, satisfied: true, station: { index: 4, count: 4, name: "Done" } }],
    };
    const closed = [
      { ...issue("done-alpha", 247, "Find the completed alpha item"), repository: "alpha", state: "closed", tone: "success" as const },
      { ...issue("done-beta", 248, "Completed beta item"), repository: "beta", state: "closed", tone: "success" as const },
    ];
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
      const base = dashboard(revision, [alpha, beta, urgent, family, ...later]);
      return {
        ...base,
        revision,
        done: stage("done", "Done", closed.filter(matchesDone)),
        counts: { ...base.counts, attention: 1 },
        needsYou: [urgent],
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
      await chooseRepository(page, "alpha");
      await page.waitForFunction(() => location.search === "?repo=alpha");
      await initialDoneResponse;
      doneQueries.length = 0;
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-board-filters] a[href^="/repositories/"]').count()).toBe(0);

      await page.locator('[data-filter-clear]').click();
      // Typing searches finished items on the server once the reader pauses, not on every key.
      await page.locator('[data-filter-search]').fill("F");
      await page.locator('[data-filter-search]').fill("Fi");
      const firstDoneResponse = doneSearch((parameters) => parameters.get("q") === "Find");
      await page.locator('[data-filter-search]').fill("Find");
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      await firstDoneResponse;
      // Done's panel lists the finished items the search found.
      const doneAlpha = page.locator('#stage-info-done a[href="/issues/alpha/247"]');
      await doneAlpha.waitFor({ state: "attached" });
      expect(await page.locator('#stage-info-done a[href="/issues/beta/248"]').count()).toBe(0);
      const doneResponse = doneSearch((parameters) => parameters.get("q") === "#245");
      await page.locator('[data-filter-search]').fill("#245");
      await doneResponse;
      expect(doneQueries).toEqual(["Find", "#245"]);
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      // The track counts what the filters leave; it leaves out the running parent, which does not need the reader.
      expect(await page.locator('[data-board-line-count="stage:reader"]').first().textContent()).toBe("1 of 3");
      const summary = (text: string) => page.waitForFunction((expected) => document.querySelector("[data-filter-summary]")?.textContent?.includes(expected), text, { timeout: 5_000 });
      await summary("Showing 1 of 5 active board items");
      await openItem(page, "alpha-card");
      expect(new URL(page.url()).search).toBe("?q=%23245");
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => location.search === "");
      expect(await page.locator('[data-filter-search]').inputValue()).toBe("");
      // The redraw brings back what the filter left out.
      await page.locator('article.issue[data-issue-id="beta-card"]').waitFor({ timeout: 5_000 });

      await page.locator('[data-filter-search]').fill("BACKEND Feature Large Ada");
      await summary("Showing 1 of 5 active board items");
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      await page.locator('[data-filter-search]').fill("Private criterion");
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isHidden()).toBe(true);
      await summary("Showing 0 of 5 active board items");
      expect(await page.locator('.needs-you').isVisible()).toBe(true);
      expect(await page.locator("#needs-you-heading").textContent()).toBe("Needs you (1)");
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => location.search === "");

      // The same search again, after clearing it, asks the server again.
      const repeatedDoneResponse = doneSearch((parameters) => parameters.get("q") === "#245");
      await page.locator('[data-filter-search]').fill("#245");
      await repeatedDoneResponse;
      await page.locator('[data-filter-clear]').click();

      const running = page.locator('[data-state-filter="running"]');
      await running.focus();
      await running.press(" ");
      await page.waitForFunction(() => location.search === "?state=running");
      expect(await running.getAttribute("aria-pressed")).toBe("true");
      // The other states fade and leave the tab order; nothing moves.
      const faded = (selector: string) => isFaded(page, selector);
      await page.locator('article.issue[data-issue-id="beta-card"]').waitFor({ timeout: 5_000 });
      expect(await faded('article.issue[data-issue-id="beta-card"]')).toBe(false);
      expect(await faded('article.issue[data-issue-id="alpha-card"]')).toBe(true);
      expect(await page.locator('[data-filter-summary]').textContent()).toContain("Working");
      await armReplacement(page);
      revision = "filters-2";
      await waitForArmedReplacement(page, { id: "later-card", present: true });
      expect(await Promise.all(["alpha-card", "beta-card", "later-card"].map((id) => faded(`article.issue[data-issue-id="${id}"]`)))).toEqual([true, false, true]);

      // A search finds a parent in the Parents row.
      await page.locator('[data-filter-clear]').click();
      await page.locator('[data-filter-search]').fill("Running family");
      await page.locator('[data-parent-chip="family-card"]').waitFor({ timeout: 5_000 });
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);

      const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(phone, server.port);
      await openFold(phone, "filters");
      await expectStackedPhoneFilters(phone);
      await phone.locator('[data-repository-menu] > summary').click();
      expect(await phone.locator('.repository-menu-entry').filter({ hasText: "alpha" }).isVisible()).toBe(true);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("the repository menu names its choice and closes outside it and on Escape; choosing the chosen state again clears it", async () => {
    const server = startDashboard({
      dashboard: () => ({ ...dashboard("menu", [{ ...issue("alpha-card", 1, "Alpha"), repository: "alpha" }, { ...issue("beta-card", 2, "Beta"), repository: "beta" }]), repositories: [repository("alpha", 1), repository("beta", 2)] }),
      revision: () => "menu",
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const menu = page.locator("[data-repository-menu]");
      await chooseRepository(page, "alpha");
      await page.waitForFunction(() => location.search === "?repo=alpha");
      // Ticking a repository keeps the menu open; its label names the choice.
      expect(await menu.getAttribute("open")).toBe("");
      expect(await menu.locator("summary").textContent()).toBe("alpha");
      await page.locator(".state-counts").click({ position: { x: 1, y: 1 } });
      expect(await menu.getAttribute("open")).toBeNull();
      await menu.locator("summary").click();
      await page.keyboard.press("Escape");
      expect(await menu.getAttribute("open")).toBeNull();

      const waiting = page.locator('[data-state-filter="waiting"]');
      await waiting.click();
      await page.waitForFunction(() => location.search === "?repo=alpha&state=waiting");
      expect(await waiting.getAttribute("aria-pressed")).toBe("true");
      await waiting.click();
      await page.waitForFunction(() => location.search === "?repo=alpha");
      expect(await waiting.getAttribute("aria-pressed")).toBe("false");
      expect(await isFaded(page, 'article.issue[data-issue-id="alpha-card"]')).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("the Backlog panel lists every backlog item with its reorder controls in order, whatever the filters", async () => {
    const alpha = { ...issue("backlog-alpha", 401, "Alpha backlog item"), repository: "alpha" };
    const beta = { ...issue("backlog-beta", 402, "Beta backlog item"), repository: "beta" };
    const board = (selection: DashboardPageSelection) => ({
      ...dashboard("backlog-filters", []),
      backlog: [alpha, beta],
      repositories: [repository("alpha", 1), repository("beta", 2)],
      boardFilters: {
        repositories: selection.repositoryIds ?? [],
        q: selection.q ?? "",
        state: selection.state ?? null,
      },
    });
    const server = startDashboard({ dashboard: board, revision: () => "backlog-filters" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);

      const backlogOrder = () => page.locator('[data-backlog-list] > .backlog-row').evaluateAll((rows) => rows.map((row) => row.getAttribute("data-backlog-id")));
      const station = page.locator('[data-station="backlog"] .track-station-button');
      const betaUp = page.getByRole("button", { name: "Move #402 up" });

      // A search leaves one backlog item on the track, and the panel still holds the station's complete list.
      await page.locator('[data-filter-search]').fill("Alpha backlog");
      await page.waitForFunction(() => document.querySelector('[data-board-line-count="backlog"]')?.textContent === "1 of 2");
      await station.click();
      await betaUp.waitFor();
      expect(await backlogOrder()).toEqual(["backlog-alpha", "backlog-beta"]);
      expect(await betaUp.isEnabled()).toBe(true);
      expect(await page.getByRole("button", { name: "Move #401 up" }).isDisabled()).toBe(true);
      expect(await page.getByRole("button", { name: "Move #402 down" }).isDisabled()).toBe(true);
      await page.keyboard.press("Escape");
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => document.querySelector('[data-board-line-count="backlog"]')?.textContent === "2");
      await station.click();
      expect(await backlogOrder()).toEqual(["backlog-alpha", "backlog-beta"]);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("children stand at their own stations and their parent in the Parents row; a child's selection bar links its parent", async () => {
    const parentRelation = { id: "family", repository: "sample", number: 10, title: "Family parent", url: null, satisfied: false };
    const child = (id: string, number: number) => ({ ...issue(id, number, `Child ${number}`), parent: parentRelation, parentProgress: { done: 0, total: 2 } });
    const family = {
      ...issue("family", 10, "Family parent"),
      children: [
        { ...parentRelation, id: "child-a", number: 11, title: "Child 11", station: { index: 2, count: 5, name: "Reader" }, signal: "wait" as const },
        { ...parentRelation, id: "child-b", number: 12, title: "Child 12", station: { index: 3, count: 5, name: "After" }, signal: "wait" as const },
      ],
    };
    let revision = "revision-1";
    const build = (extra: IssueCardViewModel[] = []) => {
      const base = dashboard(revision, [family, child("child-a", 11), issue("stranger", 30, "Stranger"), ...extra], [issue("before-card", 1)]);
      return { ...base, stages: base.stages.map((column) => column.id === "after" ? stage("after", "After", [child("child-b", 12), issue("after-card", 99)]) : column) };
    };
    let currentDashboard = build();
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const state = () => page.evaluate(() => ({
        reader: [...document.querySelectorAll('[data-station="stage:reader"] article.issue')].map((card) => card.getAttribute("data-issue-id")),
        after: [...document.querySelectorAll('[data-station="stage:after"] article.issue')].map((card) => card.getAttribute("data-issue-id")),
        parents: [...document.querySelectorAll(".parents-row [data-parent-chip]")].map((chip) => chip.textContent),
        parentIsCard: document.querySelector('article.issue[data-issue-id="family"]') !== null,
      }));
      expect(await state()).toEqual({ reader: ["child-a", "stranger"], after: ["child-b", "after-card"], parents: ["10Family parent0/2"], parentIsCard: false });
      expect(await page.locator('.parents-row a[data-parent-chip="family"]').getAttribute("href")).toBe("/issues/sample/10");

      // Choosing a child names its parent, with how much of the family is done, as a link.
      await page.locator('article.issue[data-issue-id="child-a"] .card-open').click();
      const parent = page.locator("[data-selection-parent]");
      await parent.waitFor();
      expect(await parent.textContent()).toBe("#10 Family parent · 0 of 2 done");
      expect(await parent.getAttribute("href")).toBe("/issues/sample/10");
      // Choosing an item without a parent hides the link.
      await page.locator('article.issue[data-issue-id="stranger"] .card-open').click();
      expect(await parent.isHidden()).toBe(true);

      // A live update keeps the Parents row.
      revision = "revision-2";
      currentDashboard = { ...build([issue("newcomer", 40, "Newcomer")]), revision };
      await page.locator('article.issue[data-issue-id="newcomer"]').waitFor();
      expect((await state()).parents).toEqual(["10Family parent0/2"]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("choosing an item shows its selection bar and traces its chain through parents; choosing it again opens it, and Close or Escape clears", async () => {
    const relation = (id: string, number: number, extra: object = {}) => ({ id, repository: "sample", number, title: `Item ${number}`, url: null, satisfied: false, ...extra });
    const stuck = { ...issue("stuck", 50, "Stuck"), tone: "danger" as const, state: "blocked" };
    const partA = { ...issue("part-a", 11, "Part A"), parent: relation("family", 10), parentProgress: { done: 0, total: 2 }, dependencies: [relation("stuck", 50, { signal: "stop", state: "Blocked" })] };
    const partB = { ...issue("part-b", 12, "Part B"), parent: relation("family", 10), parentProgress: { done: 0, total: 2 } };
    const family = { ...issue("family", 10, "Family parent"), children: [
      relation("part-a", 11, { station: { index: 2, count: 5, name: "Reader" }, signal: "wait" }),
      relation("part-b", 12, { station: { index: 3, count: 5, name: "After" }, signal: "wait" }),
    ] };
    const waitsOnFamily = { ...issue("downstream", 60, "Waits on the family"), dependencies: [relation("family", 10)] };
    let revision = "revision-1";
    const build = (extra: IssueCardViewModel[] = []) => {
      const base = dashboard(revision, [family, partA, stuck, waitsOnFamily, issue("stranger", 30, "Stranger"), ...extra], [issue("before-card", 1)]);
      return { ...base, stages: base.stages.map((column) => column.id === "after" ? stage("after", "After", [partB]) : column) };
    };
    let currentDashboard = build();
    const server = startDashboard({ dashboard: () => currentDashboard, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const state = () => page.evaluate(() => ({
        roles: Object.fromEntries([...document.querySelectorAll("[data-trace-role]")].map((element) => [element.getAttribute("data-parent-chip") || element.getAttribute("data-issue-id"), element.getAttribute("data-trace-role")])),
        bar: (document.querySelector("[data-selection-bar]") as HTMLElement).hidden ? null : document.querySelector(".selection-text")?.textContent,
        chosen: [...document.querySelectorAll(".board .is-chosen")].map((card) => card.getAttribute("data-issue-id")),
        strangerOpacity: getComputedStyle(document.querySelector('article.issue[data-issue-id="stranger"]')!).opacity,
      }));
      const choose = (id: string) => page.locator(`article.issue[data-issue-id="${id}"] .card-open`).click();

      // Choosing the stuck item lights everything that waits on it, through the family it holds up; the rest fades.
      await choose("stuck");
      expect(await state()).toEqual({
        roles: { family: "down", "part-a": "down", stuck: "focus", downstream: "down" },
        bar: "#50StuckQueued", chosen: ["stuck"], strangerOpacity: "0.25",
      });
      // From the other end: the item waiting on the family is held up by the family, its parts, and the stuck item.
      await choose("downstream");
      expect((await state()).roles).toEqual({ family: "up", "part-a": "up", "part-b": "up", stuck: "up", downstream: "focus" });
      expect((await state()).bar).toBe("#60Waits on the familyBlocked by 10");

      // A live update keeps the choice.
      revision = "revision-2";
      currentDashboard = { ...build([issue("newcomer", 40, "Newcomer")]), revision };
      await page.locator('article.issue[data-issue-id="newcomer"]').waitFor();
      await page.waitForFunction(() => document.querySelector('[data-parent-chip="family"]')?.getAttribute("data-trace-role") === "up");
      expect((await state()).chosen).toEqual(["downstream"]);

      // Close clears it; so does Escape.
      await page.locator("[data-selection-close]").click();
      expect(await state()).toEqual({ roles: {}, bar: null, chosen: [], strangerOpacity: "1" });
      await choose("stuck");
      await page.keyboard.press("Escape");
      expect((await state()).roles).toEqual({});

      // By keyboard: Enter chooses the item, and Enter again opens its page.
      await page.locator('article.issue[data-issue-id="stranger"] .card-open').focus();
      await page.keyboard.press("Enter");
      expect((await state()).chosen).toEqual(["stranger"]);
      await page.keyboard.press("Enter");
      await page.waitForURL("**/issues/sample/30");
    } finally {
      server.stop(true);
    }
  }, 30_000);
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

  test("when the held answer completes the item's page refreshes in place", async () => {
    const { server, arrived, finish } = heldAnswer();
    try {
      const page = await sendAnswer(server.port!);
      await arrived;
      finish();
      await page.waitForFunction(() => !document.querySelector('[data-state-card="question"]'));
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
      await form.locator("[data-answer-free-text]").fill(" A custom answer ");
      await submit.click();
      await page.waitForFunction(() => document.querySelector("[data-answer-form] .answer-button")?.textContent === "Answered");
      expect(answers).toEqual(["keep_today", " A custom answer "]);

      await page.reload();
      await form.locator('[data-answer-choice][value="keep_today"]').check();
      await form.locator("[data-answer-free-text]").fill("A later custom answer");
      await submit.click();
      await page.waitForFunction(() => document.querySelector("[data-answer-form] .answer-button")?.textContent === "Answered");
      expect(answers).toEqual(["keep_today", " A custom answer ", "A later custom answer"]);

      await page.reload();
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
        await openFold(page, "filters");
        await page.locator(".needs-you-entry--question").waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await openQuestion(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.close();
      }
    } finally {
      server.stop(true);
    }
  }, 30_000);
  test("approving a manual gate shows that it is sending, then the open item refreshes in place", async () => {
    let finishApproval: (() => void) | undefined;
    let approvalArrived: () => void = () => {};
    const approvalRequested = new Promise<void>((resolve) => { approvalArrived = resolve; });
    let revision = "gate-1";
    let approved = false;
    let boardRequired = false;
    const build = () => {
      const card = issue("card-1", 3, "Card");
      card.manualGates = [{ stageId: "review", gateId: null, kind: "board", required: boardRequired, waiting: !approved, approvedBy: approved ? "operator" : null, approvedAt: approved ? "2026-10-17T00:00:00.000Z" : null }];
      return dashboard(revision, [card]);
    };
    const server = startDashboard({
      dashboard: build, revision: () => revision,
      approveManualGate: () => new Promise<void>((resolve) => { finishApproval = () => { approved = true; revision = "gate-2"; resolve(); }; approvalArrived(); }),
      setBoardApprovalRequirement: (required) => { boardRequired = required; revision = `gate-switch-${String(required)}`; },
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
      await signIn(page, server.port);
      await page.evaluate(() => { (document.querySelector("main.dashboard") as unknown as { untouched: boolean }).untouched = true; });
      await openItem(page, "card-1");
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open] .manual-gate-approve"));
      await page.locator("dialog.issue-details[open] .manual-gate-approve").click();
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open] .manual-gate-approve")?.textContent === "Approving…");
      expect(await page.locator("dialog.issue-details[open] .manual-gate-approve").isDisabled()).toBe(true);
      // The button says Approving… before the request reaches the server; finish it only once it arrived.
      await approvalRequested;
      finishApproval?.();
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]")?.textContent?.includes("Approved by operator"));
      // Patched in place: the page was not reloaded and the dialog stayed open.
      expect(await page.evaluate(() => (document.querySelector("main.dashboard") as unknown as { untouched?: boolean }).untouched === true)).toBe(true);
      expect(await page.locator("dialog.issue-details[open] .manual-gate-approve").count()).toBe(0);

      // The requirement is a switch: it moves at once and stays where the server put it.
      const toggle = page.locator("dialog.issue-details[open] .manual-gate-switch");
      expect(await toggle.getAttribute("aria-checked")).toBe("false");
      await toggle.click();
      expect(await toggle.getAttribute("aria-checked")).toBe("true");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open] input[name="required"]')?.getAttribute("value") === "false");
      expect(await page.locator("dialog.issue-details[open] .manual-gate-switch").getAttribute("aria-checked")).toBe("true");
      expect(await page.evaluate(() => (document.querySelector("main.dashboard") as unknown as { untouched?: boolean }).untouched === true)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      server.stop(true);
    }
  }, 30_000);
  test("keeps a newly opened item visible when a slow approval's change arrives", async () => {
    let revision = "approval-1";
    let approved = false;
    let commandDelay = 0;
    const build = () => {
      const approvedCard = { ...issue("approved", 3, approved ? "Approved item" : "Approval item"), state: approved ? "active" : "needs-input" };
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
      await openItem(page, "approved");
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open] .manual-gate-approve"));
      await page.locator("dialog.issue-details[open] .manual-gate-approve").click();
      await Promise.all([page.waitForURL("**/board"), page.keyboard.press("Escape")]);
      await openItem(page, "next");
      await page.waitForURL("**/issues/sample/4");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]')?.getAttribute('data-issue-id') === 'next');
      expect(await page.locator('article.issue[data-issue-id="approved"]').getAttribute("data-item-title")).toBe("Approval item");

      // The approval lands while the next item is open: its card changes behind the dialog.
      await page.locator('article.issue[data-issue-id="approved"][data-item-title="Approved item"]').waitFor({ state: "attached" });
      expect(await page.locator('dialog.issue-details[open]').getAttribute('data-issue-id')).toBe("next");
      expect(page.url()).toContain("/issues/sample/4");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("keeps a newly opened item visible when a slow board-approval switch's change arrives", async () => {
    let revision = "switch-1";
    let required = false;
    let commandDelay = 0;
    const build = () => {
      const switchCard = issue("switch", 3, required ? "Approval required" : "Approval optional");
      switchCard.manualGates = [{ stageId: "review", gateId: null, kind: "board", required, waiting: false, approvedBy: null, approvedAt: null }];
      return dashboard(revision, [switchCard, issue("next", 4, "Next item")]);
    };
    const server = startDashboard({
      dashboard: build, revision: () => revision, commandDelayMs: () => commandDelay,
      setBoardApprovalRequirement: (nextRequired) => { required = nextRequired; revision = "switch-2"; },
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await signIn(page, server.port);

      commandDelay = 1_000;
      await openItem(page, "switch");
      await page.waitForFunction(() => document.querySelector("dialog.issue-details[open] .manual-gate-switch"));
      await page.locator('dialog.issue-details[open] [data-summary-section="manual-gates"] > summary').click();
      await page.locator("dialog.issue-details[open] .manual-gate-switch").click();
      await Promise.all([page.waitForURL("**/board"), page.keyboard.press("Escape")]);
      await openItem(page, "next");
      await page.waitForURL("**/issues/sample/4");
      await page.waitForFunction(() => document.querySelector('dialog.issue-details[open]')?.getAttribute('data-issue-id') === 'next');
      expect(await page.locator('article.issue[data-issue-id="switch"]').getAttribute("data-item-title")).toBe("Approval optional");

      // The switch lands while the next item is open: its card changes behind the dialog.
      await page.locator('article.issue[data-issue-id="switch"][data-item-title="Approval required"]').waitFor({ state: "attached" });
      expect(await page.locator('dialog.issue-details[open]').getAttribute('data-issue-id')).toBe("next");
      expect(page.url()).toContain("/issues/sample/4");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("a station's name and count form one button that opens its panel by click and Enter on a desktop, and on a phone limits the list, with long names inside their station", async () => {
    const longStageName = "A configured stage name that remains available to assistive technology";
    const headerDashboard = {
      ...dashboard("stage-headers-1", [issue("implementation-card", 20, "Implementation card")]),
      stages: [
        stage("refinement-review", "Refinement Review", []),
        stage("work-breakdown", "Work Breakdown", []),
        stage("implementation", "Implementation", [issue("implementation-card", 20, "Implementation card")]),
        stage("configured", longStageName, []),
      ],
    };
    const server = startDashboard({ dashboard: () => headerDashboard, revision: () => "stage-headers-1" });
    try {
      browser = await chromium.launch({ headless: true });
      const desktop = await browser.newPage({ viewport: { width: 1024, height: 800 }, reducedMotion: "reduce" });
      await signIn(desktop, server.port);

      // Every name shows whole inside its station, and the stations stand side by side.
      const names = await desktop.evaluate(() => [...document.querySelectorAll<HTMLElement>(".track-station")].map((station) => {
        const name = station.querySelector<HTMLElement>(".track-name")!;
        const box = station.getBoundingClientRect();
        return { fits: name.scrollWidth <= name.clientWidth && name.getBoundingClientRect().right <= box.right + 1, left: box.left, right: box.right };
      }));
      expect(names.every((name) => name.fits)).toBe(true);
      for (let index = 0; index < names.length - 1; index += 1) expect(names[index]!.right).toBeLessThanOrEqual(names[index + 1]!.left + 1);
      expect(await desktop.getByRole("button", { name: longStageName, exact: true }).count()).toBe(1);

      const workBreakdown = desktop.locator('[data-station="stage:work-breakdown"] .track-station-button');
      await workBreakdown.click();
      await desktop.waitForFunction(() => document.querySelector("#stage-info-stage-work-breakdown")?.hasAttribute("open"));
      expect(await desktop.getByRole("heading", { name: "Work Breakdown" }).count()).toBe(1);
      await desktop.locator("#stage-info-stage-work-breakdown .stage-dialog-close").click();
      await workBreakdown.focus();
      await desktop.keyboard.press("Enter");
      await desktop.waitForFunction(() => document.querySelector("#stage-info-stage-work-breakdown")?.hasAttribute("open"));

      const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(phone, server.port);
      expect(await phone.locator(".snake-button").count()).toBe(6);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      // A long name stays inside its station and its row, at most two lines; the button's name holds it whole.
      const longName = await phone.locator(".snake-name", { hasText: "A configured stage name" }).evaluate((name) => {
        const station = name.closest(".snake-station")!.getBoundingClientRect();
        const row = name.closest(".snake-row")!.getBoundingClientRect();
        const box = name.getBoundingClientRect();
        return { inside: box.left >= station.left - 1 && box.right <= station.right + 1 && box.bottom <= row.bottom + 1, lines: Math.round(box.height / parseFloat(getComputedStyle(name).lineHeight)) };
      });
      expect(longName).toEqual({ inside: true, lines: 2 });
      expect(await phone.getByRole("button", { name: `${longStageName}, 0 items`, exact: true }).count()).toBe(1);
      const implementation = phone.locator('[data-phone-station="stage:implementation"]');
      await implementation.focus();
      await phone.keyboard.press("Enter");
      expect(await implementation.getAttribute("aria-pressed")).toBe("true");
      expect(await phone.locator(".phone-row-title:visible").allTextContents()).toEqual(["Implementation card"]);
      await phone.keyboard.press("Enter");
      expect(await implementation.getAttribute("aria-pressed")).toBe("false");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("the track fills a wide screen and a station opens its dialog; on a phone it runs in rows of four within the width", async () => {
    const many = Array.from({ length: 12 }, (_, index) => stage(`stage:s${index}`, `Station ${index}`, [issue(`card-${index}`, index + 10)]));
    const server = startDashboard({ dashboard: () => ({ ...dashboard("revision-1", []), stages: many }), revision: () => "revision-1" });
    try {
      browser = await chromium.launch({ headless: true });
      const measure = (page: Awaited<ReturnType<Browser["newPage"]>>) => page.evaluate(() => {
        const track = document.querySelector<HTMLElement>(".track")!;
        return {
          page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          trackOverflow: track.scrollWidth - track.clientWidth,
          narrowest: Math.min(...[...document.querySelectorAll(".track-station:not(.track-station--empty)")].map((station) => station.getBoundingClientRect().width)),
        };
      });
      const desktop = await browser.newPage({ viewport: { width: 1400, height: 900 }, reducedMotion: "reduce" });
      await signIn(desktop, server.port);
      expect(await measure(desktop)).toMatchObject({ page: 0, trackOverflow: 0 });
      await desktop.locator('.track-station[data-station="stage:s3"] .track-station-button').click();
      await desktop.locator("dialog#stage-info-stage-s3[open]").waitFor();

      const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(phone, server.port);
      const snake = await phone.evaluate(() => ({
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        rows: [...document.querySelectorAll(".snake-row")].map((row) => ({ stations: row.querySelectorAll(".snake-station").length, height: row.getBoundingClientRect().height })),
        outside: [...document.querySelectorAll(".snake-station")].filter((station) => { const box = station.getBoundingClientRect(); return box.left < 0 || box.right > window.innerWidth; }).length,
      }));
      // Backlog, twelve stations and Done: rows of four, each with items so each 82 px high.
      expect(snake.page).toBe(0);
      expect(snake.rows).toEqual([4, 4, 4, 2].map((stations) => ({ stations, height: 82 })));
      expect(snake.outside).toBe(0);
    } finally {
      server.stop(true);
    }
  }, 30_000);
  const sectionState = (page: Awaited<ReturnType<Browser["newPage"]>>, name: string) => page.evaluate((section) => ({
    expanded: document.querySelector(`[data-fold-toggle="${section}"]`)?.getAttribute("aria-expanded"),
    controls: document.getElementById(document.querySelector(`[data-fold-toggle="${section}"]`)?.getAttribute("aria-controls") ?? "")?.classList.contains("fold-body"),
    label: document.querySelector(`[data-fold-toggle="${section}"]`)?.textContent?.replace(/\s+/g, " ").trim(),
  }), name);

  test("the Board stacks the state counts and filters, the Needs you cards and the track from Backlog to Done, and the cards' area shrinks when nothing needs the reader", async () => {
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
      const tops = await page.evaluate(() => ["[data-board-filters]", "[data-needs-you]", ".track"].map((selector) => document.querySelector(selector)!.getBoundingClientRect().top));
      expect(tops).toEqual([...tops].sort((a, b) => a - b));
      expect(new Set(tops).size).toBe(3);
      // The line starts at Backlog and ends at Done: nothing is drawn before the first station or after the last.
      const halves = await page.evaluate(() => [...document.querySelectorAll(".track-rail")].map((rail) => [getComputedStyle(rail, "::before").display, getComputedStyle(rail, "::after").display]));
      expect(halves[0]![0]).toBe("none");
      expect(halves.at(-1)![1]).toBe("none");
      expect(halves.slice(1, -1).flat()).not.toContain("none");
      const height = () => page.locator("[data-needs-you]").evaluate((area) => area.getBoundingClientRect().height);
      expect(await page.locator(".needs-you-empty").textContent()).toBe("Nothing needs you");
      expect(await height()).toBe(56);

      // Something starts needing the reader: its card stands above its station, joined to the station's dot.
      questions = [sampleQuestion("q-1")];
      revision = "one";
      await page.locator(".needs-you-entry--question").waitFor();
      expect(await height()).toBe(204);
      const place = await page.evaluate(() => {
        const card = document.querySelector<HTMLElement>("[data-needs-you-station]")!;
        const station = card.dataset.needsYouStation!;
        const dot = document.querySelector(`[data-station="${station}"] .track-dot`)!.getBoundingClientRect();
        const area = document.querySelector("[data-needs-you]")!.getBoundingClientRect();
        const line = document.querySelector(`[data-needs-you-line="${station}"]`)!;
        const bounds = card.getBoundingClientRect();
        return {
          card: bounds.left + bounds.width / 2, dot: dot.left + dot.width / 2,
          lineEnd: Number(line.getAttribute("x2")) + area.left, lineStart: Number(line.getAttribute("x1")) + area.left,
          lineTop: Number(line.getAttribute("y1")) + area.top, cardBottom: bounds.bottom,
        };
      });
      expect(Math.abs(place.card - place.dot)).toBeLessThan(1);
      expect(Math.abs(place.lineEnd - place.dot)).toBeLessThan(1);
      expect(Math.abs(place.lineStart - place.card)).toBeLessThan(1);
      expect(Math.abs(place.lineTop - place.cardBottom)).toBeLessThan(1);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("Needs you cards at several stations stand apart inside the track, and a card pages through its station's items across a redraw", async () => {
    let revision = "cards-1";
    const stopped = (id: string, number: number) => ({ ...issue(id, number, `Stopped ${number}`), state: "blocked", blocked: true, needsAttention: true, retryable: true, tone: "danger" as const });
    const build = () => {
      const model = dashboard(revision, [stopped("reader-a", 5), stopped("reader-b", 6)], [stopped("before-a", 2)]);
      const after = { ...model.stages[2]!, issues: [{ ...stopped("after-a", 9), title: revision === "cards-1" ? "Stopped 9" : "Stopped 9, renamed" }] };
      const stages = [model.stages[0]!, model.stages[1]!, after];
      return { ...model, stages, needsYou: stages.flatMap((stage) => stage.issues) };
    };
    const server = startDashboard({ dashboard: build, revision: () => revision });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await page.locator(".needs-you-card").nth(2).waitFor();
      const boxes = await page.evaluate(() => {
        const track = document.querySelector(".board .track")!.getBoundingClientRect();
        const dotTop = Math.min(...[...document.querySelectorAll(".track-dot")].map((dot) => dot.getBoundingClientRect().top));
        return { track: { left: track.left, right: track.right }, dotTop, cards: [...document.querySelectorAll(".needs-you-card")].map((card) => { const box = card.getBoundingClientRect(); return { left: box.left, right: box.right, bottom: box.bottom }; }) };
      });
      expect(boxes.cards).toHaveLength(3);
      boxes.cards.forEach((card, index) => {
        expect(card.left).toBeGreaterThanOrEqual(boxes.track.left - 0.5);
        expect(card.right).toBeLessThanOrEqual(boxes.track.right + 0.5);
        if (index > 0) expect(card.left).toBeGreaterThan(boxes.cards[index - 1]!.right);
        expect(card.bottom).toBeLessThanOrEqual(boxes.dotTop);
      });

      const reader = page.locator('[data-needs-you-station="stage:reader"]');
      // A card draws one of its station's items; the others wait behind the pager.
      expect(await reader.locator("[data-needs-you-entry]").count()).toBe(2);
      expect(await reader.locator("[data-needs-you-entry]:visible").count()).toBe(1);
      const shown = () => reader.locator("[data-needs-you-entry]:not([hidden]) .needs-you-title").textContent();
      expect(await shown()).toBe("Stopped 5");
      await reader.locator("[data-needs-you-entry]:not([hidden]) [data-needs-you-pager]").click();
      expect(await shown()).toBe("Stopped 6");
      // A live update redraws the board; the card keeps the item the reader paged to.
      revision = "cards-2";
      await page.locator('.needs-you-title:text-is("Stopped 9, renamed")').waitFor();
      expect(await shown()).toBe("Stopped 6");
      await reader.locator("[data-needs-you-entry]:not([hidden]) [data-needs-you-pager]").click();
      expect(await shown()).toBe("Stopped 5");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("on a phone the board is the track in rows, the counts as tabs and the listed state's rows, and a chosen station limits the list across a redraw", async () => {
    let revision = "phone-1";
    const server = startDashboard({
      dashboard: () => dashboard(revision, [issue("reader-a", 5, "Reader A"), issue("reader-b", 6, revision === "phone-1" ? "Reader B" : "Reader B, renamed")]),
      revision: () => revision,
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);
      expect(await page.locator(".phone-track").isVisible()).toBe(true);
      expect(await page.locator(".board .track").isVisible()).toBe(false);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const smallest = await page.locator(".snake-button").evaluateAll((buttons) => Math.min(...buttons.map((button) => button.getBoundingClientRect().height)));
      expect(smallest).toBeGreaterThanOrEqual(44);
      // Nothing needs the reader, so the first state with items is the one listed.
      expect(await page.locator("[data-phone-chosen]").getAttribute("data-state-filter")).toBe("waiting");
      expect(await page.locator("[data-needs-you]").isVisible()).toBe(false);
      const titles = () => page.locator(".phone-row-title:visible").allTextContents();
      expect(await titles()).toEqual(["before-card", "Reader A", "Reader B", "after-card"]);

      const reader = page.locator('[data-phone-station="stage:reader"]');
      await reader.click();
      expect(await reader.getAttribute("aria-pressed")).toBe("true");
      expect(await titles()).toEqual(["Reader A", "Reader B"]);
      // A live update redraws the board; the chosen station still limits the list.
      revision = "phone-2";
      await page.locator('.phone-row-title:text-is("Reader B, renamed")').waitFor();
      expect(await titles()).toEqual(["Reader A", "Reader B, renamed"]);
      await reader.click();
      expect(await titles()).toEqual(["before-card", "Reader A", "Reader B, renamed", "after-card"]);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("on a phone a chosen station lists every item it holds, each Needs you item as its own card, until Show all or a tab clears it", async () => {
    const stop = (id: string, number: number, title: string): IssueCardViewModel => ({ ...issue(id, number, title), state: "blocked", blocked: true, needsAttention: true, tone: "danger", reason: "Failed", stopHeadline: "Failed" });
    const stops = [stop("stop-1", 40, "Stop one"), stop("stop-2", 41, "Stop two")];
    const server = startDashboard({
      dashboard: () => ({
        ...dashboard("station-1", [...stops, workingIssue("work-1", 42, "Worked on"), issue("wait-1", 43, "Waits")]),
        needsYou: stops,
        done: stage("done", "Done", [{ ...issue("done-1", 44, "Finished"), state: "done" as const }]),
      }),
      revision: () => "station-1",
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const titles = () => page.locator(".phone-row-title:visible").allTextContents();
      const cards = () => page.locator(".needs-you-title:visible").allTextContents();
      // The reader needs to act, so Needs you is listed: one card for the station, its second item behind the pager.
      await page.locator("[data-needs-you-entry]:visible").first().waitFor();
      expect(await cards()).toEqual(["Stop one"]);
      expect(await titles()).toEqual([]);

      await page.locator('[data-phone-station="stage:reader"]').tap();
      expect(await page.locator("[data-phone-station-title]").textContent()).toBe("Reader · 4 items");
      expect(await cards()).toEqual(["Stop one", "Stop two"]);
      expect(await page.locator(".needs-you-pager:visible").count()).toBe(0);
      expect(await page.locator(".phone-group-head:visible").allTextContents()).toEqual(["Working", "Waiting"]);
      expect(await titles()).toEqual(["Worked on", "Waits"]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      await page.locator("[data-phone-station-clear]").tap();
      expect(await page.locator("[data-phone-station-head]").isVisible()).toBe(false);
      expect(await cards()).toEqual(["Stop one"]);
      expect(await titles()).toEqual([]);

      // Done lists the finished items the board has loaded.
      await page.locator('[data-phone-station="done"]').tap();
      expect(await cards()).toEqual([]);
      expect(await titles()).toEqual(["Finished"]);

      // A tab lists its state again, for every station.
      await page.locator('[data-phone-station="stage:reader"]').tap();
      await page.locator('[data-state-filter="waiting"]').tap();
      await page.locator('[data-phone-list="waiting"]').waitFor({ state: "attached" });
      expect(await page.locator('[data-phone-station="stage:reader"]').getAttribute("aria-pressed")).toBe("false");
      expect(await titles()).toEqual(["before-card", "Waits", "after-card"]);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("a live change that moves an item sends a dot along the phone's track, round the turn, and bumps the counts; nothing moves under reduced motion", async () => {
    let revision = "motion-1";
    const mover = issue("mover", 50, "Mover");
    const server = startDashboard({
      dashboard: () => revision === "motion-1"
        ? dashboard(revision, [mover])
        : { ...dashboard(revision, []), done: stage("done", "Done", [{ ...mover, state: "done" as const }]) },
      revision: () => revision,
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "no-preference" });
      const still = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await signIn(still, server.port);
      // Backlog, Before, Reader and After in the first row; Done alone in the second, under After.
      const centre = (id: string) => page.locator(`[data-phone-station="${id}"] .snake-dot`).evaluate((dot) => {
        const track = dot.closest(".phone-track")!.getBoundingClientRect();
        const box = dot.getBoundingClientRect();
        return `translate(${Math.round((box.left + box.width / 2 - track.left) * 10) / 10}px, ${Math.round((box.top + box.height / 2 - track.top) * 10) / 10}px)`;
      });
      const from = await centre("stage:reader");
      const to = await centre("done");
      const readerCount = page.locator('[data-phone-station="stage:reader"] .snake-dot');
      expect(await page.locator(".track-traveller").count()).toBe(0);

      revision = "motion-2";
      const traveller = page.locator(".phone-track .track-traveller");
      await traveller.waitFor({ state: "attached" });
      const path: string[] = await traveller.evaluate((element) => {
        const effect = element.getAnimations()[0]?.effect;
        return effect instanceof KeyframeEffect ? effect.getKeyframes().map((frame) => String(frame.transform)) : [];
      });
      expect(path[0]).toBe(from);
      expect(path.at(-1)).toBe(to);
      // Round the turn on the right: beyond After's centre on the way down.
      const after = Number((await centre("stage:after")).match(/translate\(([\d.]+)px/)![1]);
      expect(Math.max(...path.map((frame) => Number(frame.match(/translate\(([\d.]+)px/)![1])))).toBeGreaterThan(after + 20);
      expect(await readerCount.evaluate((dot) => dot.getAnimations().length)).toBe(1);
      expect(await page.locator('[data-state-count="waiting"]').evaluate((count) => count.getAnimations().length)).toBe(1);
      // When it arrives it is gone.
      await traveller.evaluate((element) => element.getAnimations()[0]!.finish());
      await page.waitForFunction(() => document.querySelector(".track-traveller") === null);

      await still.locator('[data-phone-station="done"] .snake-dot:text-is("1")').waitFor();
      expect(await still.locator(".track-traveller").count()).toBe(0);
      expect(await still.locator('[data-state-count="waiting"]').evaluate((count) => count.getAnimations().length)).toBe(0);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("on a phone dashes move into a station while a run works there, and a station that needs the reader breathes, both only without reduced motion", async () => {
    const asked = { ...issue("asked", 52, "Asked"), state: "blocked" as const, blocked: true, needsAttention: true, tone: "danger" as const, reason: "Failed", stopHeadline: "Failed" };
    const server = startDashboard({
      dashboard: () => ({ ...dashboard("belts", [workingIssue("worked", 51, "Worked on")], [asked]), needsYou: [asked] }),
      revision: () => "belts",
    });
    try {
      browser = await chromium.launch({ headless: true });
      for (const motion of ["no-preference", "reduce"] as const) {
        const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: motion });
        await signIn(page, server.port);
        const drawn = await page.evaluate(() => {
          const station = (id: string) => document.querySelector(`[data-phone-station="${id}"]`)!.closest("li")!;
          return {
            into: getComputedStyle(station("stage:reader"), "::before").animationName,
            from: getComputedStyle(station("stage:before"), "::after").animationName,
            breathing: getComputedStyle(station("stage:before").querySelector(".snake-dot")!).animationName,
          };
        });
        expect(drawn).toEqual(motion === "reduce"
          ? { into: "none", from: "none", breathing: "none" }
          : { into: "track-belt", from: "track-belt", breathing: "needs-you-breathe" });
        await page.close();
      }
      const wide = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "no-preference" });
      await signIn(wide, server.port);
      expect(await wide.locator('[data-station="stage:before"] .track-dot').evaluate((dot) => getComputedStyle(dot).animationName)).toBe("needs-you-breathe");
      expect(await wide.locator('[data-station="stage:reader"] .track-dot').evaluate((dot) => getComputedStyle(dot).animationName)).toBe("none");
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("on a phone the filters fold behind the search button, keep filtering while folded and keep the choice; a wide screen always shows them", async () => {
    let revision = "filters";
    let otherTitle = "Other";
    const server = startDashboard({
      dashboard: () => dashboard(revision, [issue("card-1", 3, "Card"), issue("card-2", 4, otherTitle)]),
      revision: () => revision,
    });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      // A wide screen shows the filters and no search button.
      expect(await sectionState(page, "filters")).toEqual({ expanded: "true", controls: true, label: "" });
      expect(await page.locator('[data-fold-toggle="filters"]').isVisible()).toBe(false);
      expect(await page.locator("[data-filter-search]").isVisible()).toBe(true);
      await page.close();

      for (const colorScheme of ["light", "dark"] as const) {
        const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme, reducedMotion: "reduce" });
        await signIn(phone, server.port);
        expect((await sectionState(phone, "filters")).expanded).toBe("false");
        expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await phone.locator('[data-fold-toggle="filters"]').click();
        expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await phone.close();
      }

      const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(phone, server.port);
      await openFold(phone, "filters");
      await phone.locator("[data-filter-search]").fill("Other");
      await phone.waitForFunction(() => location.search.includes("q=Other"));
      await phone.locator('[data-fold-toggle="filters"]').click();
      expect((await sectionState(phone, "filters")).expanded).toBe("false");
      // Folded, the header says what is active and the board stays filtered.
      expect(await phone.locator("[data-sticky-filter-summary]").textContent()).toBe("Filters: “Other”");
      expect(await phone.locator('article.issue[data-issue-id="card-1"]').count()).toBe(0);
      expect(await phone.locator('article.issue[data-issue-id="card-2"]').evaluate((card) => card.hasAttribute("hidden"))).toBe(false);
      await phone.reload();
      await phone.locator("main.dashboard").waitFor();
      expect((await sectionState(phone, "filters")).expanded).toBe("false");
      // A live redraw keeps the folded choice, and the unfolded one.
      otherTitle = "Other redrawn";
      revision = "filters-2";
      await phone.waitForFunction(() => document.querySelector('article.issue[data-issue-id="card-2"]')?.getAttribute("data-item-title")?.includes("Other redrawn"));
      expect((await sectionState(phone, "filters")).expanded).toBe("false");
      await phone.locator('[data-fold-toggle="filters"]').click();
      otherTitle = "Other redrawn again";
      revision = "filters-3";
      await phone.waitForFunction(() => document.querySelector('article.issue[data-issue-id="card-2"]')?.getAttribute("data-item-title")?.includes("redrawn again"));
      expect((await sectionState(phone, "filters")).expanded).toBe("true");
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

  test("Full result opens a separate view with the full reason, and closing it leaves the state card unchanged", async () => {
    const item = stopped("CI failed; fix the check.");
    const server = startDashboard({ dashboard: () => withNeedsYou(item), revision: () => "stop-summary" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 900, height: 800 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      await page.locator('[data-needs-you] a[href="/issues/sample/30"]').click();
      await page.waitForURL("**/issues/sample/30");
      const box = page.locator("dialog.issue-details[open] [data-state-card]");
      await box.waitFor();
      const before = await box.innerText();
      expect(before).toContain("CI failed; fix the check.");
      expect(before).not.toContain("First failure");

      await box.getByRole("button", { name: "Full result" }).click();
      const full = page.locator("dialog.full-result[open]");
      await full.waitFor();
      expect(await full.evaluate((element) => element.closest("[data-state-card]") === null)).toBe(true);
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
      await page.locator("[data-needs-you] .needs-you-entry").waitFor();
      expect(await fits()).toBe(true);
      expect(await page.locator("[data-needs-you]").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.locator('[data-needs-you] a[href="/issues/sample/30"]').click();
      const box = page.locator("dialog.issue-details[open] [data-state-card]");
      await box.waitFor();
      expect(await fits()).toBe(true);
      expect(await box.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await box.getByRole("button", { name: "Full result" }).click();
      const full = page.locator("dialog.full-result[open]");
      await full.waitFor();
      expect(await full.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect(await fits()).toBe(true);
    } finally {
      server.stop(true);
    }
  }

  test("the state card and the Needs you list cause no horizontal scrolling at 360 px in the light theme", async () => {
    await expectNoSidewaysScroll("light");
  }, 30_000);

  test("the state card and the Needs you list cause no horizontal scrolling at 360 px in the dark theme", async () => {
    await expectNoSidewaysScroll("dark");
  }, 30_000);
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

        await page.locator(".setup-menu > summary").click();
        await page.locator("[data-server-status] summary").click();
        await page.locator(".worker-host").waitFor();
        expect(await page.locator(".worker-list").getByText("Reported", { exact: false }).count()).toBe(1);
        expect(await fits()).toBe(true);

        await Promise.all([page.waitForURL(`**/workers/${NAME}`), page.locator(`.worker-list a[href="/workers/${NAME}"]`).click()]);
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

  test("the System panel and the worker's page stay within the screen and keep their colours in the light theme", () => checkScheme("light"), 60_000);
  test("the System panel and the worker's page stay within the screen and keep their colours in the dark theme", () => checkScheme("dark"), 60_000);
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

  test("Approve on the Needs you card keeps the board page, opens no dialog, reads Sending… and the card leaves through the live update", async () => {
    const server = world();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await mark(page);
      const row = page.locator(".needs-you-entry--approval");
      const button = row.locator("button.needs-you-main");
      expect(await button.textContent()).toBe("Approve");
      let release: () => void = () => {};
      server.state.approve = () => new Promise<void>((resolve) => { release = () => { server.state.approved = true; server.state.revision = "approval-2"; resolve(); }; });
      await button.click();
      await page.waitForFunction(() => document.querySelector(".needs-you-entry--approval button.needs-you-main")?.textContent === "Sending…");
      expect(await button.isDisabled()).toBe(true);
      release();
      await page.waitForFunction(() => document.querySelectorAll(".needs-you-entry--approval").length === 0);
      expect(server.state.calls).toBe(1);
      expect(new URL(page.url()).pathname).toBe("/board");
      expect(await page.locator("dialog.issue-details[open]").count()).toBe(0);
      await page.waitForFunction(() => document.querySelector(".needs-you-empty")?.textContent === "Nothing needs you");
      expect(await untouched(page)).toBe(true);
    } finally { server.stop(true); }
  }, 30_000);

  test("the card also leaves when the approval is recorded elsewhere, and the banner leaves the open item page", async () => {
    const server = world();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await page.locator('[data-needs-you] a[href="/issues/sample/3"]').click();
      await page.locator("dialog.issue-details[open] [data-approval-banner]").waitFor();
      await mark(page);
      server.state.approved = true;
      server.state.revision = "approval-elsewhere";
      await page.waitForFunction(() => document.querySelectorAll("dialog.issue-details[open] [data-approval-banner]").length === 0);
      expect(await page.locator("dialog.issue-details[open] .approval-approve").count()).toBe(0);
      expect(await page.locator("dialog.issue-details[open]").count()).toBe(1);
      await page.waitForFunction(() => document.querySelectorAll(".needs-you-entry--approval").length === 0);
      expect(await untouched(page)).toBe(true);
    } finally { server.stop(true); }
  }, 30_000);

  test("Approve in the banner removes the banner and keeps the dialog open", async () => {
    const server = world();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await page.locator('[data-needs-you] a[href="/issues/sample/3"]').click();
      await page.locator("dialog.issue-details[open] [data-approval-banner] .approval-approve").waitFor();
      await mark(page);
      await page.locator("dialog.issue-details[open] [data-approval-banner] .approval-approve").click();
      await page.waitForFunction(() => document.querySelectorAll("dialog.issue-details[open] [data-approval-banner]").length === 0);
      expect(await page.locator("dialog.issue-details[open] .approval-approve").count()).toBe(0);
      expect(await page.locator("dialog.issue-details[open]").count()).toBe(1);
      expect(await untouched(page)).toBe(true);
    } finally { server.stop(true); }
  }, 30_000);

  test("a refused approval shows the plain message in the card and in the banner and the button is usable again", async () => {
    const server = world();
    server.state.approve = async () => { throw new Error(MESSAGE); };
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      const row = page.locator(".needs-you-entry--approval");
      await row.locator("button.needs-you-main").click();
      await page.waitForFunction((text) => document.querySelector(".needs-you-entry--approval [data-needs-you-error]")?.textContent?.includes(text), MESSAGE);
      expect(await row.locator("button.needs-you-main").isEnabled()).toBe(true);
      expect(await row.locator("button.needs-you-main").textContent()).toBe("Approve");

      await page.locator('[data-needs-you] a[href="/issues/sample/3"]').click();
      const banner = page.locator("dialog.issue-details[open] [data-approval-banner]");
      await banner.locator(".approval-approve").click();
      await page.waitForFunction((text) => document.querySelector("dialog.issue-details[open] [data-approval-banner] [role=status]")?.textContent?.includes(text), MESSAGE);
      expect(await banner.locator(".approval-approve").isEnabled()).toBe(true);
      expect(await banner.locator(".approval-approve").textContent()).toBe("Approve");
    } finally { server.stop(true); }
  }, 30_000);

  test("at 1280x800 the banner's Approve button is inside the viewport without scrolling", async () => {
    const server = world();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await page.goto(`http://127.0.0.1:${server.port}/issues/sample/3`);
      const button = page.locator("dialog.issue-details[open] [data-approval-banner] .approval-approve");
      await button.waitFor();
      const box = (await button.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(800);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await page.evaluate(() => document.querySelector("dialog.issue-details[open]")!.scrollTop)).toBe(0);
    } finally { server.stop(true); }
  }, 30_000);

  test("at 360x740 the Approve button is inside the viewport and nothing overflows horizontally", async () => {
    const server = world({ paths: [LONG("a"), LONG("b"), LONG("c")], stageName: "A review stage with a deliberately long configured name" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
      await signIn(page, server.port);
      await page.goto(`http://127.0.0.1:${server.port}/issues/sample/3`);
      const button = page.locator("dialog.issue-details[open] [data-approval-banner] .approval-approve");
      await button.waitFor();
      const box = (await button.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(740);
      expect(box.x + box.width).toBeLessThanOrEqual(360);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await page.evaluate(() => document.querySelector("dialog.issue-details[open]")!.scrollTop)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await page.evaluate(() => { const banner = document.querySelector("dialog.issue-details[open] [data-approval-banner]")!; return banner.scrollWidth <= banner.clientWidth; })).toBe(true);
    } finally { server.stop(true); }
  }, 30_000);

  test("the Needs you filter keeps the approval card bright and fades the plain waiting chip", async () => {
    const server = world();
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await signIn(page, server.port);
      await page.goto(`http://127.0.0.1:${server.port}/board?state=needs-you`);
      await page.locator("main.dashboard").waitFor();
      await page.waitForFunction(() => document.querySelector('article.issue[data-issue-id="plain"]')?.closest("[data-faded]") != null);
      // The approval needs the reader, so it is in Needs you and not under the track, and nothing fades it.
      const approval = page.locator('[data-needs-you] .needs-you-entry:has(a[href="/issues/sample/3"])');
      expect(await approval.evaluate((row) => row.closest("[data-faded]") === null)).toBe(true);
      expect(await approval.isVisible()).toBe(true);
      expect(await page.locator('.board article.issue[data-issue-id="approval"]').count()).toBe(0);
    } finally { server.stop(true); }
  }, 30_000);
});
