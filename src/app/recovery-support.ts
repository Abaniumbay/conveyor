// Helpers of autonomous recovery that read configuration and recorded step logs.

import type { ConveyorConfig } from "../config/load";
import type { ConveyorStore } from "../db/store";
import { resolveResources } from "../config/run-access";
import { readScriptLog } from "../tasks/script-log";
import { NoWorkerError, type ExecutionBackend } from "../execution/types";
import type { Harness } from "../harness/types";
import { ContainerSetupError } from "../isolation/agent-container";
import { agentContainer } from "../tasks/agent-placement";
import { selectWorkers, type Candidate } from "../worker/selection";

/**
 * The complete log of the failed script step of the stopped attempt: the latest failed execution of the stopped stage
 * (of the requested step, when one is named) that finished by the time of the stop. A step that succeeded around the
 * stop, or ran in another stage, is never taken for it. Null when no script step failed.
 */
export async function readStoppedScriptLog(
  store: Pick<ConveyorStore, "stepExecutions" | "listStageTransitions">,
  artifacts: string,
  issueId: string,
  stopId: string,
  stepId?: string,
): Promise<{ content: string } | { unavailable: string } | null> {
  const stop = store.listStageTransitions(issueId).find((transition) => transition.id === stopId);
  const stoppedAt = stop ? Date.parse(stop.completedAt ?? stop.createdAt) : Number.NaN;
  const candidates = store.stepExecutions().ofItem(issueId)
    .filter((execution) => execution.kind === "script" && execution.outcome === "failed" && execution.finishedAt !== null &&
      (stop?.fromStage == null || execution.stageId === stop.fromStage) && (stepId === undefined || execution.stepId === stepId) &&
      (!Number.isFinite(stoppedAt) || Date.parse(execution.finishedAt) <= stoppedAt))
    .sort((a, b) => Date.parse(b.finishedAt!) - Date.parse(a.finishedAt!) || Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const last = candidates[0];
  if (!last) return null;
  const content = await readScriptLog(artifacts, issueId, last.id);
  return content === null ? { unavailable: `the log of script step ${last.stepId ?? last.id} was not captured or has expired` } : { content };
}

export type { ConveyorConfig };

/**
 * Whether a connected worker could take the item's blocked step now: the stopped stage's agent is placed exactly as its
 * run would be (its image, harness, programs, services and what the workers hold) and the coordinator's own rules decide,
 * without a lease being taken; for a stage that runs no agent, the coordinator's rules over what the stage asks of a machine.
 */
export function workerFitsStep(
  config: ConveyorConfig,
  store: Pick<ConveyorStore, "workers" | "repositoryTrustStatus">,
  issue: { id: string; repositoryId: string; projectedStage: string | null },
  placement: { execution: ExecutionBackend; harnesses: Record<string, Harness> },
): boolean {
  const repository = config.repositories[issue.repositoryId];
  const stage = repository ? config.pipelines[repository.pipeline]?.stages.find((candidate) => candidate.id === issue.projectedStage) : undefined;
  const run = stage && "run" in stage ? stage.run : undefined;
  if (repository && issue.projectedStage !== null && run?.type === "agent") {
    const agent = config.agents[run.agent];
    const runner = agent && config.runners[agent.runner];
    const harness = runner ? placement.harnesses[runner.type] : undefined;
    if (!runner || !harness) return false;
    try {
      agentContainer(
        { config, repository: { id: issue.repositoryId, address: repository.address, folder: repository.folder, baseBranch: repository.baseBranch }, issueId: issue.id, signal: new AbortController().signal, execution: placement.execution },
        { stageId: issue.projectedStage, stepId: issue.projectedStage, agentId: run.agent, branch: "", harness: { type: runner.type, profile: harness.profile } },
      );
    } catch (error) {
      if (error instanceof NoWorkerError || error instanceof ContainerSetupError) return false;
      throw error;
    }
    // The backend's own placement rules have answered; without them (no workers configured) only the stored presence can.
    if (placement.execution.assertWorker) return true;
  }
  return anyWorkerFits(config, store, issue);
}

function anyWorkerFits(
  config: ConveyorConfig,
  store: Pick<ConveyorStore, "workers" | "repositoryTrustStatus">,
  issue: { repositoryId: string; projectedStage: string | null },
): boolean {
  const workers = store.workers();
  const candidates = workers.list().flatMap((worker): Candidate[] => {
    if (!worker.facts || worker.revokedAt !== null || (worker.presence !== "connected" && worker.presence !== "draining")) return [];
    const machine = config.workers?.machines && Object.hasOwn(config.workers.machines, worker.name) ? config.workers.machines[worker.name] : undefined;
    return [{
      id: worker.id, facts: worker.facts, machine, jobs: workers.activeLeases(worker.id).length, held: { memory: 0, cpus: 0 },
      draining: worker.presence === "draining" || worker.drainedAt !== null, knowsRepository: workers.hasRun(worker.id, issue.repositoryId),
      lacks: () => undefined, unbuilt: () => false,
    }];
  });
  const { memory, cpus } = resolveResources(config, { repositoryId: issue.repositoryId, stageId: issue.projectedStage ?? undefined }, undefined);
  const visibility = store.repositoryTrustStatus(issue.repositoryId)?.visibility ?? "unknown";
  return "workers" in selectWorkers(candidates, { repository: { id: issue.repositoryId, visibility }, memory, cpus });
}
