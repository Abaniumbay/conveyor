import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import renderToString from "preact-render-to-string";

import { buildReport, reportSince } from "../../src/app/reports";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { Reports } from "../../src/web/report-page";
import type { ReportMachineRow, ReportPeriod } from "../../src/web/types";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const NOW = new Date("2026-10-20T00:00:00.000Z");
const TEN_DAYS_AGO = "2026-10-10T00:00:00.000Z";
const config = { repositories: { alpha: { pipeline: "p" }, beta: { pipeline: "p" } }, pipelines: { p: { stages: [{ id: "implementation" }] } } } as unknown as ConveyorConfig;

type Who = "coordinator" | { id: string; name: string };
interface Spec {
  who: Who | null;
  /** When it started; default ten days before NOW. */
  at?: string;
  /** How long it ran; null while it still runs. */
  ms?: number | null;
  outcome?: "done" | "failed" | "interrupted" | "lost" | null;
  kind?: "agent" | "script";
  item?: string;
  /** How long it waited for a worker before it started. */
  waited?: number;
  /** A row that says it ran on a worker but does not say which. */
  anonymousWorker?: boolean;
}

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-machines-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  const db = store.sqlite();
  for (const id of ["alpha", "beta"]) store.upsertRepository({ id, configName: id, source: "github", address: `o/${id}`, folder: "/f", configHash: "h" });
  const issue = (id: string, repository: string, number: number) => {
    store.upsertIssue({ id, repositoryId: repository, sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: `Item ${number}`, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.setIssueProjection(id, { stage: "implementation", state: "active", warning: null });
  };
  issue("a1", "alpha", 1);
  issue("b1", "beta", 2);
  let sequence = 0;
  const step = (spec: Spec) => {
    const at = spec.at ?? TEN_DAYS_AGO;
    const ms = spec.ms === undefined ? 10 * MIN : spec.ms;
    const who = spec.who;
    db.query(`INSERT INTO step_executions (id, item_id, stage_id, step_id, kind, machine, worker_id, worker_name, started_at, finished_at, outcome, waiting_since)
      VALUES (?, ?, 'implementation', 's', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      `x${++sequence}`, spec.item ?? "a1", spec.kind ?? "script",
      who === null ? null : who === "coordinator" ? "coordinator" : "worker",
      spec.anonymousWorker || who === null || who === "coordinator" ? null : who.id,
      spec.anonymousWorker || who === null || who === "coordinator" ? null : who.name,
      at, ms === null ? null : new Date(Date.parse(at) + ms).toISOString(),
      spec.outcome === undefined ? (ms === null ? null : "done") : spec.outcome,
      spec.waited === undefined ? null : new Date(Date.parse(at) - spec.waited).toISOString(),
    );
  };
  /** A finished agent run from before #916: it has no step_executions row. */
  const oldRun = (item = "a1") => {
    const id = `r${++sequence}`;
    db.query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES (?, ?, 'implementation', 1, 'producer', 'succeeded', 'h', ?, ?)")
      .run(id, item, TEN_DAYS_AGO, new Date(Date.parse(TEN_DAYS_AGO) + H).toISOString());
  };
  const many = (count: number, spec: Spec) => { for (let i = 0; i < count; i += 1) step(spec); };
  const report = (period: ReportPeriod = "30d", repository: string | null = null) => buildReport({ store, config, period, repository, now: NOW });
  const machines = (period: ReportPeriod = "30d", repository: string | null = null) => report(period, repository).byMachine;
  return { store, db, step, oldRun, many, report, machines };
}

const PI = { id: "w-pi", name: "pi" };
const OLD = { id: "w-old", name: "old-box" };

/** The AC-1.1 fleet: coordinator 3 (10, 20, 30 min; one failed), pi 4 (1 h, 1 h, 30 min lost, 30 min failed), old-box 2 (5 min each). */
async function fleet() {
  const w = await world();
  w.step({ who: "coordinator", ms: 10 * MIN, kind: "script" });
  w.step({ who: "coordinator", ms: 20 * MIN, kind: "script" });
  w.step({ who: "coordinator", ms: 30 * MIN, kind: "agent", outcome: "failed" });
  w.step({ who: PI, ms: H });
  w.step({ who: PI, ms: H });
  w.step({ who: PI, ms: 30 * MIN, outcome: "lost" });
  w.step({ who: PI, ms: 30 * MIN, outcome: "failed" });
  w.many(2, { who: OLD, ms: 5 * MIN });
  return w;
}

const byName = (rows: readonly ReportMachineRow[]) => Object.fromEntries(rows.map((row) => [row.name, row]));

/** The Machines panel of the Reports page as rows of figure texts, one per machine card, with the figures' names first. */
function page(report: ReturnType<typeof buildReport>) {
  const html = renderToString(<Reports report={report} />);
  const start = html.indexOf('data-fold-panel="report-machines"');
  expect(start).toBeGreaterThan(-1);
  const section = html.slice(start, html.indexOf("</section>", start));
  const text = (cell: string) => cell.replace(/<[^>]+>/g, "").trim();
  const cards = [...section.matchAll(/<article class="report-provider report-machine">(.*?)<\/article>/gs)].map((card) => card[1]!);
  const rows = cards.map((card) => [text(/<h3>(.*?)<\/h3>/s.exec(card)![1]!), ...[...card.matchAll(/<dd>(.*?)<\/dd>/gs)].map((cell) => text(cell[1]!))]);
  const header = cards[0] ? ["Machine", ...[...cards[0].matchAll(/<dt>(.*?)<\/dt>/gs)].map((cell) => text(cell[1]!))] : [];
  return { html: section, header, rows, byName: Object.fromEntries(rows.map((row) => [row[0]!, row])) };
}

describe("the Reports machines: steps (AC-1)", () => {
  test("AC-1.1 counts, per machine, the steps that ran there, agent and script alike", async () => {
    const w = await fleet();
    expect(w.machines().map((row) => [row.name, row.steps])).toEqual([["Coordinator", 3], ["old-box", 2], ["pi", 4]]);
  });

  test("AC-1.2 the period limits the steps counted by their start, the cut-off included", async () => {
    const w = await world();
    for (const days of [2, 7, 19, 80, 233, 500]) w.step({ who: PI, at: new Date(NOW.getTime() - days * DAY).toISOString() });
    w.step({ who: { id: "w-solo", name: "solo" }, at: new Date(NOW.getTime() - 233 * DAY).toISOString() });
    expect(reportSince("7d", NOW)).toBe(new Date(NOW.getTime() - 7 * DAY).toISOString());
    const counts = (period: ReportPeriod) => Object.fromEntries(w.machines(period).map((row) => [row.name, row.steps]));
    expect(counts("7d")).toEqual({ pi: 2 });
    expect(counts("30d")).toEqual({ pi: 3 });
    expect(counts("90d")).toEqual({ pi: 4 });
    expect(counts("12m")).toEqual({ pi: 5, solo: 1 });
    expect(counts("all")).toEqual({ pi: 6, solo: 1 });
  });

  test("AC-1.3 the page has a card per machine with its step count", async () => {
    const w = await fleet();
    const machines = page(w.report());
    expect(machines.html).toContain('id="report-machines-heading"');
    expect(machines.html.match(/<article class="report-provider report-machine">/g)).toHaveLength(3);
    expect(machines.header).toEqual(["Machine", "Steps", "Run time", "Failed", "Lost with the worker", "Average wait for a worker"]);
    expect(machines.rows.map((row) => [row[0], row[1]])).toEqual([["Coordinator", "3"], ["old-box", "2"], ["pi", "4"]]);
  });

  test("AC-1.4 follows the repository filter, and leaves out steps of items that are gone", async () => {
    const w = await world();
    w.many(2, { who: PI, item: "a1" });
    w.many(3, { who: PI, item: "b1" });
    w.step({ who: "coordinator", item: "b1" });
    w.step({ who: PI, item: "gone-item" });
    const counts = (repository: string | null) => Object.fromEntries(w.machines("30d", repository).map((row) => [row.name, row.steps]));
    expect(counts("alpha")).toEqual({ pi: 2 });
    expect(counts("beta")).toEqual({ Coordinator: 1, pi: 3 });
    expect(counts(null)).toEqual({ Coordinator: 1, pi: 5 });
  });

  test("AC-1.5 an empty period has no rows and the page says so", async () => {
    const w = await world();
    w.step({ who: null });
    w.oldRun();
    for (const _ of [0, 1]) {
      expect(w.report().byMachine).toEqual([]);
      const machines = page(w.report());
      expect(machines.html).toContain('<p class="report-empty">Nothing recorded in this period.</p>');
      expect(machines.rows).toEqual([]);
      expect(machines.html).not.toContain('class="report-provider report-machine"');
    }
  });
});

describe("the Reports machines: run time (AC-2)", () => {
  test("AC-2.1 sums the started-to-finished times of the steps", async () => {
    const w = await fleet();
    expect(byName(w.machines())).toMatchObject({ Coordinator: { runMs: 3_600_000 }, pi: { runMs: 10_800_000 }, "old-box": { runMs: 600_000 } });
  });

  test("AC-2.2 a step still running counts its time up to now", async () => {
    const w = await fleet();
    w.step({ who: PI, at: new Date(NOW.getTime() - 2 * H).toISOString(), ms: null });
    expect(byName(w.machines()).pi).toMatchObject({ steps: 5, runMs: 10_800_000 + 7_200_000 });
  });

  test("AC-2.3 the page formats the run time like the other durations", async () => {
    const w = await fleet();
    const machines = page(w.report());
    expect(machines.header[2]).toBe("Run time");
    expect([machines.byName.Coordinator![2], machines.byName.pi![2], machines.byName["old-box"]![2]]).toEqual(["1.0 h", "3.0 h", "10 min"]);
  });
});

describe("the Reports machines: failed (AC-3)", () => {
  test("AC-3.1 the failed share is the failed steps of all the machine's steps; lost and interrupted never count as failed", async () => {
    const w = await fleet();
    expect(byName(w.machines())).toMatchObject({ Coordinator: { failedShare: 1 / 3 }, pi: { failedShare: 0.25 }, "old-box": { failedShare: 0 } });
    w.step({ who: PI, outcome: "interrupted" });
    expect(byName(w.machines()).pi).toMatchObject({ steps: 5, failedShare: 0.2 });
  });

  test("AC-3.2 the page shows the failed share as a percentage", async () => {
    const machines = page((await fleet()).report());
    expect(machines.header[3]).toBe("Failed");
    expect([machines.byName.Coordinator![3], machines.byName.pi![3], machines.byName["old-box"]![3]]).toEqual(["33%", "25%", "0%"]);
  });

  test("AC-3.3 a step that is still running is neither failed nor finished but counts in steps", async () => {
    const w = await world();
    w.step({ who: PI, outcome: "failed" });
    w.step({ who: PI, ms: null });
    expect(byName(w.machines()).pi).toMatchObject({ steps: 2, failedShare: 0.5 });
  });
});

describe("the Reports machines: lost with the worker (AC-4)", () => {
  test("AC-4.1 the lost share is separate from the failed share", async () => {
    const w = await fleet();
    w.many(2, { who: { id: "w-lost", name: "only-lost" }, outcome: "lost" });
    expect(byName(w.machines())).toMatchObject({
      pi: { lostShare: 0.25, failedShare: 0.25 }, Coordinator: { lostShare: 0 }, "old-box": { lostShare: 0 }, "only-lost": { lostShare: 1, failedShare: 0 },
    });
  });

  test("AC-4.2 the page shows it in its own column", async () => {
    const w = await fleet();
    w.many(2, { who: { id: "w-lost", name: "only-lost" }, outcome: "lost" });
    const machines = page(w.report());
    expect(machines.header[4]).toBe("Lost with the worker");
    expect(machines.header[3]).not.toBe(machines.header[4]);
    expect([machines.byName.pi![4], machines.byName["only-lost"]![4], machines.byName.Coordinator![4]]).toEqual(["25%", "100%", "0%"]);
  });
});

describe("the Reports machines: wait for a worker (AC-5)", () => {
  test("AC-5.1 the average wait is the mean of the steps that waited", async () => {
    const w = await world();
    w.step({ who: PI, waited: 2 * MIN });
    w.step({ who: PI, waited: 4 * MIN });
    w.step({ who: PI });
    w.step({ who: "coordinator" });
    const rows = byName(w.machines());
    expect(rows.pi).toMatchObject({ steps: 3, avgWaitMs: 180_000 });
    expect(rows.Coordinator!.avgWaitMs).toBeNull();
  });

  test("AC-5.2 the page shows the wait of a worker and a dash where there is none", async () => {
    const w = await world();
    w.step({ who: PI, waited: 2 * MIN });
    w.step({ who: PI, waited: 4 * MIN });
    w.step({ who: "coordinator" });
    w.many(2, { who: OLD });
    const machines = page(w.report());
    expect(machines.header[5]).toBe("Average wait for a worker");
    expect([machines.byName.pi![5], machines.byName["old-box"]![5], machines.byName.Coordinator![5]]).toEqual(["3 min", "–", "–"]);
  });

  test("AC-5.4 a wait for something else is not a wait for a worker", async () => {
    const w = await world();
    w.step({ who: PI });
    w.db.query("INSERT INTO task_executions(id, issue_id, stage, stage_epoch, attempt, list, task_instance_id, idempotency_key, state, recovery_state, started_at, pending_since, updated_at) VALUES ('t1', 'a1', 'implementation', 1, 1, 'exit-gate', 'ciGate', 'k1', 'completed', 'not-needed', ?, ?, ?)")
      .run(new Date(NOW.getTime() - 4 * H).toISOString(), new Date(NOW.getTime() - 13 * H).toISOString(), new Date(NOW.getTime() - H).toISOString());
    expect(byName(w.machines()).pi).toMatchObject({ steps: 1, avgWaitMs: null });
  });

  test("AC-5.6 a wait belongs only to the machine where the step finally started", async () => {
    const w = await world();
    w.step({ who: "coordinator", waited: 10 * MIN });
    w.step({ who: PI, waited: 2 * MIN });
    const rows = byName(w.machines());
    expect(rows.pi!.avgWaitMs).toBe(120_000);
    expect(rows.Coordinator).toMatchObject({ steps: 1, avgWaitMs: null });
  });
});

describe("the Reports machines: the coordinator (AC-6)", () => {
  test("AC-6.1 the coordinator is its own row, never folded into a worker named coordinator", async () => {
    const w = await fleet();
    w.step({ who: { id: "w-c", name: "coordinator" } });
    const rows = w.machines();
    expect(rows.filter((row) => row.name.toLowerCase() === "coordinator").map((row) => [row.key, row.kind, row.name, row.steps])).toEqual([
      ["coordinator", "coordinator", "Coordinator", 3], ["worker:w-c", "worker", "coordinator", 1],
    ]);
    const machines = page(w.report());
    expect(machines.rows.map((row) => [row[0], row[1]])).toContainEqual(["Coordinator", "3"]);
    expect(machines.rows.map((row) => [row[0], row[1]])).toContainEqual(["coordinator", "1"]);
  });

  test("AC-6.2 an installation without workers still reports the coordinator", async () => {
    const w = await world();
    w.many(2, { who: "coordinator" });
    expect(w.machines()).toEqual([{ key: "coordinator", kind: "coordinator", name: "Coordinator", steps: 2, runMs: 20 * MIN, failedShare: 0, lostShare: 0, avgWaitMs: null }]);
    expect(page(w.report()).rows).toEqual([["Coordinator", "2", "20 min", "0%", "0%", "–"]]);
  });
});

describe("the Reports machines: steps with no machine (AC-7)", () => {
  test("AC-7.1 are in no row and no count", async () => {
    const w = await fleet();
    w.step({ who: null, outcome: null, ms: null });
    w.step({ who: null, outcome: "interrupted" });
    w.oldRun();
    w.oldRun("b1");
    expect(w.machines("all").map((row) => [row.name, row.steps])).toEqual([["Coordinator", 3], ["old-box", 2], ["pi", 4]]);
    const only = await world();
    only.many(2, { who: null });
    only.oldRun();
    expect(only.machines("all")).toEqual([]);
  });

  test("AC-7.2 a worker row that lost its worker's identity is not attributed", async () => {
    const w = await world();
    w.step({ who: PI, anonymousWorker: true });
    expect(w.machines("all")).toEqual([]);
    w.step({ who: PI });
    expect(w.machines("all").map((row) => [row.name, row.steps])).toEqual([["pi", 1]]);
  });
});

describe("the Reports machines: workers revoked since (AC-8)", () => {
  test("AC-8.1 a revoked worker is reported by its name, with its figures", async () => {
    const w = await world();
    const workers = w.store.workers();
    workers.createEnrollment("old-box", "hash-1", new Date(Date.now() + 60_000).toISOString());
    const worker = workers.join("hash-1", "key-1")!;
    for (const outcome of ["done", "failed"] as const) {
      const id = w.store.stepExecutions().start({ itemId: "a1", stageId: "implementation", stepId: "s", kind: "script", machine: { kind: "worker", workerId: worker.id, name: worker.name } });
      w.store.stepExecutions().finish(id, outcome);
    }
    expect(workers.revoke(worker.id)).toBe(true);
    const report = buildReport({ store: w.store, config, period: "30d", repository: null, now: new Date(Date.now() + MIN) });
    expect(report.byMachine).toMatchObject([{ key: `worker:${worker.id}`, name: "old-box", steps: 2, failedShare: 0.5, lostShare: 0, avgWaitMs: null }]);
    expect(page(report).byName["old-box"]![1]).toBe("2");
  });

  test("AC-8.2 the name is the one recorded with the step, and a reused name does not merge two workers", async () => {
    const w = await world();
    w.many(2, { who: { id: "w1", name: "box" } });
    w.many(3, { who: { id: "w2", name: "box" } });
    w.step({ who: { id: "w-missing", name: "gone-box" } });
    const rows = w.machines();
    expect(rows.map((row) => [row.key, row.name, row.steps])).toEqual([["worker:w1", "box", 2], ["worker:w2", "box", 3], ["worker:w-missing", "gone-box", 1]]);
  });

  test("AC-8.3 a revoked worker's steps outside the period are not reported", async () => {
    const w = await world();
    w.many(2, { who: OLD, at: new Date(NOW.getTime() - 100 * DAY).toISOString() });
    expect(w.machines("30d")).toEqual([]);
    expect(w.machines("all").map((row) => [row.name, row.steps])).toEqual([["old-box", 2]]);
  });
});
