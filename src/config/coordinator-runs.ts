// The runs that start in a container on the coordinator itself: the Operator and stop-explanation runs, function gates,
// legacy agent stages and verifier checks, and the base tests of a change. One list of them, and the one question of
// whether the configuration gives each its container, shared by `conveyor config check` and `conveyor doctor`.

import type { ConveyorConfig } from "./load";
import { assertDirectoryHoldsNoState, containerStateLocations, ContainerSetupError } from "../isolation/agent-container";
import { resolveAgentImage, resolveStepImage } from "./run-access";
import { isNativeStage, type PipelineStageConfig } from "./schema";

/** One run that starts in a container on the coordinator. */
export interface CoordinatorRun {
  /** What the run is, for a message to the operator. */
  label: string;
  /** Whether a repository's or stage's image applies: the Operator belongs to no repository. */
  image: boolean;
}

type Add = (label: string, image: boolean) => void;

/** The runs of one stage of one repository's pipeline. */
function stageRuns(config: ConveyorConfig, repositoryId: string, stage: PipelineStageConfig, add: Add): void {
  const at = { repositoryId, stageId: stage.id };
  if (isNativeStage(stage)) {
    for (const entry of [...(stage.enterGate ?? []), ...stage.exitGate]) {
      if (entry.gate !== undefined) add(`the function gate ${entry.id ?? entry.gate} of stage ${stage.id} (repository ${repositoryId})`, resolveStepImage(config, at, undefined) !== undefined);
    }
    return;
  }
  const image = resolveAgentImage(config, at) !== undefined;
  if (stage.run.type === "agent") add(`the legacy agent stage ${stage.id} (repository ${repositoryId})`, image);
  for (const checkId of [stage.enterCheck, stage.exitCheck]) {
    if (checkId !== undefined && config.checks[checkId]) add(`the legacy verifier check ${checkId} (stage ${stage.id}, repository ${repositoryId})`, image);
  }
}

/** Every run kind the configuration has that starts in a container on the coordinator. */
export function coordinatorRuns(config: ConveyorConfig): CoordinatorRun[] {
  const runs: CoordinatorRun[] = [];
  const add: Add = (label, image) => {
    if (!runs.some((run) => run.label === label)) runs.push({ label, image });
  };
  const steering = config.web?.steering;
  if (steering) add(`the Operator and stop-explanation runs (steering agent ${steering.agent})`, resolveAgentImage(config, {}) !== undefined);
  for (const [repositoryId, repository] of Object.entries(config.repositories)) {
    if (repository.settings?.baseTests) add(`the base tests of repository ${repositoryId} (settings.baseTests)`, resolveStepImage(config, { repositoryId }, undefined) !== undefined);
    for (const stage of config.pipelines[repository.pipeline ?? ""]?.stages ?? []) {
      if (!repository.overrides?.stages?.[stage.id]?.skip) stageRuns(config, repositoryId, stage, add);
    }
  }
  return runs;
}

/** Why the Operator's working folder cannot be the one of a run (it holds service state), by the rule a run's start applies; null when it can. Only the filesystem is inspected. */
export function operatorWorkspaceProblem(config: ConveyorConfig): string | null {
  const workspace = config.web?.steering?.workspace;
  if (workspace === undefined) return null;
  try {
    assertDirectoryHoldsNoState({ stateLocations: containerStateLocations({ ...config, root: config.root }) }, "the working folder", workspace);
    return null;
  } catch (error) {
    if (error instanceof ContainerSetupError) return error.message;
    throw error;
  }
}

/** What the coordinator's container runs lack: one error per run that has no root `settings.containerRuntime` or no image, naming the run and what to set; and a working folder the Operator's run would refuse. */
export function coordinatorContainerErrors(config: ConveyorConfig): string[] {
  const runtime = config.settings.containerRuntime !== undefined;
  const workspace = operatorWorkspaceProblem(config);
  return [...(workspace === null ? [] : [`web.steering.workspace: ${workspace}; set web.steering.workspace to a folder that holds none of the Conveyor home, the state and artifacts folders or the other protected service locations`]), ...coordinatorRuns(config).flatMap((run) => {
    const needs = [...(runtime ? [] : ["settings.containerRuntime (engine docker or podman) in the root settings"]), ...(run.image ? [] : ["an image (settings.image)"])];
    return needs.length === 0 ? [] : [`${run.label} starts in a container on the coordinator: set ${needs.join(" and ")}`];
  })];
}
