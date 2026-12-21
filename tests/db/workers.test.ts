import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";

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
