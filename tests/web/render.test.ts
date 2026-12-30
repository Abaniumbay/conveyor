import type { StopExplanationView } from "../../src/core/stop-explanation";
import { describe, expect, test } from "bun:test";
import { h } from "preact";
import renderToString from "preact-render-to-string";
import { EMPTY_DELIVERY } from "../support/delivery-fixture";
import { renderDashboard } from "../support/render-dashboard";
import { viewTitle } from "../../src/web/render";
import { StateCard, type StateCardLive } from "../../src/web/state-card";
import { BUILD } from "../../src/version";
import { dashboardCss, graphCss, quotaHeaderCss, themeInitScript } from "../../src/web/styles";
import type { ActiveRunViewModel, DashboardView, DashboardViewModel, IssueCardViewModel, IssueTodosViewModel, QuestionViewModel, ReportViewModel } from "../../src/web/types";

/** The markup of one Summary section, from its opening <details> to the matching close (rows nest their own). */
function sectionOf(html: string, key: string): string {
  const at = html.indexOf(`data-summary-section="${key}"`);
  if (at < 0) return "";
  const start = html.lastIndexOf("<details", at);
  let depth = 0;
  for (const match of html.slice(start).matchAll(/<details[ >]|<\/details>/g)) {
    depth += match[0] === "</details>" ? -1 : 1;
    if (depth === 0) return html.slice(start, start + match.index + match[0].length);
  }
  return html.slice(start);
}
/** The text of a section's heading. */
function headingOf(html: string, key: string): string {
  const section = sectionOf(html, key);
  return section.slice(section.indexOf("<summary"), section.indexOf("</summary>")).replaceAll(/<[^>]*>/g, " ").replaceAll(/\s+/g, " ").trim();
}
/** The item page's state card, from its opening tag to its end; empty when the page has none. */
const stateCardOf = (html: string) => {
  const start = html.indexOf('<section class="state-card');
  return start < 0 ? "" : html.slice(start, html.indexOf("</section>", start));
};
const isOpen = (html: string, key: string) => / open(?=[ =]|$)/.test(sectionOf(html, key).split(">")[0] ?? "");

const parent: IssueCardViewModel = {
  id: "parent",
  repository: "sample",
  repositoryPaused: false,
  repositoryColor: 1,
  number: 41,
  title: "Build <safe> & sound",
  url: "https://github.com/sample/repo/issues/41?x=1&y=2",
  state: "in_progress",
  labels: ["feature", "priority: high"],
  issueType: "Feature",
  issueFields: [{ name: "Effort", value: "Medium" }],
  acceptanceCriteria: [
    { id: "AC-1", text: "<script>alert(1)</script>", approved: false, manual: false, baseSatisfiedReason: null, tests: [] },
    { id: "AC-2", text: "Keyboard usable", approved: true, manual: false, baseSatisfiedReason: null, tests: [] },
  ],
  todos: null,
  indicators: [],
  activity: "Running verification",
  reason: "Waiting for checks",
  cost: "$0.42",
  duration: "3m 12s",
  stateChangedAt: "2026-09-29T11:30:00Z",
  waiting: null,
  blocked: true,
  inconsistent: false,
  closable: true,
  noSplit: true,
  tone: "warning",
  parent: null,
  children: [],
  dependencies: [
    { id: "dependency", repository: "foundation", number: 40, title: "Required foundation", url: "https://github.com/sample/repo/issues/40", satisfied: true },
    { id: "dependency-open", repository: "foundation", number: 39, title: "Open foundation", url: "https://github.com/sample/repo/issues/39", satisfied: false },
  ],
 
  working: true,
  needsAttention: true,
  retryable: false,
  paused: false,
  pausable: false, promoted: false, promotable: false,
  resumable: false,
  resumableRollup: false,
  stoppedRollup: false,
  boardState: "needs-you",
};

const backlogIssue: IssueCardViewModel = {
  id: "backlog",
  repository: "sample",
  repositoryPaused: false,
  repositoryColor: 1,
  number: 43,
  title: "Next item",
  url: "javascript:alert(1)",
  state: "active",
  labels: [],
  issueType: null,
  issueFields: [],
  acceptanceCriteria: [],
  todos: null,
  indicators: [],
  activity: null,
  reason: "Awaiting capacity",
  cost: null,
  duration: "1h",
  stateChangedAt: "2026-09-29T10:00:00Z",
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
  boardState: "waiting",
};

/** A finished item has no board state. */
function withoutBoardState({ boardState: _state, ...issue }: IssueCardViewModel): IssueCardViewModel {
  return issue;
}

const completedIssue: IssueCardViewModel = {
  ...withoutBoardState(backlogIssue),
  id: "completed",
  number: 44,
  title: "Delivered item",
  url: "https://github.com/sample/repo/issues/44",
  state: "completed",
  tone: "success",
  reason: null,
};

const waitingIssue = {
  ...backlogIssue,
  id: "stage-child",
  number: 45,
  title: "Executable child",
  activity: "implementation › ciGate",
  reason: null,
  waiting: {
    kind: "waiting",
    reason: "Waiting for CI for 7c0ea55",
    since: "2026-09-29T11:40:00Z",
    nextCheckAt: "2026-09-29T12:10:00Z",
    deadline: "2026-09-29T22:48:00Z",
  },
} as IssueCardViewModel;

const queuedIssue = {
  ...waitingIssue,
  id: "queued",
  number: 46,
  waiting: {
    kind: "queued" as const,
    reason: "repo slots 1/1 busy: #41",
    since: "2026-09-29T11:40:00Z",
    nextCheckAt: null,
    deadline: null,
  },
} as IssueCardViewModel;

const dashboard: DashboardViewModel = {
  title: "Conveyor",
  project: "sample/repo",
  totalUsage: "664M in · 2.2M out",
  harnessUsage: [
    { id: "codex", name: "Codex", windows: { weekly: { remaining: 9, resetsAt: "2026-10-09T21:11:00Z", reportedAt: "2026-10-03T14:04:00Z" } } },
    { id: "claude", name: "Claude Code", windows: { fiveHour: { remaining: 86, resetsAt: "2026-10-03T18:30:00Z", reportedAt: "2026-10-03T14:04:00Z" } } },
  ],
  draining: null,
  updatedAt: "2026-09-29T12:00:00Z",
  revision: "revision-1",
  view: "board",
  repositoryId: null,
  graph: { nodes: [], relationships: [] },
  counts: { board: 43, attention: 1 },
  activeWork: {
    runnerCount: 1,
    runnerCapacity: 4,
    runs: [{
      id: "run-active",
      issueId: "parent",
      repository: "sample",
      repositoryColor: 1,
      issueNumber: 41,
      issueTitle: "Build <safe> & sound",
      stageId: "build",
      kind: "producer",
      startedAt: "2026-09-29T12:00:00Z",
      agent: "Kaveh",
    }],
  },
  stages: [
    {
      id: "stage:build",
      name: "Build",
      actors: [{ type: "agent", name: "Implementer", title: "Senior Developer" }],
      cost: "$0.42",
      totalIssues: 41,
      page: 2,
      totalPages: 3,
      issues: [parent, waitingIssue],
    },
    {
      id: "stage:review",
      name: "Review",
      actors: [{ type: "agent", name: "Reviewer", title: "Senior Reviewer" }],
      cost: null,
      totalIssues: 0,
      page: 1,
      totalPages: 1,
      issues: [],
    },
  ],
  backlog: [backlogIssue],
  done: {
    id: "done",
    name: "Done",
    actors: [],
    cost: null,
    totalIssues: 41,
    page: 1,
    totalPages: 1,
    issues: [completedIssue],
  },
  attention: {
    id: "attention",
    name: "Label problems",
    actors: [],
    cost: null,
    totalIssues: 1,
    page: 1,
    totalPages: 1,
    issues: [{ ...backlogIssue, reason: "No valid configured stage label is present.", tone: "danger" }],
  },
  questions: [
    {
      id: "question/1",
      issueId: "backlog",
      repository: "sample",
      repositoryColor: 1,
      issueNumber: 43,
      issueTitle: "Next item",
      prompt: "Which layout?",
      reason: "Both satisfy the acceptance criteria.",
      options: [{ id: "compact", label: "Compact" }],
      allowFreeText: false,
      answerError: null,
    },
  ],
  needsYou: [parent],
  systemWarnings: ["meal-planner webhook is unavailable"],
  repositories: [],
  restrictedRepositories: [],
  steering: { enabled: false, agent: null, selected: null, recent: [] },
  selectedIssue: null,
  csrfToken: "csrf-token",
};

test("defines shared action variants with a touch target", () => {
  expect(dashboardCss).toContain(".action-button{");
  expect(dashboardCss).toContain(".action-button--primary{");
  expect(dashboardCss).toContain(".action-button--secondary{");
  expect(dashboardCss).toContain(".action-button--destructive{");
  expect(dashboardCss).toContain(".action-button:focus-visible{");
  expect(dashboardCss).toContain("@media(pointer:coarse){.action-button{min-height:2.75rem}");
  expect(dashboardCss).toContain(".dialog-close{");
  for (const duplicatedRule of [".repository-sync button{", ".retry-form button{", ".settings-actions button{", ".recent-filter-submit,.recent-load-more{"]) {
    expect(dashboardCss).not.toContain(duplicatedRule);
  }
});

test("keeps at most one primary action in each dashboard view", () => {
  const account = { id: "admin", username: "admin", role: "superuser" as const, avatar: "🦊" };
  const views: readonly DashboardView[] = ["board", "graph", "recent", "attention", "agent", "team", "reports", "repositories", "repository", "about", "accounts", "profile", "notifications"];

  for (const view of views) {
    const html = renderDashboard({
      ...dashboard,
      view,
      account,
      accounts: [account],
      notifications: { questions: true, stopped: false, done: true },
    });
    expect((html.match(/class="[^"]*action-button--primary/g) ?? []).length, `${view} has more than one primary action`).toBeLessThanOrEqual(1);
  }

  expect(renderIssueDetails(parent)).toContain('<button type="submit" class="action-button action-button--secondary">Send</button>');
});

test("keeps dialog, track, parent and theme controls out of action-button variants", () => {
  const family: IssueCardViewModel = {
    ...parent,
    id: "family",
    number: 172,
    children: [{ id: "family-part", repository: "sample", number: 173, title: "A family part", url: null, satisfied: false }],
  };
  const familyPart: IssueCardViewModel = {
    ...backlogIssue,
    id: "family-part",
    number: 173,
    parent: { id: "family", repository: "sample", number: 172, title: "Build <safe> & sound", url: null, satisfied: false },
    parentProgress: { done: 0, total: 1 },
  };
  const html = renderDashboard({
    ...dashboard,
    selectedIssue: parent,
    stages: [{ ...dashboard.stages[0]!, issues: [family, familyPart] }, dashboard.stages[1]!],
  });

  expect(html).toContain('<button type="button" class="item-back" data-item-back="true" aria-label="Back">');
  expect(html).toContain('<button type="button" class="track-station-button card-open" data-dialog-open="stage-info-backlog" aria-haspopup="dialog">');
  expect(html).toContain('<a class="parent-chip repo-color-1" href="/issues/sample/172" data-parent-chip="family"');
  expect(html).toContain('<button type="button" data-theme-choice="system" aria-pressed="true">System</button>');
  expect(html).toContain('<button type="button" data-theme-choice="light" aria-pressed="false">Light</button>');
  expect(html).toContain('<button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button>');
});

test("renders the stage badge and source link once in every item-details header", () => {
  const issue: IssueCardViewModel = {
    ...parent,
    stageBadge: { name: "Review", icon: "🔍" },
  };
  const dialog = renderDashboard({
    ...dashboard,
    stages: [{ ...dashboard.stages[0]!, issues: [issue] }],
    selectedIssue: issue,
  });
  const direct = renderIssueDetails(issue);

  for (const html of [dialog, direct]) {
    expect(html).toContain('data-details-stage-badge');
    expect(html).toContain('<span class="sr-only">Stage: </span>Review');
    expect(html).not.toContain('aria-label="Stage: Review"');
    expect(html).toContain('class="details-stage-icon"');
    expect(html).toContain('🔍');
    expect(html).toContain('href="https://github.com/sample/repo/issues/41?x=1&amp;y=2" target="_blank" rel="noopener noreferrer"');
    expect(html.match(/Open issue source ↗/g)).toHaveLength(1);
    expect(html).not.toContain('class="details-source"');
  }

  const noIcon = renderIssueDetails({ ...issue, stageBadge: { name: "Deploy", icon: null } });
  expect(noIcon).toContain('<span class="sr-only">Stage: </span>Deploy');
  expect(noIcon).not.toContain('aria-label="Stage: Deploy"');
  expect(noIcon).not.toContain('details-stage-icon');
});

/** One item's details dialog, as the dashboard shows it when the item is open. */
function renderIssueDetails(issue: IssueCardViewModel, canManage = false): string {
  const html = renderDashboard({ ...dashboard, selectedIssue: issue, account: { id: "reader", username: "reader", role: canManage ? "superuser" : "user", avatar: "🦊" } });
  const start = html.indexOf('<dialog class="issue-details');
  return html.slice(start, html.indexOf("</dialog>", start) + "</dialog>".length);
}

const ciView = (state: "passing" | "running" | "failed" | "unknown", progress: string, symbol: string, word: string) => ({
  id: "ci", label: "CI", state, symbol, stateWord: word, progress, detail: `detail for ${state}`, url: "https://github.com/o/r/pull/5/checks",
  observedAt: "2026-09-29T11:59:00Z", reference: { label: "abcdef1", url: "https://github.com/o/r/pull/5" },
  entries: [
    { name: "Tests", state: "passed", url: "https://github.com/o/r/actions/runs/1", startedAt: "2026-09-29T11:50:00Z", durationMs: 125_000, live: false },
    { name: "Android", state: "queued", url: null, startedAt: null, durationMs: null, live: false },
    { name: "Web", state: "running", url: "javascript:alert(1)", startedAt: "2026-09-29T11:58:00Z", durationMs: 60_000, live: true },
  ],
});

describe("indicators", () => {
  const withIndicators = (indicators: IssueCardViewModel["indicators"]) => {
    const issue = { ...parent, indicators };
    return `${renderDashboard({ ...dashboard, view: "attention", attention: { ...dashboard.attention, issues: [issue] } })}${renderIssueDetails(issue)}`;
  };

  test.each([
    ["passing", "2/2", "✓", "passing"],
    ["running", "1 running", "●", "running"],
    ["failed", "1 failed", "✕", "failed"],
    ["unknown", "no runs", "?", "unknown"],
  ] as const)("the card chip and details section render the %s state with text, not only color", (state, progress, symbol, word) => {
    const html = withIndicators([ciView(state, progress, symbol, word)]);
    expect(html).toContain(`indicator-chip indicator-chip--${state}`);
    expect(html).toContain(`CI ${symbol} ${progress}`);
    expect(html).toContain(`CI ${word}, ${progress}`);
    expect(html).toContain(`indicator-state--${state}`);
    expect(html).toContain(`detail for ${state}`);
  });

  test("the details list each run with state, start time, duration and link, the short head and the observation time", () => {
    const html = withIndicators([ciView("running", "1 running", "●", "running")]);
    expect(html).toContain('<a href="https://github.com/o/r/actions/runs/1" target="_blank" rel="noopener noreferrer">Tests</a>');
    expect(html).toContain("2 minutes 5 seconds");
    expect(html).toContain("running for 1 minute");
    expect(html).toMatch(/<time datetime="2026-09-29T11:50:00Z" data-local-time[^>]*>/);
    expect(html).toContain("start unavailable");
    expect(html).toContain("duration unavailable");
    expect(html).toContain('<a href="https://github.com/o/r/pull/5" target="_blank" rel="noopener noreferrer"><code>abcdef1</code></a>');
    expect(html).toContain("observed");
    // An unsafe run link is not rendered as a link.
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).toContain('<span class="indicator-entry-name">Web</span>');
  });

  test("another indicator needs no new markup", () => {
    const html = withIndicators([ciView("passing", "2/2", "✓", "passing"), { ...ciView("failed", "1 failed", "✕", "failed"), id: "deploy", label: "Deploy", entries: [] }]);
    expect(html).toContain('data-indicator="deploy"');
    expect(html).toContain("Deploy ✕ 1 failed");
  });

  test("no chip or section without an indicator", () => {
    const html = withIndicators([]);
    expect(html).not.toContain('class="indicator-chips"');
    expect(html).not.toContain('data-indicator=');
    expect(html).not.toContain('data-summary-section="indicator-');
  });
});

describe("issue type and fields", () => {
  const html = (issueType: string | null, issueFields: IssueCardViewModel["issueFields"]) => {
    const issue = { ...parent, issueType, issueFields };
    return renderDashboard({ ...dashboard, selectedIssue: issue, stages: [{ ...dashboard.stages[0]!, issues: [issue] }] });
  };

  test("the details show the type and the configured field values beside the source labels", () => {
    const page = html("Bug", [{ name: "Effort", value: "Low" }, { name: "Priority", value: "<High>" }]);
    expect(page).toContain("Type: Bug");
    expect(page).toContain("Effort: Low");
    expect(page).toContain("Priority: &lt;High");
    expect(page).not.toContain("<High>");
    expect(page.indexOf("Issue type and fields")).toBeLessThan(page.indexOf("Source labels"));
  });

  test("nothing is rendered when the issue has no type or field values", () => {
    expect(html(null, [])).not.toContain("Issue type and fields");
  });
});

const explanation = (whatHappened: string): StopExplanationView => ({
  stopId: "stop-1", source: "operator", whatHappened, why: "It is likely that the check is flaky.", certainty: "likely", cause: "x",
  holdsUp: { waiting: ["Build search UI"], summary: "Waiting for it: Build search UI. Nothing finished is at risk." }, whoActs: "You: pick an option.", retryAt: null,
  options: [
    { id: "abc-1", label: "Run it again", kind: "retry-now", action: "Runs the review stage again now.", cost: "Uses another run.", recommended: true, recommendedReason: "It failed once.", delayMinutes: null, stage: null },
    { id: "abc-2", label: "Pause the item", kind: "pause", action: "Pauses the item and keeps its work.", cost: "Nothing moves.", recommended: false, recommendedReason: null, delayMinutes: null, stage: null },
  ],
});

describe("renderDashboard environment checks", () => {
  test("AC-49.1 AC-50.1 AC-50.2 the repositories page shows each environment's check status and its details the failed prerequisite, as text", () => {
    const base = (id: string) => ({
      id, address: `owner/${id}`, addressUrl: null, color: 1, health: "healthy" as const, error: null, errorSummary: null, lastReconciledAt: null, pause: null,
      backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling" as const, webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled" as const, systemLabels: [] },
      trust: { visibility: "unknown" as const, checkedAt: null, warning: null, permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: [] },
      report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
    });
    const failing = { ...base("failing"), environment: { status: "failed" as const, checkedAt: "2026-10-01T00:00:00.000Z", problems: [{ prerequisite: "command:versioned<b>", detail: "versioned<b> is 1.2.3, required >=2.0.0", workerId: "w1", openedAt: "2026-10-01T00:00:00.000Z" }] } };
    const repositories = [
      { ...base("fine"), environment: { status: "healthy" as const, problems: [], checkedAt: "2026-10-01T00:00:00.000Z" } },
      failing,
      { ...base("fresh"), environment: { status: "unchecked" as const, problems: [], checkedAt: null } },
    ];
    const page = renderDashboard({ ...dashboard, view: "repositories", repositories });
    expect(page).toContain("Environment healthy");
    expect(page).toContain("Environment not checked yet");
    expect(page).toContain("Environment problem: versioned&lt;b> is 1.2.3, required >=2.0.0");
    const details = renderDashboard({ ...dashboard, view: "repository", repositoryId: "failing", repositories });
    expect(details).toContain("versioned&lt;b> is 1.2.3, required >=2.0.0");
    expect(details).toContain("command:versioned&lt;b>");
    expect(details).not.toContain("<b>");
  });
});

const noFindings = { total: 0, reviewRounds: 0, byType: [], byRepository: [], byAuthor: [], byWeek: [] };
const findingsReport = (overrides: Partial<ReportViewModel> = {}): ReportViewModel => ({
  period: "30d", range: null, delivery: EMPTY_DELIVERY, since: "2026-09-03T00:00:00.000Z", repository: null, repositories: ["alpha", "beta"],
  totals: {
    delivered: 0, inProgress: 0, runs: 0, failedRuns: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, agentMs: 0,
    avgTokensPerItem: null, avgRunsPerItem: null, avgLeadMs: null, avgAgentMs: null, avgChecksWaitMs: null, avgWaitingForYouMs: null, avgQueuedMs: null,
    avgReturnsPerItem: null, avgStopsPerItem: null, firstPassRate: null,
  },
  byRepository: [], byMonth: [], byWeek: [], byStage: [], byMachine: [], items: [], importedWithoutHistory: 0, generatedAt: "2026-10-03T00:00:00.000Z",
  findings: {
    total: 4, reviewRounds: 8,
    byType: [
      { type: "bug", findings: 3, rounds: 2, share: 0.25 },
      { type: "docs", findings: 1, rounds: 1, share: 0.125 },
      { type: "style", findings: 0, rounds: 0, share: 0 },
    ],
    byRepository: [{ key: "alpha", count: 3 }, { key: "beta", count: 1 }],
    byAuthor: [{ key: "reviewer", count: 3 }, { key: "<b>mallory</b>", count: 1 }],
    byWeek: [{ key: "2026-W43", count: 3 }, { key: "2026-W42", count: 1 }],
  },
  ...overrides,
});

const weeks = [
  { week: "2026-W43", delivered: 2, firstPassRate: 0.5, avgReturnsPerItem: 0.5 },
  { week: "2026-W42", delivered: 1, firstPassRate: 1, avgReturnsPerItem: 0 },
  { week: "2026-W41", delivered: 3, firstPassRate: 0, avgReturnsPerItem: 1.3333 },
];

const delivery = (over: Partial<ReportViewModel["delivery"]> = {}): ReportViewModel["delivery"] => ({
  ...EMPTY_DELIVERY,
  stopFree: { count: 3, of: 4, share: 0.75 }, previous: { count: 1, of: 4, share: 0.5 }, changePoints: 25,
  withoutPerson: { count: 2, of: 4, share: 0.5 },
  causes: [{ cause: "Deploy", stops: 2, items: 1, medianMs: 3_600_000 }, { cause: "Not recorded", stops: 1, items: 1, medianMs: null }],
  clearedBy: [{ actor: "Conveyor", stops: 3 }, { actor: "Operator", stops: 2 }, { actor: "Person", stops: 1 }, { actor: "Not recorded", stops: 0 }],
  rework: [{ stage: "review", reason: "ci.passed", returns: 2 }],
  ...over,
});

describe("renderDashboard", () => {
  test("shows that a view's own data is loading instead of the Board", () => {
    const html = renderDashboard({ ...dashboard, view: "reports", viewStatus: "loading" });
    expect(html).toContain("Loading Reports…");
    expect(html).toContain("status--loading");
    expect(html).not.toContain('class="stage"');
  });

  test("says a view's own data could not be loaded instead of showing the Board", () => {
    const html = renderDashboard({ ...dashboard, view: "notifications", viewStatus: "failed" });
    expect(html).toContain("Notifications could not be loaded.");
    expect(html).not.toContain('class="stage"');
  });

  test("renders a safe draining notice and a release link only for a typed upgrade", () => {
    const ordinary = renderDashboard({
      ...dashboard,
      draining: { reason: "operator requested <em>maintenance</em>", upgrade: null },
    });
    expect(ordinary).toContain("Draining");
    expect(ordinary).toContain("Work already running continues.");
    expect(ordinary).toContain("operator requested &lt;em>maintenance&lt;/em>");
    expect(ordinary).not.toContain("<em>maintenance</em>");
    expect(ordinary).not.toContain("Target version:");
    expect(ordinary).not.toContain("releases/tag/");

    for (const reason of ["service restarted before the switch", "rollback to 1.0.0"]) {
      const nonUpgrade = renderDashboard({ ...dashboard, draining: { reason, upgrade: null } });
      expect(nonUpgrade).toContain(`Reason: ${reason}`);
      expect(nonUpgrade).not.toContain("Target version:");
      expect(nonUpgrade).not.toContain("releases/tag/");
    }

    const upgrade = renderDashboard({
      ...dashboard,
      draining: {
        reason: "upgrade to 9.9.9",
        upgrade: { version: "9.9.9", releaseUrl: "https://github.com/Abaniumbay/conveyor/releases/tag/v9.9.9" },
      },
    });
    expect(upgrade).toContain("Target version: 9.9.9");
    expect(upgrade).toContain('href="https://github.com/Abaniumbay/conveyor/releases/tag/v9.9.9"');
    expect(upgrade).toContain("View release 9.9.9");
  });

  test("renders an accessible Graph view with directed, text-labelled relationships", () => {
    const html = renderDashboard({
      ...dashboard,
      view: "graph",
      graph: {
        nodes: [
          { id: "parent", repository: "sample", repositoryColor: 1, number: 41, title: "Parent <safe> title that remains available in full", state: "Active", stage: "Implementation", context: false, signal: "run" },
          { id: "child", repository: "sample", repositoryColor: 1, number: 42, title: "Child", state: "Blocked", stage: "Review", context: false, signal: "stop" },
          { id: "prerequisite", repository: "foundation-with-a-deliberately-long-name", repositoryColor: 2, number: 7, title: "Finished prerequisite", state: "Done", stage: null, context: true, signal: null },
          { id: "outstanding", repository: "foundation", repositoryColor: 2, number: 8, title: "Outstanding prerequisite", state: "Active", stage: null, context: true, signal: "run" },
          { id: "stopped", repository: "foundation", repositoryColor: 2, number: 9, title: "Stopped prerequisite", state: "Stopped", stage: null, context: true, signal: "stop" },
          { id: "standalone", repository: "sample", repositoryColor: 1, number: 99, title: "Unconnected item title", state: "Active", stage: "Implementation", context: false, signal: "run" },
        ],
        relationships: [
          { kind: "parent-child", from: "parent", to: "child", status: null },
          { kind: "dependency", from: "prerequisite", to: "child", status: "satisfied" },
          { kind: "dependency", from: "outstanding", to: "child", status: "outstanding" },
          { kind: "dependency", from: "stopped", to: "child", status: "stopped" },
        ],
      },
      graphFilters: {
        repositories: ["sample"], stage: "implementation",
        stages: [{ id: "implementation", name: "Implementation" }, { id: "review", name: "Review" }],
      },
      repositories: [
        {
          id: "sample", address: "owner/sample", addressUrl: null, color: 1, health: "healthy", error: null, errorSummary: null, lastReconciledAt: null, pause: null,
          backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
          setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling", webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled", systemLabels: [] },
          trust: { visibility: "unknown", checkedAt: null, warning: null, permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: [] },
          report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
        },
        {
          id: "foundation", address: "owner/foundation", addressUrl: null, color: 2, health: "healthy", error: null, errorSummary: null, lastReconciledAt: null, pause: null,
          backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
          setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling", webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled", systemLabels: [] },
          trust: { visibility: "unknown", checkedAt: null, warning: null, permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: [] },
          report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
        },
      ],
    });

    expect(html).toContain('<a href="/graph" aria-current="page">Graph</a>');
    expect(html).toMatch(/<summary class="app-nav-link" aria-current="page">.*?<span>Setup<\/span><\/summary>/);
    expect(html).toContain('<svg class="graph-svg"');
    expect(html).toContain('role="group"');
    expect(html).not.toContain('role="img" aria-labelledby="graph-svg-title');
    expect(html).toContain('data-graph-edge="parent-child:parent:child"');
    expect(html).toContain('data-graph-edge="dependency:prerequisite:child"');
    expect(html).toContain('class="graph-canvas"');
    expect(html).toContain('action="/graph"');
    expect(html).toContain('<section class="board-filters" aria-label="Graph filters">');
    expect(html).toContain('<fieldset><legend>Repositories</legend>');
    expect(html).toContain('class="repository-filter"');
    expect(html).toContain('name="repo" value="sample" checked');
    expect(html).toContain('name="repo" value="foundation"');
    expect(html).toContain('class="repository-dot repo-color-1"');
    expect(html).not.toContain('name="repo" multiple');
    expect(html).toContain('<fieldset><legend>Stage</legend>');
    expect(html).toContain('<select class="board-filter-select" name="stage" aria-label="Graph stage">');
    expect(html).toContain('<option value>All stages</option>');
    expect(html).toContain('<option value="implementation" selected>Implementation</option>');
    expect(html).toContain('class="board-filter-submit action-button action-button--secondary">Apply filters</button>');
    expect(html).toContain('class="board-filter-clear action-button action-button--secondary" href="/graph">Clear</a>');
    expect(graphCss).not.toContain(".graph-filters");
    expect(dashboardCss).toContain(".board-filter-select");
    expect(html).toContain('data-graph-node="parent"');
    expect(html).toContain('Parent &lt;safe> title that remains available in full');
    expect(html).not.toContain("Parent <safe>");
    expect(html).toMatch(/class="graph-node-title"[^>]*>[^<]*…<\/text>/);
    expect(html).toMatch(/class="graph-node-reference"[^>]*>[^<]*…<\/text>/);
    expect(html).toContain('clipPath id="graph-node-clip-parent"');
    expect(html).toContain('clip-path="url(#graph-node-clip-parent)"');
    expect(html).toContain('href="/issues/sample/41"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain("Parent #41 (Parent &lt;safe> title that remains available in full) → child #42 (Child)");
    expect(html).toContain("Issue #42 (Child) waits for prerequisite #7 (Finished prerequisite)");
    expect(html).toContain("Issue #99 (Unconnected item title): stage Implementation; state Active");
    expect(html).toContain("Status: satisfied prerequisite");
    expect(html).toContain("graph-relationship--satisfied");
    expect(html).toContain("graph-relationship--outstanding");
    expect(html).toContain("graph-relationship--stopped");
    expect(html).toContain("Context item");
    expect(html).toContain("Stopped");
  });

  test("keeps branching Graphs stable, uncrossed, and separate from unrelated components", () => {
    const nodes: DashboardViewModel["graph"]["nodes"] = [
      { id: "parent", repository: "sample", repositoryColor: 1, number: 1, title: "Parent", state: "Active", stage: "Implementation", context: false, signal: "run" },
      { id: "branch-a", repository: "sample", repositoryColor: 1, number: 2, title: "First child", state: "Active", stage: "Implementation", context: false, signal: "run" },
      { id: "branch-b", repository: "sample", repositoryColor: 1, number: 3, title: "Second child", state: "Active", stage: "Implementation", context: false, signal: "run" },
      { id: "end-a", repository: "sample", repositoryColor: 1, number: 4, title: "Second dependency target", state: "Active", stage: "Review", context: false, signal: "run" },
      { id: "end-b", repository: "sample", repositoryColor: 1, number: 5, title: "First dependency target", state: "Active", stage: "Review", context: false, signal: "run" },
      { id: "unrelated", repository: "other", repositoryColor: 2, number: 6, title: "Unrelated item", state: "Active", stage: "Implementation", context: false, signal: "run" },
    ];
    const relationships: DashboardViewModel["graph"]["relationships"] = [
      { kind: "parent-child", from: "parent", to: "branch-a", status: null },
      { kind: "parent-child", from: "parent", to: "branch-b", status: null },
      { kind: "dependency", from: "branch-a", to: "end-b", status: "outstanding" },
      { kind: "dependency", from: "branch-b", to: "end-a", status: "outstanding" },
    ];
    const renderGraph = (graphNodes: DashboardViewModel["graph"]["nodes"], graphRelationships: DashboardViewModel["graph"]["relationships"]) => renderDashboard({
      ...dashboard,
      view: "graph",
      graph: { nodes: graphNodes, relationships: graphRelationships },
    });
    const html = renderGraph(nodes, relationships);
    const reorderedHtml = renderGraph([...nodes].reverse(), [...relationships].reverse());
    const nodePosition = (id: string) => {
      const match = html.match(new RegExp(`data-graph-node="${id}"[\\s\\S]*?<rect x="(\\d+)" y="(\\d+)" width="248" height="140"`));
      if (!match?.[1] || !match[2]) throw new Error(`Missing Graph node position for ${id}`);
      return { x: Number(match[1]), y: Number(match[2]) };
    };
    const parent = nodePosition("parent");
    const branchA = nodePosition("branch-a");
    const branchB = nodePosition("branch-b");
    const endA = nodePosition("end-a");
    const endB = nodePosition("end-b");
    const unrelated = nodePosition("unrelated");
    const edgeRows = (id: string) => {
      const match = html.match(new RegExp(`data-graph-edge="${id}">[\\s\\S]*?<path d="M \\d+ (\\d+) C \\d+ \\d+, \\d+ \\d+, \\d+ (\\d+)"`));
      if (!match?.[1] || !match[2]) throw new Error(`Missing Graph edge positions for ${id}`);
      return { from: Number(match[1]), to: Number(match[2]) };
    };
    const firstDependency = edgeRows("dependency:branch-a:end-b");
    const secondDependency = edgeRows("dependency:branch-b:end-a");

    expect(html).toBe(reorderedHtml);
    expect(parent.x).toBeLessThan(branchA.x);
    expect(branchA.y).toBeLessThan(branchB.y);
    expect(endB.y).toBeLessThan(endA.y);
    expect(firstDependency.from).toBeLessThan(secondDependency.from);
    expect(firstDependency.to).toBeLessThan(secondDependency.to);
    expect(unrelated.y).toBeGreaterThan(Math.max(parent.y, branchA.y, branchB.y, endA.y, endB.y) + 140);
  });

  test("renders an empty Graph without board columns", () => {
    const html = renderDashboard({ ...dashboard, view: "graph", graph: { nodes: [], relationships: [] } });

    expect(html).toContain("There are no current workflow items to show.");
    expect(html).not.toContain('class="board board--rows"');
  });

  test("renders a bookmarkable, read-only recent activity feed with safe long content", () => {
    const title = "A realistic issue title that is intentionally long enough to wrap on a phone without widening the document";
    const reason = "A realistic transition reason that remains on one summary line until expanded and has enough detail to make wrapping behaviour observable.";
    const html = renderDashboard({
      ...dashboard,
      view: "recent",
      recent: {
        types: ["done", "stopped"], repositoryIds: ["sample"], rangeStartedAt: "2026-10-14T12:00:00.000Z",
        nextCursor: { occurredAt: "2026-10-15T11:00:00.000Z", id: "transition:older" },
        events: [{
          id: "transition:event-1", occurredAt: "2026-10-15T12:00:00.000Z", type: "stopped", repository: "sample", repositoryColor: 1,
          issueNumber: 72, issueTitle: title, issueUrl: "/issues/sample/72", fromStage: "review", toStage: "implementation", reason,
        }],
      },
    });

    expect(html).toMatch(/<a href="\/recent" class="app-nav-link[^"]*" aria-current="page"><svg[^>]*>.*?<\/svg><span>History<\/span><\/a>/);
    expect(html).toContain('name="type" value="done" checked');
    expect(html).toContain('datetime="2026-10-15T12:00:00.000Z" data-relative-time="true" title="2026-10-15T12:00:00.000Z" aria-label="2026-10-15T12:00:00.000Z" tabindex="0"');
    expect(html).toContain('href="/issues/sample/72"');
    expect(html).toContain('<button class="recent-filter-submit action-button action-button--primary" type="submit">Apply filters</button>');
    expect(html).toContain('<a class="recent-load-more action-button action-button--secondary"');
    expect(html).toContain("review</span><span aria-hidden=\"true\">→</span><span>implementation");
    expect(html).toContain(`<details class="recent-reason"><summary><span>Reason</span><span>${reason}</span></summary>`);
    expect(html).toContain('href="/recent?type=done&amp;type=stopped&amp;repo=sample&amp;beforeAt=2026-10-15T11%3A00%3A00.000Z&amp;beforeId=transition%3Aolder"');
    expect(html).not.toContain('method="post" action="/recent"');
    expect(html).toContain("overflow-wrap:anywhere");
  });

  test("renders clear final and empty-page states for Recent activity", () => {
    const finalPage = renderDashboard({
      ...dashboard,
      view: "recent",
      recent: {
        types: ["done"], repositoryIds: [], rangeStartedAt: null, nextCursor: null,
        events: [{ id: "done:event", occurredAt: "2026-10-15T12:00:00.000Z", type: "done", repository: "sample", repositoryColor: 1, issueNumber: 1, issueTitle: "Done item", issueUrl: "/issues/sample/1", fromStage: null, toStage: null, reason: null }],
      },
    });
    const emptyOlderPage = renderDashboard({
      ...dashboard,
      view: "recent",
      recent: { types: ["done"], repositoryIds: [], rangeStartedAt: null, nextCursor: null, events: [] },
    });

    expect(finalPage).toContain("You've reached the end of the activity feed.");
    expect(emptyOlderPage).toContain("You've reached the end of the activity feed.");
  });

  test("shows a no-split marker in the details only while the item carries the label", () => {
    const labelled = renderDashboard({ ...dashboard, selectedIssue: parent, stages: [{ ...dashboard.stages[0]!, issues: [parent] }], backlog: [backlogIssue] });
    const unlabelledIssue = { ...parent, noSplit: false };
    const unlabelled = renderDashboard({ ...dashboard, selectedIssue: unlabelledIssue, stages: [{ ...dashboard.stages[0]!, issues: [unlabelledIssue] }], backlog: [backlogIssue] });

    expect(labelled.match(/No split/g)).toHaveLength(1);
    expect(unlabelled).not.toContain("No split");
  });

  test("AC-7.2 a held-back item's details show the status line and no inherited dependency list", () => {
    const issue = { ...backlogIssue, dependencies: [], waiting: { kind: "waiting" as const, reason: "Waiting: parent #391 is blocked by #388", since: "2026-10-01T00:00:00Z", nextCheckAt: null, deadline: null } };
    const html = renderIssueDetails(issue);
    expect(html).toContain("Waiting: parent #391 is blocked by #388");
    expect(html).not.toContain("Also blocked by");
    expect(html).not.toContain("(from the parent chain)");
    expect(html).not.toContain("Blocked by:");
  });

  test("AC-7.3 an item without relations renders no relationships section", () => {
    const html = renderIssueDetails({ ...backlogIssue, parent: null, children: [], dependencies: [] });
    expect(html).not.toContain('class="relationships"');
  });

  test("renders visible approved and unapproved criterion states", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });

    expect(html).toContain('aria-hidden="true">☐</span> Waiting');
    expect(html).toContain('aria-hidden="true">☑☑</span> Approved');
    expect(html).toContain("Keyboard usable");
  });

  test("renders stage board approvals and configured manual gates only for superusers", () => {
    const selectedIssue = {
      ...parent,
      csrfToken: "csrf-token",
      manualGates: [
        { stageId: "implementation", gateId: null, kind: "board", required: true, waiting: true, approvedBy: "admin", approvedAt: "2026-10-14T12:00:00Z" },
        { stageId: "merge", gateId: "entry-approval", kind: "entry", required: true, waiting: true, approvedBy: null, approvedAt: null },
        { stageId: "implementation", gateId: "ciGate", kind: "configured", required: true, waiting: false, approvedBy: null, approvedAt: null },
      ],
    } satisfies IssueCardViewModel;
    const base = { ...dashboard, selectedIssue };

    const reader = renderDashboard({ ...base, account: { id: "reader", username: "reader", role: "user", avatar: "🦊" } });
    expect(reader).toContain(">Approvals<");
    expect(reader).toContain("implementation");
    expect(reader).toContain("Configured manual requirement");
    expect(reader).toContain("merge · Entry approval");
    expect(reader).toContain("Configured entry approval");
    expect(reader).toContain("Waiting for configured entry approval.");
    expect(reader).toContain("Waiting for board approval");
    expect(reader).toContain("Approved by admin");
    expect(reader).not.toContain("/manual-gates/requirement");

    const superuser = renderDashboard({ ...base, account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" } });
    expect(superuser).toContain('action="/manual-gates/requirement"');
    expect(superuser).toContain('action="/manual-gates/approve"');
    expect(superuser).toContain('name="gateId" value="entry-approval"');
    expect(superuser).toContain('name="csrf" value="csrf-token"');
    // The switch shows the stage board approval and turns it off.
    expect(superuser).toContain('<input type="hidden" name="required" value="false"/><button type="submit" class="manual-gate-switch" role="switch" aria-checked="true">');
    expect(superuser).toContain("Require board approval before leaving implementation");
    const entryOnly = renderDashboard({
      ...base,
      selectedIssue: { ...selectedIssue, manualGates: [selectedIssue.manualGates[1]!] },
      account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" },
    });
    expect(entryOnly).toContain('action="/manual-gates/approve"');
    expect(entryOnly).not.toContain("/manual-gates/requirement");
    const optional = renderDashboard({ ...base, selectedIssue: { ...selectedIssue, manualGates: [{ ...selectedIssue.manualGates[0]!, required: false }] }, account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" } });
    expect(optional).toContain('<input type="hidden" name="required" value="true"/><button type="submit" class="manual-gate-switch" role="switch" aria-checked="false">');
    expect(superuser).toContain('<button type="submit" class="manual-gate-approve action-button action-button--secondary">Approve</button>');
  });

  test("the approval form of a waiting head-bound gate carries the head it was shown for", () => {
    const head = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const selectedIssue = {
      ...parent,
      csrfToken: "csrf-token",
      manualGates: [
        { stageId: "review", gateId: "protectedPaths", kind: "configured", required: true, waiting: true, approvedBy: null, approvedAt: null, headSha: head },
        { stageId: "review", gateId: "ciGate", kind: "configured", required: true, waiting: true, approvedBy: null, approvedAt: null },
      ],
    } satisfies IssueCardViewModel;
    const html = renderDashboard({ ...dashboard, selectedIssue, account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" } });
    expect(html).toContain(`<input type="hidden" name="headSha" value="${head}"/>`);
    // A gate that does not wait on a head submits no head field.
    expect(html.match(/name="headSha"/g)).toHaveLength(1);
  });

  test("renders waiting Follow-ups once, escapes every note, and limits Done to superusers", () => {
    const selectedIssue = {
      ...parent,
      csrfToken: "csrf-token",
      manualGates: [{
        stageId: "follow-up", gateId: "followUps", kind: "follow-up", required: true, waiting: true,
        approvedBy: null, approvedAt: null,
        notes: ["Set <script>alert(1)</script> production config.", "Announce the release."],
      }],
    } satisfies IssueCardViewModel;
    const base = { ...dashboard, needsYou: [selectedIssue], selectedIssue };

    const reader = renderDashboard({ ...base, account: { id: "reader", username: "reader", role: "user", avatar: "🦊" } });
    expect(reader.match(/needs-you-item--follow-up/g)).toHaveLength(1);
    expect(reader).toContain('class="needs-you-follow-up" aria-hidden="true">✓</span>');
    expect(reader).toContain("Set &lt;script>alert(1)&lt;/script> production config.");
    expect(reader).toContain("Announce the release.");
    expect(reader).not.toContain("<script>alert(1)</script>");
    expect(reader).not.toContain(">Done</button>");

    const superuser = renderDashboard({ ...base, account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" } });
    expect(superuser).toContain('action="/manual-gates/approve"');
    expect(superuser).toContain('name="gateId" value="followUps"');
    expect(superuser).toContain('<button type="submit" class="manual-gate-approve action-button action-button--secondary">Done</button>');
  });

  test("labels capacity-held work Queued on its chip and details without an obsolete next check", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: queuedIssue, stages: [{ ...dashboard.stages[0]!, issues: [queuedIssue] }] });

    expect(html.match(/>Queued<\/strong>/g)).toHaveLength(1);
    expect(html).toMatch(/class="issue chip chip--waiting chip--queued repo-color-1" data-issue-id="queued"[^>]*title="#\d+ [^"]*: Queued"/);
    expect(html).toContain("repo slots 1/1 busy: #41");
    expect(html).not.toContain("next check");
  });

  test("names a repository's startup phase while it is being set up or reconciled", () => {
    const repository = (id: string, startup: "onboarding" | "reconciling") => ({
      id, address: `owner/${id}`, addressUrl: null, color: 1, health: "starting" as const, error: null, errorSummary: null, lastReconciledAt: null, pause: null, startup,
      backlog: 0, stages: [], done: 0, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 0, slots: 1 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling" as const, webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled" as const, systemLabels: [] },
      trust: { visibility: "unknown" as const, checkedAt: null, warning: null, permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: [] },
      report30d: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
    });
    const html = renderDashboard({ ...dashboard, repositories: [repository("setting-up", "onboarding"), repository("catching-up", "reconciling")] });
    expect(html).toContain("Starting repository setup");
    expect(html).toContain("Reconciling startup state");
  });

  const FULL_REASON = "The same required CI failure repeated. Another automatic retry will not fix it.\n\nFirst failure: https://example.com/pull/1 at abc1234.\n\n(fail) dashboard live refresh position > keeps Recent usable";
  const needsYouList = (html: string) => html.slice(html.indexOf('<section class="needs-you"'), html.indexOf("</section>", html.indexOf('<section class="needs-you"')));

  test("with an explanation the state card shows the sentence and the options, and Full result stays", () => {
    const issue = { ...backlogIssue, blocked: true, reason: FULL_REASON, stopExplanation: explanation("CI failed twice; fix the flaky refresh test."), stopHeadline: "The same required CI failure repeated. Another automatic retry will not fix it." };
    const html = renderDashboard({ ...dashboard, selectedIssue: issue });
    const box = stateCardOf(html);
    expect(box).toContain("CI failed twice; fix the flaky refresh test.");
    expect(box).toContain("Run it again");
    expect(box).toContain("Nothing finished is at risk.");
    expect(box).toContain(">Full result<");
    expect(box).not.toContain("The same required CI failure");
    expect(box).not.toContain("First failure");
    expect(box).not.toContain("keeps Recent usable");
    expect(box).not.toContain("<dialog");
  });

  test("without an explanation the state card shows the headline, and Full result opens the full reason outside the card", () => {
    const headline = "The same required CI failure repeated. Another automatic retry will not fix it.";
    const issue = { ...backlogIssue, blocked: true, reason: FULL_REASON, stopExplanation: null, stopHeadline: headline };
    const html = renderDashboard({ ...dashboard, selectedIssue: issue });
    const box = stateCardOf(html);
    expect(box).toContain(`<p>${headline}</p>`);
    expect(box).not.toContain("First failure");
    expect(box).toContain("data-full-result-open=");
    const dialog = html.slice(html.indexOf('<dialog class="full-result"'));
    expect(dialog).toContain("First failure: https://example.com/pull/1 at abc1234.");
    expect(dialog).toContain("(fail) dashboard live refresh position > keeps Recent usable");
  });

  test("Needs you shows the what-happened sentence, or the headline when none exists, instead of the raw reason", () => {
    const withSummary = { ...parent, reason: FULL_REASON, stopExplanation: explanation("Fix the flaky refresh test."), stopHeadline: "headline text" };
    const html = renderDashboard({ ...dashboard, needsYou: [withSummary] });
    // The reason is only in the dialog the card's "View full result" button opens, never in the card text.
    const withoutDialogs = (markup: string) => markup.replace(/<dialog[\s\S]*?<\/dialog>/g, "");
    expect(needsYouList(html)).toContain("<p>Fix the flaky refresh test.</p>");
    expect(withoutDialogs(needsYouList(html))).not.toContain("The same required CI failure");
    expect(needsYouList(html)).toContain('data-full-result-open="needs-you-result-');
    const headlineOnly = { ...parent, reason: FULL_REASON, stopExplanation: null, stopHeadline: "The same required CI failure repeated. Another automatic retry will not fix it." };
    const second = needsYouList(renderDashboard({ ...dashboard, needsYou: [headlineOnly] }));
    expect(second).toContain("<p>The same required CI failure repeated. Another automatic retry will not fix it.</p>");
    expect(withoutDialogs(second)).not.toContain("keeps Recent usable");
  });

  test("the About view shows the running build and the project's details", () => {
    const html = renderDashboard({ ...dashboard, view: "about" });
    expect(html).toContain(`Version ${BUILD.version}`);
    expect(html).toContain(`Development build, Bun ${BUILD.runtime}`);
    expect(html).toContain('<a href="/about" aria-current="page">About Conveyor</a>');
    expect(html).toContain("<h2 id=\"about-heading\">About</h2>");
    expect(html).toContain("pre-1.0");
    expect(html).toContain('href="https://github.com/Abaniumbay/conveyor"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Conveyor contributors");
    expect(html).toContain("MIT license");
  });

  test("lets header controls wrap instead of overlapping and keeps account-page links compact", () => {
    // Fixed grid columns let neighbouring texts run into each other between phone and wide desktop widths.
    expect(dashboardCss).toContain(".dashboard-header{display:flex;flex-wrap:wrap;align-items:center;");
    expect(dashboardCss).toContain(".total-usage{flex:1 1 8rem;min-width:0;overflow:hidden;");
    expect(quotaHeaderCss).toContain("@media(max-width:1380px){.harness-usage{order:10;flex-basis:100%}}");
    expect(quotaHeaderCss).toContain(".account-page .dashboard-header>.header-link{justify-self:start}");
  });

  test("keeps the header's controls and the System panel's contents in the header", () => {
    const totalUsage = "19M in (13M cached) · 1.1M out · 48 runs";
    const html = renderDashboard({ ...dashboard, totalUsage });

    expect(html).toContain(`<p class="total-usage" title="${totalUsage}">${totalUsage}</p>`);
    expect(html).toContain('<a href="/board">Conveyor</a>');
    expect(html).toMatch(/data-connection-state(?:="true")?>Connecting/);
    expect(html).toContain('data-session-sign-in');
    expect(html).toContain('>Sign in again</a>');
    expect(html).toContain('1 of 4</strong> runners');
    expect(html).toContain('aria-label="Harness usage remaining"');
    expect(html).toContain('data-theme-choice="system"');
    expect(html).toContain('href="/settings/notifications"');
    expect(html).toContain('class="setup-menu"');
    expect(html).toContain('href="/profile"');
    expect(html).toContain('>Profile</a>');

    expect(dashboardCss).toContain(".dashboard{min-width:0;max-width:100%;overflow-x:hidden;padding:.45rem .5rem 1rem}");
    expect(dashboardCss).toContain(".repository-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}");
    expect(dashboardCss).toContain(".dashboard-header{min-width:0;max-width:100%;gap:.2rem .9rem;padding:.45rem 0}");
  });

  test("draws one usage ring per harness with its lowest share left, Low under 10% and Stale when no window is current", () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const reportedAt = "2026-10-03T14:04:00.000Z";
    const html = renderDashboard({ ...dashboard, harnessUsage: [
      { id: "codex", name: "Codex", windows: { fiveHour: { remaining: 62.9, resetsAt: later, reportedAt }, weekly: { remaining: 41, resetsAt: later, reportedAt } } },
      { id: "claude", name: "Claude Code", windows: { fiveHour: { remaining: 7, resetsAt: later, reportedAt }, weekly: { remaining: 3, resetsAt: "2020-01-01T00:00:00.000Z", reportedAt } } },
      { id: "stale", name: "Old", windows: { weekly: { remaining: 70, resetsAt: "2020-01-01T00:00:00.000Z", reportedAt } } },
      { id: "none", name: "Silent", windows: {} },
    ] });
    const ring = /<div class="usage-ring[^"]*"[^>]*>.*?<span class="usage-ring-name">([^<]*)<\/span>(?:<span class="usage-ring-word">([^<]*)<\/span>)?/g;
    const rings = [...html.matchAll(ring)].map((match) => ({ name: match[1], word: match[2] ?? null }));
    expect(rings).toEqual([{ name: "Codex", word: null }, { name: "Claude Code", word: "Low" }, { name: "Old", word: "Stale" }, { name: "Silent", word: null }]);
    expect(html).toContain('aria-label="Codex usage: 41% left"');
    expect(html).toContain('aria-label="Claude Code usage: 7% left, low"');
    expect(html).toContain('aria-label="Old usage: stale"');
    expect(html).toContain('aria-label="Silent usage: unavailable"');
    expect(html).toContain('class="usage-ring usage-ring--low"');
    expect(html).toContain('class="usage-ring usage-ring--stale"');
  });

  test("shows the Operator button and bar entry only when an Operator is configured", () => {
    const without = renderDashboard(dashboard);
    const configured = renderDashboard({ ...dashboard, steering: { enabled: true, agent: "operator", selected: null, recent: [] } });
    expect(without).not.toContain('href="/operator"');
    expect(configured).toContain('<a href="/operator" class="icon-button operator-button app-header-wide" aria-label="Ask the Operator" title="Ask the Operator">');
    expect(configured).toContain('<a href="/operator" class="app-nav-link app-nav-link--phone">');
  });

  test("renders harness quotas in the shared header with low-capacity and exact reset details", () => {
    const lowCapacityReset = new Date(Date.now() + 3_600_000).toISOString();
    for (const view of ["board", "attention", "team", "reports"] as const) {
      const html = renderDashboard({ ...dashboard, view, harnessUsage: [
        { id: "codex", name: "Codex", windows: { weekly: { remaining: 4.0000000000000036, resetsAt: lowCapacityReset, reportedAt: "2026-10-03T14:04:00.000Z" } } },
        { id: "claude", name: "Claude Code", windows: { fiveHour: { remaining: 86, resetsAt: "2026-10-03T18:30:00.000Z", reportedAt: "2026-10-03T14:04:00.000Z" } } },
        { id: "stale", name: "Stale", windows: { weekly: { remaining: 70, resetsAt: "2020-01-01T00:00:00.000Z", reportedAt: "2019-12-25T00:00:00.000Z" } } },
        { id: "unavailable", name: "Unavailable", windows: {} },
      ] });
      expect(html).toContain('class="harness-usage"');
      expect(html).not.toContain("<h2>Workers</h2>");
      expect(html).toContain("Codex");
      expect(html).toContain("Claude Code");
      expect(html).toContain("Low capacity");
      expect(html).toContain('data-remaining="4"');
      expect(html).toContain("4% left");
      expect(html).not.toContain("4.0000000000000036");
      expect(html).toContain("Stale");
      expect(html).not.toContain("Stale · 70% left");
      expect(html).not.toContain("70% left");
      expect(html).toContain("quota-window--stale");
      expect(html).toContain("quota-window--low");
      expect(html).toContain('tabindex="0"');
      expect(html).toContain('data-countdown');
      expect(html).toContain(`data-reset-at="${lowCapacityReset}"`);
      expect(html).toContain('data-reported-at="2026-10-03T14:04:00.000Z"');
      expect(html).toContain("Usage unavailable");
      expect(html).not.toContain("Unavailable 0% left");
    }
  });

  test("shows retry controls on a stopped retryable item's page, and no chip for it under the track", () => {
    const stopped = { ...backlogIssue, id: "stopped", state: "blocked", retryable: true, retryTargetStage: "implementation", boardState: "needs-you" as const };
    const html = renderDashboard({
      ...dashboard,
      selectedIssue: stopped,
      stages: [{ ...dashboard.stages[0]!, issues: [stopped] }],
      backlog: [backlogIssue],
    });
    expect(html.match(/>Retry</g)).toHaveLength(1);
    expect(html).not.toContain('data-issue-id="stopped" data-number');
    expect(html).toContain('data-retry-form');
    expect(html).toContain('class="action-button action-button--secondary" data-retry-submit="true">Retry</button>');
    expect(html).toContain("Retry will return this item to implementation.");
    expect(html).toContain('maxlength="4000"');
    expect(html).toContain('role="status" aria-live="polite" data-retry-status');
  });

  test("shows roll-up recovery, rather than stage retry, for a stopped parent", () => {
    const stoppedParent = { ...backlogIssue, id: "stopped-parent", state: "blocked", blocked: true, retryable: false, resumableRollup: true, stoppedRollup: true, children: [], boardState: "needs-you" as const };
    const html = renderDashboard({
      ...dashboard,
      selectedIssue: stoppedParent,
      stages: [{ ...dashboard.stages[0]!, issues: [stoppedParent] }],
      backlog: [backlogIssue],
    });
    expect(html.match(/Resume waiting for children/g)).toHaveLength(1);
    expect(html).toContain('data-resume-rollup-form');
    expect(html).toContain('Children can keep running while this parent waits.');
    expect(html).not.toContain('data-retry-card');
    expect(html).not.toContain('data-retry-form');
  });

  test("offers Pause on a running item through its card's selection bar and the item page, and a paused item's chip reads Paused", () => {
    const running = { ...backlogIssue, id: "running-1", pausable: true, working: true, boardState: "working" as const };
    const paused = { ...backlogIssue, id: "paused-1", paused: true, resumable: true, labels: [] };
    const card = (html: string, id: string) => html.slice(html.lastIndexOf("<article", html.indexOf(`data-issue-id="${id}"`)), html.indexOf("</article>", html.indexOf(`data-issue-id="${id}"`)));
    const html = renderDashboard({
      ...dashboard,
      selectedIssue: running,
      stages: [{ ...dashboard.stages[0]!, issues: [running] }],
    });
    // The bar's Pause sends the URL of the card chosen, as the item page's does.
    expect(card(html, "running-1")).toContain('data-pause-url="/api/issues/running-1/pause"');
    expect(html).toContain('data-pause-card="true" data-selection-pause="true" hidden');
    expect(html).toContain('data-pause-form');
    const pausedHtml = renderDashboard({
      ...dashboard,
      selectedIssue: paused,
      stages: [{ ...dashboard.stages[0]!, issues: [paused] }],
    });
    expect(card(pausedHtml, "paused-1")).not.toContain("data-pause-url");
    expect(card(pausedHtml, "paused-1")).toContain('data-resume-url="/api/issues/paused-1/resume"');
    expect(card(pausedHtml, "paused-1")).toContain('class="issue chip chip--waiting chip--paused repo-color-1"');
    expect(card(pausedHtml, "paused-1")).toContain('<span class="chip-reason">Paused</span>');
    const userHtml = renderDashboard({
      ...dashboard,
      account: { id: "member", username: "member", role: "user", avatar: "🦊" },
      selectedIssue: running,
      stages: [{ ...dashboard.stages[0]!, issues: [running] }],
    });
    expect(userHtml).not.toContain("data-pause-url");
    expect(userHtml).not.toContain('data-pause-form');
  });

  test("styles the paused card with theme variables only", () => {
    const css = (/<style[^>]*>([\s\S]*?)<\/style>/.exec(renderDashboard(dashboard)) ?? [])[1] ?? "";
    const rules = css.split("}").filter((rule) => rule.includes(".issue--paused") || rule.includes(".issue-paused-badge"));
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.join("}")).toContain("repeating-linear-gradient");
    expect(rules.join("}")).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });

  test("offers Resume only to a superuser for a paused item without an enrollment stage", () => {
    const paused = {
      ...backlogIssue,
      id: "paused-refinement",
      state: "paused",
      stage: null,
      labels: [],
      paused: true,
      resumable: true,
    };
    const superuserHtml = renderDashboard({
      ...dashboard,
      selectedIssue: paused,
      stages: [{ ...dashboard.stages[0]!, issues: [paused] }],
    });
    const userHtml = renderDashboard({
      ...dashboard,
      account: { id: "member", username: "member", role: "user", avatar: "🦊" },
      selectedIssue: paused,
      stages: [{ ...dashboard.stages[0]!, issues: [paused] }],
    });
    const enrolledHtml = renderDashboard({
      ...dashboard,
      selectedIssue: { ...paused, resumable: false, labels: ["conveyor"] },
      stages: [{ ...dashboard.stages[0]!, issues: [{ ...paused, resumable: false, labels: ["conveyor"] }] }],
    });

    expect(superuserHtml).toContain('data-resume-url="/api/issues/paused-refinement/resume"');
    expect(superuserHtml).toContain('data-resume-form');
    expect(userHtml).not.toContain('data-resume-url');
    expect(userHtml).not.toContain('data-resume-form');
    expect(enrolledHtml).not.toContain('data-resume-url');
    expect(enrolledHtml).not.toContain('data-resume-form');
  });

  test("shows todo progress on the working card and the escaped checklist in its details; nothing without a list", () => {
    const working = {
      ...backlogIssue, id: "working", number: 77, working: true, stage: "implementation", boardState: "working" as const,
      todos: {
        finished: 2, skipped: 1, total: 4, current: "Tenant <b>settings</b> endpoint",
        items: [
          { id: "t1", text: "Shared repository", status: "done" as const },
          { id: "t2", text: "Tenant <b>settings</b> endpoint", status: "in_progress" as const, note: "admin auth first" },
          { id: "t3", text: "Lobby picker", status: "pending" as const },
          { id: "t0", text: "Old work", status: "skipped" as const, note: "Closed by Conveyor when the item moved on to its next stage." },
        ],
      },
    };
    const html = renderDashboard({ ...dashboard, selectedIssue: working, stages: [{ ...dashboard.stages[0]!, issues: [working] }], backlog: [backlogIssue] });
    expect(html).toMatch(/<button type="button" class="card-open" aria-label="#77 [^"]*: Working, 2 of 4 todos finished">/);
    expect(html).toContain('<span class="work-progress" aria-hidden="true"><span style="width:50%;"></span></span>');
    expect(html).toContain('class="todo todo--skipped"');
    expect(html).toContain("Skipped · ");
    expect(html).toContain("1 of 4 done, 1 skipped");
    expect(html).toContain("Tenant &lt;b>settings&lt;/b> endpoint");
    expect(html).not.toContain("<b>settings</b>");
    expect(html).toContain('class="todo todo--done"');
    expect(html).toContain('class="todo todo--in_progress"');
    expect(html).toContain('<span class="todo-note">admin auth first</span>');
    expect(html.match(/class="work-progress"/g)).toHaveLength(1);
    expect(html.match(/data-summary-section="todos"/g)).toHaveLength(1);
  });

  test("shows no progress on the working card once nothing is left open, keeping the details checklist", () => {
    for (const stage of ["review", "merge", "done"]) {
      const issue = {
        ...backlogIssue, id: "later", number: 78, stage, working: true, boardState: "working" as const,
        todos: { finished: 1, skipped: 1, total: 1, current: null, items: [{ id: "t1", text: "Closed", status: "skipped" as const, note: "n" }] },
      };
      const html = renderDashboard({ ...dashboard, selectedIssue: issue, stages: [{ ...dashboard.stages[0]!, issues: [issue] }], backlog: [backlogIssue] });
      expect(html).toContain('class="issue work-card repo-color-1" data-issue-id="later"');
      expect(html).not.toContain('class="work-progress"');
      expect(html.match(/data-summary-section="todos"/g)).toHaveLength(1);
    }
  });

  test("renders the finding section: count and share of rounds per type, and counts by repository, author and UTC ISO week", () => {
    const html = renderDashboard({ ...dashboard, view: "reports", report: findingsReport() });
    expect(html).toContain("Review findings");
    expect(html).toContain('<tr><th scope="row">bug</th><td>3</td><td>2</td><td>25%</td></tr>');
    expect(html).toContain('<tr><th scope="row">docs</th><td>1</td><td>1</td><td>13%</td></tr>');
    expect(html).toContain('<tr><th scope="row">style</th><td>0</td><td>0</td><td>0%</td></tr>');
    expect(html).toContain("4 findings across 8 review rounds");
    expect(html).toContain('<tr><th scope="row">alpha</th><td>3</td></tr>');
    expect(html).toContain("By author");
    expect(html).toContain('<tr><th scope="row">reviewer</th><td>3</td></tr>');
    expect(html).toContain("&lt;b>mallory&lt;/b>");
    expect(html).toContain("By UTC ISO week");
    expect(html).toContain('<tr><th scope="row">2026-W43</th><td>3</td></tr>');
  });

  test("the finding section of a repository-selected report leaves out the repository table and says so when empty", () => {
    const scoped = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ repository: "alpha" }) });
    expect(scoped).toContain("By author");
    expect(scoped).not.toContain('id="report-finding-repositories"');
    const empty = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ repository: "alpha", findings: noFindings }) });
    expect(empty).toContain("No review findings for alpha in this period.");
    expect(empty).not.toContain("By UTC ISO week");
  });

  test("the 30 days chip is active by default and All time links to period=all; every link keeps the period", () => {
    const html = renderDashboard({ ...dashboard, view: "reports", report: findingsReport() });
    expect(html).toContain('<a href="/reports?period=30d" class="report-chip report-chip--active" aria-current="page">30 days</a>');
    expect(html).toContain('<a href="/reports?period=all" class="report-chip">All time</a>');
    const all = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ period: "all", since: null }) });
    expect(all).toContain('<a href="/reports?period=all" class="report-chip report-chip--active" aria-current="page">All time</a>');
    expect(all).toContain('href="/reports/alpha?period=all"');
    expect(all).toContain('href="/reports/beta?period=all"');
    const scoped = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ period: "all", since: null, repository: "alpha" }) });
    expect(scoped).toContain('href="/reports/alpha?period=all"');
    expect(scoped).toContain('<a href="/reports?period=all" class="report-chip">All repositories</a>');
    for (const period of ["7d", "90d", "12m"] as const) {
      expect(renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ period }) })).toContain(`href="/reports/beta?period=${period}"`);
    }
  });

  test("renders the weekly table newest first with percent and decimal figures, also for a drilled-in repository", () => {
    for (const repository of [null, "alpha"]) {
      const html = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ repository, byWeek: weeks }) });
      const section = html.slice(html.indexOf('id="report-weeks"'));
      for (const header of ["Week", "Delivered", "First-pass rate", "Average returns per item"]) expect(section).toContain(`<th scope="col">${header}</th>`);
      expect(section).toContain('<tr><th scope="row">2026-W43</th><td>2</td><td>50%</td><td>0.5</td></tr>');
      expect(section).toContain('<tr><th scope="row">2026-W42</th><td>1</td><td>100%</td><td>0.0</td></tr>');
      expect(section).toContain('<tr><th scope="row">2026-W41</th><td>3</td><td>0%</td><td>1.3</td></tr>');
      expect(section.indexOf("2026-W43")).toBeLessThan(section.indexOf("2026-W42"));
      expect(section.indexOf("2026-W42")).toBeLessThan(section.indexOf("2026-W41"));
    }
  });

  test("an empty weekly list renders an empty-state message and no rows", () => {
    const html = renderDashboard({ ...dashboard, view: "reports", report: findingsReport() });
    const section = html.slice(html.indexOf('id="report-weeks"'), html.indexOf('id="report-months"'));
    expect(section).toContain('<p class="report-empty">No item was delivered in this period.</p>');
    expect(section).not.toContain("<tbody>");
  });

  test("renders the Reports view: tab, filters, figures, drill-through links, escaped items and only non-zero bars", () => {
    const totals = {
      delivered: 2, inProgress: 1, runs: 5, failedRuns: 1, inputTokens: 4_900_000, outputTokens: 100_000, cachedTokens: 2_450_000, agentMs: 9 * 3_600_000,
      avgTokensPerItem: 2_500_000, avgRunsPerItem: 2, avgLeadMs: 8 * 3_600_000, avgAgentMs: 2 * 3_600_000, avgChecksWaitMs: 900_000, avgWaitingForYouMs: 3_600_000, avgQueuedMs: 0,
      avgReturnsPerItem: 0.5, avgStopsPerItem: 0.5, firstPassRate: 0.5,
    };
    const html = renderDashboard({
      ...dashboard,
      view: "reports",
      report: {
        period: "30d", range: null, delivery: EMPTY_DELIVERY, since: "2026-09-03T00:00:00.000Z", repository: "sample", repositories: ["other", "sample"],
        totals,
        byRepository: [{ id: "sample", ...totals }],
        byMonth: [{ month: "2026-10", delivered: 2, runs: 5, tokens: 5_000_000, agentMs: 9 * 3_600_000, avgTokensPerItem: 2_500_000, avgLeadMs: 8 * 3_600_000 }],
        byWeek: [],
        byMachine: [{ key: "coordinator", kind: "coordinator", name: "Coordinator", steps: 3, runMs: 3_600_000, failedShare: 1 / 3, lostShare: 0, avgWaitMs: null }, { key: "worker:w1", kind: "worker", name: "<pi>", steps: 2, runMs: 600_000, failedShare: 0, lostShare: 0.5, avgWaitMs: 120_000 }],
        byStage: [
          { id: "implementation", name: "Implementation", runs: 4, failedRuns: 1, tokens: 5_000_000, agentMs: 8 * 3_600_000, avgRunMs: 7_200_000 },
          { id: "deploy", name: "Deploy", runs: 1, failedRuns: 0, tokens: 0, agentMs: 600_000, avgRunMs: 600_000 },
        ],
        items: [{ repository: "sample", number: 9, title: "<script>x</script>", state: "needs-input", finishedAt: null, leadMs: null, agentMs: 600_000, checksWaitMs: 0, waitingForYouMs: 0, runs: 1, tokens: 1_200, returns: 0, stops: 1 }],
        findings: noFindings,
        importedWithoutHistory: 4,
        generatedAt: "2026-10-03T00:00:00.000Z",
      },
    });
    expect(html).toMatch(/<a href="\/reports" class="app-nav-link[^"]*" aria-current="page"><svg[^>]*>.*?<\/svg><span>Reports<\/span><\/a>/);
    expect(html).toContain("Reports · sample");
    expect(html).toContain('href="/reports/sample?period=7d"');
    expect(html).toContain('href="/reports/sample?period=all"');
    expect(html).toContain('href="/reports?period=30d"');
    expect(html).toContain('<a href="/reports/sample?period=30d" class="report-chip report-chip--active" aria-current="page">30 days</a>');
    expect(html).toContain("<span class=\"report-tile-value\">5.0M</span>");
    expect(html).toContain("50% of input cached");
    expect(html).toContain('href="/issues/sample/9"');
    expect(html).toContain("&lt;script>x&lt;/script>");
    expect(html).toContain("Needs input");
    expect(html).toContain('data-tip="Implementation: 5.0M"');
    expect(html).not.toContain('data-tip="Deploy: 0"');
    expect(html).toContain("4 items imported as done without a recorded delivery are left out.");
    expect(html).not.toContain("By repository");
  });

  test("initializes and controls system, light, and dark themes without a first-paint flash", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });
    // A blocking script in <head>, before the stylesheet; a file, since the CSP forbids inline scripts.
    const themeScript = html.indexOf('<script src="/assets/theme.js"></script>');
    const stylesheet = html.indexOf("<style>");

    expect(themeScript).toBeGreaterThan(0);
    expect(themeScript).toBeLessThan(stylesheet);
    expect(themeInitScript).toContain('localStorage.getItem("conveyor-theme")');
    expect(themeInitScript).toContain('document.documentElement.dataset.theme');
    expect(html).toContain('<meta name="color-scheme" content="light dark"');
    expect(html).toContain('data-theme-toggle');
    expect(html).toContain('<section class="setup-theme" aria-label="Theme">');
    expect(html).toContain('data-theme-choice="system"');
    expect(html).toContain('data-theme-choice="light"');
    expect(html).toContain('data-theme-choice="dark"');
    expect(html).toContain(':root[data-theme="dark"]{color-scheme:dark;--concrete:#0C1122');
    expect(html).toContain('@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;');
    expect(html).toContain('box-shadow:var(--popover-shadow)');
    expect(html).toContain('background:var(--overlay)');
    expect(html).toContain('color:var(--on-signal)');
  });

  test("uses the configured repository colour for cards, inspector headers, and needs-you rows", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });

    expect(html).toContain('class="issue chip chip--waiting chip--queued repo-color-1" data-issue-id="backlog"');
    expect(html).toContain('class="details-kicker repo-color-1"><a class="repository-badge" href="/repositories/sample" title="sample">');
    expect(html).toContain('class="needs-you-item repo-color-1"');
    expect(html).toContain('class="needs-you-item needs-you-item--question repo-color-1"');
    expect(html).toContain('--repo-1:#2563EB');
    expect(html).toContain('--repo-2:#7C3AED');
    expect(html).toContain('--repo-3:#0F766E');
    expect(html).toContain('--repo-4:#657A1F');
    expect(html).toContain('--repo-5:#0284C7');
    expect(html).toContain(':root[data-theme="dark"]');
    expect(html).toContain('--repo-1:#7BA8FF');
    expect(html).toContain('--repo-2:#BEA3FF');
    expect(html).toContain('--repo-3:#63D5C5');
    expect(html).toContain('--repo-4:#C5D66D');
    expect(html).toContain('--repo-5:#66C7F0');
  });

  test("the board bar draws the four state counts and marks the chosen one", () => {
    const html = renderDashboard({ ...dashboard, boardStates: { "needs-you": 3, working: 5, blocked: 2, waiting: 30 }, boardFilters: { repositories: [], q: "", state: "running" } });
    const bar = html.slice(html.indexOf('<section class="board-bar"'), html.indexOf("</section>", html.indexOf('<section class="board-bar"')));
    expect(bar).toContain('data-state-filter="needs-you" aria-pressed="false"');
    expect(bar).toContain('data-state-filter="running" aria-pressed="true"');
    expect(bar).toContain('data-state-filter="blocked" aria-pressed="false"');
    expect(bar).toContain('<strong data-state-count="needs-you">3</strong><span>Needs you</span>');
    expect(bar).toContain('<strong data-state-count="working">5</strong><span>Working</span>');
    expect(bar).toContain('<strong data-state-count="blocked">2</strong><span>Blocked</span>');
    expect(bar).toContain('<strong data-state-count="waiting">30</strong><span>Waiting</span>');
    // A chosen state is an active filter, so Clear shows.
    expect(bar).toMatch(/data-filter-clear="true">Clear</);
    expect(renderDashboard(dashboard)).toMatch(/data-filter-clear="true" hidden(="")?>Clear</);
  });

  test("the board bar's repository menu names its choice and says what each repository holds", () => {
    const repository = (id: string, extra: Partial<DashboardViewModel["repositories"][number]> = {}) => ({ ...dashboard.repositories[0]!, id, address: `owner/${id}`, health: "healthy" as const, pause: null, ...extra });
    const repositories = [repository("one"), repository("two", { pause: { actor: "owner", pausedAt: "2026-10-01T00:00:00.000Z", reason: null } }), repository("three", { health: "degraded" })];
    const backlog = [
      { ...backlogIssue, id: "a", repository: "one", boardState: "needs-you" as const },
      { ...backlogIssue, id: "b", repository: "one", boardState: "waiting" as const },
      { ...backlogIssue, id: "c", repository: "two", boardState: "waiting" as const },
    ];
    const menu = (selected: string[]) => {
      const html = renderDashboard({ ...dashboard, stages: [], repositories, backlog, boardFilters: { repositories: selected, q: "", state: null } });
      return html.slice(html.indexOf("<details class=\"repository-menu\""), html.indexOf("</details>", html.indexOf("<details class=\"repository-menu\"")));
    };
    expect(menu([])).toContain("<summary>All repositories</summary>");
    expect(menu(["two"])).toContain("<summary>two</summary>");
    expect(menu(["one", "two"])).toContain("<summary>2 repositories</summary>");
    expect(menu([])).toContain('<span class="repository-menu-name">one</span><b>2</b><em>1 needs you</em>');
    expect(menu([])).toContain('<span class="repository-menu-name">two</span><b>1</b><span class="repository-menu-note">Paused</span>');
    expect(menu([])).toContain('<span class="repository-menu-name">three</span><b>0</b><span class="repository-menu-note repository-menu-note--degraded">Degraded</span>');
  });

  test("replaces the Board repository strip with filter controls while keeping the repository list", () => {
    const summary = (id: string, health: "healthy" | "degraded", items: DashboardViewModel["repositories"][number]["items"], errorSummary: string | null = null) => ({
      id, address: `owner/${id}`, color: 1, health, error: errorSummary, errorSummary,
      addressUrl: `https://github.com/owner/${id}`, lastReconciledAt: null,
      pause: null,
      backlog: 1, stages: [{ id: "implementation", name: "Implementation", count: 1 }], done: 2, items,
      deliveries: [], skippedReviewItems: [], capacity: { busy: 1, slots: 2 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "webhook" as const, webhooks: "healthy" as const, githubCalls: { total: 0, bySource: [] }, ciProvider: "github-actions", ciMode: "required" as const, systemLabels: ["conveyor"] },
      trust: { visibility: "public" as const, checkedAt: "2026-10-01T00:00:00.000Z", warning: null, permissionThreshold: "write, maintain, or admin", extraTrustedLogins: [], ignoredInputCategories: ["native review findings", "post-enrollment issue title and body edits", "enrollment labels"] },
      report30d: { delivered: 2, inputTokens: 20, outputTokens: 10, agentMs: 60_000 },
    });
    const repositories = [
      summary("z-idle", "healthy", []),
      summary("active", "healthy", [{ number: 2, title: "Working", stage: "implementation", state: "Running" }]),
      summary("owner", "healthy", [{ number: 3, title: "Question", stage: "review", state: "Needs you" }]),
      summary("broken", "degraded", [], "Webhook is unavailable"),
      summary("alpha-idle", "healthy", []),
      summary("extra", "healthy", []),
      summary("space/name", "healthy", []),
    ];
    const board = renderDashboard({ ...dashboard, repositories, backlog: [{ ...backlogIssue, repository: "active" }] });
    const filters = board.slice(board.indexOf('<section class="board-bar"'), board.indexOf("</section>", board.indexOf('<section class="board-bar"')));

    expect(board).not.toContain('<h2 id="repositories-heading"><a href="/repositories">Repositories</a></h2>');
    expect(board).toContain('data-board-filters');
    expect(board).toContain('name="repo" value="active"');
    expect(filters).not.toContain('href="/repositories/');
    expect(filters).toContain("<summary>All repositories</summary>");
    expect(filters).toContain('placeholder="Find"');
    expect(board).toContain('name="q"');
    expect(board).toContain('data-state-filter="needs-you"');
    expect(board).toContain('href="/repositories" class="repository-menu-all">Repositories</a>');
    expect(board).toContain('name="repo" value="broken"');
    expect(board).not.toContain('name="repo" value="z-idle"');
    expect(board).not.toContain('name="repo" value="alpha-idle"');

    const list = renderDashboard({ ...dashboard, view: "repositories", repositories });
    expect(list).toContain('<a href="/repositories" aria-current="page">Repositories</a>');
    expect(list).toContain('href="/repositories/space%2Fname"');
    expect(list).toContain('owner/space/name');
    expect(list).toContain('Webhook is unavailable');
    expect(list).toContain('1 in progress · 1 needs you');
    expect(list.indexOf('href="/repositories/broken"')).toBeLessThan(list.indexOf('href="/repositories/owner"'));
    expect(list.indexOf('href="/repositories/owner"')).toBeLessThan(list.indexOf('href="/repositories/active"'));
    expect(dashboardCss).toContain('.repository-grid{grid-template-columns:minmax(0,1fr)}');
    expect(dashboardCss).not.toContain("repository-filter-open");
    expect(list).not.toContain('Show all 7');
    expect(renderDashboard({ ...dashboard, view: "repositories", repositories: [] })).toContain("No repositories are configured.");

    const boardWithEncodedRepository = renderDashboard({ ...dashboard, backlog: [{ ...backlogIssue, repository: "space/name" }] });
    expect(boardWithEncodedRepository).toContain('data-item-href="/issues/space%2Fname/43"');
  });

  test("uses each card's pipeline actors in board search data", () => {
    const alpha = { ...backlogIssue, id: "alpha", repository: "alpha", number: 101, title: "Alpha work", searchActors: [{ type: "agent" as const, name: "Alice", title: null }] };
    const beta = { ...backlogIssue, id: "beta", repository: "beta", number: 102, title: "Beta work", searchActors: [{ type: "agent" as const, name: "Beatrice", title: null }] };
    const html = renderDashboard({ ...dashboard, stages: [{ ...dashboard.stages[0]!, actors: [{ type: "agent", name: "Shared", title: null }], issues: [alpha, beta] }] });
    const alphaCard = html.slice(html.indexOf('data-issue-id="alpha"'), html.indexOf('data-issue-id="beta"'));
    const betaCard = html.slice(html.indexOf('data-issue-id="beta"'));

    expect(alphaCard).toContain('data-board-search="alpha work 101 #101 alpha  alice"');
    expect(betaCard).toContain('data-board-search="beta work 102 #102 beta  beatrice"');
  });

  test("renders repository detail sections and redacts restricted setup for non-superusers", () => {
    const repository = {
      id: "space/name", address: "owner/space-name", color: 2, health: "degraded" as const,
      error: "The full reconciliation error", errorSummary: "Reconciliation failed", backlog: 4,
      addressUrl: "https://github.com/owner/space-name", lastReconciledAt: "2026-10-01T00:00:00.000Z",
      pause: null,
      stages: [{ id: "implementation", name: "Implementation", count: 2 }], done: 8,
      items: [{ number: 7, title: "Current item", stage: "implementation", state: "Running" as const }],
      deliveries: [{ number: 6, title: "Delivered item", deliveredAt: "2026-10-01T00:00:00.000Z" }],
      skippedReviewItems: [{ number: 7, title: "Current item", count: 1 }],
      capacity: { busy: 1, slots: 2 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling" as const, webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: "github-actions", ciMode: "required" as const, systemLabels: ["conveyor"] },
      trust: { visibility: "unknown" as const, checkedAt: null, warning: "<img src=x onerror=alert(1)>", permissionThreshold: "write, maintain, or admin", extraTrustedLogins: ["reviewer[bot]", "<unsafe-login>"], ignoredInputCategories: ["native review findings", "post-enrollment issue title and body edits", "enrollment labels"] },
      report30d: { delivered: 8, inputTokens: 120, outputTokens: 30, agentMs: 180_000 },
    };
    const base = { ...dashboard, view: "repository" as const, repositoryId: repository.id, repositories: [repository], restrictedRepositories: [{ id: repository.id, folder: "/sentinel/local-folder", agentEgressHosts: ["sentinel.egress.example"] }] };
    const reader = renderDashboard({ ...base, account: { id: "reader", username: "reader", role: "user", avatar: "🦊" } });
    expect(reader).toContain("The full reconciliation error");
    expect(reader).toContain('href="/issues/space%2Fname/7"');
    expect(reader).toContain('href="/repositories"');
    expect(reader).toContain("‹ Repositories");
    expect(reader).toContain('href="https://github.com/owner/space-name"');
    expect(reader).toContain('data-relative-time="true" title="2026-10-01T00:00:00.000Z" aria-label="2026-10-01T00:00:00.000Z" tabindex="0">recently</time>');
    expect(reader).toContain("Last checked");
    expect(reader).toContain("Slots");
    expect(reader).toContain("1 of 2");
    expect(reader).toContain("<dt>GitHub calls, last hour</dt><dd>0</dd>");
    const webhooks = renderDashboard({ ...base, repositories: [{ ...repository, setup: { ...repository.setup, itemSync: "webhook" as const, webhooks: "unhealthy" as const, githubCalls: { total: 7, bySource: [{ source: "tick", count: 5 }, { source: "webhook", count: 2 }] } } }] });
    expect(webhooks).toContain("github · webhook (deliveries stopped arriving: check the webhook)");
    expect(webhooks).toContain("<dt>GitHub calls, last hour</dt><dd>7 (tick 5, webhook 2)</dd>");
    // Counts, not nine links to the same Board page.
    expect(reader).toContain("<p>4 backlog · 2 Implementation · 8 completed all-time</p>");
    expect(reader).toContain("Completed all-time includes completed roll-up parents; Last 30 days counts deliveries only.");
    expect(reader).toContain('href="/reports/space%2Fname?period=30d"');
    expect(reader).toContain("Full report →");
    for (const heading of ["Line", "Now", "Recently delivered", "Public repository trust", "Setup", "Last 30 days"]) expect(reader).toContain(`<h3>${heading}</h3>`);
    expect(reader).toContain("Repository visibility is uncertain");
    expect(reader).toContain("Default permission threshold");
    expect(reader).toContain("write, maintain, or admin");
    expect(reader).toContain("native review findings");
    expect(reader).toContain("post-enrollment issue title and body edits");
    expect(reader).toContain("enrollment labels");
    expect(reader).toContain("reviewer[bot]");
    expect(reader).toContain("&lt;unsafe-login>");
    expect(reader).toContain("&lt;img src=x onerror=alert(1)>");
    expect(reader).not.toContain('<img src=x onerror=alert(1)>');
    expect(reader).toContain('href="/issues/space%2Fname/7/journey"');
    expect(reader).toContain("Ignored native reviews");
    expect(reader).not.toContain("/sentinel/local-folder");
    expect(reader).not.toContain("sentinel.egress.example");
    const superuser = renderDashboard({ ...base, account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" } });
    expect(superuser).toContain("/sentinel/local-folder");
    expect(superuser).toContain("sentinel.egress.example");
    // Sync now is one repository's, and only for superusers.
    expect(superuser).toContain('action="/repositories/space%2Fname/sync" data-repository-sync="true"');
    expect(superuser).toContain('<button type="submit" class="action-button action-button--secondary" data-repository-sync-submit="true">Sync now</button>');
    expect(superuser).toContain('<label>Pause reason <input name="reason" maxlength="500"/></label><button type="submit" class="action-button action-button--secondary">Pause repository</button>');
    expect(superuser).toContain('action="/repositories/space%2Fname/pause"');
    expect(superuser).toContain("Pause repository");
    expect(reader).not.toContain("Sync now");
    expect(reader).not.toContain("Pause repository");

    const paused = renderDashboard({ ...base, repositories: [{ ...repository, pause: { actor: "<operator>", pausedAt: "2026-10-01T01:00:00.000Z", reason: "<CI budget>" } }], backlog: [{ ...backlogIssue, repository: repository.id, repositoryPaused: true, working: true }] });
    expect(paused).toContain("Paused</strong> by &lt;operator>");
    expect(paused).toContain("&lt;CI budget>");
    expect(paused).toContain("Resume repository");
    const pausedBoard = renderDashboard({ ...dashboard, repositories: [{ ...repository, pause: { actor: "operator", pausedAt: "2026-10-01T01:00:00.000Z", reason: "CI budget" } }], backlog: [{ ...backlogIssue, repository: repository.id, repositoryPaused: true, working: true }] });
    expect(pausedBoard).toContain("Repository paused");

    const unreconciled = renderDashboard({ ...base, repositories: [{ ...repository, lastReconciledAt: null }] });
    expect(unreconciled).not.toContain("Last checked");

    const idle = renderDashboard({ ...base, repositories: [{ ...repository, capacity: { busy: 0, slots: 2 } }] });
    expect(idle).toContain("<dt>Slots</dt><dd>0 of 2</dd>");

    const publicRepository = renderDashboard({ ...base, repositories: [{ ...repository, trust: { ...repository.trust, visibility: "public", warning: null } }] });
    expect(publicRepository).toContain("GitHub reports this repository is public.");

    const privateRepository = renderDashboard({ ...base, repositories: [{ ...repository, trust: { ...repository.trust, visibility: "private", warning: null } }] });
    expect(privateRepository).toContain("GitHub reports this repository is private; the public-source safeguards are not required.");
    expect(privateRepository).not.toContain("GitHub reports this repository is public.");
    expect(privateRepository).not.toContain("Public repository safeguards are active.");
  });

  test("renders legacy string choices and an actionable error instead of an empty answer form", () => {
    const legacy = renderDashboard({
      ...dashboard,
      questions: [{ ...dashboard.questions[0]!, options: [{ id: "compact", label: "Compact" }, { id: "expanded", label: "Expanded" }], answerError: null }],
    });
    expect(legacy).toContain('type="radio" name="answer" value="compact"');
    expect(legacy).toContain('type="radio" name="answer" value="expanded"');
    expect(legacy).toContain('<button class="answer-button action-button action-button--secondary" type="submit">Answer</button>');

    const valueBacked = renderDashboard({
      ...dashboard,
      questions: [{ ...dashboard.questions[0]!, options: [{ id: "current-main", label: "Current main commit" }], answerError: null }],
    });
    expect(valueBacked).toContain('type="radio" name="answer" value="current-main"');
    expect(valueBacked).toContain("Current main commit");

    const invalid = renderDashboard({
      ...dashboard,
      questions: [{ ...dashboard.questions[0]!, options: [], allowFreeText: false, answerError: "A question needs at least one valid choice or free-text input." }],
    });
    expect(invalid).toContain('role="alert">A question needs at least one valid choice or free-text input.</p>');
    expect(invalid).not.toContain('/questions/question%2F1/answer');
  });

  test("renders every described choice beside its radio and a custom-answer field", () => {
    const html = renderDashboard({
      ...dashboard,
      questions: [{
        ...dashboard.questions[0]!,
        allowFreeText: true,
        options: [
          { id: "keep_today", label: "Keep today's behavior", description: "Continue using the current rule." },
          { id: "adopt_issue", label: "Use issue behavior", description: "Apply the behavior requested by this issue." },
        ],
      }],
    });

    expect(html).toContain('type="radio" name="answer" value="keep_today"');
    expect(html).toContain("Keep today's behavior");
    expect(html).toContain("Continue using the current rule.");
    expect(html).toContain('type="radio" name="answer" value="adopt_issue"');
    expect(html).toContain("Use issue behavior");
    expect(html).toContain("Apply the behavior requested by this issue.");
    expect(html).toContain('class="free-text">Or write your own answer');
    expect(html).toContain('name="freeText"');
  });

  test("renders descriptions for option-only questions and supports legacy and free-text-only questions", () => {
    const described = renderDashboard({
      ...dashboard,
      questions: [{ ...dashboard.questions[0]!, options: [{ id: "keep_today", label: "Keep today's behavior", description: "Continue using the current rule." }] }],
    });
    expect(described).toContain('type="radio" name="answer" value="keep_today"');
    expect(described).toContain("Keep today's behavior");
    expect(described).toContain("Continue using the current rule.");

    const legacy = renderDashboard({
      ...dashboard,
      questions: [{ ...dashboard.questions[0]!, options: [{ id: "legacy", label: "Legacy choice" }] }],
    });
    expect(legacy).toContain('type="radio" name="answer" value="legacy"');
    expect(legacy).toContain("Legacy choice");

    const freeTextOnly = renderDashboard({
      ...dashboard,
      questions: [{ ...dashboard.questions[0]!, options: [], allowFreeText: true }],
    });
    expect(freeTextOnly).toContain('class="free-text">Or write your own answer');
    expect(freeTextOnly).toContain('name="freeText"');
  });

  test("tells running and needs-attention cards apart by their borders, without glows", () => {
    const running = { ...backlogIssue, id: "running", working: true, tone: "active" as const, boardState: "working" as const };
    const boardHtml = renderDashboard({
      ...dashboard,
      needsYou: [],
      questions: [],
      stages: [{ ...dashboard.stages[0]!, issues: [running, waitingIssue] }, dashboard.stages[1]!],
    });
    const attentionHtml = renderDashboard({
      ...dashboard,
      view: "attention",
      attention: { ...dashboard.attention, issues: dashboard.attention.issues.map((issue) => ({ ...issue, needsAttention: true })) },
    });

    expect(boardHtml).toContain('class="issue work-card repo-color-1" data-issue-id="running"');
    expect(boardHtml).toContain(".work-card>.card-open{display:grid;gap:.3rem;padding:.5rem .55rem;border-color:var(--work)}");
    expect(attentionHtml).toContain('issue--danger issue--glow-attention');
    expect(boardHtml).toContain(".issue.issue--glow-running,.issue.issue--glow-running:hover{border-top-color:var(--run)");
    expect(boardHtml).toContain(".issue.issue--glow-attention,.issue.issue--glow-attention:hover{border-top-color:var(--stop)");
    for (const removed of ["card-glow", "--glow-border", "--run-glow", "--stop-glow"]) expect(boardHtml).not.toContain(removed);
    expect(boardHtml).toContain('@media(prefers-reduced-motion:no-preference)');
    expect(boardHtml).toContain('.issue.is-selected{outline:2px solid var(--signal);outline-offset:2px}');
  });

  test("renders REST-style navigation, issue, pagination, team, and operator URLs", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });
    const operatorHtml = renderDashboard({
      ...dashboard,
      view: "agent",
      steering: {
        enabled: true,
        agent: "operator",
        selected: null,
        recent: [{ id: "run-1", status: "succeeded", startedAt: "2026-09-29T12:00:00Z" }],
      },
    });

    expect(html).toContain('href="/board"');
    expect(html).toContain('href="/attention"');
    expect(html).toContain('href="/team"');
    expect(operatorHtml).toContain('href="/operator"');
    expect(html).toContain('href="/issues/sample/41"');
    expect(html).toContain('href="/issues/foundation/40"');
    expect(html).toContain('href="/board?column=stage%3Abuild&amp;page=1"');
    expect(operatorHtml).toContain('href="/operator/runs/run-1"');
    expect(html).not.toContain('href="/?view=');
    expect(html).not.toContain('href="/?issue=');
  });

  test("keeps Board summaries on the Board and gives every view conditional navigation", () => {
    const secondary = renderDashboard({ ...dashboard, view: "team" });
    const empty = renderDashboard({ ...dashboard, view: "team", questions: [], needsYou: [], counts: { ...dashboard.counts, attention: 0 } });
    const attention = renderDashboard({ ...dashboard, view: "attention", counts: { ...dashboard.counts, attention: 0 } });
    const questionAndStopped = renderDashboard({
      ...dashboard,
      view: "team",
      needsYou: [...dashboard.needsYou, backlogIssue],
    });

    expect(secondary.indexOf('class="dashboard-sticky"')).toBeLessThan(secondary.indexOf('class="system-warnings"'));
    expect(secondary.indexOf('class="app-nav"')).toBeLessThan(secondary.indexOf('class="system-warnings"'));
    expect(secondary.indexOf('class="system-warnings"')).toBeLessThan(secondary.indexOf('class="team"'));
    expect(secondary).not.toContain('id="line-heading"');
    expect(secondary).not.toContain('id="needs-you-heading"');
    expect(secondary).toContain('href="/board#needs-you-heading" class="needs-you-link app-header-wide"><svg class="icon needs-you-mark"');
    expect(secondary).toContain('<span><strong>2</strong> Needs you</span></a>');
    expect(secondary).toContain('>Label problems <span class="tab-count">1</span>');
    expect(secondary).not.toContain('href="/profile" class="app-nav-link');
    expect(secondary).not.toContain('href="/accounts" class="app-nav-link');
    expect(secondary).not.toContain('href="/about" class="app-nav-link');
    expect(secondary).toContain('>About Conveyor</a>');
    expect(questionAndStopped).toContain('href="/board#needs-you-heading" class="needs-you-link app-header-wide"><svg class="icon needs-you-mark"');
    expect(questionAndStopped).toContain('<span><strong>2</strong> Needs you</span></a>');
    expect(empty).toContain('href="/board#needs-you-heading" class="needs-you-link app-header-wide"><svg class="icon needs-you-mark"');
    expect(empty).toContain('<span><strong>0</strong> Needs you</span></a>');
    expect(empty).not.toContain('href="/attention"');
    expect(attention).toContain('<a href="/attention" aria-current="page">Label problems <span class="tab-count">0</span>');
    expect(renderDashboard(dashboard).indexOf('class="app-nav"')).toBeLessThan(renderDashboard(dashboard).indexOf('<div class="track"'));
    expect(renderDashboard(dashboard)).not.toContain('class="needs-you-link');
  });

  test("keeps the dashboard navigation visible and gives an empty Needs you link a target", () => {
    const emptyBoard = renderDashboard({ ...dashboard, questions: [], needsYou: [] });

    expect(emptyBoard).toContain('class="dashboard-sticky"');
    expect(emptyBoard).toContain('aria-expanded="false" aria-controls="needs-you-body"><span>Needs you <span data-needs-you-count="true">(0)</span>');
    expect(emptyBoard).toContain('No items need your attention right now.');
    expect(emptyBoard).toContain('aria-label="Connection state: Connecting"');
    expect(dashboardCss).toContain('.dashboard-sticky{position:sticky;top:0;z-index:20;background:var(--concrete)');
    expect(dashboardCss).toContain('#content,#needs-you-heading,[id^="station-"]{scroll-margin-top:calc(var(--dashboard-sticky-height) + .5rem)}');
  });

  test("keeps active-run links in the System panel", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });

    expect(html).toContain('<section class="runner-status" aria-label="Active work"><h2><strong>1 of 4</strong> runners</h2><ul><li><a href="/issues/sample/41"><span class="active-work-repository repo-color-1"><i class="repository-dot" aria-hidden="true"></i><span class="active-work-repository-id">sample</span></span><strong>#41 Build &lt;safe> &amp; sound</strong>');
  });

  test("shows each active run's repository as a colour dot and written id in the System panel", () => {
    const run = dashboard.activeWork.runs[0]!;
    const html = renderDashboard({
      ...dashboard,
      activeWork: {
        runnerCount: 2,
        runnerCapacity: 4,
        runs: [
          { ...run, id: "r1", repository: "alpha", repositoryColor: 3 },
          { ...run, id: "r2", repository: "a-very-long-repository-identifier", repositoryColor: 5 },
        ],
      },
    });
    const chip = (id: string, color: number) =>
      `<span class="active-work-repository repo-color-${color}"><i class="repository-dot" aria-hidden="true"></i><span class="active-work-repository-id">${id}</span></span>`;
    const panel = html.slice(html.indexOf('class="runner-status"'), html.indexOf("</section>", html.indexOf('class="runner-status"')));
    expect(panel).toContain(chip("alpha", 3));
    expect(panel).toContain(chip("a-very-long-repository-identifier", 5));
    expect(html).not.toContain('class="active-work-repository repo-color-1"');
  });

  test("shows each open parent as a chip in the Parents row, its children at their stations, and a finished family as its parent alone", () => {
    const station = (index: number, name: string) => ({ index, count: 4, name });
    const family: IssueCardViewModel = {
      ...parent,
      id: "family",
      number: 172,
      title: "Accounts and sessions",
      waiting: null,
      children: [
        { id: "running-part", repository: "sample", number: 246, title: "Sign in by code", url: null, satisfied: false, station: station(1, "Build"), signal: "run" },
        { id: "stopped-part", repository: "sample", number: 247, title: "Guest sign-in", url: null, satisfied: false, station: station(1, "Build"), signal: "stop" },
        { id: "done-part", repository: "sample", number: 244, title: "Store sign-in data", url: null, satisfied: true, station: station(3, "Done") },
      ],
    };
    const relation = (id: string, number: number, title: string) => ({ id, repository: "sample", number, title, url: null, satisfied: false });
    const child = (id: string, number: number, title: string, parentId = "family", parentNumber = 172): IssueCardViewModel => ({
      ...backlogIssue, id, number, title, parent: relation(parentId, parentNumber, "Accounts and sessions"), parentProgress: { done: 1, total: 3 }, children: [], boardState: "waiting",
    });
    const unrelated = { ...backlogIssue, id: "unrelated", number: 300, title: "Unrelated work" };
    const orphan = child("orphan", 310, "Child of an off-board parent", "elsewhere", 900);
    const finished: IssueCardViewModel = { ...completedIssue, id: "finished", number: 500, title: "Finished parent",
      children: [{ ...relation("old-part", 501, "Old part"), satisfied: true }] };
    const html = renderDashboard({
      ...dashboard,
      // Each station shows three waiting chips at most, so the child of an off-board parent waits at the next one.
      stages: [{ ...dashboard.stages[0]!, issues: [child("running-part", 246, "Sign in by code"), unrelated, family, child("stopped-part", 247, "Guest sign-in"), child("done-part", 244, "Store sign-in data")] }, { ...dashboard.stages[1]!, issues: [orphan] }],
      done: { ...dashboard.done, issues: [child("done-part", 244, "Store sign-in data"), finished, child("old-part", 501, "Old part", "finished", 500)] },
    });
    const parents = html.slice(html.indexOf('class="parents-row"'), html.indexOf("</section>", html.indexOf('class="parents-row"')));
    const card = (id: string) => html.slice(html.lastIndexOf("<article", html.indexOf(`data-issue-id="${id}"`)), html.indexOf("</article>", html.indexOf(`data-issue-id="${id}"`)));
    const done = html.slice(html.indexOf('id="stage-info-done"'), html.indexOf("</dialog>", html.indexOf('id="stage-info-done"')));

    // The parent is a chip in the Parents row, not a card: number, title and parts done; it opens the parent.
    expect(html).not.toContain('data-issue-id="family"');
    expect(parents).toContain('<h2 id="parents-heading">Parents</h2>');
    expect(parents).toContain('<a class="parent-chip repo-color-1" href="/issues/sample/172" data-parent-chip="family" data-number="172"');
    expect(parents).toContain('<strong>172</strong><span class="parent-chip-title">Accounts and sessions</span><span class="parent-chip-count">1/3</span>');
    // The page script's trace walks from the parent through its unfinished parts, kept apart from its dependencies.
    expect(parents).toContain('data-parts="running-part stopped-part"');
    // Its children stand at their own stations; the selection bar names their parent with its progress.
    expect(card("running-part")).toContain('data-parent-href="/issues/sample/172" data-parent-label="#172 Accounts and sessions · 1 of 3 done"');
    expect(card("stopped-part")).toContain('class="issue chip chip--waiting');
    expect(card("unrelated")).not.toContain("data-parent-href");
    // A child of an off-board parent links to it by the title it carries.
    expect(card("orphan")).toContain('data-parent-href="/issues/sample/900" data-parent-label="#900 Accounts and sessions · 1 of 3 done"');
    // A finished family is its parent alone, in Done; an open family's finished part is there too.
    expect(done).toContain("Finished parent");
    expect(done).toContain("Store sign-in data");
    expect(done).not.toContain("Old part");
    expect(parents).not.toContain("Finished parent");
    // Without open parents there is no row.
    expect(renderDashboard({ ...dashboard, stages: [{ ...dashboard.stages[0]!, issues: [unrelated] }], needsYou: [] })).not.toContain('class="parents-row"');
  });

  test("a stage's dialog marks a script stage, and always has a usage line", () => {
    const scripted = { ...dashboard.stages[0]!, id: "stage:deploy", name: "Deploy", cost: null, actors: [{ type: "script" as const, name: "Script", title: null }] };
    const quiet = { ...dashboard.stages[0]!, id: "stage:review", name: "Review", cost: null };
    const html = renderDashboard({ ...dashboard, stages: [scripted, quiet] });
    const dialog = (id: string) => html.slice(html.indexOf(`id="stage-info-${id}"`), html.indexOf("</dialog>", html.indexOf(`id="stage-info-${id}"`)));
    expect(dialog("stage-deploy")).toContain("<strong>Script</strong></span>");
    expect(dialog("stage-deploy")).toContain("⚙");
    expect(dialog("stage-deploy")).toContain("Runs without an agent, so it uses no tokens.");
    expect(dialog("stage-review")).toContain("No agent usage recorded yet.");
    expect(dialog("backlog")).toContain("Not a stage agents work in.");
  });

  test("shows what a blocked item waits for on its chip, and what the page script traces", () => {
    const dependency = (id: string, number: number, extra: object = {}) => ({ id, repository: "sample", number, title: `Item ${number}`, url: null, satisfied: false, ...extra });
    const blocker: IssueCardViewModel = { ...backlogIssue, id: "blocker", number: 245, title: "Stuck item", tone: "danger", state: "blocked", dependencies: [], boardState: "needs-you" };
    const waiting: IssueCardViewModel = { ...backlogIssue, id: "waiting", number: 246, title: "Waiting item", boardState: "blocked",
      dependencies: [dependency("blocker", 245, { signal: "stop", state: "Blocked" }), dependency("moving", 260, { signal: "wait", state: "Active" }), dependency("off-board", 39), { ...dependency("finished", 1), satisfied: true }] };
    const single: IssueCardViewModel = { ...waiting, id: "single", number: 247, dependencies: [dependency("blocker", 245)] };
    const moving: IssueCardViewModel = { ...backlogIssue, id: "moving", number: 260, title: "Moving item", dependencies: [] };
    const html = renderDashboard({ ...dashboard, stages: [{ ...dashboard.stages[0]!, issues: [blocker, waiting, single, moving] }] });
    const card = (id: string) => html.slice(html.lastIndexOf("<article", html.indexOf(`data-issue-id="${id}"`)), html.indexOf("</article>", html.indexOf(`data-issue-id="${id}"`)));

    // A blocked chip names its first open dependency and how many more; a finished one is gone.
    expect(card("waiting")).toContain('<span class="chip-reason">by 245 +2</span>');
    expect(card("waiting")).toContain('aria-label="#246 Waiting item: Blocked by 245 and 2 more"');
    expect(card("single")).toContain('<span class="chip-reason">by 245</span>');
    expect(card("single")).toContain('data-sentence="Blocked by 245"');
    // The trace walks what each item waits for, on and off the board.
    expect(card("waiting")).toContain('data-waits="blocker moving off-board"');
    expect(card("waiting")).toContain('data-number="246"');
    expect(card("moving")).not.toContain("data-waits");
    // Choosing an item opens the selection bar in place of the trace banner.
    expect(html).toContain('<section class="selection-bar" data-selection-bar="true" aria-label="Selected item" hidden>');
    expect(html).not.toContain("data-trace-banner");
  });

  test("renders one station per configured stage with its dialog, and the state of what stands there", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });

    expect(html).toContain("Delivery board");
    expect(html).toContain(">Backlog</h2>");
    // A station on the track is its count and name, one button; the rest is in its dialog.
    expect(html).toContain('<button type="button" class="track-station-button card-open" data-dialog-open="stage-info-stage-build" aria-haspopup="dialog">');
    expect(html).toContain('<dialog class="stage-dialog" id="stage-info-stage-build" aria-labelledby="stage-info-stage-build-title">');
    expect(html).toContain('<p class="stage-dialog-description">Enrolled items waiting for their first stage, in the order they will start.</p>');
    // Each dialog's heading has an emoji: the configured one, else the usual one for its id (none for an unknown stage).
    expect(html).toContain('<h2 id="stage-info-backlog-title"><span class="stage-emoji" aria-hidden="true">📥 </span>Backlog</h2>');
    expect(html).toContain('<h2 id="stage-info-done-title"><span class="stage-emoji" aria-hidden="true">🏁 </span>Done</h2>');
    expect(html).toContain('<h2 id="stage-info-stage-build-title">Build</h2>');
    expect(renderDashboard({ ...dashboard, stages: [{ ...dashboard.stages[0]!, icon: "🧪" }] })).toContain('<h2 id="stage-info-stage-build-title"><span class="stage-emoji" aria-hidden="true">🧪 </span>Build</h2>');
    expect(html).toContain('<section class="stage-dialog-team" aria-label="Who works in Build"><h3>Team</h3>');
    expect(html).toContain(">Build</h2>");
    expect(html).toContain(">Review</h2>");
    expect(html).toContain("Implementer");
    expect(html).toContain("Senior Developer");
    expect(html).toContain('class="agent-avatar agent-avatar--');
    expect(html).toContain('class="stage-actor"');
    expect(html).toContain(">Done</h2>");
    // The track counts the items the board holds; a stage's further pages are reached from its dialog.
    expect(html).toContain('data-board-line-count="stage:build" data-board-total="2" data-board-matching="2">2</strong><span class="sr-only"> items at </span>');
    expect(html).toContain("Page 2 of 3");
    expect(html).toContain("/board?column=stage%3Abuild&amp;page=1");
    expect(html).toContain("/board?column=stage%3Abuild&amp;page=3");
    // A station holding an item that needs the person fills with its colour.
    expect(html).toContain('class="track-station track-station--needs-you" data-station="stage:build"');
    expect(html).not.toContain("stage-group");
    expect(html).not.toContain(">Roll-up parents</h3>");
    expect(html).toContain("Executable child");
    // A waiting chip carries its full reason, and the selection bar its time and next check.
    expect(html).toContain('title="#45 Executable child: Waiting for CI for 7c0ea55"');
    expect(html).toContain('data-sentence="Waiting for CI for 7c0ea55" data-sentence-next="2026-09-29T12:10:00Z"');
    expect(html).toContain("Blocked by");
    expect(html).toContain("Required foundation");
    expect(html).toContain('class="relation-link--satisfied"');
    expect(html).toContain('data-summary-section="relationships"');
    expect(html).toContain(">Working</strong>");
    expect(html).toContain("Keyboard usable");
    expect(html).toContain("Running verification");
    expect(html).toContain("Waiting for checks");
    expect(stateCardOf(html)).toContain("<p>Waiting for checks</p>");
  });

  test("styles the board columns and shows what needs the person", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });

    expect(html).toContain('border-left:16px solid var(--repo-color,var(--line))');
    expect(html).toContain(".state-card--stopped,.state-card--needs{border-color:var(--you);background:var(--you);color:var(--on-you)}");
    expect(html).toContain('color:var(--stop)');
    expect(html).toContain("Label problems");
    expect(html).toContain('Needs you <span data-needs-you-count="true">(2)</span>');
    expect(html).toContain("#41 Build &lt;safe> &amp; sound");
    expect(html).toContain('<a class="needs-you-action action-button action-button--secondary" href="/issues/sample/41">Open</a>');
    expect(html).toContain("/questions/question%2F1/answer");
    expect(html).toContain('name="csrf" value="csrf-token"');
    expect(html).toContain("System attention");
    expect(html).toContain("Load 20 more");
    expect(html).toContain('name="doneLimit" value="21"');
    // A chip is one button that chooses the item, named by its number, title and state.
    expect(html).toContain('<button type="button" class="card-open" aria-label="#43 Next item: Queued">');
    expect(html).not.toContain('aria-label="Open details for issue #41"');
    expect(html).toContain("<h2><strong>1 of 4</strong> runners</h2>");
    expect(html).toContain('<section class="runner-status" aria-label="Active work">');
    expect(html).toContain("Build &lt;safe> &amp; sound");
    expect(html).toContain('href="/issues/sample/41"');
    expect(html).toContain('<span class="repository-name">sample</span></a><span class="issue-number">#41</span>');
    expect(html).toContain('href="/issues/foundation/40"');
    expect(html).not.toContain('href="https://github.com/sample/repo/issues/42"');
    expect(html).not.toContain(">Permalink</a>");
    expect(html).toContain('data-detail-tab="story"');
    expect(html).toContain(">Story</button>");
    expect(html).toContain("grid-auto-rows:max-content");
    expect(html).toContain(".agent-events{display:grid;grid-template-columns:minmax(0,1fr);flex:1;");
    expect(html).toContain("align-content:start;grid-auto-rows:max-content");
    expect(html).toContain('data-detail-tab="findings"');
    expect(html).toContain(">Findings</button>");
    expect(html).toContain(">Logs</button>");
    expect(html).toContain('data-detail-tab="activity"');
    expect(html).not.toContain(">Details</button>");
    expect(html).not.toContain("details-button");
    expect(html).toContain("<dialog");
    expect(html).toContain('class="issue-details item-page"');
    expect(html).not.toContain("indicator-blocked");
    expect(html).not.toContain('class="labels"');
    expect(html).toContain("@media(prefers-reduced-motion:no-preference)");
    expect(html).toContain("@keyframes belt");
    expect(html).not.toContain("working-pulse");
    expect(html).toContain('rel="icon" href="/favicon.svg"');
    expect(html).toContain("data-server-status");
    expect(html).toContain("data-local-time");
    expect(html).toContain("page-loader");
    expect(html).toContain('<ol class="track-stations" aria-label="Stations"');
    expect(html).toContain('data-station="stage:build"');
    expect(html).toContain("andon--run");
    // A waiting chip counts the time since its wait began; the page script writes it.
    expect(html).toContain('<time class="chip-reason" datetime="2026-09-29T11:40:00Z" data-relative-time="true">…</time>');
    expect(html).toContain('class="track-station track-station--none track-station--empty" data-station="stage:review"');
    // An item that needs the person is not drawn under the track: it stands in Needs you.
    expect(html).not.toContain('data-issue-id="parent" data-number');
    expect(html).toContain(".agent-panel{min-height:calc(100vh - 12rem);display:flex");
    expect(html).toContain("grid-template-columns:minmax(0,1fr) auto");
    // The item is a page under the header, not a side panel over the board.
    expect(html).toContain(".issue-details.item-page{position:fixed;top:var(--dashboard-sticky-bottom,var(--dashboard-sticky-height));right:0;bottom:0;left:0");
    expect(html).toContain(".conversation-compose{display:grid;flex:0 0 auto");
    expect(html).toContain(".track{margin:1rem 0 1.2rem;overflow-x:auto");
    expect(html).toContain(".issue-details.item-page{bottom:calc(72px + env(safe-area-inset-bottom))");
    for (const token of ["--concrete:#F1F4FB", "--panel:#FFFFFF", "--ink:#121A3A", "--steel:#525C7D", "--line:#CBD3E8", "--track:#121A3A", "--belt:#9DB0FF", "--work:#2746EA", "--on-work:#FFFFFF", "--you:#FF9430", "--on-you:#121A3A", "--you-button-text:#FFFFFF", "--block:#B3123B"]) expect(html).toContain(token);
    for (const token of ["--concrete:#0C1122", "--panel:#171F3A", "--ink:#EEF1FF", "--steel:#9DA8CC", "--line:#2B365C", "--track:#41507F", "--belt:#C6D1FF", "--work:#7F98FF", "--on-work:#0A1130", "--you:#FF9D42", "--block:#FF86A0"]) expect(html).toContain(token);
    // The names the other views use follow the new tokens.
    for (const alias of ["--signal:var(--work)", "--run:var(--work)", "--run-text:var(--work)", "--on-signal:var(--on-work)", "--wait:var(--steel)", "--wait-text:var(--steel)", "--stop:var(--block)", "--stop-text:var(--block)"]) expect(html).toContain(alias);
    expect(html).toContain("font-family:Archivo;font-style:normal;font-weight:100 900;font-stretch:62% 125%");
    expect(html).not.toContain("IBM Plex Sans");
    expect(html).toContain('font-family:"IBM Plex Mono"');
  });

  test("uses Preact escaping and rejects unsafe issue URLs", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });

    expect(html).toContain("Build &lt;safe> &amp; sound");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).toContain("https://github.com/sample/repo/issues/41?x=1&amp;y=2");
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  test("labels token totals as usage rather than cost", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: parent });
    expect(html).toContain("<dt>Usage</dt><dd>$0.42</dd>");
    expect(html).not.toContain("<dt>Cost</dt>");
  });

  test("keeps long stage usage whole in the station's dialog, off the track", () => {
    const html = renderDashboard({
      ...dashboard,
      stages: [{
        ...dashboard.stages[0]!,
        cost: "585M in (564M cached) · 1.8M out · 331 runs",
      }],
    });

    const dialog = html.slice(html.indexOf('id="stage-info-stage-build"'), html.indexOf("</dialog>", html.indexOf('id="stage-info-stage-build"')));
    const track = html.slice(html.indexOf('<div class="track"'), html.indexOf("<dialog", html.indexOf('<div class="track"')));
    expect(dialog).toContain("585M in (564M cached) · 1.8M out · 331 runs");
    expect(track).not.toContain("585M in");
  });

  test("keeps board chips compact and ellipsizes a wait while preserving its full reason", () => {
    const reason = "The deployment provider rejected the expired repository credential and a repository owner must replace it before implementation can continue.";
    const blocked = {
      ...backlogIssue,
      id: "blocked",
      reason,
      waiting: { kind: "waiting" as const, reason, since: "2026-09-29T11:40:00Z", nextCheckAt: null, deadline: null },
    };
    const html = renderDashboard({
      ...dashboard,
      selectedIssue: blocked,
      needsYou: [],
      questions: [],
      stages: [{ ...dashboard.stages[0]!, issues: [blocked] }],
    });

    expect(html).toContain(`title="#43 Next item: ${reason}"`);
    expect(html).toContain(`aria-label="#43 Next item: ${reason}"`);
    expect(stateCardOf(html)).toContain(`>${reason}</h3>`);
    expect(html).toContain(".chip>.card-open{min-height:38px;padding:0 .5rem;font-size:var(--text-sm)}");
    expect(html).toContain(".chip-reason{min-width:0;overflow:hidden;color:var(--steel);text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}");
  });

  test("renders backlog ordering in the Backlog station's dialog", () => {
    const html = renderDashboard(dashboard);
    const dialog = html.slice(html.indexOf('id="stage-info-backlog"'), html.indexOf("</dialog>", html.indexOf('id="stage-info-backlog"')));
    expect(html).toContain('<dialog class="stage-dialog stage--backlog" id="stage-info-backlog"');
    expect(html).toContain('Move #43 up" disabled');
    expect(html).toContain('Move #43 down" disabled');
    expect(dialog).toContain('<ol class="station-panel-list" data-backlog-list="true">');
    expect(dialog).toContain('data-backlog-id="backlog" draggable="true"');
    expect(dialog).toContain('<form method="post" action="/backlog/reorder">');
    expect(html).not.toContain("?view=backlog");
  });

  test("ordinary users retain navigation and sign-out without operational or account controls", () => {
    const html = renderDashboard({
      ...dashboard,
      account: { id: "reader", username: "reader & friend", role: "user", avatar: "🦊" },
    });
    expect(html).toContain("reader &amp; friend");
    expect(html).toContain("href=\"/profile\"");
    expect(html).toContain('action="/logout"');
    expect(html).toContain('class="logout action-button action-button--secondary" type="submit">Sign out</button>');
    expect(html).toContain('<a href="/settings/notifications">Notifications</a>');
    expect(html).toContain('<p class="setup-account"><span class="account-avatar" aria-hidden="true">🦊</span><span class="account-username">reader &amp; friend</span></p>');
    expect(html).not.toContain('href="/accounts"');
    expect(html).not.toContain('Change password</a>');
    expect(html).toContain('href="/about"');
    expect(html).toContain('data-theme-choice="system"');
    expect(html).toContain('data-theme-choice="light"');
    expect(html).toContain('data-theme-choice="dark"');
    expect(html).not.toContain('href="/accounts"');
    expect(html).not.toContain("Move #43 up");
    expect(html).not.toContain('action="/steering"');
  });

  test("renders Accounts and Profile as shared dashboard views with inline forms", () => {
    const account = { id: "admin", username: "admin", role: "superuser" as const, avatar: "🦊" };
    const accountsHtml = renderDashboard({
      ...dashboard,
      view: "accounts",
      account,
      accounts: [account, { id: "reader", username: "reader <safe>", role: "user", avatar: "🐸" }],
    });
    expect(accountsHtml).toContain('<a href="/accounts" aria-current="page">Accounts</a>');
    expect(accountsHtml).toContain('data-account-list="true"');
    expect(accountsHtml).toContain('data-account-create-form="true"');
    expect(accountsHtml).toContain('<button type="submit" class="action-button action-button--primary">Create account</button>');
    expect(accountsHtml).toContain('<button type="submit" class="action-button action-button--secondary">Reset password</button>');
    expect(accountsHtml).toContain('class="action-button action-button--destructive">Delete account</button>');
    expect(accountsHtml).toContain('class="action-button action-button--secondary" data-account-delete-cancel="true">Cancel</button>');
    expect(accountsHtml).toContain('action="/api/accounts/admin/password"');
    expect(accountsHtml).toContain('action="/api/accounts/reader/delete"');
    expect(accountsHtml).toContain('Type reader &lt;safe> to confirm deletion');
    expect(accountsHtml).not.toContain('action="/api/accounts/admin/delete"');
    expect(accountsHtml).toContain('reader &lt;safe>');
    expect(accountsHtml).not.toContain('reader <safe>');
    expect(accountsHtml).not.toContain('class="account-page"');

    const profileHtml = renderDashboard({ ...dashboard, view: "profile", account });
    expect(profileHtml).toContain('<a href="/profile" aria-current="page">Profile</a>');
    expect(profileHtml).toContain('name="avatar" value="🦊" checked');
    expect(profileHtml).toContain('data-profile-avatar-form="true"');
    expect(profileHtml).toContain('<button type="submit" class="action-button action-button--primary">Save</button>');
    expect(profileHtml).toContain('<button type="submit" class="action-button action-button--secondary">Change password</button>');
    expect(profileHtml).not.toContain('Save avatar');
  });

  test("renders Notifications as a shared dashboard view", () => {
    const html = renderDashboard({
      ...dashboard,
      view: "notifications",
      account: { id: "reader", username: "reader", role: "user", avatar: "🐸" },
      notifications: { questions: true, stopped: false, done: true },
    });
    expect(html).toContain('<a href="/settings/notifications" aria-current="page">Notifications</a>');
    expect(html).toContain('id="notification-settings" class="settings-form notification-form"');
    expect(html).toContain('name="questions" checked');
    expect(html).toContain('name="done" checked');
    expect(html).toContain('<script src="/assets/notifications.js" defer></script>');
    expect(html).not.toContain('class="account-page"');
  });

  test("the team view lists every agent, each opening its read-only profile in a modal", () => {
    const kaveh = {
      id: "kaveh", name: "Kaveh", title: "Senior Developer", harness: "codex", model: "gpt-6-luna", effort: "high",
      access: "workspace-write",
      usage: [{ pipeline: "delivery", stage: "implementation", role: "runs the stage action" }],
      tasks: [{ group: "workspace", tasks: ["workspace.fetch", "workspace.push"] }],
      instructions: "You are <Kaveh>.",
    };
    const html = renderDashboard({ ...dashboard, view: "team", team: [kaveh, { ...kaveh, id: "darya", name: "Darya", title: "Product Owner", model: null, effort: null, usage: [], instructions: null }] });
    expect(html).toContain('href="/team"');
    expect(html).not.toContain("agents-menu");
    expect(html).toContain('data-dialog-open="agent-kaveh"');
    expect(html).toContain('data-dialog-open="agent-darya"');
    expect(html).toContain('<dialog class="agent-dialog" id="agent-kaveh" aria-labelledby="agent-kaveh-title" data-agent-id="kaveh">');
    // Every profile is on the page at once, so its section ids carry the agent.
    expect(html).toContain('<h2 id="agent-kaveh-config">Configuration</h2>');
    expect(html).toContain('<h2 id="agent-darya-config">Configuration</h2>');
    expect(html).toContain('<h2 class="sr-only" id="team-heading">Team</h2>');
    expect(html).toContain('<h3><button type="button" class="card-open" aria-haspopup="dialog">Kaveh</button></h3>');
    expect(html).toContain("Product Owner");
    expect(html).toContain("gpt-6-luna");
    expect(html).toContain("workspace.push");
    expect(html).toContain("<span>Implementation</span>");
    expect(html).toContain("You are &lt;Kaveh");
    expect(html).not.toContain("<Kaveh>");
    expect(html).toContain("Harness default");
    expect(html).toContain("Not used by any pipeline stage.");
    expect(renderDashboard({ ...dashboard, view: "team", team: [{ ...kaveh, usage: [{ pipeline: null, stage: null, role: "steers Conveyor from the dashboard" }] }] }))
      .toContain('<p class="team-card-meta">steers Conveyor from the dashboard');
    expect(html).toContain("Instructions could not be read.");
    const profile = html.slice(html.indexOf('id="agent-kaveh"'), html.indexOf("</dialog>", html.indexOf('id="agent-kaveh"')));
    expect(profile).not.toContain("<input");
    expect(profile).not.toContain('method="post"');
  });

  test("an empty team says so", () => {
    expect(renderDashboard({ ...dashboard, view: "team", team: [] })).toContain("No agents are configured.");
  });

  test("renders invalid stage labels on the separate attention tab", () => {
    const html = renderDashboard({ ...dashboard, view: "attention" });
    expect(html).toContain("Label problems");
    expect(html).toContain("missing, unknown, or conflicting stage label");
    expect(html).toContain("No valid configured stage label is present.");
    expect(html).not.toContain("Delivery board");
  });

  test("renders the configured steering agent and its persisted live report", () => {
    const html = renderDashboard({
      ...dashboard,
      view: "agent",
      steering: {
        enabled: true,
        agent: "operator",
        selected: {
          id: "run-1",
          status: "running",
          startedAt: "2026-09-29T12:00:00Z",
          finishedAt: null,
          events: [
            { sequence: 1, type: "user", text: "Inspect the board", createdAt: "2026-09-29T12:00:00Z" },
            { sequence: 2, type: "report", text: "Fixed **the** `labels`:\n- [Details](https://example.test)\n- <script>alert(1)</script>", createdAt: "2026-09-29T12:01:00Z" },
          ],
        },
        recent: [{ id: "run-1", status: "running", startedAt: "2026-09-29T12:00:00Z" }],
      },
    });

    expect(html).toMatch(/<a href="\/operator" class="app-nav-link[^"]*" aria-current="page"><svg[^>]*>.*?<\/svg><span>Operator<\/span><\/a>/);
    expect(html).toContain('aria-label="Ask the Operator" title="Ask the Operator" aria-current="page"');
    expect(html).toContain("<h2>Operator</h2>");
    expect(html).toContain("Inspect the board");
    expect(html).toContain("Fixed <strong>the</strong> <code>labels</code>:");
    expect(html).toContain('<a href="https://example.test/" target="_blank" rel="noopener noreferrer">Details</a>');
    expect(html).toContain("<ul><li>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain('action="/steering"');
    expect(html).toContain('data-steering-run="run-1"');
    expect(html).toContain('class="action-button action-button--primary" disabled>Send to operator</button>');
    expect(html).toContain("Send to operator");
  });

  test("renders a deep-linked issue dialog even when its card is not on the current page", () => {
    const html = renderDashboard({ ...dashboard, selectedIssue: completedIssue });

    expect(html).toContain('data-selected-issue="true"');
    expect(html).toContain('data-issue-id="completed"');
  });

  test("keeps ordinary board cards compact, without their details until one is opened", () => {
    const html = renderDashboard(dashboard);

    expect(html).toContain('data-item-href="/issues/sample/43"');
    expect(html).not.toContain('class="issue-details item-page"');
  });

  test("names each view in the document title and offers a skip link past the shared header", () => {
    expect(viewTitle(dashboard)).toBe("Board");
    expect(viewTitle({ ...dashboard, view: "graph" })).toBe("Graph");
    expect(viewTitle({ ...dashboard, view: "agent" })).toBe("Operator");
    expect(viewTitle({ ...dashboard, view: "repository", repositoryId: "demo" })).toBe("demo");
    expect(viewTitle({ ...dashboard, view: "about" })).toBe("About");

    const html = renderDashboard({ ...dashboard, view: "about" });
    expect(html.indexOf('<a class="skip-link" href="#content">')).toBeLessThan(html.indexOf('<main class="dashboard">'));
    expect(html.indexOf('id="content"')).toBeGreaterThan(html.indexOf('aria-label="Dashboard views"'));
    expect(html).toContain('role="status" data-route-announcer');
  });

  test("keeps status text readable: status text takes the text tokens, which pass contrast on the page", () => {
    const html = renderDashboard(dashboard);
    expect(html).toContain("--run-text:var(--work);--on-signal:var(--on-work);--wait:var(--steel);--wait-text:var(--steel);--stop:var(--block);--stop-text:var(--block)");
    expect(html).toContain(".indicator-chip--passing{border-color:var(--run);color:var(--run-text)}");
    expect(html).toContain(".andon--wait{background:var(--wait)}");
  });
});

test("renders one accessible marker for each criterion evidence state", () => {
  const html = renderIssueDetails({
    ...parent,
    acceptanceCriteria: [
      {
        id: "AC-1", text: "<criterion>", approved: true, manual: false, baseSatisfiedReason: null,
        tests: [
          { name: "renders <safely>", file: "tests/web/render.test.ts", line: 47, description: "Escapes <stored> text", sourceUrl: "https://example.com/owner/repo/blob/verified-head/tests/web/render.test.ts#L47" },
          { name: "uses a file link", file: "tests/web/no-line.test.ts", line: null, description: null, sourceUrl: "https://example.com/owner/repo/blob/recorded-head/tests/web/no-line.test.ts" },
        ],
      },
      { id: "AC-2", text: "No evidence", approved: false, manual: false, baseSatisfiedReason: null, tests: [] },
      {
        id: "AC-3", text: "Production validation", approved: true, manual: true, baseSatisfiedReason: null,
        tests: [{ name: "manual prerequisite", file: "tests/manual.test.ts", line: null, description: null, sourceUrl: null }],
      },
      { id: "AC-4", text: "Approved without recorded evidence", approved: true, manual: false, baseSatisfiedReason: null, tests: [] },
    ],
  });

  expect(html).toContain('<details class="criterion-evidence" data-criterion-id="AC-1">');
  expect(html).toContain('class="criterion-state criterion-state--approved" aria-label="Approved"');
  expect(html).toContain('aria-hidden="true">☑☑</span> Approved');
  expect(html).toContain('class="criterion-state criterion-state--waiting" aria-label="Waiting"');
  expect(html).toContain('aria-hidden="true">☐</span> Waiting');
  expect(html).toContain('class="criterion-state criterion-state--manual" aria-label="Manual"');
  expect(html).toContain('aria-hidden="true">◌</span> Manual');
  expect(html).toContain("Marker key: the first check is an implementer-linked test; the second is reviewer approval.");
  expect(html.match(/class="criterion-state /g)?.length).toBe(4);
  expect(html).toContain("2 linked tests");
  expect(html).toContain('href="https://example.com/owner/repo/blob/verified-head/tests/web/render.test.ts#L47"');
  expect(html).toContain('href="https://example.com/owner/repo/blob/recorded-head/tests/web/no-line.test.ts"');
  expect(html).toContain("tests/web/render.test.ts:47");
  expect(html).toContain("tests/web/no-line.test.ts");
  expect(html).toContain("Escapes &lt;stored> text");
  expect(html).toContain("&lt;criterion>");
  expect(html).toContain("renders &lt;safely>");
  expect(html).toContain("No test linked");
  expect(html).toContain("manual");
  expect(html).not.toContain("<criterion>");
  expect(html).not.toContain("<stored>");
});

test("shows tests linked when evidence exists without current-head approval", () => {
  const html = renderIssueDetails({
    ...parent,
    acceptanceCriteria: [{
      id: "AC-1", text: "Evidence is recorded", approved: false, manual: false, baseSatisfiedReason: null,
      tests: [{ name: "records evidence", file: "tests/web/render.test.ts", line: 1, description: null, sourceUrl: null }],
    }],
  });

  expect(html).toContain('class="criterion-state criterion-state--tests-linked" aria-label="Tests linked"');
  expect(html).toContain('aria-hidden="true">☑</span> Tests linked');
  expect(html).toContain("records evidence");
  expect(html).toContain("tests/web/render.test.ts:1");
  expect(html).not.toContain('href="null"');
  expect(html).not.toContain('aria-hidden="true">☑☑</span> Approved');
});

test("AC-4.1 shows a recorded already-satisfied-on-base reason inside that criterion's evidence only", () => {
  const html = renderIssueDetails({
    ...parent,
    acceptanceCriteria: [
      { id: "AC-1", text: "First", approved: false, manual: false, baseSatisfiedReason: "Pure refactor; already true on main", tests: [{ name: "keeps behaviour", file: "tests/web/one.test.ts", line: 1, description: null, sourceUrl: null }] },
      { id: "AC-2", text: "Second", approved: false, manual: false, baseSatisfiedReason: null, tests: [{ name: "second test", file: "tests/web/two.test.ts", line: 2, description: null, sourceUrl: null }] },
      { id: "AC-3", text: "Third", approved: false, manual: true, baseSatisfiedReason: null, tests: [] },
    ],
  });
  const reason = "Pure refactor; already true on main";
  expect(html.split(reason)).toHaveLength(2);
  expect(html.indexOf("First")).toBeLessThan(html.indexOf(reason));
  expect(html.indexOf(reason)).toBeLessThan(html.indexOf("Second"));
  expect(html).toContain("keeps behaviour");
  expect(html).toContain("tests/web/one.test.ts:1");
  expect(html).not.toContain("Already satisfied on base: <");
  expect(html.split("Already satisfied on base").length).toBe(2);
});

test("AC-4.2 shows the reason as escaped text, never markup", () => {
  const html = renderIssueDetails({
    ...parent,
    acceptanceCriteria: [{ id: "AC-1", text: "First", approved: false, manual: false, baseSatisfiedReason: "<img src=x onerror=alert(1)> & done", tests: [] }],
  });
  expect(html).toContain("&lt;img src=x onerror=alert(1)> &amp; done");
  expect(html).not.toContain("<img src=x");
});

describe("draining a worker from the System panel", () => {
  const worker = { id: "w1", presence: "connected" as const, since: "2026-12-20T10:00:00Z", architecture: "arm64", slots: 2, leases: 0, jobs: [] };
  const workers = [{ ...worker, name: "pi", drained: false }, { ...worker, id: "w2", name: "arm", drained: true }];

  test("a superuser drains a worker and resumes a drained one", () => {
    const html = renderDashboard({ ...dashboard, workers });
    expect(html).toContain('action="/workers/pi/drain"');
    expect(html).toContain('action="/workers/arm/resume"');
    expect(html.split("takes no new jobs")).toHaveLength(2);
  });

  test("another account sees the state without the buttons", () => {
    const html = renderDashboard({ ...dashboard, account: { id: "reader", username: "reader", role: "user", avatar: "🦊" }, workers });
    expect(html).toContain("takes no new jobs");
    expect(html).not.toContain("data-worker-drain");
  });
});

test("styles criterion states with theme variables and removes the generic list marker", () => {
  expect(dashboardCss).toContain(".criterion-list>li::before{content:none}");
  expect(dashboardCss).toContain(".criterion-state--waiting,.criterion-state--manual{color:var(--steel)}");
  expect(dashboardCss).toContain(".criterion-state--tests-linked{color:var(--wait-text)}");
  expect(dashboardCss).toContain(".criterion-state--approved{color:var(--run-text)}");
});

describe("test plan in item details", () => {
  const criterion = (id: string, text: string, extra: Partial<IssueCardViewModel["acceptanceCriteria"][number]> = {}) => ({ id, text, approved: false, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
  const testCase = (id: string, criterionId: string, kind = "behaviour", proves = `proves ${id}`) => ({ id, criterionId, kind, proves });
  const noConstraints = { mustNotTouch: [], reuse: [], redLines: [] };
  const withPlan = (cases: ReturnType<typeof testCase>[], constraints: { mustNotTouch: string[]; reuse: string[]; redLines: string[] } = noConstraints) => ({ cases, constraints });
  const childless = (extra: Partial<IssueCardViewModel> = {}) => ({ ...parent, blocked: false, reason: null, children: [], ...extra });
  const rollup = (extra: Partial<IssueCardViewModel> = {}) => ({ ...childless(), children: [{ id: "one", repository: "sample", number: 1, title: "One", url: null, satisfied: false }], ...extra });
  const rowOf = (html: string, id: string) => {
    const start = html.indexOf(`data-criterion-id="${id}"`);
    return html.slice(start, html.indexOf("</details>", start));
  };
  const occurrences = (html: string, text: string) => html.split(text).length - 1;
  const criteria = [criterion("AC-1", "First"), criterion("AC-2", "Second"), criterion("AC-3", "Third")];

  test("AC-30.1: each criterion's row holds exactly the cases recorded for its ID", () => {
    const plan = withPlan([testCase("T1", "AC-1", "behaviour", "shows <cases>"), testCase("T2", "AC-1", "edge"), testCase("T3", "AC-2", "negative"), testCase("T9", "AC-9")]);
    const html = renderIssueDetails(childless({ acceptanceCriteria: criteria, testPlan: plan }));
    const first = rowOf(html, "AC-1");
    for (const text of ["T1", "T2", "behaviour", "edge", "shows &lt;cases>"]) expect(first).toContain(text);
    expect(first).not.toContain("T3");
    expect(first).not.toContain("T9");
    const second = rowOf(html, "AC-2");
    expect(second).toContain("T3");
    expect(second).not.toContain("T1");
    expect(rowOf(html, "AC-3")).not.toContain("data-test-case");
  });

  test("AC-31.1: a criterion with cases has its text exactly once", () => {
    const plan = withPlan([testCase("T1", "AC-1"), testCase("T2", "AC-1")], { mustNotTouch: ["x"], reuse: [], redLines: [] });
    const html = renderIssueDetails(childless({ acceptanceCriteria: [criterion("AC-1", "Only once please")], testPlan: plan }));
    expect(occurrences(html, "Only once please")).toBe(1);
    expect(html).not.toContain("data-test-plan-criterion");
  });

  test("AC-32.1: a roll-up item with hidden criteria lists every case in the Test plan fallback, grouped by criterion ID", () => {
    const plan = withPlan([testCase("T1", "AC-1"), testCase("T2", "AC-1", "edge"), testCase("T3", "AC-2", "negative")]);
    const html = renderIssueDetails(rollup({ acceptanceCriteria: criteria, testPlan: plan }));
    expect(html).not.toContain('data-summary-section="acceptance-criteria"');
    const section = sectionOf(html, "test-plan");
    const one = section.slice(section.indexOf('data-test-plan-criterion="AC-1"'), section.indexOf('data-test-plan-criterion="AC-2"'));
    expect(one).toContain("T1");
    expect(one).toContain("T2");
    expect(one).toContain("edge");
    expect(one).not.toContain("T3");
    expect(section.slice(section.indexOf('data-test-plan-criterion="AC-2"'))).toContain("T3");
    for (const id of ["T1", "T2", "T3"]) expect(occurrences(html, `data-test-case="${id}"`)).toBe(1);
  });

  test("AC-33.1: cases of a criterion ID that is not displayed are listed under that ID in the fallback", () => {
    const plan = withPlan([testCase("T1", "AC-1"), testCase("T7", "AC-7", "behaviour", "orphan case")]);
    const section = sectionOf(renderIssueDetails(childless({ acceptanceCriteria: [criterion("AC-1", "First")], testPlan: plan })), "test-plan");
    expect(section).toContain('data-test-plan-criterion="AC-7"');
    expect(section).toContain("T7");
    expect(section).toContain("orphan case");
    expect(section).not.toContain("T1");
  });

  test("AC-33.2: every planned case appears exactly once, with or without roll-up", () => {
    const plan = withPlan([testCase("T1", "AC-1"), testCase("T2", "AC-2"), testCase("T3", "AC-5"), testCase("T4", "AC-5"), testCase("T5", "AC-6")]);
    for (const issue of [childless({ acceptanceCriteria: criteria.slice(0, 2), testPlan: plan }), rollup({ acceptanceCriteria: criteria.slice(0, 2), testPlan: plan })]) {
      const html = renderIssueDetails(issue);
      for (const id of ["T1", "T2", "T3", "T4", "T5"]) expect(occurrences(html, `data-test-case="${id}"`)).toBe(1);
    }
  });

  test("AC-34.1: no fallback when every case belongs to a displayed criterion", () => {
    const html = renderIssueDetails(childless({ acceptanceCriteria: criteria, testPlan: withPlan([testCase("T1", "AC-1"), testCase("T2", "AC-2")]) }));
    expect(html).not.toContain('data-summary-section="test-plan"');
    expect(html).not.toContain("Test plan");
  });

  test("AC-34.2: no fallback without a plan, or for a roll-up whose plan has no cases", () => {
    for (const issue of [childless({ acceptanceCriteria: criteria, testPlan: null }), childless({ acceptanceCriteria: criteria }), rollup({ testPlan: withPlan([], { mustNotTouch: [], reuse: ["x"], redLines: [] }) })]) {
      const html = renderIssueDetails(issue);
      expect(html).not.toContain('data-summary-section="test-plan"');
      expect(html).not.toContain("Test plan");
    }
    expect(renderIssueDetails(rollup({ testPlan: withPlan([], { mustNotTouch: [], reuse: ["x"], redLines: [] }) }))).toContain('data-summary-section="constraints"');
  });

  test("AC-35.1: a criterion with linked tests and cases keeps its source links", () => {
    const tests = [
      { name: "renders <safely>", file: "tests/web/render.test.ts", line: 47, description: null, sourceUrl: "https://example.com/owner/repo/blob/verified-head/tests/web/render.test.ts#L47" },
      { name: "no line", file: "tests/web/no-line.test.ts", line: null, description: null, sourceUrl: "https://example.com/owner/repo/blob/recorded-head/tests/web/no-line.test.ts" },
      { name: "no link", file: "tests/web/none.test.ts", line: 3, description: null, sourceUrl: null },
    ];
    const html = renderIssueDetails(childless({ acceptanceCriteria: [criterion("AC-1", "First", { tests })], testPlan: withPlan([testCase("T1", "AC-1")]) }));
    const row = rowOf(html, "AC-1");
    expect(row).toContain('href="https://example.com/owner/repo/blob/verified-head/tests/web/render.test.ts#L47"');
    expect(row).toContain('href="https://example.com/owner/repo/blob/recorded-head/tests/web/no-line.test.ts"');
    expect(row).toContain("tests/web/render.test.ts:47");
    expect(row).toContain('<span class="criterion-test-location">tests/web/none.test.ts:3</span>');
    expect(row).toContain("T1");
  });

  test("AC-36.2: Constraints stands beside the fallback, not inside it, also on a roll-up item", () => {
    const html = renderIssueDetails(rollup({ testPlan: withPlan([testCase("T1", "AC-1")], { mustNotTouch: ["keep out"], reuse: [], redLines: [] }) }));
    expect(sectionOf(html, "test-plan")).not.toContain("keep out");
    expect(sectionOf(html, "constraints")).toContain("keep out");
    expect(sectionOf(html, "constraints")).not.toContain("data-test-case");
  });

  test("AC-8: the Constraints heading counts every recorded constraint, in the singular for one", () => {
    const many = renderIssueDetails(childless({ testPlan: withPlan([], { mustNotTouch: ["a", "b"], reuse: ["c"], redLines: ["d", "e", "f"] }) }));
    expect(headingOf(many, "constraints")).toContain("6 constraints");
    const one = headingOf(renderIssueDetails(childless({ testPlan: withPlan([], { mustNotTouch: [], reuse: [], redLines: ["no mocks"] }) })), "constraints");
    expect(one).toContain("1 constraint");
    expect(one).not.toContain("1 constraints");
  });

  test("AC-37 to AC-39: each group shows under its own label, red lines last", () => {
    const only = (constraints: { mustNotTouch: string[]; reuse: string[]; redLines: string[] }) => sectionOf(renderIssueDetails(childless({ testPlan: withPlan([], constraints) })), "constraints");
    const touch = only({ mustNotTouch: ["src/engine", "src/db/migrations.ts"], reuse: [], redLines: [] });
    expect(touch).toMatch(/Must not touch<\/strong><ul[^>]*><li>src\/engine<\/li><li>src\/db\/migrations.ts<\/li>/);
    expect(touch).not.toContain("Reuse");
    expect(touch).not.toContain("Red lines");
    const reuse = only({ mustNotTouch: [], reuse: ["testPlanOf", "renderIssueDetails"], redLines: [] });
    expect(reuse).toMatch(/Reuse<\/strong><ul[^>]*><li>testPlanOf<\/li><li>renderIssueDetails<\/li>/);
    expect(reuse).not.toContain("Must not touch");
    const all = only({ mustNotTouch: ["a"], reuse: ["b"], redLines: ["no mocks", "no new dependency"] });
    expect(all).toMatch(/Red lines<\/strong><ul[^>]*><li>no mocks<\/li><li>no new dependency<\/li>/);
    expect(all.indexOf("Red lines")).toBeGreaterThan(all.indexOf("Reuse"));
    expect(all.indexOf("Reuse")).toBeGreaterThan(all.indexOf("Must not touch"));
    expect(occurrences(all, "no mocks")).toBe(1);
  });

  test("AC-40: no Constraints section without constraint entries or without a plan", () => {
    for (const testPlan of [withPlan([testCase("T1", "AC-1")]), null, undefined]) {
      const html = renderIssueDetails(childless({ acceptanceCriteria: [criterion("AC-1", "First")], ...(testPlan === undefined ? {} : { testPlan }) }));
      expect(html).not.toContain('data-summary-section="constraints"');
      expect(html).not.toContain("Constraints");
    }
  });

  test("AC-9: the fallback heading counts the cases the fallback holds", () => {
    const three = renderIssueDetails(rollup({ testPlan: withPlan([testCase("T1", "AC-1"), testCase("T2", "AC-1"), testCase("T3", "AC-2")]) }));
    expect(headingOf(three, "test-plan")).toContain("3 cases");
    const two = renderIssueDetails(childless({ acceptanceCriteria: [criterion("AC-1", "First")], testPlan: withPlan([testCase("T1", "AC-1"), testCase("T2", "AC-9"), testCase("T3", "AC-9")]) }));
    expect(headingOf(two, "test-plan")).toContain("2 cases");
    expect(headingOf(two, "test-plan")).not.toContain("3 cases");
  });
});

describe("parent details", () => {
  const rel = (number: number, title: string, satisfied: boolean, name?: string, signal?: "run" | "wait" | "stop") => ({
    id: `c${number}`, repository: "sample", number, title, url: null, satisfied,
    ...(name ? { station: { index: 1, count: 5, name } } : {}), ...(signal ? { signal } : {}),
  });
  const childItems = (html: string) => [...html.slice(html.indexOf("<strong>Children:</strong>")).matchAll(/<li[ >].*?<\/li>/gs)].map((match) => match[0]);

  test("hide the Acceptance criteria section, even with stored criteria or none", () => {
    const html = renderIssueDetails({ ...parent, children: [rel(1, "Part", false)] });
    for (const text of ['data-summary-section="acceptance-criteria"', "data-criterion-evidence", "Acceptance criteria", "Keyboard usable"]) expect(html).not.toContain(text);
    const empty = renderIssueDetails({ ...parent, acceptanceCriteria: [], children: [rel(1, "Part", false)] });
    expect(empty).not.toContain("No acceptance criteria recorded.");
    expect(empty).not.toContain("Acceptance criteria");
  });

  test("a childless item keeps its criteria section and empty state", () => {
    const html = renderIssueDetails(parent);
    expect(html).toContain('data-summary-section="acceptance-criteria"');
    expect(html).toContain("Keyboard usable");
    expect(renderIssueDetails({ ...parent, acceptanceCriteria: [] })).toContain("No acceptance criteria recorded.");
  });

  test("the board dialog follows the same rule", () => {
    const html = renderDashboard({ ...dashboard, stages: dashboard.stages, selectedIssue: { ...parent, children: [rel(1, "Part", false, "Review")] } });
    expect(html).not.toContain('data-summary-section="acceptance-criteria"');
    expect(html).toContain("Children:");
  });

  test("each child shows its own stage as escaped text", () => {
    const items = childItems(renderIssueDetails({ ...parent, children: [
      rel(1, "Alpha", false, "Backlog"), rel(2, "Beta", false, "Review"), rel(3, "Gamma", true, "Done"), rel(4, "Delta", false, "<b>"),
    ] }));
    expect(items).toHaveLength(4);
    expect(items[0]).toContain("Alpha");
    expect(items[0]).toContain("Backlog");
    expect(items[1]).toContain("Beta");
    expect(items[1]).toContain("Review");
    expect(items[2]).toContain("Gamma");
    expect(items[2]).toContain("Done");
    expect(items[3]).toContain("&lt;b>");
    expect(items[3]).not.toContain("<b>");
  });

  test("a child without a station still renders", () => {
    const html = renderIssueDetails({ ...parent, children: [rel(5, "Plain", false)] });
    expect(childItems(html)[0]).toContain("Plain");
    expect(html).not.toContain("undefined");
  });

  test("only done children show the check", () => {
    const items = childItems(renderIssueDetails({ ...parent, children: [
      rel(1, "Done one", true, "Done"), rel(2, "Open", false, "Review"), rel(3, "Run", false, "Review", "run"),
      rel(4, "Wait", false, "Review", "wait"), rel(5, "Stop", false, "Review", "stop"), rel(6, "Back", false, "Backlog"),
    ] }));
    expect(items[0]).toContain('class="child-done" aria-label="Done"');
    for (const item of items.slice(1)) expect(item).not.toContain("child-done");
    expect(items.join("").match(/child-done/g)).toHaveLength(1);
  });

  test("the check is green through a theme variable", () => {
    expect(dashboardCss).toMatch(/\.child-done\{[^}]*color:var\(--[a-z-]+\)/);
    expect(dashboardCss.match(/\.child-done\{[^}]*\}/)![0]).not.toMatch(/#[0-9a-f]{3,6}|rgb/i);
  });

  test("Blocked by and Parent entries gain no stage or check", () => {
    const html = renderIssueDetails({ ...parent, parent: rel(9, "Top", true, "Done") });
    expect(html).toContain('class="relation-link--satisfied"');
    expect(html).not.toContain("child-done");
    expect(html).not.toContain("child-stage");
  });

  test("the System panel lists the workers, their presence and their jobs, with names as text", () => {
    const worker = { id: "w1", presence: "connected" as const, since: "2026-12-20T10:00:00Z", architecture: "arm64", slots: 2, drained: false, leases: 1,
      jobs: [{ id: "j1", repository: "app", issueNumber: 7, stageId: "verify", stepId: "<i>check</i>", since: "2026-12-20T10:05:00Z" }] };
    const html = renderDashboard({ ...dashboard, workers: [{ ...worker, name: "pi" }, { ...worker, id: "w2", name: "<b>x</b>", presence: "lost", architecture: null, slots: null, drained: false, leases: 0, jobs: [] }] });
    expect(html).toContain("<h2>Workers</h2>");
    expect(html).toContain("<strong>pi</strong>");
    expect(html).toContain("1 of 2 jobs · arm64");
    expect(html).toContain("app #7 · verify · &lt;i>check&lt;/i> since");
    expect(html).toContain("Not connected since");
    expect(html).not.toContain("<b>x</b>");
    expect(renderDashboard({ ...dashboard, workers: [] })).toContain("No worker has joined.");
  });
});

describe("promotion on the dashboard", () => {
  const promotable = { ...backlogIssue, id: "work/1", promotable: true, promoted: false };
  const promoted = { ...promotable, promoted: true };
  const page = (issue: IssueCardViewModel, role: "superuser" | "user" = "superuser") =>
    renderDashboard({ ...dashboard, selectedIssue: issue, account: { id: "who", username: "who", role, avatar: "🦊" }, stages: [{ ...dashboard.stages[0]!, issues: [issue] }] });

  test("AC-1.2 offers Promote to a superuser for a promotable item that is not promoted, and to nobody else", () => {
    const html = page(promotable);
    expect(html).toContain("data-promote-form");
    expect(html).toContain('data-promote-url="/api/issues/work%2F1/promote"');
    expect(html).toContain(">Promote<");
    expect(html).not.toContain("data-unpromote-form");
    expect(page(promotable, "user")).not.toContain("data-promote-form");
    expect(page({ ...promotable, promotable: false })).not.toContain("data-promote-form");
  });

  test("AC-2.2 offers Undo promotion, not Promote, on a promoted item, to a superuser only", () => {
    const html = page(promoted);
    expect(html).toContain("data-unpromote-form");
    expect(html).toContain('data-unpromote-url="/api/issues/work%2F1/unpromote"');
    expect(html).toContain(">Undo promotion<");
    expect(html).not.toContain("data-promote-form");
    const user = page(promoted, "user");
    expect(user).not.toContain("data-unpromote-form");
    expect(user).not.toContain("data-promote-form");
  });

  test("AC-40.1 AC-36.2 the item page marks a promoted item and, when it waits for a blocker, names the blocker by number", () => {
    const waiting = { kind: "waiting" as const, reason: "Waiting for dependencies: #7", since: "2026-10-01T00:00:00Z", nextCheckAt: null, deadline: null };
    const blocked = { ...promoted, waiting, dependencies: [{ id: "work/7", number: 7, title: "Blocker", repository: "app", repositoryColor: 1, state: "active", url: null, satisfied: false }] } as unknown as IssueCardViewModel;
    const html = page(blocked);
    expect(html).toContain('data-promoted="true">· Promoted<');
    expect(html).toContain("Waiting for dependencies: #7");
    expect(page({ ...blocked, promoted: false })).not.toContain('data-promoted="true"');
  });

  test("AC-39.1 only the promoted chip on the board carries the mark and its modifier class", () => {
    const other = { ...promotable, id: "work/2", number: 2, promotable: true };
    const html = renderDashboard({ ...dashboard, stages: [{ ...dashboard.stages[0]!, issues: [promoted, other] }] });
    expect(html.match(/class="promoted-mark"/g)).toHaveLength(1);
    expect(html.match(/class=\"[^\"]*issue--promoted/g)).toHaveLength(1);
    const [firstCard] = html.split('data-issue-id="work/2"');
    expect(firstCard).toContain('<strong class="chip-number">43<svg class="promoted-mark"');
    expect(firstCard).toContain('aria-label="#43 (promoted) Next item: Queued"');
    expect(html.split('data-issue-id="work/2"')[1]!.split("</article>")[0]).not.toContain("romoted");
  });

  test("AC-39.3 the promoted styles use theme variables only", () => {
    const css = (/<style[^>]*>([\s\S]*?)<\/style>/.exec(renderDashboard(dashboard)) ?? [])[1] ?? "";
    const rules = css.split("}").filter((rule) => rule.includes(".issue-promoted-badge") || rule.includes(".issue--promoted") || rule.includes(".issue-promoted-mark"));
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.join("}")).toContain("var(--run)");
    expect(rules.join("}")).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });
});

describe("the delivery section of the Reports view", () => {
  test("AC-9.1 AC-17.1 AC-20.1 AC-58.1 the delivery section shows the stop-free share with its counts, the target, the change in points and who cleared the stops", () => {
    const html = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ delivery: delivery() }) });
    const section = html.slice(html.indexOf('id="report-delivery"'), html.indexOf('id="report-weeks"') > 0 ? html.indexOf("Review findings") : undefined);
    expect(section).toContain("75%");
    expect(section).toContain(">3</a> of <a");
    expect(section).toContain(">4</a> merged items");
    expect(section).toContain("90%");
    expect(section).toContain("+25 pp");
    expect(section).not.toContain("Unavailable");
    expect(section).toContain('<th scope="row">Operator</th><td><a href="/reports?period=30d&amp;figure=actor-stops&amp;value=Operator">2</a></td>');
    expect(section).toContain('<th scope="row">Not recorded</th><td><a href="/reports?period=30d&amp;figure=actor-stops&amp;value=Not%20recorded">0</a></td>');
    expect(section).toContain('<th scope="row">Not recorded</th><td><a');
    expect(section).toContain("<td>review</td>".replace("<td>review</td>", "<th scope=\"row\">review</th><td>ci.passed</td><td>2</td>"));
  });

  test("AC-16.1 with no eligible merge the share reads Unavailable, never 0%, and the target stays", () => {
    const html = renderDashboard({ ...dashboard, view: "reports", report: findingsReport() });
    const section = html.slice(html.indexOf('id="report-delivery"'), html.indexOf("Review findings"));
    expect(section).toContain('<span class="report-tile-value">Unavailable</span>');
    expect(section).not.toContain('report-tile-value">0%');
    expect(section).toContain("90%");
    expect(section).toContain("No stops began in this period");
  });

  test("AC-3.2 AC-31.1 chosen dates fill the two date inputs, leave every preset unmarked, and the without-a-person figure says it rests on available records", () => {
    const report = findingsReport({ range: { from: "2026-12-12", to: "2026-12-26" }, delivery: delivery({ withoutPersonPartial: true }) });
    const html = renderDashboard({ ...dashboard, view: "reports", report });
    expect(html).toContain('<input type="date" name="from" value="2026-12-12" required/>');
    expect(html).toContain('<input type="date" name="to" value="2026-12-26" required/>');
    expect(html).not.toContain('class="report-chip report-chip--active" aria-current="page">30 days');
    expect(html).toContain("Based on available records");
    expect(html).toContain('href="/reports?from=2026-12-12&amp;to=2026-12-26&amp;figure=cohort"');
    const complete = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ delivery: delivery() }) });
    expect(complete).not.toContain("Based on available records");
  });

  test("AC-53.1 AC-67.1 a drill-down lists its entries, marks an open stop Open and links each item", () => {
    const drilldown = {
      figure: "cause-stops", title: "Deploy stops",
      entries: [
        { repository: "alpha", number: 7, title: "<b>Seven</b>", at: "2026-12-20T10:00:00.000Z", stopId: "s1", cause: "Deploy", open: true, clearedAt: null, clearedBy: null },
        { repository: "alpha", number: 8, title: "Eight", at: "2026-12-19T10:00:00.000Z", stopId: "s2", cause: "Deploy", open: false, clearedAt: "2026-12-19T12:00:00.000Z", clearedBy: "Person" as const },
      ],
    };
    const html = renderDashboard({ ...dashboard, view: "reports", report: findingsReport({ delivery: delivery(), drilldown }) });
    expect(html).toContain("Deploy stops (2)");
    expect(html).toContain('<a href="/issues/alpha/7">#7</a>');
    expect(html).toContain("&lt;b>Seven");
    expect(html).not.toContain("<b>Seven");
    expect(html).toContain("Deploy; Open");
    expect(html).toContain("Deploy; cleared by Person");
    expect(html.match(/; Open/g)).toHaveLength(1);
  });
});

describe("the stop cause correction in the Reports drill-down", () => {
  test("AC-44 a superuser gets a cause correction form on each stop in the drill-down; a plain user does not", () => {
    const drilldown = {
      figure: "cause-stops", title: "Other stops",
      entries: [{ repository: "alpha", number: 7, title: "Seven", at: "2026-12-20T10:00:00.000Z", issueId: "github:o/alpha#7", stopId: "s1", cause: "Other", open: true, clearedAt: null, clearedBy: null }],
    };
    const report = findingsReport({ delivery: delivery(), drilldown });
    const superuser = renderDashboard({ ...dashboard, view: "reports", report, account: { id: "admin", username: "admin", role: "superuser", avatar: "🦊" } });
    expect(superuser).toContain('data-stop-cause-url="/api/issues/github%3Ao%2Falpha%237/stops/s1/cause"');
    expect(superuser).toContain('<input type="hidden" name="csrf" value="csrf-token"/>');
    expect(superuser).toContain('<option value="Needs a decision">Needs a decision</option>');
    expect(superuser).toContain('<option value="Other" selected>Other</option>');
    expect(superuser).not.toContain("Not recorded</option>");
    const reader = renderDashboard({ ...dashboard, view: "reports", report, account: { id: "reader", username: "reader", role: "user", avatar: "🦊" } });
    expect(reader).toContain("Other; Open");
    expect(reader).not.toContain("data-stop-cause-form");
  });
});

describe("Summary sections", () => {
  const quiet = (extra: Partial<IssueCardViewModel> = {}): IssueCardViewModel => ({ ...parent, blocked: false, reason: null, activity: null, cost: null, duration: null, ...extra });
  const todoItems = (...statuses: ("done" | "skipped" | "in_progress" | "pending")[]) => statuses.map((status, index) => ({ id: `t${index}`, text: `Todo ${index}`, status }));
  const todos = (...statuses: ("done" | "skipped" | "in_progress" | "pending")[]) => ({
    finished: statuses.filter((status) => status === "done" || status === "skipped").length,
    skipped: statuses.filter((status) => status === "skipped").length,
    total: statuses.length, current: null, items: todoItems(...statuses),
  });
  const gate = (stageId: string, waiting: boolean, required = true) => ({ stageId, gateId: null, kind: "board" as const, required, waiting, approvedBy: null, approvedAt: null });
  const indicator = (id: string, label: string, stateWord: string, state: "passing" | "running" | "failed" | "unknown" = "passing") => ({
    id, label, state, symbol: "✓", stateWord, progress: "1/1", detail: "ok", url: null, observedAt: "2026-10-01T00:00:00Z", reference: null, entries: [],
  });
  const ruleCases = [{ id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "p" }, { id: "T2", criterionId: "AC-2", kind: "behaviour", proves: "p" }];
  const rolled = (extra: Partial<IssueCardViewModel> = {}) => quiet({ children: [{ id: "one", repository: "sample", number: 1, title: "One", url: null, satisfied: false }], ...extra });

  test("AC-3.2: without a headline the state card's heading carries the short reason", () => {
    expect(stateCardOf(renderIssueDetails({ ...parent, stopExplanation: null, reason: "Waiting for checks" }))).toMatch(/<h3[^>]*>Waiting for checks<\/h3>/);
  });

  test("AC-3.1 render: the state card's heading carries the stop headline", () => {
    expect(stateCardOf(renderIssueDetails({ ...parent, reason: "long raw text", stopHeadline: "Review found two blocking findings" }))).toMatch(/<h3[^>]*>Review found two blocking findings<\/h3>/);
  });

  test("AC-4.2: the Approvals row counts the required approvals, None without one, and the waiting ones", () => {
    const none = headingOf(renderIssueDetails(quiet({ manualGates: [gate("review", false, false)] })), "manual-gates");
    expect(none).toContain("None");
    expect(none).not.toContain("waiting");
    expect(headingOf(renderIssueDetails(quiet({ manualGates: [gate("a", true), gate("b", true), gate("c", false), gate("d", false, false)] })), "manual-gates")).toContain("3 required, 2 waiting");
  });

  test("AC-5 and AC-6: the Todos heading counts done todos, with skipped shown separately", () => {
    const five = headingOf(renderIssueDetails(quiet({ todos: todos("done", "done", "skipped", "in_progress", "pending") })), "todos");
    expect(five).toContain("2 of 5 done");
    expect(five).not.toContain("3 of 5");
    expect(five).toContain("1 skipped");
    expect(headingOf(renderIssueDetails(quiet({ todos: todos("done", "done") })), "todos")).toContain("2 of 2 done");
    const none = headingOf(renderIssueDetails(quiet({ todos: todos("done", "in_progress", "pending") })), "todos");
    expect(none).toContain("1 of 3 done");
    expect(none).not.toContain("skipped");
  });

  test("AC-7: the criteria heading counts only recorded reviewer approval", () => {
    const row = (id: string, approved: boolean, extra = {}) => ({ id, text: id, approved, manual: false, baseSatisfiedReason: null, tests: [], ...extra });
    expect(headingOf(renderIssueDetails(quiet({ acceptanceCriteria: [row("AC-1", true), row("AC-2", false), row("AC-3", true)] })), "acceptance-criteria")).toContain("2 of 3 approved");
    const linked = { name: "t", file: "f.test.ts", line: 1, description: null, sourceUrl: null };
    expect(headingOf(renderIssueDetails(quiet({ acceptanceCriteria: [row("AC-1", false, { tests: [linked] }), row("AC-2", false, { manual: true }), row("AC-3", true)] })), "acceptance-criteria")).toContain("1 of 3 approved");
  });

  test("AC-10: the Relationships heading counts parent, blockers and children", () => {
    const rel = (number: number) => ({ id: `r${number}`, repository: "sample", number, title: `R${number}`, url: null, satisfied: false });
    expect(headingOf(renderIssueDetails(quiet({ parent: rel(1), dependencies: [rel(2), rel(3)], children: [rel(4), rel(5), rel(6)] })), "relationships")).toContain("6 related items");
    const one = headingOf(renderIssueDetails(quiet({ parent: rel(1), dependencies: [], children: [] })), "relationships");
    expect(one).toContain("1 related item");
    expect(one).not.toContain("1 related items");
  });

  test("AC-11: each indicator is its own section whose heading names its status", () => {
    const html = renderIssueDetails(quiet({ indicators: [indicator("ci", "CI", "Failing", "failed"), indicator("quality", "Quality", "Waiting", "running")] }));
    expect(html.match(/data-summary-section="indicator-/g)).toHaveLength(2);
    expect(headingOf(html, "indicator-ci")).toContain("CI");
    expect(headingOf(html, "indicator-ci")).toContain("Failing");
    expect(headingOf(html, "indicator-quality")).toContain("Waiting");
  });

  test("AC-12: the Details row shows the issue type and every field", () => {
    const both = sectionOf(renderIssueDetails(quiet({ issueType: "Feature", issueFields: [{ name: "Effort", value: "Medium" }, { name: "Area", value: "Web" }] })), "details");
    expect(both).toMatch(/<span class="source-label" data-issue-type(="true")?>Type: Feature<\/span>/);
    expect(both).toContain("Effort: Medium");
    expect(both).toContain("Area: Web");
    const fieldOnly = sectionOf(renderIssueDetails(quiet({ issueType: null, issueFields: [{ name: "Effort", value: "Medium" }] })), "details");
    expect(fieldOnly).toContain("Effort: Medium");
    expect(fieldOnly).not.toContain("data-issue-type");
    expect(sectionOf(renderIssueDetails(quiet({ issueType: "Bug", issueFields: [] })), "details")).toContain("Type: Bug");
  });

  test("AC-13: the Details row shows every source label", () => {
    const labels = sectionOf(renderIssueDetails(quiet({ labels: ["feature", "priority: high", "web"] })), "details");
    expect(labels).toContain('aria-label="Source labels"');
    for (const label of ["feature", "priority: high", "web"]) expect(labels).toContain(`<span class="source-label">${label}</span>`);
  });

  test("AC-14.2: the Details row lists only the facts that are available", () => {
    const factsOf = (html: string) => [...sectionOf(html, "details").matchAll(/<dt>([^<]*)<\/dt>/g)].map((match) => match[1]);
    expect(factsOf(renderIssueDetails(quiet({ reason: "Note from source" })))).toEqual(["Source note"]);
    const blocked = factsOf(renderIssueDetails({ ...parent, blocked: true, reason: "stopped", activity: null, duration: null, cost: "$1" }));
    expect(blocked).toContain("Usage");
    expect(blocked).not.toContain("Source note");
    expect(factsOf(renderIssueDetails(quiet({ activity: "A", cost: "$1", duration: "1s" })))).toEqual(["Current step", "Usage", "Duration"]);
    expect(sectionOf(renderIssueDetails(quiet({ issueType: null, issueFields: [], labels: [] })), "details")).toBe("");
  });

  test("AC-15: the stop card shows when blocked or explained, and is absent otherwise", () => {
    expect(stateCardOf(renderIssueDetails({ ...parent, blocked: true, reason: "Waiting for checks" }))).toContain('data-state-card="stopped"');
    expect(stateCardOf(renderIssueDetails({ ...parent, blocked: false, reason: null, stopExplanation: explanation("Fix it.") }))).toContain('data-state-card="stopped"');
    expect(renderIssueDetails(quiet())).not.toContain('data-state-card="stopped"');
  });

  test("AC-16 and AC-17: Manual gate approvals starts open only with a waiting approval", () => {
    const waiting = renderIssueDetails(quiet({ csrfToken: "t", manualGates: [gate("review", true)] }), true);
    expect(isOpen(waiting, "manual-gates")).toBe(true);
    expect(sectionOf(waiting, "manual-gates")).toContain('action="/manual-gates/approve"');
    const settled = renderIssueDetails(quiet({ manualGates: [{ ...gate("a", false), approvedBy: "admin", approvedAt: "2026-10-14T12:00:00Z" }, gate("b", false, false)] }));
    expect(sectionOf(settled, "manual-gates")).not.toBe("");
    expect(isOpen(settled, "manual-gates")).toBe(false);
  });

  test("AC-18 to AC-25: Criteria starts open and the other rows start closed", () => {
    const html = renderIssueDetails(quiet({
      working: false, todos: todos("done", "pending"), testPlan: { cases: ruleCases, constraints: { mustNotTouch: [], reuse: ["x"], redLines: [] } },
      indicators: [indicator("ci", "CI", "Passing"), indicator("quality", "Quality", "Passing")], labels: ["feature"],
    }));
    expect(isOpen(html, "acceptance-criteria")).toBe(true);
    for (const key of ["todos", "constraints", "relationships", "indicator-ci", "indicator-quality", "details"]) {
      expect(sectionOf(html, key)).not.toBe("");
      expect(isOpen(html, key)).toBe(false);
    }
    const fallback = renderIssueDetails(rolled({ testPlan: { cases: ruleCases.slice(0, 2), constraints: { mustNotTouch: [], reuse: [], redLines: [] } } }));
    expect(sectionOf(fallback, "test-plan")).not.toBe("");
    expect(isOpen(fallback, "test-plan")).toBe(false);
  });

  test("AC-26: Todos starts open while the item is worked on, and a check while it runs", () => {
    const working = renderIssueDetails(quiet({ working: true, todos: todos("done", "pending"), indicators: [indicator("ci", "CI", "Running", "running"), indicator("quality", "Quality", "Passing")] }));
    expect(isOpen(working, "todos")).toBe(true);
    expect(isOpen(working, "indicator-ci")).toBe(true);
    expect(isOpen(working, "indicator-quality")).toBe(false);
    expect(headingOf(working, "indicator-ci")).toContain("Running · 1/1");
  });

  test("AC-26.1: the Details row carries the current step", () => {
    const html = renderIssueDetails(quiet({ activity: "Running verification", duration: "3m 12s" }));
    expect(sectionOf(html, "details")).toContain("Current step");
    expect(sectionOf(html, "details")).toContain("Running verification");
  });

  test("AC-36.1: Constraints is a section of its own, outside any Test plan", () => {
    const html = renderIssueDetails(quiet({
      acceptanceCriteria: [{ id: "AC-1", text: "First", approved: false, manual: false, baseSatisfiedReason: null, tests: [] }],
      testPlan: { cases: [ruleCases[0]!], constraints: { mustNotTouch: ["a"], reuse: ["b"], redLines: ["c"] } },
    }));
    expect(sectionOf(html, "constraints")).not.toBe("");
    expect(html).not.toContain("data-test-plan");
    expect(html).not.toContain('data-summary-section="test-plan"');
    expect(sectionOf(html, "acceptance-criteria")).not.toContain("a</li>");
  });
});

describe("the Needs attention filter markup", () => {
  const crit = (id: string, over: Partial<{ approved: boolean; manual: boolean; tests: number }>) => ({
    id, text: `Text ${id}`, approved: over.approved ?? false, manual: over.manual ?? false, baseSatisfiedReason: null,
    tests: Array.from({ length: over.tests ?? 0 }, (_, i) => ({ name: `t${i}`, file: "tests/a.test.ts", line: 1, description: null, sourceUrl: null })),
  });
  const mixed = [
    crit("AC-A", { approved: true }), crit("AC-B", { tests: 1 }), crit("AC-C", {}), crit("AC-D", { approved: true, tests: 2 }),
    crit("AC-E", { manual: true }), crit("AC-F", { manual: true, approved: true }), crit("AC-G", { approved: true }),
  ];

  test("AC-1.1 and AC-10.1: starts with the filter off, every criterion listed, and counts the 5 needing attention", () => {
    const html = renderIssueDetails({ ...parent, acceptanceCriteria: mixed });
    for (const id of ["A", "B", "C", "D", "E", "F", "G"]) expect(html).toContain(`Text AC-${id}`);
    expect(html).toContain('aria-pressed="false"');
    expect(html).toMatch(/Needs attention \((<!-- -->)?5(<!-- -->)?\)/);
    expect(html).not.toContain("No criteria need attention");
  });

  test("AC-10.2: counts distinct criteria", () => {
    const html = renderIssueDetails({ ...parent, acceptanceCriteria: [crit("AC-C", {}), crit("AC-D", { approved: true, tests: 2 })] });
    expect(html).toMatch(/Needs attention \((<!-- -->)?1(<!-- -->)?\)/);
  });

  test("AC-12.1: says none need attention while still listing the criteria", () => {
    const html = renderIssueDetails({ ...parent, acceptanceCriteria: [crit("AC-D", { approved: true, tests: 1 }), crit("AC-F", { manual: true, approved: true })] });
    expect(html).toContain("No criteria need attention");
    expect(html).toMatch(/Needs attention \((<!-- -->)?0(<!-- -->)?\)/);
    expect(html).toContain("Text AC-D");
    expect(html).toContain("Text AC-F");
  });

  test("AC-12.4: no criteria keeps the existing empty message", () => {
    const html = renderIssueDetails({ ...parent, acceptanceCriteria: [] });
    expect(html).toContain("No acceptance criteria recorded.");
    expect(html).not.toContain("No criteria need attention");
  });
});

describe("the item page's facts column", () => {
  const textOf = (markup: string) => markup.replaceAll(/<[^>]*>/g, "").replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").trim();
  const factsOf = (html: string) => html.slice(html.indexOf("<aside class=\"item-facts\""), html.indexOf("</aside>", html.indexOf("<aside class=\"item-facts\"")));
  /** The rows of the facts column, in order, by their heading. */
  const rowsOf = (html: string) => [...factsOf(html).matchAll(/<details [^>]*data-summary-section="([^"]+)"[^>]*>\s*<summary class="summary-heading"><span class="summary-title">([\s\S]*?)<\/span>/g)].map((match) => ({ key: match[1]!, title: textOf(match[2]!) }));
  const titlesOf = (html: string) => rowsOf(html).map((row) => row.title);
  const one = { id: "one", repository: "sample", number: 1, title: "One", url: null, satisfied: false };
  const minimal = (extra: Partial<IssueCardViewModel> = {}): IssueCardViewModel => ({
    ...parent, labels: [], issueType: null, issueFields: [], todos: null, indicators: [], blocked: false, reason: null, activity: null, cost: null, duration: null,
    parent: null, children: [], dependencies: [], manualGates: [], ...extra,
  });
  const indicator = (title: string): IssueCardViewModel["indicators"][number] => ({ ...ciView("passing", "2/2", "✓", "passing"), id: "ci", label: title });
  const everything = minimal({
    blocked: true, reason: "Stopped here", activity: "Running", labels: ["web"], issueType: "Feature", issueFields: [{ name: "Effort", value: "Medium" }],
    dependencies: parent.dependencies,
    todos: { items: [{ id: "a", text: "First", status: "done" }, { id: "b", text: "Second", status: "pending" }], total: 3, finished: 2, skipped: 0, current: null },
    indicators: [indicator("CI")],
    manualGates: [{ stageId: "review", kind: "board", gateId: null, required: true, waiting: true, approvedBy: null, approvedAt: null }],
    testPlan: { cases: [{ id: "T1", criterionId: "AC-404", kind: "behaviour", proves: "strays" }], constraints: { mustNotTouch: ["x"], reuse: [], redLines: [] } },
  });

  test("AC-1.1: the facts stand beside the tabs, in one column outside every tab panel, and the page has no Summary tab", () => {
    const html = renderIssueDetails(everything);
    expect(html.split("data-item-facts").length - 1).toBe(1);
    expect(html.indexOf('class="item-tabs"')).toBeLessThan(html.indexOf("data-item-facts"));
    expect(html).not.toContain('data-detail-panel="summary"');
    expect(html).not.toContain('data-detail-tab="summary"');
    expect(html).not.toContain("data-summary-links");
    for (const panel of html.split('data-detail-panel="').slice(1)) expect(panel.slice(0, panel.indexOf("</section>"))).not.toContain("data-summary-section");
    expect(html).toMatch(/aria-selected="true" tabindex="0" data-detail-tab="story"/);
  });

  test("AC-2.1, AC-4.1, AC-10.2: every row appears once, in the issue's order, each with one id of its own", () => {
    const html = renderIssueDetails(everything);
    expect(titlesOf(html)).toEqual(["Criteria", "Todos", "CI", "Approvals", "Linked items", "Constraints", "Test plan", "Details"]);
    expect(rowsOf(html).map((row) => row.key)).toEqual(["acceptance-criteria", "todos", "indicator-ci", "manual-gates", "relationships", "constraints", "test-plan", "details"]);
    for (const row of rowsOf(html)) expect(html.match(new RegExp(` id="[^"]+-section-${row.key}"`, "g"))).toHaveLength(1);
    expect(html.split('class="summary-section').length - 1).toBe(rowsOf(html).length);
  });

  test("AC-2.2: two panels in one page never share an id", () => {
    const html = `${renderIssueDetails(everything)}${renderIssueDetails({ ...everything, id: "other", number: 42 })}`;
    const dialogs = html.split('<dialog class="issue-details').slice(1);
    expect(dialogs.length).toBe(2);
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]!);
    for (const dialog of dialogs) {
      const own = [...dialog.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]!);
      expect(own.filter((id, index) => own.indexOf(id) !== index)).toEqual([]);
    }
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  });

  test("AC-3.1: an item with few facts shows only those rows", () => {
    expect(titlesOf(renderIssueDetails(minimal()))).toEqual(["Criteria"]);
  });

  test("AC-3.2: a roll-up has no Criteria row", () => {
    const html = renderIssueDetails(minimal({ labels: ["web"], children: [one] }));
    expect(titlesOf(html)).toEqual(["Linked items", "Details"]);
    expect(html).not.toContain('data-summary-section="acceptance-criteria"');
  });

  test("AC-3.3: the smallest facts column (a one-child roll-up, which always has Linked items) shows one row, never an empty column", () => {
    expect(titlesOf(renderIssueDetails(minimal({ children: [one] })))).toEqual(["Linked items"]);
  });

  test("AC-4.2: a user-provided row name is escaped in its heading", () => {
    const title = "<b>x</b> & Averyveryverylongwordaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const html = renderIssueDetails(minimal({ indicators: [indicator(title)] }));
    expect(factsOf(html)).not.toContain("<b>x");
    expect(headingOf(html, "indicator-ci")).toContain("&lt;b>x&lt;/b> &amp; Averyvery");
    expect(titlesOf(html)).toContain(title);
  });
});

describe("Approval needed", () => {
  const superuser = { id: "admin", username: "admin", role: "superuser", avatar: "🦊" } as const;
  const reader = { id: "reader", username: "reader", role: "user", avatar: "🦊" } as const;
  const approval = (kind: "protected-paths" | "configured" | "entry" | "board", over: Partial<NonNullable<IssueCardViewModel["approval"]>> = {}): NonNullable<IssueCardViewModel["approval"]> => ({
    kind, stageId: "review", gateId: kind === "board" ? null : kind === "entry" ? "entry-approval" : "protectedPaths",
    reason: kind === "protected-paths" ? "This change modifies protected files, so the configuration requires a person's approval before the item leaves Review."
      : kind === "entry" ? "The configuration requires a person's approval before work starts in Review."
      : kind === "board" ? "The item's approval label requires a person's approval before it leaves Review."
      : "The configuration requires a person's approval before the item leaves Review.",
    paths: kind === "protected-paths" ? ["quality/rules.yml", "bunfig.toml"] : [],
    changeUrl: kind === "protected-paths" ? "https://example.com/pull/5" : null,
    ...(kind === "protected-paths" ? { headSha: "a1a1a1" } : {}),
    ...over,
  });
  const item = (id: string, number: number, over: Partial<IssueCardViewModel> = {}): IssueCardViewModel => ({
    ...parent, id, number, title: `Item ${number}`, csrfToken: "csrf-token", reason: null, waiting: null, working: false, needsAttention: true,
    state: "active", tone: "active", blocked: false, children: [], parent: null, manualGates: [], approval: null, ...over,
  });
  const approving = (id: string, number: number, kind: Parameters<typeof approval>[0] = "protected-paths") => item(id, number, { approval: approval(kind) });
  const blocked = item("blocked", 7, { state: "blocked", tone: "danger", blocked: true, reason: "Checks failed." });
  const followUp = item("follow", 8, { manualGates: [{ stageId: "follow-up", gateId: "followUps", kind: "follow-up", required: true, waiting: true, approvedBy: null, approvedAt: null, notes: ["Announce it."] }] });
  const question = { id: "q1", issueId: "asked", repository: "sample", repositoryColor: 1, issueNumber: 9, issueTitle: "Asked", prompt: "Which one?", reason: "Needs a choice", options: [], allowFreeText: true };
  const needsYouOf = (html: string) => html.slice(html.indexOf('<section class="needs-you"'), html.indexOf("</section>", html.indexOf('<section class="needs-you"')));
  const rowsOf = (html: string) => needsYouOf(html).split("<li ").slice(1).map((row) => `<li ${row}`);
  const board = (needsYou: IssueCardViewModel[], account: typeof superuser | typeof reader = superuser, questions: unknown[] = []) =>
    renderDashboard({ ...dashboard, needsYou, questions: questions as never, account, selectedIssue: null, stages: dashboard.stages });
  const rowClasses = (html: string) => rowsOf(html).map((row) => /needs-you-item--(approval|follow-up|question)/.exec(row)?.[1] ?? "stopped");

  test("an approval row is headed Approval needed, has the approval marker and no stop marker", () => {
    const rows = rowsOf(board([approving("a", 1), blocked]));
    const row = rows.find((candidate) => candidate.includes("needs-you-item--approval"))!;
    expect(row).toContain("Approval needed");
    expect(row).toContain('class="needs-you-approval" aria-hidden="true"');
    expect(row).not.toContain("andon--stop");
    expect(rows.find((candidate) => candidate.includes("#7"))).toContain("andon andon--stop");
  });

  test("approval rows come first, whatever the order of needsYou", () => {
    const html = board([blocked, followUp, approving("a", 1), approving("b", 2, "entry")], superuser, [question]);
    expect(rowClasses(html)).toEqual(["approval", "approval", "stopped", "follow-up", "question"]);
    expect(rowClasses(board([blocked, approving("a", 1)]))[0]).toBe("approval");
  });

  test("an approval item counts once, and each kind adds once", () => {
    const one = board([approving("a", 1)]);
    expect(one).toContain('data-count="1"');
    expect(one).toContain("(1)");
    expect(rowsOf(one)).toHaveLength(1);
    expect(renderDashboard({ ...dashboard, view: "team", needsYou: [approving("a", 1)], questions: [] })).toContain("<strong>1</strong> Needs you");
    const all = board([approving("a", 1), approving("b", 2, "entry"), blocked, followUp], superuser, [question]);
    expect(all).toContain('data-count="5"');
    expect(all).toContain("(5)");
    expect(renderDashboard({ ...dashboard, view: "team", needsYou: [approving("a", 1), approving("b", 2, "entry"), blocked, followUp], questions: [question] as never })).toContain("<strong>5</strong> Needs you");
    expect(rowsOf(all)).toHaveLength(5);
  });

  test("a superuser's row has a primary Approve button whose form carries the gate, and the head only for protected paths", () => {
    const field = (row: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(row)?.[1];
    for (const [kind, gateId, head] of [["protected-paths", "protectedPaths", "a1a1a1"], ["configured", "protectedPaths", undefined], ["entry", "entry-approval", undefined], ["board", undefined, undefined]] as const) {
      const row = rowsOf(board([approving("a", 1, kind)]))[0]!;
      expect(row).toContain('action="/manual-gates/approve"');
      expect(row).toMatch(/<button type="submit" class="approval-approve action-button action-button--primary">Approve<\/button>/);
      expect(row).not.toContain("action-button--secondary\">Approve");
      expect(field(row, "csrf")).toBe("csrf-token");
      expect(field(row, "issueId")).toBe("a");
      expect(field(row, "stageId")).toBe("review");
      expect(field(row, "gateId")).toBe(gateId);
      expect(field(row, "headSha")).toBe(head);
    }
  });

  test("the row names the reason, the matched files as text and links the change request", () => {
    const row = rowsOf(board([item("a", 1, { approval: approval("protected-paths", { paths: ["quality/<script>x</script>.yml"] }) })]))[0]!;
    expect(row).toContain("modifies protected files");
    expect(row).toContain("quality/&lt;script>x&lt;/script>.yml");
    expect(row).not.toContain("<script>x</script>");
    expect(row).toContain('<a href="https://example.com/pull/5"');
    expect(rowsOf(board([approving("b", 2, "entry")]))[0]).not.toContain("<a href=\"https://");
  });

  test("a user who is not a superuser sees the reason and that a superuser must approve, with no Approve button", () => {
    for (const kind of ["protected-paths", "configured", "entry", "board"] as const) {
      const row = rowsOf(board([approving("a", 1, kind)], reader))[0]!;
      expect(row).toContain("Approval needed");
      expect(row).toContain(approval(kind).reason);
      expect(row).toMatch(/a superuser must approve/i);
      expect(row).not.toContain('action="/manual-gates/approve"');
      expect(row).not.toContain(">Approve</button>");
    }
  });

  test("a waiting Follow-ups acknowledgement stays a follow-up row, with no banner", () => {
    const html = renderDashboard({ ...dashboard, needsYou: [followUp], questions: [], selectedIssue: followUp, account: superuser });
    expect(rowClasses(html)).toEqual(["follow-up"]);
    expect(needsYouOf(html)).toContain(">Done</button>");
    expect(html).not.toContain("Approval needed");
    expect(html).not.toContain("data-approval-banner");
  });

  test("the item page shows the banner under the track, before the tabs and the facts, with the same reason, files and link, and Approve for a superuser", () => {
    const selected = item("a", 1, { approval: approval("protected-paths"), activity: "review", stageBadge: { name: "Review", icon: null } });
    const html = renderIssueDetails(selected, true);
    const banner = html.slice(html.indexOf("data-approval-banner"), html.indexOf("</section>", html.indexOf("data-approval-banner")));
    expect(html).toContain('data-state-card="approval" data-approval-banner');
    expect(banner).toContain(">Approve protected files</h3>");
    expect(banner).toContain('<code class="approval-head"> a1a1a1</code>');
    expect(banner).toContain(approval("protected-paths").reason);
    expect(banner).toContain("quality/rules.yml");
    expect(banner).toContain("bunfig.toml");
    expect(banner).toContain('<a href="https://example.com/pull/5"');
    expect(banner).toMatch(/class="approval-approve action-button action-button--primary">Approve<\/button>/);
    expect(banner).toContain('name="headSha" value="a1a1a1"');
    expect(html.indexOf("data-approval-banner")).toBeGreaterThan(html.indexOf('class="details-header"'));
    expect(html.indexOf("data-approval-banner")).toBeLessThan(html.indexOf('class="item-body"'));
  });

  test("the approval card's headline names what the approval lets the item do", () => {
    const headline = (kind: "entry" | "board" | "configured", over: Partial<IssueCardViewModel> = {}) => renderIssueDetails(item("a", 1, { approval: approval(kind), ...over }), true).match(/data-state-card="approval"[^]*?<h3[^>]*>([^<]*)<\/h3>/)?.[1];
    expect(headline("entry")).toBe("Approve to start Review");
    expect(headline("board", { stage: "review", stageBadge: { name: "Code review", icon: null } })).toBe("Approve to leave Code review");
    expect(headline("configured")).toBe("Approve to leave Review");
  });

  test("a non-superuser's banner has the reason and the superuser notice and no Approve", () => {
    const html = renderIssueDetails(item("a", 1, { approval: approval("entry") }), false);
    const banner = html.slice(html.indexOf("data-approval-banner"), html.indexOf("</section>", html.indexOf("data-approval-banner")));
    expect(banner).toContain(approval("entry").reason);
    expect(banner).toMatch(/a superuser must approve/i);
    expect(banner).not.toContain("<form");
    expect(banner).not.toContain("Approve</button>");
  });

  test("a stopped item, a running item and a follow-up have no banner", () => {
    for (const issue of [{ ...blocked, manualGates: [] }, item("r", 3, { working: true }), followUp]) {
      expect(renderIssueDetails(issue, true)).not.toContain("data-approval-banner");
    }
  });

  test("an item awaiting approval stands at its station as Needs you, without a chip under the track", () => {
    const board = (issue: IssueCardViewModel) => renderDashboard({ ...dashboard, backlog: [], stages: [{ ...dashboard.stages[0]!, issues: [issue] }], needsYou: [], questions: [] });
    const chip = (html: string, id: string) => html.includes(`data-issue-id="${id}"`)
      ? html.slice(html.lastIndexOf("<article", html.indexOf(`data-issue-id="${id}"`)), html.indexOf("</article>", html.indexOf(`data-issue-id="${id}"`)))
      : "";
    const withApproval = board({ ...approving("a", 1), boardState: "needs-you" });
    expect(chip(withApproval, "a")).toBe("");
    expect(withApproval).toContain('class="track-station track-station--needs-you" data-station="stage:build"');
    const queued = board({ ...item("q", 2, { needsAttention: false, waiting: { kind: "queued", reason: "repo slots 1/1 busy" } as never }), boardState: "waiting" });
    expect(chip(queued, "q")).toContain('data-board-state="waiting"');
    expect(queued).not.toContain("Approval needed");
    const stopped = board({ ...blocked, boardState: "needs-you" });
    expect(chip(stopped, "blocked")).toBe("");
    expect(stopped).not.toContain("Approval needed");
  });

  test("the approval styles use only CSS variables for colour", () => {
    const rules = dashboardCss.split("}").filter((rule) => rule.includes("approval")).map((rule) => `${rule}}`);
    for (const selector of ["needs-you-approval", "needs-you-item--approval", "approval-reason", "approval-badge"]) {
      expect(rules.some((rule) => rule.includes(`.${selector}`))).toBe(true);
    }
    for (const rule of rules) {
      const body = rule.slice(rule.indexOf("{") + 1);
      expect(body).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(/);
      for (const declaration of body.split(";")) {
        const [property, value] = declaration.split(/:(.+)/);
        if (property && /color|background|border/.test(property) && value && !/^\s*(\d|none|0|solid|dashed|inherit|transparent)/.test(value) ) {
          expect(value).toMatch(/var\(--/);
        }
      }
    }
  });
});

const cardIssue = (over: Partial<IssueCardViewModel> = {}): IssueCardViewModel => ({
  ...parent, state: "active", blocked: false, reason: null, stopExplanation: null, waiting: null, working: false, paused: false, repositoryPaused: false,
  dependencies: [], children: [], approval: null, manualGates: [], todos: null, activity: null, csrfToken: "csrf", ...over,
});
const cardQuestion: QuestionViewModel = {
  id: "q-1", issueId: "parent", repository: "sample", repositoryColor: 1, issueNumber: 41, issueTitle: "Build", prompt: "Which layout should the page use?",
  reason: "The issue names two layouts.", options: [{ id: "compact", label: "Compact", description: "One column" }, { id: "wide", label: "Wide" }], allowFreeText: true, answerError: null,
};
const cardRun = (over: Partial<ActiveRunViewModel> = {}): ActiveRunViewModel => ({
  id: "run-1", issueId: "parent", repository: "sample", repositoryColor: 1, issueNumber: 41, issueTitle: "Build", stageId: "implementation", kind: "agent", startedAt: "2026-12-30T10:00:00Z", agent: "Kaveh", ...over,
});
const cardTodos = (statuses: readonly IssueTodosViewModel["items"][number]["status"][]): IssueTodosViewModel => ({
  finished: statuses.filter((status) => status === "done").length, total: statuses.length, skipped: statuses.filter((status) => status === "skipped").length,
  current: "Write the parser", items: statuses.map((status, index) => ({ id: `t${index}`, text: `Todo ${index}`, status })),
});
const renderCard = (issue: IssueCardViewModel, live: StateCardLive = {}, canManage = true) => renderToString(h(StateCard, { issue, id: "item", canManage, live }));
const cardKind = (html: string) => html.match(/data-state-card="([^"]+)"/)?.[1] ?? null;

describe("the item page's state cards for a person's decision, a run and a parent", () => {
  test("an agent's question shows its prompt, reason and options, and an Answer form for a superuser", () => {
    const html = renderCard(cardIssue({ blocked: true }), { question: cardQuestion });
    expect(cardKind(html)).toBe("question");
    expect(html).toContain(">Which layout should the page use?</h3>");
    expect(html).toContain("The issue names two layouts.");
    expect(html).toContain('action="/questions/q-1/answer"');
    expect(html).toContain('<span class="option-description">One column</span>');
    expect(html).toContain("data-answer-free-text");
    expect(html).toContain(">Answer</button>");
  });

  test("a reader who is not a superuser sees the question without the form, and a recorded answer error replaces it", () => {
    expect(renderCard(cardIssue(), { question: cardQuestion }, false)).not.toContain("<form");
    const failed = renderCard(cardIssue(), { question: { ...cardQuestion, answerError: "The question has no valid choice." } });
    expect(failed).toContain('<p role="alert">The question has no valid choice.</p>');
    expect(failed).not.toContain("<form");
  });

  test("follow-ups show their notes and Done instead of a stop", () => {
    const html = renderCard(cardIssue({ blocked: true, manualGates: [{ stageId: "cleanup", gateId: "follow-ups", kind: "follow-up", notes: ["Rotate the key", "Tell support"], required: true, waiting: true, approvedBy: null, approvedAt: null }] }));
    expect(cardKind(html)).toBe("follow-up");
    expect(html).toContain(">Follow-ups to do</h3>");
    expect(html).toContain("<li>Rotate the key</li><li>Tell support</li>");
    expect(html).toContain('<input type="hidden" name="gateId" value="follow-ups"/>');
    expect(html).toContain(">Done</button>");
  });

  test("a running item names its agent, the time and the worker, and its current todo with a block per todo", () => {
    const html = renderCard(cardIssue({ working: true, todos: cardTodos(["done", "done", "in_progress", "pending", "skipped"]) }), { run: cardRun({ machine: "worker-2" }) });
    expect(cardKind(html)).toBe("working");
    expect(html).toContain('<span class="state-card-badge" aria-hidden="true">K</span><strong>Kaveh</strong>');
    expect(html).toContain('datetime="2026-12-30T10:00:00Z"');
    expect(html).toContain(" · on worker-2");
    expect(html).toContain(">Write the parser</h3>");
    expect(html).toContain("<p>2 of 5 done, 1 skipped</p>");
    expect([...html.matchAll(/data-todo-block="([a-z_]+)"/g)].map((match) => match[1])).toEqual(["done", "done", "in_progress", "pending", "skipped"]);
  });

  test("more than twenty todos make one bar, and a script step on the coordinator shows the gear and no machine", () => {
    const html = renderCard(cardIssue({ working: true, activity: "Running tests", todos: cardTodos([...Array.from({ length: 15 }, () => "done" as const), ...Array.from({ length: 6 }, () => "pending" as const)]) }), { run: cardRun({ agent: null, machine: "coordinator" }) });
    expect(html).toContain('<div class="todo-bar" role="img" aria-label="15 of 21 done"><span style="width:71%;"></span></div>');
    expect(html).not.toContain("data-todo-block");
    expect(html).toContain('<span class="state-card-badge" aria-hidden="true">⚙</span><strong>Conveyor</strong>');
    expect(html).not.toContain(" · on ");
  });

  test("a running item without todos shows only what it does", () => {
    const html = renderCard(cardIssue({ working: true, activity: "Reviewing the change" }), { run: cardRun() });
    expect(html).toContain(">Reviewing the change</h3>");
    expect(html).not.toContain("data-todo-progress");
  });

  test("a waiting item's card shows one block per check of a running CI with its progress, and none once CI has finished", () => {
    const entry = (name: string, state: string) => ({ name, state, url: null, startedAt: null, durationMs: null, live: false });
    const ci = (state: "running" | "passing") => ({ id: "ci", label: "CI", state, symbol: "◌", stateWord: "Running", progress: "1 running", detail: "1 running · 1/4 passed", url: null, observedAt: "2026-10-01T00:00:00Z", reference: null,
      entries: [entry("lint", "passed"), entry("test", "running"), entry("build", "queued"), entry("e2e", "failure")] });
    const waiting = { kind: "waiting" as const, reason: "Waiting for CI", since: "2026-10-01T00:00:00Z", nextCheckAt: null, deadline: null };
    const html = renderCard(cardIssue({ waiting, indicators: [ci("running")] }));
    expect(cardKind(html)).toBe("waiting");
    expect(html).toContain("<p>CI · 1 running</p>");
    expect([...html.matchAll(/class="todo-block todo-block--([a-z_]+)" title="([^"]+)"/g)].map((match) => `${match[1]}:${match[2]}`)).toEqual(["done:lint: passed", "in_progress:test: running", "pending:build: queued", "failed:e2e: failure"]);
    expect(renderCard(cardIssue({ waiting, indicators: [ci("passing")] }))).not.toContain("data-state-checks");
  });

  test("a parent lists its children with how many are done, after its stop card when it is stopped, and none once done", () => {
    const child = (number: number, over: Partial<IssueCardViewModel["children"][number]> = {}) => ({ id: `c${number}`, repository: "sample", number, title: `Part ${number}`, url: null, satisfied: false, ...over });
    const children = [child(51, { satisfied: true, station: { index: 4, count: 4, name: "Done" } }), child(52, { signal: "stop" as const, state: "Blocked", station: { index: 2, count: 4, name: "Review" } }), child(53, { signal: "run" as const })];
    const html = renderIssueDetails(cardIssue({ children, blocked: true, reason: "A child stopped" }));
    const parentCard = html.slice(html.indexOf('data-state-card="parent"'));
    expect(html.indexOf('data-state-card="stopped"')).toBeLessThan(html.indexOf('data-state-card="parent"'));
    expect(parentCard).toContain(">1 of 3 parts done</h3>");
    expect([...parentCard.matchAll(/class="child-mark child-mark--([a-z]+)" aria-label="([^"]+)"/g)].map((match) => `${match[1]}:${match[2]}`)).toEqual(["done:Done", "stop:Blocked", "run:Open"]);
    // Each child has a small track, filled up to its own station, and the stage name.
    expect(parentCard).toContain('<a href="/issues/sample/52">#52</a> Part 52<span class="child-track" aria-hidden="true"><span class="child-track-dot child-track-dot--passed"></span><span class="child-track-dot child-track-dot--passed"></span><span class="child-track-dot child-track-dot--here"></span><span class="child-track-dot"></span></span><span class="state-card-note">Review</span>');
    expect(renderIssueDetails(cardIssue({ children, state: "done" }))).not.toContain('data-state-card="parent"');
  });
});

describe("the board's track", () => {
  test("the track draws Backlog, every stage and Done, each with its count, fill, width and moving dashes", () => {
    const at = (boardState: NonNullable<IssueCardViewModel["boardState"]>, id: string): IssueCardViewModel => ({ ...backlogIssue, id, boardState });
    const stage = (id: string, issues: IssueCardViewModel[]) => ({ ...dashboard.stages[0]!, id: `stage:${id}`, name: `Stage ${id}`, issues, totalIssues: issues.length });
    const html = renderDashboard({
      ...dashboard,
      backlog: [],
      stages: [
        stage("plan", [at("needs-you", "a"), at("working", "b")]),
        stage("build", [at("working", "c"), at("working", "d"), at("working", "e"), at("blocked", "f")]),
        stage("check", [at("waiting", "g")]),
        // An open parent stands at its station only when it needs you.
        stage("ship", [{ ...at("waiting", "h"), children: [{ id: "part", repository: "sample", number: 9, title: "Part", url: null, satisfied: false }] }]),
      ],
      done: { ...dashboard.done, totalIssues: 7 },
    });
    const track = html.slice(html.indexOf('<div class="track"'), html.indexOf("<dialog", html.indexOf('<div class="track"')));
    const station = (id: string) => track.slice(track.indexOf(`data-station="${id}"`), track.indexOf("</li>", track.indexOf(`data-station="${id}"`)));
    expect(track).toContain("grid-template-columns:minmax(56px,0.48fr) minmax(92px,1.25fr) minmax(92px,2.1fr) minmax(92px,1fr) minmax(56px,0.48fr) minmax(92px,0.6fr)");
    expect(track).toMatch(/class="track-station track-station--none track-station--empty" data-station="backlog"/);
    expect(station("backlog")).toContain('<span class="track-name">Backlog</span>');
    expect(station("backlog")).not.toContain("track-count");
    expect(track).toContain('class="track-station track-station--needs-you" data-station="stage:plan"');
    expect(track).toContain('class="track-station track-station--working" data-station="stage:build"');
    expect(track).toContain('class="track-station track-station--none" data-station="stage:check"');
    expect(track).toContain('class="track-station track-station--none track-station--empty" data-station="stage:ship"');
    expect(station("stage:build")).toContain('data-board-line-count="stage:build" data-board-total="4" data-board-matching="4">4</strong><span class="sr-only"> items at </span><span class="track-name">Stage build</span>');
    expect(station("done")).toContain('data-board-line-count="done" data-board-total="7" data-board-matching="1">7</strong>');
    // Dashes lead into a station where work runs: the end of the piece before it and its own first half.
    expect(station("backlog")).toContain('class="track-rail track-rail--belt-out"');
    expect(station("stage:plan")).toContain('class="track-rail track-rail--belt-in track-rail--belt-out"');
    expect(station("stage:check")).toContain('class="track-rail"');
    // The name and count are one button that opens the station's dialog.
    expect(station("stage:check")).toContain('<button type="button" class="track-station-button card-open" data-dialog-open="stage-info-stage-check" aria-haspopup="dialog">');
    expect(html).toContain('id="stage-info-stage-check"');
  });

  test("Done's panel lists the finished items that pass the filters", () => {
    const finished = (id: string, number: number, title: string): IssueCardViewModel => ({ ...completedIssue, id, number, title });
    const issues = [finished("a", 61, "Login page"), finished("b", 62, "Logout")];
    const html = renderDashboard({ ...dashboard, done: { ...dashboard.done, issues, totalIssues: 2 }, boardFilters: { repositories: [], q: "login", state: null } });
    const panel = html.slice(html.indexOf('id="stage-info-done"'), html.indexOf("</dialog>", html.indexOf('id="stage-info-done"')));
    expect(panel).toContain("<strong>#61</strong> Login page");
    expect(panel).not.toContain("#62");
  });

  test("under a station: working cards, then three blocked and three waiting chips, the rest counted; its dialog lists them all by state", () => {
    const at = (boardState: NonNullable<IssueCardViewModel["boardState"]>, id: string, extra: Partial<IssueCardViewModel> = {}): IssueCardViewModel => ({ ...backlogIssue, id, number: Number(id), title: `Item ${id}`, boardState, ...extra });
    const dependency = { id: "dep", repository: "sample", number: 1080, title: "Dep", url: null, satisfied: false };
    const ci = { id: "ci", label: "CI", state: "running" as const, symbol: "●", stateWord: "running", progress: "9/14", detail: "", url: null, observedAt: "2026-12-30T10:00:00Z", reference: null, entries: [] };
    const issues = [
      at("working", "1", { working: true }), at("working", "2", { working: true }), at("working", "3", { working: true }),
      ...["11", "12", "13", "14"].map((id) => at("blocked", id, { dependencies: [dependency] })),
      at("waiting", "21", { waiting: { kind: "waiting", reason: "Waiting for CI", since: "2026-12-30T10:00:00Z", nextCheckAt: null, deadline: null }, indicators: [ci] }),
      ...["22", "23", "24", "25"].map((id) => at("waiting", id)),
      at("needs-you", "31"),
    ];
    const html = renderDashboard({
      ...dashboard,
      repositories: [{ ...dashboard.repositories[0]!, id: "sample" }, { ...dashboard.repositories[0]!, id: "other" }],
      activeWork: { ...dashboard.activeWork, runs: [{ ...dashboard.activeWork.runs[0]!, issueId: "1", agent: "Kaveh", startedAt: "2026-12-30T09:00:00Z" }] },
      backlog: [],
      stages: [{ ...dashboard.stages[0]!, id: "stage:build", name: "Build", issues, totalIssues: issues.length }],
    });
    const items = html.slice(html.indexOf('<div class="station-items">'), html.indexOf("</div></li>", html.indexOf('<div class="station-items">')));
    const dialog = html.slice(html.indexOf('id="stage-info-stage-build"'), html.indexOf("</dialog>", html.indexOf('id="stage-info-stage-build"')));

    // More than two working cards stand in two columns; a card shows the agent, the time and, with several repositories, its repository.
    expect(items).toContain('<ol class="work-cards work-cards--two">');
    expect(items).toContain('<span class="work-badge" aria-hidden="true">K</span><strong class="chip-number">1</strong><time class="work-time" datetime="2026-12-30T09:00:00Z" data-relative-time="true">…</time>');
    expect(items).toContain('data-sentence="Kaveh" data-sentence-since="2026-12-30T09:00:00Z"');
    expect(items).toContain('<span class="work-repository">sample</span>');
    // Three blocked chips, then the rest as a count that opens the dialog.
    expect(items.match(/class="issue chip chip--blocked/g)).toHaveLength(3);
    expect(items).toContain('aria-label="1 more blocked at Build">+1 blocked</button>');
    // Three waiting chips, CI first with its progress, then thin lines for the rest.
    expect(items.match(/class="issue chip chip--waiting/g)).toHaveLength(3);
    expect(items).toContain('class="issue chip chip--waiting chip--ci repo-color-1" data-issue-id="21"');
    expect(items).toContain('<span class="chip-reason">9/14</span>');
    expect(items).toContain('<span class="station-more-lines" aria-hidden="true"><i></i><i></i></span>+2</button>');
    // An item that needs you is not drawn under the track.
    expect(items).not.toContain('data-issue-id="31"');
    // The dialog lists every item, grouped by state, each a link to its page.
    expect(dialog).toContain('<section class="station-group" aria-label="Needs you"><h3>Needs you <span>1</span></h3>');
    expect(dialog).toContain('<h3>Working <span>3</span></h3>');
    expect(dialog).toContain('<h3>Blocked <span>4</span></h3>');
    expect(dialog).toContain('<h3>Waiting <span>5</span></h3>');
    expect(dialog).toContain('<a class="station-panel-link" href="/issues/sample/14"><strong>#14</strong> Item 14</a>');
  });
});
