import { afterEach, describe, expect, jest, test } from "bun:test";
import { mkdtemp, readFile, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { joinCoordinator, type WorkerIdentity } from "../../src/worker/client";
import { signProof } from "../../src/worker/identity";
import { sampleLoad } from "../../src/worker/load";
import {
  coordinatorMessageSchema, LOAD_MAX_SAMPLES, LOAD_RETENTION_MS, MAX_CPU_LOAD, MAX_LOAD_BYTES, WORKER_LOAD_INTERVAL_MS, WORKER_PROTOCOL_VERSION, workerMessageSchema,
} from "../../src/worker/protocol";
import { jobRequest, until, WORKER_FACTS as FACTS, workerWorld } from "../support/worker-world";
import { advance, afterReactions } from "../support/wait";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const world = (options?: Parameters<typeof workerWorld>[1]) => workerWorld(cleanups, options);

const SAMPLE = { cpuLoad: 0.5, memoryUsedBytes: 4e9, memoryTotalBytes: 8e9, diskFreeBytes: 50e9, diskTotalBytes: 100e9 };
const REPORT = { type: "load", ...SAMPLE };

/** A raw socket speaking the protocol, standing in for any release of a worker. */
async function speak(w: Awaited<ReturnType<typeof world>>, identity: WorkerIdentity, facts: unknown = FACTS) {
  const socket = new WebSocket(w.url);
  const frames: { type: string; [key: string]: unknown }[] = [];
  const welcomed = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<number>();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as { type: string; nonce?: string };
    frames.push(message);
    if (message.type === "challenge") {
      socket.send(JSON.stringify({
        type: "hello", workerId: identity.workerId, facts, draining: false, leases: [],
        signature: signProof(identity.privateKey, identity.coordinator, message.nonce!, { hello: { workerId: identity.workerId } }),
      }));
    } else if (message.type === "welcome") welcomed.resolve();
  };
  socket.onclose = (event) => closed.resolve(event.code);
  cleanups.push(() => socket.close());
  await Promise.race([welcomed.promise, closed.promise.then((code) => { throw new Error(`closed ${code}`); })]);
  const send = (message: unknown) => socket.send(JSON.stringify(message));
  /** Sends a heartbeat and waits for its answer: everything sent before it was handled. */
  const sync = async (sequence = 0) => {
    const before = frames.filter((frame) => frame.type === "renewed").length;
    send({ type: "heartbeat", sequence, draining: false });
    await until(() => frames.filter((frame) => frame.type === "renewed").length > before);
  };
  return { socket, frames, send, sync, closed: closed.promise };
}

async function joined(w: Awaited<ReturnType<typeof world>>, name = "pi") {
  return joinCoordinator(w.url, w.enroll(name));
}

describe("a worker's load report", () => {
  test("AC-1.1: a connected worker sends its load, and the coordinator keeps it with its own time", async () => {
    const w = await world();
    const identity = await joined(w);
    const start = Date.now();
    await w.start(identity, { loadSampler: () => SAMPLE }).connected();
    await until(() => w.store.workers().get(identity.workerId)!.load !== null);
    const load = w.store.workers().get(identity.workerId)!.load!;
    expect(load).toEqual({ at: load.at, ...SAMPLE });
    expect(Date.parse(load.at)).toBeGreaterThanOrEqual(start);
    expect(Date.parse(load.at)).toBeLessThanOrEqual(Date.now());
  });

  test("AC-1.2: the real sampler measures this machine and its output passes the coordinator's validation", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "conveyor-load-"));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    const sample = await sampleLoad(folder);
    expect(workerMessageSchema.safeParse({ type: "load", ...sample }).success).toBe(true);
    expect(Number.isFinite(sample.cpuLoad) && sample.cpuLoad >= 0).toBe(true);
    expect(sample.memoryUsedBytes).toBeGreaterThan(0);
    expect(sample.memoryUsedBytes).toBeLessThanOrEqual(sample.memoryTotalBytes);
    expect(sample.diskFreeBytes).toBeGreaterThan(0);
    expect(sample.diskFreeBytes).toBeLessThanOrEqual(sample.diskTotalBytes);
    const disk = await statfs(folder);
    expect(sample.diskTotalBytes).toBe(disk.blocks * disk.bsize);
  });

  test("AC-1.3: the interval is at least a minute, also when a faster one is asked for", async () => {
    const w = await world({ heartbeatMs: 600_000 });
    const identity = await joined(w);
    let calls = 0;
    // The report timer runs on the test's fake clock: it is moved to just before the minimum, then to it.
    jest.useFakeTimers();
    await w.start(identity, { loadSampler: () => { calls += 1; return SAMPLE; }, loadIntervalMs: 10 }).connected();
    await until(() => w.store.workers().get(identity.workerId)!.load !== null);
    expect(WORKER_LOAD_INTERVAL_MS).toBeGreaterThanOrEqual(60_000);
    await advance(WORKER_LOAD_INTERVAL_MS - 1);
    expect(calls).toBe(1);
    // Nothing more was recorded one millisecond before the minimum.
    expect(w.store.workers().loadHistory(identity.workerId, { from: "1970-01-01T00:00:00.000Z", to: new Date(Date.now() + 1).toISOString() })).toHaveLength(1);
    await advance(1);
    await until(() => calls === 2);
    await until(() => w.store.workers().loadHistory(identity.workerId, { from: "1970-01-01T00:00:00.000Z", to: new Date(Date.now() + 1).toISOString() }).length === 2);
  });

  test("AC-1.4: a sampler that throws or returns nothing sends nothing and keeps the connection", async () => {
    for (const loadSampler of [() => { throw new Error("no statfs"); }, () => null]) {
      const w = await world({ heartbeatMs: 100 });
      const identity = await joined(w);
      let asked = 0;
      await w.start(identity, { loadSampler: () => { asked += 1; return loadSampler(); } }).connected();
      await until(() => asked >= 1);
      await afterReactions();
      expect(w.presence(identity.workerId)).toBe("connected");
      expect(w.store.workers().get(identity.workerId)!.load).toBeNull();
    }
  });
});

describe("the coordinator's message schema", () => {
  test("AC-2.1: it has no message type or field for load", () => {
    const shapes = Object.fromEntries(coordinatorMessageSchema.options.map((option) => [option.shape.type.value, Object.keys(option.shape)]));
    expect(shapes).toEqual({
      challenge: ["type", "nonce"], joined: ["type", "workerId"], welcome: ["type", "version", "heartbeatMs", "leaseMs", "keep", "repositories"],
      refused: ["type", "code", "reason", "version"], renewed: ["type", "sequence", "jobs"], stop: ["type", "leaseId"],
    });
  });

  test("AC-2.2: the coordinator answers a load report with nothing", async () => {
    const w = await world();
    const peer = await speak(w, await joined(w));
    for (let i = 0; i < 3; i += 1) peer.send({ ...REPORT, cpuLoad: i / 10 });
    await peer.sync();
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    const after = peer.frames.slice(peer.frames.findIndex((frame) => frame.type === "welcome") + 1);
    expect(after).toEqual([{ type: "renewed", sequence: 0, jobs: 0 }]);
  });
});

describe("a worker without load values", () => {
  test("AC-3.1: a worker that reports no load completes the handshake and is listed with no load", async () => {
    const w = await world({ heartbeatMs: 100 });
    const identity = await joined(w);
    const peer = await speak(w, identity, { ...FACTS, protocol: WORKER_PROTOCOL_VERSION });
    expect(peer.frames.some((frame) => frame.type === "refused")).toBe(false);
    for (let sequence = 0; sequence < 6; sequence += 1) {
      await peer.sync(sequence);
      expect(w.presence(identity.workerId)).toBe("connected");
    }
    expect(w.store.workers().get(identity.workerId)!.load).toBeNull();
  });
});

describe("validation of a report", () => {
  const invalid: [string, Record<string, unknown>][] = [
    ["a negative cpuLoad", { cpuLoad: -0.1 }],
    ["a cpuLoad that is text", { cpuLoad: "NaN" }],
    ["a cpuLoad that is null (what JSON makes of NaN and Infinity)", { cpuLoad: null }],
    ["a negative memoryUsedBytes", { memoryUsedBytes: -1 }],
    ["a negative diskFreeBytes", { diskFreeBytes: -1 }],
    ["a huge cpuLoad", { cpuLoad: 1e300 }],
    ["a huge memoryTotalBytes", { memoryTotalBytes: 1e300 }],
    ["a huge diskTotalBytes", { diskTotalBytes: 1e300 }],
    ["more memory in use than there is", { memoryUsedBytes: 9e9 }],
    ["more free disk than there is", { diskFreeBytes: 150e9 }],
    ["a missing field", { diskTotalBytes: undefined }],
    ["an unknown field", { uptime: 5 }],
  ];

  test("AC-4.1: each kind of invalid value is refused and nothing is stored", async () => {
    const w = await world();
    for (const [, change] of invalid) {
      const message = { ...REPORT, ...change };
      expect(workerMessageSchema.safeParse(JSON.parse(JSON.stringify(message))).success).toBe(false);
      const identity = await joined(w, "pi");
      const peer = await speak(w, identity);
      peer.send(message);
      await peer.closed;
      expect(w.store.workers().get(identity.workerId)!.load).toBeNull();
      expect(w.store.workers().loadHistory(identity.workerId, { from: "1970-01-01T00:00:00.000Z", to: "2999-01-01T00:00:00.000Z" })).toEqual([]);
      w.store.workers().revoke(identity.workerId);
    }
    const identity = await joined(w, "pi");
    const peer = await speak(w, identity);
    peer.send(REPORT);
    await peer.sync();
    expect(w.store.workers().get(identity.workerId)!.load).toMatchObject(SAMPLE);
  });

  test("AC-4.2: the bounds are inclusive and zero is legal", () => {
    const parse = (change: Record<string, unknown>) => workerMessageSchema.safeParse({ ...REPORT, ...change }).success;
    expect(parse({ memoryUsedBytes: 0, diskFreeBytes: 0 })).toBe(true);
    expect(parse({ memoryUsedBytes: 8e9 })).toBe(true);
    expect(parse({ diskFreeBytes: 100e9 })).toBe(true);
    expect(parse({ memoryTotalBytes: MAX_LOAD_BYTES, diskTotalBytes: MAX_LOAD_BYTES })).toBe(true);
    expect(parse({ cpuLoad: MAX_CPU_LOAD })).toBe(true);
    expect(parse({ memoryTotalBytes: MAX_LOAD_BYTES + 1 })).toBe(false);
    expect(parse({ diskTotalBytes: MAX_LOAD_BYTES + 1 })).toBe(false);
    expect(parse({ cpuLoad: MAX_CPU_LOAD + 0.001 })).toBe(false);
  });

  test("AC-4.3: a report before the handshake ends the connection, and the store refuses invalid values itself", async () => {
    const w = await world();
    const socket = new WebSocket(w.url);
    const code = await new Promise<number>((resolve) => {
      socket.onmessage = () => socket.send(JSON.stringify(REPORT));
      socket.onclose = (event) => resolve(event.code);
    });
    expect(code).toBe(1002);
    const identity = await joined(w);
    const at = new Date().toISOString();
    for (const bad of [{ ...SAMPLE, cpuLoad: -1 }, { ...SAMPLE, memoryUsedBytes: 9e9 }, { ...SAMPLE, diskFreeBytes: -5 }, { ...SAMPLE, diskFreeBytes: 150e9 }]) {
      expect(w.store.workers().recordLoad(identity.workerId, bad, at)).toBe(false);
    }
    expect(w.store.workers().get(identity.workerId)!.load).toBeNull();
  });
});

describe("the bound on stored reports", () => {
  test("AC-6.2: a flooding worker has one report stored, and the bound is the documented number", async () => {
    const w = await world();
    const identity = await joined(w);
    const peer = await speak(w, identity);
    for (let i = 0; i < 200; i += 1) peer.send({ ...REPORT, cpuLoad: i / 100 });
    await peer.sync();
    const history = w.store.workers().loadHistory(identity.workerId, { from: "1970-01-01T00:00:00.000Z", to: "2999-01-01T00:00:00.000Z" });
    expect(history).toHaveLength(1);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    expect(w.presence(identity.workerId)).toBe("connected");

    expect(LOAD_RETENTION_MS).toBe(7 * 24 * 3600 * 1000);
    expect(LOAD_MAX_SAMPLES).toBe(10_081);
    const feed = await joined(w, "arm");
    const end = Date.now();
    // One transaction around the feed only saves the disk syncs of 11,000 writes.
    w.store.sqlite().transaction(() => {
      for (let minute = 8 * 24 * 60; minute >= 0; minute -= 1) w.store.workers().recordLoad(feed.workerId, SAMPLE, new Date(end - minute * 60_000).toISOString());
    })();
    const rows = (w.store.sqlite().query("SELECT COUNT(*) AS n FROM worker_load WHERE worker_id = ?").get(feed.workerId) as { n: number }).n;
    expect(rows).toBeLessThanOrEqual(LOAD_MAX_SAMPLES);
    expect(rows).toBeGreaterThan(10_000);
  });

  test("AC-6.3: the documentation states the rate, retention, bound, display-only use and the mixed-release case", async () => {
    const docs = (await readFile(path.join(import.meta.dir, "../../docs/workers.md"), "utf8")).replace(/\s+/g, " ");
    expect(docs).toContain("at most one report per minute");
    expect(docs).toContain("7 days");
    expect(docs).toContain(String(LOAD_MAX_SAMPLES));
    expect(docs).toMatch(/display only/i);
    expect(docs).toMatch(/never influence which worker runs a job/i);
    expect(docs).toMatch(/older coordinator[^.]*closes the connection/i);
    expect(docs).toMatch(/same protocol version/i);
    expect(docs).toMatch(/follows the coordinator's release/i);
    expect(docs).toContain("Releases that differ in the worker protocol cannot connect, so the worker then gets no jobs until it has upgraded.");
  });
});

describe("load never decides anything", () => {
  const MAXED = { cpuLoad: MAX_CPU_LOAD, memoryUsedBytes: 8e9, memoryTotalBytes: 8e9, diskFreeBytes: 0, diskTotalBytes: 100e9 };
  const IDLE = { cpuLoad: 0, memoryUsedBytes: 0, memoryTotalBytes: 8e9, diskFreeBytes: 100e9, diskTotalBytes: 100e9 };

  async function pair(loads: { arm?: typeof MAXED; pi?: typeof MAXED }) {
    const w = await world();
    const ids: Record<string, string> = {};
    for (const name of ["arm", "pi"] as const) {
      const identity = await joined(w, name);
      ids[name] = identity.workerId;
      await w.start(identity).connected();
      const load = loads[name];
      if (load) w.store.workers().recordLoad(identity.workerId, load, new Date().toISOString());
    }
    await until(() => Object.values(ids).every((id) => w.presence(id) === "connected"));
    return { w, ids };
  }

  test("AC-7.1: the chosen worker is the same whatever the workers reported, and a full machine still accepts jobs", async () => {
    const chosen: string[] = [];
    for (const loads of [{}, { arm: MAXED, pi: IDLE }, { arm: IDLE, pi: MAXED }]) {
      const { w, ids } = await pair(loads);
      chosen.push(w.coordinator.take(jobRequest("job-1")).worker);
      expect(w.coordinator.accepts(ids.arm!) && w.coordinator.accepts(ids.pi!)).toBe(true);
    }
    expect(new Set(chosen).size).toBe(1);
  });

  test("AC-7.2: leases are handled the same with extreme load", async () => {
    const outcomes: unknown[] = [];
    for (const loaded of [false, true]) {
      const w = await world();
      const identity = await joined(w);
      await w.start(identity).connected();
      if (loaded) w.store.workers().recordLoad(identity.workerId, MAXED, new Date().toISOString());
      const first = w.coordinator.grant(identity.workerId, "job-1");
      const second = w.coordinator.grant(identity.workerId, "job-2");
      const third = w.coordinator.grant(identity.workerId, "job-3");
      w.store.workers().endLease(identity.workerId, first!.id, "released");
      const fourth = w.coordinator.grant(identity.workerId, "job-4");
      outcomes.push([first !== null, second !== null, third, fourth !== null]);
    }
    expect(outcomes[0]).toEqual([true, true, null, true]);
    expect(outcomes[1]).toEqual(outcomes[0]);
  });
});
