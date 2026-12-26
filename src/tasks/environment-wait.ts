// A job that needs a prerequisite with a confirmed failure does not start: it waits, with the reason, until a recheck passes it.
// Waiting is a pending result, not a stop: it passes through no stop or retry accounting.

import type { EnvironmentKind, EnvironmentProblem } from "../db/environment-checks";
import type { ConveyorStore } from "../db/store";
import { ENVIRONMENT_TOPIC } from "../events/topics";
import { RETRY_PROBLEM_MS } from "../environment/schedule";
import { pending, type TaskResult } from "./contract";

const WAITING = "Waiting for the environment: ";

/** What a job uses of its environment beyond what every job does. */
export interface EnvironmentNeeds {
  environment: EnvironmentKind;
  /** The repository services its steps list. */
  services: readonly string[];
}

/** Whether a prerequisite concerns a job with these needs. */
export function needed(prerequisite: string, needs: EnvironmentNeeds): boolean {
  if (prerequisite.startsWith("agent:") || prerequisite.startsWith("script:")) return prerequisite.startsWith(`${needs.environment}:`);
  if (prerequisite.startsWith("harness:") || prerequisite.startsWith("login:")) return needs.environment === "agent";
  if (prerequisite.startsWith("service:")) return needs.services.includes(prerequisite.slice("service:".length));
  return true;
}

/** The open problems that stop a job: those it needs that no checked worker is free of. */
export function blockingProblems(store: Pick<ConveyorStore, "environmentChecks">, repositoryId: string, needs: EnvironmentNeeds): EnvironmentProblem[] {
  const checks = store.environmentChecks();
  const open = checks.openProblems(repositoryId).filter((problem) => needed(problem.prerequisite, needs));
  const workers = new Set(checks.checkedWorkers(repositoryId, needs.environment));
  const blocked: EnvironmentProblem[] = [];
  for (const problem of open) {
    const failing = new Set(open.filter((other) => other.prerequisite === problem.prerequisite).map((other) => other.workerId));
    // A worker that passed leaves the job eligible there.
    if ([...workers].every((worker) => failing.has(worker)) && !blocked.some((other) => other.prerequisite === problem.prerequisite)) blocked.push(problem);
  }
  return blocked;
}

/** The wait of a job that needs a failed prerequisite, or null when its environment lets it run. */
export function environmentWait(
  store: Pick<ConveyorStore, "environmentChecks">,
  job: { repositoryId: string; issueId: string; needs: EnvironmentNeeds },
): TaskResult | null {
  const blocked = blockingProblems(store, job.repositoryId, job.needs);
  if (blocked.length === 0) return null;
  for (const problem of blocked) store.environmentChecks().wait(job.issueId, problem.id);
  return pending(`${WAITING}${blocked.map((problem) => problem.detail).join("; ")}`, { unlimited: true, after: RETRY_PROBLEM_MS, waitFor: { topics: [ENVIRONMENT_TOPIC], kind: "default" } });
}
