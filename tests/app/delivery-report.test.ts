import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildDrilldown, deliveryRanges, parseReportDate } from "../../src/app/delivery-report";
import { buildReport } from "../../src/app/reports";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const H = 3_600_000;
const MIN = 60_000;
const NOW = new Date("2026-12-26T12:00:00.000Z");
const at = (base: string, ms: number) => new Date(Date.parse(base) + ms).toISOString();

const config = {
  settings: { stopFreeTarget: 90 },
  repositories: { alpha: { pipeline: "delivery" }, beta: { pipeline: "delivery" } },
  pipelines: { delivery: { stages: [{ id: "implementation" }, { id: "review" }] } },
} as unknown as ConveyorConfig;

async function world(extra: { repositories?: string[] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-delivery-report-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  const db = store.sqlite();
  for (const id of ["alpha", "beta", ...(extra.repositories ?? [])]) store.upsertRepository({ id, configName: id, source: "github", address: `o/${id}`, folder: "/f", configHash: "h" });
  let sequence = 0;
  let number = 0;
  /** An enrolled item; `merges` are the instants its pull requests merged (one row each). */
  const item = (id: string, repository: string, enrolledAt: string, merges: string[] = [], options: { state?: string; stateReason?: string } = {}) => {
    number += 1;
    store.upsertIssue({
      id, repositoryId: repository, sourceNumber: number, sourceUrl: `https://x/${number}`, title: `Item ${number}`, body: "",
      sourceState: options.state ?? "open", ...(options.stateReason ? { sourceStateReason: options.stateReason } : {}), labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    db.query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES (?, ?, 1, 'active', ?)").run(`e-${id}`, id, enrolledAt);
    // The item's history reaches back to its enrolment: replace the discovery the store just recorded with one at that time.
    db.query("DELETE FROM events WHERE issue_id = ?").run(id);
    db.query("INSERT INTO events(type, occurred_at, repository_id, issue_id, actor_kind, payload_json) VALUES ('item.discovered', ?, ?, ?, 'system', ?)").run(enrolledAt, repository, id, JSON.stringify({ number }));
    merges.forEach((mergedAt) => pullRequest(id, mergedAt));
    return id;
  };
  const pullRequest = (id: string, mergedAt: string | null, state = "merged") => {
    db.query("INSERT INTO pull_requests(id, enrollment_id, source_number, url, state, merged_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(`pr${++sequence}`, `e-${id}`, 100 + sequence, "https://x/pr", state, mergedAt, mergedAt ?? "2026-01-01T00:00:00Z");
  };
  const transition = (issueId: string, kind: string, createdAt: string, extras: { cause?: string | null; gate?: string | null; from?: string; to?: string } = {}) => {
    const id = `t${++sequence}`;
    db.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind, cause, gate) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)")
      .run(id, issueId, extras.from ?? "implementation", extras.to ?? "implementation", createdAt, createdAt, kind, extras.cause ?? null, extras.gate ?? null);
    return id;
  };
  const stop = (issueId: string, createdAt: string, cause: string | null = "Other") => transition(issueId, "stopped", createdAt, { cause });
  const event = (issueId: string, type: string, occurredAt: string, actorKind: string, payload: object = {}) => {
    db.query("INSERT INTO events(type, occurred_at, repository_id, issue_id, actor_kind, actor_id, payload_json) VALUES (?, ?, 'alpha', ?, ?, NULL, ?)")
      .run(type, occurredAt, issueId, actorKind, JSON.stringify(payload));
  };
  /** Who ended a stop, as the store records it when the action takes effect. */
  const clearance = (stopId: string, actor: "Conveyor" | "Operator" | "Person") => {
    db.query("INSERT INTO stop_clearances(stop_id, issue_id, actor, created_at) VALUES (?, (SELECT issue_id FROM stage_transitions WHERE id = ?), ?, 'now') ON CONFLICT(stop_id) DO UPDATE SET actor = excluded.actor").run(stopId, stopId, actor);
  };
  const actorOfKind = (kind: string) => kind === "user" || kind === "cli" ? "Person" : kind === "agent" ? "Operator" : kind === "system" ? "Conveyor" : null;
  /** An action that asked for the item's stage to run again: the event, and its actor as whoever ended the stop the item was in. */
  const requeued = (issueId: string, occurredAt: string, actorKind: string, reason = "retry") => {
    event(issueId, "item.requeued", occurredAt, actorKind, { reason });
    const open = store.openStopId(issueId);
    const actor = actorOfKind(actorKind);
    if (open !== null && actor !== null) clearance(open, actor);
  };
  /** A person's edit of the workflow labels: the event, and that person as whoever ended the stop the item was in. */
  const labelEdit = (issueId: string, occurredAt: string, number: number) => {
    event(issueId, "item.workflowLabelsEdited", occurredAt, "webhook", { number });
    const open = store.openStopId(issueId);
    if (open !== null) clearance(open, "Person");
  };
  return { store, db, item, pullRequest, transition, stop, event, requeued, labelEdit, clearance, sequence: () => ++sequence };
}

const report = (w: Awaited<ReturnType<typeof world>>, options: { repository?: string | null; period?: "7d" | "30d" | "90d" | "12m" | "all"; range?: { from: string; to: string } | null; cfg?: ConveyorConfig } = {}) =>
  buildReport({ store: w.store, config: options.cfg ?? config, period: options.period ?? "30d", repository: options.repository ?? null, range: options.range ?? null, now: NOW });

const entries = (w: Awaited<ReturnType<typeof world>>, figure: string, value: string | null = null, options: { repository?: string | null; range?: { from: string; to: string } } = {}) =>
  buildDrilldown({
    store: w.store, config, repository: options.repository ?? null, now: NOW,
    scope: options.range ? { kind: "dates", from: options.range.from, to: options.range.to } : { kind: "period", period: "30d" },
  }, figure, value)!.entries;

const D1 = "2026-12-10T00:00:00.000Z";
const M = "2026-12-20T00:00:00.000Z";

describe("the merged cohort", () => {
  test("AC-1.1 AC-1.2 a selected repository counts only its own items, stops, rework and check time", async () => {
    const w = await world();
    w.item("a1", "alpha", D1, [M]);
    w.item("a2", "alpha", D1, [M]);
    w.stop("a2", at(M, -H), "Environment");
    for (const id of ["b1", "b2", "b3"]) w.item(id, "beta", D1, [M]);
    w.stop("b1", at(M, -5 * H), "CI failure");
    w.transition("b2", "correction", at(M, -3 * H), { from: "review", gate: "ci.passed" });
    for (const [run, start] of [["r1", 0], ["r2", 20 * MIN]] as const) {
      w.db.query("INSERT INTO check_executions(item_id, run_id, name, head_sha, started_at, completed_at) VALUES ('b3', ?, 'test', 'sha1', ?, ?)")
        .run(run, at(M, -H + start), at(M, -H + start + 10 * MIN));
    }

    const alpha = report(w, { repository: "alpha" }).delivery;
    expect(alpha.stopFree).toMatchObject({ count: 1, of: 2, share: 0.5 });
    expect(entries(w, "cohort", null, { repository: "alpha" }).map((entry) => entry.title).sort()).toEqual(["Item 1", "Item 2"]);
    expect(alpha.causes.map((row) => [row.cause, row.stops])).toEqual([["Environment", 1]]);
    expect(alpha.rework).toEqual([]);
    expect(alpha.unchangedCodeCheckMs).toBe(0);

    const beta = report(w, { repository: "beta" }).delivery;
    expect(beta.stopFree).toMatchObject({ count: 2, of: 3 });
    expect(beta.causes.map((row) => row.cause)).toEqual(["CI failure"]);
    expect(beta.rework).toEqual([{ stage: "review", reason: "ci.passed", returns: 1 }]);
    expect(beta.unchangedCodeCheckMs).toBe(10 * MIN);
  });

  test("AC-8.1 AC-9.1 a stored Deploy stop is counted under Deploy and listed by its drill-down, and an Other stop is not", async () => {
    const w = await world();
    w.item("a1", "alpha", D1, [M]);
    const deployStop = w.stop("a1", at(M, -2 * H), "Deploy");
    w.stop("a1", at(M, -H), "Other");
    const causes = report(w).delivery.causes;
    expect(causes.find((row) => row.cause === "Deploy")).toMatchObject({ stops: 1, items: 1 });
    expect(causes.find((row) => row.cause === "Other")).toMatchObject({ stops: 1, items: 1 });
    const listed = entries(w, "cause-stops", "Deploy");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ stopId: deployStop, cause: "Deploy" });
  });

  test("AC-2.1 AC-2.2 all repositories pool the eligible items and leave out repositories that are not configured", async () => {
    const w = await world({ repositories: ["gone"] });
    w.item("a1", "alpha", D1, [M]);
    w.item("b1", "beta", D1, [M]);
    w.item("b2", "beta", D1, [M]);
    w.item("b3", "beta", D1, [M]);
    w.stop("b1", at(M, -H));
    w.stop("b2", at(M, -H));
    w.item("g1", "gone", D1, [M]);
    const all = report(w).delivery;
    expect(all.stopFree).toEqual({ count: 2, of: 4, share: 0.5 });
  });

  test("AC-3.1 chosen dates include the first instant and the last millisecond of the end day", async () => {
    const w = await world();
    w.item("m1", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-11T23:59:59.999Z"]);
    w.item("m2", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-12T00:00:00.000Z"]);
    w.item("m3", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-26T23:59:59.999Z"]);
    w.item("m4", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-27T00:00:00.000Z"]);
    const titles = (range: { from: string; to: string }) => entries(w, "cohort", null, { range }).map((entry) => entry.at).sort();
    expect(titles({ from: "2026-12-12", to: "2026-12-26" })).toEqual(["2026-12-12T00:00:00.000Z", "2026-12-26T23:59:59.999Z"]);
    expect(titles({ from: "2026-12-12", to: "2026-12-12" })).toEqual(["2026-12-12T00:00:00.000Z"]);
    expect(report(w, { range: { from: "2026-12-12", to: "2026-12-26" } }).delivery.stopFree.of).toBe(2);
    expect(report(w, { range: { from: "2026-12-12", to: "2026-12-26" } }).range).toEqual({ from: "2026-12-12", to: "2026-12-26" });
  });

  test("AC-4.1 each preset counts merges within its window ending now, never a future merge", async () => {
    const w = await world();
    const now = NOW.getTime();
    const lengths = { "7d": 7, "30d": 30, "90d": 90, "12m": 365 } as const;
    for (const [period, days] of Object.entries(lengths)) {
      const length = days * 24 * H;
      w.item(`in-${period}`, "alpha", "2025-01-01T00:00:00.000Z", [new Date(now - length + 1).toISOString()]);
      w.item(`out-${period}`, "alpha", "2025-01-01T00:00:00.000Z", [new Date(now - length - 1).toISOString()]);
    }
    w.item("future", "alpha", "2025-01-01T00:00:00.000Z", [new Date(now + H).toISOString()]);
    const count = (period: keyof typeof lengths) => report(w, { period }).delivery.stopFree.of;
    // Each wider window also holds the narrower windows' inside items, and never the future one.
    expect(count("7d")).toBe(1 + 0);
    const listed = (period: keyof typeof lengths) => buildDrilldown({ store: w.store, config, repository: null, now: NOW, scope: { kind: "period", period } }, "cohort", null)!.entries.length;
    expect([listed("7d"), listed("30d"), listed("90d"), listed("12m")]).toEqual([1, 3, 5, 7]);
  });

  test("AC-5.1 AC-6.1 AC-6.2 an unfinished item with a merge counts, and once, in each period", async () => {
    const w = await world();
    w.item("p", "alpha", D1, [M]);
    w.store.setIssueProjection("p", { stage: "review", state: "active", warning: null });
    w.item("q", "alpha", D1, []);
    w.pullRequest("q", null, "open");
    w.item("d", "alpha", D1, [M, at(M, H)]);
    w.item("d2", "beta", D1, [M]);
    w.item("f", "alpha", "2026-09-01T00:00:00.000Z", [at(M, -40 * 24 * H), M]);
    const delivery = report(w).delivery;
    // p, d, d2 and f once each (d twice merged, f merged in both periods); q is not merged.
    expect(delivery.stopFree.of).toBe(4);
    expect(entries(w, "cohort").filter((entry) => entry.title === "Item 3")).toHaveLength(1);
    expect(entries(w, "comparison").filter((entry) => entry.number === 5).map((entry) => entry.period).sort()).toEqual(["preceding", "selected"]);
    expect(report(w).totals.delivered).toBe(0);
  });

  test("AC-7.1 AC-8.1 roll-up parents and items closed without a merge are not in the cohort", async () => {
    const w = await world();
    w.item("r", "alpha", D1, [M]);
    w.item("c1", "alpha", D1);
    w.item("c2", "alpha", D1);
    w.db.query("INSERT INTO issue_relationships(parent_id, child_id) VALUES ('r', 'c1'), ('r', 'c2')").run();
    w.item("s", "alpha", D1, [M]);
    w.item("t", "alpha", D1, [], { state: "closed", stateReason: "not_planned" });
    w.item("u", "alpha", D1, []);
    w.pullRequest("u", null, "closed");
    expect(entries(w, "cohort").map((entry) => entry.title)).toEqual(["Item 4"]);
    expect(report(w).delivery.stopFree.of).toBe(1);
  });
});

describe("stop-free and without-a-person shares", () => {
  test("AC-9.1 AC-9.2 AC-16.1 AC-17.1 the share, rounded for display, with the target and the change in points", async () => {
    const w = await world();
    const mergedAt = (index: number) => at("2026-12-13T00:00:00.000Z", index * 60_000);
    for (let index = 0; index < 4; index += 1) w.item(`n${index}`, "alpha", "2026-12-12T00:00:00.000Z", [mergedAt(index)]);
    w.stop("n0", at(mergedAt(0), -H));
    // The preceding period of the same length: 2 merges, 1 stop-free.
    w.item("p0", "alpha", "2026-11-20T00:00:00.000Z", ["2026-12-01T00:00:00.000Z"]);
    w.item("p1", "alpha", "2026-11-20T00:00:00.000Z", ["2026-12-02T00:00:00.000Z"]);
    w.stop("p1", "2026-11-30T00:00:00.000Z");
    const delivery = report(w, { range: { from: "2026-12-12", to: "2026-12-26" } }).delivery;
    expect(delivery.stopFree).toEqual({ count: 3, of: 4, share: 0.75 });
    expect(delivery.target).toBe(90);
    expect(delivery.previous).toEqual({ count: 1, of: 2, share: 0.5 });
    expect(delivery.changePoints).toBe(25);
    expect(delivery.to).toBe("2026-12-27T00:00:00.000Z");
  });

  test("AC-9.2 130 of 206 reads 63%", async () => {
    const w = await world();
    for (let index = 0; index < 206; index += 1) {
      const id = w.item(`i${index}`, "alpha", "2026-12-12T00:00:00.000Z", [at("2026-12-13T00:00:00.000Z", index * MIN)]);
      if (index < 76) w.stop(id, "2026-12-12T12:00:00.000Z");
    }
    const delivery = report(w, { range: { from: "2026-12-12", to: "2026-12-26" } }).delivery;
    expect(delivery.stopFree).toMatchObject({ count: 130, of: 206 });
    expect(Math.round(delivery.stopFree.share! * 100)).toBe(63);
  });

  test("AC-9.3 AC-10.1 AC-11.1 AC-12.1 the window starts at the first enrolment and ends at the merge, whoever cleared the stop", async () => {
    const w = await world();
    // W was enrolled twice; its stop lies between the first enrolment and the second.
    w.item("w", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    w.db.query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES ('e-w2', 'w', 2, 'active', '2026-12-10T00:00:00.000Z')").run();
    w.stop("w", "2026-12-05T00:00:00.000Z");
    // X stopped before the period began; Y never stopped.
    w.item("x", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    w.stop("x", "2026-12-05T00:00:00.000Z");
    w.item("y", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    // Z stopped after its merge; K stopped exactly at its merge instant (a stop at the merge excludes the item).
    w.item("z", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    w.stop("z", "2026-12-16T00:00:00.000Z");
    w.item("k", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    w.stop("k", "2026-12-15T00:00:00.000Z");
    // Cleared by the Operator, and by Conveyor: both stopped.
    w.item("op", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    w.stop("op", "2026-12-05T00:00:00.000Z");
    w.requeued("op", "2026-12-05T00:00:00.000Z", "agent");
    w.item("sys", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    w.stop("sys", "2026-12-05T00:00:00.000Z");
    w.requeued("sys", "2026-12-05T00:00:01.000Z", "system");
    const range = { from: "2026-12-10", to: "2026-12-20" };
    const free = entries(w, "stop-free", null, { range }).map((entry) => entry.title);
    // Items are numbered in creation order: w=1, x=2, y=3, z=4, k=5, op=6, sys=7.
    expect(free.sort()).toEqual(["Item 3", "Item 4"]);
    expect(entries(w, "cohort", null, { range })).toHaveLength(7);
  });

  test("AC-13.1 AC-14.1 AC-24.1 a pause, a resume or an answered question is no stop, but a person's resume is a person", async () => {
    const w = await world();
    w.item("paused", "alpha", D1, [M]);
    w.requeued("paused", at(M, -2 * H), "user", "resume");
    w.item("cli", "alpha", D1, [M]);
    w.requeued("cli", at(M, -2 * H), "cli", "resume");
    w.item("asked", "alpha", D1, [M]);
    w.event("asked", "question.asked", at(M, -3 * H), "agent", { questionId: "q" });
    w.requeued("asked", at(M, -2 * H), "user", "answer");
    const delivery = report(w).delivery;
    expect(delivery.stopFree.count).toBe(3);
    expect(delivery.withoutPerson.count).toBe(0);
  });

  test("AC-23.1 AC-23.2 AC-25.1 AC-26.1 AC-27.1 AC-29.1 AC-30.1 only a person's action in the window excludes an item", async () => {
    const w = await world();
    for (const id of ["none", "retry", "outside", "operator", "auto", "answer", "message", "plainMessage"]) w.item(id, "alpha", D1, [M]);
    w.requeued("retry", at(M, -H), "user", "retry");
    w.requeued("outside", at(D1, -MIN), "user", "message");
    w.requeued("outside", at(M, MIN), "user", "resume");
    w.stop("operator", at(D1, H));
    w.requeued("operator", at(D1, H), "agent", "retry");
    w.requeued("auto", at(M, -H), "system", "retry");
    w.event("answer", "answer.recorded", at(M, -H), "user", { questionId: "q" });
    w.requeued("message", at(M, -H), "user", "message");
    w.event("plainMessage", "message.posted", at(M, -H), "user", { messageId: "m", role: "user" });
    const delivery = report(w).delivery;
    expect(delivery.withoutPerson.of).toBe(8);
    expect(delivery.withoutPerson.count).toBe(5);
    expect(entries(w, "without-person").map((entry) => entry.title).sort()).toEqual(["Item 1", "Item 3", "Item 4", "Item 5", "Item 8"]);
    // The Operator-only item is out of the stop-free share but stays without a person.
    expect(entries(w, "stop-free").map((entry) => entry.title)).not.toContain("Item 4");
    expect(entries(w, "without-person").map((entry) => entry.title)).toContain("Item 4");
    const control = await world();
    control.item("control", "alpha", D1, [M]);
    control.stop("control", at(D1, H));
    control.requeued("control", at(D1, H), "user", "retry");
    const controlReport = report(control).delivery;
    expect([controlReport.stopFree.count, controlReport.withoutPerson.count]).toEqual([0, 0]);
  });

  test("AC-28.1 a person's edit of the workflow labels excludes an item; other items are unaffected", async () => {
    const w = await world();
    w.item("moved", "alpha", D1, [M]);
    w.labelEdit("moved", at(M, -H), 1);
    w.item("echo", "alpha", D1, [M]);
    w.event("echo", "item.updated", at(M, -H), "webhook", { number: 2, changed: ["labels"] });
    expect(report(w).delivery.withoutPerson).toMatchObject({ count: 1, of: 2 });
  });

  test("AC-31.1 AC-31.2 AC-32.1 retained events that do not reach enrolment are labelled; an empty cohort has no share", async () => {
    const w = await world();
    w.item("old", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-15T00:00:00.000Z"]);
    w.db.query("DELETE FROM events WHERE issue_id = 'old'").run();
    w.event("old", "item.stageChanged", "2026-12-10T00:00:00.000Z", "system", {});
    const truncated = report(w, { range: { from: "2026-12-10", to: "2026-12-20" } }).delivery;
    expect(truncated.withoutPersonPartial).toBe(true);
    // The period that excludes the item has no label, and no share either.
    const empty = report(w, { range: { from: "2026-11-01", to: "2026-11-05" } }).delivery;
    expect(empty.withoutPersonPartial).toBe(false);
    expect(empty.withoutPerson.share).toBeNull();
    expect(empty.stopFree.share).toBeNull();
    const full = await world();
    full.item("fresh", "alpha", D1, [M]);
    expect(report(full).delivery.withoutPersonPartial).toBe(false);
  });

  test("AC-17.2 AC-18.1 AC-19.1 the preceding period ends where the selected one starts; none for all time or without merges", async () => {
    const w = await world();
    w.item("sel", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-12T00:00:00.000Z"]);
    w.item("prev", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-11T23:59:59.999Z"]);
    w.stop("prev", "2026-12-10T00:00:00.000Z");
    const range = { from: "2026-12-12", to: "2026-12-26" };
    const delivery = report(w, { range }).delivery;
    expect(delivery.stopFree).toMatchObject({ count: 1, of: 1 });
    expect(delivery.previous).toMatchObject({ count: 0, of: 1 });
    expect(delivery.changePoints).toBe(100);
    expect(entries(w, "comparison", null, { range }).map((entry) => [entry.at, entry.period])).toEqual([
      ["2026-12-12T00:00:00.000Z", "selected"], ["2026-12-11T23:59:59.999Z", "preceding"],
    ]);
    const lonely = report(w, { range: { from: "2026-12-12", to: "2026-12-26" }, cfg: config });
    expect(lonely.delivery.changePoints).not.toBeNull();
    const noPrevious = await world();
    noPrevious.item("only", "alpha", "2026-12-01T00:00:00.000Z", ["2026-12-13T00:00:00.000Z"]);
    const empty = report(noPrevious, { range }).delivery;
    expect(empty.previous).toBeNull();
    expect(empty.changePoints).toBeNull();
    const all = report(w, { period: "all" }).delivery;
    expect(all.stopFree.of).toBe(2);
    expect(all.previous).toBeNull();
    expect(all.changePoints).toBeNull();
    expect(all.from).toBeNull();
  });

  test("AC-20.1 AC-21.1 the target defaults to 90 and shows a configured one", async () => {
    const w = await world();
    const bare = { ...config, settings: {} } as unknown as ConveyorConfig;
    expect(report(w, { cfg: bare }).delivery.target).toBe(90);
    for (const target of [75, 0, 100, 62.5]) {
      expect(report(w, { cfg: { ...config, settings: { stopFreeTarget: target } } as unknown as ConveyorConfig }).delivery.target).toBe(target);
    }
  });
});

describe("stops by cause, clearance and rework", () => {
  test("AC-49.1 AC-50.1 AC-51.1 AC-52.1 a stop with no recorded cause is Not recorded; counts, items and the median", async () => {
    const w = await world();
    w.item("a", "alpha", D1, []);
    w.item("b", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    for (const [issue, hours] of [["a", 1], ["a", 3], ["b", 10]] as const) {
      w.stop(issue, at(start, hours * 24 * H), "CI failure");
      w.requeued(issue, at(start, hours * 24 * H + hours * H), "user", "retry");
      w.transition(issue, "resumed", at(start, hours * 24 * H + hours * H));
    }
    w.stop("a", at(start, 400 * H - 100 * H), "CI failure");
    w.stop("b", at("2026-12-01T00:00:00.000Z", 0), "Environment");
    w.stop("b", "2026-12-14T23:59:59.999Z", "CI failure");
    w.stop("a", at(NOW.toISOString(), 1), "CI failure");
    w.stop("a", "2026-12-16T00:00:00.000Z", null);
    w.stop("b", "2026-12-17T00:00:00.000Z", null);
    w.stop("b", "2026-12-18T00:00:00.000Z", "Other");
    const delivery = report(w).delivery;
    const row = (cause: string) => delivery.causes.find((candidate) => candidate.cause === cause);
    expect(row("Not recorded")).toMatchObject({ stops: 2, items: 2 });
    expect(row("Other")).toMatchObject({ stops: 1 });
    expect(row("CI failure")?.stops).toBeGreaterThanOrEqual(3);
    expect(row("Environment")?.stops).toBe(1);
    expect(row("Dependency")).toBeUndefined();
  });

  test("AC-52.1 AC-53.1 the median uses only cleared stops; an open stop is marked open", async () => {
    const w = await world();
    for (const id of ["a", "b", "c", "d"]) w.item(id, "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    for (const [id, hours] of [["a", 1], ["b", 3], ["c", 10]] as const) {
      w.stop(id, start, "CI failure");
      w.requeued(id, at(start, hours * H), "user", "retry");
      w.transition(id, "resumed", at(start, hours * H));
    }
    w.stop("d", at(NOW.toISOString(), -100 * H), "CI failure");
    const delivery = report(w).delivery;
    expect(delivery.causes.find((row) => row.cause === "CI failure")).toMatchObject({ stops: 4, items: 4, medianMs: 3 * H });
    const listed = entries(w, "cause-stops", "CI failure");
    expect(listed.filter((entry) => entry.open).map((entry) => entry.title)).toEqual(["Item 4"]);
    expect(listed.find((entry) => entry.open)?.clearedBy).toBeNull();
    expect(listed.filter((entry) => !entry.open).every((entry) => entry.clearedBy === "Person")).toBe(true);
    const two = await world();
    two.item("a", "alpha", D1, []);
    two.item("b", "alpha", D1, []);
    for (const [id, hours] of [["a", 1], ["b", 3]] as const) { two.stop(id, start, "Other"); two.requeued(id, at(start, hours * H), "user", "retry"); two.transition(id, "resumed", at(start, hours * H)); }
    expect(report(two).delivery.causes[0]?.medianMs).toBe(2 * H);
    const open = await world();
    open.item("o", "alpha", D1, []);
    open.stop("o", start, "Other");
    expect(report(open).delivery.causes[0]?.medianMs).toBeNull();
  });

  test("AC-54.1 AC-55.1 AC-56.1 AC-57.1 AC-58.1 the clearance actor, and the per-actor counts with zero listed", async () => {
    const w = await world();
    const ids = ["op1", "op2", "person", "conveyor1", "conveyor2", "conveyor3", "unknown", "open"];
    for (const id of ids) w.item(id, "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    const stopOf = new Map(ids.map((id) => [id, w.stop(id, start)]));
    w.requeued("op1", at(start, MIN), "agent");
    w.event("op2", "answer.recorded", at(start, MIN), "agent", { questionId: "q" });
    w.clearance(stopOf.get("op2")!, "Operator");
    w.requeued("person", at(start, MIN), "cli");
    for (const id of ["conveyor1", "conveyor2", "conveyor3"]) w.requeued(id, at(start, MIN), "system");
    for (const id of ["op1", "op2", "person", "conveyor1", "conveyor2", "conveyor3"]) w.transition(id, "resumed", at(start, MIN));
    w.transition("unknown", "resumed", at(start, 2 * MIN));
    w.stop("open", "2026-11-01T00:00:00.000Z");
    expect(report(w).delivery.clearedBy).toEqual([
      { actor: "Conveyor", stops: 3 }, { actor: "Operator", stops: 2 }, { actor: "Person", stops: 1 }, { actor: "Not recorded", stops: 1 },
    ]);
    const labels = await world();
    labels.item("l", "alpha", D1, []);
    labels.stop("l", start);
    labels.labelEdit("l", at(start, MIN), 1);
    labels.transition("l", "resumed", at(start, MIN));
    expect(report(labels).delivery.clearedBy.find((row) => row.actor === "Person")?.stops).toBe(1);
    expect(entries(w, "actor-stops", "Operator")).toHaveLength(2);
    expect(buildDrilldown({ store: w.store, config, repository: null, now: NOW, scope: { kind: "period", period: "30d" } }, "actor-stops", "Nobody")).toBeNull();
  });

  test("AC-53.1 a stopped item that is only paused, or has a label edit that leaves it stopped, is still open", async () => {
    const w = await world();
    w.item("p", "alpha", D1, []);
    w.item("e", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    w.stop("p", start, "Environment");
    w.transition("p", "paused", at(start, H));
    w.stop("e", start, "Environment");
    w.labelEdit("e", at(start, H), 1);
    const delivery = report(w).delivery;
    expect(delivery.clearedBy.every((row) => row.stops === 0)).toBe(true);
    const all = entries(w, "cause-stops", "Environment");
    expect(all).toHaveLength(2);
    expect(all.every((entry) => entry.open === true)).toBe(true);
    expect(delivery.causes.every((row) => row.medianMs === null)).toBe(true);
  });

  test("AC-53.1 AC-56.1 a label edit that left the item stopped does not take the Operator's clearance; one that ends in done is a person's clearance", async () => {
    const w = await world();
    w.item("op", "alpha", D1, []);
    w.item("done", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    w.stop("op", start, "Environment");
    w.labelEdit("op", at(start, H), 1);
    w.requeued("op", at(start, 5 * H), "agent");
    w.transition("op", "resumed", at(start, 5 * H));
    w.stop("done", start, "Environment");
    w.labelEdit("done", at(start, 2 * H), 2);
    w.transition("done", "resumed", at(start, 2 * H));
    const delivery = report(w).delivery;
    expect(delivery.clearedBy.filter((row) => row.stops > 0)).toEqual([{ actor: "Operator", stops: 1 }, { actor: "Person", stops: 1 }]);
    const cleared = entries(w, "cause-stops", "Environment");
    expect(cleared.find((entry) => entry.title === "Item 1")).toMatchObject({ open: false, clearedBy: "Operator" });
  });

  test("AC-55.1 AC-56.1 a label edit that leaves the item stopped, followed within a minute by an Operator retry, is cleared by the Operator at the retry's time", async () => {
    const w = await world();
    w.item("rapid", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    w.stop("rapid", start, "Environment");
    w.labelEdit("rapid", at(start, 30_000), 1);
    w.requeued("rapid", at(start, MIN), "agent");
    w.transition("rapid", "resumed", at(start, MIN));
    const entry = entries(w, "cause-stops", "Environment")[0]!;
    expect(entry).toMatchObject({ open: false, clearedBy: "Operator" });
    expect(entry.clearedAt).toBe(at(start, MIN));
  });

  test("AC-56.1 a person's retry whose requeue is recorded just after the move it caused clears the stop, even beside an earlier label edit", async () => {
    const w = await world();
    w.item("late", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    const late = w.stop("late", start, "Environment");
    w.labelEdit("late", at(start, 30_000), 1);
    w.transition("late", "resumed", at(start, MIN));
    // The retry read its stop before it wrote, so the clearance names that stop although the move was reconciled first.
    w.clearance(late, "Person");
    w.event("late", "item.requeued", at(start, MIN + 46), "user", { reason: "retry" });
    const entry = entries(w, "cause-stops", "Environment")[0]!;
    expect(entry).toMatchObject({ open: false, clearedBy: "Person" });
    expect(entry.clearedAt).toBe(at(start, MIN));
  });

  test("AC-56.1 a person's retry whose requeue is recorded many seconds after the move it caused still clears the stop, and the stop ends at the move", async () => {
    const w = await world();
    w.item("slow", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    const slow = w.stop("slow", start, "Environment");
    w.transition("slow", "resumed", at(start, MIN));
    w.clearance(slow, "Person");
    w.event("slow", "item.requeued", at(start, MIN + 5_500), "user", { reason: "retry" });
    const entry = entries(w, "cause-stops", "Environment")[0]!;
    expect(entry).toMatchObject({ open: false, clearedBy: "Person" });
    expect(entry.clearedAt).toBe(at(start, MIN));
  });

  test("AC-57.1 AC-53.1 a message to an item that was in no stop does not take credit for an earlier clearance, however soon after it", async () => {
    const w = await world();
    w.item("msg", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    w.stop("msg", start, "Environment");
    w.transition("msg", "resumed", at(start, MIN));
    w.requeued("msg", at(start, MIN + 5_500), "user", "message");
    expect(entries(w, "cause-stops", "Environment")[0]).toMatchObject({ open: false, clearedBy: "Not recorded" });
  });

  test("AC-56.1 AC-53.1 a requeue that names the stop clears it after the move; one that left the item stopped does not", async () => {
    const w = await world();
    w.item("named", "alpha", D1, []);
    w.item("paused", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    const named = w.stop("named", start, "Environment");
    w.transition("named", "resumed", at(start, MIN));
    w.clearance(named, "Person");
    const stuck = w.stop("paused", start, "Environment");
    w.clearance(stuck, "Person");
    const rows = entries(w, "cause-stops", "Environment");
    expect(rows.find((row) => row.stopId === named)).toMatchObject({ open: false, clearedBy: "Person" });
    expect(rows.find((row) => row.stopId === stuck)).toMatchObject({ open: true });
  });

  test("AC-56.1 AC-55.1 a stop a person cleared stays the person's when the Operator answers a later question within a minute", async () => {
    const w = await world();
    w.item("later", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    w.stop("later", start, "Environment");
    w.labelEdit("later", at(start, H), 1);
    w.transition("later", "resumed", at(start, H));
    w.event("later", "question.asked", at(start, H + 20_000), "agent", { questionId: "q3" });
    w.requeued("later", at(start, H + 30_000), "agent", "answer");
    const entry = entries(w, "cause-stops", "Environment")[0]!;
    expect(entry).toMatchObject({ open: false, clearedBy: "Person" });
    expect(entry.clearedAt).toBe(at(start, H));
  });

  test("AC-56.1 AC-55.1 a stop a person cleared stays the person's when the Operator answers a question opened a moment after the move", async () => {
    const w = await world();
    w.item("quick", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    w.stop("quick", start, "Environment");
    w.labelEdit("quick", at(start, H), 1);
    w.transition("quick", "resumed", at(start, H));
    w.event("quick", "question.asked", at(start, H + 1_000), "agent", { questionId: "q2" });
    w.requeued("quick", at(start, H + 2_000), "agent", "answer");
    const entry = entries(w, "cause-stops", "Environment")[0]!;
    expect(entry).toMatchObject({ open: false, clearedBy: "Person" });
    expect(entry.clearedAt).toBe(at(start, H));
  });

  test("AC-59.1 AC-60.1 rework is counted per stage and gate; an unrecorded gate is Not recorded", async () => {
    const w = await world();
    w.item("a", "alpha", D1, []);
    const start = "2026-12-15T00:00:00.000Z";
    for (const hours of [1, 2]) w.transition("a", "correction", at(start, hours * H), { from: "review", gate: "change.findingsResolved" });
    w.transition("a", "correction", at(start, 3 * H), { from: "review", gate: "ci.passed" });
    w.transition("a", "correction", at(start, 4 * H), { from: "implementation", gate: "script.run:lint" });
    w.transition("a", "correction", at(start, 5 * H), { from: "implementation" });
    w.transition("a", "correction", "2026-10-01T00:00:00.000Z", { from: "review", gate: "ci.passed" });
    w.db.query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, kind) VALUES ('pending', 'a', 'review', 'implementation', 'pending', ?, 'correction')").run(at(start, 6 * H));
    expect(report(w).delivery.rework).toEqual([
      { stage: "review", reason: "change.findingsResolved", returns: 2 },
      { stage: "implementation", reason: "Not recorded", returns: 1 },
      { stage: "implementation", reason: "script.run:lint", returns: 1 },
      { stage: "review", reason: "ci.passed", returns: 1 },
    ]);
  });
});

describe("time on checks that ran again on unchanged code", () => {
  const ci = (w: Awaited<ReturnType<typeof world>>, run: string, head: string, startedAt: string | null, completedAt: string | null, name = "test") =>
    w.db.query("INSERT INTO check_executions(item_id, run_id, name, head_sha, started_at, completed_at) VALUES ('i', ?, ?, ?, ?, ?)").run(run, name, head, startedAt, completedAt);
  const script = (w: Awaited<ReturnType<typeof world>>, id: string, startedAt: string, finishedAt: string | null, codeRef: string | null, reusedFrom: string | null = null) =>
    w.db.query("INSERT INTO step_executions(id, item_id, stage_id, step_id, kind, started_at, finished_at, outcome, code_ref, reused_from) VALUES (?, 'i', 'implementation', 'lint', 'script', ?, ?, 'done', ?, ?)")
      .run(id, startedAt, finishedAt, codeRef, reusedFrom);
  const start = "2026-12-15T10:00:00.000Z";

  test("AC-61.1 AC-61.2 AC-63.1 a repeat on the same commit adds its run time, a run on a new commit adds nothing", async () => {
    const w = await world();
    w.item("i", "alpha", D1, []);
    ci(w, "1", "A", start, at(start, 5 * MIN));
    ci(w, "2", "A", at(start, 10 * MIN), at(start, 12 * MIN));
    ci(w, "3", "B", at(start, 20 * MIN), at(start, 30 * MIN));
    expect(report(w).delivery.unchangedCodeCheckMs).toBe(2 * MIN);
    // A repeat that completed before the period began does not count.
    const old = await world();
    old.item("i", "alpha", D1, []);
    ci(old, "1", "A", "2026-10-01T00:00:00.000Z", "2026-10-01T00:05:00.000Z");
    ci(old, "2", "A", "2026-10-01T00:10:00.000Z", "2026-10-01T00:12:00.000Z");
    ci(old, "3", "A", at(start, 0), at(start, MIN));
    expect(report(old).delivery.unchangedCodeCheckMs).toBe(MIN);
  });

  test("AC-62.1 AC-63.1 AC-64.1 AC-66.1 a script check run again on unchanged code adds its time; reuse and unknown times add none", async () => {
    const w = await world();
    w.item("i", "alpha", D1, []);
    script(w, "s1", start, at(start, 3_000), "code1");
    script(w, "s2", at(start, MIN), at(start, MIN + 4_000), "code1");
    script(w, "s3", at(start, 2 * MIN), at(start, 2 * MIN + 9_000), "code2");
    script(w, "reuse", at(start, 3 * MIN), at(start, 3 * MIN), "code2", "s3");
    script(w, "nofinish", at(start, 4 * MIN), null, "code2");
    ci(w, "1", "A", start, at(start, MIN));
    ci(w, "2", "A", null, at(start, 2 * MIN));
    ci(w, "3", "A", at(start, 3 * MIN), at(start, 4 * MIN));
    expect(report(w).delivery.unchangedCodeCheckMs).toBe(4_000 + MIN);
  });
});

describe("parsing and the periods", () => {
  test("AC-3.3 only real calendar dates parse", () => {
    expect(parseReportDate("2026-12-12")).toBe(Date.parse("2026-12-12T00:00:00.000Z"));
    for (const bad of ["2026-13-45", "yesterday", "12/26/2026", "2026-02-30", "2026-1-1", ""]) expect(parseReportDate(bad)).toBeNull();
    expect(() => deliveryRanges({ kind: "dates", from: "2026-12-12", to: "2026-12-01" }, 0)).toThrow();
  });
});
