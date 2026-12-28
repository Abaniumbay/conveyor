// What a stage is for, read from what it is configured with. Stage names belong to the user's configuration:
// nothing here, or anywhere else in src, looks at a stage's id to decide what it does.

/** The part of a configured or compiled stage that decides its role. */
export interface RoleStage {
  id: string;
  actions?: readonly { id?: string | undefined; task: string; with?: unknown }[] | undefined;
  exitGate?: readonly { task: string }[] | undefined;
}

export type StageRole = "review" | "planning" | "refinement" | "deployment";

/** The task that makes a stage a review, planning or refinement stage. */
const ROLE_TASK: Record<Exclude<StageRole, "deployment">, string> = {
  review: "change.findingsResolved",
  planning: "item.testPlanComplete",
  refinement: "item.criteriaDefined",
};

const tasksOf = (stage: RoleStage): readonly { id?: string | undefined; task: string }[] => [...(stage.actions ?? []), ...(stage.exitGate ?? [])];
const hasAction = (stage: RoleStage, task: string): boolean => (stage.actions ?? []).some((action) => action.task === task);

/** Whether the stage runs a script that reconciles after a crash: a deployment changes the world, so it is not replayed blindly; a check or verification is. */
const reconciles = (stage: RoleStage): boolean =>
  (stage.actions ?? []).some((action) => action.task === "script.run" && (action.with as { recovery?: string } | undefined)?.recovery === "reconcile");

/** The id of the step the packaged deploy stage runs; repositories override it by this id, so installations keep it. */
const PACKAGED_DEPLOY_STEP = "deployScript";
const runsPackagedDeployStep = (stage: RoleStage): boolean => (stage.actions ?? []).some((action) => action.task === "script.run" && action.id === PACKAGED_DEPLOY_STEP);

/**
 * The deployment stage of a pipeline: among the stages that run a script after the stage that merges the change, the one that keeps the
 * packaged deploy step (installations keep its id whatever the stage is called or how its recovery was overridden), else the one that
 * reconciles after a crash, else the first. A pipeline that writes its own deployment step and has other scripts around it cannot be told apart by its tasks.
 */
function deploymentStage<T extends RoleStage>(stages: readonly T[]): T | undefined {
  const merge = stages.findIndex((stage) => hasAction(stage, "change.merge"));
  const scripts = merge < 0 ? [] : stages.slice(merge + 1).filter((stage) => hasAction(stage, "script.run"));
  return scripts.find(runsPackagedDeployStep) ?? scripts.find(reconciles) ?? scripts[0];
}

/**
 * Whether the stage is configured for the role: a gate that decides a review (an exit gate, where the executor records the decision),
 * a planned-tests gate, a criteria gate, or, for deployment, the stage that runs the first script after the merge. Deployment needs the pipeline's stages.
 */
export function hasRole(stage: RoleStage, role: StageRole, stages?: readonly RoleStage[]): boolean {
  if (role === "deployment") return stages !== undefined && deploymentStage(stages) === stage;
  if (role === "review") return (stage.exitGate ?? []).some((entry) => entry.task === ROLE_TASK.review);
  return tasksOf(stage).some((entry) => entry.task === ROLE_TASK[role]);
}

/** The first stage of the list with the role, or undefined when the pipeline has none. */
export function stageWithRole<T extends RoleStage>(stages: readonly T[], role: StageRole): T | undefined {
  return stages.find((stage) => hasRole(stage, role, stages));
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
  const stages = pipelineStages(config, repositoryId);
  const stage = stages.find((candidate) => candidate.id === stageId);
  return stage !== undefined && hasRole(stage, role, stages);
}
