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
  /** The harness types the job may start, in order of preference; absent: any. */
  harnesses?: readonly string[] | undefined;
}

/** Whether a prerequisite concerns a job with these needs. */
export function needed(prerequisite: string, needs: EnvironmentNeeds): boolean {
  if (prerequisite.startsWith("agent:") || prerequisite.startsWith("script:")) return prerequisite.startsWith(`${needs.environment}:`);
  if (prerequisite.startsWith("harness:") || prerequisite.startsWith("login:")) return needs.environment === "agent" && (needs.harnesses === undefined || needs.harnesses.includes(prerequisite.slice(prerequisite.indexOf(":") + 1)));
  if (prerequisite.startsWith("service:")) return needs.services.includes(prerequisite.slice("service:".length));
  return true;
}

/**
 * The open problems a job with these needs would meet on one worker: the ones it needs that its own environment, at its current
 * configuration and image, last confirmed failing there. A job that may start one of several harnesses meets a harness problem
 * only when every one of them has one.
 */
function problemsOn(checks: ReturnType<ConveyorStore["environmentChecks"]>, repositoryId: string, workerId: string, needs: EnvironmentNeeds): EnvironmentProblem[] {
  const found = checks.openProblems(repositoryId).filter((problem) => problem.workerId === workerId && needed(problem.prerequisite, needs)
    && checks.failsIn({ repositoryId, environment: needs.environment, workerId }, problem.prerequisite) === true);
  const harnessOf = (prerequisite: string) => (/^(harness|login):/.test(prerequisite) ? prerequisite.slice(prerequisite.indexOf(":") + 1) : null);
  if (!needs.harnesses || needs.harnesses.length === 0) return found;
  const broken = new Set(found.flatMap((problem) => harnessOf(problem.prerequisite) ?? []));
  return needs.harnesses.some((name) => !broken.has(name)) ? found.filter((problem) => harnessOf(problem.prerequisite) === null) : found;
}

/**
 * The open problems that stop a job: none while some checked worker is clear of every prerequisite the job needs (the placement
 * sends it there), otherwise the problems it needs on every checked worker.
 */
export function blockingProblems(store: Pick<ConveyorStore, "environmentChecks">, repositoryId: string, needs: EnvironmentNeeds): EnvironmentProblem[] {
  const checks = store.environmentChecks();
  const workers = new Set(checks.checkedWorkers(repositoryId, needs.environment));
  const perWorker = [...workers].map((worker) => problemsOn(checks, repositoryId, worker, needs));
  if (perWorker.length === 0 || perWorker.some((problems) => problems.length === 0)) return [];
  const blocked: EnvironmentProblem[] = [];
  for (const problem of perWorker.flat()) if (!blocked.some((other) => other.prerequisite === problem.prerequisite)) blocked.push(problem);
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

/** Whether a worker has an open problem that a job with these needs would meet there. */
export function workerHasProblem(store: Pick<ConveyorStore, "environmentChecks">, repositoryId: string, workerId: string, needs: EnvironmentNeeds): boolean {
  return problemsOn(store.environmentChecks(), repositoryId, workerId, needs).length > 0;
}

/** The details of the open problems a job with these needs would meet on a worker, or false when it would meet none. */
export function workerProblems(store: Pick<ConveyorStore, "environmentChecks">, repositoryId: string, workerId: string, needs: EnvironmentNeeds): string | false {
  const found = problemsOn(store.environmentChecks(), repositoryId, workerId, needs);
  return found.length === 0 ? false : found.map((problem) => problem.detail).join("; ");
}

/** What the coordinator asks of a placement: whether a job would meet an open problem of its environment on a worker, and which. */
export const environmentAvoidance = (store: Pick<ConveyorStore, "environmentChecks">) => (workerId: string, request: { origin: { repositoryId: string }; harness?: string | undefined; services?: { names?: readonly string[] | undefined } | undefined }): string | false =>
  workerProblems(store, request.origin.repositoryId, workerId, { environment: request.harness === undefined ? "script" : "agent", services: request.services?.names ?? [], ...(request.harness === undefined ? {} : { harnesses: [request.harness] }) });
