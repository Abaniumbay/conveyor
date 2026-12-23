// The last measured size of each state directory (#963). Recursive measurement is slow, so only the
// running service does it, in the background, and never because a status request arrived. Readers
// get the last good figures at once; a directory with no figure is simply absent.

import { log } from "../log/logger";

/** Five minutes: the shortest time between two measurements of any directory. */
export const DISK_SNAPSHOT_INTERVAL_MS = 5 * 60_000;

/** Bytes under a directory, or null when it does not exist; throws when it cannot be measured. */
export type DirectoryMeasure = (name: string, directory: string) => Promise<number | null>;

/** Kilobytes under the path by `du` times 1024; null for a missing path. */
export const measureWithDu: DirectoryMeasure = async (_name, directory) => {
  const child = Bun.spawn(["du", "-sk", directory], { stdout: "pipe", stderr: "ignore", timeout: 60_000 });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const kilobytes = Number(stdout.split(/\s/)[0]);
  if (code === 0 && Number.isFinite(kilobytes)) return kilobytes * 1024;
  return null;
};

export interface DiskSnapshotOptions {
  /** The directories to measure, by the name status reports them under. */
  directories: Record<string, string>;
  measure?: DirectoryMeasure;
  now?: () => number;
  /** Runs `run` after `ms`; returns a function that cancels it. */
  schedule?: (run: () => void, ms: number) => () => void;
  intervalMs?: number;
}

export class DiskSnapshot {
  readonly #directories: Record<string, string>;
  readonly #measure: DirectoryMeasure;
  readonly #now: () => number;
  readonly #schedule: (run: () => void, ms: number) => () => void;
  readonly #intervalMs: number;
  readonly #sizes = new Map<string, number>();
  readonly #lastStart = new Map<string, number>();
  #cancel: (() => void) | null = null;
  #cancelWait: (() => void) | null = null;
  #started = false;
  #stopped = false;

  constructor(options: DiskSnapshotOptions) {
    this.#directories = options.directories;
    this.#measure = options.measure ?? measureWithDu;
    this.#now = options.now ?? Date.now;
    this.#schedule = options.schedule ?? ((run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });
    this.#intervalMs = options.intervalMs ?? DISK_SNAPSHOT_INTERVAL_MS;
  }

  /** The last measured bytes of each directory that has a figure. */
  sizes(): Record<string, number> {
    return Object.fromEntries(this.#sizes);
  }

  /** Measures now, then again every interval after each pass started; a second call does nothing. */
  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    void this.#pass();
  }

  stop(): void {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = null;
    this.#cancelWait?.();
  }

  /** Waits until a directory's own interval has passed since it was last measured; false when stopped meanwhile. */
  async #waitFor(name: string): Promise<boolean> {
    const last = this.#lastStart.get(name);
    const wait = last === undefined ? 0 : last + this.#intervalMs - this.#now();
    if (wait > 0) {
      await new Promise<void>((resolve) => {
        const cancel = this.#schedule(() => { this.#cancelWait = null; resolve(); }, wait);
        this.#cancelWait = () => { cancel(); this.#cancelWait = null; resolve(); };
      });
    }
    return !this.#stopped;
  }

  async #pass(): Promise<void> {
    const startedAt = this.#now();
    for (const [name, directory] of Object.entries(this.#directories)) {
      if (!(await this.#waitFor(name))) return;
      this.#lastStart.set(name, this.#now());
      try {
        const bytes = await this.#measure(name, directory);
        if (this.#stopped) return;
        if (bytes !== null) this.#sizes.set(name, bytes);
      } catch (error) {
        log.warn("Could not measure a state directory", { directory: name }, error);
      }
    }
    if (this.#stopped) return;
    // The next pass starts a full interval after this one began, or at once when this one ran longer.
    this.#cancel = this.#schedule(() => { this.#cancel = null; void this.#pass(); }, Math.max(0, startedAt + this.#intervalMs - this.#now()));
  }
}
