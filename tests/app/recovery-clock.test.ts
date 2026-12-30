import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";

import { systemClock } from "../../src/app/clock";
import { recoveryWorld, type RecoveryWorld } from "../support/recovery-world";

const source = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
/** The text without comments and string literals, so only code is searched. */
const code = (text: string) => text
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
  .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`/g, '""');
const FORBIDDEN = [/\bDate\.now\s*\(/, /\bnew Date\s*\(/, /(?<![.\w])setTimeout\s*\(/, /(?<![.\w])clearTimeout\s*\(/];

const worlds: RecoveryWorld[] = [];
afterEach(async () => {
  jest.useRealTimers();
  setSystemTime();
  await Promise.all(worlds.splice(0).map((world) => world.close()));
});
async function make(...args: Parameters<typeof recoveryWorld>): Promise<RecoveryWorld> {
  const world = await recoveryWorld(...args);
  worlds.push(world);
  return world;
}
const messages = (w: RecoveryWorld) => w.store.listConversationMessages("item").map((message) => message.message);

describe("the recovery window takes its time from a clock", () => {
  test("AC-1.1 recovery.ts reads no clock and sets no timer itself", () => {
    const text = code(source("src/app/recovery.ts"));
    for (const pattern of FORBIDDEN) expect(text.match(pattern)).toBeNull();
    expect(source("src/app/recovery.ts")).toContain("Date.parse(");
  });

  test("AC-2.1 Steering.runRecovery reads no clock and sets no timer itself", () => {
    const text = source("src/app/steering.ts");
    const start = text.indexOf("async runRecovery(");
    const end = text.indexOf("\n  /** Whether the agent can run recovery", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const method = code(text.slice(start, end));
    // The run's own startedAt stays a store timestamp (new Date); only the window's time and timers move to the clock.
    for (const pattern of [FORBIDDEN[0]!, FORBIDDEN[2]!, FORBIDDEN[3]!]) expect(method.match(pattern)).toBeNull();
  });

  test("AC-3.1 the system clock reads the system time and sets real timers", () => {
    jest.useFakeTimers();
    setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    try {
      expect(systemClock.now()).toBe(Date.parse("2030-01-01T00:00:00.000Z"));
      const calls: string[] = [];
      systemClock.setTimeout(() => calls.push("kept"), 100);
      systemClock.clearTimeout(systemClock.setTimeout(() => calls.push("cleared"), 100));
      jest.advanceTimersByTime(99);
      expect(calls).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(calls).toEqual(["kept"]);
    } finally {
      jest.useRealTimers();
      setSystemTime();
    }
  });

  test("AC-3.2 a service with the default clock waits the backoff on a real timer and runs again", async () => {
    const w = await make({ backoff: 5 });
    w.seed("item", 1);
    w.setBody(async ({ index, call }) => {
      if (index === 0) throw new Error("harness exited 1");
      await call("operator.handOver", { itemId: "item", reason: "Needs the owner" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(2);
    expect(w.store.recoveryStop("stop-1")).toMatchObject({ status: "handed-over", runs: 2 });
  });

  test("AC-3.3 a service with the default clock interrupts a run still going at the window's end", async () => {
    const w = await make({ recovery: { windowMs: 100, fallbackAgent: "standby" } });
    w.seed("item", 1);
    w.setBody(async ({ agent }) => { if (agent === "primary") await new Promise<never>(() => {}); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs.map((run) => run.agent)).toEqual(["primary"]);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Operator unavailable");
  });
});

describe("the recovery tests do not depend on real time", () => {
  test("AC-14.1 stop-recovery.test.ts neither reads nor waits on the real clock to count runs or windows", () => {
    const text = source("tests/app/stop-recovery.test.ts");
    const withoutOrdering = text.replaceAll("setSystemTime(new Date(Date.now() + 5))", "");
    expect(withoutOrdering).not.toMatch(/\bDate\.now\s*\(/);
    for (const pattern of [/Bun\.sleep\s*\(/, /(?<![.\w])setTimeout\s*\(/, /performance\.now\s*\(/, /started\.push/, /toBeGreaterThanOrEqual\((35|25|55)\)/]) {
      expect(withoutOrdering).not.toMatch(pattern);
    }
    const start = text.indexOf('test("AC-53.1');
    const body = text.slice(start, text.indexOf("\n  test(", start + 1));
    expect(body).toContain("clock");
    expect(body).not.toContain("toBeGreaterThan(1)");
  });
});
