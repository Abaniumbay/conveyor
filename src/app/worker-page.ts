// What a worker's page lists (#924): the steps it ran, newest first, read by the worker's id.

import type { ConveyorConfig } from "../config/load";
import type { WorkerRecord } from "../db/workers";
import type { ItemStore, RunLogStore, WorkerStore } from "../db/ports";
import type { WorkerStepViewModel, WorkerViewModel } from "../web/types";
import { workerProblems } from "./worker-problems";
import { slotsOf } from "../worker/selection";

/** A worker as the dashboard and the control API show it: the same fields on both. */
export function workerView(
  store: Pick<ItemStore, "getIssue"> & WorkerStore,
  machines: NonNullable<ConveyorConfig["workers"]>["machines"] | undefined,
  worker: WorkerRecord,
): WorkerViewModel {
  const { id, name, presence, presenceAt, drainedAt, facts } = worker;
  const machine = machines && Object.hasOwn(machines, name) ? machines[name] : undefined;
  const leases = store.workers().activeLeases(id);
  return {
    id, name, presence, since: presenceAt, architecture: facts?.architecture ?? null, slots: facts && slotsOf({ facts, machine }), drained: drainedAt !== null,
    leases: leases.length,
    ...(facts ? { release: facts.version, engine: facts.engine && `${facts.engine.name} ${facts.engine.version}`, harnesses: facts.harnesses } : {}),
    problems: workerProblems(store, machines, worker),
    jobs: leases.flatMap(({ id: job, grantedAt, origin }) => (origin
      ? [{ id: job, repository: origin.repositoryId, issueNumber: store.getIssue(origin.itemId)?.sourceNumber ?? null, stageId: origin.stageId, stepId: origin.stepId, since: grantedAt }]
      : [])),
  };
}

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
