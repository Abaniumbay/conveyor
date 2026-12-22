import { type RunAccessLevels, placeOf } from "./run-access";

/**
 * The names of the services a native script step, or without a step an agent run, uses: the step's own
 * `settings.services` when set, else its native stage's, else none. The most specific level wins as a whole.
 */
export function resolveStepServices(
  config: RunAccessLevels,
  at: { repositoryId?: string | undefined; stageId?: string | undefined },
  step: { settings?: { services?: readonly string[] | undefined } | undefined } | undefined,
): string[] {
  const { stage } = placeOf(config, at);
  return [...(step?.settings?.services ?? stage?.settings.services ?? [])];
}
