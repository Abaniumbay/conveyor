// Operational inspection and recovery through the running service: status, board, item, questions.

import path from "node:path";
import { tmpdir } from "node:os";

import { loadConfig } from "../../config/load";
import { BUILD, versionLine } from "../../version";
import { reasonSummary } from "../../web/format";
import { formatElapsed } from "../../web/app/format";
import { CliError, EXIT } from "../args";
import { positional, printJson, stringOption, type Command, type CommandContext } from "../command";
import type { StopExplanationView } from "../../core/stop-explanation";
import { githubOutageLine } from "../../app/github-outage";
import { control, ServiceUnavailable } from "../control-client";
import { autoUpgradeSummary } from "./service";
import { filesystemPressure, filesystemPressureDetail, type FilesystemMeasure, type FilesystemPressure } from "../filesystem-pressure";

/** Where a run or step ran: absent without a recorded machine, so nothing is claimed. */
type Machine = { kind: "coordinator" } | { kind: "worker"; name: string };
const machineName = (machine: Machine | null | undefined) => (machine ? (machine.kind === "worker" ? machine.name : "coordinator") : null);

interface StatusPayload {
  version: { version: string; commit: string };
  pid: number;
  home: string;
  config: string;
  logs: string;
  database: string;
  artifacts?: string;
  temporary?: string;
  /** Last measured bytes of each state directory; absent from an older service. */
  disk?: Record<string, number>;
  dashboardUrl: string;
  startedAt: string;
  supervised: boolean;
  configHash: string;
  ready: boolean;
  startup: { state: "starting" | "ready" | "degraded"; repository: string | null; phase: "waiting" | "onboarding" | "reconciling" | null };
  draining: { since: string; reason: string } | null;
  githubOutage?: { since: string; waiting: number } | null;
  runners: { limit: number; busy: number };
  active: Array<{ item: string; stage: string; machine?: Machine | null }>;
  steering: number;
  stopped: Array<{ item: string; title: string; stage: string | null; state: string | null; reason: string | null; whatHappened?: string | null }>;
  /** Absent from a service older than this command. */
  awaitingSource?: Array<{ item: string; title: string; stage: string; since: string }>;
  openQuestions: number;
}

/** One size per directory, or "unavailable" for a directory with no measured size. */
function diskSummary(names: string[], disk: Record<string, number>): string {
  return names.map((name) => (disk[name] === undefined ? `${name} unavailable` : `${name} ${formatBytes(disk[name])}`)).join(", ");
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** The state locations from the configuration, or the home layout when it does not load. */
export async function statePaths(context: CommandContext): Promise<{ state: string; logs: string; artifacts: string; worktrees: string; backups: string }> {
  const config = await loadConfig(context.paths.config, null, { home: context.paths.home }).catch(() => null);
  return stateDirectories(config, context.paths);
}

/** The five state directories by the name status reports them under; shared with the coordinator's measurements. */
export function stateDirectories(
  config: { settings: { database: string; logs: string; artifacts: string; workspaces: string } } | null,
  paths: { state: string; logs: string; artifacts: string; worktrees: string; backups: string },
): { state: string; logs: string; artifacts: string; worktrees: string; backups: string } {
  return {
    state: config ? path.dirname(config.settings.database) : paths.state,
    logs: config?.settings.logs ?? paths.logs,
    artifacts: config?.settings.artifacts ?? paths.artifacts,
    worktrees: config?.settings.workspaces ?? paths.worktrees,
    backups: paths.backups,
  };
}

/** Local filesystem capacity is available even while the Conveyor service is down. */
export async function statusFilesystems(
  paths: { artifacts: string; temporary?: string },
  measureFilesystem?: FilesystemMeasure,
): Promise<FilesystemPressure[]> {
  return filesystemPressure({ artifacts: paths.artifacts, temporary: paths.temporary ?? tmpdir() }, measureFilesystem);
}

/** The status section of items whose source has not shown their stage for too long; a service older than this command sends none. */
function awaitingSourceLines(entries: StatusPayload["awaitingSource"] = []): string[] {
  return [`Awaiting source: ${entries.length}`, ...entries.map((entry) => `  ${entry.item} ${entry.stage} since ${entry.since}: ${entry.title}`)];
}

export const status: Command = {
  name: "status",
  summary: "show versions, paths, dashboard URL, service health, capacity, stopped items and disk usage",
  async run(context) {
    let unreachable: string | undefined;
    const service = await control<StatusPayload>(context, "GET", "/v1/status").catch((error: unknown) => {
      if (!(error instanceof ServiceUnavailable)) throw error;
      unreachable = error.reason;
      return null;
    });
    const paths = await statePaths(context);
    // A reachable service owns both paths. Falling back preserves status output for a stopped
    // service and for an older service that has not yet exposed its filesystem locations.
    const filesystemPaths = service?.artifacts && service.temporary
      ? { artifacts: service.artifacts, temporary: service.temporary }
      : paths;
    const filesystems = await statusFilesystems(filesystemPaths);
    // Sizes come only from the running service's background measurement; nothing is walked here.
    const disk = service?.disk ?? {};
    if (context.json) {
      printJson(context, {
        installed: BUILD,
        running: service !== null,
        service,
        disk,
        filesystems,
        warnings: filesystems.filter((filesystem) => filesystem.status === "warn"),
      });
      return service ? EXIT.ok : EXIT.unavailable;
    }
    const lines = [`Installed: ${versionLine()}`];
    if (!service) {
      lines.push(unreachable ? `Service: not reachable: ${unreachable}` : "Service: not running", `Home: ${context.paths.home}`, `Configuration: ${context.paths.config}`);
    } else {
      const health = service.draining
        ? `draining since ${service.draining.since} (${service.draining.reason})`
        : service.startup.state === "starting"
          ? `starting${service.startup.repository ? `: ${service.startup.phase ?? "waiting"} ${service.startup.repository}` : ""}`
          : service.startup.state === "degraded"
            ? `degraded${service.startup.repository ? `: ${service.startup.repository}` : ""}`
            : service.ready ? "ready" : "not ready (see conveyor logs)";
      lines.push(
        `Service: running ${service.version.version} (${service.version.commit.slice(0, 12)}), pid ${service.pid}, since ${service.startedAt}; ${health}`,
        `Dashboard: ${service.dashboardUrl}`,
        `Home: ${service.home}`,
        `Configuration: ${service.config} (${service.configHash.slice(0, 12)})`,
        `Logs: ${service.logs}`,
        ...(service.githubOutage && service.githubOutage.waiting > 0 ? [githubOutageLine(service.githubOutage)] : []),
        `Runners: ${service.runners.busy} of ${service.runners.limit} busy${service.steering ? `, ${service.steering} steering run` : ""}`,
        ...service.active.map((entry) => `  running ${entry.item} ${entry.stage}${machineName(entry.machine) ? ` on ${machineName(entry.machine)}` : ""}`),
        `Stopped items: ${service.stopped.length}`,
        // The full reason can hold whole CI log excerpts; `conveyor item show` prints it.
        ...service.stopped.map((entry) => `  ${entry.item} ${entry.stage ?? "-"} ${entry.state}: ${entry.whatHappened ?? (entry.reason ? reasonSummary(entry.reason, 200) : entry.title)}`),
        ...awaitingSourceLines(service.awaitingSource),
        `Open questions: ${service.openQuestions}${service.openQuestions ? " (conveyor questions list)" : ""}`,
      );
    }
    lines.push(`Auto-upgrade: ${await autoUpgradeSummary()}`);
    lines.push(`Disk: ${diskSummary(Object.keys(paths), disk)}`);
    lines.push(...filesystems.map((filesystem) =>
      `Filesystem ${filesystem.name}: ${filesystem.status === "warn" ? "WARNING " : ""}${filesystemPressureDetail(filesystem)}`,
    ));
    context.out(lines.join("\n"));
    return service ? EXIT.ok : EXIT.unavailable;
  },
};

interface BoardEntry { item: string; title: string; stage: string | null; state: string | null; warning: string | null; url: string }

export const board: Command = {
  name: "board",
  summary: "list the current work Conveyor tracks with its stage and state",
  options: { all: { type: "boolean", description: "also list retained history: finished Done items and items closed outside the workflow" } },
  async run(context) {
    const entries = await control<BoardEntry[]>(context, "GET", context.options.all ? "/v1/board?all=1" : "/v1/board");
    if (context.json) return printJson(context, entries);
    if (entries.length === 0) return context.out("No items.");
    const width = Math.max(...entries.map((entry) => entry.item.length));
    context.out(entries.map((entry) =>
      `${entry.item.padEnd(width)}  ${(entry.stage ?? "-").padEnd(14)} ${(entry.state ?? "-").padEnd(18)} ${entry.title}${entry.warning ? `\n${" ".repeat(width + 2)}! ${entry.warning}` : ""}`,
    ).join("\n"));
  },
};

const itemPath = (context: CommandContext, suffix = "") => `/v1/items/${encodeURIComponent(positional(context, 0, "item (for example conveyor:90)"))}${suffix}`;

interface ItemPayload {
  item: string; title: string; url: string; stage: string | null; state: string | null; since: string | null;
  /** The stage's own working time, and how long a stopped item has waited for a person since; null when not known or not waiting. */
  stageSeconds: number | null; waitedSeconds: number | null;
  blocker: string | null; warning: string | null; paused: boolean; promoted: boolean;
  /** The stage ids at which the item waits for a person's approval, and the warnings about approval labels that name no stage. */
  approvalRequiredStages: string[]; approvalWarnings: string[];
  explanation: StopExplanationView | null;
  childrenContinue: boolean;
  question: { id: string; prompt: string; options: unknown[] } | null;
  actions: string[];
}

/** The five parts of a stop's explanation and the commands that choose its options. */
function explanationLines(reference: string, explanation: StopExplanationView): string[] {
  return [
    `What happened: ${explanation.whatHappened}`,
    `Why: ${explanation.why}`,
    `What it holds up: ${explanation.holdsUp.summary}${explanation.holdsUp.waiting.length > 0 ? ` (${explanation.holdsUp.waiting.join("; ")})` : ""}`,
    `Who has to act: ${explanation.whoActs}`,
    "Options:",
    ...explanation.options.flatMap((option) => [
      `  - ${option.label}${option.recommended ? ` (recommended: ${option.recommendedReason})` : ""}`,
      `    ${option.action}`,
      `    Cost or risk: ${option.cost}`,
      `    Choose it: conveyor item choose ${reference} ${option.id}`,
    ]),
    `  Or answer in your own words: conveyor item answer ${reference} <text>`,
  ];
}

/** The explanation of a stop, then its technical reason in full. */
function stopLines(item: ItemPayload): string[] {
  return [
    ...(item.explanation ? explanationLines(item.item, item.explanation) : []),
    ...(item.blocker ? [item.explanation ? `Technical reason:\n${item.blocker}` : `Blocker: ${item.blocker}`] : []),
  ];
}

/** The stage's own time and, apart from it, a stopped item's wait for a person. */
function timeLines(item: ItemPayload): string[] {
  return [
    ...(item.stageSeconds != null ? [`Time in stage: ${formatElapsed(item.stageSeconds)}`] : []),
    ...(item.waitedSeconds != null ? [`Waiting for you: ${formatElapsed(item.waitedSeconds)}`] : []),
  ];
}

export const itemShow: Command = {
  name: "item show",
  usage: "<item>",
  summary: "explain an item's stage, its concrete blocker and the recovery actions available",
  async run(context) {
    const item = await control<ItemPayload>(context, "GET", itemPath(context));
    if (context.json) return printJson(context, item);
    context.out([
      `${item.item}: ${item.title}`,
      `  ${item.url}`,
      `Stage: ${item.stage ?? "-"}   State: ${item.paused ? "paused" : item.state === "waiting" ? "Waiting" : item.state === "queued" ? "Queued" : item.state ?? "-"}${item.since ? `   Since: ${item.since}` : ""}`,
      ...timeLines(item),
      ...(item.promoted ? ["Promoted: it goes first wherever items wait for a slot"] : []),
      ...stopLines(item),
      ...(item.warning && item.warning !== item.blocker ? [`Warning: ${item.warning}`] : []),
      ...item.approvalWarnings.map((warning) => `Warning: ${warning}`),
      ...(item.approvalRequiredStages.length > 0 ? [`Approval required at: ${item.approvalRequiredStages.join(", ")}`] : []),
      ...(item.childrenContinue ? ["Children can keep running while this parent waits."] : []),
      ...(item.question ? [`Question ${item.question.id}: ${item.question.prompt}`] : []),
      item.actions.length > 0 ? "Actions:" : "No recovery action applies.",
      ...item.actions.map((action) => `  - ${action}`),
    ].join("\n"));
  },
};

interface HistoryRun { id: string; stageId: string; stepId: string | null; kind: string; startedAt: string; finishedAt: string | null; outcome: string | null; machine: Machine | null }
interface Transition { fromStage: string | null; toStage: string | null; kind: string; status: string; resultStatus: string | null; reason: string | null; actor: string; createdAt: string }

interface GateEntry { stage: string; list: string; gateId: string; gate: string; result: string; message: string; evaluatedAt: string }
interface ApprovalChange { stage: string; required: boolean; createdAt: string }

/** The history lines of an item's function gate evaluations. */
function gateLines(gates: GateEntry[] = []): string[] {
  return gates.map((gate) => `${gate.evaluatedAt}  gate       ${gate.stage} ${gate.list} ${gate.gateId} (${gate.gate})  ${gate.result}${gate.message ? `\n    ${gate.message}` : ""}`);
}

export const itemHistory: Command = {
  name: "item history",
  usage: "<item>",
  summary: "list an item's stage transitions, oldest first",
  async run(context) {
    const history = await control<{ item: string; transitions: Transition[]; gates?: GateEntry[]; runs: HistoryRun[]; approvals: ApprovalChange[] }>(context, "GET", itemPath(context, "/history"));
    if (context.json) return printJson(context, history);
    if (history.transitions.length === 0 && history.runs.length === 0 && history.approvals.length === 0) return context.out(`${history.item} has no transitions yet.`);
    const lines = history.transitions.map((entry) =>
      `${entry.createdAt}  ${entry.kind.padEnd(10)} ${entry.fromStage ?? "-"} -> ${entry.toStage ?? "-"}  ${entry.resultStatus ?? entry.status}  ${entry.actor}${entry.reason ? `\n    ${entry.reason}` : ""}`,
    );
    for (const change of history.approvals) lines.push(`${change.createdAt}  approval   ${change.stage}  approval requirement turned ${change.required ? "on" : "off"}`);
    lines.push(...gateLines(history.gates));
    if (history.runs.length > 0) {
      lines.push("Runs and steps:");
      for (const run of history.runs) {
        const machine = machineName(run.machine);
        lines.push(`  ${run.startedAt}  ${run.kind.padEnd(8)} ${run.stageId}${run.stepId ? `/${run.stepId}` : ""}  ${run.finishedAt ? `${run.outcome ?? "ended"} ${run.finishedAt}` : "running"}${machine ? `  on ${machine}` : ""}`);
      }
    }
    context.out(lines.join("\n"));
  },
};

export const gateTry: Command = {
  name: "gate try",
  usage: "<item> <stage> <gate>",
  summary: "run one configured function gate on an item's current state and print the result; nothing is recorded or moved",
  async run(context) {
    const item = positional(context, 0, "item (for example conveyor:90)");
    const stage = positional(context, 1, "stage id");
    const gate = positional(context, 2, "gate id");
    const result = await control<{ item: string; kind: "passed" | "failed" | "error"; message: string }>(context, "POST", `/v1/items/${encodeURIComponent(item)}/gate`, { stage, gate });
    if (context.json) printJson(context, result);
    else context.out(`${result.item} ${stage} ${gate}: ${result.kind}${result.message ? `\n${result.message}` : ""}`);
    // passed 0, failed 1, error 3: a script can tell a gate that says no from a gate that could not run.
    return result.kind === "passed" ? EXIT.ok : result.kind === "failed" ? EXIT.failure : EXIT.config;
  },
};

interface RunEvent { id: number; runId: string; stageId: string; kind: string; type: string; payload: unknown; createdAt: string; machine?: Machine | null }

/** A one-line summary of a run event's payload. */
export function eventText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    for (const key of ["text", "message", "summary", "reason"]) if (typeof record[key] === "string") return record[key] as string;
  }
  const text = JSON.stringify(payload);
  return text.length > 400 ? `${text.slice(0, 400)}...` : text;
}

export const itemLogs: Command = {
  name: "item logs",
  usage: "<item>",
  summary: "print an item's run history (agent events, tool calls, checks), optionally following it",
  options: { follow: { type: "boolean", description: "keep printing new events until interrupted" } },
  async run(context) {
    let after = 0;
    const print = (events: RunEvent[]) => {
      for (const event of events) {
        context.out(context.json ? JSON.stringify(event) : `${event.createdAt} [${event.stageId}/${event.kind}]${machineName(event.machine) ? ` on ${machineName(event.machine)}` : ""} ${event.type}: ${eventText(event.payload)}`);
        after = event.id;
      }
    };
    for (;;) {
      const page = await control<{ events: RunEvent[] }>(context, "GET", `${itemPath(context, "/logs")}?after=${after}`);
      print(page.events);
      if (page.events.length === 500) continue;
      if (!context.options.follow) return;
      await Bun.sleep(1_000);
    }
  },
};

export const itemRetry: Command = {
  name: "item retry",
  usage: "<item>",
  summary: "retry a stopped item at its stage, or a configured CI return stage",
  options: { note: { type: "string", value: "<text>", description: "a note added to the item's conversation" } },
  async run(context) {
    const result = await control<{ item: string; status: string; stageId: string }>(context, "POST", itemPath(context, "/retry"), { note: stringOption(context, "note") ?? "" });
    if (context.json) return printJson(context, result);
    context.out(`${result.item}: ${result.stageId} ${result.status === "started" ? "started" : "queued (it starts when capacity and dependencies allow)"}.`);
  },
};

async function chooseOption(context: CommandContext): Promise<void> {
  const option = positional(context, 1, "option");
  const result = await control<{ item: string; status: string; stageId?: string | null; runAt?: string }>(context, "POST", itemPath(context, "/choose"), { option, note: stringOption(context, "note") ?? "" });
  if (context.json) return printJson(context, result);
  context.out(result.status === "scheduled" ? `${result.item}: Conveyor will retry at ${result.runAt}.`
    : result.status === "paused" ? `${result.item} paused${result.stageId ? ` at ${result.stageId}` : ""}.`
    : `${result.item}: ${result.stageId} ${result.status === "started" ? "started" : "queued (it starts when capacity and dependencies allow)"}.`);
}

async function answerInOwnWords(context: CommandContext): Promise<void> {
  const text = context.positionals.slice(1).join(" ").trim();
  if (!text) throw new CliError("missing the answer", EXIT.usage);
  const result = await control<{ item: string; status: string; stageId: string }>(context, "POST", itemPath(context, "/answer"), { text });
  if (context.json) return printJson(context, result);
  context.out(`${result.item}: ${result.stageId} ${result.status === "started" ? "started" : "queued (it starts when capacity and dependencies allow)"}.`);
}

export const itemChoose: Command = {
  name: "item choose",
  usage: "<item> <option>",
  summary: "choose one of the options `item show` lists for a stopped item; Conveyor carries it out",
  options: { note: { type: "string", value: "<text>", description: "a note for the agent that gets the retry" } },
  run: chooseOption,
};

export const itemAnswer: Command = {
  name: "item answer",
  usage: "<item> <text...>",
  summary: "answer a stopped item in your own words: its stopped stage is retried with your text as the agent's note",
  run: answerInOwnWords,
};

export const itemDismissFinding: Command = {
  name: "item dismiss-finding",
  usage: "<item> <finding>",
  summary: "dismiss an open review finding with a reason",
  options: { reason: { type: "string", value: "<text>", description: "why the finding is dismissed (required, at most 2,000 characters)" } },
  async run(context) {
    const reason = stringOption(context, "reason")?.trim();
    if (!reason) throw new CliError("--reason is required", EXIT.usage);
    if (reason.length > 2_000) throw new CliError("--reason must be at most 2,000 characters", EXIT.usage);
    const finding = positional(context, 1, "finding");
    const result = await control<{ item: string; finding: string; state: string }>(context, "POST", `${itemPath(context, "/findings/")}${encodeURIComponent(finding)}/dismiss`, { reason });
    if (context.json) return printJson(context, result);
    context.out(`${result.item}: finding ${result.finding} dismissed.`);
  },
};

export const itemResumeWaiting: Command = {
  name: "item resume-waiting",
  usage: "<item>",
  summary: "clear a stopped roll-up parent so it can resume waiting for its children",
  async run(context) {
    const result = await control<{ item: string; stageId: string }>(context, "POST", itemPath(context, "/resume-waiting"));
    if (context.json) return printJson(context, result);
    context.out(`${result.item}: resumed waiting for children at ${result.stageId}.`);
  },
};

export const itemPause: Command = {
  name: "item pause",
  usage: "<item>",
  summary: "pause an item (adds the conveyor:paused label; its stage and worktree are kept)",
  async run(context) {
    const result = await control<{ item: string; stageId: string | null }>(context, "POST", itemPath(context, "/pause"));
    if (context.json) return printJson(context, result);
    context.out(`${result.item} paused${result.stageId ? ` at ${result.stageId}` : ""}.`);
  },
};

export const itemRequireApproval: Command = {
  name: "item require-approval",
  usage: "<item> --stage <id>",
  summary: "require a person's board approval for one item at one stage (adds that stage's approval label; --off removes it)",
  details: "A person gives the approval in the dashboard; no command here does. The requirement is the label on the source item, so it can also be added or removed there.",
  options: {
    stage: { type: "string", value: "<id>", description: "the stage, as configured for the item's pipeline (required)" },
    off: { type: "boolean", description: "remove the requirement instead of adding it" },
  },
  async run(context) {
    const stage = stringOption(context, "stage");
    if (!stage) throw new CliError("--stage is required", EXIT.usage);
    const off = context.options.off === true;
    const result = await control<{ item: string; stage: string; required: boolean; changed: boolean }>(context, "POST", itemPath(context, "/require-approval"), { stage, off });
    if (context.json) return printJson(context, result);
    context.out(`${result.item}: approval ${result.required ? "required" : "no longer required"} at ${result.stage}${result.changed ? "." : " (unchanged)."}`);
  },
};

export const itemResume: Command = {
  name: "item resume",
  usage: "<item>",
  summary: "resume a paused item (removes the conveyor:paused label; the same stage continues)",
  async run(context) {
    const result = await control<{ item: string; status: string; stageId: string | null }>(context, "POST", itemPath(context, "/resume"));
    if (context.json) return printJson(context, result);
    context.out(`${result.item} resumed; ${result.stageId ?? "its stage"} ${result.status}.`);
  },
};

export const itemPromote: Command = {
  name: "item promote",
  usage: "<item>",
  summary: "promote an item so that it goes first wherever items wait for a slot (undo with item unpromote)",
  async run(context) {
    const result = await control<{ item: string }>(context, "POST", itemPath(context, "/promote"));
    if (context.json) return printJson(context, result);
    context.out(`${result.item} promoted.`);
  },
};

export const itemUnpromote: Command = {
  name: "item unpromote",
  usage: "<item>",
  summary: "end an item's promotion so that it competes by its place in the queue again",
  async run(context) {
    const result = await control<{ item: string }>(context, "POST", itemPath(context, "/unpromote"));
    if (context.json) return printJson(context, result);
    context.out(`${result.item} is no longer promoted.`);
  },
};

interface Question { id: string; item: string; prompt: string; reason: string; options: unknown[]; allowFreeText: boolean; createdAt: string }

export const questionsList: Command = {
  name: "questions list",
  summary: "list the open questions agents asked",
  async run(context) {
    const questions = await control<Question[]>(context, "GET", "/v1/questions");
    if (context.json) return printJson(context, questions);
    if (questions.length === 0) return context.out("No open questions.");
    context.out(questions.map((question) => [
      `${question.id}  ${question.item}  (${question.createdAt})`,
      `  ${question.prompt}`,
      ...(question.options.length > 0 ? [`  options: ${question.options.map((option) => typeof option === "string" ? option : JSON.stringify(option)).join(" | ")}`] : []),
    ].join("\n")).join("\n\n"));
  },
};

export const questionsAnswer: Command = {
  name: "questions answer",
  usage: "<question-id> <answer...>",
  summary: "answer an open question; the item continues where it stopped",
  async run(context) {
    const id = positional(context, 0, "question id");
    const answer = context.positionals.slice(1).join(" ").trim();
    if (!answer) throw new CliError("missing the answer", EXIT.usage);
    const result = await control<{ answered: string; item: string }>(context, "POST", `/v1/questions/${encodeURIComponent(id)}/answer`, { answer });
    if (context.json) return printJson(context, result);
    context.out(`Answered ${result.answered} for ${result.item}.`);
  },
};
