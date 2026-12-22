// How busy this machine is, as the worker reports it to the coordinator. The values are for display only.

import { availableParallelism, freemem, loadavg, totalmem } from "node:os";
import { statfs } from "node:fs/promises";

import type { LoadSample } from "./protocol";

/** Measures the machine: the one-minute load per CPU thread, the memory in use, and the disk that holds `folder`. */
export async function sampleLoad(folder: string): Promise<LoadSample> {
  const { blocks, bavail, bsize } = await statfs(folder);
  const memoryTotalBytes = totalmem();
  return {
    cpuLoad: (loadavg()[0] ?? 0) / Math.max(1, availableParallelism()),
    memoryUsedBytes: Math.max(0, memoryTotalBytes - freemem()),
    memoryTotalBytes,
    diskFreeBytes: Math.min(bavail, blocks) * bsize,
    diskTotalBytes: blocks * bsize,
  };
}
