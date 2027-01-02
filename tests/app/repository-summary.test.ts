import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildRepositorySummaries } from "../../src/app/repository-summary";
import { buildReport } from "../../src/app/reports";
import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { renderDashboard } from "../support/render-dashboard";
import { dashboardViews } from "../support/dashboard";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const NOW = new Date("2026-10-20T00:00:00.000Z");
const config = {
  web: { publicUrl: "https://conveyor.example.test" },
  sources: { github: { type: "github", autoConfigureWebhook: true, webhookSecret: "never-public" } },
  ci: { checks: { type: "github-actions" } },
  pipelines: { delivery: { stages: [{ id: "implementation" }, { id: "review", name: "Code review" }] } },
  repositories: {
    alpha: {
      source: "github", address: "owner/alpha", folder: "/work/alpha", baseBranch: "trunk", pipeline: "delivery",
      ci: { provider: "checks", mode: "required" }, concurrency: 2, systemLabels: ["conveyor", "managed"],
      agentEgress: { httpsHosts: ["api.example.test"] },
    },
    empty: {
      source: "github", address: "owner/empty", folder: "/work/empty", baseBranch: "main", pipeline: "delivery",
      ci: { provider: null, mode: "disabled" }, concurrency: 1, systemLabels: [],
    },
  },
} as unknown as ConveyorConfig;

function seeder(store: ConveyorStore) {
  const db = store.sqlite();
  const issue = (id: string, repositoryId: string, number: number, state: string, stage: string | null) => {
    store.upsertIssue({
      id, repositoryId, sourceNumber: number, sourceUrl: `https://example.test/${number}`, title: `Item ${number}`,
      body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-01T00:00:00.000Z",
    });
    store.setIssueProjection(id, { state, stage, warning: null });
  };
  const run = (id: string, issueId: string, status: string, startedAt: string, input = 0, output = 0, extra: { finishedAt?: string; kind?: string; usage?: boolean } = {}) => {
    db.query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES (?, ?, 'implementation', 1, ?, ?, 'h', ?, ?)")
      .run(id, issueId, extra.kind ?? "producer", status, startedAt, status === "running" ? null : extra.finishedAt ?? startedAt);
    if (extra.usage === false) return;
    db.query("INSERT INTO usage_cost_entries(id, run_id, input_tokens, output_tokens, cached_tokens, source, duration_ms, created_at) VALUES (?, ?, ?, ?, 0, 'unavailable', 0, ?)")
      .run(`usage-${id}`, id, input, output, startedAt);
  };
  const delivery = (id: string, issueId: string, at: string) => {
    db.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, 'review', 'review', 'completed', ?, ?, 'advance')")
      .run(id, issueId, at, at);
  };
  return { issue, run, delivery };
}

async function emptyWorld() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-repository-summary-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  for (const id of ["alpha", "empty", "unconfigured"]) {
    store.upsertRepository({ id, configName: id, source: "github", address: `owner/${id}`, folder: `/work/${id}`, configHash: "h" });
  }
  return store;
}

async function world() {
  const store = await emptyWorld();
  const { issue, run, delivery } = seeder(store);
  const db = store.sqlite();

  issue("running", "alpha", 1, "active", "implementation");
  run("running-run", "running", "running", "2026-10-19T23:00:00.000Z");
  issue("needs-you", "alpha", 2, "needs-input", "review");
  issue("waiting", "alpha", 3, "active", "review");
  db.query("INSERT INTO stage_cursors(issue_id, stage, stage_epoch, attempt, returns, list, task_instance_id, state, feedback_json, pending_since, wake_at, deadline_at, updated_at) VALUES ('waiting', 'review', 1, 1, 0, 'exit-gate', NULL, 'pending', NULL, ?, NULL, NULL, ?)")
    .run("2026-10-19T20:00:00.000Z", "2026-10-19T20:00:00.000Z");
  issue("blocked", "alpha", 16, "blocked", null);
  issue("queued", "alpha", 17, "active", "implementation");
  issue("closed", "alpha", 18, "closed", "implementation");
  issue("hidden", "alpha", 19, "unlisted", "review");
  issue("paused", "alpha", 20, "paused", null);
  for (let number = 4; number <= 14; number += 1) {
    const id = `done-${number}`;
    issue(id, "alpha", number, "done", "review");
    const at = `2026-10-${String(number).padStart(2, "0")}T12:00:00.000Z`;
    delivery(`delivery-${number}`, id, at);
    run(`run-${number}`, id, "succeeded", at, number === 14 ? 100 : 0, number === 14 ? 50 : 0);
  }
  issue("imported", "alpha", 15, "done", "review");
  issue("imported-child", "alpha", 21, "done", "review");
  delivery("delivery-imported-child", "imported-child", "2026-10-15T12:00:00.000Z");
  store.replaceRelationships("imported-child", { parentId: "imported", siblingOrder: 1 }, []);
  issue("unconfigured", "unconfigured", 99, "done", "review");
  delivery("unconfigured-delivery", "unconfigured", "2026-10-19T12:00:00.000Z");
  return store;
}

const DAY = 86_400_000;
const at = (ms: number) => new Date(ms).toISOString();

const figures = (summary: { report30d: unknown }) => summary.report30d;
const reportFigures = (row: { delivered: number; inputTokens: number; outputTokens: number; agentMs: number } | undefined) =>
  row && { delivered: row.delivered, inputTokens: row.inputTokens, outputTokens: row.outputTokens, agentMs: row.agentMs };

describe("the 30-day repository figures", () => {
  const compare = (store: ConveyorStore, now: Date) => {
    const since = at(now.getTime() - 30 * DAY);
    const queries = store.reports() as unknown as Record<string, (...args: unknown[]) => unknown>;
    const originals = new Map<string, (...args: unknown[]) => unknown>();
    const older: string[] = [];
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(queries)).filter((key) => key !== "constructor")) {
      const original = queries[name]!;
      originals.set(name, original);
      queries[name] = (...args: unknown[]) => {
        const rows = original.apply(queries, args);
        for (const row of Array.isArray(rows) ? (rows as Array<Record<string, string | null | undefined>>) : []) {
          const stamp = row.started_at ?? row.created_at ?? row.pending_since;
          // A run counts wholly before the window when it also finished before it; a transition or wait by its own stamp.
          if (stamp && stamp < since && (row.started_at === undefined || (row.finished_at ?? "9") < since)) older.push(`${name}:${stamp}`);
        }
        return rows;
      };
    }
    let summaries;
    try {
      summaries = buildRepositorySummaries({ store, config, now }).repositories;
    } finally {
      for (const [name, original] of originals) queries[name] = original;
    }
    // The build reads no run, transition or wait that lies wholly before the window.
    expect(older).toEqual([]);
    const report = buildReport({ store, config, period: "30d", repository: null, now });
    for (const summary of summaries) expect(figures(summary)).toEqual(reportFigures(report.byRepository.find((row) => row.id === summary.id)));
    return Object.fromEntries(summaries.map((summary) => [summary.id, summary.report30d]));
  };

  test("AC-2.1 equal the Reports 30-day totals over a mixed history", async () => {
    const store = await emptyWorld();
    const { issue, run, delivery } = seeder(store);
    const since = NOW.getTime() - 30 * DAY;
    // Delivered before the window, with an old run that finished inside it and a later run inside it.
    issue("old", "alpha", 1, "done", "review");
    delivery("d-old", "old", at(since - 5 * DAY));
    run("old-run", "old", "succeeded", at(since - 1000), 7, 3, { finishedAt: at(since + 1000) });
    run("old-later", "old", "succeeded", at(since + DAY), 20, 10, { finishedAt: at(since + DAY + 60_000) });
    issue("new", "alpha", 2, "done", "review");
    delivery("d-new", "new", at(since + 2 * DAY));
    run("new-run", "new", "succeeded", at(since + 2 * DAY - 3_600_000), 100, 40, { finishedAt: at(since + 2 * DAY) });
    issue("live", "alpha", 3, "active", "implementation");
    run("live-run", "live", "running", at(NOW.getTime() - 3_600_000), 5, 1);
    issue("live-old", "alpha", 4, "active", "implementation");
    run("live-old-run", "live-old", "running", at(since - DAY), 9, 9);
    run("steer", "live", "succeeded", at(since + 3 * DAY), 1000, 1000, { kind: "steering" });
    issue("imported", "alpha", 5, "done", "review");
    run("imported-run", "imported", "succeeded", at(since + 4 * DAY), 500, 500);
    run("no-usage", "live", "succeeded", at(since + 5 * DAY), 0, 0, { usage: false, finishedAt: at(since + 5 * DAY + 1000) });
    issue("other", "unconfigured", 6, "done", "review");
    delivery("d-other", "other", at(since + DAY));
    run("other-run", "other", "succeeded", at(since + DAY), 999, 999);

    expect(compare(store, NOW)).toEqual({
      alpha: { delivered: 1, inputTokens: 125, outputTokens: 51, agentMs: 60_000 + 3_600_000 + 3_600_000 + 1000 },
      empty: { delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 },
    });
  });

  test("AC-2.2 count an old delivery's in-window run, skip an imported item's, and start the window at its first millisecond", async () => {
    const store = await emptyWorld();
    const { issue, run, delivery } = seeder(store);
    const since = NOW.getTime() - 30 * DAY;
    issue("D", "alpha", 1, "done", "review");
    delivery("d-D", "D", at(NOW.getTime() - 60 * DAY));
    run("run-D", "D", "succeeded", at(since + DAY), 70, 30);
    issue("I", "alpha", 2, "done", "review");
    run("run-I", "I", "succeeded", at(since + DAY), 500, 0);
    issue("E", "alpha", 3, "done", "review");
    delivery("d-E", "E", at(since));
    run("run-E", "E", "succeeded", at(since), 4, 2);
    issue("F", "alpha", 4, "done", "review");
    delivery("d-F", "F", at(since - 1));
    run("run-F", "F", "succeeded", at(since - 1), 8000, 8000);

    expect(compare(store, NOW).alpha).toEqual({ delivered: 1, inputTokens: 74, outputTokens: 32, agentMs: 0 });
  });

  test("AC-3.1 follow a finished run, a new delivery and the moving window on every build", async () => {
    const store = await emptyWorld();
    const { issue, run, delivery } = seeder(store);
    const db = store.sqlite();
    const T0 = new Date("2026-10-20T00:00:00.000Z");
    issue("X", "alpha", 1, "done", "review");
    delivery("d-X", "X", "2026-10-15T00:00:00.000Z");
    run("run-X", "X", "succeeded", "2026-10-15T00:00:00.000Z", 10, 5, { finishedAt: "2026-10-15T00:10:00.000Z" });
    issue("R", "alpha", 2, "active", "implementation");
    run("run-R", "R", "running", "2026-10-19T23:00:00.000Z", 0, 0, { usage: false });
    expect(compare(store, T0).alpha).toEqual({ delivered: 1, inputTokens: 10, outputTokens: 5, agentMs: 600_000 + 3_600_000 });

    db.query("UPDATE runs SET status = 'succeeded', finished_at = ? WHERE id = 'run-R'").run("2026-10-20T00:00:00.000Z");
    db.query("INSERT INTO usage_cost_entries(id, run_id, input_tokens, output_tokens, cached_tokens, source, duration_ms, created_at) VALUES ('u-R', 'run-R', 40, 20, 0, 'unavailable', 0, ?)").run("2026-10-20T00:00:00.000Z");
    issue("Y", "alpha", 3, "done", "review");
    delivery("d-Y", "Y", "2026-10-20T00:30:00.000Z");
    expect(compare(store, new Date("2026-10-20T01:00:00.000Z")).alpha).toEqual({ delivered: 2, inputTokens: 50, outputTokens: 25, agentMs: 600_000 + 3_600_000 });

    const revision = store.dashboardRevision();
    expect(compare(store, new Date("2026-11-17T12:00:00.000Z")).alpha).toEqual({ delivered: 1, inputTokens: 40, outputTokens: 20, agentMs: 3_600_000 });
    expect(compare(store, new Date("2026-11-21T00:00:00.000Z")).alpha).toEqual({ delivered: 0, inputTokens: 0, outputTokens: 0, agentMs: 0 });
    expect(store.dashboardRevision()).toBe(revision);
  });
});

describe("buildRepositorySummaries", () => {
  test("summarizes configured repositories from store facts in pipeline order", async () => {
    const store = await world();
    const summaries = buildRepositorySummaries({
      store, config, now: NOW, lastReconciledAt: "2026-10-20T00:00:00.000Z",
      onboardingErrors: new Map([["alpha", "Webhook setup failed\nwith a detailed explanation"]]),
      reconciliationErrors: new Map([["alpha", "Latest reconciliation failed"]]),
    });

    expect(summaries.repositories.map((repository) => repository.id)).toEqual(["alpha", "empty"]);
    const alpha = summaries.repositories[0]!;
    expect(alpha).toMatchObject({
      address: "owner/alpha", color: 1, health: "degraded",
      addressUrl: "https://github.com/owner/alpha",
      error: "Webhook setup failed\nwith a detailed explanation\nLatest reconciliation failed",
      errorSummary: "Webhook setup failed with a detailed explanation Latest reconciliation failed",
      lastReconciledAt: "2026-10-20T00:00:00.000Z",
      backlog: 1, done: 13,
      stages: [
        { id: "implementation", name: "Implementation", count: 2 },
        { id: "review", name: "Code review", count: 2 },
      ],
      capacity: { busy: 1, slots: 2 },
      setup: {
        pipeline: "delivery", baseBranch: "trunk", itemProvider: "github", itemSync: "webhook",
        ciProvider: "github-actions", ciMode: "required", systemLabels: ["conveyor", "managed"],
      },
      report30d: { delivered: 12, inputTokens: 100, outputTokens: 50, agentMs: 3_600_000 },
    });
    expect(alpha.setup).toMatchObject({ webhooks: "unhealthy", githubCalls: { total: 0, bySource: [] } });
    const withCalls = buildRepositorySummaries({
      store, config, now: NOW,
      webhookHealth: new Map([["alpha", true]]),
      githubCalls: { total: 5, bySource: { tick: 3, webhook: 2 }, byRepository: { "owner/alpha": { webhook: 2, tick: 3 } }, byRoute: {} },
    }).repositories[0]!;
    expect(withCalls.setup).toMatchObject({ webhooks: "healthy", githubCalls: { total: 5, bySource: [{ source: "tick", count: 3 }, { source: "webhook", count: 2 }] } });
    expect(alpha.items).toEqual([
      { number: 1, title: "Item 1", stage: "implementation", state: "Running" },
      { number: 2, title: "Item 2", stage: "review", state: "Needs you" },
      { number: 3, title: "Item 3", stage: "review", state: "Waiting" },
      { number: 16, title: "Item 16", stage: null, state: "Blocked" },
      { number: 17, title: "Item 17", stage: "implementation", state: "Queued" },
    ]);
    expect(alpha.items.map((item) => item.number)).not.toContain(18);
    expect(alpha.items.map((item) => item.number)).not.toContain(19);
    expect(alpha.items.map((item) => item.number)).not.toContain(20);
    expect(alpha.deliveries).toHaveLength(10);
    expect(alpha.deliveries[0]).toMatchObject({ number: 21, deliveredAt: "2026-10-15T12:00:00.000Z" });
    expect(alpha.deliveries.some((delivery) => delivery.number === 15)).toBeFalse();
    expect(summaries.repositories[1]).toMatchObject({ health: "healthy", backlog: 0, done: 0, items: [], deliveries: [], color: 2 });
  });

  test("counts only active runs that consume a repository slot", async () => {
    const store = await world();
    const summary = (task: string) => buildRepositorySummaries({
      store,
      config: {
        ...config,
        pipelines: { delivery: { stages: [{ id: "implementation", actions: [{ task }] }] } },
      } as unknown as ConveyorConfig,
      now: NOW,
    }).repositories.find((repository) => repository.id === "alpha");

    expect(summary("ci.await")?.capacity).toEqual({ busy: 0, slots: 2 });
    expect(summary("agent.run")?.capacity).toEqual({ busy: 1, slots: 2 });
  });

  test("counts a completed roll-up parent without a delivery as all-time completed", async () => {
    const store = await world();
    const alpha = buildRepositorySummaries({ store, config, now: NOW }).repositories[0]!;

    expect(store.listChildren("imported")).toEqual([{ issueId: "imported-child", siblingOrder: 1 }]);
    expect(alpha.done).toBe(alpha.report30d.delivered + 1);
    expect(alpha.deliveries.some((delivery) => delivery.number === 15)).toBeFalse();
  });

  test("keeps restricted setup facts and secrets out of the ordinary summary without provider calls or store changes", async () => {
    const store = await world();
    const revision = store.dashboardRevision();
    const originalFetch = globalThis.fetch;
    const originalSpawn = Bun.spawn;
    globalThis.fetch = (() => { throw new Error("provider calls are forbidden"); }) as unknown as typeof fetch;
    Bun.spawn = (() => { throw new Error("provider calls are forbidden"); }) as typeof Bun.spawn;
    let result;
    try {
      result = buildRepositorySummaries({ store, config, now: NOW });
    } finally {
      globalThis.fetch = originalFetch;
      Bun.spawn = originalSpawn;
    }
    const report = buildReport({ store, config, period: "30d", repository: null, now: NOW });
    const reportBefore = report.byRepository.find((repository) => repository.id === "alpha");

    expect(store.dashboardRevision()).toBe(revision);
    expect(result!.repositories[0]!.report30d).toEqual({
      delivered: reportBefore!.delivered,
      inputTokens: reportBefore!.inputTokens,
      outputTokens: reportBefore!.outputTokens,
      agentMs: reportBefore!.agentMs,
    });
    expect(JSON.stringify(result!.repositories)).not.toContain("never-public");
    expect(JSON.stringify(result!.repositories)).not.toContain("/work/alpha");
    expect(JSON.stringify(result!.repositories)).not.toContain("api.example.test");
    expect(JSON.stringify(result!.restrictedRepositories)).not.toContain("never-public");
    expect(result!.restrictedRepositories).toEqual([
      { id: "alpha", folder: "/work/alpha", agentEgressHosts: ["api.example.test"] },
      { id: "empty", folder: "/work/empty", agentEgressHosts: [] },
    ]);
  });

  test("renders every repository dashboard view from stored summaries without source access", async () => {
    const store = await world();
    const serviceConfig = {
      ...config,
      hash: "test-config",
      root: tmpdir(),
      settings: { workspaces: tmpdir(), runners: 1 },
      runners: {},
      agents: {},
      sources: { github: { ...config.sources.github, webhookSecret: "sentinel-webhook-secret" } },
      pipelines: {
        delivery: {
          stages: [
            { id: "implementation", run: { type: "agent", agent: "worker" } },
            { id: "review", name: "Code review", run: { type: "agent", agent: "worker" } },
          ],
        },
      },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: {},
        metadata: { closable: "conveyor:closable" },
      },
    } as unknown as ConveyorConfig;
    const provider = new Proxy({}, { get: (_target, key) => { if (key === "useDeliveries") return undefined; throw new Error("provider access is forbidden"); } }) as never;
    const service = new ConveyorService(serviceConfig, store, provider);
    store.pauseRepository("alpha", "operator", "CI budget");

    const board = dashboardViews(service).dashboard("csrf", { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null });
    const list = dashboardViews(service).dashboard("csrf", { view: "repositories", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null });
    const detail = dashboardViews(service).dashboard("csrf", { view: "repository", repositoryId: "alpha", column: null, page: 1, doneLimit: 20, runId: null, issueId: null });

    const reader = { id: "reader", username: "reader", role: "user" as const, avatar: "🦊" };
    const superuser = { id: "admin", username: "admin", role: "superuser" as const, avatar: "🦊" };
    const boardHtml = renderDashboard({ ...board, account: reader });
    const readerList = renderDashboard({ ...list, account: reader });
    const superuserList = renderDashboard({ ...list, account: superuser });
    const readerDetail = renderDashboard({ ...detail, repositoryDialog: "alpha", account: reader });
    const superuserDetail = renderDashboard({ ...detail, repositoryDialog: "alpha", account: superuser });

    expect(board.repositories.find((repository) => repository.id === "alpha")?.pause).toMatchObject({ actor: "operator", reason: "CI budget" });
    expect(board.stages.flatMap((stage) => stage.issues).find((card) => card.id === "running")).toMatchObject({ repositoryPaused: true, working: true });
    expect(boardHtml).toContain('href="/setup#repositories"');
    expect(boardHtml).toContain("Repository paused");
    expect(readerList).toContain("owner/alpha");
    expect(superuserList).toContain("owner/alpha");
    expect(readerDetail).toContain("Recently delivered");
    expect(readerDetail).toContain("Paused");
    expect(readerDetail).toContain("CI budget");
    expect(superuserDetail).toContain("/work/alpha");
    expect(readerDetail).not.toContain("/repositories/alpha/pause");
    expect(superuserDetail).toContain("/repositories/alpha/resume");
    expect(readerDetail).not.toContain("/work/alpha");
    for (const html of [readerList, superuserList, readerDetail, superuserDetail]) {
      expect(html).not.toContain("sentinel-webhook-secret");
    }

    store.setIssueProjection("running", { state: "needs-input", stage: "implementation", warning: null });
    const updated = dashboardViews(service).dashboard("csrf", { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null });
    expect(updated.revision).not.toBe(board.revision);

    const storedRevision = store.dashboardRevision();
    await service.reconcileAll();
    const degraded = dashboardViews(service).dashboard("csrf", { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null });
    expect(store.dashboardRevision()).toBe(storedRevision);
    expect(degraded.revision).not.toBe(updated.revision);
    // The live dashboard learns of the failing repository from its event, and of every pass.
    const health = () => store.events().read({ type: "repository.healthChanged" }).map((event): unknown[] => [event.repositoryId, event.payload]);
    expect(health()).toContainEqual(["alpha", { check: "reconcile", healthy: false }]);
    expect(degraded.repositories.find((repository) => repository.id === "alpha")?.health).toBe("degraded");
    const passes = store.events().read({ type: "service.reconciled" }).length;
    await service.reconcileAll();
    expect(store.events().read({ type: "service.reconciled" })).toHaveLength(passes + 1);
    // Failing again is not a new health change.
    expect(health().filter(([repository]) => repository === "alpha")).toHaveLength(1);
    expect(degraded.systemWarnings).toEqual([]);
    // The board no longer lists repositories, but a repository that cannot sync is called out there.
    const degradedBoard = renderDashboard(degraded);
    expect(degradedBoard).toContain('class="repository-warnings"');
    expect(degradedBoard).toContain("provider access is forbidden");
    expect(degradedBoard).toContain('href="/repositories/alpha"');
    expect(boardHtml).not.toContain('class="repository-warnings"');
    const degradedHtml = renderDashboard(dashboardViews(service).dashboard("csrf", { view: "repositories", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null }));
    expect(degradedHtml).toContain("provider access is forbidden");
    expect(degradedHtml).not.toContain("System attention");
  });

  test("reports sync mode from the configured item provider", async () => {
    const store = await world();
    const pollingSource = {
      ...config,
      sources: { github: { ...config.sources.github, autoConfigureWebhook: false } },
    } as ConveyorConfig;

    expect(buildRepositorySummaries({ store, config: pollingSource, now: NOW }).repositories[0]!.setup.itemSync).toBe("polling");
    expect(buildRepositorySummaries({ store, config, now: NOW }).repositories[0]!.setup.itemSync).toBe("webhook");
  });
});
