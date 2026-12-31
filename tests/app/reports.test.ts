import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildReport, reportSince } from "../../src/app/reports";
import { applyRetention } from "../../src/app/retention";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const H = 3_600_000;
const NOW = new Date("2026-10-20T00:00:00.000Z");
const at = (base: string, hours: number) => new Date(Date.parse(base) + hours * H).toISOString();

const config = {
  repositories: { alpha: { pipeline: "delivery" }, beta: { pipeline: "delivery" } },
  pipelines: { delivery: { stages: [{ id: "implementation" }, { id: "review", name: "Code review", exitGate: [{ task: "change.findingsResolved" }] }, { id: "cleanup" }] } },
} as unknown as ConveyorConfig;

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-report-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  const db = store.sqlite();
  for (const id of ["alpha", "beta"]) store.upsertRepository({ id, configName: id, source: "github", address: `o/${id}`, folder: "/f", configHash: "h" });
  let sequence = 0;
  const issue = (id: string, repository: string, number: number, projected: string, enrolledAt: string | null) => {
    store.upsertIssue({ id, repositoryId: repository, sourceNumber: number, sourceUrl: `https://x/${number}`, title: `Item ${number}`, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.setIssueProjection(id, { stage: "implementation", state: projected, warning: null });
    if (enrolledAt) db.query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES (?, ?, 1, 'active', ?)").run(`e-${id}`, id, enrolledAt);
  };
  const run = (issueId: string, stage: string, status: string, startedAt: string, hours: number | null, input = 0, output = 0, cached = 0) => {
    const id = `r${++sequence}`;
    db.query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES (?, ?, ?, 1, 'producer', ?, 'h', ?, ?)")
      .run(id, issueId, stage, status, startedAt, hours === null ? null : at(startedAt, hours));
    db.query("INSERT INTO usage_cost_entries(id, run_id, input_tokens, output_tokens, cached_tokens, source, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, 'unavailable', 0, ?)")
      .run(`u${sequence}`, id, input, output, cached, startedAt);
  };
  const transition = (issueId: string, kind: string, from: string, to: string, createdAt: string) => {
    db.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)")
      .run(`t${++sequence}`, issueId, from, to, createdAt, createdAt, kind);
  };
  const wait = (issueId: string, since: string, hours: number) => {
    db.query("INSERT INTO task_executions(id, issue_id, stage, stage_epoch, attempt, list, task_instance_id, idempotency_key, state, recovery_state, started_at, pending_since, updated_at) VALUES (?, ?, 'implementation', 1, 1, 'exit-gate', 'ciGate', ?, 'completed', 'not-needed', ?, ?, ?)")
      .run(`w${++sequence}`, issueId, `k${sequence}`, since, since, at(since, hours));
  };

  // alpha#1: delivered this month after one review return and one stop.
  const a1 = "2026-10-10T00:00:00.000Z";
  issue("a1", "alpha", 1, "done", a1);
  run("a1", "implementation", "succeeded", a1, 1, 900, 100, 600);
  wait("a1", at(a1, 1), 0.5);
  transition("a1", "advance", "implementation", "review", at(a1, 1.5));
  run("a1", "review", "succeeded", at(a1, 1.5), 0.5, 200, 0, 100);
  transition("a1", "correction", "review", "implementation", at(a1, 2));
  transition("a1", "stopped", "implementation", "implementation", at(a1, 2));
  transition("a1", "resumed", "implementation", "implementation", at(a1, 4));
  run("a1", "implementation", "failed", at(a1, 4), 1, 800, 0, 0);
  transition("a1", "advance", "cleanup", "cleanup", at(a1, 10));
  // alpha#2: in progress, a run still going.
  issue("a2", "alpha", 2, "active", "2026-10-19T00:00:00.000Z");
  run("a2", "implementation", "running", "2026-10-19T22:00:00.000Z", null, 0, 0, 0);
  // alpha#3: imported as done with no recorded delivery.
  issue("a3", "alpha", 3, "done", null);
  // beta#7: delivered last month, first pass.
  const b7 = "2026-09-01T00:00:00.000Z";
  issue("b7", "beta", 7, "done", b7);
  run("b7", "implementation", "succeeded", b7, 2, 3000, 0, 0);
  transition("b7", "advance", "cleanup", "cleanup", at(b7, 6));
  return store;
}

describe("buildReport", () => {
  test("totals and per-item averages count delivered items over their whole life and leave imported items out", async () => {
    const store = await world();
    const report = buildReport({ store, config, period: "all", repository: null, now: NOW });
    expect(report.totals).toMatchObject({
      delivered: 2, inProgress: 1, runs: 5, failedRuns: 1,
      inputTokens: 4900, outputTokens: 100, cachedTokens: 700,
      avgTokensPerItem: (2000 + 3000) / 2, avgRunsPerItem: 2, avgReturnsPerItem: 0.5, avgStopsPerItem: 0.5, firstPassRate: 0.5,
    });
    expect(report.totals.agentMs).toBe(2.5 * H + 2 * H + 2 * H); // a1 runs, b7 run, a2 running for 2 h
    expect(report.totals.avgLeadMs).toBe((10 + 6) / 2 * H);
    expect(report.totals.avgAgentMs).toBe((2.5 + 2) / 2 * H);
    expect(report.totals.avgChecksWaitMs).toBe(0.5 / 2 * H);
    expect(report.totals.avgWaitingForYouMs).toBe(2 / 2 * H);
    // a1: 10 - 2.5 - 0.5 - 2 = 5 h queued; b7: 6 - 2 = 4 h.
    expect(report.totals.avgQueuedMs).toBe(4.5 * H);
    expect(report.importedWithoutHistory).toBe(1);
    expect(report.byRepository.map((row) => [row.id, row.delivered, row.inProgress])).toEqual([["alpha", 1, 1], ["beta", 1, 0]]);
  });

  test("an Operator stop-summary run attributed to an item is not counted as one of its stage runs", async () => {
    const store = await world();
    const before = buildReport({ store, config, period: "all", repository: null, now: NOW });
    store.sqlite().query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES ('steer-1', 'a1', 'steering', 1, 'steering', 'failed', 'h', ?, ?)")
      .run("2026-10-10T05:00:00.000Z", "2026-10-10T05:00:01.000Z");
    const after = buildReport({ store, config, period: "all", repository: null, now: NOW });
    expect(after.totals).toEqual(before.totals);
    expect(after.providers).toEqual(before.providers);
    expect(after.stageTime).toEqual(before.stageTime);
  });

  test("a return from implementation to planning counts as a return for the item", async () => {
    const store = await world();
    store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES ('p1', 'a2', 'implementation', 'planning', 'completed', ?, ?, 'correction')")
      .run("2026-10-19T23:00:00.000Z", "2026-10-19T23:00:00.000Z");
    const report = buildReport({ store, config, period: "all", repository: "alpha", now: NOW });
    expect(report.returns.most.find((item) => item.number === 2)).toMatchObject({ returns: 1 });
    expect(report.returns.most.find((item) => item.number === 1)).toMatchObject({ returns: 1 });
  });

  test("a period keeps only what happened in it", async () => {
    const store = await world();
    const report = buildReport({ store, config, period: "30d", repository: null, now: NOW });
    expect(report.since).toBe(reportSince("30d", NOW));
    expect(report.totals).toMatchObject({ delivered: 1, runs: 4, inputTokens: 1900 });
    expect(reportSince("all", NOW)).toBeNull();
  });

});

describe("buildReport's headline definitions", () => {
  async function bare() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-report-"));
    directories.push(root);
    const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
    for (const id of ["alpha", "beta"]) store.upsertRepository({ id, configName: id, source: "github", address: `o/${id}`, folder: "/f", configHash: "h" });
    let sequence = 0;
    const deliver = (id: string, repository: string, finishedAt: string, corrections: { at?: string; status?: string; kind?: string; to?: string }[] = []) => {
      store.upsertIssue({ id, repositoryId: repository, sourceNumber: ++sequence, sourceUrl: `https://x/${sequence}`, title: id, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(id, { stage: "implementation", state: "done", warning: null });
      const insert = (kind: string, from: string, to: string, createdAt: string, status = "completed") =>
        store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(`t${++sequence}`, id, from, to, status, createdAt, createdAt, kind);
      for (const c of corrections) insert(c.kind ?? "correction", "review", c.to ?? "implementation", c.at ?? at(finishedAt, -2), c.status);
      insert("advance", "cleanup", "cleanup", finishedAt);
    };
    return { store, deliver };
  }
  const later = new Date("2027-01-10T00:00:00.000Z");

  test("first-pass and average returns count completed corrections only", async () => {
    const { store, deliver } = await bare();
    // Three items with 0, 1 and 3 returns (one to planning); a stop/resume pair and a failed correction do not count.
    deliver("zero", "alpha", "2026-10-10T10:00:00.000Z", [{ kind: "stopped" }, { kind: "resumed" }, { status: "failed" }]);
    deliver("one", "alpha", "2026-10-10T11:00:00.000Z", [{}]);
    deliver("three", "alpha", "2026-10-10T12:00:00.000Z", [{}, { to: "planning" }, {}]);
    deliver("p", "beta", "2026-09-01T10:00:00.000Z");
    const alpha = buildReport({ store, config, period: "all", repository: "alpha", now: later });
    expect(alpha.totals).toMatchObject({ delivered: 3, firstPassRate: 1 / 3, avgReturnsPerItem: 4 / 3 });
    expect(buildReport({ store, config, period: "all", repository: null, now: later }).totals).toMatchObject({ delivered: 4, firstPassRate: 0.5, avgReturnsPerItem: 1 });
  });
});

describe("buildReport after context history retention", () => {
  const TABLES = ["task_executions", "stage_cursors", "item_contexts", "stage_transitions", "runs", "usage_cost_entries", "findings", "enrollments", "pull_requests", "questions", "answers", "issues"];

  test("every period reports the same aggregates once expired context history is pruned, and only context_history changes", async () => {
    const store = await world();
    const db = store.sqlite();
    db.query("UPDATE issues SET source_state = 'closed', projection_changed_at = ? WHERE projected_state = 'done'").run(at(NOW.toISOString(), -24 * 40));
    const delivered = (db.query("SELECT id FROM issues WHERE projected_state = 'done' ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
    expect(delivered.length).toBeGreaterThan(1);
    for (const id of delivered) {
      for (let version = 1; version <= 4; version += 1) {
        store.executions().saveContext(id, { schemaVersion: 1, configHash: `h${version}` } as never, { stage: "implementation", taskInstanceId: `t${version}`, expectedEpoch: store.executions().stageEpoch(id) });
      }
    }
    const reports = () => (["all", "30d", "7d"] as const).flatMap((period) => [null, "alpha"].map((repository) => buildReport({ store, config, period, repository, now: NOW })));
    const rows = () => TABLES.map((table) => db.query(`SELECT * FROM ${table} ORDER BY 1`).all());
    const before = reports();
    const tablesBefore = rows();
    expect(store.executions().countExpiredContextHistory(at(NOW.toISOString(), -24 * 30))).toBe(delivered.length * 3);

    const report = await applyRetention({ store, artifacts: "/nonexistent", policy: { runHistoryMs: null, artifactsMs: null, contextHistoryMs: 30 * 86_400_000 }, now: NOW });

    expect(report.contextHistory.versions).toBe(delivered.length * 3);
    expect((db.query("SELECT COUNT(*) AS n FROM context_history").get() as { n: number }).n).toBe(delivered.length);
    expect(reports()).toEqual(before);
    expect(rows()).toEqual(tablesBefore);
  });
});

describe("buildReport beyond the live Done window", () => {
  const DAYS = 24 * H;
  /** A source-closed item delivered `daysAgo` days before NOW. */
  const deliver = (store: Awaited<ReturnType<typeof world>>, number: number, daysAgo: number, updatedDaysAgo = daysAgo) => {
    const id = `d${number}`;
    store.upsertIssue({ id, repositoryId: "alpha", sourceNumber: number, sourceUrl: `https://x/${number}`, title: `Item ${number}`, body: "", sourceState: "closed", labels: ["conveyor"], sourceUpdatedAt: new Date(NOW.getTime() - updatedDaysAgo * DAYS).toISOString() });
    store.setIssueProjection(id, { stage: null, state: "done", warning: null });
    const finishedAt = new Date(NOW.getTime() - daysAgo * DAYS).toISOString();
    store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, 'cleanup', 'cleanup', 'completed', ?, ?, 'advance')")
      .run(`dt${number}`, id, finishedAt, finishedAt);
    return finishedAt;
  };

  test("AC-7.1 a historical period counts every delivered item, including those outside the newest 50", async () => {
    const store = await world();
    const delivered = (period: "all" | "12m", repository: string | null) => buildReport({ store, config, period, repository, now: NOW }).totals.delivered;
    const baseline = { all: [delivered("all", null), delivered("all", "alpha")], "12m": [delivered("12m", null), delivered("12m", "alpha")] };
    for (let index = 0; index < 60; index += 1) deliver(store, 100 + index, 1 + index * 5);
    for (const period of ["all", "12m"] as const) {
      const all = buildReport({ store, config, period, repository: null, now: NOW });
      const drilled = buildReport({ store, config, period, repository: "alpha", now: NOW });
      expect(all.totals.delivered).toBe(baseline[period][0]! + 60);
      expect(drilled.totals.delivered).toBe(baseline[period][1]! + 60);
      expect(all.trend.reduce((total, point) => total + point.delivered, 0)).toBe(all.totals.delivered);
    }
  });

  test("AC-7.2 the period filters by delivery time, not by when the source last updated the item", async () => {
    const store = await world();
    const delivered = (period: "all" | "30d") => buildReport({ store, config, period, repository: "alpha", now: NOW }).totals.delivered;
    const baseline = { recent: delivered("30d"), all: delivered("all") };
    // Both were updated at the source long ago, out of any recent Done window.
    deliver(store, 200, 5, 400);
    deliver(store, 201, 200, 400);
    expect(delivered("30d") - baseline.recent).toBe(1);
    expect(delivered("all") - baseline.all).toBe(2);
  });
});

describe("the report's trend and breakdowns", () => {
  const stages = [
    { id: "implementation", actions: [], exitGate: [{ id: "ciGate", task: "ci.passed" }] },
    { id: "review", name: "Code review", actions: [], exitGate: [{ task: "change.findingsResolved" }] },
    { id: "cleanup", actions: [], exitGate: [] },
  ];
  const configured = {
    ...config,
    pipelines: { delivery: { stages } },
    agents: { builder: { runner: "main" }, reviewer: { runner: "backup" } },
    runners: { main: { type: "claude-code" }, backup: { type: "codex" } },
  } as unknown as ConveyorConfig;
  const day = (report: ReturnType<typeof buildReport>, start: string) => report.trend.find((point) => point.start === start);
  const enrol = (store: ConveyorStore, issueId: string, createdAt: string) => store.sqlite()
    .query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES (?, ?, NULL, 'implementation', 'completed', ?, ?, 'advance')")
    .run(`enrol-${issueId}`, issueId, createdAt, createdAt);

  test("a 30-day period is counted by day, and moves, returns, stops, deliveries, tokens and agent time land on the day they happened", async () => {
    const store = await world();
    const report = buildReport({ store, config, period: "30d", repository: null, now: NOW });
    expect(report.granularity).toBe("day");
    expect(report.trend[0]?.start).toBe("2026-09-20");
    expect(report.trend.at(-1)?.start).toBe("2026-10-20");
    expect(day(report, "2026-10-10")).toEqual({
      start: "2026-10-10", moved: 1, delivered: 1, returns: 1, stops: 1, questions: 0,
      tokens: 2000, ciWaitMs: 0, otherWaitMs: 0.5 * H, agentMs: 2.5 * H, avgLeadMs: 10 * H,
    });
    expect(day(report, "2026-10-19")).toMatchObject({ moved: 0, delivered: 0, agentMs: 2 * H });
    expect(buildReport({ store, config, period: "12m", repository: null, now: NOW }).granularity).toBe("week");
  });

  test("a wait on a CI task counts as waiting on CI, and a wait on any other task as another wait", async () => {
    const store = await world();
    expect(day(buildReport({ store, config: configured, period: "30d", repository: null, now: NOW }), "2026-10-10")).toMatchObject({ ciWaitMs: 0.5 * H, otherWaitMs: 0 });
    expect(day(buildReport({ store, config, period: "30d", repository: null, now: NOW }), "2026-10-10")).toMatchObject({ ciWaitMs: 0, otherWaitMs: 0.5 * H });
  });

  test("questions count on the day an agent asked them, answered or not", async () => {
    const store = await world();
    const db = store.sqlite();
    db.query("INSERT INTO questions(id, issue_id, prompt, reason, options_json, status, created_at, answered_at) VALUES ('q1', 'a2', 'p', 'r', '[]', 'answered', ?, ?)")
      .run("2026-10-17T10:00:00.000Z", "2026-10-18T12:00:00.000Z");
    db.query("INSERT INTO questions(id, issue_id, prompt, reason, options_json, status, created_at, answered_at) VALUES ('q2', 'a2', 'p', 'r', '[]', 'open', ?, NULL)")
      .run("2026-10-19T10:00:00.000Z");
    const report = buildReport({ store, config, period: "30d", repository: null, now: NOW });
    expect(["2026-10-17", "2026-10-18", "2026-10-19", "2026-10-20"].map((start) => day(report, start)?.questions)).toEqual([1, 0, 1, 0]);
  });

  test("each repository's stops and questions are those of the period, not what stands still now", async () => {
    const store = await world();
    const db = store.sqlite();
    store.setIssueProjection("a2", { stage: "implementation", state: "needs-intervention", warning: null });
    expect(buildReport({ store, config, period: "30d", repository: null, now: NOW }).calls).toEqual([
      { id: "alpha", stops: 1, questions: 0 },
      { id: "beta", stops: 0, questions: 0 },
    ]);
    db.query("INSERT INTO questions(id, issue_id, prompt, reason, options_json, status, created_at, answered_at) VALUES ('q1', 'a2', 'p', 'r', '[]', 'open', ?, NULL)").run("2026-10-19T10:00:00.000Z");
    db.query("INSERT INTO questions(id, issue_id, prompt, reason, options_json, status, created_at, answered_at) VALUES ('q0', 'a2', 'p', 'r', '[]', 'answered', ?, ?)").run("2026-08-01T10:00:00.000Z", "2026-08-01T11:00:00.000Z");
    expect(buildReport({ store, config, period: "30d", repository: null, now: NOW }).calls[0]).toEqual({ id: "alpha", stops: 1, questions: 1 });
    expect(buildReport({ store, config, period: "all", repository: null, now: NOW }).calls[0]).toEqual({ id: "alpha", stops: 1, questions: 2 });
  });

  test("tokens are grouped by the harness of the agent each run's execution names, with each repository's part", async () => {
    const store = await world();
    const db = store.sqlite();
    const runs = db.query("SELECT id, stage_id FROM runs WHERE issue_id = 'a1' ORDER BY started_at").all() as Array<{ id: string; stage_id: string }>;
    for (const run of runs) {
      db.query("INSERT INTO run_events(run_id, sequence, type, payload_json, created_at) VALUES (?, 1, 'execution', ?, ?)")
        .run(run.id, JSON.stringify({ agentId: run.stage_id === "review" ? "reviewer" : "builder" }), "2026-10-10T00:00:00.000Z");
    }
    const report = buildReport({ store, config: configured, period: "all", repository: null, now: NOW });
    expect(report.providers).toEqual([
      { provider: "unknown", runs: 2, inputTokens: 3000, outputTokens: 0, cachedTokens: 0, byRepository: [{ id: "beta", tokens: 3000 }, { id: "alpha", tokens: 0 }] },
      { provider: "claude-code", runs: 2, inputTokens: 1700, outputTokens: 100, cachedTokens: 600, byRepository: [{ id: "alpha", tokens: 1800 }] },
      { provider: "codex", runs: 1, inputTokens: 200, outputTokens: 0, cachedTokens: 100, byRepository: [{ id: "alpha", tokens: 200 }] },
    ]);
  });

  test("time per stage averages each item's visits from arriving until it moved on, with the agents' run time and the returns its gate sent back", async () => {
    const store = await world();
    enrol(store, "a1", "2026-10-10T00:00:00.000Z");
    const report = buildReport({ store, config, period: "all", repository: null, now: NOW });
    expect(report.stageTime).toEqual([
      // a1 spent 1.5 h, then 8 h after review sent it back; the agents ran 2 h for each of a1, b7 and a2.
      { id: "implementation", name: "Implementation", items: 3, avgMs: 9.5 * H, avgAgentMs: 2 * H, returnsFrom: 0 },
      { id: "review", name: "Code review", items: 1, avgMs: 0.5 * H, avgAgentMs: 0.5 * H, returnsFrom: 1 },
    ]);
  });

  test("returns count, for the items active in the period, how often each was sent back, and list those sent back", async () => {
    const store = await world();
    const report = buildReport({ store, config, period: "all", repository: null, now: NOW });
    expect(report.returns.distribution).toEqual([{ returns: "0", items: 2 }, { returns: "1", items: 1 }, { returns: "2", items: 0 }, { returns: "3+", items: 0 }]);
    expect(report.returns.most).toEqual([{ repository: "alpha", number: 1, title: "Item 1", returns: 1, stops: 1, delivered: true }]);
  });

  test("chosen repositories narrow every figure, a single repository chooses itself, and none or unknown ones mean every repository", async () => {
    const store = await world();
    const alpha = buildReport({ store, config, period: "all", repository: null, repositories: ["alpha"], now: NOW });
    expect(alpha.selected).toEqual(["alpha"]);
    expect(alpha.repositories).toEqual(["alpha", "beta"]);
    expect(alpha.totals.delivered).toBe(1);
    expect(alpha.byRepository.map((row) => row.id)).toEqual(["alpha"]);
    expect(buildReport({ store, config, period: "all", repository: "beta", now: NOW }).selected).toEqual(["beta"]);
    expect(buildReport({ store, config, period: "all", repository: null, repositories: ["alpha", "beta"], now: NOW }).totals.delivered).toBe(2);
    expect(buildReport({ store, config, period: "all", repository: null, now: NOW }).selected).toEqual(["alpha", "beta"]);
  });
});
