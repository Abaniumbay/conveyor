import { ENVIRONMENT_TOPIC, WORKERS_TOPIC } from "../events/topics";
import type { NoWorkerError } from "../execution/types";
import { pending, type TaskResult } from "./contract";

/** Looks again this often for a worker, beside the events that say when to. */
const WORKER_POLL_MS = 60_000;

const WAITING_FOR_WORKER = "Waiting for a worker: ";

/** What is missing, when the reason is a wait for a worker; null for any other reason. */
export const workerWaitMissing = (reason: string): string | null =>
  reason.startsWith(WAITING_FOR_WORKER) ? reason.slice(WAITING_FOR_WORKER.length) : null;

/** Nothing was started: the item gives its place up and looks again when a worker connects or finishes a job, or, when open environment problems turned the workers away, when a check passes them. */
export const waitForWorker = (error: NoWorkerError): TaskResult =>
  error.environment !== undefined
    ? pending(`Waiting for the environment: ${error.environment}`, { unlimited: true, after: WORKER_POLL_MS, waitFor: { topics: [ENVIRONMENT_TOPIC, WORKERS_TOPIC], kind: "default" } })
    : pending(`${WAITING_FOR_WORKER}${error.message}`, { unlimited: true, after: WORKER_POLL_MS, waitFor: { topics: [WORKERS_TOPIC], kind: "default" } });
