// The local control interface: a small JSON API on a Unix socket under <home>/run, readable and
// writable only by the service account (directory 0700, socket 0600). Filesystem ownership is the
// authentication: whoever can open the socket can operate this Conveyor, as on its own dashboard.
// It reads only ControlSources (src/app/control-sources.ts), and every change is a command, as on the dashboard.

import { environmentSummary } from "../environment/summary";
import { chmod, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { longSourceWait } from "../app/awaiting-source";
import { buildDelivery, parseReportDate, type DeliveryScope } from "../app/delivery-report";
import { buildFindingReport, parseSince } from "../app/finding-report";
import type { ReportPeriod } from "../web/types";
import { workerSteps, workerView } from "../app/worker-page";
import { workerProblems } from "../app/worker-problems";
import { itemGateEvaluations, itemTransitions } from "../app/item-history";
import { stageTimes } from "../web/stage-time";
import { COORDINATOR_MACHINE, runningMachines } from "../app/running-machines";
import type { StepExecution } from "../db/step-executions";
import type { ControlSources } from "../app/control-sources";
import { CommandForbiddenError, CommandInputError, CommandUnavailableError, type CommandActor } from "../commands/bus";
import type { CommandInput } from "../commands/registry";
import { approvalRequiredStages, unknownApprovalLabels, unknownApprovalWarning } from "../core/issue-state";
import { isEventOf } from "../events/catalogue";
import { boardStageOrder } from "../core/pipeline";
import { explainStop } from "../core/stop-explanation";
import { MAX_SOCKET_PATH } from "../isolation/run-network";
import { log } from "../log/logger";
import { readReleaseState } from "../release/state";
import { SwitchRefused, type ReleaseCoordinator } from "./releases";
import { BUILD } from "../version";
import type { WorkerCoordinator } from "../worker/coordinator";

/** What `status` reports about this process beyond the service's own state. */
export interface ControlInfo {
  home: string;
  config: string;
  logs: string;
  database: string;
  dashboardUrl: string;
  startedAt: string;
  /** Set when systemd runs this process (INVOCATION_ID), so a restart request is safe. */
  supervised: boolean;
}

/** Hooks for operations that end or replace this process (provided by `serve`). */
export interface ControlHooks {
  /** Exits so the supervisor restarts the process (after draining, which the caller does). */
  restart?: () => void;
  /** Upgrades and rollbacks of the running sources. */
  releases?: ReleaseCoordinator;
  /** Set when the configuration has a worker endpoint. */
  workers?: WorkerCoordinator | undefined;
}

class ControlError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const json = (value: unknown, status = 200) => Response.json(value, { status });

function itemReference(sources: ControlSources, issueId: string): string {
  const issue = sources.store.getIssue(issueId);
  return issue ? `${issue.repositoryId}:${issue.sourceNumber}` : issueId;
}

/** `<repository>:<number>`, `<repository>#<number>` or an internal item id. */
export function resolveItem(sources: ControlSources, reference: string): string {
  const match = /^(.+)[:#](\d+)$/.exec(reference);
  const issue = match
    ? sources.store.listIssues(match[1]).find((candidate) => candidate.sourceNumber === Number(match[2]))
    : sources.store.getIssue(reference);
  if (!issue || issue.projectedState === "unlisted") throw new ControlError(`no item ${reference}`, 404);
  return issue.id;
}

/** The item an operator tool targets, or null for an unknown reference; `running` means an agent is running on it. */
export function operatorItemTarget(sources: ControlSources, reference: string): { issueId: string; running: boolean } | null {
  let issueId: string;
  try {
    issueId = resolveItem(sources, reference);
  } catch {
    return null;
  }
  return { issueId, running: sources.hasRunningAgent(issueId) };
}

const STOPPED = new Set(["blocked", "error", "needs-input", "needs-intervention", "rejected"]);

function githubOutageStatus(sources: ControlSources): { since: string; waiting: number } | null {
  const outage = sources.githubOutage();
  return outage ? { since: outage.since, waiting: outage.waitingItems.length } : null;
}

/** The machine of a CLI payload: nothing is said without a workers endpoint or a recorded machine. */
type CliMachine = { kind: "coordinator" } | { kind: "worker"; name: string } | null;

function executionMachine(sources: ControlSources, execution: StepExecution | null): CliMachine {
  if (!sources.config.workers || !execution?.machine) return null;
  return execution.machine.kind === "worker" ? { kind: "worker", name: execution.machine.name } : { kind: "coordinator" };
}

/** All of an item's agent runs and script steps, oldest first, with where each ran (from the durable step record). */
function itemRuns(sources: ControlSources, issueId: string) {
  const executions = sources.store.stepExecutions();
  const entries = [
    ...sources.store.listIssueRuns(issueId).map((run) => ({
      id: run.id, stageId: run.stageId, stepId: null as string | null, kind: "agent", startedAt: run.startedAt, finishedAt: run.finishedAt,
      execution: executions.ofRun(run.id),
    })),
    ...executions.ofItem(issueId).filter((execution) => execution.kind === "script").map((execution) => ({
      id: execution.id, stageId: execution.stageId, stepId: execution.stepId, kind: "script", startedAt: execution.startedAt, finishedAt: execution.finishedAt,
      execution,
    })),
  ].sort((left, right) => (left.startedAt < right.startedAt ? -1 : left.startedAt > right.startedAt ? 1 : left.id < right.id ? -1 : 1));
  return entries.map(({ execution, ...entry }) => ({ ...entry, finishedAt: entry.finishedAt ?? execution?.finishedAt ?? null, outcome: execution?.outcome ?? null, machine: executionMachine(sources, execution) }));
}

/** The status payload `GET /v1/status` and the operator MCP `conveyor_status` tool both return. */
export function status(sources: ControlSources, info: ControlInfo) {
  const work = sources.activeWork();
  const issues = sources.store.listIssues().filter((issue) => issue.projectedState !== "unlisted");
  const awaitingSource = new Map(sources.store.listStageStates("awaiting-source").map((state) => [state.issueId, state]));
  const now = Date.now();
  // Only with workers configured is a running entry said to run somewhere; read from the live leases and cursor.
  const machines = sources.config.workers ? runningMachines(work.items.map((item) => ({ id: item.issueId, issueId: item.issueId, stageId: item.stageId })), sources.store.workers(), (issueId, stageId) => {
    const cursor = sources.store.executions().getCursor(issueId);
    return cursor?.stage === stageId ? cursor.taskInstanceId : null;
  }) : null;
  return {
    version: BUILD,
    pid: process.pid,
    ...info,
    artifacts: sources.config.settings.artifacts,
    temporary: tmpdir(),
    disk: sources.diskUsage(),
    configHash: sources.config.hash,
    ready: sources.isReady(),
    startup: sources.startupStatus(),
    draining: sources.draining(),
    githubOutage: githubOutageStatus(sources),
    runners: { limit: sources.config.settings.runners, busy: work.items.length },
    active: work.items.map((item) => ({ item: itemReference(sources, item.issueId), stage: item.stageId, ...(machines ? { machine: machines.get(item.issueId) === COORDINATOR_MACHINE ? { kind: "coordinator" } : { kind: "worker", name: machines.get(item.issueId)! } } : {}) })),
    steering: work.steering,
    stopped: issues
      .filter((issue) => STOPPED.has(issue.projectedState ?? ""))
      .map((issue) => ({
        item: `${issue.repositoryId}:${issue.sourceNumber}`,
        title: issue.title,
        stage: issue.projectedStage,
        state: issue.projectedState,
        reason: sources.itemNow(issue.id)?.reason ?? issue.warning,
        whatHappened: explainStop(sources.store, issue.id)?.whatHappened ?? null,
      })),
    // Items whose source has not shown their new stage for too long; they are active, not stopped.
    awaitingSource: issues.flatMap((issue) => {
      const wait = longSourceWait(issue, awaitingSource.get(issue.id), now);
      return wait ? [{ item: `${issue.repositoryId}:${issue.sourceNumber}`, title: issue.title, ...wait }] : [];
    }),
    openQuestions: sources.store.listOpenQuestions()
      .filter((question) => sources.store.getIssue(question.issueId)?.projectedState !== "unlisted")
      .length,
  };
}

/** The default board's workflow definition, the same one the dashboard's Done lane uses. */
function boardWorkflows(sources: ControlSources) {
  const stages = boardStageOrder(Object.values(sources.config.pipelines));
  const workflows = [];
  for (const [repositoryId, repository] of Object.entries(sources.config.repositories)) {
    const sourceStageLabels = [];
    for (const stage of sources.config.pipelines[repository.pipeline]?.stages ?? []) {
      sourceStageLabels.push(sources.config.labels.stageTemplate.replace("{stage}", stage.id));
    }
    workflows.push({ repositoryId, stages, sourceStageLabels });
  }
  return workflows;
}

/** `?all=1` opts in to retained history; any other value is a 400 rather than silently all. */
function boardAll(url: URL): boolean {
  const value = url.searchParams.get("all");
  if (value === null) return false;
  if (value === "1") return true;
  throw new ControlError("all must be 1 when given", 400);
}

function board(sources: ControlSources, all: boolean) {
  const running = new Set(sources.activeWork().items.map((item) => item.issueId));
  return (all ? sources.store.listIssues() : sources.store.listCurrentIssues(boardWorkflows(sources)))
    .filter((issue) => issue.projectedState !== "unlisted")
    .sort((left, right) => (left.queueRank ?? Infinity) - (right.queueRank ?? Infinity))
    .map((issue) => ({
      item: `${issue.repositoryId}:${issue.sourceNumber}`,
      title: issue.title,
      stage: issue.projectedStage,
      state: running.has(issue.id) ? "running" : issue.projectedState ?? issue.sourceState,
      warning: issue.warning,
      url: issue.sourceUrl,
    }));
}

/** The item routes that send exactly one command with the item as its only input. */
const text = (value: unknown): string => typeof value === "string" ? value : "";

/** The item commands whose input comes from the request body: retry, choosing an option, and answering in the owner's words. */
/** Turns an item's approval requirement for one stage on, or with `off` off. */
async function requireApproval(sources: ControlSources, issueId: string, fields: Record<string, unknown>, actor: CommandActor) {
  const stage = text(fields.stage);
  if (stage === "") throw new ControlError("name the stage: stage is required", 400);
  const required = fields.off !== true;
  const { result } = await sources.commands.dispatch("gate.setItemApproval", { issueId, stageId: stage, required }, actor);
  return { result: { stage, required, changed: result.changed } };
}

/** Runs one configured function gate on the item's current state; nothing is recorded or moved. */
async function tryGate(sources: ControlSources, issueId: string, fields: Record<string, unknown>) {
  if (typeof fields.stage !== "string" || typeof fields.gate !== "string") throw new ControlError("stage and gate are required", 400);
  const result = await sources.tryGate({ issueId, stage: fields.stage, gate: fields.gate });
  if ("refused" in result) throw new ControlError(result.refused, 400);
  return { result };
}

const BODY_COMMANDS: Record<string, ((sources: ControlSources, issueId: string, fields: Record<string, unknown>, actor: CommandActor) => Promise<{ result: object }>) | undefined> = {
  retry: (sources, issueId, fields, actor) => sources.commands.dispatch("item.retry", { issueId, note: text(fields.note) }, actor),
  choose: (sources, issueId, fields, actor) => {
    if (text(fields.option) === "") throw new ControlError("name the option to choose", 400);
    return sources.commands.dispatch("item.choose", { issueId, optionId: text(fields.option), note: text(fields.note) }, actor);
  },
  answer: (sources, issueId, fields, actor) => sources.commands.dispatch("item.answer", { issueId, text: text(fields.text) }, actor),
  "require-approval": requireApproval,
  gate: (sources, issueId, fields) => tryGate(sources, issueId, fields),
};

const ITEM_COMMANDS: Record<string, "item.pause" | "item.promote" | "item.unpromote" | undefined> = {
  pause: "item.pause", promote: "item.promote", unpromote: "item.unpromote",
};

/** The commands the operator can run next on an item, as CLI lines. */
function itemActions(sources: ControlSources, issueId: string, issue: NonNullable<ReturnType<ControlSources["store"]["getIssue"]>>, question: { id: string } | null, paused: boolean): string[] {
  const actions: string[] = [];
  if (question) actions.push(`answer the question: conveyor questions answer ${question.id} <answer>`);
  if (sources.canResumeRollupParent(issueId)) actions.push(`resume waiting for children: conveyor item resume-waiting ${itemReference(sources, issueId)}`);
  else if (sources.canRetryIssue(issueId)) {
    const retryTarget = sources.retryTargetStage(issueId) ?? issue.projectedStage;
    actions.push(retryTarget === issue.projectedStage
      ? `retry the ${issue.projectedStage} stage: conveyor item retry ${itemReference(sources, issueId)}`
      : `retry to ${retryTarget}: conveyor item retry ${itemReference(sources, issueId)}`);
  }
  if (sources.store.promotionOf(issueId) !== null) actions.push(`undo the promotion: conveyor item unpromote ${itemReference(sources, issueId)}`);
  if (!paused && issue.sourceState === "open") actions.push(`pause it: conveyor item pause ${itemReference(sources, issueId)}`);
  if (paused && issue.sourceState === "open") actions.push(`resume it: conveyor item resume ${itemReference(sources, issueId)}`);
  return actions;
}

/** The stage ids of the pipeline the item follows. */
function stageIdsOf(sources: ControlSources, issue: NonNullable<ReturnType<ControlSources["store"]["getIssue"]>>): string[] {
  const repository = sources.config.repositories[issue.repositoryId];
  const ids: string[] = [];
  for (const stage of repository ? sources.config.pipelines[repository.pipeline]?.stages ?? [] : []) ids.push(stage.id);
  return ids;
}

/** When the item's approval requirement was turned on or off at a stage, oldest first. */
function approvalChanges(sources: ControlSources, issueId: string): Array<{ stage: string; required: boolean; createdAt: string }> {
  const changes: Array<{ stage: string; required: boolean; createdAt: string }> = [];
  for (const event of sources.store.events().read({ issueId, type: "gate.boardApprovalChanged" })) {
    if (isEventOf(event, "gate.boardApprovalChanged")) changes.push({ stage: event.payload.stageId, required: event.payload.required, createdAt: event.occurredAt });
  }
  return changes;
}

/** The stage's own seconds and the seconds a stopped item has waited for a person, both rounded; null when not known. */
function stageTiming(sources: ControlSources, issueId: string, stage: string | null, state: string | null | undefined) {
  const times = stageTimes(itemTransitions(sources.config, sources.store, issueId) ?? [], { state: state ?? "" }, Date.now());
  const stageSeconds = stage === null ? undefined : times.seconds.get(stage);
  return {
    stageSeconds: stageSeconds === undefined ? null : Math.round(stageSeconds),
    waitedSeconds: times.waited === null ? null : Math.round(times.waited.seconds),
  };
}

function item(sources: ControlSources, issueId: string) {
  const issue = sources.store.getIssue(issueId)!;
  const stageIds = stageIdsOf(sources, issue);
  const now = sources.itemNow(issueId);
  const question = sources.store.listOpenQuestions().find((candidate) => candidate.issueId === issueId) ?? null;
  const running = sources.activeWork().items.some((entry) => entry.issueId === issueId);
  const paused = issue.labels.includes(sources.config.labels.metadata.paused);
  const stoppedRollup = STOPPED.has(issue.projectedState ?? "") && sources.store.listChildren(issueId).length > 0;
  // The stage's own time and, apart from it, how long a stopped item has waited for a person; the dashboard's journey reads the same.
  const stage = now?.stage ?? issue.projectedStage;
  const timing = stageTiming(sources, issueId, stage, now?.state ?? issue.projectedState);
  return {
    item: itemReference(sources, issueId),
    id: issue.id,
    title: issue.title,
    url: issue.sourceUrl,
    sourceState: issue.sourceState,
    stage,
    ...timing,
    state: running ? "running" : now?.state ?? issue.projectedState,
    since: now?.since ?? null,
    blocker: now?.reason ?? null,
    // What the owner reads about the stop, with the ids that choose among its options; null unless the item is stopped.
    explanation: explainStop(sources.store, issueId),
    warning: issue.warning,
    approvalRequiredStages: approvalRequiredStages(sources.config.labels, stageIds, issue.labels),
    approvalWarnings: unknownApprovalLabels(sources.config.labels, stageIds, issue.labels).map(unknownApprovalWarning),
    paused,
    promoted: sources.store.promotionOf(issueId) !== null,
    childrenContinue: stoppedRollup,
    question: question && { id: question.id, prompt: question.prompt, reason: question.reason, options: question.options, allowFreeText: question.allowFreeText },
    actions: itemActions(sources, issueId, issue, question, paused),
  };
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ControlError("the request body must be a JSON object", 400);
  return parsed as Record<string, unknown>;
}

/** The actor recorded for CLI actions: the caller's Unix account, as the CLI reports it. */
function actor(request: Request): string {
  const name = request.headers.get("x-conveyor-actor")?.replace(/[^\w.@-]/g, "").slice(0, 64);
  return `${name || "operator"} (CLI)`;
}

/** The CLI as the sender of a command: access to the control socket is operator access. */
function cliActor(request: Request): CommandActor {
  return { kind: "cli", id: null, name: actor(request), role: "superuser" };
}

/** Registers the commands only the process that owns the control socket can carry out. */
function registerControlCommands(sources: ControlSources, info: ControlInfo, hooks: ControlHooks): void {
  const commands = sources.commands;
  if (!commands.has("service.restart")) {
    commands.handle("service.restart", (input) => {
      if (!hooks.restart || !info.supervised) throw new ControlError("this Conveyor is not run by systemd, so it cannot restart itself; stop and start it instead", 409);
      // force interrupts running work, which resumes after the restart (as with systemctl restart).
      const work = sources.activeWork();
      if (!input.force && (work.items.length > 0 || work.steering > 0)) throw new ControlError("work is still running: drain first, or force the restart", 409);
      setTimeout(() => hooks.restart?.(), 50);
    });
  }
  const workers = hooks.workers;
  if (workers && !commands.has("worker.enroll")) {
    commands.handle("worker.enroll", (input) => {
      const enrollment = workers.enroll(input.name, input.tokenHash, input.ttlMs);
      if (!enrollment) throw new ControlError(`a worker is already named ${input.name}: revoke it first, or choose another name`, 409);
      return enrollment;
    });
    const named = (name: string) => {
      const worker = sources.store.workers().list().find((candidate) => candidate.name === name);
      if (!worker) throw new ControlError(`no worker is named ${name}`, 404);
      return worker;
    };
    commands.handle("worker.drain", ({ name }) => {
      const { id } = named(name);
      sources.store.workers().setDrained(id, true);
      return { jobs: sources.store.workers().activeLeases(id).length };
    });
    commands.handle("worker.resume", ({ name }) => {
      sources.store.workers().setDrained(named(name).id, false);
    });
    commands.handle("worker.revoke", ({ name }) => {
      if (!workers.revoke(named(name).id)) throw new ControlError(`no worker is named ${name}`, 404);
    });
  }
  const releases = hooks.releases;
  if (releases && !commands.has("release.schedule")) {
    commands.handle("release.schedule", (input) => releases.schedule({
      kind: input.kind, prefix: input.prefix, drainTimeoutMs: input.drainTimeoutMs, restoreBackup: input.restoreBackup,
      ...(input.version !== undefined ? { version: input.version } : {}),
    }));
    commands.handle("release.cancel", (_input, sender) => releases.cancel(`cancelled by ${sender.name}`));
  }
}

/** The findings report the query asks for: one repository and a start date are optional. */
function findingsReport(sources: ControlSources, url: URL): Response {
  const repository = url.searchParams.get("repository");
  if (repository !== null && !sources.config.repositories[repository]) throw new ControlError(`no configured repository ${repository}`, 400);
  const sinceText = url.searchParams.get("since");
  const since = sinceText === null ? null : parseSince(sinceText);
  if (sinceText !== null && since === null) throw new ControlError(`since must be an ISO 8601 date or timestamp, not ${sinceText}`, 400);
  return json(buildFindingReport(sources.store, {
    config: sources.config,
    ...(repository !== null ? { repositoryId: repository } : {}),
    ...(since !== null ? { since } : {}),
  }));
}

function plainRead(route: string, sources: ControlSources, info: ControlInfo, url: URL): Response | undefined {
  if (route === "GET /v1/status") return json(status(sources, info));
  if (route === "GET /v1/environments") return json(environmentsOf(sources));
  if (route === "GET /v1/board") return json(board(sources, boardAll(url)));
  return undefined;
}

export function createControlHandler(sources: ControlSources, info: ControlInfo, hooks: ControlHooks = {}) {
  registerControlCommands(sources, info, hooks);
  return withDelivery(sources, async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    try {
      const plain = plainRead(route, sources, info, url);
      if (plain) return plain;
      if (route === "GET /v1/github-calls") return json(await sources.githubCallReport());
      if (route === "GET /v1/reports/findings") return findingsReport(sources, url);
      if (route === "GET /v1/questions") {
        return json(sources.store.listOpenQuestions()
          .filter((question) => sources.store.getIssue(question.issueId)?.projectedState !== "unlisted")
          .map((question) => ({
          id: question.id, item: itemReference(sources, question.issueId), prompt: question.prompt, reason: question.reason,
          options: question.options, allowFreeText: question.allowFreeText, createdAt: question.createdAt,
          })));
      }
      const answer = /^POST \/v1\/questions\/([^/]+)\/answer$/.exec(route);
      if (answer) {
        const text = (await body(request)).answer;
        if (typeof text !== "string" || !text.trim() || text.length > 4_000) throw new ControlError("answer must be 1-4000 characters", 400);
        const question = sources.store.getQuestion(decodeURIComponent(answer[1]!));
        if (!question) throw new ControlError("no such question", 404);
        if (question.status !== "open") throw new ControlError(`the question is ${question.status}`, 409);
        const answeringActor = cliActor(request);
        await sources.commands.dispatch("question.answer", { questionId: question.id, answer: text.trim() }, answeringActor);
        log.info("Question answered", { item: itemReference(sources, question.issueId), question: question.id, actor: answeringActor.name });
        return json({ answered: question.id, item: itemReference(sources, question.issueId) });
      }
      const itemRoute = /^(GET|POST) \/v1\/items\/([^/]+)(?:\/(history|logs|retry|choose|answer|resume-waiting|pause|resume|promote|unpromote|require-approval|gate))?$/.exec(route);
      if (itemRoute) {
        const [, method, reference, action] = itemRoute;
        const issueId = resolveItem(sources, decodeURIComponent(reference!));
        if (method === "GET" && !action) return json(item(sources, issueId));
        if (method === "GET" && action === "history") return json({ item: itemReference(sources, issueId), transitions: itemTransitions(sources.config, sources.store, issueId) ?? [], gates: itemGateEvaluations(sources.store, issueId), runs: itemRuns(sources, issueId), approvals: approvalChanges(sources, issueId) });
        if (method === "GET" && action === "logs") {
          const after = Number(url.searchParams.get("after") ?? "0");
          if (!Number.isSafeInteger(after) || after < 0) throw new ControlError("after must be an event id", 400);
          const machines = new Map<string, CliMachine>();
          const machineOfRun = (runId: string) => {
            if (!machines.has(runId)) machines.set(runId, executionMachine(sources, sources.store.stepExecutions().ofRun(runId)));
            return machines.get(runId)!;
          };
          const events = sources.store.listIssueRunEventsAfter(issueId, after, 500).map((event) => ({ ...event, machine: machineOfRun(event.runId) }));
          return json({ item: itemReference(sources, issueId), events });
        }
        const withBody = method === "POST" ? BODY_COMMANDS[action as string] : undefined;
        if (withBody) {
          const { result } = await withBody(sources, issueId, await body(request), cliActor(request));
          return json({ item: itemReference(sources, issueId), ...result });
        }
        if (method === "POST" && action === "resume-waiting") {
          const { result } = await sources.commands.dispatch("item.resumeRollup", { issueId }, cliActor(request));
          return json({ item: itemReference(sources, issueId), ...result });
        }
        const itemCommand = method === "POST" ? ITEM_COMMANDS[action as string] : undefined; if (itemCommand) {
          const { result } = await sources.commands.dispatch(itemCommand, { issueId }, cliActor(request));
          return json({ item: itemReference(sources, issueId), ...result });
        }
        if (method === "POST" && action === "resume") {
          const { result } = await sources.commands.dispatch("item.resume", { issueId }, cliActor(request));
          return json({ item: itemReference(sources, issueId), ...result });
        }
      }
      const dismissal = /^POST \/v1\/items\/([^/]+)\/findings\/([^/]+)\/dismiss$/.exec(route);
      if (dismissal) {
        const issueId = resolveItem(sources, decodeURIComponent(dismissal[1]!));
        const findingId = decodeURIComponent(dismissal[2]!);
        const reason = (await body(request)).reason;
        if (typeof reason !== "string" || reason.trim().length === 0 || reason.length > 2_000) throw new ControlError("a reason of 1 to 2,000 characters is required", 400);
        await sources.commands.dispatch("finding.dismiss", { issueId, findingId, reason: reason.trim() }, cliActor(request));
        return json({ item: itemReference(sources, issueId), finding: findingId, state: "dismissed" });
      }
      if (route === "POST /v1/drain") {
        const reason = (await body(request)).reason;
        const { result } = await sources.commands.dispatch("admission.drain", { reason: typeof reason === "string" ? reason.slice(0, 500) : "" }, cliActor(request));
        return json({ draining: result, active: sources.activeWork() });
      }
      if (route === "DELETE /v1/drain") return json({ resumed: (await sources.commands.dispatch("admission.resume", {}, cliActor(request))).result });
      if (route === "POST /v1/restart") {
        await sources.commands.dispatch("service.restart", { force: (await body(request)).force === true }, cliActor(request));
        return json({ restarting: true });
      }
      if (route === "POST /v1/cleanup") {
        const input = await body(request);
        const age = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null);
        return json((await sources.commands.dispatch("service.cleanup", {
          dryRun: input.dryRun === true, runHistoryMs: age(input.runHistoryMs), artifactsMs: age(input.artifactsMs),
        }, cliActor(request))).result);
      }
      if (/^\/v1\/workers(\/|$)/.test(url.pathname) && !hooks.workers) {
        throw new ControlError("no worker endpoint is configured: set workers.url (and workers.listen) in the configuration and restart Conveyor", 409);
      }
      if (route === "GET /v1/workers") {
        return json(sources.store.workers().list().map((record) => { const { publicKey: _key, revokedAt: _revoked, releaseAt: _release, ...worker } = record; return { ...worker, jobs: sources.store.workers().activeLeases(worker.id).map(({ origin, grantedAt }) => ({ ...origin, since: grantedAt })), problems: workerProblems(sources.store, sources.config?.workers?.machines, record) }; }));
      }
      const workerPage = /^GET \/v1\/workers\/([a-z0-9-]{1,63})$/.exec(route);
      if (workerPage) {
        const name = workerPage[1]!;
        // The worker routes need only the store and the commands; a configured machine, when there is one, refines the slots.
        const worker = sources.store.workers().list().find((candidate) => candidate.name === name);
        if (!worker) throw new ControlError(`no worker is named ${name}`, 404);
        const before = url.searchParams.get("before");
        if (before !== null && !/^[A-Za-z0-9-]{1,100}$/.test(before)) throw new ControlError("invalid step cursor", 400);
        return json({ worker: workerView(sources.store, sources.config?.workers?.machines, worker), ...workerSteps(sources.store, worker.id, before ?? undefined), timeline: sources.store.workers().timeline(worker.id) });
      }
      if (route === "POST /v1/workers") {
        const { name, tokenHash, ttlMs } = await body(request);
        return json((await sources.commands.dispatch("worker.enroll", { name, tokenHash, ttlMs } as CommandInput<"worker.enroll">, cliActor(request))).result, 201);
      }
      if (route === "POST /v1/workers/drain") {
        const { name } = await body(request);
        return json((await sources.commands.dispatch("worker.drain", { name } as CommandInput<"worker.drain">, cliActor(request))).result);
      }
      if (route === "DELETE /v1/workers/drain") {
        const { name } = await body(request);
        await sources.commands.dispatch("worker.resume", { name } as CommandInput<"worker.resume">, cliActor(request));
        return json({ resumed: true });
      }
      if (route === "DELETE /v1/workers") {
        const { name } = await body(request);
        await sources.commands.dispatch("worker.revoke", { name } as CommandInput<"worker.revoke">, cliActor(request));
        return json({ revoked: true });
      }
      if (route === "GET /v1/releases") return json({ running: BUILD, ...(await readReleaseState(info.home)) });
      if (route === "POST /v1/releases" && hooks.releases) {
        const input = await body(request);
        const kind = input.kind === "rollback" ? "rollback" : input.kind === "upgrade" ? "upgrade" : null;
        if (!kind || typeof input.prefix !== "string" || (kind === "upgrade" && typeof input.version !== "string")) {
          throw new ControlError("kind (upgrade or rollback), prefix and, for an upgrade, version are required", 400);
        }
        const drainTimeoutMs = typeof input.drainTimeoutMs === "number" && Number.isSafeInteger(input.drainTimeoutMs) && input.drainTimeoutMs > 0 ? input.drainTimeoutMs : 30 * 60_000;
        const { result: pending } = await sources.commands.dispatch("release.schedule", {
          kind, prefix: input.prefix, drainTimeoutMs, restoreBackup: input.restoreBackup === true,
          ...(typeof input.version === "string" ? { version: input.version } : {}),
        }, cliActor(request));
        return json({ pending }, 202);
      }
      if (route === "DELETE /v1/releases/pending" && hooks.releases) {
        return json({ cancelled: (await sources.commands.dispatch("release.cancel", {}, cliActor(request))).result });
      }
      return json({ error: `no route ${route}` }, 404);
    } catch (error) {
      if (error instanceof ControlError) return json({ error: error.message }, error.status);
      if (error instanceof CommandInputError) return json({ error: error.message }, 400);
      if (error instanceof CommandForbiddenError) return json({ error: error.message }, 403);
      if (error instanceof CommandUnavailableError) return json({ error: error.message }, 404);
      if (error instanceof SwitchRefused) return json({ error: error.message }, 409);
      if (error instanceof SyntaxError) return json({ error: "the request body is not JSON" }, 400);
      // Service preconditions (already running, state changed, not paused, ...) are refusals, not crashes.
      return json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });
}

/** Serves the delivery report ahead of the other control routes. */
function withDelivery(sources: ControlSources, next: (request: Request) => Promise<Response>): (request: Request) => Promise<Response> {
  return function deliveryFirst(request) {
    return Promise.resolve(deliveryReply(sources, request) ?? next(request));
  };
}

function environmentsOf(sources: ControlSources): unknown[] {
  const found: unknown[] = [];
  for (const id of Object.keys(sources.config.repositories)) found.push({ id, ...environmentSummary(sources.store, id) });
  return found;
}

const REPORT_PERIODS = ["7d", "30d", "90d", "12m", "all"] as const;

/** The scope of a delivery report request: a repository, then dates or a period. */
function deliveryScope(sources: ControlSources, url: URL): { repository: string | null; scope: DeliveryScope } {
  const repository = url.searchParams.get("repository");
  if (repository !== null && !Object.hasOwn(sources.config.repositories, repository)) throw new ControlError(`no configured repository ${repository}`, 400);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if ((from === null) !== (to === null)) throw new ControlError("from and to go together", 400);
  if (from !== null && to !== null) {
    const start = parseReportDate(from);
    const end = parseReportDate(to);
    if (start === null || end === null || end < start) throw new ControlError("from and to must be dates as YYYY-MM-DD, from not after to", 400);
    return { repository, scope: { kind: "dates", from, to } };
  }
  const period = url.searchParams.get("period") ?? "30d";
  if (!(REPORT_PERIODS as readonly string[]).includes(period)) throw new ControlError(`period must be 7d, 30d, 90d, 12m or all, not ${period}`, 400);
  return { repository, scope: { kind: "period", period: period as ReportPeriod } };
}

/** Answers GET /v1/reports/delivery, or null for any other request. */
function deliveryReply(sources: ControlSources, request: Request): Response | null {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.pathname !== "/v1/reports/delivery") return null;
  try {
    const { repository, scope } = deliveryScope(sources, url);
    return json(buildDelivery({ store: sources.store, config: sources.config, repository, now: new Date(), scope }));
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof ControlError ? error.status : 409);
  }
}

/** Serves the control API on `socket`; refuses to start when another live process holds it. */
export async function serveControlSocket(socket: string, handler: (request: Request) => Promise<Response>): Promise<{ stop(): Promise<void> }> {
  if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) {
    throw new Error(`the control socket path ${socket} is longer than ${MAX_SOCKET_PATH} bytes, the limit for Unix sockets: use a shorter --home`);
  }
  await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(socket), 0o700);
  const live = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socket);
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
  if (live) throw new Error(`another Conveyor is already running for this home (${socket} is in use)`);
  await rm(socket, { force: true });
  const server = Bun.serve({ unix: socket, fetch: handler });
  await chmod(socket, 0o600);
  return {
    async stop() {
      await server.stop(true);
      await rm(socket, { force: true });
    },
  };
}
