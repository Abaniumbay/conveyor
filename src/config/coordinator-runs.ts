// The runs that start in a container on the coordinator itself: the Operator and stop-explanation runs, function gates,
// legacy agent stages and verifier checks, and the base tests of a change. One list of them, and the one question of
// whether the configuration gives each its container, shared by `conveyor config check` and `conveyor doctor`.

import type { ConveyorConfig } from "./load";
import { resolveAgentImage, resolveStepImage } from "./run-access";
import { isNativeStage } from "./schema";

/** One run that starts in a container on the coordinator. */
export interface CoordinatorRun {
  /** What the run is, for a message to the operator. */
  label: string;
  /** Whether a repository's or stage's image applies: the Operator belongs to no repository. */
  image: boolean;
}

/** Every run kind the configuration has that starts in a container on the coordinator. */
export function coordinatorRuns(config: ConveyorConfig): CoordinatorRun[] {
  const runs: CoordinatorRun[] = [];
  const add = (label: string, image: boolean) => {
    if (!runs.some((run) => run.label === label)) runs.push({ label, image });
  };
  const steering = config.web?.steering;
  if (steering) add(`the Operator and stop-explanation runs (steering agent ${steering.agent})`, resolveAgentImage(config, {}) !== undefined);
  for (const [repositoryId, repository] of Object.entries(config.repositories)) {
    if (repository.settings?.baseTests) add(`the base tests of repository ${repositoryId} (settings.baseTests)`, resolveStepImage(config, { repositoryId }, undefined) !== undefined);
    const stages = config.pipelines[repository.pipeline ?? ""]?.stages ?? [];
    for (const stage of stages) {
      if (repository.overrides?.stages?.[stage.id]?.skip) continue;
      const at = { repositoryId, stageId: stage.id };
      if (isNativeStage(stage)) {
        for (const entry of [...(stage.enterGate ?? []), ...stage.exitGate]) {
          if (entry.gate !== undefined) add(`the function gate ${entry.id ?? entry.gate} of stage ${stage.id} (repository ${repositoryId})`, resolveStepImage(config, at, undefined) !== undefined);
        }
        continue;
      }
      if (stage.run.type === "agent") add(`the legacy agent stage ${stage.id} (repository ${repositoryId})`, resolveAgentImage(config, at) !== undefined);
      for (const checkId of [stage.enterCheck, stage.exitCheck]) {
        if (checkId !== undefined && config.checks[checkId]) add(`the legacy verifier check ${checkId} (stage ${stage.id}, repository ${repositoryId})`, resolveAgentImage(config, at) !== undefined);
      }
    }
  }
  return runs;
}

/** What the coordinator's container runs lack: one error per run that has no root `settings.containerRuntime` or no image, naming the run and what to set. */
export function coordinatorContainerErrors(config: ConveyorConfig): string[] {
  const runtime = config.settings.containerRuntime !== undefined;
  return coordinatorRuns(config).flatMap((run) => {
    const needs = [...(runtime ? [] : ["settings.containerRuntime (engine docker or podman) in the root settings"]), ...(run.image ? [] : ["an image (settings.image)"])];
    return needs.length === 0 ? [] : [`${run.label} starts in a container on the coordinator: set ${needs.join(" and ")}`];
  });
}
