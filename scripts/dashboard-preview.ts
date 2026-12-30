#!/usr/bin/env bun
// A local preview of the dashboard: the real web routes and browser application over a mocked
// board, with no service, GitHub or agents behind it. It restarts whenever a file of the
// dashboard (src/web, src/plugins/dashboard) or this script changes; reload the page to see it.
//
// Usage: bun run scripts/dashboard-preview.ts [--port 7790]
// Sign in as preview / preview-password. From Windows, open http://127.0.0.1:7790 (localhost tries IPv6 first).

import { readdirSync, statSync } from "node:fs";
import path from "node:path";

import type { ExplanationOption, StopExplanationView } from "../src/core/stop-explanation";
import { DashboardFeed } from "../src/plugins/dashboard/feed";
import { createWebAuth, hashPassword } from "../src/web/auth";
import { normalizeDashboard } from "../src/web/model";
import { createWebHandler } from "../src/web/server";
import type {
  DashboardViewModel,
  IssueCardViewModel,
  IssueRelationViewModel,
  QuestionViewModel,
  StageActorViewModel,
  StageColumnViewModel,
} from "../src/web/types";
import { fakeCommandBus } from "../tests/support/web-commands";

const USERNAME = "preview";
const PASSWORD = "preview-password";
const portFlag = process.argv.indexOf("--port");
const port = portFlag >= 0 ? Number(process.argv[portFlag + 1]) : 7790;

const ROOT = path.join(import.meta.dir, "..");

/** The newest modification time among the dashboard's files and this script. */
function sourceStamp(): number {
  const files = ["src/web", "src/plugins/dashboard"].flatMap((folder) =>
    readdirSync(path.join(ROOT, folder), { recursive: true, encoding: "utf8" }).map((file) => path.join(ROOT, folder, file)));
  return Math.max(...[...files, import.meta.path].map((file) => statSync(file).mtimeMs));
}

/** Runs the preview in a child and starts a fresh one whenever a source file changes. */
function supervise(): void {
  let child: ReturnType<typeof Bun.spawn> | null = null;
  const start = () => {
    child = Bun.spawn([process.execPath, "run", import.meta.path, "--serve", "--port", String(port)], { stdout: "inherit", stderr: "inherit" });
  };
  const restart = () => {
    const previous = child;
    child = null;
    previous?.kill("SIGTERM");
    void (previous?.exited ?? Promise.resolve()).then(start);
  };
  start();
  // File events do not reach WSL for a checkout on a Windows drive, so the dashboard's files are polled.
  let stamp = sourceStamp();
  setInterval(() => {
    const next = sourceStamp();
    if (next === stamp) return;
    stamp = next;
    console.log("Source changed: restarting the preview.");
    restart();
  }, 1000);
  process.on("SIGINT", () => {
    child?.kill("SIGTERM");
    process.exit(0);
  });
}

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const later = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const REPOSITORIES = [
  { id: "web-app", address: "owner/web-app", color: 1 },
  { id: "api", address: "owner/api", color: 2 },
  { id: "mobile", address: "owner/mobile", color: 3 },
] as const;
type RepositoryId = (typeof REPOSITORIES)[number]["id"];

const agent = (name: string, title: string): StageActorViewModel => ({ type: "agent", name, title });
const script = (name: string): StageActorViewModel => ({ type: "script", name, title: null });

const STAGES: ReadonlyArray<{ id: string; name: string; icon: string; description: string; actors: StageActorViewModel[] }> = [
  { id: "refinement", name: "Refinement", icon: "🧭", description: "Turns a request into acceptance criteria.", actors: [agent("Laleh", "Product Owner"), agent("Darya", "Product Owner")] },
  { id: "planning", name: "Planning", icon: "🗺️", description: "Splits large items into parts.", actors: [agent("Sina", "Planner")] },
  { id: "implementation", name: "Implementation", icon: "🛠️", description: "Writes the change and its tests.", actors: [agent("Kaveh", "Developer"), agent("Nima", "Developer")] },
  { id: "review", name: "Review", icon: "🔍", description: "Reviews the change against its criteria.", actors: [agent("Roya", "Reviewer")] },
  { id: "ci-gate", name: "CI Gate", icon: "🚦", description: "Waits for the checks to pass.", actors: [script("checks")] },
  { id: "merge", name: "Merge", icon: "🔀", description: "Merges the change.", actors: [script("merge")] },
  { id: "deploy", name: "Deploy", icon: "🚀", description: "Deploys to staging.", actors: [script("deploy")] },
  { id: "verify", name: "Verify", icon: "✅", description: "Checks the deployed change.", actors: [agent("Mina", "Tester")] },
];

let nextNumber = 100;
const items: IssueCardViewModel[] = [];
const questions: QuestionViewModel[] = [];

function card(repository: RepositoryId, title: string, stage: string | null, overrides: Partial<IssueCardViewModel> = {}): IssueCardViewModel {
  const number = nextNumber++;
  const color = REPOSITORIES.find((entry) => entry.id === repository)!.color;
  const item: IssueCardViewModel = {
    id: `github:owner/${repository}#${number}`, repository, repositoryPaused: false, repositoryColor: color, number, title,
    url: `https://github.com/owner/${repository}/issues/${number}`, state: "active", labels: ["conveyor"], issueType: null, issueFields: [],
    acceptanceCriteria: [
      { id: "AC-1", text: "The change does what the title says.", approved: true, manual: false, baseSatisfiedReason: null, tests: [] },
      { id: "AC-2", text: "Existing behaviour keeps working.", approved: false, manual: false, baseSatisfiedReason: null, tests: [] },
    ],
    todos: null, indicators: [], activity: null, reason: null, cost: "$1.20", duration: "14m", stateChangedAt: ago(30 + (number % 7) * 25),
    waiting: null, blocked: false, inconsistent: false, closable: false, noSplit: false, tone: "active", parent: null, children: [], dependencies: [],
    working: false, needsAttention: false, retryable: false, paused: false, pausable: true, promoted: false, promotable: true, resumable: false,
    resumableRollup: false, stoppedRollup: false, stage, searchActors: STAGES.find((entry) => entry.id === stage)?.actors ?? [],
    ...overrides,
  };
  items.push(item);
  return item;
}

function relation(item: IssueCardViewModel, extra: Partial<IssueRelationViewModel> = {}): IssueRelationViewModel {
  return { id: item.id, repository: item.repository, number: item.number, title: item.title, url: item.url, satisfied: item.state === "done", ...extra };
}

const todos = (done: number, total: number, current: string): IssueCardViewModel["todos"] => ({
  finished: done, total, percent: Math.floor((done / total) * 100), skipped: 0, current,
  items: Array.from({ length: total }, (_, index) => ({ id: `t${index}`, text: index === done ? current : `Step ${index + 1}`, status: index < done ? "done" as const : index === done ? "in_progress" as const : "pending" as const })),
});

const ci = (state: "running" | "passing" | "failed", progress: string): IssueCardViewModel["indicators"] => [{
  id: "ci", label: "CI", state, symbol: state === "passing" ? "✓" : state === "failed" ? "✕" : "●", stateWord: state === "passing" ? "Passing" : state === "failed" ? "Failed" : "Running",
  progress, detail: `${progress} checks`, url: null, observedAt: ago(2), reference: null, entries: [],
}];

const option = (id: string, label: string, kind: ExplanationOption["kind"], recommended: boolean): ExplanationOption => ({
  id, label, kind, action: label, cost: kind === "retry-now" ? "One more agent run" : "None", recommended, recommendedReason: recommended ? "The failure looks transient." : null, delayMinutes: null, stage: null,
});

function stop(whatHappened: string, why: string, cause: string | null): StopExplanationView {
  return {
    stopId: `stop-${nextNumber}`, source: "operator", whatHappened, why, certainty: "likely", cause,
    holdsUp: { waiting: [], summary: "Nothing else waits on it." }, whoActs: "You decide how it continues.", retryAt: null,
    options: [option("retry", "Retry now", "retry-now", true), option("pause", "Pause it", "pause", false)],
  };
}

function stopped(repository: RepositoryId, title: string, stage: string, headline: string, explanation: StopExplanationView | null): IssueCardViewModel {
  return card(repository, title, stage, {
    state: "needs-intervention", tone: "danger", blocked: true, needsAttention: true, retryable: true, reason: headline, stopHeadline: headline, stopExplanation: explanation,
  });
}

// Refinement: an agent at work, an agent's question, an item waiting for a slot.
card("web-app", "Let people export their reports as CSV", "refinement", { working: true, activity: "refinement · running", stateChangedAt: ago(6) });
const asked = card("mobile", "Offline mode for the reading list", "refinement", { state: "needs-input", tone: "warning", blocked: true, needsAttention: true, pausable: false });
questions.push({
  id: "q-1", issueId: asked.id, repository: asked.repository, repositoryColor: asked.repositoryColor, issueNumber: asked.number, issueTitle: asked.title,
  prompt: "Should offline articles expire after a while, or stay until the reader removes them?", reason: "The request does not say how long saved articles are kept.",
  options: [{ id: "expire", label: "Expire after 30 days" }, { id: "keep", label: "Keep until removed" }], allowFreeText: true,
});
card("api", "Rate-limit the public search endpoint", "refinement", { waiting: { kind: "queued", reason: "Waiting for a free agent slot", since: ago(12), nextCheckAt: null, deadline: null } });

// Planning: a parent being split.
const parent = card("web-app", "New billing settings page", "planning", { working: true, activity: "planning · running", stateChangedAt: ago(3) });

// Implementation: several agents at work, one blocked by another item, one stopped.
const schema = card("api", "Add the invoices table and its migration", "implementation", {
  working: true, activity: "implementation · running", todos: todos(3, 6, "Write the migration test"), stateChangedAt: ago(41), machine: "coordinator",
});
card("web-app", "Show the invoice list in billing settings", "implementation", {
  state: "active", waiting: { kind: "waiting", reason: `Blocked by #${schema.number}`, since: ago(40), nextCheckAt: null, deadline: null },
  dependencies: [relation(schema, { signal: "run", state: "Working" })], parent: relation(parent),
});
card("mobile", "Fix the crash when rotating the reader", "implementation", { working: true, activity: "implementation · running", todos: todos(1, 4, "Reproduce the crash in a test"), stateChangedAt: ago(12) });
card("web-app", "Dark mode for the settings pages", "implementation", { working: true, activity: "implementation · running", todos: todos(5, 5, "Final check"), stateChangedAt: ago(73) });
stopped("api", "Retry failed webhook deliveries", "implementation", "Tests failed: 3 of 212 failed in webhooks.test.ts",
  stop("The implementer's tests failed three times in a row.", "The webhook retry test waits on a real clock and times out on the slow runner.", "A timing-dependent test"));
card("mobile", "Pull to refresh on the inbox", "implementation", { paused: true, state: "paused", tone: "warning", pausable: false, resumable: true, reason: "Paused by operator" });

// Review: a reviewer at work and an approval to give.
card("web-app", "Keyboard shortcuts for the editor", "review", { working: true, activity: "review · running", stateChangedAt: ago(9), indicators: ci("passing", "12/12") });
card("api", "Paginate the audit log", "review", {
  needsAttention: true, tone: "warning", pausable: false,
  approval: { kind: "protected-paths", stageId: "review", gateId: "protected", reason: "The change touches protected paths, so a person must approve it.", paths: ["db/migrations/0042_audit.sql"], changeUrl: "https://github.com/owner/api/pull/88" },
});

// CI Gate: checks running, checks failed.
card("mobile", "Bump the image cache size", "ci-gate", { indicators: ci("running", "7/11"), waiting: { kind: "waiting", reason: "Waiting for checks", since: ago(8), nextCheckAt: later(1), deadline: null } });
card("web-app", "Lazy-load the charts on the dashboard", "ci-gate", { indicators: ci("running", "3/12"), waiting: { kind: "waiting", reason: "Waiting for checks", since: ago(2), nextCheckAt: later(1), deadline: null } });
stopped("api", "Cache the exchange rates for an hour", "ci-gate", "CI failed: lint", null);

// Merge, Deploy, Verify.
card("web-app", "Remove the old onboarding banner", "merge", { waiting: { kind: "waiting", reason: "Waiting for the merge queue", since: ago(4), nextCheckAt: later(2), deadline: null } });
card("api", "Log slow queries over 500 ms", "deploy", { working: true, activity: "deploy · running", stateChangedAt: ago(1) });
stopped("mobile", "Send push receipts to analytics", "deploy", "Deploy failed: staging health check timed out", stop("The deploy script stopped after its health check timed out.", "Staging did not answer within five minutes.", null));
card("web-app", "Show the build number in the footer", "verify", { working: true, activity: "verify · running", stateChangedAt: ago(5) });

// The parent's other parts.
const parts = items.filter((item) => item.parent?.id === parent.id);
parent.children = [...parts.map((part) => relation(part, { signal: "wait", state: "Blocked" })), relation(card("web-app", "Billing settings: payment method form", null, { parent: relation(parent) }), { signal: "wait", state: "Backlog" })];

// Backlog and Done.
const backlog = [
  items.at(-1)!,
  card("api", "Export metrics in OpenMetrics format", null),
  card("mobile", "Larger text option in the reader", null),
  card("web-app", "Search inside archived projects", null),
  card("api", "Deprecate the v1 tokens endpoint", null),
].map((item) => ({ ...item, state: "open", pausable: false }));
const done = Array.from({ length: 24 }, (_, index) => {
  const repository = REPOSITORIES[index % 3]!.id;
  return card(repository, `Delivered change number ${index + 1}`, null, { state: "done", tone: "success", pausable: false, promotable: false, stateChangedAt: ago(60 * (index + 1)) });
});

const onBoard = items.filter((item) => item.stage && item.state !== "done" && !backlog.some((entry) => entry.id === item.id));
const needsYou = onBoard.filter((item) => item.needsAttention);

// One item goes through the pipeline on a loop, so ordering and movement can be watched: it works,
// asks a question, moves on, is blocked and unblocked, is paused and resumed, and starts again.
type Turn = "working" | "question" | "blocked" | "paused";
const TURNS: ReadonlyArray<readonly [string, Turn]> = [
  ["refinement", "working"], ["refinement", "question"], ["refinement", "working"], ["planning", "working"],
  ["implementation", "working"], ["implementation", "blocked"], ["implementation", "working"], ["implementation", "paused"],
  ["implementation", "working"], ["review", "working"], ["ci-gate", "working"],
];
const CALM: Partial<IssueCardViewModel> = { working: false, paused: false, blocked: false, needsAttention: false, retryable: false, reason: null, stopHeadline: null, stopExplanation: null, pausable: true, resumable: false };
const turnFields = (stage: string, turn: Turn): Partial<IssueCardViewModel> => ({
  working: { working: true, state: "active", tone: "active", activity: `${stage} · running` },
  question: { state: "needs-input", tone: "warning", blocked: true, needsAttention: true, pausable: false },
  blocked: { state: "needs-intervention", tone: "danger", blocked: true, needsAttention: true, retryable: true, reason: "Tests failed: 2 of 40 failed in keys.test.ts", stopHeadline: "Tests failed: 2 of 40 failed in keys.test.ts" },
  paused: { paused: true, state: "paused", tone: "warning", pausable: false, resumable: true, reason: "Paused by operator" },
} satisfies Record<Turn, Partial<IssueCardViewModel>>)[turn];
const traveller = card("api", "Rotate the signing keys", "refinement", { ...CALM, ...turnFields("refinement", "working") });
onBoard.push(traveller);
let turn = 0;
function nextTurn(): void {
  turn = (turn + 1) % TURNS.length;
  const [stage, kind] = TURNS[turn]!;
  Object.assign(traveller, CALM, turnFields(stage, kind), { stage, stateChangedAt: new Date().toISOString() });
}

function column(id: string, name: string, issues: IssueCardViewModel[], extra: Partial<StageColumnViewModel> = {}): StageColumnViewModel {
  return { id, name, actors: [], cost: null, totalIssues: issues.length, page: 1, totalPages: 1, issues, ...extra };
}

function dashboard(): DashboardViewModel {
  const working = onBoard.filter((item) => item.working);
  return {
    title: "Conveyor", project: "3 repositories", totalUsage: "412 runs · $96.40", harnessUsage: [], draining: null,
    updatedAt: new Date().toISOString(), revision: "", view: "board", repositoryId: null,
    graph: { nodes: [], relationships: [] },
    counts: { board: onBoard.length, attention: 0 },
    activeWork: {
      runnerCount: working.length, runnerCapacity: 8,
      runs: working.map((item) => ({ id: `run-${item.number}`, issueId: item.id, repository: item.repository, repositoryColor: item.repositoryColor, issueNumber: item.number, issueTitle: item.title, stageId: item.stage!, kind: "producer", startedAt: item.stateChangedAt ?? ago(5) })),
    },
    stages: STAGES.map((stage) => column(`stage:${stage.id}`, stage.name, onBoard.filter((item) => item.stage === stage.id), { description: stage.description, icon: stage.icon, actors: stage.actors, cost: "$12.10" })),
    backlog,
    done: column("done", "Done", done),
    attention: column("attention", "Label problems", []),
    questions, needsYou, systemWarnings: [],
    repositories: REPOSITORIES.map((repository) => ({
      id: repository.id, address: repository.address, addressUrl: null, color: repository.color, health: "healthy", error: null, errorSummary: null, lastReconciledAt: ago(1), pause: null,
      backlog: backlog.filter((item) => item.repository === repository.id).length, stages: [], done: done.filter((item) => item.repository === repository.id).length, items: [], deliveries: [], skippedReviewItems: [], capacity: { busy: 1, slots: 4 },
      setup: { pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: "polling", webhooks: null, githubCalls: { total: 0, bySource: [] }, ciProvider: null, ciMode: "disabled", systemLabels: [] },
      trust: { visibility: "public", checkedAt: ago(10), warning: null, permissionThreshold: "write", extraTrustedLogins: [], ignoredInputCategories: [] },
      report30d: { delivered: 8, inputTokens: 1_200_000, outputTokens: 90_000, agentMs: 36_000_000 },
    })),
    restrictedRepositories: [],
    steering: { enabled: false, agent: null, selected: null, recent: [] }, selectedIssue: null, csrfToken: "",
  };
}

function serve(): void {
  const feed = new DashboardFeed({ build: () => normalizeDashboard(dashboard()), settleMs: 5, maxWaitMs: 20 });
  // Work moves on: every few seconds each working item finishes a todo, and a finished list starts again, so the board is seen live.
  setInterval(() => {
    for (const item of items) {
      if (!item.working || !item.todos) continue;
      const next = item.todos.finished >= item.todos.total ? 0 : item.todos.finished + 1;
      item.todos = todos(next, item.todos.total, next < item.todos.total ? `Step ${next + 1}` : "Final check");
    }
    feed.invalidate();
  }, 4_000);
  setInterval(() => {
    nextTurn();
    feed.invalidate();
  }, 5_000);
  const auth = createWebAuth({ passwordHash: hashPassword(PASSWORD, { salt: "0123456789abcdef" }), sessionSecret: "preview-session-secret-that-is-long-enough", secureCookies: false });
  const ok = () => ({});
  const { commands } = fakeCommandBus({
    answerQuestion: ok, approveManualGate: ok, setBoardApprovalRequirement: ok, reorderBacklog: ok, moveBacklogIssue: ok,
    startSteering: () => "run-1", postIssueMessage: ok, retryIssue: ok, dismissFinding: ok, reclassifyFinding: () => ({ changed: true }),
  });
  const byId = (issueId: string) => items.find((item) => item.id === issueId) ?? null;
  const handler = createWebHandler({
    auth,
    username: USERNAME,
    getDashboardSnapshot: () => feed.snapshot(),
    subscribeDashboardFeed: (listener, after) => feed.subscribe(listener, after),
    getDashboardFeedStatus: () => feed.status,
    getDashboardDone: () => [],
    isReady: () => true,
    webhookPath: "/hooks/preview",
    dispatch: (name, input, actor) => commands.dispatch(name, input, actor),
    handleWebhook: ok,
    handleMcp: ok,
    getSteeringRun: () => null,
    getSteeringEvents: () => [],
    getIssueDetails: (issueId) => byId(issueId),
    getIssueActivity: (issueId) => byId(issueId) ? { issueId, runs: [], nextRunBefore: null } : null,
    getIssueRunEvents: () => null,
    getIssueConversation: (issueId) => {
      const item = byId(issueId);
      if (!item) return null;
      return { issueId, messages: [
        { id: 1, stageId: "refinement", actorType: "agent", actorId: "laleh", actorName: "Laleh", actorTitle: "Product Owner", message: "I wrote two acceptance criteria from the request.", createdAt: ago(300) },
        { id: 2, stageId: item.stage ?? null, actorType: "human", actorId: "operator", actorName: "operator", actorTitle: null, message: "Looks right, go ahead.", createdAt: ago(240) },
      ] };
    },
    getIssueJourney: (issueId) => {
      const item = byId(issueId);
      if (!item) return null;
      const reached = STAGES.slice(0, Math.max(1, STAGES.findIndex((stage) => stage.id === item.stage) + 1));
      return {
        issueId, now: { stage: item.stage ?? null, state: item.state, reason: item.reason, since: item.stateChangedAt },
        transitions: reached.map((stage, index) => ({ id: `t-${index}`, fromStage: STAGES[index - 1]?.id ?? null, toStage: stage.id, kind: "advance", status: "completed", resultStatus: "pass", reason: null, requiredFixes: [], actor: "conveyor", createdAt: ago(400 - index * 40), completedAt: ago(400 - index * 40) })),
        skippedReviews: [], findings: [],
      };
    },
    getIssueRoute: (reference) => {
      if (!("repository" in reference)) return null;
      const item = items.find((entry) => entry.repository === reference.repository && entry.number === reference.number);
      return item ? { id: item.id, repository: item.repository, number: item.number } : null;
    },
    getWorkerPage: () => null,
    getAgentProfiles: () => [],
    getAgentProfile: () => null,
  });
  Bun.serve({ hostname: "127.0.0.1", port, fetch: handler });
  console.log(`Dashboard preview on http://127.0.0.1:${port}/ (sign in as ${USERNAME} / ${PASSWORD})`);
}

if (!Number.isInteger(port)) throw new Error("--port takes a port number");
if (process.argv.includes("--serve")) serve();
else supervise();
