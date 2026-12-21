// What a worker's page lists (#924): the steps it ran, newest first, read by the worker's id.

import type { ItemStore, RunLogStore } from "../db/ports";
import type { WorkerStepViewModel } from "../web/types";

/** A page is this many steps. */
export const WORKER_STEP_PAGE_SIZE = 20;

/** A page of the steps a worker ran; a `before` that is not one of its steps gives an empty page. */
export function workerSteps(
  store: Pick<ItemStore, "getIssue"> & Pick<RunLogStore, "stepExecutions">,
  workerId: string,
  before?: string,
): { steps: WorkerStepViewModel[]; nextBefore: string | null } {
  const page = store.stepExecutions().ofWorker(workerId, { ...(before ? { before } : {}), limit: WORKER_STEP_PAGE_SIZE });
  return {
    steps: page.executions.map((execution) => {
      const issue = store.getIssue(execution.itemId);
      return {
        id: execution.id,
        repository: issue?.repositoryId ?? null,
        issueNumber: issue?.sourceNumber ?? null,
        stageId: execution.stageId,
        stepId: execution.stepId,
        kind: execution.kind,
        startedAt: execution.startedAt,
        finishedAt: execution.finishedAt,
        durationMs: execution.finishedAt === null ? null : Math.max(0, Date.parse(execution.finishedAt) - Date.parse(execution.startedAt)),
        outcome: execution.outcome,
      };
    }),
    nextBefore: page.nextBefore,
  };
}
