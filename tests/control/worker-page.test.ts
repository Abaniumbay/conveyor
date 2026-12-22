import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ControlSources } from "../../src/app/control-sources";
import { CommandBus } from "../../src/commands/bus";
import { createControlHandler, type ControlInfo } from "../../src/control/server";
import type { ExecutionOutcome } from "../../src/db/step-executions";
import { ConveyorStore } from "../../src/db/store";
import { BUILD } from "../../src/version";
import { WorkerCoordinator } from "../../src/worker/coordinator";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ITEM = "github:owner/my-app#31";

/** The control handler over a real store, built as the worker tests build it: only the store and the command bus. */
async function world(options: { endpoint?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-control-worker-page-"));
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  store.upsertIssue({ id: ITEM, repositoryId: "repo", sourceNumber: 31, sourceUrl: "https://example.com/31", title: "Runs on workers", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z" });
  const workers = options.endpoint === false ? undefined : new WorkerCoordinator({ workers: store.workers(), url: "ws://127.0.0.1:1/worker", heartbeatMs: 2_000, leaseMs: 60_000, machines: {}, repositories: () => ["repo"], visibility: () => "private", version: BUILD.version });
  // The worker routes read only the store and the command bus.
  const sources: Pick<ControlSources, "store" | "commands"> = { store, commands: new CommandBus(store.events()) };
  const handler = createControlHandler(sources as ControlSources, { home: root, supervised: false } as ControlInfo, { workers });
  cleanups.push(async () => {
    await workers?.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  let joined = 0;
  const join = (name: string) => {
    joined += 1;
    store.workers().createEnrollment(name, `hash-${joined}`, new Date(Date.now() + 60_000).toISOString());
    return store.workers().join(`hash-${joined}`, `key-${joined}`)!;
  };
  /** A script step on a worker, started at `startedAt`; `outcome` null leaves it running. */
  const step = (worker: { id: string; name: string }, startedAt: string, outcome: ExecutionOutcome | null = "done") => {
    const id = store.stepExecutions().start({ itemId: ITEM, stageId: "verify", stepId: "check", kind: "script", machine: { kind: "worker", workerId: worker.id, name: worker.name } });
    store.sqlite().query("UPDATE step_executions SET started_at = ? WHERE id = ?").run(startedAt, id);
    if (outcome) store.stepExecutions().finish(id, outcome);
    return id;
  };
  /** An agent run on a worker, recorded as its execution is. */
  const agent = (worker: { id: string; name: string }, runId: string, startedAt: string, outcome: ExecutionOutcome) => {
    store.createRun({ id: runId, issueId: ITEM, stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: "h", startedAt });
    const id = store.stepExecutions().start({ itemId: ITEM, stageId: "implementation", stepId: "implement", kind: "agent", runId, machine: { kind: "worker", workerId: worker.id, name: worker.name } });
    store.sqlite().query("UPDATE step_executions SET started_at = ? WHERE id = ?").run(startedAt, id);
    store.stepExecutions().finish(id, outcome);
    return id;
  };
  const get = async (target: string) => {
    const response = await handler(new Request(`http://x${target}`));
    return { status: response.status, text: await response.text() };
  };
  return { store, join, step, agent, get };
}

describe("GET /v1/workers/<name>", () => {
  test("returns the worker and the steps it ran, newest first, with the fields of the dashboard's page, without its key, and not the steps of an earlier worker of that name", async () => {
    const w = await world();
    const early = w.join("pi");
    w.step(early, "2026-12-20T08:00:00Z");
    w.store.workers().revoke(early.id);
    const pi = w.join("pi");
    const arm = w.join("arm");
    const first = w.step(pi, "2026-12-20T10:00:00Z", "done");
    const second = w.step(pi, "2026-12-20T11:00:00Z", "failed");
    const interrupted = w.step(pi, "2026-12-20T11:30:00Z", null);
    w.store.stepExecutions().interruptUnfinished();
    const agent = w.agent(pi, "run-1", "2026-12-20T11:45:00Z", "done");
    const third = w.step(pi, "2026-12-20T12:00:00Z", "lost");
    w.step(arm, "2026-12-20T13:00:00Z");
    w.store.workers().grantLease(pi.id, "orphan");
    const { status, text } = await w.get("/v1/workers/pi");
    expect(status).toBe(200);
    const body = JSON.parse(text) as { worker: Record<string, unknown>; steps: Array<{ id: string; kind: string; outcome: string }>; nextBefore: string | null };
    expect(Object.keys(body.worker).sort()).toEqual(["architecture", "drained", "id", "jobs", "leases", "name", "presence", "problems", "since", "slots"]);
    expect(body.worker).toMatchObject({ id: pi.id, name: "pi", presence: "lost", leases: 1, jobs: [], drained: false });
    expect(body.steps.map(({ id, kind, outcome }) => [id, kind, outcome])).toEqual([
      [third, "script", "lost"], [agent, "agent", "done"], [interrupted, "script", "interrupted"], [second, "script", "failed"], [first, "script", "done"],
    ]);
    expect(body.nextBefore).toBeNull();
    expect(text).not.toContain("publicKey");
    expect(text).not.toContain("key-2");
  });

  test("carries the timeline beside the worker and its steps, newest first, without the key and without a revoked worker's events", async () => {
    const w = await world();
    const early = w.join("pi");
    const facts = { protocol: 1, version: BUILD.version, architecture: "x64", slots: 2, engine: null, harnesses: {} } as const;
    w.store.workers().setPresence(early.id, "connected", { ...facts, version: "0.1.0" });
    w.store.workers().setDrained(early.id, true);
    w.store.workers().revoke(early.id);
    const pi = w.join("pi");
    w.store.workers().setPresence(pi.id, "connected", facts);
    w.store.workers().setDrained(pi.id, true);
    w.store.workers().setPresence(pi.id, "lost");
    w.step(pi, "2026-12-20T10:00:00Z");
    w.step(pi, "2026-12-20T11:00:00Z", "failed");
    const { status, text } = await w.get("/v1/workers/pi");
    expect(status).toBe(200);
    const body = JSON.parse(text) as { worker: unknown; steps: unknown[]; nextBefore: unknown; timeline: Array<{ at: string; kind: string }> };
    expect(Object.keys(body).sort()).toEqual(["nextBefore", "steps", "timeline", "worker"]);
    expect(body.steps).toHaveLength(2);
    expect(body.timeline.map(({ kind }) => kind)).toEqual(["lost", "drained", "connected"]);
    for (const entry of body.timeline) expect(new Date(entry.at).toISOString()).toBe(entry.at);
    expect(text).not.toContain("publicKey");
    expect(text).not.toContain("key-2");
    expect(text).not.toContain("hash-2");
  });

  test("an unknown name has no page, and without a worker endpoint it says so", async () => {
    const w = await world();
    const missing = await w.get("/v1/workers/ghost");
    expect(missing.status).toBe(404);
    expect(missing.text).toContain("no worker is named ghost");
    expect((await w.get("/v1/workers")).status).toBe(200);
    const none = await world({ endpoint: false });
    const refused = await none.get("/v1/workers/pi");
    expect(refused.status).toBe(409);
    expect(refused.text).toContain("no worker endpoint is configured");
  });

  test("pages the same way as the dashboard: twenty steps and a cursor, then the rest, and a bad or foreign cursor is handled", async () => {
    const w = await world();
    const pi = w.join("pi");
    const arm = w.join("arm");
    const ids = Array.from({ length: 25 }, (_, index) => w.step(pi, `2026-12-20T10:${String(index).padStart(2, "0")}:00Z`));
    const foreign = w.step(arm, "2026-12-20T11:00:00Z");
    const first = JSON.parse((await w.get("/v1/workers/pi")).text) as { steps: Array<{ id: string }>; nextBefore: string | null };
    expect(first.steps).toHaveLength(20);
    expect(first.nextBefore).not.toBeNull();
    const second = JSON.parse((await w.get(`/v1/workers/pi?before=${first.nextBefore}`)).text) as { steps: Array<{ id: string }>; nextBefore: string | null };
    expect(second.steps).toHaveLength(5);
    expect(second.nextBefore).toBeNull();
    const seen = [...first.steps, ...second.steps].map(({ id }) => id);
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(seen).toHaveLength(25);

    expect((await w.get("/v1/workers/pi?before=a%2Fb")).status).toBe(400);
    expect((await w.get(`/v1/workers/pi?before=${"x".repeat(101)}`)).status).toBe(400);
    for (const before of [foreign, "missing-id"]) {
      const response = await w.get(`/v1/workers/pi?before=${before}`);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text)).toMatchObject({ steps: [], nextBefore: null });
    }
  });
});
