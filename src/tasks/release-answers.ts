// What the release tool keeps in memory: upstream answers for an hour, and how many lookups each run
// made. Task dependencies are rebuilt for every tool call, so both belong to the store's record of
// lookups: every item and run of one service shares them, and another service or test has its own.
// A restart loses them, which costs one more upstream request per source.

import type { ReleaseLookups, ReleaseVersion } from "../db/release-lookups";

/** How many `release.latest` calls one run may make, whether or not they are answered from memory. */
export const RUN_LOOKUP_LIMIT = 30;

const FRESH_MS = 60 * 60_000;
const MAX_ANSWERS = 500;
/** Far more than can run at once: a run is forgotten only when this many others looked something up since its last call. */
const MAX_RUNS = 1_000;

export interface ReleaseAnswer {
  versions: ReleaseVersion[];
  /** When the upstream answered. */
  fetchedAt: string;
}

/** Sets `key` as the newest entry and drops the oldest ones above `limit`. */
function remember<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= limit) break;
    map.delete(oldest);
  }
}

export class ReleaseAnswers {
  readonly #answers = new Map<string, ReleaseAnswer>();
  /** Upstream requests under way: an identical lookup waits for the same answer instead of asking again. */
  readonly #asking = new Map<string, Promise<ReleaseAnswer>>();
  readonly #calls = new Map<string, number>();

  /** Counts one call of a run; false when the run has already made all the calls it may. */
  admit(runId: string): boolean {
    const calls = this.#calls.get(runId) ?? 0;
    remember(this.#calls, runId, Math.min(calls + 1, RUN_LOOKUP_LIMIT), MAX_RUNS);
    return calls < RUN_LOOKUP_LIMIT;
  }

  /**
   * The answer known for `key` when it is at most an hour old, or else a new one from `ask`. A
   * failure of `ask` is thrown to everyone waiting for it and never kept; nor is an old answer
   * returned in its place.
   */
  async get(key: string, clock: () => Date, ask: () => Promise<ReleaseVersion[]>): Promise<ReleaseAnswer & { reused: boolean }> {
    const known = this.#answers.get(key);
    if (known) {
      const age = clock().getTime() - Date.parse(known.fetchedAt);
      // A negative age means the clock was set back, so the answer's real age is unknown.
      if (age >= 0 && age <= FRESH_MS) return { ...known, reused: true };
    }
    const asking = this.#asking.get(key);
    if (asking) return { ...await asking, reused: true };
    const request = this.#ask(key, clock, ask);
    this.#asking.set(key, request);
    try {
      return { ...await request, reused: false };
    } finally {
      this.#asking.delete(key);
    }
  }

  async #ask(key: string, clock: () => Date, ask: () => Promise<ReleaseVersion[]>): Promise<ReleaseAnswer> {
    const versions = await ask();
    const answer = { versions, fetchedAt: clock().toISOString() };
    remember(this.#answers, key, answer, MAX_ANSWERS);
    return answer;
  }
}

const answersOf = new WeakMap<ReleaseLookups, ReleaseAnswers>();

/** The answers and run counts that belong to a store's lookups. */
export function releaseAnswers(lookups: ReleaseLookups): ReleaseAnswers {
  let answers = answersOf.get(lookups);
  if (!answers) {
    answers = new ReleaseAnswers();
    answersOf.set(lookups, answers);
  }
  return answers;
}
