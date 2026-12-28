import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { parse } from "yaml";

import { buildFindingReport, isoWeek } from "../../src/app/finding-report";
import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-finding-report-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  const db = store.sqlite();
  for (const id of ["alpha", "beta"]) {
    store.upsertRepository({ id, configName: id, source: "github", address: `owner/${id}`, folder: `/work/${id}`, configHash: "h" });
  }
  let n = 0;
  const issue = (id: string, repositoryId: string) => {
    n += 1;
    store.upsertIssue({
      id, repositoryId, sourceNumber: n, sourceUrl: `https://example.test/${n}`, title: id,
      body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-01T00:00:00.000Z",
    });
  };
  const run = (id: string, issueId: string, startedAt: string, finishedAt: string | null, stage = "review") => {
    db.query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES (?, ?, ?, 1, 'reviewer', 'succeeded', 'h', ?, ?)")
      .run(id, issueId, stage, startedAt, finishedAt);
  };
  const finding = (id: string, issueId: string, o: { type?: string; author?: string; at: string; runId?: string | null; providerKey?: string | null; state?: string }) => {
    db.query("INSERT INTO findings(id, issue_id, run_id, provider_key, author, source, head_sha, state, body, created_at, type) VALUES (?, ?, ?, ?, ?, 'agent', 'sha', ?, 'b', ?, ?)")
      .run(id, issueId, o.runId ?? null, o.providerKey ?? null, o.author ?? "reviewer", o.state ?? "open", o.at, o.type ?? "general");
  };
  return { store, issue, run, finding };
}

describe("buildFindingReport", () => {
  test("counts every finding once by type, whatever its state", async () => {
    const { store, issue, finding } = await world();
    issue("a1", "alpha");
    finding("f1", "a1", { type: "bug", at: "2026-10-01T00:00:00.000Z" });
    finding("f2", "a1", { type: "bug", at: "2026-10-01T00:00:00.000Z", state: "dismissed" });
    finding("f3", "a1", { type: "security", at: "2026-10-01T00:00:00.000Z", state: "withdrawn" });
    const report = buildFindingReport(store);
    expect(report.total).toBe(3);
    expect(report.byType.bug).toBe(2);
    expect(report.byType.security).toBe(1);
    expect(report.byType.docs).toBe(0);
  });

  test("counts findings per repository", async () => {
    const { store, issue, finding } = await world();
    issue("a1", "alpha");
    issue("b1", "beta");
    finding("f1", "a1", { at: "2026-10-01T00:00:00.000Z" });
    finding("f2", "a1", { at: "2026-10-01T00:00:00.000Z" });
    finding("f3", "b1", { at: "2026-10-01T00:00:00.000Z" });
    expect(buildFindingReport(store).byRepository).toEqual({ alpha: 2, beta: 1 });
  });

  test("counts findings per stored author, including human and bot authors", async () => {
    const { store, issue, finding } = await world();
    issue("a1", "alpha");
    finding("f1", "a1", { author: "reviewer", at: "2026-10-01T00:00:00.000Z" });
    finding("f2", "a1", { author: "reviewer", at: "2026-10-01T00:00:00.000Z" });
    finding("f3", "a1", { author: "alice", at: "2026-10-01T00:00:00.000Z", providerKey: "review:1" });
    finding("f4", "a1", { author: "codex[bot]", at: "2026-10-01T00:00:00.000Z", providerKey: "review:2" });
    expect(buildFindingReport(store).byAuthor).toEqual({ reviewer: 2, alice: 1, "codex[bot]": 1 });
  });

  test("assigns findings to UTC ISO weeks across year and week boundaries", async () => {
    expect(isoWeek("2026-12-31T23:59:59.000Z")).toBe("2026-W53");
    const { store, issue, finding } = await world();
    issue("a1", "alpha");
    finding("f1", "a1", { at: "2026-10-18T23:59:59.000Z" }); // Sunday, W42
    finding("f2", "a1", { at: "2026-10-19T00:00:00.000Z" }); // Monday, W43
    finding("f3", "a1", { at: "2027-01-03T12:00:00.000Z" }); // Sunday, still 2026-W53
    finding("f4", "a1", { at: "2027-01-04T00:00:00.000Z" }); // Monday, 2027-W01
    finding("f5", "a1", { at: "2024-12-30T00:00:00.000Z" }); // Monday, 2025-W01
    expect(buildFindingReport(store).byWeek).toEqual({ "2026-W42": 1, "2026-W43": 1, "2026-W53": 1, "2027-W01": 1, "2025-W01": 1 });
  });

  test("shares count rounds with the type over all review rounds, including rounds without findings", async () => {
    const { store, issue, run, finding } = await world();
    issue("a1", "alpha");
    run("r1", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z");
    run("r2", "a1", "2026-10-02T00:00:00.000Z", "2026-10-02T01:00:00.000Z");
    run("r3", "a1", "2026-10-03T00:00:00.000Z", "2026-10-03T01:00:00.000Z");
    run("r4", "a1", "2026-10-04T00:00:00.000Z", "2026-10-04T01:00:00.000Z");
    run("impl", "a1", "2026-10-04T00:00:00.000Z", "2026-10-04T01:00:00.000Z", "implementation");
    finding("f1", "a1", { type: "bug", runId: "r1", at: "2026-10-01T00:30:00.000Z" });
    finding("f2", "a1", { type: "bug", runId: "r1", at: "2026-10-01T00:31:00.000Z" });
    finding("f3", "a1", { type: "bug", runId: "r2", at: "2026-10-02T00:30:00.000Z" });
    finding("f4", "a1", { type: "docs", runId: "r2", at: "2026-10-02T00:30:00.000Z" });
    // Imported during r3, so r3 holds a security finding.
    finding("f5", "a1", { type: "security", providerKey: "review:9", at: "2026-10-03T00:10:00.000Z" });
    const report = buildFindingReport(store);
    const share = (type: string) => report.typeShares.find((s) => s.type === type)!;
    expect(report.reviewRounds).toBe(4);
    expect(share("bug")).toMatchObject({ findings: 3, rounds: 2, share: 0.5 });
    expect(share("docs").share).toBe(0.25);
    expect(share("security").share).toBe(0.25);
    expect(share("style").share).toBe(0);
  });

  test("filters by repository and inclusive since before aggregating, with the denominator on run start", async () => {
    const { store, issue, run, finding } = await world();
    issue("a1", "alpha");
    issue("b1", "beta");
    run("old", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z");
    run("new", "a1", "2026-10-10T00:00:00.000Z", "2026-10-10T01:00:00.000Z");
    run("other", "b1", "2026-10-10T00:00:00.000Z", "2026-10-10T01:00:00.000Z");
    finding("f1", "a1", { type: "bug", runId: "old", at: "2026-10-01T00:30:00.000Z" });
    finding("f2", "a1", { type: "bug", runId: "new", at: "2026-10-10T00:00:00.000Z" });
    finding("f3", "b1", { type: "bug", runId: "other", at: "2026-10-10T00:30:00.000Z" });

    const scoped = buildFindingReport(store, { repositoryId: "alpha", since: "2026-10-10T00:00:00.000Z" });
    expect(scoped.total).toBe(1);
    expect(scoped.byRepository).toEqual({ alpha: 1 });
    expect(scoped.reviewRounds).toBe(1);
    expect(scoped.typeShares.find((s) => s.type === "bug")!.share).toBe(1);
    expect(buildFindingReport(store, { repositoryId: "beta" }).total).toBe(1);
    expect(buildFindingReport(store).total).toBe(3);
  });
});

describe("buildFindingReport with the configuration: review rounds are the runs of the stages configured for review", () => {
  const reviewing = (id: string) => ({ id, actions: [{ task: "agent.run" }], exitGate: [{ task: "change.findingsResolved" }] });
  const building = (id: string) => ({ id, actions: [{ task: "agent.run" }], exitGate: [{ task: "workspace.pushed" }] });
  const configOf = (pipelines: Record<string, Array<ReturnType<typeof reviewing>>>, repositories: Record<string, string>) => ({
    pipelines: Object.fromEntries(Object.entries(pipelines).map(([id, stages]) => [id, { stages }])),
    repositories: Object.fromEntries(Object.entries(repositories).map(([id, pipeline]) => [id, { pipeline }])),
  });

  test("AC-15.1: a run with no findings in a custom-named review stage is in the denominator", async () => {
    const { store, issue, run, finding } = await world();
    issue("a1", "alpha");
    run("r1", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "inspect");
    run("r2", "a1", "2026-10-02T00:00:00.000Z", "2026-10-02T01:00:00.000Z", "inspect");
    finding("f1", "a1", { type: "bug", runId: "r1", at: "2026-10-01T00:30:00.000Z" });
    const report = buildFindingReport(store, { config: configOf({ p: [building("build"), reviewing("inspect")] }, { alpha: "p", beta: "p" }) });
    expect(report.reviewRounds).toBe(2);
    expect(report.typeShares.find((entry) => entry.type === "bug")).toMatchObject({ findings: 1, rounds: 1, share: 0.5 });
  });

  test("AC-16.1: the rounds of repositories whose review stages have different ids are counted together and apart", async () => {
    const { store, issue, run, finding } = await world();
    issue("a1", "alpha");
    issue("b1", "beta");
    run("ra", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "inspect");
    run("rb", "b1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "audit");
    finding("fa", "a1", { type: "bug", runId: "ra", at: "2026-10-01T00:30:00.000Z" });
    finding("fb", "b1", { type: "docs", runId: "rb", at: "2026-10-01T00:30:00.000Z" });
    const config = configOf({ one: [reviewing("inspect")], two: [reviewing("audit")] }, { alpha: "one", beta: "two" });
    expect(buildFindingReport(store, { config }).reviewRounds).toBe(2);
    const alpha = buildFindingReport(store, { config, repositoryId: "alpha" });
    expect(alpha.reviewRounds).toBe(1);
    expect(alpha.typeShares.find((entry) => entry.type === "bug")!.share).toBe(1);
    const beta = buildFindingReport(store, { config, repositoryId: "beta" });
    expect(beta.reviewRounds).toBe(1);
    expect(beta.typeShares.find((entry) => entry.type === "docs")!.share).toBe(1);
    const both = buildFindingReport(store, { config });
    expect(both.typeShares.find((entry) => entry.type === "bug")).toMatchObject({ findings: 1, rounds: 1, share: 0.5 });
    expect(both.typeShares.find((entry) => entry.type === "docs")).toMatchObject({ findings: 1, rounds: 1, share: 0.5 });
  });

  test("AC-16.2: a stage id means what its own repository's pipeline says it means", async () => {
    const { store, issue, run } = await world();
    issue("a1", "alpha");
    issue("b1", "beta");
    run("ra", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "audit");
    run("rb", "b1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "audit");
    const config = configOf({ one: [building("audit")], two: [reviewing("audit")] }, { alpha: "one", beta: "two" });
    expect(buildFindingReport(store, { config }).reviewRounds).toBe(1);
    expect(buildFindingReport(store, { config, repositoryId: "alpha" }).reviewRounds).toBe(0);
  });

  test("AC-17.1: a run of a stage named review that is not configured for review is not a round, and none of its findings is a round's", async () => {
    const { store, issue, run, finding } = await world();
    issue("a1", "alpha");
    run("r1", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "review");
    run("r2", "a1", "2026-10-02T00:00:00.000Z", "2026-10-02T01:00:00.000Z", "inspect");
    finding("f1", "a1", { type: "bug", runId: "r1", at: "2026-10-01T00:30:00.000Z" });
    finding("f2", "a1", { type: "docs", runId: "r2", at: "2026-10-02T00:30:00.000Z" });
    const config = configOf({ p: [building("review"), reviewing("inspect")] }, { alpha: "p", beta: "p" });
    const report = buildFindingReport(store, { config });
    const share = (type: string) => report.typeShares.find((entry) => entry.type === type)!;
    expect(report.reviewRounds).toBe(1);
    expect(share("docs")).toMatchObject({ findings: 1, rounds: 1, share: 1 });
    expect(share("bug")).toMatchObject({ findings: 1, rounds: 0, share: 0 });
  });

  test("a run stored under a stage the pipeline no longer has still counts when the packaged list had it as a review stage", async () => {
    const { store, issue, run, finding } = await world();
    issue("a1", "alpha");
    // Recorded before the operator renamed the review stage to inspect.
    run("old", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "review");
    run("new", "a1", "2026-10-02T00:00:00.000Z", "2026-10-02T01:00:00.000Z", "inspect");
    run("gone", "a1", "2026-10-03T00:00:00.000Z", "2026-10-03T01:00:00.000Z", "retired");
    finding("f1", "a1", { type: "bug", runId: "old", at: "2026-10-01T00:30:00.000Z" });
    const report = buildFindingReport(store, { config: configOf({ p: [building("build"), reviewing("inspect")] }, { alpha: "p" }) });
    expect(report.reviewRounds).toBe(2);
    expect(report.typeShares.find((entry) => entry.type === "bug")).toMatchObject({ findings: 1, rounds: 1, share: 0.5 });
  });

  test("AC-32.1: with the packaged stage list as the configuration, stored review history is counted as before, linked and imported findings alike", async () => {
    const packaged = parse(await readFile(path.join(import.meta.dir, "../../examples/config/stages.yaml"), "utf8")) as Array<{ id: string; actions?: Array<{ task: string }>; "exit-gate"?: Array<{ task: string }> }>;
    const config = configOf({ p: packaged.map((stage) => ({ id: stage.id, actions: stage.actions ?? [], exitGate: stage["exit-gate"] ?? [] })) }, { alpha: "p", beta: "p" });
    const { store, issue, run, finding } = await world();
    issue("a1", "alpha");
    run("r1", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z");
    run("r2", "a1", "2026-10-02T00:00:00.000Z", "2026-10-02T01:00:00.000Z");
    run("r3", "a1", "2026-10-03T00:00:00.000Z", "2026-10-03T01:00:00.000Z");
    store.sqlite().query("INSERT INTO runs(id, issue_id, stage_id, attempt, kind, status, config_hash, started_at, finished_at) VALUES ('steer', 'a1', 'review', 1, 'steering', 'succeeded', 'h', '2026-10-03T00:00:00.000Z', '2026-10-03T01:00:00.000Z')").run();
    finding("f1", "a1", { type: "bug", runId: "r1", at: "2026-10-01T00:30:00.000Z" });
    finding("f2", "a1", { type: "docs", runId: "r2", at: "2026-10-02T00:30:00.000Z" });
    finding("f3", "a1", { type: "security", providerKey: "review:9", at: "2026-10-03T00:10:00.000Z" });
    const report = buildFindingReport(store, { config });
    expect(report).toEqual(buildFindingReport(store));
    expect(report.reviewRounds).toBe(3);
    expect(Object.fromEntries(report.typeShares.filter((entry) => entry.rounds > 0).map((entry) => [entry.type, entry.share]))).toEqual({ bug: 1 / 3, docs: 1 / 3, security: 1 / 3 });
  });

  test("AC-32.1: without a configuration the packaged stage list decides, so history stored under review still counts", async () => {
    const { store, issue, run } = await world();
    issue("a1", "alpha");
    run("r1", "a1", "2026-10-01T00:00:00.000Z", "2026-10-01T01:00:00.000Z", "review");
    run("r2", "a1", "2026-10-02T00:00:00.000Z", "2026-10-02T01:00:00.000Z", "inspect");
    run("r3", "a1", "2026-10-03T00:00:00.000Z", "2026-10-03T01:00:00.000Z", "implementation");
    expect(buildFindingReport(store).reviewRounds).toBe(1);
  });
});
