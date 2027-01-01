#!/usr/bin/env bun
// A local preview of the dashboard: the real web routes and browser application over a mocked
// board, with no service, GitHub or agents behind it. It restarts whenever a file of the
// dashboard (src/web, src/plugins/dashboard) or this script changes; reload the page to see it.
//
// Usage: bun run scripts/dashboard-preview.ts [--port 7790] [--host 0.0.0.0]
// --host 0.0.0.0 lets a phone on the same network open it at this machine's network address.
// Sign in as preview / preview-password. From Windows, open http://127.0.0.1:7790 (localhost tries IPv6 first).

import { readdirSync, statSync } from "node:fs";
import path from "node:path";

import type { ExplanationOption, StopExplanationView } from "../src/core/stop-explanation";
import { itemDescription } from "../src/source/managed-sections";
import { DashboardFeed } from "../src/plugins/dashboard/feed";
import { createWebAuth, hashPassword } from "../src/web/auth";
import { normalizeDashboard } from "../src/web/model";
import { createWebHandler } from "../src/web/server";
import type {
  AgentProfileViewModel,
  ClearanceActor,
  DashboardPageSelection,
  DashboardViewModel,
  DeliveryDrilldown,
  DeliveryEntry,
  DeliveryReport,
  DeliveryShare,
  IssueActivityViewModel,
  IssueCardViewModel,
  IssueRelationViewModel,
  IssueRunEventViewModel,
  IssueRunViewModel,
  NotificationPreferencesViewModel,
  QuestionViewModel,
  RecentActivityEventViewModel,
  RecentActivityType,
  RecentActivityViewModel,
  SetupStepViewModel,
  SetupViewModel,
  ReportPeriod,
  ReportTotals,
  ReportViewModel,
  RunMachineViewModel,
  StageActorViewModel,
  StageColumnViewModel,
  SteeringRunViewModel,
  SteeringViewModel,
  SystemStatusViewModel,
  WorkerLoadViewModel,
  WorkerPageViewModel,
  WorkerStepViewModel,
  WorkerViewModel,
} from "../src/web/types";
import { fakeCommandBus } from "../tests/support/web-commands";

const USERNAME = "preview";
const PASSWORD = "preview-password";
const portFlag = process.argv.indexOf("--port");
const port = portFlag >= 0 ? Number(process.argv[portFlag + 1]) : 7790;
const hostFlag = process.argv.indexOf("--host");
const host = hostFlag >= 0 ? process.argv[hostFlag + 1] ?? "127.0.0.1" : "127.0.0.1";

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
    child = Bun.spawn([process.execPath, "run", import.meta.path, "--serve", "--port", String(port), "--host", host], { stdout: "inherit", stderr: "inherit" });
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
  const item = cardOf(repository, nextNumber++, title, stage, overrides);
  items.push(item);
  return item;
}

/** A card for an item, without putting it on the board: the history of the Reports uses it too. */
function cardOf(repository: RepositoryId, number: number, title: string, stage: string | null, overrides: Partial<IssueCardViewModel> = {}): IssueCardViewModel {
  const color = REPOSITORIES.find((entry) => entry.id === repository)!.color;
  return {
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
    stageBadge: stage ? { name: STAGES.find((entry) => entry.id === stage)?.name ?? stage, icon: STAGES.find((entry) => entry.id === stage)?.icon ?? null } : { name: "Backlog", icon: null },
    ...overrides,
  };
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

// Two items whose labels contradict each other wait under Label problems.
card("web-app", "Show a warning before a session expires", null, {
  state: "inconsistent", inconsistent: true, tone: "danger", pausable: false, labels: ["conveyor", "stage:review", "stage:merge"],
  reason: "The item has two stage labels (stage:review, stage:merge); remove one so Conveyor knows where it is.", stateChangedAt: ago(95),
});
card("mobile", "Haptic feedback on long press", null, {
  state: "inconsistent", inconsistent: true, tone: "danger", pausable: false, labels: ["conveyor", "stage:shipping"],
  reason: "The label stage:shipping names no stage of the delivery pipeline.", stateChangedAt: ago(260),
});
const attentionItems = items.filter((item) => item.inconsistent);

// ---------------------------------------------------------------------------------------------
// Everything beyond the board: history for the Reports, the team, the Operator, workers, accounts.
// The numbers come from one generated history, so totals, breakdowns and drill-downs agree.

let seed = 20_261_230;
const random = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};
const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const AGENT_STAGES = new Set(["refinement", "planning", "implementation", "review", "verify"]);
const WORKERS = [
  { id: "w-builder-1", name: "builder-1", architecture: "x86_64", slots: 4 },
  { id: "w-arm-runner", name: "arm-runner", architecture: "arm64", slots: 2 },
  { id: "w-spare", name: "spare", architecture: "x86_64", slots: 2 },
] as const;

interface StageWork { stage: string; runs: number; failed: number; tokens: number; ms: number; machine: string; waitMs: number }
interface HistoryStop { id: string; issueId: string; repository: RepositoryId; number: number; title: string; at: number; cause: string; clearedAt: number | null; clearedBy: ClearanceActor | null }
interface HistoryFinding { type: string; author: string; round: number }
interface Delivered {
  id: string; repository: RepositoryId; number: number; title: string; mergedAt: number; leadMs: number; checksWaitMs: number; waitingForYouMs: number; queuedMs: number;
  work: StageWork[]; inputTokens: number; outputTokens: number; cachedTokens: number; returns: { stage: string; reason: string; at: number }[];
  stops: HistoryStop[]; withoutPerson: boolean; findings: HistoryFinding[]; reviewRounds: number;
}

const SUBJECTS = ["the sign-in form", "the invoice export", "the search results", "the settings page", "the upload queue", "the reading list", "the audit log", "the session timeout", "the activity feed", "the payment retry", "the profile photo", "the onboarding tour", "the date picker", "the API tokens", "the offline cache", "the push messages"];
const VERBS = ["Fix", "Speed up", "Add tests for", "Tidy", "Paginate", "Localise", "Validate", "Cache", "Log errors in", "Simplify"];
const REWORK = [{ stage: "review", reason: "review.approved" }, { stage: "ci-gate", reason: "ci.passed" }, { stage: "verify", reason: "verify.checked" }, { stage: "implementation", reason: "change.criteriaTested" }];
const CAUSES = ["CI failure", "Flaky test", "Environment", "Usage limit or login", "Deploy", "Needs a decision", "Dependency", "Other"] as const;
const FINDINGS = ["criterion-not-met", "test-missing-case", "bug", "error-handling", "design", "docs", "style", "test-not-real", "security", "performance"] as const;

const numbers: Record<RepositoryId, number> = { "web-app": 1, api: 1, mobile: 1 };
const history: Delivered[] = Array.from({ length: 260 }, () => Math.floor(Math.pow(random(), 1.3) * 400 * DAY))
  .sort((a, b) => b - a)
  .map((age) => {
    const repository = pick(REPOSITORIES).id;
    const number = numbers[repository]++;
    const id = `github:owner/${repository}#${number}`;
    const title = `${pick(VERBS)} ${pick(SUBJECTS)}`;
    const mergedAt = NOW - age - between(10, 600) * MINUTE;
    const returns = random() < 0.32 ? Array.from({ length: random() < 0.25 ? 2 : 1 }, () => ({ ...pick(REWORK), at: mergedAt - between(2, 30) * HOUR })) : [];
    const machine = () => random() < 0.45 ? "coordinator" : random() < 0.7 ? "builder-1" : random() < 0.85 ? "arm-runner" : "spare";
    const work: StageWork[] = STAGES.filter((stage) => stage.id !== "planning" || random() < 0.2).map((stage) => {
      const agentStage = AGENT_STAGES.has(stage.id);
      const extra = returns.filter((entry) => entry.stage === stage.id || (stage.id === "implementation" && entry.stage !== "implementation")).length;
      const runs = 1 + extra + (random() < 0.08 ? 1 : 0);
      const where = machine();
      return {
        stage: stage.id, runs, failed: runs > 1 + extra ? 1 : 0, machine: where, waitMs: where === "coordinator" ? 0 : between(0, 6) * MINUTE,
        tokens: agentStage ? runs * between(stage.id === "implementation" ? 180 : 40, stage.id === "implementation" ? 900 : 260) * 1_000 : 0,
        ms: runs * (agentStage ? between(stage.id === "implementation" ? 14 : 3, stage.id === "implementation" ? 70 : 22) : between(1, 9)) * MINUTE,
      };
    });
    const tokens = work.reduce((sum, entry) => sum + entry.tokens, 0);
    const stops: HistoryStop[] = random() < 0.22 ? Array.from({ length: random() < 0.3 ? 2 : 1 }, (_, index) => {
      const at = mergedAt - between(3, 40) * HOUR;
      const cause = pick(CAUSES);
      const clearedBy: ClearanceActor = cause === "Needs a decision" ? "Person" : pick(["Conveyor", "Conveyor", "Operator", "Operator", "Person", "Not recorded"] as const);
      return { id: `stop-${repository}-${number}-${index}`, issueId: id, repository, number, title, at, cause, clearedAt: at + between(4, 300) * MINUTE, clearedBy };
    }) : [];
    const reviewRounds = 1 + returns.filter((entry) => entry.stage === "review").length;
    const findings = Array.from({ length: reviewRounds }, (_, round) => Array.from({ length: between(0, round === 0 ? 3 : 1) }, () => ({ type: pick(FINDINGS), author: random() < 0.8 ? "Roya" : "reviewer-bot", round }))).flat();
    const waitingForYouMs = stops.some((stop) => stop.clearedBy === "Person") || random() < 0.1 ? between(10, 240) * MINUTE : 0;
    return {
      id, repository, number, title, mergedAt, returns, work, stops, findings, reviewRounds, waitingForYouMs,
      leadMs: work.reduce((sum, entry) => sum + entry.ms, 0) + between(2, 40) * HOUR, checksWaitMs: between(4, 25) * MINUTE, queuedMs: between(0, 90) * MINUTE,
      inputTokens: Math.round(tokens * 0.93), outputTokens: Math.round(tokens * 0.07), cachedTokens: Math.round(tokens * 0.6),
      withoutPerson: waitingForYouMs === 0 && !stops.some((stop) => stop.clearedBy === "Person"),
    };
  });

// The stopped items on the board have a stop that is still open.
const openStops: HistoryStop[] = items.filter((item) => item.state === "needs-intervention").map((item, index) => ({
  id: `stop-open-${index}`, issueId: item.id, repository: item.repository as RepositoryId, number: item.number, title: item.title,
  at: Date.parse(item.stateChangedAt ?? ago(60)), cause: item.stage === "deploy" ? "Deploy" : item.stage === "ci-gate" ? "CI failure" : "Flaky test", clearedAt: null, clearedBy: null,
}));

const mean = (values: readonly number[]): number | null => values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const share = (count: number, of: number): DeliveryShare => ({ count, of, share: of === 0 ? null : count / of });
const sum = <T,>(list: readonly T[], value: (entry: T) => number) => list.reduce((total, entry) => total + value(entry), 0);
const runsOf = (item: Delivered) => sum(item.work, (entry) => entry.runs);
const tokensOf = (item: Delivered) => item.inputTokens + item.outputTokens;
const agentMsOf = (item: Delivered) => sum(item.work, (entry) => entry.ms);

type ReportScope = { period: ReportPeriod; repository: string | null; repositories: readonly string[]; range: { from: string; to: string } | null };
const PERIOD_DAYS: Record<ReportPeriod, number | null> = { "7d": 7, "30d": 30, "90d": 90, "12m": 365, all: null };

function windowOf(scope: ReportScope): { from: number | null; to: number } {
  if (scope.range) return { from: Date.parse(`${scope.range.from}T00:00:00Z`), to: Date.parse(`${scope.range.to}T00:00:00Z`) + DAY };
  const days = PERIOD_DAYS[scope.period];
  return { from: days === null ? null : NOW - days * DAY, to: NOW + 1_000 };
}

function scoped(scope: ReportScope) {
  const { from, to } = windowOf(scope);
  const chosen = scope.repositories.length > 0 ? scope.repositories : scope.repository ? [scope.repository] : [];
  const inScope = (repository: string) => chosen.length === 0 || chosen.includes(repository);
  const within = (time: number) => (from === null || time >= from) && time < to;
  const selected = history.filter((item) => inScope(item.repository) && within(item.mergedAt));
  const previous = from === null ? null : history.filter((item) => inScope(item.repository) && item.mergedAt >= from - (to - from) && item.mergedAt < from);
  const stops = [...history.flatMap((item) => item.stops), ...openStops].filter((stop) => inScope(stop.repository) && within(stop.at));
  const returns = history.filter((item) => inScope(item.repository)).flatMap((item) => item.returns).filter((entry) => within(entry.at));
  const inProgress = onBoard.filter((item) => inScope(item.repository) && item.state !== "done");
  return { from, to, selected, previous, stops, returns, inProgress };
}

function totalsOf(delivered: readonly Delivered[], inProgress: number): ReportTotals {
  const each = (value: (item: Delivered) => number) => mean(delivered.map(value));
  return {
    delivered: delivered.length, inProgress,
    runs: sum(delivered, runsOf) + inProgress * 2, failedRuns: sum(delivered, (item) => sum(item.work, (entry) => entry.failed)),
    inputTokens: sum(delivered, (item) => item.inputTokens), outputTokens: sum(delivered, (item) => item.outputTokens), cachedTokens: sum(delivered, (item) => item.cachedTokens),
    agentMs: sum(delivered, agentMsOf),
    avgTokensPerItem: each(tokensOf), avgRunsPerItem: each(runsOf), avgLeadMs: each((item) => item.leadMs), avgAgentMs: each(agentMsOf),
    avgChecksWaitMs: each((item) => item.checksWaitMs), avgWaitingForYouMs: each((item) => item.waitingForYouMs), avgQueuedMs: each((item) => item.queuedMs),
    avgReturnsPerItem: each((item) => item.returns.length), avgStopsPerItem: each((item) => item.stops.length),
    firstPassRate: delivered.length === 0 ? null : delivered.filter((item) => item.returns.length === 0).length / delivered.length,
  };
}

function deliveryOf(scope: ReportScope): DeliveryReport {
  const { from, to, selected, previous, stops, returns } = scoped(scope);
  const stopFree = share(selected.filter((item) => item.stops.length === 0).length, selected.length);
  const before = previous && previous.length > 0 ? share(previous.filter((item) => item.stops.length === 0).length, previous.length) : null;
  const causes = [...new Set(stops.map((stop) => stop.cause))].map((cause) => {
    const rows = stops.filter((stop) => stop.cause === cause);
    return { cause, stops: rows.length, items: new Set(rows.map((stop) => stop.issueId)).size, medianMs: median(rows.flatMap((stop) => stop.clearedAt === null ? [] : [stop.clearedAt - stop.at])) };
  }).sort((a, b) => b.stops - a.stops || a.cause.localeCompare(b.cause));
  const rework = new Map<string, { stage: string; reason: string; returns: number }>();
  for (const entry of returns) {
    const row = rework.get(`${entry.stage} ${entry.reason}`) ?? { stage: entry.stage, reason: entry.reason, returns: 0 };
    row.returns += 1;
    rework.set(`${entry.stage} ${entry.reason}`, row);
  }
  return {
    from: from === null ? null : new Date(from).toISOString(), to: new Date(to).toISOString(),
    previous: before, stopFree, changePoints: before?.share != null && stopFree.share !== null ? Math.round((stopFree.share - before.share) * 100) : null, target: 90,
    withoutPerson: share(selected.filter((item) => item.withoutPerson).length, selected.length), withoutPersonPartial: scope.period === "all" || scope.period === "12m",
    causes, clearedBy: (["Conveyor", "Operator", "Person", "Not recorded"] as const).map((actor) => ({ actor, stops: stops.filter((stop) => stop.clearedBy === actor).length })),
    rework: [...rework.values()].sort((a, b) => b.returns - a.returns || a.stage.localeCompare(b.stage)),
    unchangedCodeCheckMs: selected.length * 4 * MINUTE,
  };
}

const PREVIEW_STEP = { day: DAY, week: 7 * DAY, month: 30 * DAY } as const;

/** The trend, tokens per harness, time per stage, returns and what stands still, from the same history as the rest. */
function insightsOf(scope: ReportScope, repositoryIds: readonly string[]) {
  const { from, to, selected, stops, returns, inProgress } = scoped(scope);
  const start = from ?? Math.min(...selected.map((item) => item.mergedAt - item.leadMs), NOW - 30 * DAY);
  const end = Math.min(to, NOW);
  const granularity = end - start <= 45 * DAY ? "day" as const : end - start <= 400 * DAY ? "week" as const : "month" as const;
  const first = Math.floor(start / DAY) * DAY;
  const starts: number[] = [];
  for (let at = first; at <= end; at += PREVIEW_STEP[granularity]) starts.push(at);
  const stepOf = (time: number) => (time < start || time > end ? -1 : Math.min(starts.length - 1, Math.floor((time - first) / PREVIEW_STEP[granularity])));
  const trend = starts.map((at) => ({ start: new Date(at).toISOString().slice(0, 10), moved: 0, delivered: 0, returns: 0, stops: 0, questions: 0, tokens: 0, ciWaitMs: 0, otherWaitMs: 0, agentMs: 0, avgLeadMs: null as number | null, leads: [] as number[] }));
  const add = (time: number, apply: (point: (typeof trend)[number]) => void) => { const point = trend[stepOf(time)]; if (point) apply(point); };
  for (const item of selected) {
    add(item.mergedAt, (point) => { point.delivered += 1; point.leads.push(item.leadMs); point.tokens += tokensOf(item); point.agentMs += agentMsOf(item); point.ciWaitMs += item.checksWaitMs * 0.7; point.otherWaitMs += item.checksWaitMs * 0.3; });
    for (let move = 1; move <= 7; move += 1) add(item.mergedAt - (item.leadMs * move) / 8, (point) => { point.moved += 1; });
  }
  for (const entry of returns) add(entry.at, (point) => { point.returns += 1; });
  for (const stop of stops) add(stop.at, (point) => { point.stops += 1; });
  // Questions are mocked: a steady trickle that varies from step to step.
  const questionsAt = (at: number) => { const seed = Math.sin(Math.floor(at / DAY) * 12.9898) * 43758.5453; return Math.floor((seed - Math.floor(seed)) * 3.2); };
  starts.forEach((at, index) => { trend[index]!.questions = questionsAt(at); });
  const share = (item: Delivered) => (item.number % 4 === 0 ? 0.15 : item.number % 3 === 0 ? 0.45 : 0.85);
  const providers = (["claude-code", "codex"] as const).map((provider) => {
    const part = (item: Delivered) => (provider === "claude-code" ? share(item) : 1 - share(item));
    return {
      provider, runs: Math.round(sum(selected, (item) => runsOf(item) * part(item))),
      inputTokens: Math.round(sum(selected, (item) => item.inputTokens * part(item))), outputTokens: Math.round(sum(selected, (item) => item.outputTokens * part(item))), cachedTokens: Math.round(sum(selected, (item) => item.cachedTokens * part(item))),
      byRepository: repositoryIds.map((id) => ({ id, tokens: Math.round(sum(selected.filter((item) => item.repository === id), (item) => tokensOf(item) * part(item))) })).filter((row) => row.tokens > 0).sort((a, b) => b.tokens - a.tokens),
    };
  }).filter((row) => row.runs > 0).sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));
  const stageTime = STAGES.flatMap((stage, index) => {
    const worked = selected.filter((item) => item.work.some((entry) => entry.stage === stage.id));
    if (worked.length === 0) return [];
    const agent = sum(worked, (item) => sum(item.work.filter((entry) => entry.stage === stage.id), (entry) => entry.ms)) / worked.length;
    return [{ id: stage.id, name: stage.name, items: worked.length, avgMs: agent * (1.4 + (index % 4) * 0.6), avgAgentMs: agent, returnsFrom: returns.filter((entry) => entry.stage === stage.id).length }];
  });
  const counted = [...selected.map((item) => ({ item, returns: item.returns.length, stops: item.stops.length, delivered: true })), ...inProgress.map((item) => ({ item, returns: item.number % 5 === 0 ? 1 : 0, stops: item.state === "needs-intervention" ? 1 : 0, delivered: false }))];
  const bucket = (count: number) => (count >= 3 ? "3+" : String(count)) as "0" | "1" | "2" | "3+";
  return {
    granularity,
    trend: trend.map(({ leads, ...point }) => ({ ...point, avgLeadMs: mean(leads) })),
    providers,
    stageTime,
    returns: {
      distribution: (["0", "1", "2", "3+"] as const).map((returns) => ({ returns, items: counted.filter((entry) => bucket(entry.returns) === returns).length })),
      most: counted.filter((entry) => entry.returns > 0).sort((a, b) => b.returns - a.returns || b.stops - a.stops).slice(0, 10)
        .map(({ item, returns: count, stops: stopCount, delivered }) => ({ repository: item.repository, number: item.number, title: item.title, returns: count, stops: stopCount, delivered })),
    },
    calls: repositoryIds.map((id) => ({
      id,
      stops: stops.filter((stop) => stop.repository === id).length,
      questions: starts.reduce((total, at, index) => total + (index % repositoryIds.length === repositoryIds.indexOf(id) ? questionsAt(at) : 0), 0),
    })),
  };
}

function reportOf(scope: ReportScope): ReportViewModel | null {
  if (![...scope.repositories, ...(scope.repository ? [scope.repository] : [])].every((id) => REPOSITORIES.some((entry) => entry.id === id))) return null;
  const { from, selected, inProgress } = scoped(scope);
  const work = selected.flatMap((item) => item.work);
  const machines = new Map<string, StageWork[]>();
  for (const entry of work) machines.set(entry.machine, [...(machines.get(entry.machine) ?? []), entry]);
  const repositoryIds = REPOSITORIES.map((entry) => entry.id).filter((id) => scope.repositories.length === 0 ? scope.repository === null || id === scope.repository : scope.repositories.includes(id));
  return {
    period: scope.period, range: scope.range, delivery: deliveryOf(scope), since: from === null ? null : new Date(from).toISOString(), repository: scope.repository,
    repositories: REPOSITORIES.map((entry) => entry.id),
    totals: totalsOf(selected, inProgress.length),
    byRepository: repositoryIds.map((id) => ({ id, ...totalsOf(selected.filter((item) => item.repository === id), inProgress.filter((item) => item.repository === id).length) })),
    byMachine: [...machines.entries()].map(([name, rows]) => {
      const steps = sum(rows, (entry) => entry.runs);
      const worker = WORKERS.find((entry) => entry.name === name);
      const waited = rows.filter((entry) => entry.waitMs > 0);
      return {
        key: worker ? `worker:${worker.id}` : "coordinator", kind: worker ? "worker" as const : "coordinator" as const, name: worker ? name : "Coordinator", steps, runMs: sum(rows, (entry) => entry.ms),
        failedShare: sum(rows, (entry) => entry.failed) / steps, lostShare: name === "spare" ? Math.min(1, 2 / steps) : 0, avgWaitMs: worker ? mean(waited.map((entry) => entry.waitMs)) : null,
      };
    }).sort((a, b) => Number(b.kind === "coordinator") - Number(a.kind === "coordinator") || a.name.localeCompare(b.name)),
    importedWithoutHistory: scope.repository === null ? 6 : scope.repository === "api" ? 6 : 0,
    selected: repositoryIds,
    ...insightsOf(scope, repositoryIds),
    generatedAt: new Date().toISOString(),
  };
}

type DrilldownSource = ReturnType<typeof scoped>;
const byDeliveryTime = (a: DeliveryEntry, b: DeliveryEntry) => b.at.localeCompare(a.at) || a.number - b.number;
const itemEntry = (item: Delivered, period?: "selected" | "preceding"): DeliveryEntry => ({ repository: item.repository, number: item.number, title: item.title, at: new Date(item.mergedAt).toISOString(), ...(period ? { period } : {}) });
const stopEntry = (stop: HistoryStop): DeliveryEntry => ({
  repository: stop.repository, number: stop.number, title: stop.title, at: new Date(stop.at).toISOString(), issueId: stop.issueId, stopId: stop.id, cause: stop.cause,
  open: stop.clearedAt === null, clearedAt: stop.clearedAt === null ? null : new Date(stop.clearedAt).toISOString(), clearedBy: stop.clearedBy,
});
/** The latest stop of each item among the given stops. */
function latestStops(stops: readonly HistoryStop[]): HistoryStop[] {
  const latest = new Map<string, HistoryStop>();
  for (const stop of stops) if ((latest.get(stop.issueId)?.at ?? -1) < stop.at) latest.set(stop.issueId, stop);
  return [...latest.values()];
}
// Each figure's title and entries; a figure that needs a value gets one.
const DRILLDOWNS: Record<string, (source: DrilldownSource, value: string) => { title: string; entries: DeliveryEntry[] }> = {
  cohort: ({ selected }) => ({ title: "Merged items", entries: selected.map((item) => itemEntry(item)) }),
  "stop-free": ({ selected }) => ({ title: "Merged without a stop", entries: selected.filter((item) => item.stops.length === 0).map((item) => itemEntry(item)) }),
  "without-person": ({ selected }) => ({ title: "Merged without a person", entries: selected.filter((item) => item.withoutPerson).map((item) => itemEntry(item)) }),
  comparison: ({ selected, previous }) => ({ title: "Merges of this and the preceding period", entries: [...selected.map((item) => itemEntry(item, "selected")), ...(previous ?? []).map((item) => itemEntry(item, "preceding"))] }),
  "cause-stops": ({ stops }, value) => ({ title: `Stops: ${value}`, entries: stops.filter((stop) => stop.cause === value).map(stopEntry) }),
  "cause-items": ({ stops }, value) => ({ title: `Items stopped: ${value}`, entries: latestStops(stops.filter((stop) => stop.cause === value)).map(stopEntry) }),
  "actor-stops": ({ stops }, value) => ({ title: `Stops cleared by ${value}`, entries: stops.filter((stop) => stop.clearedBy === value).map(stopEntry) }),
};
const VALUELESS_FIGURES = new Set(["cohort", "stop-free", "without-person", "comparison"]);

function drilldownOf(scope: ReportScope & { figure: string; value: string | null }): DeliveryDrilldown | null {
  if (scope.repository !== null && !REPOSITORIES.some((entry) => entry.id === scope.repository)) return null;
  const { figure, value } = scope;
  const build = DRILLDOWNS[figure];
  if (!build || (value === null && !VALUELESS_FIGURES.has(figure))) return null;
  const { title, entries } = build(scoped(scope), value ?? "");
  return { figure, title, entries: entries.sort(byDeliveryTime) };
}

/** A delivered item of the history as the item details show it. */
function historyCard(issueId: string): IssueCardViewModel | null {
  const item = history.find((entry) => entry.id === issueId);
  if (!item) return null;
  return cardOf(item.repository, item.number, item.title, null, {
    state: "done", tone: "success", pausable: false, promotable: false, stateChangedAt: new Date(item.mergedAt).toISOString(),
    cost: `$${(tokensOf(item) / 250_000).toFixed(2)}`, duration: `${Math.round(agentMsOf(item) / MINUTE)}m`,
  });
}

// The team: every agent of the pipeline, and the Operator.
const TOOLS = {
  agent: ["agent.askQuestion", "agent.reportBlocker", "agent.reportMilestone", "agent.reportProgress", "agent.reportResult"],
  item: ["item.get", "item.setCriteria", "item.setRefinement", "item.setTestPlan", "item.setTitle", "item.setType"],
  breakdown: ["breakdown.createChildren", "breakdown.reviewPlan", "breakdown.setPlan"],
  change: ["change.checkCriterion", "change.comment", "change.get", "change.listFindings", "change.recordCriterionTests", "change.resolveFinding"],
  todo: ["todo.get", "todo.set", "todo.update"],
  workspace: ["workspace.fetch", "workspace.get", "workspace.push"],
  operator: ["operator.answerItemQuestion", "operator.findItem", "operator.getBoard", "operator.getFailureLog", "operator.getItemHistory", "operator.handOver", "operator.recordStopExplanation", "operator.retryStoppedItem", "operator.returnToStage"],
} as const;
const tools = (...groups: (keyof typeof TOOLS)[]) => groups.map((group) => ({ group, tasks: [...TOOLS[group]] }));
const instructions = (name: string, title: string, body: string) => `# ${name}, ${title}\n\n${body}\n\n## Always\n\n- Keep to the item's acceptance criteria; ask when the request is unclear instead of guessing.\n- Report progress with \`agent.reportProgress\` when a step takes longer than a few minutes.\n- Never touch files outside the workspace.`;
const TEAM: AgentProfileViewModel[] = [
  { id: "laleh", name: "Laleh", title: "Product Owner", harness: "claude-code", model: "claude-opus-5-5", effort: "high", access: "read-only", usage: [{ pipeline: "delivery", stage: "refinement", role: "runs the stage action" }], tasks: tools("agent", "item"), instructions: instructions("Laleh", "Product Owner", "You turn a request into a short, testable list of acceptance criteria. Read the request, the linked items and the code it touches before you write a criterion.") },
  { id: "darya", name: "Darya", title: "Product Owner", harness: "codex", model: "gpt-6", effort: "medium", access: "read-only", usage: [{ pipeline: "delivery", stage: "refinement", role: "runs the stage action when Laleh cannot" }], tasks: tools("agent", "item"), instructions: instructions("Darya", "Product Owner", "You refine requests when the first Product Owner is unavailable. Work exactly as Laleh does.") },
  { id: "sina", name: "Sina", title: "Planner", harness: "claude-code", model: "claude-opus-5-5", effort: "high", access: "read-only", usage: [{ pipeline: "delivery", stage: "planning", role: "runs the stage action" }], tasks: tools("agent", "item", "breakdown"), instructions: instructions("Sina", "Planner", "You split an item that is too large for one change into parts that can each be delivered and reviewed on their own, and say which part waits for which.") },
  { id: "kaveh", name: "Kaveh", title: "Developer", harness: "claude-code", model: "claude-sonnet-5-5", effort: "high", access: "workspace-write", usage: [{ pipeline: "delivery", stage: "implementation", role: "runs the stage action" }], tasks: tools("agent", "item", "change", "todo", "workspace"), instructions: instructions("Kaveh", "Developer", "You write the change and the tests that prove each criterion. Run the tests of the files you changed, not the whole suite.") },
  { id: "nima", name: "Nima", title: "Developer", harness: "codex", model: "gpt-6", effort: "high", access: "workspace-write", usage: [{ pipeline: "delivery", stage: "implementation", role: "runs the stage action when Kaveh cannot" }], tasks: tools("agent", "item", "change", "todo", "workspace"), instructions: null },
  { id: "roya", name: "Roya", title: "Reviewer", harness: "claude-code", model: "claude-opus-5-5", effort: "high", access: "read-only", usage: [{ pipeline: "delivery", stage: "review", role: "runs the stage action" }, { pipeline: "delivery", stage: "review", role: "reviews the plan" }], tasks: tools("agent", "change"), instructions: instructions("Roya", "Reviewer", "You review the change against its criteria and its test plan. Every finding names the file, the line and what is wrong; you never fix the code yourself.") },
  { id: "mina", name: "Mina", title: "Tester", harness: "claude-code", model: "claude-haiku-5-5", effort: "medium", access: "read-only", usage: [{ pipeline: "delivery", stage: "verify", role: "runs the stage action" }], tasks: tools("agent", "change"), instructions: instructions("Mina", "Tester", "You check the deployed change on staging against each criterion and record what you saw.") },
  { id: "omid", name: "Omid", title: "Operator", harness: "claude-code", model: "claude-opus-5-5", effort: "high", access: "read-only", usage: [{ pipeline: null, stage: null, role: "steers the board from the dashboard" }, { pipeline: null, stage: null, role: "explains and recovers stopped items" }], tasks: tools("operator"), instructions: instructions("Omid", "Operator", "You keep the board moving. Explain each stop in plain words, retry what failed for a passing reason, and hand over to a person what needs a decision.") },
];

// Setup: the configuration the Setup page shows, consistent with the stages and the team above.
const step = (task: string, extra: Partial<SetupStepViewModel> = {}): SetupStepViewModel => ({ task, agents: [], manual: false, when: null, onFail: null, ...extra });
const SETUP_STEPS: Record<string, { retries: number; concurrency: number; actions: SetupStepViewModel[]; gate: SetupStepViewModel[]; manualApproval?: boolean; skippedBy?: string[] }> = {
  refinement: { retries: 2, concurrency: 4, actions: [step("agent.run", { agents: ["laleh", "darya"] })], gate: [step("item.criteriaWritten", { onFail: "retries" }), step("item.approved", { manual: true })] },
  planning: { retries: 2, concurrency: 2, actions: [step("agent.run", { agents: ["sina"] })], gate: [step("item.breakdownRecorded", { onFail: "returns to Refinement" })], skippedBy: ["mobile"] },
  implementation: { retries: 3, concurrency: 8, actions: [step("workspace.prepare"), step("agent.run", { agents: ["kaveh", "nima"] }), step("change.push")], gate: [step("change.open"), step("change.criteriaTested", { onFail: "retries" })] },
  review: { retries: 2, concurrency: 6, actions: [step("agent.run", { agents: ["roya"] })], gate: [step("review.decision", { onFail: "returns to Implementation" })] },
  "ci-gate": { retries: 1, concurrency: 8, actions: [step("ci.wait", { when: "ci.required" })], gate: [step("ci.passed", { when: "ci.required", onFail: "returns to Implementation" }), step("ci.advisoryReported", { when: "ci.advisory" })] },
  merge: { retries: 3, concurrency: 1, manualApproval: true, actions: [step("change.merge")], gate: [step("change.merged", { onFail: "stops" })] },
  deploy: { retries: 2, concurrency: 1, actions: [step("script.run")], gate: [step("deploy.healthy", { onFail: "stops" })], skippedBy: ["mobile"] },
  verify: { retries: 1, concurrency: 2, actions: [step("agent.run", { agents: ["mina"] })], gate: [step("item.verified", { onFail: "returns to Implementation" })] },
};
const SETUP: SetupViewModel = {
  pipelines: [{
    id: "delivery",
    repositories: ["api", "mobile", "web-app"],
    stages: STAGES.filter((stage) => SETUP_STEPS[stage.id]).map((stage) => {
      const configured = SETUP_STEPS[stage.id]!;
      return { id: stage.id, name: stage.name, icon: stage.icon, description: stage.description, concurrency: configured.concurrency, retries: configured.retries, manualApproval: configured.manualApproval ?? false, actions: configured.actions, gate: configured.gate, enterGates: [], exitGates: [], skippedBy: configured.skippedBy ?? [] };
    }),
  }],
  repositories: [
    { id: "api", pipeline: "delivery", baseBranch: "main", source: "github", ci: "github · required", concurrency: 4, inFlight: "2 from Review", services: ["postgres", "redis"], systemLabels: ["security"], egressHosts: 2 },
    { id: "mobile", pipeline: "delivery", baseBranch: "main", source: "github", ci: "github · advisory", concurrency: 2, inFlight: null, services: [], systemLabels: [], egressHosts: 0 },
    { id: "web-app", pipeline: "delivery", baseBranch: "develop", source: "github", ci: "github · required", concurrency: 4, inFlight: "2 from Review", services: ["postgres"], systemLabels: [], egressHosts: 1 },
  ],
  runners: [
    { id: "claude", type: "claude-code", agents: ["kaveh", "laleh", "mina", "omid", "roya", "sina"] },
    { id: "codex", type: "codex", agents: ["darya", "nima"] },
  ],
  runnerSlots: 10,
  workers: { machines: [{ name: "build-1", slots: 4 }, { name: "build-2", slots: 2 }], heartbeat: "15 s", lease: "1 min" },
  rules: [
    { title: "Delivery", facts: [{ label: "Returns before an item stops", value: "3" }, { label: "Review feedback cycles", value: "4" }, { label: "Findings that send work back", value: "P1, P2 in the first 3 rounds, then P1" }, { label: "Blocked work continues", value: "Yes, through a return" }, { label: "Merged without a stop, target", value: "80%" }] },
    { title: "Retries and timing", facts: [{ label: "Infrastructure retries", value: "5" }, { label: "Usage-limit retries", value: "Unlimited" }, { label: "Backoff", value: "30 s to 30 min" }, { label: "Reconcile every", value: "5 min" }, { label: "Grace before an interrupt", value: "2 min" }, { label: "GitHub outage wait", value: "1 h" }] },
    { title: "Operator", facts: [{ label: "Agent", value: "omid" }, { label: "Checks the board", value: "Every 30 min" }, { label: "Recovers stops on its own", value: "Yes, within 30 min" }] },
    { title: "Labels", facts: [{ label: "Enrollment", value: "conveyor" }, { label: "Stage", value: "stage:{stage}" }, { label: "Paused", value: "conveyor:paused" }, { label: "Closable", value: "conveyor:closable" }, { label: "No split", value: "conveyor:no-split" }] },
    { title: "Dashboard", facts: [{ label: "Public address", value: "https://conveyor.example.com" }, { label: "Browser push", value: "Configured" }, { label: "Token warning per run", value: "15M input tokens" }] },
  ],
};

// The Operator: its recent runs and what each one said.
const steeringRuns: SteeringRunViewModel[] = [
  { id: "op-run-7", status: "running", startedAt: ago(2), finishedAt: null, events: [
    { sequence: 1, type: "user", text: "Why is the webhook retry item stopped, and can it go on?", createdAt: ago(2) },
    { sequence: 2, type: "report_progress", text: "Reading the failure log of the last implementation run.", createdAt: ago(1) },
  ] },
  { id: "op-run-6", status: "succeeded", startedAt: ago(35), finishedAt: ago(31), events: [
    { sequence: 1, type: "user", text: "Check the board and tell me what needs me today.", createdAt: ago(35) },
    { sequence: 2, type: "report_milestone", text: "Read 22 items on the board.", createdAt: ago(34) },
    { sequence: 3, type: "report", text: "Three things need you:\n\n- **Offline mode for the reading list** asks how long saved articles are kept.\n- **Paginate the audit log** touches `db/migrations/`, so it needs your approval.\n- **Send push receipts to analytics** stopped on a staging health check; I retried it once and it timed out again, so I left it for you.\n\nEverything else is moving.", createdAt: ago(31) },
  ] },
  { id: "op-run-5", status: "succeeded", startedAt: ago(180), finishedAt: ago(176), events: [
    { sequence: 1, type: "report_progress", text: "Scheduled check of 3 stopped items.", createdAt: ago(180) },
    { sequence: 2, type: "report", text: "Retried **Cache the exchange rates for an hour** after the lint failure was fixed on the base branch. The other two stops need a decision.", createdAt: ago(176) },
  ] },
  { id: "op-run-4", status: "failed", startedAt: ago(26 * 60), finishedAt: ago(26 * 60 - 1), events: [
    { sequence: 1, type: "user", text: "Move the OpenMetrics item to the top of the backlog.", createdAt: ago(26 * 60) },
    { sequence: 2, type: "error", text: "The Operator's usage limit was reached; it resets in 40 minutes.", createdAt: ago(26 * 60 - 1) },
  ] },
  { id: "op-run-3", status: "succeeded", startedAt: ago(30 * 60), finishedAt: ago(30 * 60 - 3), events: [
    { sequence: 1, type: "user", text: "Summarise what was delivered yesterday.", createdAt: ago(30 * 60) },
    { sequence: 2, type: "report", text: "Yesterday 6 items were merged across the three repositories, 5 of them without a stop.", createdAt: ago(30 * 60 - 3) },
  ] },
];
const steeringView = (runId: string | null): SteeringViewModel => {
  const selected = runId === null ? steeringRuns[0]! : steeringRuns.find((run) => run.id === runId) ?? null;
  return { enabled: true, agent: "omid", problem: null, latestFailure: null, selected, recent: steeringRuns.map(({ id, status, startedAt }) => ({ id, status, startedAt })) };
};

// Workers: two connected machines, one lost; their jobs are the board's running items.
const GIB = 1024 ** 3;
const load = (at: string, cpuLoad: number, memoryUsed: number, memoryTotal: number, diskFree: number, diskTotal: number): WorkerLoadViewModel => ({
  at, cpuLoad, memoryUsedBytes: memoryUsed * GIB, memoryTotalBytes: memoryTotal * GIB, diskFreeBytes: diskFree * GIB, diskTotalBytes: diskTotal * GIB,
});
// Running agent steps fill the workers' slots in turn (builder-1 has four, arm-runner two); scripts run on the coordinator.
const PLACES = ["builder-1", "arm-runner", "coordinator", "builder-1", "coordinator", "builder-1", "arm-runner", "coordinator"];
const machineOf = (item: IssueCardViewModel): string => {
  if (item.machine) return item.machine;
  const index = onBoard.filter((entry) => entry.working && AGENT_STAGES.has(entry.stage ?? "")).indexOf(item);
  return index >= 0 ? PLACES[index] ?? "coordinator" : AGENT_STAGES.has(item.stage ?? "") && item.number % 2 === 1 ? "builder-1" : "coordinator";
};
function workers(): WorkerViewModel[] {
  const running = onBoard.filter((item) => item.working);
  return WORKERS.map((worker) => {
    const lost = worker.name === "spare";
    const jobs = lost ? [] : running.filter((item) => machineOf(item) === worker.name).map((item) => ({
      id: `job-${item.number}`, repository: item.repository, issueNumber: item.number, stageId: item.stage!, stepId: AGENT_STAGES.has(item.stage!) ? "agent" : item.stage!, since: item.stateChangedAt ?? ago(5),
    }));
    return {
      id: worker.id, name: worker.name, presence: lost ? "lost" as const : "connected" as const, since: lost ? ago(190) : ago(3 * 24 * 60), architecture: worker.architecture,
      jobs, leases: jobs.length, slots: worker.slots, drained: false,
      release: worker.name === "arm-runner" ? "0.38.2" : "0.39.0",
      engine: worker.name === "arm-runner" ? "docker 27.3.1" : "podman 5.2.1",
      harnesses: worker.name === "arm-runner" ? { "claude-code": "2.1.12", codex: "0.71.0" } : { "claude-code": "2.1.14", codex: "0.71.0", pi: "0.9.2" },
      load: lost ? load(ago(191), 0.2, 3, 8, 12, 120) : worker.name === "builder-1" ? load(ago(0.3), 0.62, 9, 16, 140, 250) : load(ago(0.5), 0.41, 5, 8, 9, 64),
      problems: lost ? [{ kind: "configured-lost", text: "Configured worker lost: start it, or remove it from the configuration." }] : worker.name === "arm-runner" ? [{ kind: "little-disk", text: "Little disk space: free space on that machine." }] : [],
    };
  });
}
function reportedBefore(worker: WorkerViewModel, history: { day: WorkerLoadViewModel[]; week: WorkerLoadViewModel[] }) {
  if (worker.presence !== "lost") return history;
  return { day: history.day.filter((entry) => entry.at <= worker.since), week: history.week.filter((entry) => entry.at <= worker.since) };
}
function workerPage(name: string, before?: string): WorkerPageViewModel | null {
  const worker = workers().find((entry) => entry.name === name);
  if (!worker) return null;
  const all: WorkerStepViewModel[] = [
    ...worker.jobs.map((job) => ({ id: job.id, repository: job.repository, issueNumber: job.issueNumber, stageId: job.stageId, stepId: job.stepId, kind: AGENT_STAGES.has(job.stageId) ? "agent" as const : "script" as const, startedAt: job.since, finishedAt: null, durationMs: null, outcome: null })),
    ...history.filter((item) => item.work.some((entry) => entry.machine === name)).slice(-60).flatMap((item) => item.work.filter((entry) => entry.machine === name).map((entry) => {
      // Stages ran in pipeline order before the merge, two hours apart.
      const position = STAGES.findIndex((stage) => stage.id === entry.stage);
      const startedAt = item.mergedAt - (STAGES.length - position) * 2 * HOUR;
      return {
        id: `${item.id}-${entry.stage}`, repository: item.repository, issueNumber: item.number, stageId: entry.stage, stepId: AGENT_STAGES.has(entry.stage) ? null : STAGES[position]!.actors[0]!.name,
        kind: AGENT_STAGES.has(entry.stage) ? "agent" as const : "script" as const, startedAt: new Date(startedAt).toISOString(), finishedAt: new Date(startedAt + entry.ms / entry.runs).toISOString(), durationMs: entry.ms / entry.runs,
        outcome: entry.failed > 0 ? "failed" as const : "done" as const,
      };
    })).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
  ];
  // The lost worker lost its newest step with it.
  if (name === "spare" && all[0]) all[0] = { ...all[0], outcome: "lost" };
  const start = before ? all.findIndex((step) => step.id === before) + 1 : 0;
  const steps = all.slice(start, start + 25);
  const base = worker.load ?? load(ago(0), 0.3, 4, 8, 30, 64);
  const wave = (index: number) => 0.5 + 0.5 * Math.sin(index / 2.2);
  return {
    worker, steps, nextBefore: start + 25 < all.length ? steps.at(-1)!.id : null,
    timeline: worker.presence === "lost"
      ? [{ at: ago(190), kind: "lost" }, { at: ago(6 * 24 * 60), kind: "releaseChanged", from: "0.31.0", to: "0.32.0" }, { at: ago(9 * 24 * 60), kind: "connected" }]
      : [{ at: ago(3 * 24 * 60), kind: "connected" }, { at: ago(3 * 24 * 60 + 2), kind: "releaseChanged", from: "0.31.0", to: "0.32.0" }, { at: ago(4 * 24 * 60), kind: "lost" }, { at: ago(5 * 24 * 60), kind: "resumed" }, { at: ago(5 * 24 * 60 + 30), kind: "drained" }, { at: ago(12 * 24 * 60), kind: "connected" }],
    // A lost worker sent no report after it was lost.
    history: reportedBefore(worker, {
      day: Array.from({ length: 24 }, (_, index) => ({ ...base, at: ago((24 - index) * 60), cpuLoad: Math.round(base.cpuLoad * (0.3 + wave(index)) * 100) / 100, memoryUsedBytes: Math.round(base.memoryUsedBytes * (0.6 + 0.4 * wave(index))) })),
      week: Array.from({ length: 7 }, (_, index) => ({ ...base, at: ago((7 - index) * 24 * 60), cpuLoad: Math.round(base.cpuLoad * (0.5 + 0.5 * wave(index * 3)) * 100) / 100, diskFreeBytes: base.diskFreeBytes + (6 - index) * GIB })),
    }),
    now: new Date().toISOString(),
  };
}

const systemStatus = async (): Promise<SystemStatusViewModel> => ({
  at: new Date().toISOString(), cpuLoad: 0.37,
  memory: { usedBytes: 11.2 * GIB, totalBytes: 32 * GIB, processBytes: 0.6 * GIB },
  disk: { available: true, usedBytes: 212 * GIB, totalBytes: 500 * GIB, availableBytes: 288 * GIB },
  storage: {
    artifacts: { available: true, usedBytes: 212 * GIB, totalBytes: 500 * GIB, availableBytes: 288 * GIB },
    temporaryDirectory: { available: true, usedBytes: 2 * GIB, totalBytes: 16 * GIB, availableBytes: 14 * GIB },
    workspaceScratch: { available: true, usedBytes: 212 * GIB, totalBytes: 500 * GIB, availableBytes: 288 * GIB, sharesFilesystemWithArtifacts: true },
  },
  uptimeSeconds: 4 * 86_400 + 5 * 3_600,
});

// Accounts: the preview's own sign-in is the superuser "legacy" account, which the dashboard names "operator".
const ACCOUNTS = [
  { id: "legacy", username: "operator", role: "superuser" as const, avatar: "🐼", sessionVersion: 1 },
  { id: "acct-2", username: "sam", role: "superuser" as const, avatar: "🦊", sessionVersion: 1 },
  { id: "acct-3", username: "alex", role: "user" as const, avatar: "🐨", sessionVersion: 1 },
  { id: "acct-4", username: "robin", role: "user" as const, avatar: "🦉", sessionVersion: 1 },
];
const pushPreferences = new Map<string, NotificationPreferencesViewModel>([["legacy", { questions: true, stopped: true, done: false }]]);

// An item's runs: one per stage it went through, the last still running when the item works.
function activityOf(item: IssueCardViewModel): IssueActivityViewModel {
  const finished = item.state === "done";
  // A finished item went through every stage; any other through the stages up to its own.
  const reached = finished ? STAGES : STAGES.slice(0, Math.max(1, STAGES.findIndex((stage) => stage.id === item.stage) + 1));
  const runs = reached.map((stage, index) => runOf(item, stage, index, reached.length));
  return { issueId: item.id, runs: runs.reverse(), nextRunBefore: null };
}
type PreviewStage = (typeof STAGES)[number];
/** When an item's run of a stage started: a finished item's runs end at its delivery; a live item's lead up to now. */
function runStartedAt(item: IssueCardViewModel, index: number, count: number, last: boolean): string {
  if (last) return item.stateChangedAt ?? ago(5);
  if (item.state === "done") return new Date(Date.parse(item.stateChangedAt ?? ago(0)) - (count - index) * 40 * MINUTE).toISOString();
  return ago(400 - index * 40);
}
function runResult(item: IssueCardViewModel, stage: PreviewStage, failed: boolean): IssueRunViewModel["result"] {
  if (!AGENT_STAGES.has(stage.id)) return { exitCode: failed ? 1 : 0, output: failed ? item.reason : `${stage.name} passed.` };
  const actor = stage.actors[0]?.name ?? "Conveyor";
  return { status: failed ? "failed" : "completed", summary: failed ? item.reason : `${actor} finished ${stage.name.toLowerCase()} for #${item.number}.` };
}
function runStatus(item: IssueCardViewModel, last: boolean): IssueRunViewModel["status"] {
  if (!last) return "succeeded";
  if (item.working) return "running";
  return item.state === "needs-intervention" ? "failed" : "succeeded";
}
function runOf(item: IssueCardViewModel, stage: PreviewStage, index: number, count: number): IssueRunViewModel {
  const last = index === count - 1 && item.state !== "done";
  const agentStage = AGENT_STAGES.has(stage.id);
  const startedAt = runStartedAt(item, index, count, last);
  const status = runStatus(item, last);
  const failed = status === "failed";
  const running = status === "running";
  const machine: RunMachineViewModel = machineOf(item) === "coordinator" || !agentStage ? { kind: "coordinator" } : { kind: "worker", name: machineOf(item) };
  return {
    id: `run-${item.number}-${stage.id}`, stageId: stage.id, stepId: agentStage ? null : stage.actors[0]?.name ?? stage.id, attempt: 1, kind: agentStage ? "producer" : "script", status, machine,
    outcome: running ? null : failed ? "failed" : "done",
    startedAt, finishedAt: running ? null : new Date(Date.parse(startedAt) + 12 * MINUTE).toISOString(),
    result: running ? null : runResult(item, stage, failed),
    events: agentStage ? runEvents(item, stage.id, startedAt, 0) : [], nextEventBefore: agentStage ? 3 : null, reusedFrom: null,
  };
}
function runEvents(item: IssueCardViewModel, stage: string, startedAt: string, page: number): IssueRunEventViewModel[] {
  const start = Date.parse(startedAt);
  const lines = page === 0
    ? [
      { type: "assistant", message: { content: [{ type: "text", text: `Reading #${item.number} and the files it touches.` }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__conveyor__item_get", input: { issueId: item.id } }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: stage === "implementation" ? "bun test tests/billing" : "git diff --stat origin/main" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: stage === "implementation" ? "12 pass, 0 fail" : " 4 files changed, 120 insertions(+), 18 deletions(-)" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: `The ${stage} work for "${item.title}" is on track.` }] } },
    ]
    : [
      { type: "system", subtype: "init", session_id: `session-${item.number}`, model: "claude-sonnet-5-5" },
      { type: "assistant", message: { content: [{ type: "text", text: "Starting with the item's acceptance criteria." }] } },
    ];
  const first = page === 0 ? 3 : 1;
  // Newest first, as the details list them; an older page continues below.
  return lines.map((payload, index) => ({ sequence: first + index, type: "harness", payload, createdAt: new Date(start + (first + index) * 40_000).toISOString() })).reverse();
}

function repositorySummary(repository: (typeof REPOSITORIES)[number]): DashboardViewModel["repositories"][number] {
  const own = onBoard.filter((item) => item.repository === repository.id);
  const delivered = history.filter((item) => item.repository === repository.id);
  const month = delivered.filter((item) => item.mergedAt >= NOW - 30 * DAY);
  const stateOf = (item: IssueCardViewModel): "Running" | "Queued" | "Waiting" | "Needs you" | "Blocked" =>
    item.working ? "Running" : item.state === "needs-input" || item.state === "needs-intervention" || item.approval ? "Needs you" : item.state === "paused" ? "Blocked" : item.waiting ? "Waiting" : "Queued";
  const api = repository.id === "api";
  return {
    id: repository.id, address: repository.address, addressUrl: `https://github.com/${repository.address}`, color: repository.color, health: "healthy", startup: null, error: null, errorSummary: null,
    environment: repository.id === "mobile"
      ? { status: "failed", checkedAt: ago(20), problems: [{ prerequisite: "command:java", detail: "java is 17.0.9, required >=21", workerId: "w-arm-runner", openedAt: ago(140) }] }
      : { status: "healthy", checkedAt: ago(20), problems: [] },
    lastReconciledAt: ago(1), pause: null,
    backlog: backlog.filter((item) => item.repository === repository.id).length,
    stages: STAGES.map((stage) => ({ id: stage.id, name: stage.name, count: own.filter((item) => item.stage === stage.id).length })),
    done: delivered.length + done.filter((item) => item.repository === repository.id).length,
    items: [...own, ...backlog.filter((item) => item.repository === repository.id)].map((item) => ({ number: item.number, title: item.title, stage: item.stage ?? null, state: item.stage ? stateOf(item) : "Queued" })),
    deliveries: [...delivered].sort((a, b) => b.mergedAt - a.mergedAt).slice(0, 5).map((item) => ({ number: item.number, title: item.title, deliveredAt: new Date(item.mergedAt).toISOString() })),
    skippedReviewItems: api ? [{ number: delivered.at(-3)?.number ?? 1, title: delivered.at(-3)?.title ?? "", count: 1 }] : [],
    capacity: { busy: own.filter((item) => item.working).length, slots: 4 },
    setup: {
      pipeline: "delivery", baseBranch: "main", itemProvider: "github", itemSync: api ? "webhook" : "polling", webhooks: api ? "healthy" : null,
      githubCalls: api ? { total: 184, bySource: [{ source: "stage", count: 96 }, { source: "webhook", count: 51 }, { source: "agent", count: 29 }, { source: "tick", count: 8 }] } : { total: 122, bySource: [{ source: "tick", count: 60 }, { source: "stage", count: 48 }, { source: "agent", count: 14 }] },
      ciProvider: "github-actions", ciMode: repository.id === "mobile" ? "advisory" : "required", systemLabels: repository.id === "web-app" ? ["frontend", "needs-design"] : [],
    },
    trust: {
      visibility: api ? "private" : "public", checkedAt: ago(10), warning: repository.id === "web-app" ? "This repository is public: anyone can open an issue, so only items from trusted people are enrolled." : null,
      permissionThreshold: "write, maintain, or admin", extraTrustedLogins: repository.id === "web-app" ? ["release-bot"] : [], ignoredInputCategories: repository.id === "web-app" ? ["comments from untrusted people"] : [],
    },
    report30d: { delivered: month.length, inputTokens: sum(month, (item) => item.inputTokens), outputTokens: sum(month, (item) => item.outputTokens), agentMs: sum(month, agentMsOf) },
  };
}

// The Activity page: what happened over the last thirty hours, on the board's own items and on the system.
type RecentSeed = { minutes: number; type: RecentActivityType; title: string | null; from?: string; to?: string; reason?: string; summary?: string; actor?: string };
const RECENT: readonly RecentSeed[] = [
  { minutes: 1, type: "moved-forward", title: "Log slow queries over 500 ms", from: "Merge", to: "Deploy" },
  { minutes: 3, type: "run", title: "New billing settings page", summary: "Planning agent run started" },
  { minutes: 6, type: "run", title: "Let people export their reports as CSV", summary: "Refinement agent run started" },
  { minutes: 9, type: "run", title: "Keyboard shortcuts for the editor", summary: "Review agent run started" },
  { minutes: 11, type: "run", title: "Keyboard shortcuts for the editor", summary: "Implementation agent run finished: succeeded" },
  { minutes: 11, type: "moved-forward", title: "Keyboard shortcuts for the editor", from: "Implementation", to: "Review" },
  { minutes: 14, type: "change", title: "Keyboard shortcuts for the editor", summary: "Opened change #412" },
  { minutes: 22, type: "question", title: "Offline mode for the reading list", summary: "Asked a question", actor: "Agent" },
  { minutes: 38, type: "stopped", title: "Send push receipts to analytics", from: "Deploy", to: "Deploy", reason: "Deploy failed: staging health check timed out" },
  { minutes: 52, type: "system", title: null, summary: "Worker builder-2 connected" },
  { minutes: 64, type: "decision", title: "Cache the exchange rates for an hour", summary: "Chose to retry the stop now", actor: "operator" },
  { minutes: 71, type: "sent-back", title: "Fix the crash when rotating the reader", from: "Review", to: "Implementation", reason: "Review found 2 findings: the rotation test does not rotate the reader." },
  { minutes: 80, type: "stopped", title: "Cache the exchange rates for an hour", from: "CI Gate", to: "CI Gate", reason: "CI failed: lint" },
  { minutes: 95, type: "system", title: null, summary: "Worker builder-2 was lost" },
  { minutes: 105, type: "stopped", title: "Retry failed webhook deliveries", from: "Implementation", to: "Implementation", reason: "Tests failed: 3 of 212 failed in webhooks.test.ts" },
  { minutes: 130, type: "change", title: "Remove the old onboarding banner", summary: "Change #398 merged" },
  { minutes: 60, type: "done", title: "Delivered change number 1", from: "Verify" },
  { minutes: 170, type: "resumed", title: "Pull to refresh on the inbox", from: "Implementation", to: "Implementation" },
  { minutes: 190, type: "question", title: "Paginate the audit log", summary: "Question answered", actor: "operator" },
  { minutes: 210, type: "decision", title: "Paginate the audit log", summary: "Approved the protected gate in Review", actor: "operator" },
  { minutes: 260, type: "new", title: "Rate-limit the public search endpoint", to: "Refinement" },
  { minutes: 300, type: "moved-forward", title: "Show the build number in the footer", from: "Deploy", to: "Verify" },
  { minutes: 360, type: "system", title: null, summary: "Configuration changed", actor: "operator" },
  { minutes: 420, type: "run", title: "Add the invoices table and its migration", summary: "Implementation agent run finished: failed" },
  { minutes: 120, type: "done", title: "Delivered change number 2", from: "Verify" },
  { minutes: 600, type: "new", title: "Offline mode for the reading list", to: "Refinement" },
  { minutes: 720, type: "rollup", title: "New billing settings page", summary: "Split into 3 parts" },
  { minutes: 900, type: "system", title: null, summary: "Conveyor stopped taking new work" },
  { minutes: 905, type: "system", title: null, summary: "Conveyor takes new work again" },
  { minutes: 240, type: "done", title: "Delivered change number 4", from: "Verify" },
  { minutes: 1_500, type: "moved-forward", title: "Dark mode for the settings pages", from: "Refinement", to: "Implementation" },
  { minutes: 1_750, type: "change", title: "Dark mode for the settings pages", summary: "Opened change #377" },
];
const DEFAULT_RECENT_TYPES: readonly RecentActivityType[] = ["done", "stopped", "sent-back", "moved-forward", "new", "resumed", "question", "decision", "change", "system"];

function recentActivity(selection: DashboardPageSelection): RecentActivityViewModel {
  const types = selection.recentTypes && selection.recentTypes.length > 0 ? selection.recentTypes : DEFAULT_RECENT_TYPES;
  const repositoryIds = selection.repositoryIds ?? [];
  const events: RecentActivityEventViewModel[] = RECENT.flatMap((seed, index) => {
    const item = seed.title === null ? null : items.find((entry) => entry.title === seed.title) ?? null;
    const shown = (seed.title === null || item !== null) && types.includes(seed.type)
      && (repositoryIds.length === 0 || (item !== null && repositoryIds.includes(item.repository)));
    return shown ? [recentEvent(seed, index, item)] : [];
  });
  events.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
  return { types, repositoryIds, events, nextCursor: null, rangeStartedAt: ago(24 * 60) };
}

const MOVE_TYPES: ReadonlySet<RecentActivityType> = new Set(["done", "stopped", "sent-back", "moved-forward", "new", "resumed"]);
function recentEvent(seed: RecentSeed, index: number, item: IssueCardViewModel | null): RecentActivityEventViewModel {
  const move = MOVE_TYPES.has(seed.type);
  const issue = item
    ? { repository: item.repository, repositoryColor: item.repositoryColor, issueNumber: item.number, issueTitle: item.title, issueUrl: `/issues/${item.repository}/${item.number}` }
    : { repository: null, repositoryColor: 0, issueNumber: null, issueTitle: null, issueUrl: null };
  return {
    id: `activity-${index}`, occurredAt: ago(seed.minutes), type: seed.type, ...issue,
    fromStage: move ? seed.from ?? null : null, toStage: move ? seed.to ?? null : null, reason: seed.reason ?? null,
    summary: move ? null : seed.summary ?? null, actor: seed.actor ?? null,
  };
}

function column(id: string, name: string, issues: IssueCardViewModel[], extra: Partial<StageColumnViewModel> = {}): StageColumnViewModel {
  return { id, name, actors: [], cost: null, totalIssues: issues.length, page: 1, totalPages: 1, issues, ...extra };
}

function dashboard(): DashboardViewModel {
  const working = onBoard.filter((item) => item.working);
  return {
    title: "Conveyor", project: "3 repositories", totalUsage: "412 runs · $96.40", draining: null,
    harnessUsage: [
      { id: "claude-code", type: "claude-code", name: "Claude Code", windows: { fiveHour: { remaining: 64, resetsAt: later(130), reportedAt: ago(2) }, weekly: { remaining: 41, resetsAt: later(3 * 24 * 60), reportedAt: ago(2) } } },
      // Codex's weekly figure is from before its last reset: it says nothing about now, so it is not shown.
      { id: "codex", type: "codex", name: "Codex", windows: { fiveHour: { remaining: 8, resetsAt: later(260), reportedAt: ago(14) }, weekly: { remaining: 0, resetsAt: ago(60), reportedAt: ago(3 * 24 * 60) } } },
    ],
    workers: workers(), now: new Date().toISOString(),
    updatedAt: new Date().toISOString(), revision: "", view: "board", repositoryId: null,
    counts: { board: onBoard.length, attention: attentionItems.length },
    activeWork: {
      runnerCount: working.length, runnerCapacity: 10,
      runs: working.map((item) => ({ id: `run-${item.number}`, issueId: item.id, repository: item.repository, repositoryColor: item.repositoryColor, issueNumber: item.number, issueTitle: item.title, stageId: item.stage!, kind: AGENT_STAGES.has(item.stage!) ? "producer" : "script", startedAt: item.stateChangedAt ?? ago(5), machine: machineOf(item) })),
    },
    stages: STAGES.map((stage) => column(`stage:${stage.id}`, stage.name, onBoard.filter((item) => item.stage === stage.id), { description: stage.description, icon: stage.icon, actors: stage.actors, cost: "$12.10" })),
    backlog,
    done: column("done", "Done", done),
    attention: column("attention", "Label problems", attentionItems),
    questions, needsYou: [...onBoard.filter((item) => item.needsAttention), ...attentionItems], systemWarnings: [],
    repositories: REPOSITORIES.map(repositorySummary),
    restrictedRepositories: REPOSITORIES.map((repository) => ({ id: repository.id, folder: `/srv/conveyor/workspaces/${repository.id}`, agentEgressHosts: ["registry.npmjs.org", "api.example.com"] })),
    steering: steeringView(null), selectedIssue: null, csrfToken: "",
  };
}

function serve(): void {
  const feed = new DashboardFeed({ build: () => normalizeDashboard(dashboard()), status: systemStatus, settleMs: 5, maxWaitMs: 20 });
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
    startSteering: () => "op-run-7", postIssueMessage: ok, retryIssue: ok, dismissFinding: ok, reclassifyFinding: () => ({ changed: true }),
    syncRepository: ok, drainWorker: ok, resumeWorker: ok, pauseRepository: ok, resumeRepository: ok, correctStopCause: () => true,
    createAccount: (username: string) => ({ id: `acct-${username}`, username, role: "user", avatar: "🐸" }), changePassword: ok, deleteAccount: ok, changeAvatar: ok,
    setPushPreferences: (accountId: string, preferences: NotificationPreferencesViewModel) => { pushPreferences.set(accountId, preferences); },
    putPushSubscription: ok, deletePushSubscription: ok,
  });
  const byId = (issueId: string) => items.find((item) => item.id === issueId) ?? historyCard(issueId);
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
    getRecentActivity: recentActivity,
    getSteeringView: steeringView,
    getSteeringRun: (runId) => steeringRuns.find((run) => run.id === runId) ?? null,
    getSteeringEvents: (runId, after) => steeringRuns.find((run) => run.id === runId)?.events.filter((event) => event.sequence > after) ?? [],
    getReport: reportOf,
    getReportDrilldown: drilldownOf,
    listAccounts: () => ACCOUNTS.map(({ sessionVersion: _version, ...account }) => account),
    getAccount: (id) => {
      const account = ACCOUNTS.find((entry) => entry.id === id);
      return account ? { ...account, passwordHash: hashPassword(PASSWORD, { salt: "0123456789abcdef" }) } : null;
    },
    getPushPreferences: (accountId) => pushPreferences.get(accountId) ?? { questions: false, stopped: false, done: false },
    getIssueDetails: (issueId) => byId(issueId),
    getIssueActivity: (issueId, _before, options) => {
      const item = byId(issueId);
      if (!item) return null;
      const activity = activityOf(item);
      return options?.runsOnly ? { ...activity, runs: activity.runs.map((run) => ({ ...run, events: [], nextEventBefore: null })) } : activity;
    },
    getIssueRunEvents: (issueId, runId) => {
      const item = byId(issueId);
      const run = item ? activityOf(item).runs.find((entry) => entry.id === runId) : null;
      return item && run ? { issueId, runId, events: runEvents(item, run.stageId, run.startedAt, 1), nextEventBefore: null } : null;
    },
    getIssueDescription: (issueId) => {
      const item = byId(issueId);
      if (!item) return null;
      // A body as an author and Conveyor leave it: the author's why and what, then a delivery block the item tab leaves out.
      const body = [
        "<!-- Describe the problem first. -->",
        "## Why",
        "",
        `People asked for this: **${item.title.toLowerCase()}**. Today they work around it by hand, which takes time and goes wrong.`,
        "",
        "## What",
        "",
        "- Add it where people already look for it",
        "- Keep the current behaviour as the default",
        "- Explain the change in the docs; see https://example.com/guide",
        "",
        "<!-- conveyor:acceptance-criteria:start -->",
        "## Acceptance criteria",
        "- [ ] AC-1 It works",
        "<!-- conveyor:acceptance-criteria:end -->",
      ].join("\n");
      return { issueId, description: itemDescription(body) };
    },
    getIssueConversation: (issueId) => {
      const item = byId(issueId);
      if (!item) return null;
      return { issueId, messages: [
        { id: 1, stageId: "refinement", actorType: "agent", actorId: "laleh", actorName: "Laleh", actorTitle: "Product Owner", message: "I wrote two acceptance criteria from the request.", createdAt: ago(300) },
        { id: 2, stageId: item.stage ?? null, actorType: "user", actorId: "operator", actorName: "operator", actorTitle: null, message: "Looks right, go ahead.", createdAt: ago(240) },
        { id: 3, stageId: item.stage ?? null, actorType: "conveyor", actorId: "conveyor", actorName: "Conveyor", actorTitle: null, message: "Moved to the next stage after the gate passed.", createdAt: ago(200) },
        { id: 4, stageId: item.stage ?? null, actorType: "agent", actorId: "kaveh", actorName: "Kaveh", actorTitle: "Implementer", message: "Thanks. I started on the migration; the **invoices** table comes first.", createdAt: ago(150) },
      ] };
    },
    getIssueJourney: (issueId) => {
      const item = byId(issueId);
      if (!item) return null;
      const reached = STAGES.slice(0, Math.max(1, STAGES.findIndex((stage) => stage.id === item.stage) + 1));
      return {
        issueId, now: { stage: item.stage ?? null, state: item.state, reason: item.reason, since: item.stateChangedAt },
        transitions: reached.map((stage, index) => ({ id: `t-${index}`, fromStage: STAGES[index - 1]?.id ?? null, toStage: stage.id, kind: "advance", status: "completed", resultStatus: "pass", reason: null, requiredFixes: [], actor: "conveyor", createdAt: ago(400 - index * 40), completedAt: ago(400 - index * 40) })),
        // Only stages with agents use tokens; script stages show their time alone.
        usage: reached.filter((stage) => stage.actors.some((actor) => actor.type === "agent")).map((stage, index) => ({
          stageId: stage.id, runs: 1 + (index % 2), runSeconds: 240 + index * 310,
          inputTokens: 180_000 + index * 95_000, outputTokens: 9_000 + index * 4_200, cachedTokens: 120_000 + index * 60_000, amount: 0.42 + index * 0.37, unpricedRuns: 0, outputIncomplete: false,
        })),
        skippedReviews: [], findings: [],
      };
    },
    getIssueRoute: (reference) => {
      if (!("repository" in reference)) return null;
      const item = items.find((entry) => entry.repository === reference.repository && entry.number === reference.number)
        ?? history.find((entry) => entry.repository === reference.repository && entry.number === reference.number);
      return item ? { id: item.id, repository: item.repository, number: item.number } : null;
    },
    getWorkerPage: (name, before) => workerPage(name, before),
    getAgentProfiles: () => TEAM,
    getSetup: () => SETUP,
    getAgentProfile: (agentId) => TEAM.find((profile) => profile.id === agentId) ?? null,
  });
  Bun.serve({ hostname: host, port, fetch: handler });
  console.log(`Dashboard preview on http://${host}:${port}/ (sign in as ${USERNAME} / ${PASSWORD})`);
}

if (!Number.isInteger(port)) throw new Error("--port takes a port number");
if (process.argv.includes("--serve")) serve();
else supervise();
