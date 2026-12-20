import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../../src/app/service";
import type { ConveyorConfig } from "../../../src/config/load";
import { configSchema } from "../../../src/config/schema";
import { ConveyorStore } from "../../../src/db/store";
import { dashboardViews } from "../../support/dashboard";
import { renderDashboard } from "../../support/render-dashboard";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const WORKERS = { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 15_000, leaseMs: 300_000, machines: { pi: { repositories: ["repo"], publicRepositories: false, labels: [], slots: 2 } } };
const id = (number: number) => `github:owner/my-app#${number}`;

async function fixture(options: { workers?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-machines-"));
  directories.push(root);
  const config = {
    ...configSchema.parse({
      settings: { database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), workspaces: path.join(root, "workspaces"), artifacts: path.join(root, "artifacts") },
      web: {},
      sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "refinement", name: "Refinement", run: { agent: "implementer" }, concurrency: 1 }] } },
      repositories: { repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" } },
      agents: {},
    }),
    hash: "config-hash", root, plans: [],
  } satisfies ConveyorConfig;
  if (options.workers !== false) Object.assign(config, { workers: WORKERS });
  const store = await ConveyorStore.open(config.settings.database);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
  const service = new ConveyorService(config, store, {} as never);
  const workers = store.workers();
  const worker = (name: string) => {
    workers.createEnrollment(name, `hash-${name}`, new Date(Date.now() + 60_000).toISOString());
    const joined = workers.join(`hash-${name}`, `key-${name}`)!;
    workers.setPresence(joined.id, "connected", { protocol: 2, version: "1.0.0", architecture: "arm64", slots: 4, engine: null, harnesses: {} });
    return joined;
  };
  const issue = (number: number, stage: string | null = "refinement", state = "active") => {
    store.upsertIssue({ id: id(number), repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/my-app/issues/${number}`, title: `Item ${number}`, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z" });
    store.setIssueProjection(id(number), { stage, state, warning: null } as never);
    return id(number);
  };
  const running = (number: number) => {
    const issueId = issue(number);
    store.createRun({ id: `run-${number}`, issueId, stageId: "refinement", attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-12-20T01:00:00Z" });
    return issueId;
  };
  const lease = (workerId: string, number: number, stageId = "refinement") =>
    workers.grantLease(workerId, `job-${number}-${stageId}`, { repositoryId: "repo", itemId: id(number), stageId, stepId: "runScript" })!;
  const dashboard = (issueId: string | null = null) => dashboardViews(service).dashboard("csrf", issueId ? { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId, repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null } : undefined);
  const cards = () => { const board = dashboard(); return [...board.stages.flatMap((stage) => stage.issues), ...board.backlog, ...board.done.issues]; };
  const card = (number: number) => cards().find((entry) => entry.number === number)!;
  const entry = (number: number) => dashboard().activeWork.runs.find((run) => run.issueNumber === number)!;
  return { config, store, service, workers, worker, issue, running, lease, dashboard, card, cards, entry, html: () => renderDashboard(dashboard()) };
}

describe("the machine of a running step", () => {
  test("AC-1.1 AC-3.1 a card and an Active work entry name the worker whose lease runs the step", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.running(31); t.running(27);
    t.lease(pi.id, 31);
    expect(t.card(31).machine).toBe("pi");
    expect(t.entry(31).machine).toBe("pi");
    const page = t.html();
    const article = page.slice(page.indexOf(`data-issue-id="${id(31)}"`), page.indexOf("</article>", page.indexOf(`data-issue-id="${id(31)}"`)));
    expect(article).toContain("pi");
    expect(article).not.toContain("coordinator");
    expect(page).toContain(`class="active-work-machine"`);
    t.store.close();
  });

  test("AC-1.2 AC-3.2 each item gets its own worker, the same on the card and the entry", async () => {
    const t = await fixture();
    const pi = t.worker("pi"); const alpha = t.worker("alpha");
    t.running(31); t.running(32);
    t.lease(pi.id, 31); t.lease(alpha.id, 32);
    expect([t.card(31).machine, t.card(32).machine]).toEqual(["pi", "alpha"]);
    expect([t.entry(31).machine, t.entry(32).machine]).toEqual(["pi", "alpha"]);
    t.store.close();
  });

  test("AC-1.4 a lease alone does not name a machine for an item that is not running", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.issue(31); t.issue(33, null, "backlog"); t.store.upsertIssue({ id: id(25), repositoryId: "repo", sourceNumber: 25, sourceUrl: "https://github.com/owner/my-app/issues/25", title: "Done", body: "", sourceState: "closed", sourceStateReason: "done", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z" });
    t.lease(pi.id, 31);
    expect(t.cards().find((card) => card.number === 31)).toBeDefined();
    for (const card of t.cards()) expect(card.machine).toBeUndefined();
    expect(t.html()).not.toContain(`class="issue-machine"`);
    t.store.close();
  });

  test("AC-1.5 AC-4.2 the machine follows the live lease and falls back to the coordinator", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.running(31);
    const granted = t.lease(pi.id, 31);
    expect([t.card(31).machine, t.entry(31).machine]).toEqual(["pi", "pi"]);
    t.workers.endLease(pi.id, granted.id, "released");
    expect([t.card(31).machine, t.entry(31).machine]).toEqual(["coordinator", "coordinator"]);
    t.store.close();
  });

  test("AC-2.1 AC-4.1 a running step with no lease runs on the coordinator, on the card and in Active work", async () => {
    const t = await fixture();
    t.worker("pi");
    t.running(27);
    expect([t.card(27).machine, t.entry(27).machine]).toEqual(["coordinator", "coordinator"]);
    const page = t.html();
    const start = page.indexOf(`data-issue-id="${id(27)}"`);
    expect(page.slice(start, page.indexOf("</article>", start))).toContain("coordinator");
    t.store.close();
  });

  test("AC-2.2 an orchestration-only entry is the coordinator, with no worker joined", async () => {
    const t = await fixture();
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    expect(t.entry(29)).toMatchObject({ kind: "orchestration", machine: "coordinator" });
    expect(t.card(29).machine).toBe("coordinator");
    t.store.close();
  });

  test("AC-2.3 a lease for another item or stage never moves a running item off the coordinator", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.running(27); t.issue(99);
    t.lease(pi.id, 99);
    t.lease(pi.id, 27, "verify");
    expect(t.card(27).machine).toBe("coordinator");
    t.store.close();
  });

  test("AC-5.1 AC-5.3 without workers in the configuration no machine is named, with them only the machine differs", async () => {
    const t = await fixture({ workers: false });
    const pi = t.worker("pi");
    t.running(27);
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    t.lease(pi.id, 27);
    const before = t.dashboard();
    for (const run of before.activeWork.runs) expect("machine" in run).toBe(false);
    for (const card of t.cards()) expect("machine" in card).toBe(false);
    expect(renderDashboard(before)).not.toContain("coordinator");
    Object.assign(t.config, { workers: WORKERS });
    const after = t.dashboard();
    expect(after.activeWork.runs.map((run) => run.machine)).toEqual(["pi", "coordinator"]);
    const strip = <T extends object>(value: T) => JSON.parse(JSON.stringify(value, (key, field) => (key === "machine" || key === "workers" ? undefined : field)));
    expect(strip(after.activeWork)).toEqual(strip(before.activeWork));
    t.store.close();
  });
});

describe("a step that waits for a worker", () => {
  const park = (t: Awaited<ReturnType<typeof fixture>>, number: number, message: string, wakeInMs: number, since = "2026-12-20T02:00:00.000Z") => {
    const issueId = t.issue(number);
    const journal = t.store.executions();
    const epoch = journal.stageEpoch(issueId);
    const wakeAt = new Date(Date.now() + wakeInMs).toISOString();
    const { record } = journal.planExecution({ itemId: issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "runScript" });
    journal.markPending(record.id, { wakeAt, deadlineAt: null, message, waitFor: { topics: ["workers"], kind: "default" } }, epoch);
    journal.saveCursor({ issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions", taskInstanceId: "runScript", state: "pending", feedback: null, pendingSince: since, wakeAt, deadlineAt: null }, epoch);
    return issueId;
  };

  test("AC-6.1 AC-7.1 the card says since when and what is missing", async () => {
    const t = await fixture();
    const messages = ["every worker that fits is busy", "no worker is connected", "no worker has the harness claude-code"];
    messages.forEach((missing, index) => park(t, 41 + index, `Waiting for a worker: ${missing}`, 3_600_000));
    messages.forEach((missing, index) => {
      const card = t.card(41 + index);
      expect(card.waiting).toMatchObject({ kind: "waiting", missing, since: "2026-12-20T02:00:00.000Z", reason: `Waiting for a worker: ${missing}` });
      expect(card.machine).toBeUndefined();
    });
    const page = t.html();
    expect(page).toContain('<time datetime="2026-12-20T02:00:00.000Z"');
    expect(page.split("every worker that fits is busy").length - 1).toBe(1);
    expect(page).not.toContain("Waiting for a worker: Waiting for a worker:");
    t.store.close();
  });

  test("AC-6.2 the wait is still shown when its next look is due", async () => {
    const t = await fixture();
    park(t, 41, "Waiting for a worker: every worker that fits is busy", -5_000);
    expect(t.card(41).waiting).toMatchObject({ since: "2026-12-20T02:00:00.000Z", missing: "every worker that fits is busy" });
    t.store.close();
  });

  test("AC-6.3 AC-7.2 the item's own page shows the same since and missing part", async () => {
    const t = await fixture();
    const issueId = park(t, 41, "Waiting for a worker: every worker that fits is busy", -5_000);
    const board = t.dashboard(issueId);
    expect(board.selectedIssue?.waiting).toMatchObject({ since: "2026-12-20T02:00:00.000Z", missing: "every worker that fits is busy" });
    expect(dashboardViews(t.service).issueJourney(issueId)?.now).toMatchObject({ since: "2026-12-20T02:00:00.000Z" });
    const page = renderDashboard(board);
    const detail = page.slice(page.indexOf("waiting-detail"));
    expect(detail).toContain("every worker that fits is busy");
    expect(detail).toContain('<time datetime="2026-12-20T02:00:00.000Z"');
    t.store.close();
  });

  test("AC-6.4 another wait is not described as a worker wait", async () => {
    const t = await fixture();
    park(t, 41, "Waiting for CI", 3_600_000);
    const waiting = t.card(41).waiting;
    expect(waiting?.reason).toContain("Waiting for CI");
    expect(waiting && "missing" in waiting).toBe(false);
    t.store.close();
  });
});
