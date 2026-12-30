// A clock a test moves itself: its time changes only when the test advances it, and every timer it was given is
// recorded, so a test decides and asserts how many waits happened and how long each was, never by real time.

import type { Clock } from "../../src/app/clock";
import { until } from "./wait";

export interface ControlledTimer { readonly delay: number; readonly at: number; state: "pending" | "fired" | "cancelled" }

export class ControlledClock implements Clock {
  #now: number;
  readonly #callbacks = new Map<ControlledTimer, () => void>();
  /** Every timer ever given to the clock, in the order it was given. */
  readonly log: ControlledTimer[] = [];

  constructor(start: number) { this.#now = start; }

  now(): number { return this.#now; }

  setTimeout(callback: () => void, delayMs: number): ControlledTimer {
    const timer: ControlledTimer = { delay: delayMs, at: this.#now + delayMs, state: "pending" };
    this.log.push(timer);
    this.#callbacks.set(timer, callback);
    return timer;
  }

  clearTimeout(handle: unknown): void {
    const timer = handle as ControlledTimer;
    if (timer.state === "pending") timer.state = "cancelled";
    this.#callbacks.delete(timer);
  }

  get pending(): ControlledTimer[] { return this.log.filter((timer) => timer.state === "pending"); }
  /** The delays of the timers that fired, in order. */
  get fired(): number[] { return this.log.filter((timer) => timer.state === "fired").map((timer) => timer.delay); }

  /** Moves the time forward `ms`, firing the timers that fall due on the way, earliest first. */
  advance(ms: number): void {
    const target = this.#now + ms;
    for (;;) {
      const due = this.pending.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.#now = Math.max(this.#now, due.at);
      due.state = "fired";
      const callback = this.#callbacks.get(due);
      this.#callbacks.delete(due);
      callback?.();
    }
    this.#now = target;
  }

  /** Moves the time forward `ms` without firing anything. */
  jump(ms: number): void { this.#now += ms; }

  /**
   * Fires the recovery's backoff waits one by one until `done` holds. A run schedules its own interruption timer
   * first and cancels it when it ends, so a pending timer that was given after an even number of earlier ones, and
   * is the only one pending, is a backoff wait: the clock is moved only to a wait, never to a running run's timer.
   */
  async driveBackoffs(done: () => boolean): Promise<void> {
    const backoff = () => this.pending.length === 1 && this.log.length % 2 === 0 ? this.pending[0] : undefined;
    for (;;) {
      await until(() => done() || backoff() !== undefined);
      if (done()) return;
      const wait = backoff()!;
      this.advance(wait.at - this.#now);
    }
  }
}
