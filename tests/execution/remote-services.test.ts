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

  test("AC-9.1 the same step gets the same image, services and network rules on any worker", async () => {
    const w = await world({ services: { postgres: service() }, agentEgress: { httpsHosts: ["registry.example.com"] } });
    // Names that belong to a run, a pod or a machine: the rest of the engine's arguments must be the same.
    const normalised = (calls: string[][]) => calls
      .filter((call) => call[0] === "run" || (call[0] === "pod" && call[1] === "create"))
      .map((call) => call.map((argument) => argument.replaceAll(`${w.base}/second`, "<machine>").replaceAll(`${w.base}/worker`, "<machine>").replace(/conveyor-[a-z]+-[0-9a-f]+(-[0-9a-f]+)*/g, (name) => name.replace(/-[0-9a-f]+(-[0-9a-f]+)*$/, "-<id>")).replace(/conveyor\.owner=\S+/, "conveyor.owner=<worker>").replace(/\/(jobs|runs)\/[0-9a-f]+/g, "/$1/<id>")));
    const step = `cat > /dev/null; ${OK}`;
    expect(resultOf(await w.run(step, { settings: { services: ["postgres"] } })).passed).toBe(true);
    const first = normalised(await w.podman.calls());
    await w.replaceWorker();
    const before = (await w.podman.calls()).length;
    expect(resultOf(await w.run(step, { settings: { services: ["postgres"] } })).passed).toBe(true);
    const second = normalised((await w.podman.calls()).slice(before));
    expect(first.some((call) => call.includes("example.com/db:1"))).toBe(true);
    expect(first.some((call) => call.some((argument) => argument.startsWith("conveyor-net-") || argument.startsWith("container:conveyor-net-")))).toBe(true);
    expect(second).toEqual(first);
    expect(w.startedHere).toEqual([]);
  });

  test("AC-1.2 each list is the list of its most specific level, as a whole", async () => {
    const services = { postgres: service(), mailpit: service({ image: { reference: "example.com/mail:1" }, ports: [1025, 8025] }) };
    const reach = `cat > /dev/null; echo "db=$(${ask(5432)} 2>/dev/null) smtp=$(${ask(1025)} 2>/dev/null) web=$(${ask(8025)} 2>/dev/null)" > ${"${SEEN}"}/reach; ${OK}`;
    const answers = async (stage: string[], step: string[]) => {
      const w = await world({ services, stage: { services: stage } });
      await w.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
      await w.podman.serves("example.com/mail:1", { ports: [1025, 8025], reply: "mail" });
      const body = reach.replace("${SEEN}", w.seen);
      expect(resultOf(await w.run(body, { settings: { services: step } })).passed).toBe(true);
      const started = (await runsOf(w, "conveyor-service-")).map((call) => call.at(-1));
      expect(await w.leftovers()).toEqual(NOTHING);
      return { started, said: (await readFile(`${w.seen}/reach`, "utf8")).trim() };
    };
    expect(await answers(["postgres"], ["postgres", "mailpit"])).toEqual({ started: ["example.com/db:1", "example.com/mail:1"], said: "db=pong smtp=mail web=mail" });
    expect(await answers(["postgres"], ["mailpit"])).toEqual({ started: ["example.com/mail:1"], said: "db= smtp=mail web=mail" });
    expect(await answers(["postgres"], [])).toEqual({ started: [], said: "db= smtp= web=" });
  });

  test("AC-1.2 AC-6.1 a pod with services shares one network: the pod's own without a run network, the holder's with one", async () => {
    for (const egress of [false, true]) {
      const w = await world({ services: { postgres: service() }, ...(egress ? { deepWorker: true, agentEgress: { httpsHosts: ["registry.example.com"] } } : {}) });
      await w.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
      expect(resultOf(await w.run(OK, { settings: { services: ["postgres"] } })).passed).toBe(true);
      const calls = await w.podman.calls();
      const [create] = calls.filter((call) => call[0] === "pod" && call[1] === "create");
      const members = [...await runsOf(w, "conveyor-script-"), ...await runsOf(w, "conveyor-service-")];
      expect(members).toHaveLength(2);
      // Podman 4 refuses a user namespace on a container of a pod: the pod has it, whether it shares its network or not.
      expect(create!.filter((argument) => argument === "--userns=keep-id")).toHaveLength(1);
      const pod = create![create!.indexOf("--name") + 1]!;
      for (const call of members) {
        expect(call.some((argument) => argument.startsWith("--userns"))).toBe(false);
        expect(flag(call, "--pod")).toBe(pod);
      }
      const networks = members.map((call) => (call.includes("--network") ? flag(call, "--network") : undefined));
      if (egress) {
        const holder = (await runsOf(w, "conveyor-net-"))[0]!;
        expect(create!.slice(create!.indexOf("--share"))).toEqual(["--share", "none"]);
        // The holder is a member of the pod: Podman 4.9 lets a member only join the network of a container of its own pod.
        expect(flag(holder, "--pod")).toBe(pod);
        expect(flag(holder, "--network")).toBe("none");
        expect(holder.some((argument) => argument.startsWith("--userns"))).toBe(false);
        expect(calls.findIndex((call) => call[0] === "pod" && call[1] === "create")).toBeLessThan(calls.findIndex((call) => call[0] === "run" && call.includes(flag(holder, "--name")!)));
        expect(networks).toEqual([`container:${flag(holder, "--name")}`, `container:${flag(holder, "--name")}`]);
      } else {
        expect(create!.slice(create!.indexOf("--share"))).toEqual(["--share", "net", "--network", "none"]);
        expect(networks).toEqual([undefined, undefined]);
        // The pod's own network carries the service: no holder started for it.
        expect(await runsOf(w, "conveyor-net-")).toEqual([]);
      }
      for (const call of calls.filter((entry) => entry[0] === "run")) {
        for (const forbidden of ["--publish", "-p", "--privileged"]) expect(call).not.toContain(forbidden);
        expect(call.join(" ")).not.toContain("--network host");
      }
      expect(await w.leftovers()).toEqual(NOTHING);
    }
  });

  test("AC-1.4 a service's environment reaches its container, never the engine's arguments, and its image is pulled as asked", async () => {
    for (const pull of ["always", "missing"] as const) {
      const w = await world({ services: { postgres: service({ image: { reference: "example.com/db:1", pull }, environment: { POSTGRES_PASSWORD: "pw-s3cret-1" } }) } });
      await w.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
      expect(resultOf(await w.run(OK, { settings: { services: ["postgres"] } })).passed).toBe(true);
      expect((await w.podman.services()).map(({ image, environment }) => [image, environment.POSTGRES_PASSWORD])).toEqual([["example.com/db:1", "pw-s3cret-1"]]);
      const calls = await w.podman.calls();
      expect(JSON.stringify(calls)).not.toContain("pw-s3cret-1");
      const pulled = calls.findIndex((call) => call[0] === "pull" && call.at(-1) === "example.com/db:1");
      const started = calls.findIndex((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-service-")));
      if (pull === "always") expect(pulled).toBeGreaterThanOrEqual(0);
      else expect(pulled).toBe(-1);
      if (pull === "always") expect(pulled).toBeLessThan(started);
    }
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

  test("AC-1.6 a step that lists no service starts none, though the repository declares one", async () => {
    const w = await world({ services: { postgres: service() } });
    const step = w.run(`cat > /dev/null; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`);
    await until(() => existsSync(`${w.seen}/starts`));
    const [script] = await w.runs();
    const [pod] = await w.podman.pods();
    expect(await w.podman.members(pod!)).toEqual([flag(script!, "--name")!]);
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await step).passed).toBe(true);
    const calls = await w.podman.calls();
    expect(calls.filter((call) => call[0] === "run")).toHaveLength(1);
    expect(calls.filter((call) => call[0] === "exec")).toEqual([]);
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

    test("AC-3.1 the container starts only after the service's check passed, which is retried at each interval until then", async () => {
      const w = await world({ services: ({ seen }) => ({ postgres: service({ readiness: gate(seen, "ready", "100ms") }) }) });
      controlClock(100);
      const step = w.run(starting(w), using);
      // Each re-check is made when the clock reaches its interval, not before and not later: the script is still held back.
      await checked(w, "postgres", 1);
      await nextInterval(w, "postgres", 1, 100);
      await checked(w, "postgres", 2);
      await nextInterval(w, "postgres", 2, 100);
      await checked(w, "postgres", 3);
      expect(await execs(w)).toHaveLength(3);
      expect(await runsOf(w, "conveyor-service-")).toHaveLength(1);
      expect(await w.runs()).toEqual([]);
      expect(existsSync(`${w.seen}/starts`)).toBe(false);
      await writeFile(`${w.seen}/ready`, "");
      await advance(100);
      expect(resultOf(await finished(step)).passed).toBe(true);
      const calls = await w.podman.calls();
      const script = calls.findIndex((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-script-")));
      expect(calls.findLastIndex(exec)).toBeLessThan(script);
      expect(existsSync(`${w.seen}/starts`)).toBe(true);
    });

    test("AC-3.2 every service's check must pass: the slowest one gates the start", async () => {
      const w = await world({ services: ({ seen }) => ({ postgres: service(), mailpit: service({ image: { reference: "example.com/mail:1" }, ports: [1025], readiness: gate(seen, "mail-ready", "100ms") }) }) });
      controlClock(100);
      const step = w.run(starting(w), { settings: { services: ["postgres", "mailpit"] } });
      // The fast service passed at once; the slow one is asked again only at its interval, and the script is still held back.
      await checked(w, "mailpit", 1);
      expect(named(await execs(w), "postgres")).toHaveLength(1);
      await nextInterval(w, "mailpit", 1, 100);
      await checked(w, "mailpit", 2);
      expect(await w.runs()).toEqual([]);
      expect(existsSync(`${w.seen}/starts`)).toBe(false);
      await writeFile(`${w.seen}/mail-ready`, "");
      await advance(100);
      expect(resultOf(await finished(step)).passed).toBe(true);
      const calls = await w.podman.calls();
      const script = calls.findIndex((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-script-")));
      for (const name of ["postgres", "mailpit"]) expect(calls.findLastIndex((call) => exec(call) && call[1]!.endsWith(`-${name}`))).toBeLessThan(script);
    });

    test("AC-4.6 each service's limit counts from its own check, not from the first service's", async () => {
      const slow = (seen: string) => gate(seen, "db-ready", "100ms");
      const w = await world({ services: ({ seen }) => ({ postgres: service({ readiness: slow(seen) }), mailpit: service({ image: { reference: "example.com/mail:1" }, ports: [1025], readiness: { command: ["true"], interval: "100ms", timeout: "2s" } }) }) });
      controlClock(100);
      const step = w.run(starting(w), { settings: { services: ["postgres", "mailpit"] } });
      // Postgres stays unready for 3 s of the test's clock, which is longer than mailpit's whole limit; each of its checks is seen before the clock moves on.
      for (let count = 1; count <= 30; count += 1) {
        await checked(w, "postgres", count);
        await advance(100);
      }
      await checked(w, "postgres", 31);
      expect((await execs(w)).every((call) => call[1]!.endsWith("-postgres"))).toBe(true);
      await writeFile(`${w.seen}/db-ready`, "");
      await advance(100);
      expect(resultOf(await finished(step)).passed).toBe(true);
      // Mailpit's own check ran once, after postgres passed, and its limit had not run out at its start.
      expect(named(await execs(w), "mailpit")).toHaveLength(1);
      expect(existsSync(`${w.seen}/starts`)).toBe(true);
    });

    test("AC-3.4 a step interrupted between two checks never starts its container and leaves nothing", async () => {
      const w = await world({ services: { postgres: service({ readiness: { command: ["false"], interval: "100ms", timeout: "60s" } }) } });
      controlClock(100);
      const stop = new AbortController();
      const step = failure(w.run(starting(w), { ...using, signal: stop.signal }));
      // The first check did not pass and the pause before the next one is set: the clock never moves, so the run is interrupted in that pause.
      await checked(w, "postgres", 1);
      stop.abort();
      expect((await step).message).toContain("interrupted");
      jest.useRealTimers();
      await until(() => w.store.workers().activeLeases().length === 0);
      expect(existsSync(`${w.seen}/starts`)).toBe(false);
      expect(await w.runs()).toEqual([]);
      expect(await w.leftovers()).toEqual(NOTHING);
    });

    test("AC-3.4 a check that hangs does not hold an interrupted run, and leaves nothing", async () => {
      // The check ends only when the test says so: the run's interruption does not wait for it.
      const w = await world({ services: ({ seen }) => ({ postgres: service({ readiness: { command: ["sh", "-c", `echo reached >> ${seen}/checking; while [ ! -e ${seen}/check-release ]; do sleep 0.05; done`], interval: "1s", timeout: "60s" } }) }) });
      cleanups.push(() => writeFile(`${w.seen}/check-release`, ""));
      // The check's own limit is on the test's clock, which does not move: only the interruption can end the step.
      controlClock(1000);
      const stop = new AbortController();
      const step = failure(w.run(starting(w), { ...using, signal: stop.signal }));
      // The check command itself reported that it runs and waits for its release.
      await until(() => existsSync(`${w.seen}/checking`));
      stop.abort();
      expect((await step).message).toContain("interrupted");
      expect(existsSync(`${w.seen}/check-release`)).toBe(false);
      jest.useRealTimers();
      await until(() => w.store.workers().activeLeases().length === 0);
      expect(existsSync(`${w.seen}/starts`)).toBe(false);
      expect(await w.runs()).toEqual([]);
      expect(await w.leftovers()).toEqual(NOTHING);
    });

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

    test("AC-4.2 the message names the service that failed, not a healthy one", async () => {
      const w = await world({ services: { postgres: service(), mailpit: service({ ...never, image: { reference: "example.com/mail:1" }, ports: [1025] }) } });
      const { error } = await failingSetupOnControlledClock(w, "mailpit", 200, 2_000, { settings: { services: ["postgres", "mailpit"] } });
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error.message).toContain("mailpit");
      expect(error.message).not.toContain("postgres");
      expect(await w.leftovers()).toEqual(NOTHING);
    });

    test("AC-4.3 the limit is the service's own timeout, and the check is tried again at its interval until then", async () => {
      const w = await world({ services: { postgres: service({ ...never, readiness: { command: ["false"], interval: "250ms", timeout: "2s" } }) } });
      const { checks } = await failingSetupOnControlledClock(w, "postgres", 250, 2_000, using);
      // The first check and one more at each interval before the limit: eight in all.
      expect(checks).toBe(8);
      expect(await execs(w)).toHaveLength(8);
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

    test("AC-5.1 each value is set under its declared name, for a step that lists the service and for no other", async () => {
      const listed = await world({ services });
      expect(resultOf(await listed.run(report(listed), { settings: { services: ["postgres", "mailpit"] } })).passed).toBe(true);
      expect(await readFile(`${listed.seen}/db`, "utf8")).toBe("postgres://postgres:test@127.0.0.1:5432/postgres\n");
      expect(await readFile(`${listed.seen}/mail`, "utf8")).toBe("127.0.0.1:1025\n");
      const plain = await world({ services });
      await plain.run(report(plain), { settings: { services: [] } });
      expect([await readFile(`${plain.seen}/db`, "utf8"), await readFile(`${plain.seen}/mail`, "utf8")]).toEqual(["", ""]);
    });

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

    test("AC-6.1 it names the pod and, for the run's container and each service, the image, ports and variable names", async () => {
      const { pod, file, files, w } = await ran();
      expect(files).toHaveLength(1);
      const document = parse(await readFile(file, "utf8")) as { name: string; services: Record<string, { image: string; ports?: (string | number)[]; environment?: string[] | Record<string, unknown> }> };
      const names = (entry: { environment?: string[] | Record<string, unknown> }) => (Array.isArray(entry.environment) ? entry.environment : Object.keys(entry.environment ?? {}));
      expect(document.name).toBe(pod);
      const { postgres, mailpit, ...others } = document.services;
      expect(postgres!.image).toBe("example.com/db:1");
      expect(postgres!.ports!.map(Number)).toEqual([5432]);
      expect(names(postgres!)).toContain("POSTGRES_PASSWORD");
      expect(mailpit!.image).toBe("example.com/mail:1");
      expect(mailpit!.ports!.map(Number)).toEqual([1025, 8025]);
      expect(names(mailpit!)).toEqual([]);
      const [run, ...rest] = Object.values(others);
      expect(rest).toEqual([]);
      expect(run!.image).toBe("example.com/app:1");
      expect(names(run!)).toContain("API_TOKEN");
      expect(names(run!)).toContain("DATABASE_URL");
      // The next attempt has a pod and a file of its own.
      expect(resultOf(await w.run(OK, { key: "key-2", settings: { services: ["postgres"] } })).passed).toBe(true);
      const second = (await podsOf(w)).find((name) => name !== pod)!;
      expect(await filesOf(w, second)).toHaveLength(1);
      expect(await filesOf(w, pod)).toHaveLength(1);
    });

    test("AC-6.2 it holds no environment value and no connection value", async () => {
      const { file } = await ran();
      const text = await readFile(file, "utf8");
      for (const value of ["pw-s3cret-1", "tok-9f3", "postgres://", "127.0.0.1"]) expect(text).not.toContain(value);
      expect(text).not.toMatch(/\w=\S/);
      for (const name of ["POSTGRES_PASSWORD", "API_TOKEN", "DATABASE_URL"]) expect(text).toContain(name);
    });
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

    test("AC-7.2 a running job holds its services' memory, not only the step's", async () => {
      const { w, step, release } = await holding({ postgres: service(GiB(2)) }, { ...GiB(3), services: ["postgres"] });
      const asked = { key: "key-2", settings: GiB(4) };
      expect(await w.run(OK, asked)).toMatchObject(waits("4096 MiB of memory"));
      expect(await w.runs()).toHaveLength(1);
      await release();
      expect(resultOf(await step).passed).toBe(true);
      await until(() => w.store.workers().activeLeases().length === 0);
      expect(resultOf(await w.run(OK, asked)).passed).toBe(true);
    });

    test("AC-7.3 services add up, a step with no memory still asks for theirs, and a service without resources adds nothing", async () => {
      const declared = { s1: service({ ...GiB(2), image: { reference: "example.com/s1:1" }, ports: [] }), s2: service({ ...GiB(3), image: { reference: "example.com/s2:1" }, ports: [] }), s3: service({ image: { reference: "example.com/s3:1" }, ports: [] }) };
      const three = await holding(declared, GiB(3));
      expect(await three.w.run(OK, { key: "key-2", settings: { ...GiB(1), services: ["s1", "s2", "s3"] } })).toMatchObject(waits("6144 MiB of memory"));
      expect(await three.w.run(OK, { key: "key-3", settings: { ...GiB(1), services: ["s1", "s2"] } })).toMatchObject(waits("6144 MiB of memory"));
      expect(resultOf(await three.w.run(OK, { key: "key-4", settings: { services: ["s1", "s2"] } })).passed).toBe(true);
      await three.release();
      await three.step;
      const four = await holding(declared, GiB(4));
      expect(await four.w.run(OK, { key: "key-2", settings: { services: ["s1", "s2"] } })).toMatchObject(waits("5120 MiB of memory"));
      await four.release();
      await four.step;
      const alone = await world({ services: declared });
      expect(resultOf(await alone.run(OK, { settings: { ...GiB(4), services: ["s2", "s3"] } })).passed).toBe(true);
    });

    test("AC-7.4 the CPUs of services are counted beside the memory", async () => {
      const { w, step, release } = await holding({ postgres: service({ resources: { cpus: 2 } }) }, { resources: { cpus: 1 }, services: ["postgres"] });
      expect(await w.run(OK, { key: "key-2", settings: { resources: { cpus: 2 } } })).toMatchObject({ status: "pending", message: "Waiting for a worker: no worker gives a job 2 CPUs" });
      await release();
      await step;
      await until(() => w.store.workers().activeLeases().length === 0);
      expect(resultOf(await w.run(OK, { key: "key-2", settings: { resources: { cpus: 2 } } })).passed).toBe(true);
    });

    test("AC-7.5 each container still gets its own limits, not the sum", async () => {
      const w = await world({ services: { postgres: service({ resources: { memory: "1GiB", cpus: 1 } }), mailpit: service({ image: { reference: "example.com/mail:1" }, ports: [1025] }) } });
      expect(resultOf(await w.run(OK, { settings: { resources: { memory: "2GiB", cpus: 1.5 }, services: ["postgres", "mailpit"] } })).passed).toBe(true);
      const limits = (call: string[]) => ["--memory", "--memory-swap", "--cpus"].map((name) => (call.includes(name) ? flag(call, name) : undefined));
      expect((await w.runs()).map(limits)).toEqual([["2147483648b", "2147483648b", "1.5"]]);
      const [postgres, mailpit] = await runsOf(w, "conveyor-service-");
      expect(limits(postgres!)).toEqual(["1073741824b", "1073741824b", "1"]);
      expect(limits(mailpit!)).toEqual([undefined, undefined, undefined]);
    });
  });
});
