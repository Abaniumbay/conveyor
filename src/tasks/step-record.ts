// The record of where a step ran and how it ended. Writing it never changes the step: a store that cannot write the
// record is logged and the step goes on.

import type { StepExecutionStart, ExecutionOutcome } from "../db/step-executions";
import type { ConveyorStore } from "../db/store";
import { MEMORY_KILL_CAUSE } from "../execution/memory-kill";
import { placementReported } from "../execution/recorded";
import { ExecutionLostError, type ExecutionBackend, type ExecutionProcess } from "../execution/types";
import { log } from "../log/logger";

export type StepRecordStore = Pick<ConveyorStore, "stepExecutions">;

export interface StepRecord {
  /** The execution's id; null when the store could not record its start. */
  readonly id: string | null;
  /** Drops the record of a step that never ran. */
  discard(): void;
  /** Notes that no worker could take the step: it waits for one from now on, until it starts. */
  waitForWorker(): void;
  /** The backend to run the step with: it tells the record where the job was placed. */
  readonly backend: ExecutionBackend;
  /**
   * Whether a process of the step's container was killed for exceeding its memory limit (asked once the processes ended). The
   * first time it is true the warning is recorded in the item's history; asking again records nothing more.
   */
  killedForMemory(): { memory: number | null; peak: number | null } | null;
  /** Ends the record, once. `error` says how a failed step failed; a step without one is done. */
  end(how: { error?: unknown; signal?: AbortSignal | undefined; interrupted?: boolean }): void;
}

const lostWithWorker = (error: unknown): boolean => {
  for (let depth = 0, current = error; current instanceof Error && depth < 5; depth += 1, current = current.cause) {
    if (current instanceof ExecutionLostError) return true;
  }
  return false;
};

export function outcomeOfStep(how: { error?: unknown; signal?: AbortSignal | undefined; interrupted?: boolean }): ExecutionOutcome {
  if (how.interrupted || how.signal?.aborted) return "interrupted";
  if (how.error === undefined) return "done";
  return lostWithWorker(how.error) ? "lost" : "failed";
}

/** Starts the record of a step. `start.machine` is where it will run when that is already known. */
export function recordStep(store: StepRecordStore, backend: ExecutionBackend | undefined, start: StepExecutionStart): StepRecord {
  let id: string | null = null;
  const guarded = (what: string, write: (id: string) => void) => {
    if (id === null) return;
    try {
      write(id);
    } catch (error) {
      log.warn(`The ${what} of a step could not be recorded`, { item: start.itemId, stage: start.stageId }, error);
    }
  };
  try {
    id = store.stepExecutions().start(start);
  } catch (error) {
    log.warn("The start of a step could not be recorded", { item: start.itemId, stage: start.stageId }, error);
  }
  const processes: { process: ExecutionProcess; memory: number | undefined }[] = [];
  const killedForMemory = (): { memory: number | null; peak: number | null } | null => {
    const killed = processes.find(({ process }) => process.memoryKilled === true);
    if (!killed) return null;
    const memory = killed.memory ?? null;
    const peak = killed.process.memoryPeak ?? null;
    guarded("memory warning", (execution) => store.stepExecutions().memoryKilled(execution, memory, peak));
    return { memory, peak };
  };
  return {
    id,
    backend: placementReported(backend, (machine) => guarded("machine", (execution) => store.stepExecutions().setMachine(execution, machine)), (process, memory) => { processes.push({ process, memory }); }),
    killedForMemory,
    discard: () => guarded("removal", (execution) => { store.stepExecutions().discard(execution); }),
    waitForWorker: () => {
      if (start.stepId === null || !start.attemptKey) return;
      const wait = { itemId: start.itemId, stageId: start.stageId, stepId: start.stepId, attemptKey: start.attemptKey };
      try {
        store.stepExecutions().waitForWorker(wait);
      } catch (error) {
        log.warn("The wait of a step for a worker could not be recorded", { item: start.itemId, stage: start.stageId }, error);
      }
    },
    end: (how) => {
      // A step that ends after a memory kill leaves its warning whichever way it ended, and a failure says what the kill was.
      if (killedForMemory() && how.error instanceof Error) how.error.message += MEMORY_KILL_CAUSE;
      guarded("end", (execution) => { store.stepExecutions().finish(execution, outcomeOfStep(how)); });
    },
  };
}
