// Tells where a job was placed: wraps a backend so that the machine a prepared job runs on reaches whoever records the step.

import { localBackend } from "./local";
import type { ExecutionBackend, PreparedExecution } from "./types";

/** The machine a prepared job runs on. */
export type PlacedMachine = { kind: "coordinator" } | { kind: "worker"; workerId: string; name: string };

/** Calls `placed` with the machine of every job the backend prepares. `placed` must not throw. */
export function placementReported(backend: ExecutionBackend | undefined, placed: (machine: PlacedMachine) => void): ExecutionBackend {
  const inner = backend ?? localBackend;
  const report = (prepared: PreparedExecution): PreparedExecution => {
    placed(prepared.worker ? { kind: "worker", workerId: prepared.worker.id, name: prepared.worker.name } : { kind: "coordinator" });
    return prepared;
  };
  return {
    ...inner,
    agent: async (job) => report(await inner.agent(job)),
    script: async (job) => report(await inner.script(job)),
    // Spread copies the methods without their `this`: the ones that need the backend are bound to it.
    ...(inner.assertWorker ? { assertWorker: inner.assertWorker.bind(inner) } : {}),
    ...(inner.imageOf ? { imageOf: inner.imageOf.bind(inner) } : {}),
    ...(inner.copyOf ? { copyOf: inner.copyOf.bind(inner) } : {}),
    ...(inner.close ? { close: inner.close.bind(inner) } : {}),
  };
}
