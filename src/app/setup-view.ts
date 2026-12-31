// The Setup page's view model: the whole configuration, read-only. It shows what each part does and
// who does it, never a secret, an environment value or a path on the machine.

import type { ConveyorConfig } from "../config/load";
import { isNativeStage } from "../config/schema";
import type { SetupFactViewModel, SetupPipelineViewModel, SetupStageViewModel, SetupStepViewModel, SetupViewModel } from "../web/types";

type Pipeline = ConveyorConfig["pipelines"][string];
type Stage = Pipeline["stages"][number];
type TaskEntry = Extract<Stage, { actions: unknown }>["actions"][number];
type Route = TaskEntry["onFail"];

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

function agentsOf(entry: TaskEntry): string[] {
  if (entry.task !== "agent.run") return [];
  const configured = entry.with as { agent?: unknown; agents?: unknown } | undefined;
  const listed = Array.isArray(configured?.agents) ? configured.agents : [configured?.agent];
  return listed.filter((agent): agent is string => typeof agent === "string");
}

function step(pipeline: Pipeline, entry: TaskEntry): SetupStepViewModel {
  return { task: entry.task, agents: agentsOf(entry), manual: entry.manual === true, when: entry.when ?? null, onFail: onFail(pipeline, entry.onFail) };
}

function stage(config: ConveyorConfig, pipelineId: string, pipeline: Pipeline, configured: Stage): SetupStageViewModel {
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
    return {
      ...base,
      retries: configured.retries,
      manualApproval: configured.approval === "manual",
      actions: configured.actions.map((entry) => step(pipeline, entry)),
      gate: configured.exitGate.map((entry) => step(pipeline, entry)),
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

/** The Setup page's view model, built from the configuration alone. */
export function buildSetup(config: ConveyorConfig): SetupViewModel {
  const repositories = Object.entries(config.repositories).sort(([a], [b]) => a.localeCompare(b));
  const pipelines: SetupPipelineViewModel[] = Object.entries(config.pipelines).map(([id, pipeline]) => ({
    id,
    stages: pipeline.stages.map((configured) => stage(config, id, pipeline, configured)),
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
