// Waiting in tests: for a state that will be observable, never for a length of time. A wait has no
// budget of its own; Bun's per-test limit is the only bound, so a machine's speed cannot fail it.

import { jest, setSystemTime } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

// Taken when this module loads, so a test that fakes the timers can still wait.
const realSetTimeout = globalThis.setTimeout;
const turn = () => new Promise<void>((resolve) => { realSetTimeout(resolve, 5); });

/** Resolves once `condition` holds. It looks again every few milliseconds, for as long as it takes. */
export async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await condition())) await turn();
}

/** The processes this process has started and not yet reaped; one that was just spawned is listed at once. */
export function childPids(): number[] {
  return readdirSync("/proc/self/task")
    .flatMap((task) => readFileSync(`/proc/self/task/${task}/children`, "utf8").trim().split(/\s+/))
    .filter(Boolean)
    .map(Number);
}

/** Resolves after every promise reaction already queued has run. */
export const afterReactions = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/**
 * Moves the clock of a test that uses fake timers forward `step` ms at a time, a turn of the event loop apart,
 * until `done` holds; returns how far it moved. What the code under test does at a deadline happens when the
 * clock reaches it, so it cannot happen earlier than the distance the clock was moved, however slow the machine.
 */
export async function advanceUntil(done: (moved: number) => boolean | Promise<boolean>, step: number): Promise<number> {
  let moved = 0;
  await until(async () => {
    if (await done(moved)) return true;
    jest.advanceTimersByTime(step);
    moved += step;
    return false;
  });
  return moved;
}

/** Moves a test's fake timers forward `ms`, then lets everything that became runnable (promise reactions) run. */
export async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await afterReactions();
}

/** Whether a process has ended: gone, or ended and not yet reaped. */
export function processGone(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2] === "Z";
  } catch {
    return true;
  }
}

/** Moves a test's fake clock `step` ms at a time until `promise` has settled, then returns it: what waits on a deadline gets it from the clock. */
export async function settle<T>(promise: Promise<T>, step = 100): Promise<T> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  await advanceUntil(() => done, step);
  return promise;
}

/**
 * Runs `operation` with the system time frozen and the timers fake, so every deadline and pause in it belongs to the
 * test, and moves that clock `step` ms a turn of the event loop until the operation has settled; whatever it waits on
 * a deadline gets it from the clock. Both clocks are real again afterwards. Use it where the verdict does not depend on
 * how the clock moves (a service that is never ready fails at its limit however slowly the clock got there).
 */
export async function onControlledClock<T>(operation: () => Promise<T>, step = 50): Promise<T> {
  setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
  jest.useFakeTimers();
  try {
    return await settle(operation(), step);
  } finally {
    jest.useRealTimers();
    setSystemTime();
  }
}

/**
 * Records the delay of every timer set from now, passing each on to the timer functions that are installed (the test's fake ones);
 * `restore` puts those back, and a test must call it when it ends.
 */
export function recordTimerDelays(): { delays: number[]; restore: () => void } {
  const delays: number[] = [];
  const installed = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: () => void, ms?: number, ...rest: unknown[]) => {
    delays.push(ms ?? 0);
    return (installed as (...args: unknown[]) => unknown)(handler, ms, ...rest);
  }) as unknown as typeof setTimeout;
  return { delays, restore: () => { globalThis.setTimeout = installed; } };
}
