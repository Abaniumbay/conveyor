import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildRepositorySummaries } from "../src/app/repository-summary";
import { buildDelivery } from "../src/app/delivery-report";
import { buildReport } from "../src/app/reports";
import { ConveyorService } from "../src/app/service";
import type { ConveyorConfig } from "../src/config/load";
import { ReportQueries } from "../src/db/reports";
import { ConveyorStore } from "../src/db/store";
import { createDashboard } from "../src/plugins/dashboard";
import type { DashboardFeedMessage } from "../src/web/model";

const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-benchmark-"));
const assertTiming = process.env.CONVEYOR_BENCHMARK_ASSERT_TIMING === "1";
try {
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const config = {
    hash: "benchmark-config",
    root,
    settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
    web: { listen: "127.0.0.1:4300" },
    sources: { github: { type: "github" } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
    repositories: { benchmark: { source: "github", address: "owner/benchmark", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
    agents: {},
  } as unknown as ConveyorConfig;
  store.upsertRepository({ id: "benchmark", configName: "benchmark", source: "github", address: "owner/benchmark", folder: root, configHash: config.hash });

  for (let number = 1; number <= 410; number += 1) {
    const done = number <= 350;
    const id = `benchmark-${number}`;
    store.upsertIssue({
      id, repositoryId: "benchmark", sourceNumber: number,
      sourceUrl: `https://github.com/owner/benchmark/issues/${number}`,
      title: `Benchmark item ${number}`, body: "", sourceState: done ? "closed" : "open",
      sourceStateReason: done ? "completed" : null,
      labels: done ? ["conveyor", "conveyor:done"] : ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: `2026-01-${String((number % 28) + 1).padStart(2, "0")}T00:00:00Z`,
    });
    store.setQueueRank(id, number);
    store.setIssueProjection(id, { stage: done ? "implementation" : "implementation", state: done ? "done" : "active", warning: null });
    if (!done) store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
  }

  // A history of runs, transitions and waits: a few inside the last 30 days and 40 times more before them.
  // Building the live model may read the first but none of the second.
  const DAY = 86_400_000;
  const OLD_PER_RECENT = 40;
  const sqlite = store.sqlite();
  const seededAt = Date.now();
  const ago = (days: number) => new Date(seededAt - days * DAY).toISOString();
  const recent = { runs: 0, transitions: 0, waits: 0 };
  const old = { runs: 0, transitions: 0, waits: 0 };
  const seedRun = (id: string, issueId: string, status: string, startedAt: string, finishedAt: string | null, tokens: number) => {
    sqlite.query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES (?, ?, 'implementation', 1, 'producer', ?, 'benchmark-config', ?, ?)").run(id, issueId, status, startedAt, finishedAt);
    sqlite.query("INSERT INTO usage_cost_entries(id, run_id, input_tokens, output_tokens, cached_tokens, source, duration_ms, created_at) VALUES (?, ?, ?, ?, 0, 'unavailable', 0, ?)").run(`usage-${id}`, id, tokens, tokens / 2, startedAt);
  };
  const seedDelivery = (id: string, issueId: string, createdAt: string) => {
    sqlite.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, 'implementation', 'implementation', 'completed', ?, ?, 'advance')").run(id, issueId, createdAt, createdAt);
  };
  const seedWait = (id: string, issueId: string, at: string) => {
    sqlite.query("INSERT INTO task_executions(id, issue_id, stage, stage_epoch, attempt, list, task_instance_id, idempotency_key, state, recovery_state, started_at, pending_since, updated_at) VALUES (?, ?, 'implementation', 1, 1, 'exit-gate', 'ciGate', ?, 'completed', 'not-needed', ?, ?, ?)").run(id, issueId, id, at, at, at);
  };
  sqlite.transaction(() => {
    // Ten delivered items with a run, a delivery and a wait inside the window, and one run still going.
    for (let number = 1; number <= 10; number += 1) {
      const issueId = `benchmark-${number}`;
      seedRun(`recent-run-${number}`, issueId, "succeeded", ago(number), ago(number - 0.01), 1000);
      seedDelivery(`recent-delivery-${number}`, issueId, ago(number - 0.01));
      seedWait(`recent-wait-${number}`, issueId, ago(number));
    }
    seedRun("recent-run-live", "benchmark-360", "running", ago(0.05), null, 0);
    recent.runs = 11; recent.transitions = 10; recent.waits = 10;
    // Older than the window: the delivered items' earlier deliveries and runs, and the runs of items done without a delivery.
    for (let index = 0; index < recent.runs * OLD_PER_RECENT; index += 1) {
      const issueId = `benchmark-${1 + (index % 350)}`;
      seedRun(`old-run-${index}`, issueId, "succeeded", ago(60 + index / 100), ago(59.9 + index / 100), 1000);
    }
    for (let index = 0; index < recent.transitions * OLD_PER_RECENT; index += 1) seedDelivery(`old-delivery-${index}`, `benchmark-${1 + (index % 350)}`, ago(60 + index / 100));
    for (let index = 0; index < recent.waits * OLD_PER_RECENT; index += 1) seedWait(`old-wait-${index}`, `benchmark-${1 + (index % 350)}`, ago(60 + index / 100));
    old.runs = recent.runs * OLD_PER_RECENT; old.transitions = recent.transitions * OLD_PER_RECENT; old.waits = recent.waits * OLD_PER_RECENT;
  })();
  // Count the rows of every store.reports() query that lie wholly before the 30-day window, told apart by their columns.
  const reads = { runs: 0, transitions: 0, waits: 0 };
  const queries = store.reports();
  for (const name of Object.getOwnPropertyNames(ReportQueries.prototype)) {
    if (name === "constructor") continue;
    const read = (queries[name as keyof ReportQueries] as (...args: never[]) => unknown).bind(queries);
    (queries as unknown as Record<string, unknown>)[name] = (...args: never[]) => {
      const result = read(...args);
      const since = new Date(Date.now() - 30 * DAY).toISOString();
      for (const row of Array.isArray(result) ? result as Array<Record<string, string | null>> : []) {
        if ("stage_id" in row && "started_at" in row && "finished_at" in row && row.started_at! < since && (row.finished_at ?? row.started_at!) < since) reads.runs += 1;
        else if ("from_stage" in row && "to_stage" in row && "created_at" in row && row.created_at! < since) reads.transitions += 1;
        else if ("pending_since" in row && "updated_at" in row && row.updated_at! < since) reads.waits += 1;
      }
      return result;
    };
  }
  const testName = "benchmark: no older runs, transitions or waits read";
  const assertNoOldRows = (step: string) => {
    if (reads.runs + reads.transitions + reads.waits !== 0) {
      throw new Error(`${testName}: ${step} read history older than 30 days: ${reads.runs} runs, ${reads.transitions} transitions and ${reads.waits} waits of ${old.runs}, ${old.transitions} and ${old.waits}`);
    }
  };

  const service = new ConveyorService(config, store, {} as never);
  const dashboard = createDashboard({ events: service.events, sources: service.dashboardSources() });
  const web = dashboard.reads;
  // Warm the runtime and SQLite statement caches without including that setup in the result.
  dashboard.views.dashboard("benchmark");
  // Observe the issue records the store hands out while the snapshot is built: history must not be loaded.
  const materialized = new Set<string>();
  const observe = <Name extends "listIssues" | "listBoardIssues" | "listFinishedIssues" | "getIssue">(name: Name) => {
    const read = (store[name] as (...args: never[]) => unknown).bind(store);
    (store as unknown as Record<string, unknown>)[name] = (...args: never[]) => {
      const result = read(...args);
      for (const issue of Array.isArray(result) ? result : result ? [result] : []) materialized.add((issue as { id: string }).id);
      return result;
    };
  };
  (["listIssues", "listBoardIssues", "listFinishedIssues", "getIssue"] as const).forEach(observe);
  const started = performance.now();
  const { model } = web.getDashboardSnapshot!();
  const buildMs = performance.now() - started;
  assertNoOldRows("the model build");
  const bytes = new TextEncoder().encode(JSON.stringify(model)).byteLength;
  const items = Object.values(model.items);
  const done = items.filter((item) => item.placement === "done").length;
  if (model.system.doneTotal !== 350 || items.length !== 110 || done !== 50) {
    throw new Error(`model content changed: expected 350 Done items, 110 in the model and 50 of them finished, got ${model.system.doneTotal}, ${items.length} and ${done}`);
  }

  // At most the Done window and the live items are read from a history of 350 finished items.
  const finishedRead = [...materialized].filter((id) => Number(id.slice("benchmark-".length)) <= 350).length;
  if (finishedRead > 50 || materialized.size > 50 + 60) {
    throw new Error(`history was materialized: ${finishedRead} finished and ${materialized.size} issue records read, expected at most 50 finished and 110 in all`);
  }

  // A change is built and diffed once, however many dashboards are open: each receives the same patch.
  const dashboards = Array.from({ length: 25 }, () => {
    const messages: DashboardFeedMessage[] = [];
    return { messages, subscription: web.subscribeDashboardFeed!((message) => messages.push(message), null) };
  });
  store.setIssueProjection("benchmark-400", { stage: "implementation", state: "paused", warning: null });
  await service.eventsSettled();
  reads.runs = 0; reads.transitions = 0; reads.waits = 0;
  const changeStarted = performance.now();
  web.getDashboardSnapshot!();
  const changeMs = performance.now() - changeStarted;
  assertNoOldRows("the change rebuild");
  // The seed means something: much more old history than recent, and the recent rows show in the repository figures.
  if (old.runs < 10 * recent.runs || old.transitions < 10 * recent.transitions || old.waits < 10 * recent.waits) throw new Error("the older history is not at least 10 times the recent one");
  const figures = buildRepositorySummaries({ store, config }).repositories[0]!.report30d;
  if (figures.delivered !== 10 || figures.inputTokens !== 10_000 || figures.outputTokens !== 5_000 || figures.agentMs <= 0) {
    throw new Error(`the 30-day figures do not show the recent history: ${JSON.stringify(figures)}`);
  }
  const patches = dashboards.map(({ messages }) => messages.flatMap((message) => message.kind === "patch" ? [message.patch] : []));
  for (const dashboard of dashboards) dashboard.subscription.unsubscribe();
  if (patches[0]!.length === 0 || patches.some((received) => received.length !== patches[0]!.length || received.some((patch, index) => patch !== patches[0]![index]))) {
    throw new Error("a change was not built once and sent to every open dashboard");
  }

  // The Reports delivery figures over a long history: 633,000 retained events and the 350 merged items among them.
  const EVENTS = 633_000;
  const history = store.sqlite();
  const now = new Date();
  history.transaction(() => {
    for (let number = 1; number <= 350; number += 1) {
      const id = `benchmark-${number}`;
      const merged = new Date(now.getTime() - ((number % 25) + 1) * 86_400_000).toISOString();
      const enrolled = new Date(now.getTime() - ((number % 25) + 3) * 86_400_000).toISOString();
      history.query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES (?, ?, 1, 'active', ?)").run(`benchmark-enrollment-${number}`, id, enrolled);
      history.query("INSERT INTO pull_requests(id, enrollment_id, source_number, url, state, merged_at, updated_at) VALUES (?, ?, ?, 'https://example.test/pr', 'merged', ?, ?)").run(`benchmark-pr-${number}`, `benchmark-enrollment-${number}`, number, merged, merged);
      if (number % 10 === 0) {
        const stoppedAt = new Date(now.getTime() - ((number % 25) + 2) * 86_400_000).toISOString();
        history.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind, cause) VALUES (?, ?, 'implementation', 'implementation', 'completed', ?, ?, 'stopped', 'Environment')").run(`benchmark-stop-${number}`, id, stoppedAt, stoppedAt);
      }
    }
    const existing = (history.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    history.query(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
      INSERT INTO events(type, occurred_at, repository_id, issue_id, actor_kind, actor_id, payload_json)
      SELECT CASE i % 50 WHEN 0 THEN 'item.requeued' WHEN 1 THEN 'answer.recorded' ELSE 'run.progressed' END,
             strftime('%Y-%m-%dT%H:%M:%fZ', ?2, '-' || (i % 3000000) || ' seconds'), 'benchmark', 'benchmark-' || (1 + i % 410),
             CASE i % 3 WHEN 0 THEN 'user' ELSE 'system' END, NULL, '{}'
        FROM n`).run(EVENTS - existing, now.toISOString());
  })();
  const eventCount = (history.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
  if (eventCount !== EVENTS) throw new Error(`the history was not seeded: expected ${EVENTS} events, found ${eventCount}`);
  const deliveryStarted = performance.now();
  const delivery = buildDelivery({ store, config, repository: null, now, scope: { kind: "period", period: "30d" } });
  const deliveryMs = performance.now() - deliveryStarted;
  const reportStarted = performance.now();
  const report = buildReport({ store, config, period: "30d", repository: null, range: null, now });
  const reportMs = performance.now() - reportStarted;
  if (delivery.stopFree.of === 0 || report.delivery.stopFree.of !== delivery.stopFree.of) {
    throw new Error(`the delivery figures are empty or differ: ${delivery.stopFree.of} merged items in the figures, ${report.delivery.stopFree.of} in the Reports view`);
  }
  if (bytes >= 200_000 || (assertTiming && (buildMs >= 100 || changeMs >= 100))) {
    throw new Error(`benchmark target missed: ${buildMs.toFixed(1)} ms model build, ${changeMs.toFixed(1)} ms per change, ${bytes} byte snapshot`);
  }
  console.log(JSON.stringify({ events: eventCount, delivery: { cohort: delivery.stopFree.of, stopFree: delivery.stopFree.count, deliveryMs: Number(deliveryMs.toFixed(1)), reportMs: Number(reportMs.toFixed(1)) }, items: 410, done: model.system.doneTotal, modelItems: items.length, modelBuildMs: Number(buildMs.toFixed(1)), snapshotBytes: bytes, openDashboards: dashboards.length, patchesPerChange: patches[0]!.length, changeMs: Number(changeMs.toFixed(1)), timingTargetAsserted: assertTiming }));
  await service.close();
  store.close();
} finally {
  await rm(root, { recursive: true, force: true });
}
