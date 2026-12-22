import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { WORKER_PROTOCOL_VERSION } from "../../src/worker/protocol";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const open = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-workers-"));
  directories.push(directory);
  const store = await ConveyorStore.open(path.join(directory, "db.sqlite"));
  const join = (name: string, key: string) => {
    store.workers().createEnrollment(name, `hash-${key}`, new Date(Date.now() + 60_000).toISOString());
    return store.workers().join(`hash-${key}`, key)!;
  };
  return { store, join };
};

test("a lease records the step it was granted for, also after the worker was revoked", async () => {
  const { store, join } = await open();
  const workers = store.workers();
  const { id } = join("pi", "key");
  const origin = { repositoryId: "app", itemId: "app:7", stageId: "verify", stepId: "check" };
  expect(workers.hasRun(id, "app")).toBe(false);

  const first = workers.grantLease(id, "job-1", origin)!;
  expect(workers.activeLeases(id)).toEqual([{ ...first, origin }]);
  workers.endLease(id, first.id, "lost");
  workers.revoke(id);
  expect(workers.hasRun(id, "app")).toBe(true);
  expect(workers.hasRun(id, "other")).toBe(false);
  store.close();
});

describe("the steps of a worker", () => {
  const record = (store: ConveyorStore, worker: { id: string; name: string } | null, startedAt: string, kind: "agent" | "script" = "script") => {
    const executions = store.stepExecutions();
    const id = executions.start({ itemId: "app:7", stageId: "verify", stepId: "check", kind, machine: worker ? { kind: "worker", workerId: worker.id, name: worker.name } : { kind: "coordinator" } });
    store.sqlite().query("UPDATE step_executions SET started_at = ? WHERE id = ?").run(startedAt, id);
    return id;
  };

  test("come in pages, the newest first, with a stable order for equal start times, and only of that worker", async () => {
    const { store, join } = await open();
    const [a, b] = [join("a", "key-a"), join("b", "key-b")] as const;
    const ids = [
      record(store, a, "2026-10-20T10:00:00.000Z"), record(store, a, "2026-10-20T11:00:00.000Z", "agent"), record(store, a, "2026-10-20T12:00:00.000Z"),
      record(store, a, "2026-10-20T13:00:00.000Z", "agent"), record(store, a, "2026-10-20T13:00:00.000Z"),
    ];
    const other = [record(store, b, "2026-10-20T10:30:00.000Z"), record(store, b, "2026-10-20T12:30:00.000Z", "agent")];
    record(store, null, "2026-10-20T11:30:00.000Z");

    const pages: string[][] = [];
    let before: string | undefined;
    for (;;) {
      const page = store.stepExecutions().ofWorker(a.id, { limit: 2, ...(before ? { before } : {}) });
      pages.push(page.executions.map(({ id }) => id));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    const equal = [ids[3]!, ids[4]!].sort().reverse();
    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(pages.flat()).toEqual([...equal, ids[2]!, ids[1]!, ids[0]!]);
    expect(store.stepExecutions().ofWorker(b.id, { limit: 20 })).toMatchObject({ executions: [{ id: other[1] }, { id: other[0] }], nextBefore: null });
    expect(store.stepExecutions().ofWorker("unknown", { limit: 5 })).toEqual({ executions: [], nextBefore: null });
    expect(store.stepExecutions().ofWorker(a.id, { limit: 2, before: other[0]! })).toEqual({ executions: [], nextBefore: null });
    for (const limit of [0, 21, 1.5]) expect(() => store.stepExecutions().ofWorker(a.id, { limit })).toThrow("between 1 and 20");
    store.close();
  });

  test("keep the name they were recorded with after a revoke and when the name is used again", async () => {
    const { store, join } = await open();
    const first = join("pi", "key-1");
    const step = record(store, first, "2026-10-20T10:00:00.000Z");
    expect(store.workers().revoke(first.id)).toBe(true);
    const second = join("pi", "key-2");
    expect(second.id).not.toBe(first.id);
    const later = record(store, second, "2026-10-20T11:00:00.000Z");

    const executions = store.stepExecutions();
    expect(executions.ofWorker(first.id, { limit: 20 }).executions.map(({ id }) => id)).toEqual([step]);
    expect(executions.ofWorker(second.id, { limit: 20 }).executions.map(({ id }) => id)).toEqual([later]);
    // The name is a snapshot: a new name of the same worker does not reach it.
    store.sqlite().query("UPDATE workers SET name = 'renamed' WHERE id = ?").run(first.id);
    expect(executions.get(step)?.machine).toEqual({ kind: "worker", workerId: first.id, name: "pi" });
    store.close();
  });

  test("do not follow the lease: ending it as lost changes nothing of a step that ended done", async () => {
    const { store, join } = await open();
    const worker = join("pi", "key");
    const lease = store.workers().grantLease(worker.id, "job-1", { repositoryId: "app", itemId: "app:7", stageId: "verify", stepId: "check" })!;
    const id = record(store, worker, "2026-10-20T10:00:00.000Z");
    store.stepExecutions().finish(id, "done");
    store.workers().endLease(worker.id, lease.id, "lost");
    store.workers().revoke(worker.id);
    expect(store.stepExecutions().get(id)).toMatchObject({ outcome: "done", machine: { kind: "worker", workerId: worker.id, name: "pi" } });
    store.close();
  });
});

describe("the load reports of a worker", () => {
  const SAMPLE = { cpuLoad: 0.5, memoryUsedBytes: 4e9, memoryTotalBytes: 8e9, diskFreeBytes: 50e9, diskTotalBytes: 100e9 };
  const DAY = 24 * 3_600_000;
  const rows = (store: Awaited<ReturnType<typeof open>>["store"], workerId?: string) =>
    (store.sqlite().query("SELECT at FROM worker_load WHERE (?1 IS NULL OR worker_id = ?1) ORDER BY at").all(workerId ?? null) as { at: string }[]).map((row) => row.at);
  const iso = (time: number) => new Date(time).toISOString();

  test("AC-5.1: reports older than 7 days are deleted from the table, those inside are kept", async () => {
    const { store, join } = await open();
    const { id } = join("a", "key-a");
    const now = Date.now();
    const times = [now - 8 * DAY, now - 7 * DAY - 60_000, now - 6 * DAY - 23 * 3_600_000, now - 3_600_000];
    for (const time of times) store.workers().recordLoad(id, SAMPLE, iso(time));
    expect(rows(store)).toEqual([iso(times[2]!), iso(times[3]!)]);
    expect(store.workers().loadHistory(id, { from: iso(now - 30 * DAY), to: iso(now) }).map((load) => load.at)).toEqual([iso(times[2]!), iso(times[3]!)]);
    store.close();
  });

  test("AC-5.2: the old reports of a worker that stopped reporting are removed when another one reports", async () => {
    const { store, join } = await open();
    const a = join("a", "key-a");
    const b = join("b", "key-b");
    const now = Date.now();
    store.workers().recordLoad(a.id, SAMPLE, iso(now - 8 * DAY));
    expect(rows(store, a.id)).toHaveLength(1);
    store.workers().revoke(a.id);
    store.workers().recordLoad(b.id, SAMPLE, iso(now));
    expect(rows(store, a.id)).toEqual([]);
    expect(rows(store, b.id)).toEqual([iso(now)]);
    store.close();
  });

  test("AC-6.1: at most one report per minute is stored however fast a worker reports", async () => {
    const { store, join } = await open();
    const { id } = join("a", "key-a");
    const start = Date.now() - 3_600_000;
    for (let i = 0; i <= 120; i += 1) store.workers().recordLoad(id, { ...SAMPLE, cpuLoad: i }, iso(start + i * 5_000));
    const stored = rows(store, id).map(Date.parse);
    expect(stored.length).toBeLessThanOrEqual(11);
    for (let i = 1; i < stored.length; i += 1) expect(stored[i]! - stored[i - 1]!).toBeGreaterThanOrEqual(60_000);
    const latest = store.workers().get(id)!.load!;
    expect(latest.at).toBe(iso(stored.at(-1)!));
    expect(latest.cpuLoad).toBe(120);
    store.close();
  });

  test("AC-8.2: the history is by worker and time range, oldest first, both ends included", async () => {
    const { store, join } = await open();
    const a = join("a", "key-a");
    const b = join("b", "key-b");
    const start = Date.now() - 2 * 3_600_000;
    for (let i = 0; i < 30; i += 1) {
      store.workers().recordLoad(a.id, { ...SAMPLE, cpuLoad: i }, iso(start + i * 120_000));
      store.workers().recordLoad(b.id, { ...SAMPLE, cpuLoad: 100 + i }, iso(start + i * 120_000));
    }
    const middle = store.workers().loadHistory(a.id, { from: iso(start + 10 * 120_000), to: iso(start + 12 * 120_000) });
    expect(middle).toEqual([10, 11, 12].map((i) => ({ at: iso(start + i * 120_000), ...SAMPLE, cpuLoad: i })));
    expect(store.workers().loadHistory(a.id, { from: iso(start + 1_000), to: iso(start + 100_000) })).toEqual([]);
    expect(store.workers().loadHistory(b.id, { from: iso(start), to: iso(start) })).toEqual([{ at: iso(start), ...SAMPLE, cpuLoad: 100 }]);
    expect(store.workers().loadHistory("unknown", { from: iso(start), to: iso(start + 3_600_000) })).toEqual([]);
    store.close();
  });
});

describe("the timeline of a worker", () => {
  const facts = (version: string, extra: Record<string, unknown> = {}) => ({ protocol: WORKER_PROTOCOL_VERSION, version, architecture: "arm64" as const, slots: 2, engine: null, harnesses: {}, ...extra });
  const kinds = (entries: { kind: string }[]) => entries.map(({ kind }) => kind);

  test("AC-1.1, AC-2.1: connects, losses, drains and resumes, newest first and read by id", async () => {
    const { store, join } = await open();
    const workers = store.workers();
    const pi = join("pi", "k1");
    const kaveh = join("kaveh", "k2");
    workers.setPresence(pi.id, "connected", facts("1.0.0"));
    workers.setPresence(pi.id, "lost");
    workers.setPresence(pi.id, "connected", facts("1.0.0"));
    workers.setPresence(kaveh.id, "connected", facts("1.0.0"));
    expect(kinds(workers.timeline(pi.id))).toEqual(["connected", "lost", "connected"]);
    expect(workers.timeline(pi.id).every(({ at }) => new Date(at).toISOString() === at)).toBe(true);
    workers.setDrained(pi.id, true);
    workers.setDrained(pi.id, false);
    workers.setDrained(pi.id, true);
    workers.setPresence(pi.id, "lost");
    expect(kinds(workers.timeline(pi.id))).toEqual(["lost", "drained", "resumed", "drained", "connected", "lost", "connected"]);
    store.close();
  });

  test("AC-1.2, AC-2.2: changes only, and a re-enrolled name starts afresh", async () => {
    const { store, join } = await open();
    const workers = store.workers();
    const pi = join("pi", "k1");
    const kaveh = join("kaveh", "k2");
    workers.setPresence(pi.id, "connected", facts("1.0.0"));
    workers.setPresence(pi.id, "connected", facts("1.0.0"));
    workers.setPresence(pi.id, "lost");
    workers.setPresence(pi.id, "lost");
    expect(kinds(workers.timeline(pi.id))).toEqual(["lost", "connected"]);
    workers.setDrained(kaveh.id, false);
    workers.setDrained(kaveh.id, true);
    workers.setDrained(kaveh.id, true);
    expect(kinds(workers.timeline(kaveh.id))).toEqual(["drained"]);
    workers.revoke(pi.id);
    const again = join("pi", "k3");
    workers.setPresence(again.id, "connected", facts("1.0.0"));
    expect(kinds(workers.timeline(again.id))).toEqual(["connected"]);
    store.close();
  });

  test("AC-3.1, AC-3.2, AC-3.3, AC-3.5: a release change is recorded once, with before and after, and only when there is a before", async () => {
    const { store, join } = await open();
    const workers = store.workers();
    const releases = () => store.events().read({ limit: 100 }).filter(({ type }) => type === "worker.releaseChanged");
    const pi = join("pi", "k1");
    workers.setPresence(pi.id, "connected", facts("0.29.0"));
    expect(releases()).toHaveLength(0);
    workers.setPresence(pi.id, "lost");
    workers.setPresence(pi.id, "connected", facts("0.30.0"));
    expect(releases().map(({ payload }) => payload)).toEqual([{ workerId: pi.id, from: "0.29.0", to: "0.30.0" }]);
    expect(workers.timeline(pi.id).slice(0, 2)).toEqual([{ at: expect.any(String), kind: "connected" }, { at: expect.any(String), kind: "releaseChanged", from: "0.29.0", to: "0.30.0" }]);
    workers.setPresence(pi.id, "connected", facts("0.30.0"));
    expect(releases()).toHaveLength(1);

    // Same version, other facts: nothing; the facts still update.
    const arm = join("arm", "k2");
    workers.setPresence(arm.id, "connected", facts("0.30.0"));
    workers.setPresence(arm.id, "lost");
    workers.setPresence(arm.id, "connected", facts("0.30.0", { slots: 4, harnesses: { "claude-code": "2.1.0" } }));
    expect(releases()).toHaveLength(1);
    expect(workers.get(arm.id)!.facts).toMatchObject({ slots: 4 });
    expect(kinds(workers.timeline(arm.id))).toEqual(["connected", "lost", "connected"]);

    // A release change without a presence change; a call without facts records none.
    const kaveh = join("kaveh", "k3");
    workers.setPresence(kaveh.id, "connected", facts("0.29.0"));
    workers.setPresence(kaveh.id, "connected", facts("0.30.0"));
    workers.setPresence(kaveh.id, "lost");
    const own = store.events().read({ limit: 100 }).filter(({ payload }) => (payload as { workerId?: string }).workerId === kaveh.id).map(({ type }) => type);
    expect(own).toEqual(["worker.joined", "worker.presenceChanged", "worker.releaseChanged", "worker.presenceChanged"]);
    expect(workers.get(kaveh.id)!.facts!.version).toBe("0.30.0");
    store.close();
  });
});
