import { afterEach, describe, expect, test } from "bun:test";

import { labelDefinitions, RepositorySync } from "../../src/app/repository-sync";
import { ConsoleSink, log, type LogRecord } from "../../src/log/logger";
import { RepositoryPausedError } from "../../src/core/repository-pause";
import type { EventType, StoredEvent } from "../../src/events/catalogue";
import type { SourceIssue } from "../../src/source/types";
import { itemWorld, type ItemWorld } from "../support/item-world";
import { finishedIdsRead, plansOf, recordStatements, rowsRead, seedFinishedHistory, unindexedScans } from "../support/finished-history";
import { until as waitUntil, afterReactions } from "../support/wait";

let opened: ItemWorld | null = null;
afterEach(async () => { await opened?.close(); opened = null; });

async function setup(options: { webhook?: boolean } = {}) {
  const world = await itemWorld();
  opened = world;
  const calls = {
    purged: [] as string[], scheduled: 0, refreshed: [] as string[][], relationships: [] as Array<number[] | null>,
    forgotten: [] as number[][], interrupts: 0, resumedPurges: 0, labels: 0, registered: 0, created: [] as string[],
    recovered: [] as string[], scratch: 0, answers: 0, ciEvents: [] as string[], listings: [] as Array<string | undefined>,
    order: [] as string[], issueReads: [] as string[], provenance: [] as number[],
  };
  const failures = { issue: null as number | null, listing: null as Error | null, labels: null as Error | null, relationships: null as Error | null, relationshipGate: null as Promise<void> | null, gone: new Set<number>() };
  const source = {
    ...world.items.client,
    listIssues: async (_address: string, listing?: { since?: string }) => {
      calls.listings.push(listing?.since);
      if (failures.listing) throw failures.listing;
      return [...world.items.issues.values()].map((issue) => ({ ...issue, labels: [...issue.labels] }));
    },
    getIssue: async (address: string, number: number) => {
      calls.issueReads.push(`read ${number}`);
      if (failures.issue === number) throw new Error("HTTP 502: Bad Gateway");
      if (failures.gone.has(number)) throw Object.assign(new Error("HTTP 404: Not Found"), { issueGone: true });
      return world.items.client.getIssue(address, number);
    },
    forgetIssue: (_address: string, number: number) => { calls.issueReads.push(`forget ${number}`); },
    getIssueProvenance: async (_address: string, number: number) => (calls.provenance.push(number), { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }),
    ensureLabels: async () => {
      calls.labels += 1;
      if (failures.labels) throw failures.labels;
    },
    createIssue: async (input: { title: string; body: string; labels: readonly string[] }): Promise<SourceIssue> => {
      calls.created.push(input.title);
      return world.items.add(world.items.issues.size + 1, [...input.labels]);
    },
    repositoryVisibility: async () => "private" as const,
    getIssueFieldValues: async () => ({}),
    forgetRepository: () => {},
  };
  const sync = new RepositorySync({
    config: world.config,
    store: world.store,
    source,
    fencedSource: () => source,
    trust: { isTrusted: async () => true },
    webhooks: {
      url: () => options.webhook ? "https://conveyor.example.com/webhook" : null,
      register: async () => { calls.registered += 1; },
      redeliverMissed: async () => 0,
      ping: async () => true,
    },
    purge: async (issueId) => { calls.purged.push(issueId); },
    resumePurges: () => { calls.resumedPurges += 1; },
    interruptIneligibleRuns: () => { calls.interrupts += 1; return []; },
    runsEnded: async () => {},
    schedule: () => { calls.scheduled += 1; calls.order.push("schedule"); },
    refreshStatusComments: (issueIds) => { calls.refreshed.push([...issueIds]); calls.order.push("refresh"); },
    restoreFeedback: () => {},
    relabelOldPausedItems: async () => {}, upgradeLegacyApprovals: async () => {},
    reconcileRelationships: async (_repositoryId, _address, scope) => {
      calls.relationships.push(scope === null ? null : [...scope]);
      if (failures.relationshipGate) await failures.relationshipGate;
      if (failures.relationships) throw failures.relationships;
      calls.order.push("relationships");
    },
    forgetRelationships: (_repositoryId, numbers) => { calls.forgotten.push([...numbers]); },
    backfillCiIndicators: async () => {},
    applyCiEvent: async (_repositoryId, event) => { calls.ciEvents.push(event.type); },
    wakeClearedFollowUps: () => {},
    restorePendingStatus: () => {},
    recoverClosedItem: async (_repositoryId, issue) => { calls.recovered.push(issue.id); },
    recoverPendingScheduledAnswers: () => { calls.answers += 1; },
    recoverWorkspaceScratch: async () => { calls.scratch += 1; },
    eventsSettled: async () => {},
    shuttingDown: () => false,
    itemFields: (issueId) => ({ item: issueId }),
  });
  const events = (type: EventType) => world.store.events().read({ type }).map((event) => event.payload);
  return { world, sync, calls, failures, events };
}

let sequence = 0;
function observation<T extends EventType>(type: T, payload: StoredEvent<T>["payload"]): StoredEvent {
  sequence += 1;
  return {
    seq: sequence, type, class: "ingest", source: "github", causationSeq: null, occurredAt: new Date().toISOString(),
    repositoryId: "repo", issueId: null, actor: { kind: "webhook", id: `delivery-${sequence}` }, correlationId: null, payload,
  } as StoredEvent;
}

describe("repository locks", () => {
  test("syncs of one repository run one at a time and a sync inside one joins it", async () => {
    const { sync } = await setup();
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = sync.withRepositoryLock("repo", async () => {
      order.push("first");
      await sync.withRepositoryLock("repo", async () => { order.push("nested"); });
      await held;
      order.push("first done");
    });
    const second = sync.withRepositoryLock("repo", async () => { order.push("second"); });
    const other = sync.withRepositoryLock("other", async () => { order.push("other"); });
    await other;
    await afterReactions();
    expect(order).toEqual(["first", "nested", "other"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "nested", "other", "first done", "second"]);
  });

  test("work started outside the locks waits for the repository like any other sync", async () => {
    const { sync } = await setup();
    const order: string[] = [];
    let inner: Promise<void> | undefined;
    await sync.withRepositoryLock("repo", async () => {
      inner = sync.outsideLocks(() => sync.withRepositoryLock("repo", async () => { order.push("outside"); }));
      await afterReactions();
      order.push("held");
    });
    await inner;
    expect(order).toEqual(["held", "outside"]);
  });
});

describe("reconciling", () => {
  test("a full pass records the source's items, reads all relationships and marks the service reconciled", async () => {
    const { world, sync, calls, events } = await setup();
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    expect(sync.ready()).toBe(false);
    await sync.reconcileAll();
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "implementation" });
    expect(calls.listings).toEqual([undefined]);
    expect(calls.relationships).toEqual([null]);
    expect(events("repository.reconciled")).toEqual([{ issueNumbers: null }]);
    expect(events("service.reconciled")).toEqual([{ failed: 0 }]);
    expect(world.store.repositoryTrustStatus("repo")).toMatchObject({ visibility: "private" });
    expect(sync.lastReconciledAt).not.toBeNull();
    expect(sync.ready()).toBe(true);
    expect(calls.resumedPurges).toBe(1);
    expect(calls.answers).toBe(1);
  });

  test("a failed pass keeps the repository's error until a pass succeeds", async () => {
    const { sync, failures, events } = await setup();
    failures.listing = new Error("GitHub is down");
    await sync.reconcileAll();
    await sync.reconcileAll();
    expect(sync.reconcileErrors.get("repo")).toBe("GitHub is down");
    expect(sync.repositoryReady("repo")).toBe(false);
    expect(sync.ready()).toBe(false);
    expect(sync.startupStatus()).toEqual({ state: "degraded", repository: "repo", phase: null });
    failures.listing = null;
    await sync.reconcileAll();
    expect(sync.repositoryReady("repo")).toBe(true);
    expect(events("repository.healthChanged")).toEqual([
      { check: "reconcile", healthy: false },
      { check: "reconcile", healthy: true },
    ]);
  });

  test("a periodic pass skips a repository whose webhook Conveyor manages and records nothing", async () => {
    const { sync, calls, events } = await setup({ webhook: true });
    await sync.reconcileAll({ skipFresh: true });
    expect(calls.listings).toEqual([]);
    expect(events("service.reconciled")).toEqual([]);
    expect(calls.resumedPurges).toBe(1);
  });

  test("a periodic pass reads afresh only the items of a webhook repository that wait for their new stage's labels", async () => {
    const { world, sync, calls, events } = await setup({ webhook: true });
    const seed = (number: number, status: string, projection: { stage: string; state: string }) => {
      world.items.add(number, ["conveyor", "conveyor:review"]);
      world.seed(number, projection);
      world.store.setStageState({ issueId: `issue-${number}`, stageId: "review", status, feedbackCycle: 0, configHash: "h" });
    };
    seed(1, "awaiting-source", { stage: "implementation", state: "active" });
    seed(2, "running", { stage: "review", state: "active" });
    seed(3, "awaiting-source", { stage: "review", state: "paused" });
    seed(4, "error", { stage: "review", state: "active" });

    await sync.reconcileAll({ skipFresh: true });

    // The held copy is dropped before the read: it can miss a change whose delivery was lost.
    expect(calls.issueReads).toEqual(["forget 1", "read 1"]);
    expect(calls.listings).toEqual([]);
    expect(events("service.reconciled")).toEqual([]);
    expect([1, 2, 3, 4].map((number) => world.store.getStageState(`issue-${number}`)?.status)).toEqual(["ready", "running", "awaiting-source", "error"]);

    await sync.reconcileAll({ skipFresh: true });
    expect(calls.issueReads).toEqual(["forget 1", "read 1"]);
  });

  test("an item waiting for its new stage's labels that cannot be read is read again on the next pass and holds back no other", async () => {
    const { world, sync, calls, failures } = await setup({ webhook: true });
    for (const number of [1, 2]) {
      world.items.add(number, ["conveyor", "conveyor:review"]);
      world.seed(number, { stage: "implementation", state: "active" });
      world.store.setStageState({ issueId: `issue-${number}`, stageId: "review", status: "awaiting-source", feedbackCycle: 0, configHash: "h" });
    }
    const status = (number: number) => world.store.getStageState(`issue-${number}`)?.status;
    failures.issue = 1;

    await sync.reconcileAll({ skipFresh: true });
    expect([status(1), status(2)]).toEqual(["awaiting-source", "ready"]);
    expect(sync.repositoryReady("repo")).toBe(true);

    failures.issue = null;
    await sync.reconcileAll({ skipFresh: true });
    expect(status(1)).toBe("ready");
    expect(calls.issueReads).toEqual(["forget 1", "read 1", "forget 2", "read 2", "forget 1", "read 1"]);
  });

  test("an item a delivery settles while the periodic pass waits for the repository is not read", async () => {
    const { world, sync, calls } = await setup({ webhook: true });
    world.items.add(1, ["conveyor", "conveyor:review"]);
    world.seed(1, { stage: "implementation", state: "active" });
    const setStatus = (status: string) => world.store.setStageState({ issueId: "issue-1", stageId: "review", status, feedbackCycle: 0, configHash: "h" });
    setStatus("awaiting-source");

    let pass!: Promise<void>;
    await sync.withRepositoryLock("repo", async () => {
      pass = sync.outsideLocks(() => sync.reconcileAll({ skipFresh: true }));
      await afterReactions();
      setStatus("ready");
    });
    await pass;

    expect(calls.issueReads).toEqual([]);
  });

  test("a periodic pass reads no waiting item of a paused repository", async () => {
    const { world, sync, calls } = await setup({ webhook: true });
    world.items.add(1, ["conveyor", "conveyor:review"]);
    world.seed(1, { stage: "implementation", state: "active" });
    world.store.setStageState({ issueId: "issue-1", stageId: "review", status: "awaiting-source", feedbackCycle: 0, configHash: "h" });
    world.store.pauseRepository("repo", "operator", "Maintenance");

    await sync.reconcileAll({ skipFresh: true });

    expect(calls.issueReads).toEqual([]);
  });

  test("a webhook repository lists only what changed: since its last listing, or after a restart its newest stored change", async () => {
    const { world, sync, calls } = await setup({ webhook: true });
    await sync.reconcileAll();
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    await sync.reconcileAll();
    expect(calls.listings[0]).toBeUndefined();
    expect(Date.parse(calls.listings[1]!)).toBeGreaterThan(Date.now() - 3 * 60_000);

    const restarted = await setup({ webhook: true });
    restarted.world.items.add(1, ["conveyor", "conveyor:implementation"]);
    restarted.world.seed(1, { stage: "implementation", state: "active" });
    await restarted.sync.reconcileAll();
    expect(restarted.calls.listings).toEqual([new Date(Date.parse("2026-10-17T00:00:00Z") - 2 * 60_000).toISOString()]);
    await world.close();
  });

  test("reading named items requests each once and records only them", async () => {
    const { world, sync, calls, events } = await setup();
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    world.items.add(2, ["conveyor", "conveyor:review"]);
    await sync.reconcileRepository("repo", { only: [2, 2] });
    expect(world.store.getIssueByNumber("repo", 1)).toBeNull();
    expect(world.store.getIssueByNumber("repo", 2)).toMatchObject({ projectedStage: "review" });
    expect(calls.listings).toEqual([]);
    expect(calls.relationships).toEqual([[2]]);
    expect(events("repository.reconciled")).toEqual([{ issueNumbers: [2] }]);
  });

  test("a supplied snapshot is recorded with no read", async () => {
    const { world, sync, calls } = await setup();
    const issue = world.items.add(3, ["conveyor", "conveyor:implementation"]);
    await sync.reconcileSnapshot("repo", issue);
    expect(world.store.getIssueByNumber("repo", 3)).toMatchObject({ projectedStage: "implementation" });
    expect(calls.listings).toEqual([]);
  });
});

describe("an operator's sync", () => {
  test("reads everything again, joins a sync already running and is refused while paused", async () => {
    const { world, sync, calls } = await setup();
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    const first = sync.syncRepository("repo");
    expect(sync.syncRepository("repo")).toBe(first);
    expect(await first).toEqual({ issues: 1, failed: false });
    expect(calls.listings).toEqual([undefined]);
    expect(calls.scheduled).toBe(1);
    expect(calls.refreshed).toEqual([["issue-1"]]);
    world.store.pauseRepository("repo", "maintainer", null);
    expect(() => sync.syncRepository("repo")).toThrow(RepositoryPausedError);
  });
});

describe("creating an item", () => {
  test("rejects an empty title or an unknown repository", async () => {
    const { sync } = await setup();
    await expect(sync.createIssue({ repository: "repo", title: "  ", body: "" })).rejects.toThrow("the issue title must not be empty");
    await expect(sync.createIssue({ repository: "missing", title: "New", body: "" })).rejects.toThrow("repository missing is not onboarded");
  });

  test("enrolls the item, records it from the response and returns the first result for a repeated key", async () => {
    const { world, sync, calls, events } = await setup();
    const created = sync.createIssue({ repository: "owner/my-app", title: "New work", body: "", idempotencyKey: "key" });
    expect(sync.createIssue({ repository: "repo", title: "New work", body: "", idempotencyKey: "key" })).toBe(created);
    expect(await created).toEqual({ issueId: "issue-1", number: 1, url: "https://example.com/owner/my-app/issues/1" });
    expect(calls.created).toEqual(["New work"]);
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ labels: ["conveyor"] });
    expect(events("repository.reconciled")).toEqual([{ issueNumbers: [1] }]);
    expect(calls.scheduled).toBe(1);
  });
});

describe("onboarding and the startup pass", () => {
  test("labels the repository and registers its webhook; a failure is reported once and cleared", async () => {
    const { world, sync, calls, failures, events } = await setup();
    const repository = world.config.repositories.repo!;
    failures.labels = new Error("forbidden");
    await sync.onboardRepository("repo", repository);
    await sync.onboardRepository("repo", repository);
    expect(sync.onboardingErrors.get("repo")).toBe("forbidden");
    failures.labels = null;
    await sync.onboardRepository("repo", repository);
    expect(sync.onboardingErrors.size).toBe(0);
    expect(calls.registered).toBe(1);
    expect(events("repository.healthChanged")).toEqual([
      { check: "onboarding", healthy: false },
      { check: "onboarding", healthy: true },
    ]);
  });

  test("the labels cover enrollment, every stage, every state, the metadata labels and each stage's approval label", async () => {
    const { world } = await setup();
    expect(labelDefinitions(world.config, "repo").map((label) => label.name)).toEqual([
      "conveyor", "conveyor:implementation", "conveyor:review",
      "conveyor:implementation:approval-required", "conveyor:review:approval-required",
      "conveyor:done", "conveyor:blocked", "conveyor:error", "conveyor:needs-intervention",
      "conveyor:closable", "conveyor:no-split", "conveyor:paused",
    ]);
  });

  test("the startup pass onboards and reconciles each repository, then reports ready", async () => {
    const { sync, calls, events } = await setup();
    sync.prepareStartupPass();
    expect(sync.startupStatus()).toEqual({ state: "starting", repository: "repo", phase: "waiting" });
    expect(sync.repositoryReady("repo")).toBe(false);
    sync.beginStartupPass();
    expect(sync.busy).toBe(true);
    await waitUntil(() => !(sync.startupRunning));
    expect(sync.startupStatus()).toEqual({ state: "ready", repository: null, phase: null });
    expect(sync.ready()).toBe(true);
    expect(calls.scratch).toBe(1);
    expect(calls.labels).toBe(1);
    expect(calls.scheduled).toBe(2);
    expect(events("service.reconciled")).toEqual([{ failed: 0 }]);
  });
});

describe("observations", () => {
  test("a deleted item is purged at once, with no read", async () => {
    const { world, sync, calls } = await setup();
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    const id = world.seed(1, { stage: "implementation", state: "active" });
    sync.reactToObservation(observation("itemSource.itemChanged", { repository: "owner/my-app", number: 1, action: "deleted", pullRequest: false, item: null, actors: null }));
    expect(calls.purged).toEqual([id]);
    await sync.webhooksSettled();
    expect(calls.ciEvents).toEqual([]);
  });

  test("a delivered item is applied without a read, and an older delivery changes nothing", async () => {
    const { world, sync, calls, events } = await setup();
    const issue = world.items.add(1, ["conveyor", "conveyor:review"]);
    const actors = { enrollment: { login: "maintainer" }, title: "unchanged", body: "unchanged" } as const;
    sync.reactToObservation(observation("itemSource.itemChanged", { repository: "owner/my-app", number: 1, action: "labeled", pullRequest: false, item: issue, actors }));
    await sync.webhooksSettled();
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "review" });
    expect(calls.listings).toEqual([]);
    expect(calls.ciEvents).toEqual(["itemSource.itemChanged"]);
    expect(calls.refreshed).toEqual([["issue-1"]]);
    sync.reactToObservation(observation("itemSource.itemChanged", {
      repository: "owner/my-app", number: 1, action: "labeled", pullRequest: false,
      item: { ...issue, labels: ["conveyor", "conveyor:implementation"], updatedAt: "2026-01-01T00:00:00Z" }, actors,
    }));
    await sync.webhooksSettled();
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "review" });
    expect(events("repository.reconciled")).toEqual([{ issueNumbers: [1] }]);
  });

  test("a delivery stamped the same second as the stored state, or older, with older labels changes nothing", async () => {
    const { world, sync, calls, events } = await setup();
    const issue = world.items.add(1, ["conveyor", "conveyor:implementation"]);
    world.seed(1, { stage: "implementation", state: "active" });
    const actors = { enrollment: { login: "maintainer" }, title: "unchanged", body: "unchanged" } as const;
    const deliver = async (item: SourceIssue) => {
      sync.reactToObservation(observation("itemSource.itemChanged", { repository: "owner/my-app", number: 1, action: "unlabeled", pullRequest: false, item, actors }));
      await sync.webhooksSettled();
    };
    // AC-1.1, AC-2.2: the same updatedAt, no enrollment labels.
    await deliver({ ...issue, labels: [], updatedAt: issue.updatedAt });
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "implementation", labels: ["conveyor", "conveyor:implementation"] });
    expect(world.store.getIssueByNumber("repo", 1)?.projectedState).not.toBe("unlisted");
    expect(calls.purged).toEqual([]);
    expect(calls.forgotten).toEqual([]);
    // AC-1.2: strictly older.
    await deliver({ ...issue, labels: [], updatedAt: "2026-10-16T23:59:00Z" });
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "implementation", sourceUpdatedAt: issue.updatedAt });
    expect(calls.purged).toEqual([]);
    expect(events("repository.reconciled")).toEqual([]);
  });

  test("a delivery stamped the same second as an unlisted item's stored state still enrols it", async () => {
    const { world, sync } = await setup();
    // A dependency placeholder carries the source's timestamp but is unlisted.
    const issue = world.items.add(2, ["conveyor", "conveyor:implementation"]);
    world.seed(2, { stage: null, state: "unlisted" });
    const stored = world.store.getIssueByNumber("repo", 2)!;
    world.store.upsertIssue({ ...stored, sourceUpdatedAt: issue.updatedAt });
    sync.reactToObservation(observation("itemSource.itemChanged", {
      repository: "owner/my-app", number: 2, action: "labeled", pullRequest: false, item: issue,
      actors: { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } },
    }));
    await sync.webhooksSettled();
    expect(world.store.getIssueByNumber("repo", 2)).toMatchObject({ projectedStage: "implementation" });
  });

  test("a stale delivery keeps the relationships stored for a child created by work breakdown", async () => {
    const { world, sync, calls } = await setup();
    // The stored state breakdown.createChildren's persist() leaves: enrollment labels, parent and blocker.
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    world.items.add(100, ["conveyor", "conveyor:implementation"]);
    const dependent = world.items.add(101, ["conveyor", "conveyor:implementation"]);
    world.seed(1, { stage: "implementation", state: "active" });
    world.seed(100, { stage: "implementation", state: "active" });
    world.seed(101, { stage: "implementation", state: "active" });
    world.store.replaceRelationships("issue-100", { parentId: "issue-1", siblingOrder: null }, []);
    world.store.replaceRelationships("issue-101", { parentId: "issue-1", siblingOrder: null }, ["issue-100"]);
    const actors = { enrollment: { login: "maintainer" }, title: "unchanged", body: "unchanged" } as const;
    for (const updatedAt of [dependent.updatedAt, "2026-10-16T00:00:00Z"]) {
      sync.reactToObservation(observation("itemSource.itemChanged", {
        repository: "owner/my-app", number: 101, action: "created", pullRequest: false, item: { ...dependent, labels: [], updatedAt }, actors,
      }));
      await sync.webhooksSettled();
    }
    expect(world.store.listDependencies("issue-101")).toEqual(["issue-100"]);
    expect(world.store.getIssue("issue-101")?.parentId).toBe("issue-1");
    expect(world.store.listChildren("issue-1").map((child) => child.issueId)).toEqual(["issue-100", "issue-101"]);
    expect(calls.purged).toEqual([]);
  });

  test("a delivery newer than the stored state still unlists the item, and a stage change applies once", async () => {
    const { world, sync, calls, events } = await setup();
    const issue = world.items.add(1, ["conveyor", "conveyor:review"]);
    world.seed(1, { stage: "review", state: "active" });
    const someone = { enrollment: { login: "someone-else" }, title: "unchanged", body: "unchanged" } as const;
    const deliver = async (item: SourceIssue, actors: typeof someone) => {
      sync.reactToObservation(observation("itemSource.itemChanged", { repository: "owner/my-app", number: 1, action: "labeled", pullRequest: false, item, actors }));
      await sync.webhooksSettled();
    };
    // AC-6.2
    await deliver({ ...issue, labels: ["conveyor", "conveyor:implementation"], updatedAt: "2026-10-17T00:01:00Z" }, someone);
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "implementation" });
    await deliver(issue, someone);
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "implementation" });
    // AC-6.1
    await deliver({ ...issue, labels: [], updatedAt: "2026-10-17T00:02:00Z" }, someone);
    expect(calls.purged).toEqual(["issue-1"]);
    expect(events("repository.reconciled")).toEqual([{ issueNumbers: [1] }, { issueNumbers: [1] }]);
  });
});

describe("loading relationships on a delivery", () => {
  const actors = { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } } as const;
  const labeled = (number: number, item: SourceIssue) => observation("itemSource.itemChanged", {
    repository: "owner/my-app", number, action: "labeled", pullRequest: false, item, actors,
  });

  test("a discovered item has its relationships reloaded, awaited, before the scheduler runs", async () => {
    const { world, sync, calls, failures } = await setup();
    const issue = world.items.add(5, ["conveyor", "conveyor:implementation"]);
    // The relationship read is held at its outer edge once it has been asked for.
    let release!: () => void;
    failures.relationshipGate = new Promise<void>((resolve) => { release = resolve; });
    sync.reactToObservation(labeled(5, issue));
    await waitUntil(() => calls.relationships.length === 1);
    // While the read is held the scheduler has not run, and nothing else has been recorded.
    expect(calls.scheduled).toBe(0);
    expect(calls.order).toEqual([]);
    release();
    await sync.webhooksSettled();
    expect(calls.relationships).toEqual([[5]]);
    expect(calls.order).toEqual(["relationships", "schedule", "refresh"]);
  });

  test("a rediscovered item has its relationships reloaded before the scheduler runs", async () => {
    const { world, sync, calls } = await setup();
    const issue = world.items.add(5, ["conveyor", "conveyor:implementation"]);
    world.items.issues.get(5)!.labels = [];
    world.seed(5, { stage: null, state: "unlisted" });
    world.items.issues.get(5)!.labels = ["conveyor", "conveyor:implementation"];
    sync.reactToObservation(labeled(5, { ...issue, updatedAt: "2026-10-17T00:09:00Z" }));
    await sync.webhooksSettled();
    expect(world.store.getIssueByNumber("repo", 5)).toMatchObject({ projectedStage: "implementation" });
    expect(world.store.getIssueByNumber("repo", 5)?.projectedState).not.toBe("unlisted");
    expect(calls.relationships).toEqual([[5]]);
    expect(calls.order).toEqual(["relationships", "schedule", "refresh"]);
  });

  test("an item already listed does not reload its relationships on a delivery", async () => {
    const { world, sync, calls } = await setup();
    const issue = world.items.add(5, ["conveyor", "conveyor:implementation"]);
    world.seed(5, { stage: "implementation", state: "active" });
    sync.reactToObservation(labeled(5, { ...issue, updatedAt: "2026-10-17T00:09:00Z" }));
    await sync.webhooksSettled();
    expect(calls.relationships).toEqual([]);
  });

  test("a failed relationship load surfaces like a failed delivery and the scheduler is not run", async () => {
    const { world, sync, calls, failures } = await setup();
    const issue = world.items.add(5, ["conveyor", "conveyor:implementation"]);
    failures.relationships = new Error("relationships unavailable");
    sync.reactToObservation(labeled(5, issue));
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write: (record) => { records.push(record); } }] });
    try {
      await sync.webhooksSettled();
    } finally {
      log.configure({ sinks: [new ConsoleSink()] });
    }
    expect(records.filter((record) => record.level === "error").map((record) => record.message)).toContain("Webhook delivery failed");
    expect(calls.relationships).toEqual([[5]]);
    expect(calls.scheduled).toBe(0);
  });
});

describe("relationship notifications", () => {
  test("changed relationships forget what was read and reconcile the named items once", async () => {
    const { world, sync, calls, events } = await setup();
    world.items.add(1, ["conveyor", "conveyor:implementation"]);
    sync.reactToObservation(observation("itemSource.relationsChanged", { repository: "owner/my-app", numbers: [1] }));
    await sync.webhooksSettled();
    expect(calls.forgotten).toEqual([[1]]);
    expect(calls.relationships).toEqual([[1]]);
    expect(events("repository.reconciled")).toEqual([{ issueNumbers: [1] }]);
    expect(calls.refreshed).toEqual([["issue-1"]]);
  });

  test("an observation of an unconfigured repository changes nothing", async () => {
    const { sync, calls } = await setup();
    sync.reactToObservation({ ...observation("itemSource.relationsChanged", { repository: "owner/other", numbers: [1] }), repositoryId: "other" });
    await sync.webhooksSettled();
    expect(calls.ciEvents).toEqual([]);
  });
});

describe("reconciling over a large finished backlog (#966)", () => {
  const FINISHED = 2000;
  const addLive = (world: ItemWorld, ...numbers: number[]) => {
    for (const number of numbers) {
      world.items.add(number, ["conveyor", "conveyor:implementation"]);
      const id = world.seed(number, { stage: "implementation", state: "active" });
      world.store.setQueueRank(id, world.store.nextQueueRank());
      world.store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
    }
  };
  /** The finished item the listing returns again: unchanged, as the listing overlap does. */
  const listFinished = (world: ItemWorld, number: number) => {
    const issue = world.items.add(number, ["conveyor", "conveyor:done"], "closed");
    issue.updatedAt = "2026-01-01T00:00:00Z";
    return issue;
  };
  const read = async (store: ItemWorld["store"], run: () => Promise<unknown>) => {
    const recorder = recordStatements(store);
    try { await run(); } finally { recorder.stop(); }
    return recorder.statements;
  };

  /** A world whose source lists one changed live item and one unchanged finished item. */
  async function changedWorld(finishedCount: number) {
    const context = await setup({ webhook: true });
    addLive(context.world, 1, 2, 3);
    const finished = seedFinishedHistory(context.world.store, { count: finishedCount });
    context.world.items.issues.clear();
    addLive(context.world, 1);
    context.world.items.issues.get(1)!.labels = ["conveyor", "conveyor:review"];
    context.world.items.issues.get(1)!.updatedAt = "2026-11-01T00:00:00Z";
    listFinished(context.world, 1000);
    return { ...context, finished };
  }

  test("AC-2.1 an incremental pass reads only the listed issues from the store", async () => {
    const { world, sync, calls, events, finished } = await changedWorld(FINISHED);
    const statements = await read(world.store, () => sync.reconcileAll());
    expect(calls.listings).toHaveLength(1);
    expect(calls.listings[0]).toBeDefined();
    expect(world.store.getIssueByNumber("repo", 1)).toMatchObject({ projectedStage: "review" });
    expect(world.store.getStageState("issue-1")).toMatchObject({ stageId: "review", status: "ready" });
    expect(finishedIdsRead(statements, finished)).toEqual(["issue-1000"]);
    expect(events("repository.reconciled").at(-1)).toEqual({ issueNumbers: [1] });
  });

  test("AC-2.2 the cost of an incremental pass is the same with 50 or 2000 finished items", async () => {
    const costs: Array<{ rows: number; statements: number }> = [];
    for (const count of [50, FINISHED]) {
      const { world, sync } = await changedWorld(count);
      const statements = await read(world.store, () => sync.reconcileAll());
      costs.push({ rows: rowsRead(statements), statements: statements.length });
      await world.close();
      opened = null;
    }
    expect(costs[1]).toEqual(costs[0]!);
  });

  test("AC-8.2 every read of an incremental pass is index-backed", async () => {
    const { world, sync } = await changedWorld(FINISHED);
    const statements = await read(world.store, () => sync.reconcileAll());
    const plans = plansOf(world.store, statements);
    const touched = (text: string) => plans.some((plan) => plan.sql.includes(text));
    for (const text of ["FROM issues WHERE repository_id = ? AND source_number", "MAX(source_updated_at)", "FROM questions", "FROM stage_states"]) expect(touched(text)).toBe(true);
    expect(unindexedScans(plans)).toEqual([]);
  });

  test("AC-2.6 an explicit sync lists everything, verifies every enrolled item and confirms what the listing omits", async () => {
    const { world, sync, calls, failures } = await setup({ webhook: true });
    addLive(world, 1, 2, 3, 7, 8);
    seedFinishedHistory(world.store, { count: 50 });
    world.items.issues.delete(7);
    world.items.issues.delete(8);
    failures.gone.add(7);
    failures.issue = 8;
    const result = await sync.syncRepository("repo");
    expect(calls.listings).toEqual([undefined]);
    expect(calls.relationships).toEqual([null]);
    expect(calls.purged).toEqual(["issue-7"]);
    expect(new Set(calls.provenance)).toEqual(new Set([1, 2, 3]));
    expect(result.issues).toBe(world.store.listIssues("repo").length);
    expect(result.issues).toBeGreaterThanOrEqual(55);
  });

  test("AC-5.3 after a restart the listing starts from the newest stored change over every item, finished ones included", async () => {
    const { world, sync, calls } = await setup({ webhook: true });
    addLive(world, 1, 2);
    seedFinishedHistory(world.store, { count: FINISHED });
    world.store.sqlite().query("UPDATE issues SET source_updated_at = '2026-10-17T00:00:00Z' WHERE id IN ('issue-1', 'issue-2')").run();
    world.store.sqlite().query("UPDATE issues SET source_updated_at = '2026-10-18T00:00:00Z' WHERE id = 'issue-1500'").run();
    world.items.issues.clear();
    const reopened = world.items.add(1500, ["conveyor", "conveyor:implementation"]);
    reopened.updatedAt = "2026-10-19T00:00:00Z";
    await sync.reconcileAll();
    expect(calls.listings).toEqual([new Date(Date.parse("2026-10-18T00:00:00Z") - 2 * 60_000).toISOString()]);
    expect(world.store.getIssueByNumber("repo", 1500)).toMatchObject({ sourceState: "open", projectedState: "active", projectedStage: "implementation" });
  });

  const reopening = (number: number, updatedAt: string) => {
    const actors = { enrollment: { login: "maintainer" }, title: "unchanged", body: "unchanged" } as const;
    return observation("itemSource.itemChanged", {
      repository: "owner/my-app", number, action: "reopened", pullRequest: false, actors,
      item: { id: `issue-${number}`, number, url: `https://example.com/owner/my-app/issues/${number}`, title: `Finished ${number}`, body: "", state: "open", stateReason: null, labels: ["conveyor", "conveyor:implementation"], updatedAt },
    });
  };

  test("AC-5.4 a reopening delivered by a webhook applies to a finished item by a targeted lookup and schedules it", async () => {
    const { world, sync, calls } = await setup({ webhook: true });
    const finished = seedFinishedHistory(world.store, { count: FINISHED, firstNumber: 5 });
    const scheduled = calls.scheduled;
    const statements = await read(world.store, async () => {
      sync.reactToObservation(reopening(5, "2026-11-01T00:00:00Z"));
      await sync.webhooksSettled();
    });
    expect(world.store.getIssueByNumber("repo", 5)).toMatchObject({ sourceState: "open", projectedState: "active", projectedStage: "implementation" });
    expect(world.store.getStageState("issue-5")).toMatchObject({ stageId: "implementation", status: "ready" });
    expect(calls.scheduled).toBeGreaterThan(scheduled);
    expect(calls.issueReads).toEqual([]);
    expect(calls.listings).toEqual([]);
    expect(finishedIdsRead(statements, finished)).toEqual(["issue-5"]);
  });

  test("AC-5.5 an older or same-second delivery for a finished item does not reopen it", async () => {
    const { world, sync, calls } = await setup({ webhook: true });
    seedFinishedHistory(world.store, { count: 20, firstNumber: 5 });
    const scheduled = calls.scheduled;
    for (const updatedAt of ["2026-01-01T00:00:00Z", "2025-12-31T23:59:00Z"]) {
      sync.reactToObservation(reopening(5, updatedAt));
      await sync.webhooksSettled();
    }
    expect(world.store.getIssueByNumber("repo", 5)).toMatchObject({ sourceState: "closed", projectedState: "done" });
    expect(world.store.getStageState("issue-5")?.status).toBe("ready");
    expect(calls.scheduled).toBe(scheduled);
  });
});
