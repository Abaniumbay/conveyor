// A container whose memory limit was hit: the kernel kills a process of it, and the engine's own accounting (not an exit code, which
// a SIGKILL of any origin shares) tells the worker so. The wording is built in one place, so a stop and a hint say it alike.

const UNITS = [["GiB", 1024 ** 3], ["MiB", 1024 ** 2]] as const;

/** A memory limit as the configuration writes it (`4GiB`, `64MiB`), in bytes when it has no whole unit. */
export function memoryLimitText(bytes: number): string {
  const unit = UNITS.find(([, size]) => bytes % size === 0);
  return unit ? `${bytes / unit[1]}${unit[0]}` : `${bytes} bytes`;
}

/** Why a script step stops for intervention after its container's record showed a memory kill. It states only what the record shows: a kill, the job's limit and the recorded peak. The agent is not sent back: its code is not what failed. */
export function memoryStopReason(step: string, memory: number | null | undefined, peak: number | null | undefined): string {
  return `Script step ${step} stopped: a process was killed because memory ran out (limit ${memory ? memoryLimitText(memory) : "not known"}, peak ${peak ? memoryLimitText(peak) : "not known"}). Raise settings.resources.memory for the step, its stage, the repository or the root, then retry the item.`;
}

/** What the next run of an agent is told when a command of its previous run was killed for memory. */
export const MEMORY_KILL_NOTE = "A command of your previous run was killed because memory ran out. Its failure may be this, not a mistake in the code: run less at once or use less memory.";

/** What a failure of a run says when a process of its container was killed for memory; it comes after the failure's own message. */
export const MEMORY_KILL_CAUSE = " (a process in its container was killed because memory ran out)";
