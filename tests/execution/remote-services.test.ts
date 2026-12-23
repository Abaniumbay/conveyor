import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, type TaskResult } from "../../src/tasks/contract";
import { scriptSpecSchema } from "../../src/worker/job-protocol";
import { NOTHING, OK, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";
import { until } from "../support/worker-world";

setDefaultTimeout(60_000);
const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
});

const world = (options?: RemoteWorldOptions) => remoteWorld(cleanups, options);
type World = Awaited<ReturnType<typeof world>>;
const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);
const resultOf = (result: TaskResult) => (result as Extract<TaskResult, { status: "pass" }>).output as ScriptContext["results"][string];

const service = (extra: Record<string, unknown> = {}) => ({
  image: { reference: "example.com/db:1" }, ports: [5432], environment: {}, readiness: { command: ["true"], interval: "100ms", timeout: "5s" }, values: {}, ...extra,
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

  test("AC-1.3 a pod with services shares one network: the pod's own without a run network, the holder's with one", async () => {
    for (const egress of [false, true]) {
      const w = await world({ services: { postgres: service() }, ...(egress ? { deepWorker: true, agentEgress: { httpsHosts: ["registry.example.com"] } } : {}) });
      await w.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
      expect(resultOf(await w.run(OK, { settings: { services: ["postgres"] } })).passed).toBe(true);
      const calls = await w.podman.calls();
      const [create] = calls.filter((call) => call[0] === "pod" && call[1] === "create");
      const members = [...await runsOf(w, "conveyor-script-"), ...await runsOf(w, "conveyor-service-")];
      expect(members).toHaveLength(2);
      const networks = members.map((call) => (call.includes("--network") ? flag(call, "--network") : undefined));
      if (egress) {
        const holder = (await runsOf(w, "conveyor-net-"))[0]!;
        expect(create).toContain("none");
        expect(networks).toEqual([`container:${flag(holder, "--name")}`, `container:${flag(holder, "--name")}`]);
      } else {
        expect(create!.slice(create!.indexOf("--share"))).toEqual(["--share", "net", "--network", "none"]);
        expect(networks).toEqual([undefined, undefined]);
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
});
