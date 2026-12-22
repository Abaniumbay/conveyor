// The problems shown on a machine (#920): what is wrong with it and what to do. One evaluator for the System panel and
// `conveyor worker list`. Values a worker reports only decide what is displayed here; scheduling never reads them.

import type { ConveyorConfig } from "../config/load";
import type { WorkerRecord } from "../db/workers";
import type { WorkerStore } from "../db/ports";
import type { WorkerProblemViewModel } from "../web/types";
import { BUILD } from "../version";

/** Free disk space below this share of the disk is a problem. */
export const LOW_DISK_FREE_SHARE = 0.15;
/** Memory in use above this share of the total is a problem. */
export const HIGH_MEMORY_USED_SHARE = 0.9;
/** This many losses within `UNSTABLE_WINDOW_MS` make a connection unstable. */
export const UNSTABLE_LOSSES = 3;
export const UNSTABLE_WINDOW_MS = 60 * 60_000;
/** A release that differs for longer than this is a problem. */
export const DIFFERENT_RELEASE_MS = 30 * 60_000;
/** A configured worker lost for longer than this is a problem. */
export const CONFIGURED_LOST_MS = 5 * 60_000;

/** When this coordinator began running its release; a worker cannot have differed from it for longer than this. */
export const COORDINATOR_STARTED_AT = Date.now();

const TEXTS = {
  "little-disk": "Little disk space: free space on that machine.",
  "little-memory": "Little memory: lower its slots or add memory.",
  "unstable-connection": "Unstable connection: check that machine's network and service.",
  "different-release": "Different release: check its upgrade (run `conveyor worker doctor` on that machine).",
  "configured-lost": "Configured worker lost: start it, or remove it from the configuration.",
} as const;

const problem = (kind: keyof typeof TEXTS): WorkerProblemViewModel => ({ kind, text: TEXTS[kind] });

/** The disk and memory problems of a machine's figures, in bytes; a figure that is not a usable number gives none. */
export function resourceProblems(figures: { diskFreeBytes: number; diskTotalBytes: number; memoryUsedBytes: number; memoryTotalBytes: number }): WorkerProblemViewModel[] {
  const { diskFreeBytes, diskTotalBytes, memoryUsedBytes, memoryTotalBytes } = figures;
  const found: WorkerProblemViewModel[] = [];
  if (Number.isFinite(diskFreeBytes) && Number.isFinite(diskTotalBytes) && diskTotalBytes > 0 && diskFreeBytes < diskTotalBytes * LOW_DISK_FREE_SHARE) found.push(problem("little-disk"));
  if (Number.isFinite(memoryUsedBytes) && Number.isFinite(memoryTotalBytes) && memoryTotalBytes > 0 && memoryUsedBytes > memoryTotalBytes * HIGH_MEMORY_USED_SHARE) found.push(problem("little-memory"));
  return found;
}

/** The problems a worker has at `at`, evaluated when asked so that they clear as time passes. */
export function workerProblems(
  store: WorkerStore,
  machines: NonNullable<ConveyorConfig["workers"]>["machines"] | undefined,
  worker: WorkerRecord,
  at: Date = new Date(),
): WorkerProblemViewModel[] {
  const found = worker.load ? resourceProblems(worker.load) : [];
  const time = at.getTime();
  if (store.workers().lostCount(worker.id, new Date(time - UNSTABLE_WINDOW_MS).toISOString()) >= UNSTABLE_LOSSES) found.push(problem("unstable-connection"));
  if (worker.facts && worker.facts.version !== BUILD.version && worker.releaseAt !== null && time - Math.max(Date.parse(worker.releaseAt), COORDINATOR_STARTED_AT) > DIFFERENT_RELEASE_MS) found.push(problem("different-release"));
  if (worker.presence === "lost" && machines && Object.hasOwn(machines, worker.name) && time - Date.parse(worker.presenceAt) > CONFIGURED_LOST_MS) found.push(problem("configured-lost"));
  return found;
}
