import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { removeContainer } from "../../src/isolation/container-launch";
import { NoWorkerError } from "../../src/execution/types";
import { ConsoleSink, log, type LogRecord } from "../../src/log/logger";
import { joinCoordinator, STOP_BUDGET_MS, STOP_LOG_PACE_MS, STOP_RETRY_MS, WorkerRefusedError, type WorkerClientOptions } from "../../src/worker/client";
import { newEnrollmentToken, newWorkerKey, signProof } from "../../src/worker/identity";
import { coordinatorMessageSchema, coordinatorUrl, parseControl, REFUSALS, WORKER_PATH, WORKER_PROTOCOL_VERSION, WorkerProtocolError, workerMessageSchema } from "../../src/worker/protocol";
import type { MachineSettings } from "../../src/worker/selection";
import { fakeEngines } from "../support/fake-container-engine";
import { advance, advanceUntil, afterReactions } from "../support/wait";
import { jobRequest, until, WORKER_FACTS as FACTS, workerWorld } from "../support/worker-world";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const world = (options?: Parameters<typeof workerWorld>[1]) => workerWorld(cleanups, options);

describe("joining", () => {
  test("a token registers a key once; using it again fails", async () => {
    const w = await world();
    const token = w.enroll();
    const identity = await joinCoordinator(w.url, token);
    expect(w.store.workers().list()).toEqual([expect.objectContaining({ id: identity.workerId, name: "pi", publicKey: identity.publicKey, presence: "lost", facts: null })]);
    await expect(joinCoordinator(w.url, token)).rejects.toMatchObject({ code: "token" });
    expect(w.store.workers().list()).toHaveLength(1);
  });

  test("an expired or unknown token fails", async () => {
    const w = await world();
    await expect(joinCoordinator(w.url, w.enroll("late", -1))).rejects.toBeInstanceOf(WorkerRefusedError);
    await expect(joinCoordinator(w.url, newEnrollmentToken())).rejects.toBeInstanceOf(WorkerRefusedError);
    expect(w.store.workers().list()).toEqual([]);
  });

  test("the coordinator stores neither the token nor the private key", async () => {
    const w = await world();
    const token = w.enroll();
    const identity = await joinCoordinator(w.url, token);
    const copy = path.join(await mkdtemp(path.join(tmpdir(), "conveyor-worker-db-")), "copy.sqlite");
    cleanups.push(() => rm(path.dirname(copy), { recursive: true, force: true }));
    w.store.backupTo(copy);
    const stored = Buffer.from(await Bun.file(copy).arrayBuffer());
    expect(stored.includes(identity.publicKey)).toBe(true);
    expect(stored.includes(token)).toBe(false);
    expect(stored.includes(identity.privateKey.split("\n")[1]!)).toBe(false);
  });

  test("the address must be encrypted unless it is this machine", () => {
    expect(coordinatorUrl("wss://workers.example.com/worker")).toBe("wss://workers.example.com/worker");
    expect(coordinatorUrl("ws://127.0.0.1:1/worker")).toBe("ws://127.0.0.1:1/worker");
    for (const address of ["ws://workers.example.com/worker", "http://127.0.0.1/worker", "https://workers.example.com"]) expect(() => coordinatorUrl(address)).toThrow("wss://");
  });
});

describe("connecting", () => {
  test("a joined worker connects with what it says about itself, and drains", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const { client } = w.start(identity);
    await until(() => w.presence(identity.workerId) === "connected");
    expect(w.store.workers().get(identity.workerId)!.facts).toEqual(FACTS);
    expect(w.coordinator.accepts(identity.workerId)).toBe(true);
    client.drain();
    await until(() => w.presence(identity.workerId) === "draining");
    expect(w.coordinator.accepts(identity.workerId)).toBe(false);
    expect(w.coordinator.grant(identity.workerId, "job-1")).toBeNull();
  });

  test("a drained worker is idle once its jobs ended, also the one that had not reached it yet", async () => {
    const w = await world({ heartbeatMs: 100 });
    const identity = await joinCoordinator(w.url, w.enroll());
    const { client, connected, stop } = w.start(identity);
    await connected();
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    client.drain();
    let idle = false;
    const waiting = client.idle(stop.signal).then(() => { idle = true; });
    await until(() => w.presence(identity.workerId) === "draining");
    await afterReactions();
    expect(idle).toBe(false);
    client.hold(lease.id, () => undefined);
    client.release(lease.id);
    await waiting;
    expect(w.store.workers().activeLeases()).toEqual([]);

    const interrupted = new AbortController();
    const given = client.idle(interrupted.signal);
    interrupted.abort();
    await expect(Promise.all([given, client.idle(interrupted.signal)])).rejects.toThrow();
  });

  test("AC-5.5 at each connection a worker learns the coordinator's release and the configured repositories, with or without a machine entry", async () => {
    const configured = ["repo", "other"];
    const w = await world({ machines: {}, repositories: () => configured, version: "2.0.0" });
    const identity = await joinCoordinator(w.url, w.enroll());
    const told: unknown[] = [];
    w.start(identity, { onVersion: (version) => told.push(version), onConnected: ({ repositories }) => told.push(repositories) });
    await until(() => told.length === 2);
    expect(told).toEqual([["repo", "other"], "2.0.0"]);
    configured.splice(1);
    w.cut();
    await until(() => w.presence(identity.workerId) === "lost");
    w.restore();
    await until(() => told.length === 4);
    expect(told.slice(2)).toEqual([["repo"], "2.0.0"]);
  });

  test("a worker's warnings and errors are in the coordinator's log, also those from before it connected, but no flood of them", async () => {
    const w = await world();
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write: (record) => records.push(record) }] });
    cleanups.push(() => log.configure({ sinks: [new ConsoleSink()] }));
    const identity = await joinCoordinator(w.url, w.enroll());
    w.cut();
    const { client, connected } = w.start(identity);
    const line = { level: "error" as const, at: "2026-01-02T03:04:05.000Z", message: "The disk is full", details: '{"folder":"runs"}' };
    client.report(line);
    client.report(line);
    w.restore();
    await connected();
    const lines = () => records.filter(({ worker, message }) => worker === "pi" && message.startsWith("On a worker: "));
    await until(() => lines().length > 0);
    expect(lines()).toEqual([expect.objectContaining({ level: "error", message: "On a worker: The disk is full", worker: "pi", at: line.at, details: line.details })]);
    for (let index = 0; index < 100; index += 1) client.report({ ...line, details: String(index) });
    await until(() => records.some(({ message }) => message.startsWith("A worker logs too much")));
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    client.hold(lease.id, () => undefined);
    client.release(lease.id);
    // The release came after every line.
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(lines()).toHaveLength(60);
    expect(records.filter(({ message }) => message.startsWith("A worker logs too much"))).toHaveLength(1);
  });

  test("a worker with another key cannot connect", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    await expect(w.start({ ...identity, ...newWorkerKey() }).ended).rejects.toMatchObject({ code: "identity" });
    await expect(w.start({ ...identity, workerId: "someone-else" }).ended).rejects.toMatchObject({ code: "identity" });
    expect(w.presence(identity.workerId)).toBe("lost");
  });

  test("revoking ends the connection at once, stops its jobs, and it cannot connect again", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const { client, ended } = w.start(identity);
    await until(() => w.presence(identity.workerId) === "connected");
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    let stopped = false;
    client.hold(lease.id, () => { stopped = true; });
    expect(w.coordinator.revoke(identity.workerId)).toBe(true);
    await expect(ended).rejects.toMatchObject({ code: "revoked" });
    expect(stopped).toBe(true);
    expect(w.presence(identity.workerId)).toBe("lost");
    // It might be ignoring the order to stop, so its job stays taken until the lease has run out.
    expect(w.store.workers().activeLeases()).toHaveLength(1);
    await expect(w.start(identity).ended).rejects.toMatchObject({ code: "revoked" });
    expect(w.coordinator.revoke(identity.workerId)).toBe(false);
  });

  test("another protocol version is refused with what to upgrade", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    await expect(w.start(identity, { facts: { ...FACTS, protocol: WORKER_PROTOCOL_VERSION + 1 } }).ended).rejects.toMatchObject({ code: "protocol", message: expect.stringContaining("upgrade Conveyor on the coordinator") });
  });

  test("the machine identity is an optional fact: with it and without it a worker connects, and a malformed one is a protocol violation", async () => {
    const w = await world();
    const machine = "0123456789abcdef0123456789abcdef";
    const newer = await joinCoordinator(w.url, w.enroll("pi"));
    const older = await joinCoordinator(w.url, w.enroll("arm"));
    const a = w.start(newer, { facts: { ...FACTS, machine } });
    const b = w.start(older, { facts: FACTS });
    await Promise.all([a.connected(), b.connected()]);
    expect(w.store.workers().get(newer.workerId)!.facts).toEqual({ ...FACTS, machine });
    expect(w.store.workers().get(older.workerId)!.facts).toEqual(FACTS);
    expect(w.store.workers().get(older.workerId)!.facts).not.toHaveProperty("machine");
    expect(w.store.workers().list().find(({ id }) => id === newer.workerId)!.facts?.machine).toBe(machine);
    const hello = (value: unknown) => JSON.stringify({ type: "hello", workerId: "w", signature: "s", draining: false, leases: [], facts: { ...FACTS, machine: value } });
    for (const bad of ["", "x".repeat(65), "not hex!", 7]) expect(() => parseControl(workerMessageSchema, hello(bad))).toThrow(WorkerProtocolError);
  });

  test("the endpoint serves nothing but the worker protocol", async () => {
    const w = await world();
    for (const route of ["/", "/internal/mcp", "/operator-mcp", "/api/v1/snapshot", "/healthz", "/worker/x"]) expect((await fetch(w.direct() + route)).status).toBe(404);
    expect((await fetch(w.direct() + WORKER_PATH)).status).toBe(426);
  });

  test("messages and streams before the handshake, and unknown messages, end the connection", async () => {
    const w = await world();
    for (const frame of ['{"type":"heartbeat","sequence":0,"draining":false}', '{"type":"shell","command":"id"}', new Uint8Array([1, 0, 0, 0, 1])]) {
      const socket = new WebSocket(w.url);
      const code = await new Promise<number>((resolve) => {
        socket.onmessage = () => socket.send(frame);
        socket.onclose = (event) => resolve(event.code);
      });
      expect(code).toBe(1002);
    }
  });

  test("streams carry bytes both ways", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const answers: string[] = [];
    w.start(identity, { onStream: (stream) => void new Response(stream.readable).text().then((text) => stream.write(new TextEncoder().encode(text.toUpperCase()))).then(() => stream.end()) });
    await until(() => w.presence(identity.workerId) === "connected");
    const stream = w.coordinator.open(identity.workerId, "echo")!;
    const block = "x".repeat(1_000_000);
    await Promise.all([stream.write(new TextEncoder().encode(block)).then(() => stream.end()), new Response(stream.readable).text().then((text) => answers.push(text))]);
    expect(answers[0] === block.toUpperCase()).toBe(true);
  });
});

describe("leases", () => {
  async function working(options: Parameters<typeof world>[0] = {}) {
    const w = await world(options);
    const identity = await joinCoordinator(w.url, w.enroll());
    const worker = w.start(identity);
    await worker.connected();
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    const stops: string[] = [];
    worker.client.hold(lease.id, () => { stops.push(lease.id); });
    return { ...w, identity, worker, lease, stops };
  }

  test("a job is never active on two workers, and a worker takes no more than its slots", async () => {
    const w = await working();
    expect(w.coordinator.grant(w.identity.workerId, "job-1")).toBeNull();
    expect(w.coordinator.grant(w.identity.workerId, "job-2")).not.toBeNull();
    expect(w.coordinator.grant(w.identity.workerId, "job-3")).toBeNull();
    w.worker.client.release(w.lease.id);
    await until(() => w.store.workers().activeLeases().length === 1);
    expect(w.coordinator.grant(w.identity.workerId, "job-1")).not.toBeNull();
  });

  test("a connection lost and restored within the lease keeps the job", async () => {
    const w = await working();
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    expect(w.store.workers().activeLeases()).toEqual([w.lease]);
    expect(w.coordinator.grant(w.identity.workerId, "job-2")).toBeNull();
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect(w.store.workers().activeLeases()).toEqual([w.lease]);
    expect(w.worker.client.leases()).toEqual([w.lease.id]);
    expect(w.stops).toEqual([]);
  });

  test("past the lease the worker has stopped the job before the coordinator counts it as lost", async () => {
    const w = await working({ heartbeatMs: 150, leaseMs: 1_500 });
    w.cut();
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(w.stops).toEqual([w.lease.id]);
    expect(w.worker.client.leases()).toEqual([]);
    expect(w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseEnded").map((event) => event.payload)).toEqual([{ workerId: w.identity.workerId, leaseId: w.lease.id, jobId: "job-1", outcome: "lost" }]);
  });

  test("a job the worker no longer runs when it returns is lost at once", async () => {
    const w = await working();
    // The process that held the job died without a word; a new one starts without it.
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.worker.stop.abort();
    await w.worker.ended;
    expect(w.store.workers().activeLeases()).toEqual([w.lease]);
    w.restore();
    w.start(w.identity);
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect(w.store.workers().activeLeases()).toEqual([]);
  });

  test("a worker that returns with a job it no longer holds is told to stop it", async () => {
    const w = await working();
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.store.workers().endLease(w.identity.workerId, w.lease.id, "lost");
    w.restore();
    await until(() => w.stops.length === 1);
    expect(w.worker.client.leases()).toEqual([]);
  });

  test("a restarted coordinator has a returning worker end the jobs nobody waits for, and gives them out only then", async () => {
    const w = await working();
    let finish = () => {};
    const other = w.coordinator.grant(w.identity.workerId, "job-2")!;
    w.worker.client.hold(other.id, () => new Promise<void>((resolve) => { finish = resolve; }));
    await w.coordinator.close();
    const next = w.coordinate();
    await until(() => w.stops.length === 1 && w.store.workers().activeLeases().length === 1);
    expect(w.store.workers().activeLeases()).toEqual([other]);
    expect(() => next.take(jobRequest("job-2"))).toThrow("an earlier attempt has not ended yet on worker pi");
    finish();
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(next.take(jobRequest("job-2")).worker).toBe("pi");
  });

  test("a job that could not be stopped stays taken, and stopping it is tried again", async () => {
    const w = await working();
    const job = w.coordinator.take(jobRequest("job-2"));
    let attempts = 0;
    w.worker.client.hold(job.lease, () => { attempts += 1; if (attempts === 1) throw new Error("busy"); });
    job.stop();
    await until(() => attempts === 1);
    expect(w.store.workers().activeLeases().map((lease) => lease.jobId)).toContain("job-2");
    expect(await job.ended).toBe("released");
    expect(attempts).toBe(2);
  }, 30_000);
});

describe("choosing a worker", () => {
  test("a job that never reached the worker is given back when it is stopped, and is not taken any more", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const worker = w.start(identity, { facts: { ...FACTS, slots: 1 } });
    await worker.connected();
    const job = w.coordinator.take(jobRequest("a"));
    job.stop();
    expect(await job.ended).toBe("released");
    expect(w.store.workers().activeLeases(identity.workerId)).toEqual([]);
    expect(() => worker.client.hold(job.lease, async () => {})).toThrow("already stopped");
    expect(w.coordinator.take(jobRequest("b")).worker).toBe("pi");
  });

  test("a change to what the operator allows a worker applies to the next job, and the worker stays connected", async () => {
    const machines: Record<string, MachineSettings> = {};
    const w = await world({ machines });
    const identity = await joinCoordinator(w.url, w.enroll());
    let opened = 0;
    const worker = w.start(identity, { facts: { ...FACTS, slots: 3, memory: 4096, cpus: 4 }, onStream: () => { opened += 1; } });
    await worker.connected();
    machines.pi = { publicRepositories: false, slots: 2, memory: 1024, cpus: 2 };
    // Without a wish of its own a job may use what the operator gives each job.
    expect(w.coordinator.take(jobRequest("a")).limits).toEqual({ memory: 1024, cpus: 2 });
    expect(w.coordinator.take(jobRequest("b", { memory: 512, cpus: 1 })).limits).toEqual({ memory: 512, cpus: 1 });
    expect(() => w.coordinator.take(jobRequest("c"))).toThrow("every worker that fits is busy");
    expect(w.presence(identity.workerId)).toBe("connected");
    expect(opened).toBe(0);
  });

  test("a machine that cannot hold a container to a limit is not asked to", async () => {
    const w = await world({ machines: { pi: { publicRepositories: false, memory: 1024, cpus: 2 } } });
    const worker = w.start(await joinCoordinator(w.url, w.enroll()), { facts: FACTS });
    await worker.connected();
    expect(w.coordinator.take(jobRequest("a")).limits).toEqual({ memory: undefined, cpus: undefined });
  });

  test("a public repository goes only to a worker that accepts public ones", async () => {
    const machines: Record<string, MachineSettings> = { pi: { publicRepositories: false } };
    const w = await world({ machines, visibility: () => "public" });
    const worker = w.start(await joinCoordinator(w.url, w.enroll()));
    await worker.connected();
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("set publicRepositories");
    machines.pi = { ...machines.pi!, publicRepositories: true };
    expect(w.coordinator.take(jobRequest("a")).worker).toBe("pi");
  });

  test("a job goes to a worker that fits, the one that has the repository's code first, and says what is missing otherwise", async () => {
    const w = await world();
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("no worker is connected");
    const connect = async (name: string, facts: Partial<typeof FACTS>) => {
      const identity = await joinCoordinator(w.url, w.enroll(name));
      w.start(identity, { facts: { ...FACTS, ...facts } });
      await until(() => w.presence(identity.workerId) === "connected");
    };
    await connect("no-engine", { engine: null });
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("no worker has Podman");
    await connect("arm", { slots: 2 });
    expect(() => w.coordinator.take(jobRequest("a", { architecture: "x64" }))).toThrow("no worker for linux/amd64");
    await connect("intel", { architecture: "x64", slots: 1 });
    expect(w.coordinator.take(jobRequest("a", { architecture: "arm64" })).worker).toBe("arm");
    expect(w.coordinator.take(jobRequest("b")).worker).toBe("arm");
    expect(w.coordinator.take(jobRequest("c")).worker).toBe("intel");
    expect(() => w.coordinator.take(jobRequest("d"))).toThrow("every worker that fits is busy");
  });
  test("a job goes to the worker with the most free slots, also when only the other one ran the repository", async () => {
    const w = await world();
    const connect = async (name: string, slots: number) => {
      const identity = await joinCoordinator(w.url, w.enroll(name));
      w.start(identity, { facts: { ...FACTS, slots } });
      await until(() => w.presence(identity.workerId) === "connected");
    };
    await connect("intel", 2);
    expect(w.coordinator.take(jobRequest("a")).worker).toBe("intel");
    await connect("arm", 3);
    expect(w.coordinator.take(jobRequest("b")).worker).toBe("arm");
  });

  describe("what the running jobs hold", () => {
    const GIB = 1024 ** 3;
    async function roomy(options: Parameters<typeof world>[0] = {}) {
      const w = await world(options);
      const identity = await joinCoordinator(w.url, w.enroll());
      const worker = w.start(identity, { facts: { ...FACTS, slots: 3, memory: 4 * GIB, cpus: 4 } });
      await worker.connected();
      return { ...w, identity, worker };
    }

    test("the memory a granted job asked for is not given to the next one", async () => {
      const w = await roomy();
      const a = w.coordinator.take(jobRequest("a", { memory: 3 * GIB }));
      expect(() => w.coordinator.take(jobRequest("b", { memory: 2 * GIB }))).toThrow("2048 MiB of memory");
      expect(w.coordinator.take(jobRequest("c", { memory: GIB })).worker).toBe("pi");
      expect(w.store.workers().activeLeases().map(({ id }) => id)).toContain(a.lease);
    });

    test("the memory is free again when the job is released", async () => {
      const w = await roomy();
      const a = w.coordinator.take(jobRequest("a", { memory: 3 * GIB }));
      expect(() => w.coordinator.take(jobRequest("b", { memory: 2 * GIB }))).toThrow("of memory");
      a.stop();
      expect(await a.ended).toBe("released");
      expect(w.coordinator.take(jobRequest("b", { memory: 2 * GIB })).worker).toBe("pi");
    });

    test("the memory is free again when the lease is lost", async () => {
      const w = await roomy({ heartbeatMs: 150, leaseMs: 1_500 });
      const a = w.coordinator.take(jobRequest("a", { memory: 3 * GIB }));
      expect(() => w.coordinator.take(jobRequest("b", { memory: 2 * GIB }))).toThrow("of memory");
      w.cut();
      expect(await a.ended).toBe("lost");
      w.restore();
      await until(() => w.presence(w.identity.workerId) === "connected");
      expect(w.coordinator.take(jobRequest("b", { memory: 2 * GIB })).worker).toBe("pi");
    });

    test("the CPUs a granted job asked for are not given to the next one, until it ended", async () => {
      const w = await roomy();
      const a = w.coordinator.take(jobRequest("a", { cpus: 3 }));
      expect(() => w.coordinator.take(jobRequest("b", { cpus: 2 }))).toThrow("no worker gives a job 2 CPUs");
      w.coordinator.take(jobRequest("c", { cpus: 1 }));
      a.stop();
      await a.ended;
      expect(w.coordinator.take(jobRequest("b2", { cpus: 2 })).worker).toBe("pi");
    });

    test("an image the worker has no build of is not given to it, until it connects again", async () => {
      const w = await roomy();
      w.coordinator.take(jobRequest("a", { image: "app:1" })).unbuilt("app:1");
      expect(() => w.coordinator.take(jobRequest("b", { image: "app:1" }))).toThrow("app:1");
      expect(w.coordinator.take(jobRequest("c", { image: "app:2" })).worker).toBe("pi");
      w.cut();
      await until(() => w.presence(w.identity.workerId) === "lost");
      w.restore();
      await until(() => w.presence(w.identity.workerId) === "connected");
      expect(w.coordinator.take(jobRequest("d", { image: "app:1" })).worker).toBe("pi");
    });
  });
});

describe("a stop that cannot finish", () => {
  const RETRY = "A job could not be stopped";
  const GAVE_UP = "The worker gave up stopping a job";

  // Every deadline, retry and pause of a stop runs on the test's fake clock: it moves only when the test moves it.
  afterEach(() => { jest.useRealTimers(); setSystemTime(); });

  async function stuckOnControlledClock(options: { slots?: number; client?: Partial<WorkerClientOptions>; world?: Parameters<typeof world>[0] } = {}) {
    const w = await world(options.world);
    const records: { at: number; record: LogRecord }[] = [];
    log.configure({ sinks: [{ write: (record) => records.push({ at: Date.now(), record }) }] });
    cleanups.push(() => log.configure({ sinks: [new ConsoleSink()] }));
    const identity = await joinCoordinator(w.url, w.enroll());
    const clientOptions = { facts: { ...FACTS, slots: options.slots ?? 1 }, stopBudgetMs: 600, stopRetryMs: 20, stopLogPaceMs: 200, ...options.client };
    jest.useFakeTimers();
    setSystemTime(new Date("2026-10-20T00:00:00Z"));
    const worker = w.start(identity, clientOptions);
    await worker.connected();
    /** Moves the fake clock until `condition` holds; returns how far it moved. */
    const reach = (condition: () => boolean) => advanceUntil(condition, 20);
    /** Moves the fake clock until `promise` has settled; returns how far it moved. */
    const drive = (promise: Promise<unknown>) => {
      let settled = false;
      void promise.then(() => { settled = true; }, () => { settled = true; });
      return reach(() => settled);
    };
    /** Takes a job whose stop is `stop`; `calls` are the times of its attempts. */
    const take = (id: string, stop: (call: number) => void | Promise<void>) => {
      const job = w.coordinator.take(jobRequest(id));
      const calls: number[] = [];
      worker.client.hold(job.lease, () => { calls.push(Date.now()); return stop(calls.length); });
      return { job, calls };
    };
    const records_ = (lease: string, message?: string) => records.filter(({ record }) => record.lease === lease && (message === undefined || record.message === message));
    const ended = (lease: string) => w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseEnded" && (event.payload as { leaseId: string }).leaseId === lease);
    const fail = () => { throw new Error("busy"); };
    return { ...w, identity, worker, take, records: records_, ended, fail, all: records, clientOptions, reach, drive };
  }

  test("AC-2.1, AC-3.1, AC-9.1: a stop that fails every time is given up within the budget and recorded as lost, with one terminal log line", async () => {
    const w = await stuckOnControlledClock();
    const { job, calls } = w.take("job-1", w.fail);
    job.stop();
    await w.drive(job.ended);
    expect(await job.ended).toBe("lost");
    const first = calls[0]!;
    expect(w.worker.client.leases()).toEqual([]);
    const count = calls.length;
    await advance(300);
    expect(calls.length).toBe(count);
    expect(Math.max(...calls) - first).toBeLessThanOrEqual(600);
    expect(w.store.workers().activeLeases()).toEqual([]);
    expect(w.ended(job.lease).map((event) => event.payload)).toEqual([{ workerId: w.identity.workerId, leaseId: job.lease, jobId: "job-1", outcome: "lost" }]);
    await advance(600);
    const gaveUp = w.records(job.lease, GAVE_UP);
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]!.record.level).toBe("error");
    expect(w.records(job.lease).at(-1)).toBe(gaveUp[0]!);
    expect(GAVE_UP).not.toBe(RETRY);
  });

  test("AC-2.2, AC-9.2: an attempt that never returns is cut off at the deadline, and what it does later changes nothing", async () => {
    const w = await stuckOnControlledClock();
    let late = () => {};
    const { job, calls } = w.take("job-1", () => new Promise<void>((resolve) => { late = resolve; }));
    job.stop();
    await w.drive(job.ended);
    expect(await job.ended).toBe("lost");
    expect(w.worker.client.leases()).toEqual([]);
    const before = w.all.length;
    late();
    await advance(600);
    expect(w.all.length).toBe(before);
    expect(w.records(job.lease, GAVE_UP)).toHaveLength(1);
    expect(w.ended(job.lease)).toHaveLength(1);
  });

  test("AC-2.3: a hung container engine does not keep the job past the budget, and nothing of it is left running", async () => {
    const fake = await fakeEngines(cleanups, { bubblewrap: false });
    await fake.flag("rm-hangs");
    await mkdir(path.join(fake.dir, "containers"), { recursive: true });
    await writeFile(path.join(fake.dir, "containers", "conveyor-net-aaaa"), "");
    const w = await stuckOnControlledClock({ client: { stopBudgetMs: 1_000 } });
    const { job } = w.take("job-1", () => removeContainer("podman", path.join(fake.bin, "podman"), "conveyor-net-aaaa", { PATH: fake.bin }, 200));
    job.stop();
    await w.drive(job.ended);
    expect(await job.ended).toBe("lost");
    const rm = (await fake.calls()).findIndex((call) => call.split(" ")[1] === "rm");
    expect(rm).toBeGreaterThanOrEqual(0);
    expect(w.worker.client.leases()).toEqual([]);
    // The removal in flight at the deadline ends by its own bound, and its engine process with it.
    const lingering = () => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).filter((pid) => {
      try { return readFileSync(`/proc/${pid}/environ`, "utf8").includes(`PATH=${fake.bin}`) && readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith("sleep"); } catch { return false; }
    });
    await until(() => lingering().length === 0);
  });

  test("AC-2.4, AC-9.3, AC-8.1: the defaults are bounded, and a stop that succeeds within the budget is not given up", async () => {
    expect(STOP_BUDGET_MS).toBeGreaterThan(0);
    expect(STOP_BUDGET_MS).toBeLessThanOrEqual(120_000);
    expect(STOP_LOG_PACE_MS).toBeGreaterThanOrEqual(60_000);
    expect(STOP_RETRY_MS).toBeGreaterThan(0);
    const w = await stuckOnControlledClock({ slots: 2, client: { stopBudgetMs: 1_000 } });
    const flaky = w.take("job-1", (call) => { if (call < 3) throw new Error("busy"); });
    const quick = w.take("job-2", () => undefined);
    flaky.job.stop();
    quick.job.stop();
    await w.drive(flaky.job.ended);
    expect(await flaky.job.ended).toBe("released");
    await w.drive(quick.job.ended);
    expect(await quick.job.ended).toBe("released");
    expect(flaky.calls).toHaveLength(3);
    expect(quick.calls).toHaveLength(1);
    await advance(300);
    expect(w.all.filter(({ record }) => record.message === GAVE_UP)).toEqual([]);
  });

  test("AC-8.1: a failing stop is logged at once and then no more than once per pace interval", async () => {
    const w = await stuckOnControlledClock({ client: { stopBudgetMs: 1_500, stopLogPaceMs: 300 } });
    const { job, calls } = w.take("job-1", w.fail);
    job.stop();
    await w.drive(job.ended);
    const entries = w.records(job.lease, RETRY);
    expect(calls.length).toBeGreaterThanOrEqual(40);
    expect(entries.length).toBeGreaterThanOrEqual(3);
    expect(entries.length).toBeLessThanOrEqual(6);
    expect(entries[0]!.at - calls[0]!).toBeLessThan(100);
    for (let index = 1; index < entries.length; index += 1) expect(entries[index]!.at - entries[index - 1]!.at).toBeGreaterThanOrEqual(290);
  });

  test("AC-8.2: the limit is per job", async () => {
    const w = await stuckOnControlledClock({ slots: 2, client: { stopBudgetMs: 1_000, stopLogPaceMs: 300 } });
    const a = w.take("job-1", w.fail);
    const b = w.take("job-2", w.fail);
    a.job.stop();
    b.job.stop();
    await w.drive(Promise.all([a.job.ended, b.job.ended]));
    for (const { job } of [a, b]) {
      const entries = w.records(job.lease, RETRY);
      expect(entries.length).toBeGreaterThanOrEqual(2);
      for (let index = 1; index < entries.length; index += 1) expect(entries[index]!.at - entries[index - 1]!.at).toBeGreaterThanOrEqual(290);
    }
  });

  test("AC-8.3: a suppressed failure keeps its error, and a stop that recovers stops logging", async () => {
    const w = await stuckOnControlledClock({ client: { stopBudgetMs: 5_000, stopLogPaceMs: 5_000 } });
    const message = "container conveyor-net-x could not be removed: no answer within 10000ms";
    const { job } = w.take("job-1", (call) => { if (call <= 4) throw new Error(message); });
    job.stop();
    await w.drive(job.ended);
    expect(await job.ended).toBe("released");
    await advance(200);
    const entries = w.records(job.lease);
    expect(entries.map(({ record }) => record.message)).toEqual([RETRY]);
    expect(entries[0]!.record.error).toBe(message);
  });

  test("AC-3.2, AC-3.3: only the owner ends a lease as lost, and the message and protocol version are strict", async () => {
    const w = await stuckOnControlledClock();
    const { job } = w.take("job-1", () => new Promise<void>(() => {}));
    const other = await joinCoordinator(w.url, w.enroll("arm"));
    const socket = new WebSocket(w.url);
    const frames: { type: string; nonce?: string }[] = [];
    const closed = Promise.withResolvers<number>();
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data)) as { type: string; nonce?: string };
      frames.push(message);
      if (message.type === "challenge") {
        socket.send(JSON.stringify({ type: "hello", workerId: other.workerId, facts: FACTS, draining: false, leases: [], abandoned: [], signature: signProof(other.privateKey, other.coordinator, message.nonce!, { hello: { workerId: other.workerId } }) }));
      }
    };
    socket.onclose = (event) => closed.resolve(event.code);
    cleanups.push(() => socket.close());
    await until(() => frames.some((frame) => frame.type === "welcome"));
    socket.send(JSON.stringify({ type: "lost", leaseId: job.lease }));
    socket.send(JSON.stringify({ type: "lost", leaseId: crypto.randomUUID() }));
    socket.send(JSON.stringify({ type: "heartbeat", sequence: 0, draining: false }));
    await until(() => frames.some((frame) => frame.type === "renewed"));
    expect(w.store.workers().activeLeases().map((lease) => lease.id)).toEqual([job.lease]);
    expect(w.ended(job.lease)).toEqual([]);
    // The frames above were handled in order: a later heartbeat answered shows none of them closed the socket.
    const renewed = frames.filter((frame) => frame.type === "renewed").length;
    socket.send(JSON.stringify({ type: "heartbeat", sequence: 1, draining: false }));
    await until(() => frames.filter((frame) => frame.type === "renewed").length > renewed);
    socket.send(JSON.stringify({ type: "lost", leaseId: job.lease, extra: true }));
    expect(await closed.promise).toBe(1002);
    expect(() => parseControl(workerMessageSchema, JSON.stringify({ type: "lost", leaseId: "x", extra: 1 }))).toThrow(WorkerProtocolError);
    const older = await joinCoordinator(w.url, w.enroll("intel"));
    await expect(w.start(older, { facts: { ...FACTS, protocol: WORKER_PROTOCOL_VERSION - 1 } }).ended).rejects.toMatchObject({ code: "protocol", message: expect.stringContaining("upgrade Conveyor on the worker") });
  });

  test("AC-4.1, AC-7.1, AC-7.4: the slot of a lost stop is free again, but its job is not given out", async () => {
    const w = await stuckOnControlledClock();
    const { job } = w.take("a", w.fail);
    expect(() => w.coordinator.take(jobRequest("b"))).toThrow("every worker that fits is busy");
    job.stop();
    await w.drive(job.ended);
    expect(await job.ended).toBe("lost");
    expect(w.coordinator.accepts(w.identity.workerId)).toBe(true);
    expect(w.coordinator.grant(w.identity.workerId, "a")).toBeNull();
    for (const attempt of [() => w.coordinator.take(jobRequest("a")), () => w.coordinator.check(jobRequest("a"))]) {
      expect(attempt).toThrow("an earlier attempt has not ended yet");
      try { attempt(); } catch (error) { expect(error).toMatchObject({ earlierAttempt: true }); }
    }
    const next = w.coordinator.take(jobRequest("b"));
    expect(next.worker).toBe("pi");
    expect(next.lease).not.toBe(job.lease);
    expect(w.store.workers().activeLeases().map((lease) => lease.id)).toEqual([next.lease]);
  });

  test("AC-4.2: a draining or disconnected worker gets nothing after its lease was lost", async () => {
    const draining = await stuckOnControlledClock();
    const a = draining.take("a", draining.fail);
    draining.worker.client.drain();
    await draining.reach(() => draining.presence(draining.identity.workerId) === "draining");
    a.job.stop();
    await draining.drive(a.job.ended);
    expect(() => draining.coordinator.take(jobRequest("b"))).toThrow(NoWorkerError);
    expect(draining.coordinator.accepts(draining.identity.workerId)).toBe(false);

    const cut = await stuckOnControlledClock();
    const b = cut.take("a", cut.fail);
    b.job.stop();
    await cut.drive(b.job.ended);
    cut.cut();
    await until(() => cut.presence(cut.identity.workerId) === "lost");
    expect(() => cut.coordinator.take(jobRequest("b"))).toThrow(NoWorkerError);
    expect(cut.coordinator.accepts(cut.identity.workerId)).toBe(false);
  });

  test("AC-4.3: only the slot of the lost lease is freed", async () => {
    const w = await stuckOnControlledClock({ slots: 2 });
    w.take("job-1", () => undefined);
    const stuckJob = w.take("job-2", w.fail);
    stuckJob.job.stop();
    await w.drive(stuckJob.job.ended);
    expect(w.coordinator.grant(w.identity.workerId, "job-3")).not.toBeNull();
    expect(w.coordinator.grant(w.identity.workerId, "job-4")).toBeNull();
  });

  test("AC-5.2: a stop interrupted by a lost connection ends the lease after the worker reconnects", async () => {
    const w = await stuckOnControlledClock();
    const gate = Promise.withResolvers<void>();
    const { job, calls } = w.take("job-1", (call) => (call === 1 ? gate.promise : undefined));
    job.stop();
    await until(() => calls.length === 1);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    gate.reject(new Error("busy"));
    // The stop is tried again while the worker is cut off.
    await w.reach(() => calls.length >= 2);
    w.restore();
    await w.reach(() => w.presence(w.identity.workerId) === "connected");
    await w.reach(() => w.store.workers().activeLeases().length === 0);
    expect(w.ended(job.lease)).toHaveLength(1);
    expect(w.worker.client.leases()).toEqual([]);
    await w.drive(job.ended);
    expect(w.coordinator.take(jobRequest("job-1")).worker).toBe("pi");
  });

  test("AC-5.3: a stop that finished while disconnected is reported on reconnection as a normal end", async () => {
    const w = await stuckOnControlledClock();
    const gate = Promise.withResolvers<void>();
    const { job, calls } = w.take("job-1", () => gate.promise);
    job.stop();
    await until(() => calls.length === 1);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    // The worker notices the cut as well: its next attempt to reach the coordinator fails and says so.
    await w.reach(() => w.all.some(({ record }) => record.message === "The connection to the coordinator failed"));
    gate.resolve();
    await w.reach(() => w.worker.client.leases().length === 0);
    w.restore();
    await w.drive(job.ended);
    expect(await job.ended).toBe("released");
    expect(w.ended(job.lease)).toHaveLength(1);
    expect(w.store.workers().activeLeases()).toEqual([]);
    expect(w.coordinator.take(jobRequest("job-1")).worker).toBe("pi");
    expect(w.all.filter(({ record }) => record.message === RETRY)).toEqual([]);
  });

  test("AC-6.1, AC-6.2, AC-9.2: a stop given up while offline is recorded as lost on reconnection, once", async () => {
    const w = await stuckOnControlledClock({ client: { stopBudgetMs: 500 } });
    const { job, calls } = w.take("job-1", w.fail);
    job.stop();
    await until(() => calls.length >= 1);
    w.cut();
    await w.reach(() => w.worker.client.leases().length === 0);
    expect(w.store.workers().activeLeases()).toHaveLength(1);
    w.restore();
    await w.drive(job.ended);
    expect(await job.ended).toBe("lost");
    expect(w.store.workers().activeLeases()).toEqual([]);
    expect(w.ended(job.lease).map((event) => (event.payload as { outcome: string }).outcome)).toEqual(["lost"]);
    expect(() => w.coordinator.take(jobRequest("job-1"))).toThrow("an earlier attempt has not ended yet");
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.restore();
    await w.reach(() => w.presence(w.identity.workerId) === "connected");
    await advance(600);
    expect(w.ended(job.lease)).toHaveLength(1);
    expect(w.records(job.lease, GAVE_UP)).toHaveLength(1);
  });

  test("AC-6.3: a lease still within its budget when the worker reconnects is kept", async () => {
    const w = await stuckOnControlledClock({ client: { stopBudgetMs: 10_000 } });
    let open = false;
    const { job, calls } = w.take("job-1", () => { if (!open) throw new Error("busy"); });
    job.stop();
    await until(() => calls.length >= 1);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.restore();
    await w.reach(() => w.presence(w.identity.workerId) === "connected");
    expect(w.store.workers().activeLeases().map((lease) => lease.id)).toEqual([job.lease]);
    expect(w.worker.client.leases()).toEqual([job.lease]);
    open = true;
    await w.drive(job.ended);
    expect(await job.ended).toBe("released");
  });

  test("AC-7.2: the block lifts when the worker restarts without the lease", async () => {
    const w = await stuckOnControlledClock();
    const { job } = w.take("a", w.fail);
    job.stop();
    await w.drive(job.ended);
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("an earlier attempt has not ended yet");
    w.worker.stop.abort();
    await w.worker.ended;
    const restarted = w.start(w.identity, w.clientOptions);
    await restarted.connected();
    const again = w.coordinator.take(jobRequest("a"));
    expect(again.lease).not.toBe(job.lease);
  });

  test("AC-7.3: the block survives a restart of the coordinator", async () => {
    const w = await stuckOnControlledClock();
    const { job } = w.take("a", w.fail);
    job.stop();
    await w.drive(job.ended);
    await w.coordinator.close();
    const next = w.coordinate();
    await w.reach(() => w.presence(w.identity.workerId) === "connected");
    expect(() => next.take(jobRequest("a"))).toThrow("an earlier attempt has not ended yet");
  });

  test("AC-7.6: revoking the worker lifts the block, so the job can start on another worker", async () => {
    const w = await stuckOnControlledClock();
    const { job } = w.take("a", w.fail);
    job.stop();
    await w.drive(job.ended);
    const other = w.start(await joinCoordinator(w.url, w.enroll("arm")), w.clientOptions);
    await other.connected();
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("an earlier attempt has not ended yet");
    expect(w.coordinator.revoke(w.identity.workerId)).toBe(true);
    expect(w.coordinator.take(jobRequest("a")).worker).toBe("arm");
  });

  test("AC-7.4: a normal release and a worker that died never block the same job", async () => {
    const w = await stuckOnControlledClock();
    const { job } = w.take("job-1", () => undefined);
    job.stop();
    await w.drive(job.ended);
    expect(await job.ended).toBe("released");
    const second = w.coordinator.take(jobRequest("job-1"));
    w.worker.client.hold(second.lease, () => undefined);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.worker.stop.abort();
    await w.worker.ended;
    w.restore();
    const restarted = w.start(w.identity, w.clientOptions);
    await restarted.connected();
    expect(w.store.workers().activeLeases()).toEqual([]);
    expect(w.coordinator.take(jobRequest("job-1")).worker).toBe("pi");
  });
});

describe("a promoted job gets a freed slot first", () => {
  const BUSY = "every worker that fits is busy";
  const REQUEST_ITEM = (item: string) => ({ repositoryId: "repo", itemId: item, stageId: "verify", stepId: "check" });
  /** A job of an item; `needs` makes it an agent run (a harness) or a script step (an image). */
  const request = (id: string, item: string, needs: Parameters<typeof jobRequest>[1] = {}) => jobRequest(id, { origin: REQUEST_ITEM(item), ...needs });
  const agent = { harness: "claude-code" } as const;
  const script = { image: "example.com/tools:1" } as const;

  /** One worker with one slot, held by a job of an item that is not in question; `promoted` is where the operator put each item. */
  async function oneSlot() {
    const promoted = new Map<string, number>();
    const w = await world({ promotion: (item) => promoted.get(item) ?? null });
    const identity = await joinCoordinator(w.url, w.enroll());
    const worker = w.start(identity, { facts: { ...FACTS, slots: 1 } });
    await worker.connected();
    const holder = w.coordinator.take(request("holder", "repo:9", agent));
    /** The job asks, finds the slot busy and waits. */
    const wait = (job: ReturnType<typeof request>) => expect(() => w.coordinator.take(job)).toThrow(BUSY);
    const release = async () => { holder.stop(); expect(await holder.ended).toBe("released"); };
    return { ...w, identity, worker, promoted, holder, wait, release };
  }

  test("AC-21.1 AC-21.2 the slot is kept for the promoted agent job, whichever of the two asks first", async () => {
    for (const promotedFirst of [false, true]) {
      const w = await oneSlot();
      const earlier = request("earlier", "repo:1", agent);
      const later = request("later", "repo:2", agent);
      w.promoted.set("repo:2", 1);
      w.wait(earlier);
      w.wait(later);
      await w.release();
      if (promotedFirst) {
        expect(w.coordinator.take(later).worker).toBe("pi");
        expect(() => w.coordinator.take(earlier)).toThrow(BUSY);
      } else {
        expect(() => w.coordinator.take(earlier)).toThrow(BUSY);
        expect(w.coordinator.take(later).worker).toBe("pi");
      }
      expect(w.store.workers().activeLeases().map((lease) => lease.jobId)).toEqual(["later"]);
    }
  });

  test("AC-22.1 the same holds for script steps", async () => {
    const w = await oneSlot();
    const earlier = request("earlier", "repo:1", script);
    const later = request("later", "repo:2", script);
    w.promoted.set("repo:2", 1);
    w.wait(earlier);
    w.wait(later);
    await w.release();
    expect(() => w.coordinator.take(earlier)).toThrow(BUSY);
    expect(w.coordinator.take(later).worker).toBe("pi");
  });

  test("AC-22.2 an agent job and a script job compete for one pool of slots with the same rule", async () => {
    for (const [earlierNeeds, laterNeeds] of [[script, agent], [agent, script]] as const) {
      const w = await oneSlot();
      const earlier = request("earlier", "repo:1", earlierNeeds);
      const later = request("later", "repo:2", laterNeeds);
      w.promoted.set("repo:2", 1);
      w.wait(earlier);
      w.wait(later);
      await w.release();
      expect(() => w.coordinator.take(earlier)).toThrow(BUSY);
      expect(w.coordinator.take(later).worker).toBe("pi");
    }
  });

  test("AC-27.1 of two promoted jobs the one promoted first gets the slot, though the other was earlier in the queue", async () => {
    const w = await oneSlot();
    const earlier = request("earlier", "repo:1", agent);
    const later = request("later", "repo:2", agent);
    w.promoted.set("repo:2", 1);
    w.promoted.set("repo:1", 2);
    w.wait(earlier);
    w.wait(later);
    await w.release();
    expect(() => w.coordinator.take(earlier)).toThrow(BUSY);
    expect(w.coordinator.take(later).worker).toBe("pi");
  });

  test("AC-16.2 a promotion that was cleared no longer outranks the job that waits earlier", async () => {
    const w = await oneSlot();
    const earlier = request("earlier", "repo:1", agent);
    const later = request("later", "repo:2", agent);
    w.promoted.set("repo:2", 1);
    w.wait(earlier);
    w.wait(later);
    w.promoted.delete("repo:2");
    await w.release();
    expect(w.coordinator.take(earlier).worker).toBe("pi");
    expect(() => w.coordinator.take(later)).toThrow(BUSY);
  });

  test("AC-44.1 with nothing promoted the job that asks first gets the slot, in both orders, and nothing is reserved", async () => {
    for (const firstAsks of ["first", "second"] as const) {
      const w = await oneSlot();
      const first = request("first", "repo:1", agent);
      const second = request("second", "repo:2", agent);
      w.wait(first);
      w.wait(second);
      await w.release();
      const [winner, loser] = firstAsks === "first" ? [first, second] : [second, first];
      expect(w.coordinator.take(winner).worker).toBe("pi");
      expect(() => w.coordinator.take(loser)).toThrow(BUSY);
    }
  });

  test("AC-33.1 a promoted job waits while every worker is at its limit, and interrupts nothing", async () => {
    const w = await oneSlot();
    const promotedJob = request("promoted", "repo:2", agent);
    w.promoted.set("repo:2", 1);
    let stopped = false;
    void w.holder.ended.then(() => { stopped = true; });
    w.wait(promotedJob);
    await afterReactions();
    expect(w.store.workers().activeLeases().map((lease) => lease.jobId)).toEqual(["holder"]);
    expect(stopped).toBe(false);
    await w.release();
    expect(w.coordinator.take(promotedJob).worker).toBe("pi");
  });

  test("AC-34.1 AC-34.2 a slot only the unpromoted job fits is not held back, and the promoted one still gets the next that fits", async () => {
    const promoted = new Map<string, number>();
    const w = await world({ promotion: (item) => promoted.get(item) ?? null });
    const connect = async (name: string, facts: Partial<typeof FACTS>) => {
      const identity = await joinCoordinator(w.url, w.enroll(name));
      w.start(identity, { facts: { ...FACTS, slots: 1, ...facts } });
      await until(() => w.presence(identity.workerId) === "connected");
    };
    await connect("arm", {});
    await connect("intel", { architecture: "x64" });
    const armHolder = w.coordinator.take(request("arm-holder", "repo:8", { architecture: "arm64" }));
    const intelHolder = w.coordinator.take(request("intel-holder", "repo:9", { architecture: "x64" }));
    const promotedJob = request("promoted", "repo:1", { architecture: "arm64" });
    const plain = request("plain", "repo:2");
    promoted.set("repo:1", 1);
    expect(() => w.coordinator.take(promotedJob)).toThrow(BUSY);
    expect(() => w.coordinator.take(plain)).toThrow(BUSY);
    intelHolder.stop();
    expect(await intelHolder.ended).toBe("released");
    expect(() => w.coordinator.take(promotedJob)).toThrow(BUSY);
    expect(w.coordinator.take(plain).worker).toBe("intel");
    armHolder.stop();
    expect(await armHolder.ended).toBe("released");
    expect(w.coordinator.take(promotedJob).worker).toBe("arm");
  });

  test("AC-21 AC-44 with two workers free and one promoted waiter ahead, an unpromoted job takes the second slot", async () => {
    const promoted = new Map<string, number>();
    const w = await world({ promotion: (item) => promoted.get(item) ?? null });
    for (const name of ["a", "b"]) {
      const identity = await joinCoordinator(w.url, w.enroll(name));
      w.start(identity, { facts: { ...FACTS, slots: 1 } });
      await until(() => w.presence(identity.workerId) === "connected");
    }
    const holders = [w.coordinator.take(request("h1", "repo:8")), w.coordinator.take(request("h2", "repo:9"))];
    const promotedJob = request("promoted", "repo:1");
    const plain = request("plain", "repo:2");
    promoted.set("repo:1", 1);
    expect(() => w.coordinator.take(promotedJob)).toThrow(BUSY);
    expect(() => w.coordinator.take(plain)).toThrow(BUSY);
    for (const holder of holders) {
      holder.stop();
      expect(await holder.ended).toBe("released");
    }
    expect(w.coordinator.take(plain).worker).toMatch(/^[ab]$/);
    expect(w.coordinator.take(promotedJob).worker).toMatch(/^[ab]$/);
  });
});

describe("asking which image a step would start from", () => {
  const REQUEST = (item: string) => ({ repositoryId: "repo", itemId: item, stageId: "verify", stepId: "check" });
  const IMAGE = { reference: "example.com/tools:1" };

  test("the question goes to the worker the job would be placed on, with the slot a promoted waiter keeps for itself left out", async () => {
    const promoted = new Map<string, number>([["repo:2", 1]]);
    const w = await workerWorld(cleanups, { promotion: (item) => promoted.get(item) ?? null });
    const asked: string[] = [];
    const join = async (name: string, facts: typeof FACTS) => {
      const identity = await joinCoordinator(w.url, w.enroll(name));
      const worker = w.start(identity, { facts, onStream: (stream) => { asked.push(`${name}:${stream.label}`); stream.reset(); } });
      await worker.connected();
      return identity;
    };
    await join("pi", { ...FACTS, slots: 1, harnesses: {} });
    await join("arm", { ...FACTS, slots: 1 });
    // Both slots are held; a promoted agent job, which only the worker with a harness fits, waits for its slot.
    const holders = [w.coordinator.take(jobRequest("holder-1", { origin: REQUEST("repo:9"), harness: "claude-code" })), w.coordinator.take(jobRequest("holder-2", { origin: REQUEST("repo:9"), image: IMAGE.reference }))];
    expect(() => w.coordinator.take(jobRequest("waiter", { origin: REQUEST("repo:2"), harness: "claude-code" }))).toThrow("every worker that fits is busy");
    for (const holder of holders) { holder.stop(); await holder.ended; }
    const job = jobRequest("job", { origin: REQUEST("repo:3"), image: IMAGE.reference });
    expect(await w.coordinator.imageFor(job, IMAGE)).toBeNull();
    // Nothing was granted or queued for the question, and it went where the job itself is placed.
    expect(w.store.workers().activeLeases()).toEqual([]);
    const asking = asked.filter((entry) => entry.endsWith(":image.id"));
    expect(asking).toHaveLength(1);
    const placed = w.coordinator.take(job);
    expect(asking[0]!.split(":")[0]).toBe(placed.worker);
    expect(placed.worker).toBe("pi");
  });
});

/** The wire protocol by hand: opens a socket, reads the challenge, sends one frame and returns the coordinator's answer. */
async function answer(address: string, frame: (nonce: string) => object): Promise<unknown> {
  const socket = new WebSocket(address);
  const messages: unknown[] = [];
  let wake = () => {};
  socket.onmessage = (event) => { messages.push(JSON.parse(String(event.data))); wake(); };
  const next = async () => {
    for (let waited = 0; messages.length === 0; waited += 5) {
      if (waited > 10_000) throw new Error("no answer");
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 5); });
    }
    return messages.shift();
  };
  try {
    const challenge = (await next()) as { type: string; nonce: string };
    expect(challenge.type).toBe("challenge");
    socket.send(JSON.stringify(frame(challenge.nonce)));
    return await next();
  } finally {
    socket.close();
  }
}

describe("joining and reconnecting through the listener or the public address", () => {
  const OTHER = "wss://other.example.com/worker";
  const joinFrame = (key: ReturnType<typeof newWorkerKey>, token: string, signedFor: string) => (nonce: string) => ({ type: "join", token, publicKey: key.publicKey, signature: signProof(key.privateKey, signedFor, nonce, { join: { token } }) });
  const helloFrame = (workerId: string, key: ReturnType<typeof newWorkerKey>, signedFor: string) => (nonce: string) => ({ type: "hello", workerId, signature: signProof(key.privateKey, signedFor, nonce, { hello: { workerId } }), facts: FACTS, draining: false, leases: [] });
  const tls = () => world({ publicTls: true });

  test("AC-1.1 a fresh token joins through the listener while workers.url is another public address", async () => {
    const w = await tls();
    expect(new URL(w.url).port).not.toBe(new URL(w.listener).port);
    const identity = await joinCoordinator(w.listener, w.enroll());
    expect(identity.coordinator).toBe(w.listener);
    expect(w.store.workers().list()).toEqual([expect.objectContaining({ id: identity.workerId, name: "pi", publicKey: identity.publicKey })]);
  });

  test("AC-1.1 a listener bound to [::1] takes a join and a reconnect on its own address", async () => {
    const w = await world({ publicTls: true, listenHost: "::1" });
    expect(w.listener).toStartWith("ws://[::1]:");
    const identity = await joinCoordinator(w.listener, w.enroll());
    const { connected } = w.start(identity);
    await connected();
    await w.relisten();
    await until(() => w.presence(identity.workerId) === "connected" && w.coordinator.accepts(identity.workerId));
  });

  test("AC-2.1 a worker enrolled through the listener reconnects through it after the connection drops", async () => {
    const w = await tls();
    const identity = await joinCoordinator(w.listener, w.enroll());
    const { connected, ended } = w.start(identity);
    await connected();
    let failed = false;
    ended.catch(() => { failed = true; });
    await w.relisten();
    await until(() => w.presence(identity.workerId) === "connected" && w.coordinator.accepts(identity.workerId));
    expect(w.store.workers().get(identity.workerId)!.facts).toEqual(FACTS);
    expect(failed).toBe(false);
  });

  test("AC-2.2 a saved identity reconnects in a new client without a new worker row", async () => {
    const w = await tls();
    const identity = await joinCoordinator(w.listener, w.enroll());
    const first = w.start(identity);
    await first.connected();
    first.stop.abort();
    await first.ended.catch(() => undefined);
    const again = w.start({ ...identity });
    await again.connected();
    expect(w.presence(identity.workerId)).toBe("connected");
    expect(w.store.workers().list()).toHaveLength(1);
  });

  test("AC-3.1 a fresh token joins through the public address and another through the listener, on one coordinator", async () => {
    const w = await tls();
    const publicOne = await joinCoordinator(w.url, w.enroll("pi"));
    const direct = await joinCoordinator(w.listener, w.enroll("arm"));
    expect(publicOne.coordinator).toBe(w.url);
    expect(direct.coordinator).toBe(w.listener);
    expect(publicOne.workerId).not.toBe(direct.workerId);
    expect(w.store.workers().list()).toHaveLength(2);
  });

  test("AC-4.1 a worker enrolled through the public address reconnects through it, with the listener still open", async () => {
    const w = await tls();
    const identity = await joinCoordinator(w.url, w.enroll("pi"));
    const { connected } = w.start(identity);
    await connected();
    w.cut();
    await until(() => w.presence(identity.workerId) === "lost");
    w.restore();
    await until(() => w.presence(identity.workerId) === "connected");
    await expect(joinCoordinator(w.listener, w.enroll("arm"))).resolves.toMatchObject({ coordinator: w.listener });
  });

  test("AC-4.2 a worker per route: cutting the public route reconnects only that one", async () => {
    const w = await tls();
    const [a, b] = [await joinCoordinator(w.listener, w.enroll("pi")), await joinCoordinator(w.url, w.enroll("arm"))];
    const [first, second] = [w.start(a), w.start(b)];
    await Promise.all([first.connected(), second.connected()]);
    const states: string[] = [];
    const watch = setInterval(() => states.push(String(w.presence(a.workerId))), 2);
    cleanups.push(() => clearInterval(watch));
    w.cut();
    await until(() => w.presence(b.workerId) === "lost");
    w.restore();
    await until(() => w.presence(b.workerId) === "connected");
    expect(states.every((state) => state === "connected")).toBe(true);
  });

  test("AC-5.1 a join signed for another address is refused on the listener and the token stays usable", async () => {
    const w = await tls();
    const token = w.enroll();
    const key = newWorkerKey();
    const port = new URL(w.listener).port;
    for (const signedFor of [OTHER, "ws://127.0.0.1:1/worker", `ws://localhost:${Number(port) + 1}/worker`]) {
      expect(await answer(w.listener, joinFrame(key, token, signedFor))).toMatchObject({ type: "refused" });
    }
    expect(w.store.workers().list()).toEqual([]);
    await expect(joinCoordinator(w.listener, token)).resolves.toMatchObject({ coordinator: w.listener });
  });

  test("AC-6.1 a join signed for another address is refused through the public address", async () => {
    const w = await tls();
    const token = w.enroll();
    const key = newWorkerKey();
    for (const signedFor of [OTHER, "ws://127.0.0.1:1/worker"]) {
      expect(await answer(w.url, joinFrame(key, token, signedFor))).toMatchObject({ type: "refused" });
    }
    expect(w.store.workers().list()).toEqual([]);
    await expect(joinCoordinator(w.url, token)).resolves.toMatchObject({ coordinator: w.url });
  });

  test("AC-7.1 a hello signed for another address is refused on the listener; the right one is welcomed", async () => {
    const w = await tls();
    const identity = await joinCoordinator(w.listener, w.enroll());
    expect(await answer(w.listener, helloFrame(identity.workerId, identity, OTHER))).toMatchObject({ type: "refused", code: "identity" });
    expect(w.presence(identity.workerId)).toBe("lost");
    expect(w.coordinator.accepts(identity.workerId)).toBe(false);
    expect(await answer(w.listener, helloFrame(identity.workerId, identity, w.listener))).toMatchObject({ type: "welcome" });
  });

  test("AC-8.1 a hello signed for another address is refused through the public address", async () => {
    const w = await tls();
    const identity = await joinCoordinator(w.url, w.enroll());
    for (const signedFor of [OTHER, w.listener.replace(/:\d+/, ":1")]) {
      expect(await answer(w.url, helloFrame(identity.workerId, identity, signedFor))).toMatchObject({ type: "refused", code: "identity" });
    }
    expect(w.presence(identity.workerId)).toBe("lost");
  });

  test("AC-9.1 AC-9.2 a bad signature is refused as a signature problem, in a frame an older worker parses", async () => {
    const w = await tls();
    const token = w.enroll();
    const key = newWorkerKey();
    const stranger = newWorkerKey();
    for (const address of [w.listener, w.url]) {
      for (const frame of [(nonce: string) => ({ ...joinFrame(key, token, address)(nonce), signature: signProof(stranger.privateKey, address, nonce, { join: { token } }) }), joinFrame(key, token, OTHER)]) {
        const refused = await answer(address, frame);
        expect(refused).toMatchObject({ type: "refused" });
        const { code, reason } = refused as { code: string; reason: string };
        expect(reason).toContain("signature");
        expect(reason).not.toContain("unknown, expired or already used");
        expect(() => parseControl(coordinatorMessageSchema, JSON.stringify(refused))).not.toThrow();
        expect(REFUSALS).toContain(code as (typeof REFUSALS)[number]);
      }
    }
  });

  test("AC-10.1 a refusal for the signature leaves the token usable, on each route", async () => {
    const w = await tls();
    for (const [name, address] of [["pi", w.listener], ["arm", w.url]] as const) {
      const token = w.enroll(name);
      expect(await answer(address, joinFrame(newWorkerKey(), token, OTHER))).toMatchObject({ type: "refused" });
      expect(w.store.workers().list().map((worker) => worker.name)).not.toContain(name);
      await expect(joinCoordinator(address, token)).resolves.toMatchObject({ coordinator: address });
    }
    expect(w.store.workers().list()).toHaveLength(2);
  });

  test("AC-10.2 an expired token after a bad signature is still a token refusal", async () => {
    const w = await tls();
    const token = w.enroll("late", -1);
    expect(await answer(w.listener, joinFrame(newWorkerKey(), token, OTHER))).toMatchObject({ type: "refused" });
    await expect(joinCoordinator(w.listener, token)).rejects.toMatchObject({ code: "token" });
    expect(w.store.workers().list()).toEqual([]);
  });

  test("AC-11.1 AC-12.1 an unknown or expired token is a token refusal on both routes", async () => {
    const w = await tls();
    for (const address of [w.listener, w.url]) {
      await expect(joinCoordinator(address, newEnrollmentToken())).rejects.toMatchObject({ code: "token", message: expect.stringContaining("unknown, expired or already used") });
      await expect(joinCoordinator(address, w.enroll("late", -1))).rejects.toMatchObject({ code: "token" });
    }
    expect(w.store.workers().list()).toEqual([]);
  });

  test("AC-13.1 a used token is a token refusal on both routes, whichever route used it", async () => {
    const w = await tls();
    const token = w.enroll();
    await joinCoordinator(w.listener, token);
    for (const address of [w.listener, w.url]) await expect(joinCoordinator(address, token)).rejects.toMatchObject({ code: "token" });
    expect(w.store.workers().list()).toHaveLength(1);
  });
});

describe("placement and the open environment problems of a worker", () => {
  const READINESS = "the service postgres did not become ready in the job's pod";
  const item = (id: string) => ({ repositoryId: "repo", itemId: id, stageId: "verify", stepId: "check" });
  const script = { image: "example.com/tools:1" } as const;
  const usesPostgres = { ...script, services: { names: ["postgres"] } } as const;

  /** One worker with one slot whose service check failed, with the production avoidance in place. */
  async function failedWorker() {
    const { environmentAvoidance } = await import("../../src/tasks/environment-wait");
    const promoted = new Map<string, number>();
    let store: Awaited<ReturnType<typeof workerWorld>>["store"] | undefined;
    const w = await world({ promotion: (id) => promoted.get(id) ?? null, avoids: (workerId, request) => environmentAvoidance(store!)(workerId, request) });
    store = w.store;
    const identity = await joinCoordinator(w.url, w.enroll());
    const worker = w.start(identity, { facts: { ...FACTS, slots: 1 } });
    await worker.connected();
    const key = { repositoryId: "repo", environment: "script" as const, workerId: identity.workerId };
    const checks = w.store.environmentChecks();
    checks.setCurrent({ ...key, fingerprint: "f", imageId: "" });
    const record = (status: "failed" | "passed") => checks.record({ ...key, fingerprint: "f", imageId: "", startedAt: new Date().toISOString(), result: status === "failed" ? "failed" : "healthy", prerequisites: [{ id: "service:postgres", status, detail: READINESS }] });
    record("failed");
    return { ...w, promoted, record };
  }

  test("AC-35.1 AC-39.1 a job that waits for a clear worker names the failed prerequisite, is woken by the environment, and takes the worker once it passes", async () => {
    const { waitForWorker } = await import("../../src/tasks/worker-wait");
    const w = await failedWorker();
    const blocked = jobRequest("blocked", { origin: item("repo:1"), ...usesPostgres });
    let error: unknown;
    try { w.coordinator.take(blocked); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(NoWorkerError);
    const wait = waitForWorker(error as NoWorkerError) as { status: string; message: string; waitFor?: { topics: string[] } };
    expect(wait.status).toBe("pending");
    expect(wait.message).toContain(READINESS);
    expect(wait.waitFor?.topics).toContain("environment");
    // The failure recovers before the worker poll: the same job now takes the worker.
    w.record("passed");
    expect(w.coordinator.take(blocked).worker).toBe("pi");
  });

  test("AC-34 AC-37 AC-38 a job that does not use the failed service is eligible on the worker, and the job that does is turned away", async () => {
    const w = await failedWorker();
    expect(() => w.coordinator.take(jobRequest("uses", { origin: item("repo:1"), ...usesPostgres }))).toThrow("open environment problem");
    expect(w.coordinator.take(jobRequest("free", { origin: item("repo:2"), ...script })).worker).toBe("pi");
  });

  test("AC-37 AC-38 a promoted job turned away by the environment does not keep the worker's slot from an unrelated eligible job", async () => {
    const w = await failedWorker();
    w.promoted.set("repo:1", 1);
    expect(() => w.coordinator.take(jobRequest("blocked", { origin: item("repo:1"), ...usesPostgres }))).toThrow("open environment problem");
    expect(w.coordinator.take(jobRequest("free", { origin: item("repo:2"), ...script })).worker).toBe("pi");
  });
});
