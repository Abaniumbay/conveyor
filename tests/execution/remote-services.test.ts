import { afterEach, describe, expect, jest, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, type TaskResult } from "../../src/tasks/contract";
import { scriptSpecSchema } from "../../src/worker/job-protocol";
import { NOTHING, OK, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";
import { advance, advanceUntil } from "../support/wait";
import { until } from "../support/worker-world";

setDefaultTimeout(60_000);
const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  setSystemTime();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
});

const world = (options?: RemoteWorldOptions) => remoteWorld(cleanups, options);
type World = Awaited<ReturnType<typeof world>>;
const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);
const resultOf = (result: TaskResult) => (result as Extract<TaskResult, { status: "pass" }>).output as ScriptContext["results"][string];

const service = (extra: Record<string, unknown> = {}) => ({
  image: { reference: "example.com/db:1" }, ports: [5432], environment: {}, readiness: { command: ["true"], interval: "1s", timeout: "5s" }, values: {}, ...extra,
});
/** A client of 127.0.0.1:<port> that prints what the service answers. */
const ask = (port: number) => `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}; cat <&3'`;
const flag = (call: string[], name: string) => call[call.indexOf(name) + 1];
const runsOf = async (w: World, prefix: string) => (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith(prefix)));

describe("services of a script step on a worker", () => {
  test("AC-1.1 a step that lists a service reaches it on 127.0.0.1 in its own pod", async () => {
    const w = await world({ services: { postgres: service() } });
    await w.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    const step = w.run(`cat > /dev/null; echo "reached=$(${ask(5432)})" > ${w.seen}/reach; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`, { settings: { services: ["postgres"] } });
    await until(() => existsSync(`${w.seen}/reach`));
    const [pod] = await w.podman.pods();
    const calls = await w.podman.calls();
    expect(calls.filter((call) => call[0] === "pod" && call[1] === "create")).toHaveLength(1);
    const [script] = await runsOf(w, "conveyor-script-");
    const [db] = await runsOf(w, "conveyor-service-");
    expect(flag(script!, "--pod")).toBe(pod!);
    expect(flag(db!, "--pod")).toBe(pod!);
    expect(await w.podman.members(pod!)).toHaveLength(2);
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await step).passed).toBe(true);
    expect(await readFile(`${w.seen}/reach`, "utf8")).toBe("reached=pong\n");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-1.5 a job's services are untrusted: a valid list parses, a job without one still does, and each malformed one is refused", () => {
    const base = { job: "a", key: "a", image: { reference: "example.com/app:1", pull: "missing" }, interpreter: [], script: { inside: "check.sh" }, files: [], environment: {}, httpsHosts: null, cache: null, resources: {}, graceMs: 1 };
    const valid = { name: "postgres", image: { reference: "example.com/db:1", pull: "missing" }, ports: [5432], environment: { A: "b" }, readiness: { command: ["pg_isready"], intervalMs: 1000, timeoutMs: 60000 }, resources: { memory: 1073741824, cpus: 1 }, values: { DATABASE_URL: "x" } };
    expect(scriptSpecSchema.safeParse({ ...base, services: [valid] }).success).toBe(true);
    const without = scriptSpecSchema.safeParse(base);
    expect(without.success && without.data.services).toEqual([]);
    const other = { ...valid, name: "mailpit", ports: [1025] };
    const bad = (change: Record<string, unknown>) => scriptSpecSchema.safeParse({ ...base, services: [{ ...valid, ...change }] }).success;
    const refused: Record<string, boolean> = {
      "an unknown key": bad({ extra: 1 }), "port 0": bad({ ports: [0] }), "port 65536": bad({ ports: [65536] }), "a fractional port": bad({ ports: [1.5] }), "a repeated port": bad({ ports: [80, 80] }),
      "an empty name": bad({ name: "" }), "a path as name": bad({ name: "../x" }), "a name with a space": bad({ name: "a b" }),
      "an option as image": bad({ image: { reference: "--privileged", pull: "missing" } }), "an image with whitespace": bad({ image: { reference: "a b", pull: "missing" } }),
      "an empty command": bad({ readiness: { ...valid.readiness, command: [] } }), "an empty word": bad({ readiness: { ...valid.readiness, command: ["a", ""] } }),
      "a zero interval": bad({ readiness: { ...valid.readiness, intervalMs: 0 } }), "a negative timeout": bad({ readiness: { ...valid.readiness, timeoutMs: -1 } }),
      "negative memory": bad({ resources: { memory: -1 } }),
      "an empty variable name": bad({ environment: { "": "x" } }), "a variable name with =": bad({ environment: { "A=B": "x" } }), "a non-string variable": bad({ environment: { A: 1 } }),
      "an empty value name": bad({ values: { "": "x" } }), "a value name with =": bad({ values: { "A=B": "x" } }), "a non-string value": bad({ values: { A: 1 } }),
      "a port of two services": scriptSpecSchema.safeParse({ ...base, services: [valid, { ...other, ports: [5432] }] }).success,
      "a repeated service": scriptSpecSchema.safeParse({ ...base, services: [valid, { ...other, name: "postgres" }] }).success,
    };
    expect(Object.entries(refused).filter(([, accepted]) => accepted)).toEqual([]);
    expect(scriptSpecSchema.safeParse({ ...base, services: [valid, other] }).success).toBe(true);
  });

  describe("readiness", () => {
    const exec = (call: string[]) => call[0] === "exec";
    const execs = async (w: World) => (await w.podman.calls()).filter(exec);
    /** Waits for checks to have run, however slow the machine. */
    const untilExecs = (w: World, enough: (calls: string[][]) => boolean) => until(async () => enough(await execs(w)));
    /** The pauses between two checks that were set since the clock was taken over: one per check that did not pass. */
    let pauses = 0;
    /** From here the test's timers keep the time: the readiness limits and pauses are reached only when the test moves its clock. */
    const controlClock = (intervalMs: number) => {
      setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
      jest.useFakeTimers();
      pauses = 0;
      const timers = globalThis.setTimeout;
      // Only what the readiness loop sets between two checks is counted: a pause of exactly the interval.
      globalThis.setTimeout = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
        if (ms === intervalMs) pauses += 1;
        return timers(handler, ms, ...args);
      }) as typeof setTimeout;
    };
    const named = (calls: string[][], name: string) => calls.filter((call) => call[1]!.endsWith(`-${name}`));
    /** Waits until the service's `count`th check was made and its pause is set: the next check waits for the clock. */
    const checked = async (w: World, name: string, count: number) => {
      await untilExecs(w, (calls) => named(calls, name).length >= count);
      await until(() => pauses >= count);
    };
    /** Moves the clock just short of the interval, then to it: no further check was made before, and one is after. */
    const nextInterval = async (w: World, name: string, count: number, intervalMs: number) => {
      await advance(intervalMs - 1);
      expect(named(await execs(w), name)).toHaveLength(count);
      await advance(1);
      await untilExecs(w, (calls) => named(calls, name).length >= count + 1);
    };
    /** Moves the clock until the step ended, and returns its result. */
    const finished = async <T>(step: Promise<T>): Promise<T> => {
      let done = false;
      void step.then(() => { done = true; }, () => { done = true; });
      await advanceUntil(() => done, STEP_MS);
      return step;
    };
    /** The clock moves in steps that are far shorter than an interval, once the checks have been timed. */
    const STEP_MS = 25;
    const gate = (seen: string, name: string, interval: string) => ({ command: ["sh", "-c", `test -e ${seen}/${name}`], interval, timeout: "20s" });
    const starting = (w: World) => `cat > /dev/null; echo started >> ${w.seen}/starts; ${OK}`;
    const using = { settings: { services: ["postgres"] } };

    /**
     * Runs a step whose setup fails, on the clock the test moves: every check is seen and its pause set before the clock
     * moves by one interval, and the step is still waiting one millisecond before its limit and fails at it.
     */
    const failingSetupOnControlledClock = async (w: World, name: string, intervalMs: number, limitMs: number, options: Parameters<World["run"]>[1]) => {
      controlClock(intervalMs);
      const step = failure(w.run(starting(w), options));
      let error: Error | undefined;
      void step.then((found) => { error = found; });
      const checks = limitMs / intervalMs;
      for (let count = 1; count < checks; count += 1) {
        await checked(w, name, count);
        await advance(intervalMs);
      }
      // The last check has only the interval left, so its own limit is a timer of that length as well: it and the last pause make two.
      await untilExecs(w, (calls) => named(calls, name).length >= checks);
      await until(() => pauses >= checks + 1);
      await advance(intervalMs - 1);
      expect(error).toBeUndefined();
      await advance(1);
      await until(() => error !== undefined);
      jest.useRealTimers();
      return { error: error!, checks };
    };
    const never = { image: { reference: "example.com/db:1" }, environment: { POSTGRES_PASSWORD: "pw-s3cret-1" }, values: { DATABASE_URL: "postgres://u:pw-s3cret-1@127.0.0.1:5432/db" }, readiness: { command: ["false"], interval: "200ms", timeout: "2s" } };

    test("AC-4.1 a check that does not pass in time is a setup failure that names the service, never starts the script and leaves nothing", async () => {
      const w = await world({ services: { postgres: service(never) } });
      // The limit is the service's own 2 s: the step was still waiting at 1999 ms and failed at 2000 ms.
      const { error } = await failingSetupOnControlledClock(w, "postgres", 200, 2_000, using);
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error.message).toContain("postgres");
      expect(error.message).toContain("was not ready");
      expect(error.message).not.toContain("pw-s3cret-1");
      expect(error.message).not.toContain("postgres://");
      expect(existsSync(`${w.seen}/starts`)).toBe(false);
      expect(await w.runs()).toEqual([]);
      expect((await w.podman.calls()).filter((call) => call[0] === "pod" && call[1] === "rm")).toHaveLength(1);
      expect(await w.leftovers()).toEqual(NOTHING);
      expect(w.executions()).toMatchObject([{ outcome: "failed" }]);
    });

    test("AC-4.4 a service the engine cannot start is a setup failure that names it, and leaves nothing", async () => {
      const w = await world({ services: { postgres: service() } });
      await w.podman.failing("run --pod service", { code: 125, message: "image not known" });
      const error = await failure(w.run(starting(w), using));
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error.message).toContain("postgres");
      expect(await w.runs()).toEqual([]);
      expect(await w.leftovers()).toEqual(NOTHING);
    });
  });

  describe("connection values", () => {
    const report = (w: World) => `cat > /dev/null; printenv DATABASE_URL > ${w.seen}/db; printenv MAIL_HOST > ${w.seen}/mail; true; printf '{"outcome":"success","summary":"ok"}'`;
    const services = { postgres: service({ values: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres" } }), mailpit: service({ image: { reference: "example.com/mail:1" }, ports: [1025], values: { MAIL_HOST: "127.0.0.1:1025" } }) };

    test("AC-5.2 a value never enters the engine's arguments", async () => {
      const w = await world({ services: { postgres: service({ values: { DATABASE_URL: "postgres://u:pw-s3cret-1@127.0.0.1:5432/db" } }) } });
      expect(resultOf(await w.run(report(w), { settings: { services: ["postgres"] } })).passed).toBe(true);
      expect(await readFile(`${w.seen}/db`, "utf8")).toContain("pw-s3cret-1");
      expect(JSON.stringify(await w.podman.calls())).not.toContain("pw-s3cret-1");
    });
  });

  describe("the compose-style file", () => {
    const declared = {
      postgres: service({ environment: { POSTGRES_PASSWORD: "pw-s3cret-1" }, values: { DATABASE_URL: "postgres://u:pw-s3cret-1@127.0.0.1:5432/db" } }),
      mailpit: service({ image: { reference: "example.com/mail:1" }, ports: [1025, 8025] }),
    };
    /** The files below the coordinator's artifacts that name the pod. */
    const filesOf = async (w: World, pod: string) => {
      const found: string[] = [];
      for (const entry of await readdir(w.config.settings.artifacts, { recursive: true, withFileTypes: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isFile() && (await readFile(file, "utf8")).includes(pod)) found.push(file);
      }
      return found;
    };
    const podsOf = async (w: World) => (await w.podman.calls()).filter((call) => call[0] === "pod" && call[1] === "create").map((call) => flag(call, "--name")!);
    const ran = async () => {
      const w = await world({ services: declared });
      const settings = { environment: { API_TOKEN: "tok-9f3" }, services: ["postgres", "mailpit"] };
      expect(resultOf(await w.run(OK, { settings })).passed).toBe(true);
      const [pod] = await podsOf(w);
      const [file] = await filesOf(w, pod!);
      return { w, pod: pod!, file: file!, files: await filesOf(w, pod!) };
    };
  });

  describe("what a job asks of a worker", () => {
    const GiB = (count: number) => ({ resources: { memory: `${count}GiB` } });
    const waiting = (w: World) => `cat > /dev/null; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
    const holding = async (declared: Record<string, unknown>, holder: Record<string, unknown>) => {
      const w = await world({ services: declared });
      const step = w.run(waiting(w), { settings: holder });
      await until(() => existsSync(`${w.seen}/starts`));
      return { w, step, release: () => writeFile(`${w.seen}/go`, "") };
    };
    const waits = (reason: string) => ({ status: "pending", message: `Waiting for a worker: no worker gives a job ${reason}`, unlimited: true });

    test("AC-7.1 a job that fits alone but not with its services waits, and starts nothing", async () => {
      const w = await world({ services: { postgres: service(GiB(4)) } });
      expect(await w.run(OK, { settings: { ...GiB(5), services: ["postgres"] } })).toMatchObject(waits("9216 MiB of memory"));
      expect((await w.podman.calls()).filter((call) => call[0] === "pod" && call[1] === "create")).toEqual([]);
      expect(w.store.workers().activeLeases()).toHaveLength(0);
      expect(resultOf(await w.run(OK, { settings: { ...GiB(5), services: [] } })).passed).toBe(true);
    });
  });
});
