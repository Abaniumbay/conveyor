import type { StopExplanationView } from "../core/stop-explanation";

export type IssueTone = "active" | "success" | "warning" | "danger" | "muted";

export interface IssueRelationViewModel {
  id: string;
  repository: string;
  number: number;
  title: string;
  url: string | null;
  satisfied: boolean;
  /** A parent's child only: its station on the line (Backlog, each stage, Done). */
  station?: { index: number; count: number; name: string };
  /** A child or a dependency that is not finished: its andon signal, and its state in words ("Blocked"). */
  signal?: "run" | "wait" | "stop";
  state?: string;
}

export interface IssueWaitingViewModel {
  /** Waiting is a future gate poll; queued is runnable work held by capacity. */
  kind: "waiting" | "queued";
  reason: string;
  /** For a wait for a worker: what is missing, without the "Waiting for a worker" lead. */
  missing?: string;
  since: string;
  nextCheckAt: string | null;
  deadline: string | null;
}

/** The stage an item was moved to that its source has not shown yet, and since when it waits. */
export interface AwaitingSourceViewModel {
  stage: string;
  since: string;
}

/** A note an agent left on an item, as the details show it. */
export interface IssueNoteViewModel {
  id: string;
  kind: "decision" | "dead-end" | "watch-out";
  text: string;
  paths: readonly string[];
  author: string;
  stage: string;
  createdAt: string;
}

/** A server-ready issue card with lightweight hierarchy references. */
export interface IssueTodosViewModel {
  finished: number;
  total: number;
  /** Whole percent of the work done, by the todos' weights (rounded down); the same number on the card and in the details. */
  percent: number;
  skipped: number;
  /** The item in progress, or else the next pending one; null when every item is terminal. */
  current: string | null;
  items: ReadonlyArray<{ id: string; text: string; status: "pending" | "in_progress" | "done" | "skipped"; note?: string }>;
}

/** The todo list of one earlier round, shown read-only below the current list. */
export interface IssueTodoRoundViewModel {
  items: IssueTodosViewModel["items"];
}

/** Progress of an implementation item without todos: the non-manual criteria that have a linked test. */
export interface IssueEvidenceViewModel {
  linked: number;
  total: number;
  /** Whole percent, rounded down. */
  percent: number;
}

export interface IssueCriterionViewModel {
  id: string;
  text: string;
  approved: boolean;
  manual: boolean;
  /** Why the criterion is already satisfied on the base branch, as recorded by the implementer; null when not claimed. */
  baseSatisfiedReason: string | null;
  tests: readonly IssueCriterionTestViewModel[];
}

/** The recorded test plan shown beside an item's criteria. */
export interface IssueTestPlanViewModel {
  cases: ReadonlyArray<{ id: string; criterionId: string; kind: string; proves: string }>;
  constraints: { mustNotTouch: readonly string[]; reuse: readonly string[]; redLines: readonly string[] };
}

/** A test linked to an item acceptance criterion by recorded delivery evidence. */
export interface IssueCriterionTestViewModel {
  name: string;
  file: string;
  line: number | null;
  description: string | null;
  sourceUrl: string | null;
}

/** A configured entry or exit gate, Follow-ups acknowledgement, or board approval shown for this item. */
export interface ManualGateViewModel {
  stageId: string;
  gateId: string | null;
  kind: "board" | "entry" | "configured" | "follow-up";
  /** Human-authored post-delivery work, present for a waiting Follow-ups acknowledgement. */
  notes?: readonly string[];
  /** The change head a protected-path gate waits on; the approval form submits it back. */
  headSha?: string;
  /** The changed paths that matched a protected-paths gate waiting on `headSha`. */
  paths?: readonly string[];
  required: boolean;
  waiting: boolean;
  approvedBy: string | null;
  approvedAt: string | null;
}

/** An item that waits only for a person's approval: what to say, which files matched, and what to submit. */
export interface ApprovalNeededViewModel {
  kind: "board" | "entry" | "configured" | "protected-paths";
  stageId: string;
  gateId: string | null;
  /** The change head a protected-paths approval is for. */
  headSha?: string;
  /** Plain words saying why a person must approve. */
  reason: string;
  /** The changed paths that matched a protected-paths gate. */
  paths: readonly string[];
  /** The change request's address, when the item has one. */
  changeUrl: string | null;
}

export type { IndicatorViewModel } from "../app/indicators";
import type { IndicatorViewModel } from "../app/indicators";

/** The current board position shown in an item's detail header. */
export interface IssueStageBadgeViewModel {
  name: string;
  icon: string | null;
}

export interface IssueCardViewModel {
  id: string;
  repository: string;
  /** The repository is paused even if an in-flight run is still completing. */
  repositoryPaused: boolean;
  /** One-based palette slot assigned by repository configuration order. */
  repositoryColor: number;
  number: number;
  title: string;
  url: string | null;
  state: string;
  labels: readonly string[];
  /** The GitHub issue type, when the owner defines types and one is set. */
  issueType: string | null;
  /** The repository-configured organization issue-field values that are set, in configuration order. */
  issueFields: ReadonlyArray<{ name: string; value: string }>;
  acceptanceCriteria: readonly IssueCriterionViewModel[];
  /** The recorded test plan; null or absent when none exists. */
  testPlan?: IssueTestPlanViewModel | null;
  /** Current and future native exit gates; absent on older API payloads. */
  manualGates?: readonly ManualGateViewModel[];
  /** Set while the item is not stopped and its current gate waits for a person's approval. */
  approval?: ApprovalNeededViewModel | null;
  /** Request token copied into superuser forms rendered from this card. */
  csrfToken?: string;
  /** The item's todo list, kept by Conveyor; null until one is written. */
  todos: IssueTodosViewModel | null;
  /** The lists of the item's earlier todo rounds, oldest first; only the selected item carries them. */
  todoRounds?: readonly IssueTodoRoundViewModel[];
  /** The notes agents left on the item, oldest first; empty or absent when there are none. */
  notes?: readonly IssueNoteViewModel[];
  /** While an implementation item has no todo list: its criteria with linked tests; null otherwise. */
  evidence?: IssueEvidenceViewModel | null;
  /** The stage the item is in. */
  stage?: string | null;
  /** The user-facing stage label, which can differ from the stored stage in Backlog and Done. */
  stageBadge?: IssueStageBadgeViewModel;
  /** Agents configured for this item's own pipeline stage, for board search metadata. */
  searchActors?: readonly StageActorViewModel[];
  /** Stored status indicators (CI first); rendered by one shared component on the card and in the details. */
  indicators: readonly IndicatorViewModel[];
  activity: string | null;
  reason: string | null;
  cost: string | null;
  duration: string | null;
  stateChangedAt: string | null;
  /** The card's time: seconds and, while the item is active, the ISO moment they count from; without a moment the figure is fixed. */
  stageTime?: { seconds: number; since?: string };
  waiting: IssueWaitingViewModel | null;
  /** Where its running step runs: the worker's name or "coordinator"; only with workers configured; null once it ended in a live patch. */
  machine?: string | null;
  blocked: boolean;
  inconsistent: boolean;
  closable: boolean;
  noSplit: boolean;
  /** Warnings about labels that look like approval labels but name no stage of the item's pipeline. */
  approvalWarnings?: readonly string[];
  tone: IssueTone;
  parent: IssueRelationViewModel | null;
  /** A child only: how many of its parent's children are done. */
  parentProgress?: { done: number; total: number } | null;
  children: readonly IssueRelationViewModel[];
  dependencies: readonly IssueRelationViewModel[];
  working: boolean;
  /** Set once the item has waited too long for its source to show its new stage; null or absent otherwise. */
  awaitingSource?: AwaitingSourceViewModel | null;
  /** True for stopped states and any item surfaced in Needs you. */
  needsAttention: boolean;
  retryable: boolean;
  /** Destination stage for a configured cross-stage retry. */
  retryTargetStage?: string | null;
  /** The item is paused: its enrollment label was removed and its stage is kept. */
  paused: boolean;
  /** A running or queued item can be paused by removing its enrollment label. */
  pausable: boolean;
  /** An operator promoted the item: it goes first wherever items wait for a slot. */
  promoted: boolean;
  /** An unfinished enrolled leaf item can be promoted. */
  promotable: boolean;
  /** A paused item can restore its enrollment label. */
  resumable: boolean;
  /** A stopped parent can clear its stop and keep waiting for independently running children. */
  resumableRollup: boolean;
  /** A stopped roll-up parent explains that its children continue independently. */
  stoppedRollup: boolean;
  /** The explanation of the item's current stop (the Operator's, or Conveyor's fallback); null when the item has no current stop. */
  stopExplanation?: StopExplanationView | null;
  /** The first line of the recorded stop reason, cut to 300 characters; shown when the item has no explanation. */
  stopHeadline?: string | null;
}


export interface ActiveRunViewModel {
  id: string;
  issueId: string;
  repository: string;
  repositoryColor: number;
  issueNumber: number;
  issueTitle: string;
  stageId: string;
  kind: string;
  startedAt: string;
  /** The worker's name or "coordinator"; only with workers configured; null once it ended in a live patch. */
  machine?: string | null;
}

export interface IssueRunEventViewModel {
  sequence: number;
  type: string;
  payload: unknown;
  createdAt: string;
}

/** Where a step ran; null when it is not recorded, and always without a `workers` endpoint. */
export type RunMachineViewModel = { kind: "coordinator" } | { kind: "worker"; name: string };

export interface IssueRunViewModel {
  id: string;
  stageId: string;
  /** The step of a script entry; null for an agent run. */
  stepId: string | null;
  attempt: number;
  kind: string;
  status: string;
  machine: RunMachineViewModel | null;
  /** How it ended; null while it runs and for what ran before outcomes were recorded. */
  outcome: "done" | "failed" | "interrupted" | "lost" | null;
  startedAt: string;
  finishedAt: string | null;
  result: unknown | null;
  events: readonly IssueRunEventViewModel[];
  nextEventBefore: number | null;
  /** The successful execution whose result this script step reused instead of running; null for everything that ran. */
  reusedFrom: string | null;
}

export interface IssueActivityViewModel {
  issueId: string;
  runs: readonly IssueRunViewModel[];
  nextRunBefore: string | null;
}

export interface IssueRunEventsViewModel {
  issueId: string;
  runId: string;
  events: readonly IssueRunEventViewModel[];
  nextEventBefore: number | null;
}

export interface FilesystemStatusViewModel {
  available: boolean;
  usedBytes?: number;
  totalBytes?: number;
  availableBytes?: number;
  /** This location has the same capacity as the configured artifacts directory. */
  sharesFilesystemWithArtifacts?: boolean;
}

export interface SystemStatusViewModel {
  /** The coordinator's time when the status was read; ages of load reports are counted from it. */
  at?: string;
  /** The coordinator machine's CPU load: the load of one thread averaged over a minute, 1 being a fully used machine. */
  cpuLoad?: number;
  memory: { usedBytes: number; totalBytes: number; processBytes: number };
  disk: FilesystemStatusViewModel;
  storage: {
    artifacts: FilesystemStatusViewModel;
    temporaryDirectory: FilesystemStatusViewModel;
    workspaceScratch: FilesystemStatusViewModel;
  };
  uptimeSeconds: number;
}

export interface IssueConversationMessageViewModel {
  id: number;
  stageId: string | null;
  actorType: string;
  actorId: string;
  actorName: string;
  actorAvatar?: string | null;
  actorTitle: string | null;
  message: string;
  createdAt: string;
}

/** The item tab's description: the body as its author wrote it, without Conveyor's delivery blocks. */
export interface IssueDescriptionViewModel {
  issueId: string;
  description: string;
}

export interface IssueConversationViewModel {
  issueId: string;
  messages: readonly IssueConversationMessageViewModel[];
}

export interface IssueJourneyTransitionViewModel {
  id: string;
  fromStage: string | null;
  toStage: string | null;
  kind: string;
  status: string;
  resultStatus: string | null;
  reason: string | null;
  requiredFixes: readonly string[];
  /** The gate or step that sent the item back, for a return that named one. */
  gate?: string | null;
  actor: string;
  createdAt: string;
  completedAt: string | null;
}

/** One evaluation of a function gate during a stage, for the item's history. */
export interface IssueGateEvaluationViewModel {
  stage: string;
  list: "enter-gate" | "exit-gate";
  gateId: string;
  /** `<file>#<function>`. */
  gate: string;
  result: "passed" | "failed" | "error";
  message: string;
  evaluatedAt: string;
}

export interface SkippedReviewViewModel {
  author: string | null;
  url: string;
  skippedAt: string;
  active: boolean;
}

/** A stored review finding as the issue inspector lists it; `type` is the fixed taxonomy value. */
export interface FindingViewModel {
  id: string;
  type: string;
  state: string;
  author: string;
  location: string | null;
  url: string;
  summary: string;
  /** P1-P3; absent for a finding recorded outside review, imported or stored before priorities existed. */
  priority?: string;
  /** An open finding that does not block the review (still open, not fixed); absent otherwise. A finding closed as won't fix has the state `wontfix`. */
  advisory?: true;
  /** Who dismissed the finding and why; absent unless it is dismissed. */
  dismissal?: { actor: string; reason: string };
}

export interface StageUsageViewModel {
  stageId: string;
  runs: number;
  /** Seconds the runs took, summed. */
  runSeconds: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** The price of the runs that have one, in USD at API prices (an estimate); null when no run has a price. */
  amount: number | null;
  /** Runs without a price; the amount is then only the known part. */
  unpricedRuns: number;
  /** True when a run's output count is partial (no final event, or recorded before counts were exact). */
  outputIncomplete: boolean;
}

export interface IssueJourneyViewModel {
  issueId: string;
  now: {
    stage: string | null;
    state: string;
    reason: string | null;
    since: string | null;
  };
  transitions: readonly IssueJourneyTransitionViewModel[];
  /** The function gates' answers during the item's stages, oldest first. */
  gateEvaluations?: readonly IssueGateEvaluationViewModel[];
  /** What the item's runs used in each stage they ran in; a stage without runs has no entry. */
  usage: readonly StageUsageViewModel[];
  skippedReviews: readonly SkippedReviewViewModel[];
  findings: readonly FindingViewModel[];
}

export interface StageActorViewModel {
  type: "agent" | "script";
  name: string;
  title: string | null;
}

export interface StageColumnViewModel {
  id: string;
  name: string;
  /** The stage's configured description, shown in its information dialog. */
  description?: string | null;
  /** The stage's configured emoji, shown beside its name. */
  icon?: string | null;
  actors: readonly StageActorViewModel[];
  cost: string | null;
  totalIssues: number;
  page: number;
  totalPages: number;
  issues: readonly IssueCardViewModel[];
}

export interface DashboardPageSelection {
  view: DashboardView;
  /** Configured repository selected by the repository detail page, if any. */
  repositoryId?: string | null;
  column: string | null;
  page: number;
  doneLimit: number;
  runId: string | null;
  issueId: string | null;
  /** Dashboard repository filters, also understood by the server for no-JS forms. */
  repositoryIds?: readonly string[];
  q?: string;
  state?: string | null;
  /** The station the board shows alone (`?stage=`). */
  stageFilter?: string | null;
  /** Recent page event categories; an empty list means its non-roll-up default. */
  recentTypes?: readonly RecentActivityType[];
  recentCursor?: { occurredAt: string; id: string | null } | null;
}

export type DashboardView = "board" | "recent" | "setup" | "team" | "reports" | "repositories" | "repository" | "status" | "worker";

/**
 * The kinds of entry on the Activity page: an item's moves between stages, and what people,
 * agents and the system did. `run` and `rollup` are shown only when chosen.
 */
export type RecentActivityType = "done" | "stopped" | "sent-back" | "moved-forward" | "new" | "resumed" | "rollup" | "question" | "decision" | "change" | "run" | "system";

export interface RecentActivityEventViewModel {
  id: string;
  occurredAt: string;
  type: RecentActivityType;
  /** The item it is about; all four are null for an entry about the system, such as a worker. */
  repository: string | null;
  repositoryColor: number;
  issueNumber: number | null;
  issueTitle: string | null;
  issueUrl: string | null;
  /** The stage names of a move. */
  fromStage: string | null;
  toStage: string | null;
  reason: string | null;
  /** What happened, in a sentence, for an entry that is not a move. */
  summary: string | null;
  /** Who did it, when a person, the CLI or an agent did: an account's username, "CLI" or "Agent". */
  actor: string | null;
}

export interface RecentActivityViewModel {
  types: readonly RecentActivityType[];
  repositoryIds: readonly string[];
  events: readonly RecentActivityEventViewModel[];
  nextCursor: { occurredAt: string; id: string | null } | null;
  rangeStartedAt: string | null;
}

export interface RepositoryDashboardItem {
  number: number;
  title: string;
  stage: string | null;
  state: "Running" | "Queued" | "Waiting" | "Needs you" | "Blocked";
}

export interface RepositorySkippedReviewItemViewModel {
  number: number;
  title: string;
  count: number;
}

/** What the checks of a repository's working environment say now. */
export interface RepositoryEnvironmentSummary {
  status: "healthy" | "failed" | "unchecked";
  /** The open problems: the failed prerequisite and what was observed. */
  problems: readonly { prerequisite: string; detail: string; engineMessage?: string; workerId: string; openedAt: string }[];
  /** When the last check completed; null when none did. */
  checkedAt: string | null;
}

export interface RepositoryDashboardSummary {
  id: string;
  address: string;
  addressUrl: string | null;
  color: number;
  health: "healthy" | "starting" | "degraded";
  startup?: "waiting" | "onboarding" | "reconciling" | null;
  error: string | null;
  errorSummary: string | null;
  environment?: RepositoryEnvironmentSummary;
  lastReconciledAt: string | null;
  pause?: { actor: string; pausedAt: string; reason: string | null } | null;
  backlog: number;
  stages: readonly { id: string; name: string; count: number }[];
  done: number;
  items: readonly RepositoryDashboardItem[];
  deliveries: readonly { number: number; title: string; deliveredAt: string }[];
  skippedReviewItems: readonly RepositorySkippedReviewItemViewModel[];
  capacity: { busy: number; slots: number };
  setup: {
    pipeline: string;
    baseBranch: string;
    itemProvider: string;
    itemSync: "webhook" | "polling";
    /** For webhook sync: whether deliveries arrive, so waits rely on them; null while polling. */
    webhooks: "healthy" | "unhealthy" | null;
    /** GitHub requests made for this repository in the last hour, as "source count" pairs, busiest first. */
    githubCalls: { total: number; bySource: ReadonlyArray<{ source: string; count: number }> };
    ciProvider: string | null;
    ciMode: "required" | "advisory" | "disabled";
    systemLabels: readonly string[];
  };
  trust: {
    visibility: "public" | "private" | "unknown";
    checkedAt: string | null;
    warning: string | null;
    permissionThreshold: string;
    extraTrustedLogins: readonly string[];
    ignoredInputCategories: readonly string[];
  };
  report30d: { delivered: number; inputTokens: number; outputTokens: number; agentMs: number };
}

export interface RestrictedRepositoryDashboardSummary {
  id: string;
  folder: string;
  agentEgressHosts: readonly string[];
}

export interface DashboardAccountViewModel {
  id: string;
  username: string;
  role: "superuser" | "user";
  avatar: string;
}

export interface NotificationPreferencesViewModel {
  questions: boolean;
  stopped: boolean;
  done: boolean;
}

/** The tabs of the Settings dialog. */
export type SettingsTab = "notifications" | "theme" | "users" | "profile";

/** A dialog open over the page: Settings on one of its tabs, or About. */
export type AppDialog = { kind: "settings"; tab: SettingsTab } | { kind: "about" };

export interface SteeringEventViewModel {
  sequence: number;
  type: string;
  text: string;
  createdAt: string;
}

export interface SteeringRunViewModel {
  id: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  events: readonly SteeringEventViewModel[];
}

/** One thing the Operator decided for the owner, as the decisions list shows it. */
export interface OperatorDecisionViewModel {
  id: number;
  kind: "answer" | "approval";
  issueId: string;
  repository: string;
  issueNumber: number;
  issueTitle: string;
  /** The question's prompt, or the gate the approval was for. */
  subject: string;
  /** The option chosen, or `approved head <sha>`. */
  choice: string;
  reason: string;
  /** For an answer: the question's options, so the owner can choose another. */
  options: readonly string[];
  state: "decided" | "changed" | "withdrawn";
  createdAt: string;
  /** Whether the owner can still change it: not corrected yet, and the item is not merged. */
  changeable: boolean;
}

export interface SteeringViewModel {
  enabled: boolean;
  agent: string | null;
  /** Why the configured Operator cannot work (its runner cannot run it); null when it can or none is configured. */
  problem?: string | null;
  /** Why the most recent Operator run of any kind failed; null unless that run failed. */
  latestFailure?: string | null;
  selected: SteeringRunViewModel | null;
  recent: readonly { id: string; status: string; startedAt: string }[];
  /** What the Operator decided for the owner (answers and approvals), newest first. */
  decisions?: readonly OperatorDecisionViewModel[];
}

export interface QuestionViewModel {
  id: string;
  issueId: string;
  repository: string;
  /** One-based palette slot assigned by repository configuration order. */
  repositoryColor: number;
  issueNumber: number;
  issueTitle: string;
  prompt: string;
  reason: string;
  options: readonly { id: string; label: string; description?: string }[];
  allowFreeText: boolean;
  answerError?: string | null;
  /** Set when the Operator handed the question over as the owner's: the category that keeps it theirs and the option it recommends. */
  handover?: { category: string; recommended: string; reason: string };
}

/** One item of a group of questions and stops with one cause. */
export interface GroupItemViewModel {
  issueId: string;
  repository: string;
  repositoryColor: number;
  number: number;
  title: string;
  kind: "question" | "stop";
  /** The question's prompt, or the stop's reason. */
  detail: string | null;
  /** What the owner's last answer or retry of the group did for this item. */
  result: string | null;
}

/** Questions and stops the Operator found to share one cause: one Needs you entry the owner answers or retries once. */
export interface GroupViewModel {
  id: string;
  cause: string;
  items: readonly GroupItemViewModel[];
  /** The options of the group's questions (each once), and whether any of them takes free text. */
  options: readonly { id: string; label: string; description?: string }[];
  allowFreeText: boolean;
  hasQuestions: boolean;
  hasStops: boolean;
}

export interface DashboardViewModel {
  title: string;
  project: string;
  totalUsage: string;
  harnessUsage: readonly HarnessQuotaViewModel[];
  /** The machines that joined as workers; absent without a worker endpoint. */
  workers?: readonly WorkerViewModel[];
  /** The coordinator machine's own status, once the browser has read it. */
  status?: SystemStatusViewModel | null;
  /** The time the ages of load reports count from. */
  now?: string;
  /** Admission is paused while this service drains; null when it admits new work. */
  draining: {
    reason: string;
    upgrade: { version: string; releaseUrl: string } | null;
  } | null;
  updatedAt: string;
  revision: string;
  view: DashboardView;
  repositoryId: string | null;
  /** The repository whose dialog is open over the view, if any. */
  repositoryDialog?: string | null;
  /** `stage`: the station the board shows alone, chosen on the line or in the Stage filter. */
  boardFilters?: { repositories: readonly string[]; q: string; state: string | null; stage?: string | null };
  recent?: RecentActivityViewModel;
  counts: { board: number; attention: number };
  activeWork: {
    runnerCount: number;
    runnerCapacity: number;
    runs: readonly ActiveRunViewModel[];
  };
  stages: readonly StageColumnViewModel[];
  backlog: readonly IssueCardViewModel[];
  done: StageColumnViewModel;
  attention: StageColumnViewModel;
  questions: readonly QuestionViewModel[];
  /** Groups of questions and stops with one cause; their items are not in `questions` or `needsYou`. */
  groups?: readonly GroupViewModel[];
  needsYou: readonly IssueCardViewModel[];
  systemWarnings: readonly string[];
  /** Durable, provider-free repository summaries used by Board and repository views. */
  repositories: readonly RepositoryDashboardSummary[];
  /** Rendered only for a superuser on repository details. */
  restrictedRepositories: readonly RestrictedRepositoryDashboardSummary[];
  steering: SteeringViewModel;
  selectedIssue: IssueCardViewModel | null;
  /** The whole configuration, loaded only for the Setup view. */
  setup?: SetupViewModel;
  /** Read-only agent profiles, loaded only for the team view. */
  team?: readonly AgentProfileViewModel[];
  report?: ReportViewModel;
  /** The running server's build, read from the server once. */
  build?: { version: string; commit: string; builtAt: string | null; runtime: string };
  /** A worker and the steps it ran, loaded only for a worker's page. */
  workerPage?: WorkerPageViewModel;
  csrfToken: string;
  account?: DashboardAccountViewModel;
  /** Whether the shown view's own data is still loading or could not be loaded, in the browser. */
  viewStatus?: "loading" | "failed";
}

export interface WorkerViewModel {
  id: string;
  name: string;
  presence: "connected" | "draining" | "lost";
  /** When its presence last changed. */
  since: string;
  architecture: string | null;
  jobs: readonly WorkerJobViewModel[];
  /** Every active lease it holds, including those whose origin is gone: each takes a slot. */
  leases: number;
  slots: number | null;
  /** An operator lets it take no new jobs. */
  drained: boolean;
  /** The Conveyor release it reported at its last handshake; absent before its first. */
  release?: string;
  /** Its container engine and that engine's version; null when none works. */
  engine?: string | null;
  /** The agent harnesses installed on it and their versions, by harness type. */
  harnesses?: Readonly<Record<string, string>>;
  /** Its newest report of its machine's load; null or absent when it never sent one. */
  load?: WorkerLoadViewModel | null;
  /** What is wrong with it now and what to do, built by Conveyor; absent or empty when nothing is. */
  problems?: readonly WorkerProblemViewModel[];
}

/** One problem of a machine: its kind and the sentence that says what to do. */
export interface WorkerProblemViewModel {
  kind: "little-disk" | "little-memory" | "unstable-connection" | "different-release" | "configured-lost";
  text: string;
}

/** One report of a machine's load, or the average of the reports of a period (then `at` starts the period). */
export interface WorkerLoadViewModel {
  at: string;
  cpuLoad: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  diskFreeBytes: number;
  diskTotalBytes: number;
}

/** A step a worker ran, for the worker's page. */
export interface WorkerStepViewModel {
  id: string;
  repository: string | null;
  issueNumber: number | null;
  stageId: string;
  stepId: string | null;
  kind: "agent" | "script";
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  /** Null while it runs; `lost` is a worker lost together with the step. */
  outcome: "done" | "failed" | "interrupted" | "lost" | null;
}

/** One thing that happened to a worker; a release change names the release before and after. */
export type WorkerTimelineEntry =
  | { at: string; kind: "connected" | "lost" | "drained" | "resumed" }
  | { at: string; kind: "releaseChanged"; from: string; to: string };

/** A worker's page: the worker and a page of the steps it ran, the newest first. */
export interface WorkerPageViewModel {
  worker: WorkerViewModel;
  steps: readonly WorkerStepViewModel[];
  /** The step id the next older page follows; null on the last page. */
  nextBefore: string | null;
  /** What happened to the worker, the newest first. */
  timeline: readonly WorkerTimelineEntry[];
  /** Its reports over the last 24 hours (hourly) and the last 7 days (daily), oldest first, from `now`. */
  history?: { day: readonly WorkerLoadViewModel[]; week: readonly WorkerLoadViewModel[] };
  /** The coordinator's time the ages and windows count from. */
  now?: string;
}

/** A step that runs on a worker now. */
export interface WorkerJobViewModel {
  id: string;
  repository: string;
  issueNumber: number | null;
  stageId: string;
  stepId: string;
  since: string;
}

export interface HarnessQuotaViewModel {
  id: string;
  name: string;
  /** The harness type (`claude-code`, `codex`, …), which names it among a worker's installed harnesses. */
  type?: string;
  windows: import("../usage/quota").QuotaWindows;
}

export interface AgentSummaryViewModel {
  id: string;
  name: string;
  title: string;
}

export interface AgentUsageViewModel {
  /** Null for a role outside any pipeline, such as dashboard steering. */
  pipeline: string | null;
  stage: string | null;
  role: string;
}

export interface AgentProfileViewModel extends AgentSummaryViewModel {
  harness: string;
  model: string | null;
  effort: string | null;
  access: string;
  usage: readonly AgentUsageViewModel[];
  /** Granted MCP tool tasks grouped by task group, sorted. */
  tasks: ReadonlyArray<{ group: string; tasks: readonly string[] }>;
  /** Instruction text, or null when the file could not be read. */
  instructions: string | null;
}

/** One step of a stage on the Setup page: a task, with what happens when it fails. */
export interface SetupStepViewModel {
  task: string;
  /** The agents an `agent.run` step uses, in order of preference. */
  agents: readonly string[];
  /** A gate a person approves after its automatic check passes. */
  manual: boolean;
  /** When the step runs only for some CI modes (`ci.required`, …). */
  when: string | null;
  /** What a failure does, in words: "returns to Implementation", "stops", "retries". */
  onFail: string | null;
}

/** A repository's effective values for a gate entry it overrides. */
export interface SetupGateRepositoryViewModel {
  repository: string;
  /** The settings the repository runs the entry with; null when it has none. */
  with: Record<string, unknown> | null;
  onFail: string;
  /** The configuration file (relative to the Conveyor home) that sets the override, when known. */
  file: string | null;
}

/** One entry of a stage's enter or exit gates: a function or a built-in check. */
export interface SetupGateViewModel {
  id: string;
  kind: "function" | "check";
  /** `<file>#<function>` as configured, or the built-in task's name. */
  name: string;
  /** The task catalogue's description of a built-in check. */
  description: string | null;
  /** The entry's settings; null when it has none. */
  with: Record<string, unknown> | null;
  /** What a failure does, in words; the list's default when `onFail` is omitted. */
  onFail: string;
  /** The code of the gate file the next evaluation loads; null when it cannot be shown. */
  code: string | null;
  /** Why there is no code. */
  codeProblem: string | null;
  /** The configuration file (relative to the Conveyor home) that defines the entry, when known. */
  file: string | null;
  /** What to edit to change the gate file, relative to the Conveyor home. */
  gateFile: string | null;
  /** Says which file the code comes from when it is the packaged one. */
  gateFileNote: string | null;
  repositories: readonly SetupGateRepositoryViewModel[];
  /** The agents an `agent.run` check uses, in order of preference. */
  agents: readonly string[];
  /** A gate a person approves after its automatic check passes. */
  manual: boolean;
  /** When the entry runs only for some CI modes (`ci.required`, …). */
  when: string | null;
}

/** A configured stage, in pipeline order. */
export interface SetupStageViewModel {
  id: string;
  name: string;
  icon: string | null;
  description: string | null;
  concurrency: number;
  retries: number | null;
  manualApproval: boolean;
  actions: readonly SetupStepViewModel[];
  gate: readonly SetupStepViewModel[];
  /** The function gates and built-in checks run when an item enters the stage, in order; empty for a legacy stage. */
  enterGates: readonly SetupGateViewModel[];
  /** The function gates and built-in checks run before an item leaves the stage, in order; empty for a legacy stage. */
  exitGates: readonly SetupGateViewModel[];
  /** The repositories that pass this stage through without running it. */
  skippedBy: readonly string[];
}

export interface SetupPipelineViewModel {
  id: string;
  stages: readonly SetupStageViewModel[];
  /** The repositories that follow this pipeline. */
  repositories: readonly string[];
}

/** A repository's configuration; its live state comes from the board's model. */
export interface SetupRepositoryViewModel {
  id: string;
  pipeline: string;
  baseBranch: string;
  source: string;
  ci: string;
  concurrency: number;
  inFlight: string | null;
  services: readonly string[];
  systemLabels: readonly string[];
  egressHosts: number;
}

export interface SetupRunnerViewModel {
  id: string;
  type: string;
  agents: readonly string[];
}

export interface SetupFactViewModel { label: string; value: string }

/** Everything configured, read-only, for the Setup page. Never secrets, paths or environment values. */
export interface SetupViewModel {
  pipelines: readonly SetupPipelineViewModel[];
  repositories: readonly SetupRepositoryViewModel[];
  runners: readonly SetupRunnerViewModel[];
  /** How many runs may work at once across the installation. */
  runnerSlots: number;
  workers: { machines: ReadonlyArray<{ name: string; slots: number | null }>; heartbeat: string; lease: string } | null;
  rules: ReadonlyArray<{ title: string; facts: readonly SetupFactViewModel[] }>;
}

export type ReportPeriod = "7d" | "30d" | "90d" | "12m" | "all";

/** Delivery totals and per-item averages over a set of items and runs. Durations in milliseconds. */
export interface ReportTotals {
  /** Items that finished their last stage in the period. */
  delivered: number;
  /** Items currently enrolled and not done. */
  inProgress: number;
  /** Runs started in the period, and how many of them did not succeed. */
  runs: number;
  failedRuns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Wall time of the runs started in the period. */
  agentMs: number;
  /** Averages over the delivered items, each counted over its whole life; null without delivered items. */
  avgTokensPerItem: number | null;
  avgRunsPerItem: number | null;
  avgLeadMs: number | null;
  avgAgentMs: number | null;
  avgChecksWaitMs: number | null;
  avgWaitingForYouMs: number | null;
  avgQueuedMs: number | null;
  avgReturnsPerItem: number | null;
  avgStopsPerItem: number | null;
  /** Share of delivered items that never went back to an earlier stage. */
  firstPassRate: number | null;
}

export interface ReportRepositoryRow extends ReportTotals {
  id: string;
}

/** The steps one machine ran in the period: the coordinator, or one worker (by id, under the name recorded with its steps). */
export interface ReportMachineRow {
  key: string;
  kind: "coordinator" | "worker";
  name: string;
  steps: number;
  runMs: number;
  /** Share of the steps that failed (0 to 1). */
  failedShare: number;
  /** Share of the steps that were lost with the worker (0 to 1). */
  lostShare: number;
  /** Mean wait for a worker of the steps that waited before starting on this worker; null for the coordinator and when none waited. */
  avgWaitMs: number | null;
}

/** `rounds` are the review rounds that raised this type; `share` is `rounds` over all rounds in scope (null when none). */
export interface ReportFindingTypeRow { type: string; findings: number; rounds: number; share: number | null }

/** Who cleared a stop: Conveyor by itself, the Operator, a person, or no record says. */
export type ClearanceActor = "Conveyor" | "Operator" | "Person" | "Not recorded";

/** A share of merged items with the items it counts; `share` is null when there are no merged items to share over. */
export interface DeliveryShare { count: number; of: number; share: number | null }

/** The delivery autonomy figures of a scope and a period. Items are those with a recorded merge in the period. */
export interface DeliveryReport {
  /** The merges counted: from this instant (null for all time) up to, but not including, `to`. */
  from: string | null;
  to: string;
  /** The same share of the immediately preceding period of equal length; null for all time and when it has no merges. */
  previous: DeliveryShare | null;
  /** Merged items that reached their merge without a stop, over all merged items. */
  stopFree: DeliveryShare;
  /** The stop-free share's percentage points above the previous period's; null when either share is unavailable. */
  changePoints: number | null;
  /** The target share in percent. */
  target: number;
  /** Merged items no person had to restart, answer, retry or relabel. */
  withoutPerson: DeliveryShare;
  /** True when a merged item's retained events do not reach back to its enrolment, so `withoutPerson` rests on available records. */
  withoutPersonPartial: boolean;
  /** Stops that began in the period, by cause (causes with none are left out). */
  causes: readonly { cause: string; stops: number; items: number; medianMs: number | null }[];
  /** The stops of `causes` by who cleared them; every actor is listed. */
  clearedBy: readonly { actor: ClearanceActor; stops: number }[];
  /** Completed returns in the period by the stage they left and the gate or step that sent the item back. */
  rework: readonly { stage: string; reason: string; returns: number }[];
  /** The run time of checks that completed in the period on code unchanged since their preceding execution. */
  unchangedCodeCheckMs: number;
}

/** What a drill-down lists: merged items, or individual stops. */
export interface DeliveryEntry {
  repository: string;
  number: number;
  title: string;
  /** For an item: when it merged; for a stop: when it began. */
  at: string;
  /** Items only: which of the compared periods the merge belongs to. */
  period?: "selected" | "preceding";
  /** Stops only. */
  issueId?: string;
  stopId?: string;
  cause?: string;
  open?: boolean;
  clearedAt?: string | null;
  clearedBy?: ClearanceActor | null;
}

export interface DeliveryDrilldown { figure: string; title: string; entries: readonly DeliveryEntry[] }

/** One step of the report's trend: a day, a week or a month, by the length of the period. */
export interface ReportTrendPoint {
  /** The first day of the step (`YYYY-MM-DD`, UTC). */
  start: string;
  /** Moves of an item to a later stage, deliveries left out. */
  moved: number;
  delivered: number;
  /** Items sent back to an earlier stage. */
  returns: number;
  /** Stops that started in the step. */
  stops: number;
  /** Questions agents asked in the step. */
  questions: number;
  tokens: number;
  /** Time parked on CI, and on anything else outside the agent (deploys, scripts, other items), that started in the step. */
  ciWaitMs: number;
  otherWaitMs: number;
  agentMs: number;
  /** The mean lead time of the items delivered in the step, or null when none was. */
  avgLeadMs: number | null;
}

/** Tokens of the runs one kind of harness ran, in total and per repository. */
export interface ReportProviderRow {
  /** The harness type (`claude-code`, `codex`, …), or `unknown` for runs whose agent is no longer configured. */
  provider: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  byRepository: readonly { id: string; tokens: number }[];
}

/** How long items stayed in one stage: the wall time between arriving and leaving, and the agents' share of it. */
export interface ReportStageTimeRow {
  id: string;
  name: string;
  /** Items that spent time in the stage in the period. */
  items: number;
  avgMs: number | null;
  avgAgentMs: number | null;
  /** Returns this stage's gates sent back to an earlier stage. */
  returnsFrom: number;
}

/** One item that was sent back most often in the period. */
export interface ReportReturnItem { repository: string; number: number; title: string; returns: number; stops: number; delivered: boolean }

export interface ReportReturns {
  /** Items with activity in the period by how often they were sent back: 0, 1, 2 and 3 or more. */
  distribution: readonly { returns: "0" | "1" | "2" | "3+"; items: number }[];
  /** The items sent back most often, most first; at most ten. */
  most: readonly ReportReturnItem[];
}

/** How often one repository's work called for a person in the period: the stops that started and the questions agents asked. */
export interface ReportRepositoryCalls { id: string; stops: number; questions: number }

export interface ReportViewModel {
  period: ReportPeriod;
  /** The dates chosen on the page (`YYYY-MM-DD`, both inclusive), or null when a preset period is. */
  range: { from: string; to: string } | null;
  delivery: DeliveryReport;
  /** The items or stops behind the delivery figure the address names, when it names one. */
  drilldown?: DeliveryDrilldown;
  /** Start of the period (ISO), null for all time. */
  since: string | null;
  /** The drilled-into repository, or null for every repository. */
  repository: string | null;
  repositories: readonly string[];
  totals: ReportTotals;
  byRepository: readonly ReportRepositoryRow[];
  /** The machines that ran steps in the period: the coordinator first, then workers by name. */
  byMachine: readonly ReportMachineRow[];
  /** Done items imported without a recorded delivery; left out of every figure. */
  importedWithoutHistory: number;
  /** The repositories the figures cover: the chosen ones, or every repository when none is chosen. */
  selected: readonly string[];
  /** The size of one trend step, and the steps from the start of the period to now. */
  granularity: "day" | "week" | "month";
  trend: readonly ReportTrendPoint[];
  providers: readonly ReportProviderRow[];
  stageTime: readonly ReportStageTimeRow[];
  returns: ReportReturns;
  /** Stops and questions of the period, per repository. What stands still right now is on the board, not here. */
  calls: readonly ReportRepositoryCalls[];
  generatedAt: string;
}
