// A harness whose login expired or was refused is unavailable for every item until the login works again. The state is process-local,
// like the GitHub outage: the harness is checked at a fixed interval, the owner is told once, and the waiting items continue by themselves.

/** What a login check answers: `unknown` for a harness that cannot be asked. */
export type HarnessLoginAnswer = "valid" | "expired" | "unknown";

/** How long after a login failure (and after each further failed check) the login is checked again. */
export const HARNESS_LOGIN_CHECK_INTERVAL_MS = 5 * 60_000;

export interface HarnessLoginDependencies {
  /** Asks the harness whether its login works. */
  check: (harness: string) => Promise<HarnessLoginAnswer>;
  /** The owner's one notification when a harness's login starts failing. */
  notify: (harness: string) => void;
  /** The login works again (or may be tried): the items that waited for the harness continue. */
  wake: (harness: string, items: readonly string[]) => void;
  /** The state shown on the dashboard changed. */
  changed?: () => void;
  now?: () => Date;
}

interface Failing {
  since: string;
  items: Set<string>;
  /** A harness that cannot be asked is tried once after the interval: while `trial` holds, a run may start on it. */
  trial: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export class HarnessLogins {
  readonly #failing = new Map<string, Failing>();

  constructor(private readonly dependencies: HarnessLoginDependencies) {}

  /** Whether no run may start on the harness now. */
  unavailable(harness: string): boolean {
    const failing = this.#failing.get(harness);
    return failing !== undefined && !failing.trial;
  }

  /** A run on the harness failed on its login; `waitingItem` is the item that now waits for it (none when the item runs elsewhere). */
  markFailed(harness: string, waitingItem: string | null = null): void {
    let failing = this.#failing.get(harness);
    if (!failing) {
      failing = { since: (this.dependencies.now?.() ?? new Date()).toISOString(), items: new Set(), trial: false, timer: null };
      this.#failing.set(harness, failing);
      this.dependencies.notify(harness);
    }
    failing.trial = false;
    if (waitingItem !== null) failing.items.add(waitingItem);
    this.#schedule(harness, failing);
    this.dependencies.changed?.();
  }

  /** A run on the harness worked: a login that was being tried is good again. */
  recovered(harness: string): void {
    const failing = this.#failing.get(harness);
    if (failing?.trial) this.#clear(harness, failing);
  }

  /** The item no longer waits for any harness (it runs, stopped, or left). */
  release(itemId: string): void {
    let changed = false;
    for (const failing of this.#failing.values()) changed = failing.items.delete(itemId) || changed;
    if (changed) this.dependencies.changed?.();
  }

  /** The harnesses whose login fails, since when, and how many of `stillWaiting`'s items wait for each. */
  snapshot(stillWaiting: (itemId: string) => boolean = () => true): { harness: string; since: string; waiting: number }[] {
    return [...this.#failing].map(([harness, failing]) => ({ harness, since: failing.since, waiting: [...failing.items].filter(stillWaiting).length }));
  }

  /** Stops the timers. */
  close(): void {
    for (const failing of this.#failing.values()) if (failing.timer) clearTimeout(failing.timer);
    this.#failing.clear();
  }

  #schedule(harness: string, failing: Failing): void {
    if (failing.timer) return;
    failing.timer = setTimeout(() => {
      failing.timer = null;
      void this.#recheck(harness, failing);
    }, HARNESS_LOGIN_CHECK_INTERVAL_MS);
  }

  async #recheck(harness: string, failing: Failing): Promise<void> {
    if (this.#failing.get(harness) !== failing) return;
    const answer = await this.dependencies.check(harness).catch((): HarnessLoginAnswer => "unknown");
    if (this.#failing.get(harness) !== failing) return;
    if (answer === "valid") {
      this.#clear(harness, failing, true);
    } else if (answer === "expired") {
      this.#schedule(harness, failing);
    } else {
      failing.trial = true;
      this.dependencies.wake(harness, [...failing.items]);
      this.dependencies.changed?.();
    }
  }

  #clear(harness: string, failing: Failing, wake = false): void {
    if (failing.timer) clearTimeout(failing.timer);
    this.#failing.delete(harness);
    if (wake) this.dependencies.wake(harness, [...failing.items]);
    this.dependencies.changed?.();
  }
}

/** The one line the dashboard shows for a harness whose login fails. */
export function harnessLoginLine(login: { harness: string; since: string; waiting: number }): string {
  return `${login.harness} login failing since ${login.since}, ${login.waiting} ${login.waiting === 1 ? "item" : "items"} waiting`;
}
