import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { joinCoordinator, WorkerClient, WorkerRefusedError, type WorkerClientOptions, type WorkerIdentity } from "../../src/worker/client";
import { WorkerCoordinator, type WorkerCoordinatorOptions } from "../../src/worker/coordinator";
import { hashEnrollmentToken, newEnrollmentToken, newWorkerKey } from "../../src/worker/identity";
import { coordinatorUrl, WORKER_PATH, WORKER_PROTOCOL_VERSION, type WorkerFacts } from "../../src/worker/protocol";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const FACTS: WorkerFacts = { protocol: WORKER_PROTOCOL_VERSION, version: "1.0.0", architecture: "arm64", slots: 2, engine: { name: "podman", version: "4.9.3" }, harnesses: { "claude-code": "2.1.0" } };

/** Waits for a condition; the limit only guards against a hang. */
async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 20_000) throw new Error("the condition never held");
    await Bun.sleep(5);
  }
}

/** A coordinator behind a proxy that can be cut, as a reverse proxy or the network would. */
async function world(options: Partial<Pick<WorkerCoordinatorOptions, "heartbeatMs" | "leaseMs" | "onStream">> = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-worker-"));
  const store = await ConveyorStore.open(path.join(directory, "db.sqlite"));
  let up = true;
  let target = 0;
  const pipes = new Set<net.Socket>();
  const proxy = net.createServer((client) => {
    if (!up) return void client.destroy();
    const upstream = net.connect(target, "127.0.0.1");
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      pipes.add(from);
      from.on("error", () => to.destroy()).on("close", () => { pipes.delete(from); to.destroy(); }).pipe(to);
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = `ws://127.0.0.1:${(proxy.address() as net.AddressInfo).port}${WORKER_PATH}`;
  const coordinate = () => {
    const coordinator = new WorkerCoordinator({ workers: store.workers(), url, heartbeatMs: 25, leaseMs: 60_000, ...options });
    target = Number(new URL(coordinator.listen({ hostname: "127.0.0.1", port: 0 }).url).port);
    return coordinator;
  };
  const coordinator = coordinate();
  cleanups.push(async () => {
    await coordinator.close();
    for (const pipe of pipes) pipe.destroy();
    proxy.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const enroll = (name = "pi", ttlMs = 60_000) => {
    const token = newEnrollmentToken();
    expect(store.workers().createEnrollment(name, hashEnrollmentToken(token), new Date(Date.now() + ttlMs).toISOString())).toBe(true);
    return token;
  };
  const start = (identity: WorkerIdentity, more: Partial<WorkerClientOptions> = {}) => {
    const stop = new AbortController();
    const client = new WorkerClient({ identity, facts: FACTS, retryMs: [5], ...more });
    const ended = client.run(stop.signal);
    ended.catch(() => undefined);
    cleanups.push(async () => { stop.abort(); await ended.catch(() => undefined); });
    return { client, ended, stop };
  };
  const presence = (id: string) => store.workers().get(id)?.presence;
  return {
    store, coordinator, url, enroll, start, presence, coordinate,
    direct: () => `http://127.0.0.1:${target}`,
    cut: () => { up = false; for (const pipe of pipes) pipe.destroy(); },
    restore: () => { up = true; },
  };
}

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
    const w = await world({ onStream: (workerId, stream) => void stream.write(new TextEncoder().encode(`hello ${workerId}`)).then(() => stream.end()) });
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
    await until(() => w.presence(identity.workerId) === "connected");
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
    const w = await working({ leaseMs: 1_000 });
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

  test("a restarted coordinator keeps the jobs of a worker that returns", async () => {
    const w = await working();
    await w.coordinator.close();
    const next = w.coordinate();
    cleanups.push(() => next.close());
    await until(() => next.accepts(w.identity.workerId));
    expect(w.store.workers().activeLeases()).toEqual([w.lease]);
    expect(w.stops).toEqual([]);
  });
});
