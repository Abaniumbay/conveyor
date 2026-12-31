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

/** Opens a Board section that starts folded (Needs you and the filters do on a phone). */
async function openFold(page: Awaited<ReturnType<Browser["newPage"]>>, name: "needs-you" | "filters") {
  const toggle = page.locator(`[data-fold-toggle="${name}"]`);
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await page.waitForFunction((section) => document.querySelector(`[data-fold-toggle="${section}"]`)?.getAttribute("aria-expanded") === "true", name);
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

  test("pauses a running item from its card and its inspector through the CSRF-checked endpoint", async () => {
    const running = { ...issue("running-1", 61, "A running item"), pausable: true };
    const server = startDashboard({ dashboard: () => dashboard("pausable", [running]), revision: () => "pausable" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: "reduce" });
      await signIn(page, server.port);
      const card = page.locator("[data-pause-card]");
      await card.waitFor();
      const request = page.waitForRequest((candidate) => candidate.url().endsWith("/api/issues/running-1/pause"));
      const response = page.waitForResponse((candidate) => candidate.url().endsWith("/api/issues/running-1/pause"));
      await card.click();
      expect((await request).method()).toBe("POST");
      expect((await response).status()).toBe(202);
      await page.waitForFunction(() => document.querySelector("[data-pause-card]")?.textContent === "Item paused");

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

  const criterion = (id: string, text: string, extra: Partial<IssueCardViewModel["acceptanceCriteria"][number]> = {}) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
  const sectionIn = (page: Awaited<ReturnType<Browser["newPage"]>>, key: string) => page.locator(`dialog.issue-details[open] [data-summary-section="${key}"]`);
  const openNow = (page: Awaited<ReturnType<Browser["newPage"]>>, key: string) => sectionIn(page, key).evaluate((element) => (element as HTMLDetailsElement).open);
  async function openTarget(page: Awaited<ReturnType<Browser["newPage"]>>, port: number | undefined) {
    await signIn(page, port);
    await page.locator('article.issue[data-issue-id="target"] .card-open').click();
    await page.waitForFunction(() => document.querySelector("dialog.issue-details[open]"));
  }
  const todo = (id: string, text: string, status: "done" | "pending" = "pending") => ({ id, text, status });
  const todosOf = (...items: ReturnType<typeof todo>[]) => ({ finished: items.filter((item) => item.status === "done").length, skipped: 0, total: items.length, percent: Math.floor((100 * items.filter((item) => item.status === "done").length) / items.length), current: null, items });
  const rel = (number: number, title: string) => ({ id: `rel-${number}`, repository: "sample", number, title, url: null, satisfied: false });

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
      await page.locator('.repository-filter label').filter({ hasText: "alpha" }).click();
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
      await page.locator('article.issue[data-issue-id="done-alpha"]').waitFor();
      expect(await page.locator('article.issue[data-issue-id="done-alpha"]').isVisible()).toBe(true);
      const doneResponse = doneSearch((parameters) => parameters.get("q") === "#245");
      await page.locator('[data-filter-search]').fill("#245");
      await doneResponse;
      expect(doneQueries).toEqual(["Find", "#245"]);
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-board-station-count="stage:reader"]').first().textContent()).toBe("1 of 3");
      expect(await page.locator('[data-board-line-count="stage:reader"]').first().textContent()).toBe("1 of 3");
      expect(await page.locator('[data-board-signal-count="stop"] small').first().textContent()).toBe("1 of 1");
      expect(await page.locator('[data-board-station-count="done"]').first().textContent()).toBe("0 of 2");
      expect(await page.locator('[data-filter-summary]').textContent()).toContain("Showing 1 of 5 active board items");
      await page.locator('article.issue[data-issue-id="alpha-card"] .card-open').click();
      expect(new URL(page.url()).search).toBe("?q=%23245");
      await page.getByRole("button", { name: "Close" }).click();
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => location.search === "");
      expect(await page.locator('[data-filter-search]').inputValue()).toBe("");
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isVisible()).toBe(true);

      await page.locator('[data-filter-search]').fill("BACKEND Feature Large Ada");
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      await page.locator('[data-filter-search]').fill("Private criterion");
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-filter-summary]').textContent()).toContain("Showing 0 of 5 active board items");
      expect(await page.locator('.needs-you').isVisible()).toBe(true);
      expect(await page.locator('.needs-you-link').textContent()).toContain("1 needs you");
      await page.locator('[data-filter-clear]').click();
      await page.waitForFunction(() => location.search === "");

      // The same search again, after clearing it, asks the server again.
      const repeatedDoneResponse = doneSearch((parameters) => parameters.get("q") === "#245");
      await page.locator('[data-filter-search]').fill("#245");
      await repeatedDoneResponse;
      await page.locator('[data-filter-clear]').click();

      const needsYou = page.getByRole("radio", { name: "Needs you" });
      await needsYou.focus();
      await needsYou.press(" ");
      await page.waitForFunction(() => location.search === "?state=needs-you");
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('[data-family-row="family-card"] .family-head').isHidden()).toBe(true);
      expect(await page.locator('[data-family-row="family-card"] .issue--compact').isHidden()).toBe(true);
      expect(await page.locator('[data-board-station-count="done"]').first().textContent()).toBe("0 of 2");
      await armReplacement(page);
      revision = "filters-2";
      await waitForArmedReplacement(page, { id: "later-card", present: true });
      expect(await page.locator('article.issue[data-issue-id="alpha-card"]').isVisible()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="beta-card"]').isHidden()).toBe(true);
      expect(await page.locator('article.issue[data-issue-id="later-card"]').isHidden()).toBe(true);

      await page.locator('[data-filter-clear]').click();
      await page.locator('[data-filter-search]').fill("Running family");
      expect(await page.locator('[data-family-row="family-card"] .family-head').isVisible()).toBe(true);
      expect(await page.locator('[data-family-row="family-card"] .issue--compact').isHidden()).toBe(true);

      const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      await signIn(phone, server.port);
      await openFold(phone, "filters");
      const collapsed = await phone.evaluate(() => {
        const form = document.querySelector('[data-filter-form]')!;
        const visible = [...form.children].filter((child) => getComputedStyle(child).display !== "none");
        return new Set(visible.map((child) => Math.round(child.getBoundingClientRect().bottom))).size;
      });
      expect(collapsed).toBeLessThanOrEqual(2);
      await phone.getByRole("button", { name: "Filters (0)" }).click();
      expect(await phone.locator('.repository-filter label').filter({ hasText: "alpha" }).isVisible()).toBe(true);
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
    await openFold(page, "needs-you");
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
      await openFold(page, "needs-you");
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
        await openFold(page, "needs-you");
        await openFold(page, "filters");
        await page.locator(".needs-you-item--question").waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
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
  const sectionState = (page: Awaited<ReturnType<Browser["newPage"]>>, name: string) => page.evaluate((section) => ({
    expanded: document.querySelector(`[data-fold-toggle="${section}"]`)?.getAttribute("aria-expanded"),
    controls: document.getElementById(document.querySelector(`[data-fold-toggle="${section}"]`)?.getAttribute("aria-controls") ?? "")?.classList.contains("fold-body"),
    label: document.querySelector(`[data-fold-toggle="${section}"]`)?.textContent?.replace(/\s+/g, " ").trim(),
  }), name);
});

describe("dashboard stop summary and full result", () => {
  const FULL = `Required check failed: ${"averyveryverylongunbrokenlogtoken".repeat(8)}\nsecond line\n\nFirst failure: https://example.com/pull/1 at abc1234\n(fail) keeps Recent usable`;
  const stopped = (summary: string | null): IssueCardViewModel => ({
    ...issue("stopped", 30, "Stopped item with a deliberately long title that must stay inside the phone viewport"),
    state: "blocked", blocked: true, needsAttention: true, tone: "danger", reason: FULL, stopExplanation: summary === null ? null : { stopId: "s", source: "operator", whatHappened: summary, why: "It is likely so.", certainty: "likely", cause: "x", holdsUp: { waiting: [], summary: "Nothing waits for it." }, whoActs: "You.", retryAt: null, options: [] },
    stopHeadline: FULL.split("\n")[0]!.slice(0, 300),
  });
  const withNeedsYou = (item: IssueCardViewModel) => ({ ...dashboard("stop-summary", [item]), needsYou: [item] });

  async function expectNoSidewaysScroll(theme: "light" | "dark"): Promise<void> {
    const item = stopped(null);
    const server = startDashboard({ dashboard: () => withNeedsYou(item), revision: () => "stop-summary" });
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, colorScheme: theme });
      await signIn(page, server.port);
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      await page.locator("[data-needs-you] .needs-you-item").waitFor();
      expect(await fits()).toBe(true);
      expect(await page.locator("[data-needs-you]").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.locator('article.issue[data-issue-id="stopped"] .card-open').click();
      const box = page.locator(".blocked-summary");
      await box.waitFor();
      expect(await fits()).toBe(true);
      expect(await box.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.getByRole("tabpanel", { name: "Summary" }).getByRole("button", { name: "View full result" }).click();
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
});
