// The Setup page's view model: the whole configuration, read-only. It shows what each part does and
// who does it, never a secret, an environment value or a path on the machine.

import { readFileSync } from "node:fs";
import path from "node:path";

import { originOf } from "../config/compose";
import type { ConveyorConfig } from "../config/load";
import { isNativeStage, STAGES_PIPELINE } from "../config/schema";
import { gateRoots, parseGateReference, resolveGateFile } from "../gates/files";
import { createTaskRegistry } from "../tasks/catalogue";
import type { SetupFactViewModel, SetupGateRepositoryViewModel, SetupGateViewModel, SetupPipelineViewModel, SetupStageViewModel, SetupStepViewModel, SetupViewModel } from "../web/types";

type Pipeline = ConveyorConfig["pipelines"][string];
type Stage = Pipeline["stages"][number];
type TaskEntry = Extract<Stage, { actions: unknown }>["actions"][number];
type Route = TaskEntry["onFail"];
type NativeStage = Extract<Stage, { actions: unknown }>;
type GateList = "enter-gate" | "exit-gate";

const catalogue = createTaskRegistry();

function displayName(id: string): string {
  return id.split(/[-_]/).filter(Boolean).map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`).join(" ");
}

/** A duration in its largest whole unit, or in minutes and seconds: "5 min", "2 h", "1 min 30 s". */
function duration(ms: number): string {
  const units: Array<[number, string]> = [[86_400_000, "d"], [3_600_000, "h"], [60_000, "min"], [1_000, "s"]];
  const parts: string[] = [];
  let rest = Math.max(0, Math.round(ms));
  for (const [size, unit] of units) {
    const count = Math.floor(rest / size);
    if (count > 0) parts.push(`${count} ${unit}`);
    rest -= count * size;
    if (parts.length === 2) break;
  }
  return parts.join(" ") || "0 s";
}

function stageName(pipeline: Pipeline, id: string): string {
  const stage = pipeline.stages.find((candidate) => candidate.id === id);
  return stage?.name ?? displayName(id);
}

function onFail(pipeline: Pipeline, route: Route): string | null {
  if (!route) return null;
  if ("retry" in route) return "retries";
  if ("return" in route) return `returns to ${stageName(pipeline, route.return)}`;
  return "stops";
}

/** What a failure does: the route's words, or the list's default (an exit gate retries, an enter gate stops). */
function failure(pipeline: Pipeline, route: Route, list: GateList): string {
  return onFail(pipeline, route) ?? (list === "exit-gate" ? "retries" : "stops");
}

const withOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && Object.keys(value).length > 0 ? value as Record<string, unknown> : null;

interface GateContext {
  config: ConveyorConfig;
  home: string;
  pipelineId: string;
  pipeline: Pipeline;
  stage: NativeStage;
}

/** A file of the configuration as the operator edits it: relative to the home, the packaged defaults as `builtin:<file>`, never an absolute path. */
function shownFile(home: string, file: string | undefined): string | null {
  if (!file) return null;
  const relative = path.relative(home, file);
  if (relative.startsWith("state/builtin/")) return `builtin:${relative.split(path.sep).slice(3).join("/")}`;
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative) ? path.basename(file) : relative.split(path.sep).join("/");
}

/** The gate file the runtime would load for `file`, read now: its code, or the reason there is none, and what to edit. */
function gateCode(home: string, file: string): Pick<SetupGateViewModel, "code" | "codeProblem" | "gateFile" | "gateFileNote"> {
  const roots = gateRoots(home);
  const resolved = resolveGateFile(roots, file);
  const gateFile = `scripts/${file}`;
  if (!resolved.ok) {
    // The lookup's message lists the folders on the machine; the page names only the scripts folder.
    return { code: null, codeProblem: resolved.error.replace(/ \(looked in .*\)$/, " in scripts/ or the packaged gates"), gateFile, gateFileNote: null };
  }
  const packaged = !resolveGateFile([roots[0]!], file).ok;
  const note = packaged ? `Packaged gate: a file ${gateFile} replaces it; until then the packaged file is used.` : null;
  try {
    return { code: readFileSync(resolved.file, "utf8"), codeProblem: null, gateFile, gateFileNote: note };
  } catch (error) {
    return { code: null, codeProblem: `gate file ${file} cannot be read (${(error as NodeJS.ErrnoException).code ?? "read failed"})`, gateFile, gateFileNote: note };
  }
}

function gateEntry(context: GateContext, list: GateList, entry: TaskEntry & { gate?: string }, index: number): SetupGateViewModel {
  const { config, home, pipelineId, pipeline, stage } = context;
  const id = entry.id ?? entry.task;
  const key = list === "enter-gate" ? "enterGate" : "exitGate";
  const stagePath = pipelineId === STAGES_PIPELINE ? ["stages"] : ["pipelines", pipelineId, "stages"];
  const position = pipeline.stages.findIndex((candidate) => candidate.id === stage.id);
  const definedIn = shownFile(home, originOf(config.origins ?? [], [...stagePath, String(position), list, String(index)])?.file);
  const repositories: SetupGateRepositoryViewModel[] = Object.entries(config.repositories)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([repository, configured]): SetupGateRepositoryViewModel[] => {
      const override = configured.overrides?.stages[stage.id]?.[key]?.[id];
      if (configured.pipeline !== pipelineId || !override) return [];
      const file = shownFile(home, originOf(config.origins ?? [], ["repositories", repository, "overrides", "stages", stage.id, list, id])?.file);
      return [{ repository, with: withOf(override.with ?? entry.with), onFail: failure(pipeline, override.onFail ?? entry.onFail, list), file }];
    });
  const base = { id, with: withOf(entry.with), onFail: failure(pipeline, entry.onFail, list), file: definedIn, repositories, agents: agentsOf(entry), manual: entry.manual === true, when: entry.when ?? null };
  const reference = entry.gate === undefined ? null : parseGateReference(entry.gate);
  if (entry.gate === undefined || !reference) {
    return { ...base, kind: "check", name: entry.task, description: catalogue.get(entry.task)?.description ?? null, code: null, codeProblem: null, gateFile: null, gateFileNote: null };
  }
  return { ...base, kind: "function", name: entry.gate, description: null, ...gateCode(home, reference.file) };
}

function agentsOf(entry: TaskEntry): string[] {
  if (entry.task !== "agent.run") return [];
  const configured = entry.with as { agent?: unknown; agents?: unknown } | undefined;
  const listed = Array.isArray(configured?.agents) ? configured.agents : [configured?.agent];
  return listed.filter((agent): agent is string => typeof agent === "string");
}

function step(pipeline: Pipeline, entry: TaskEntry): SetupStepViewModel {
  return { task: entry.task, agents: agentsOf(entry), manual: entry.manual === true, when: entry.when ?? null, onFail: onFail(pipeline, entry.onFail) };
}

function stage(config: ConveyorConfig, home: string, pipelineId: string, pipeline: Pipeline, configured: Stage): SetupStageViewModel {
  const skippedBy = Object.entries(config.repositories)
    .filter(([, repository]) => repository.pipeline === pipelineId && repository.overrides?.stages[configured.id]?.skip === true)
    .map(([id]) => id)
    .sort();
  const base = {
    id: configured.id,
    name: configured.name ?? displayName(configured.id),
    icon: configured.icon ?? null,
    description: configured.description ?? null,
    concurrency: configured.concurrency,
    skippedBy,
  };
  if (isNativeStage(configured)) {
    const context = { config, home, pipelineId, pipeline, stage: configured };
    return {
      ...base,
      retries: configured.retries,
      manualApproval: configured.approval === "manual",
      actions: configured.actions.map((entry) => step(pipeline, entry)),
      gate: configured.exitGate.map((entry) => step(pipeline, entry)),
      enterGates: (configured.enterGate ?? []).map((entry, index) => gateEntry(context, "enter-gate", entry, index)),
      exitGates: configured.exitGate.map((entry, index) => gateEntry(context, "exit-gate", entry, index)),
    };
  }
  // A legacy stage runs one thing and may name its checks.
  const run = configured.run;
  const action: SetupStepViewModel = run.type === "agent"
    ? { task: "agent.run", agents: [run.agent], manual: false, when: null, onFail: null }
    : { task: run.type === "script" ? "script" : `source.${run.action}`, agents: [], manual: false, when: null, onFail: null };
  const checks = [configured.enterCheck, configured.exitCheck].filter((check): check is string => check !== undefined);
  return {
    ...base,
    retries: null,
    manualApproval: false,
    actions: [action],
    enterGates: [],
    exitGates: [],
    gate: checks.map((check) => ({ task: check, agents: config.checks[check] ? [config.checks[check].verifier] : [], manual: false, when: null, onFail: null })),
  };
}

function rules(config: ConveyorConfig): SetupViewModel["rules"] {
  const settings = config.settings;
  const labels = config.labels;
  const steering = config.web.steering;
  const fact = (label: string, value: string | number): SetupFactViewModel => ({ label, value: String(value) });
  const priorities = settings.reviewPriorities;
  return [
    { title: "Delivery", facts: [
      fact("Returns before an item stops", settings.maxReturns),
      fact("Review feedback cycles", settings.feedbackCycles),
      fact("Findings that send work back", `${priorities.blockEarly.join(", ")} in the first ${priorities.earlyRounds} rounds, then ${priorities.blockLater.join(", ")}`),
      fact("Blocked work continues", settings.continueBlockedWork ? "Yes, through a return" : "No"),
      fact("Merged without a stop, target", `${settings.stopFreeTarget}%`),
    ] },
    { title: "Retries and timing", facts: [
      fact("Infrastructure retries", settings.retries.infrastructureAttempts),
      fact("Usage-limit retries", settings.retries.usageLimitAttempts === "unlimited" ? "Unlimited" : settings.retries.usageLimitAttempts),
      fact("Backoff", `${duration(settings.retries.minBackoff)} to ${duration(settings.retries.maxBackoff)}`),
      fact("Reconcile every", duration(settings.reconcileIntervalMs)),
      fact("Grace before an interrupt", duration(settings.interruptGraceMs)),
      fact("GitHub outage wait", duration(config.github.outageWaitLimit)),
    ] },
    { title: "Operator", facts: steering
      ? [
        fact("Agent", steering.agent),
        fact("Checks the board", steering.periodic ? `Every ${duration(steering.periodic.intervalMs)}` : "Only when asked"),
        fact("Recovers stops on its own", steering.recovery?.enabled ? `Yes, within ${duration(steering.recovery.windowMs)}` : "No"),
      ]
      : [fact("Agent", "None configured")] },
    { title: "Labels", facts: [
      fact("Enrollment", labels.enrollment),
      fact("Stage", labels.stageTemplate),
      fact("Paused", labels.metadata.paused),
      fact("Closable", labels.metadata.closable),
      fact("No split", labels.metadata.noSplit),
    ] },
    { title: "Dashboard", facts: [
      fact("Public address", config.web.publicUrl ?? "Not set"),
      fact("Browser push", config.web.push ? "Configured" : "Not configured"),
      fact("Token warning per run", `${(settings.agentRunTokenWarning / 1_000_000).toLocaleString("en")}M input tokens`),
    ] },
  ];
}

/** The Setup page's view model: the configuration, and the gate files read from the Conveyor `home` now. */
export function buildSetup(config: ConveyorConfig, home: string): SetupViewModel {
  const repositories = Object.entries(config.repositories).sort(([a], [b]) => a.localeCompare(b));
  const pipelines: SetupPipelineViewModel[] = Object.entries(config.pipelines).map(([id, pipeline]) => ({
    id,
    stages: pipeline.stages.map((configured) => stage(config, home, id, pipeline, configured)),
    repositories: repositories.filter(([, repository]) => repository.pipeline === id).map(([repositoryId]) => repositoryId),
  }));
  const agentsByRunner = new Map<string, string[]>();
  for (const [id, agent] of Object.entries(config.agents).sort(([a], [b]) => a.localeCompare(b))) {
    agentsByRunner.set(agent.runner, [...(agentsByRunner.get(agent.runner) ?? []), id]);
  }
  const workers = config.workers;
  return {
    pipelines,
    repositories: repositories.map(([id, repository]) => {
      const pipeline = config.pipelines[repository.pipeline];
      return {
        id,
        pipeline: repository.pipeline,
        baseBranch: repository.baseBranch,
        source: config.sources[repository.source]?.type ?? repository.source,
        ci: repository.ci.mode === "disabled" ? "No CI" : `${repository.ci.provider ? config.ci[repository.ci.provider]?.type ?? repository.ci.provider : "CI"} · ${repository.ci.mode}`,
        concurrency: repository.concurrency,
        inFlight: repository.inFlight && pipeline ? `${repository.inFlight.limit} from ${stageName(pipeline, repository.inFlight.from)}` : null,
        services: Object.keys(repository.services ?? {}).sort(),
        systemLabels: repository.systemLabels,
        egressHosts: repository.agentEgress?.httpsHosts.length ?? 0,
      };
    }),
    runners: Object.entries(config.runners).sort(([a], [b]) => a.localeCompare(b)).map(([id, runner]) => ({ id, type: runner.type, agents: agentsByRunner.get(id) ?? [] })),
    runnerSlots: config.settings.runners,
    workers: workers
      ? {
        machines: Object.entries(workers.machines).sort(([a], [b]) => a.localeCompare(b)).map(([name, machine]) => ({ name, slots: machine.slots ?? null })),
        heartbeat: duration(workers.heartbeatMs),
        lease: duration(workers.leaseMs),
      }
      : null,
    rules: rules(config),
  };
}
