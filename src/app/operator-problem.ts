// Whether the steering agent can run the Operator (#1090): one answer for the Operator's own runs,
// recovery, `conveyor doctor` and the dashboard.

import type { ConveyorConfig } from "../config/load";
import { isHarnessRunner } from "../config/schema";
import type { Harness } from "../harness/types";

/** Why a runner cannot run the Operator, or null when it can. */
export function operatorRunnerProblem(
  config: Pick<ConveyorConfig, "runners">,
  harnesses: Readonly<Record<string, Pick<Harness, "profile" | "steer">>>,
  runnerName: string,
): string | null {
  const runner = config.runners[runnerName];
  if (!runner || !isHarnessRunner(runner)) return "The steering agent must use a runner with an agent harness";
  return harnessProblem(harnesses, runner.type);
}

/** Why the harness of a runner type cannot run the Operator, or null when it can. */
export function harnessProblem(harnesses: Readonly<Record<string, Pick<Harness, "profile" | "steer">>>, runnerType: string): string | null {
  const harness = harnesses[runnerType];
  if (!harness) return `No harness is available for runner type ${runnerType}`;
  if (!harness.steer) return `The steering agent must use a runner whose harness can run the Operator; ${harness.profile.name} cannot`;
  return null;
}

/** Why the configured steering agent cannot run the Operator, or null when it can; `runnerType` names its runner's type when known. */
export function operatorProblem(
  config: Pick<ConveyorConfig, "agents" | "runners">,
  harnesses: Readonly<Record<string, Pick<Harness, "profile" | "steer">>>,
  agentId: string,
): { reason: string; runnerType: string | null } | null {
  const agent = config.agents[agentId];
  if (!agent) return { reason: `The steering agent ${agentId} is not configured`, runnerType: null };
  const reason = operatorRunnerProblem(config, harnesses, agent.runner);
  return reason ? { reason, runnerType: config.runners[agent.runner]?.type ?? null } : null;
}
