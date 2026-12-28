// What a stage is for, read from what it is configured with. Stage names belong to the user's configuration:
// nothing here, or anywhere else in src, looks at a stage's id to decide what it does.

/** The part of a configured or compiled stage that decides its role. */
export interface RoleStage {
  id: string;
  actions?: readonly { id?: string | undefined; task: string }[] | undefined;
  exitGate?: readonly { task: string }[] | undefined;
}

export type StageRole = "review" | "planning" | "refinement" | "deployment";

/** The task that makes a stage a review, planning or refinement stage. */
const ROLE_TASK: Record<Exclude<StageRole, "deployment">, string> = {
  review: "change.findingsResolved",
  planning: "item.testPlanComplete",
  refinement: "item.criteriaDefined",
};

/** The step of the packaged deploy stage that repositories override by its stable id: the script run that deploys. */
const DEPLOY_STEP = "deployScript";

const tasksOf = (stage: RoleStage): readonly { id?: string | undefined; task: string }[] => [...(stage.actions ?? []), ...(stage.exitGate ?? [])];

/** Whether the stage is configured for the role: a gate that decides a review, a planned-tests gate, a criteria gate, or the deploy script step. */
export function hasRole(stage: RoleStage, role: StageRole): boolean {
  if (role === "deployment") return (stage.actions ?? []).some((action) => action.task === "script.run" && action.id === DEPLOY_STEP);
  const wanted = ROLE_TASK[role];
  return tasksOf(stage).some((entry) => entry.task === wanted);
}

/** The first stage of the list with the role, or undefined when the pipeline has none. */
export function stageWithRole<T extends RoleStage>(stages: readonly T[], role: StageRole): T | undefined {
  return stages.find((stage) => hasRole(stage, role));
}

/** The stages of the pipeline a repository runs, in order; none when the repository or pipeline is not configured. */
export function pipelineStages(
  config: { pipelines?: Record<string, { stages: readonly RoleStage[] }> | undefined; repositories?: Record<string, { pipeline?: string | undefined }> | undefined },
  repositoryId: string,
): readonly RoleStage[] {
  return config.pipelines?.[config.repositories?.[repositoryId]?.pipeline ?? ""]?.stages ?? [];
}

/** Whether the stage of that id, in the repository's pipeline, has the role. An id the pipeline does not have has none. */
export function stageIdHasRole(config: Parameters<typeof pipelineStages>[0], repositoryId: string, stageId: string | undefined, role: StageRole): boolean {
  const stage = pipelineStages(config, repositoryId).find((candidate) => candidate.id === stageId);
  return stage !== undefined && hasRole(stage, role);
}
