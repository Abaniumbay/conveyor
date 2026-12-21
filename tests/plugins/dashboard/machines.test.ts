import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../../src/app/service";
import type { ConveyorConfig } from "../../../src/config/load";
import { configSchema } from "../../../src/config/schema";
import { ConveyorStore } from "../../../src/db/store";
import { dashboardOf, dashboardViews } from "../../support/dashboard";
import { renderDashboard } from "../../support/render-dashboard";
import { dashboardCss } from "../../../src/web/styles";
import type { DashboardViewModel } from "../../../src/web/types";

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
  /** Makes `taskInstanceId` the step the item is on now (null: it moved on to the exit gate). */
  const current = (number: number, taskInstanceId: string | null) => {
    const journal = store.executions();
    const epoch = journal.stageEpoch(id(number));
    journal.saveCursor({ issueId: id(number), stage: "refinement", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions", taskInstanceId, state: "running", feedback: null, pendingSince: null, wakeAt: null, deadlineAt: null }, epoch);
  };
  /** A lease of the step the item is on now: leasing in the item's own stage makes `runScript` its current step. */
  const lease = (workerId: string, number: number, stageId = "refinement") => {
    if (stageId === "refinement") current(number, "runScript");
    return workers.grantLease(workerId, `job-${number}-${stageId}`, { repositoryId: "repo", itemId: id(number), stageId, stepId: "runScript" })!;
  };
  const dashboard = (issueId: string | null = null) => dashboardViews(service).dashboard("csrf", issueId ? { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId, repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null } : undefined);
  const cards = () => { const board = dashboard(); return [...board.stages.flatMap((stage) => stage.issues), ...board.backlog, ...board.done.issues]; };
  const card = (number: number) => cards().find((entry) => entry.number === number)!;
  const entry = (number: number) => dashboard().activeWork.runs.find((run) => run.issueNumber === number)!;
  const article = (page: string, number: number) => {
    const start = page.indexOf(`data-issue-id="${id(number)}"`);
    return start < 0 ? null : page.slice(start, page.indexOf("</article>", start));
  };
  const placements = (number: number) => {
    const board = dashboard();
    return [board.stages.some((stage) => stage.issues.some((entry) => entry.number === number)) && "stage", board.backlog.some((entry) => entry.number === number) && "backlog", board.done.issues.some((entry) => entry.number === number) && "done"].filter(Boolean);
  };
  return { config, store, service, workers, worker, issue, running, current, lease, dashboard, card, cards, entry, article, placements, html: () => renderDashboard(dashboard()) };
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
    expect(t.article(page, 31)).toContain("<strong>pi</strong>");
    expect(t.article(page, 31)).not.toContain("coordinator");
    expect(t.article(page, 27)).not.toContain("<strong>pi</strong>");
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
    t.issue(31);
    const backlog = t.issue(33);
    t.store.setStageState({ issueId: backlog, stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: t.config.hash });
    t.store.upsertIssue({ id: id(25), repositoryId: "repo", sourceNumber: 25, sourceUrl: "https://github.com/owner/my-app/issues/25", title: "Done", body: "", sourceState: "closed", sourceStateReason: "done", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z" });
    t.lease(pi.id, 31);
    expect([31, 33, 25].map((number) => t.placements(number))).toEqual([["stage"], ["backlog"], ["done"]]);
    const page = t.html();
    for (const number of [31, 33, 25]) {
      expect(t.card(number).machine).toBeNull();
      expect(t.article(page, number)).not.toContain("issue-machine");
      expect(t.article(page, number)).not.toContain("<strong>pi</strong>");
      expect(t.article(page, number)).not.toContain("coordinator");
    }
    t.store.close();
  });

  test("AC-1.5 a revoked worker keeps its name while its lease holds", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.running(31);
    t.lease(pi.id, 31);
    t.workers.revoke(pi.id);
    expect([t.card(31).machine, t.entry(31).machine]).toEqual(["pi", "pi"]);
    t.store.close();
  });

  test("AC-1.2 a lease of an earlier step does not name the machine of the step running now", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    const issueId = t.running(31);
    t.lease(pi.id, 31);
    t.current(31, "runScript");
    expect([t.card(31).machine, t.entry(31).machine]).toEqual(["pi", "pi"]);
    t.current(31, "laterStep");
    expect([t.card(31).machine, t.entry(31).machine]).toEqual(["coordinator", "coordinator"]);
    t.store.close();
  });

  test("AC-2.1 AC-4.1 a lease left active after the step moved on to the exit gate does not name a worker", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    t.lease(pi.id, 29);
    expect([t.card(29).machine, t.entry(29).machine]).toEqual(["pi", "pi"]);
    t.current(29, null);
    expect([t.card(29).machine, t.entry(29).machine]).toEqual(["coordinator", "coordinator"]);
    t.store.close();
  });

  test("AC-1.6 AC-3.1 an open dashboard is patched when a local step replaces the leased one", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    const issueId = t.running(31);
    t.lease(pi.id, 31);
    const { feed } = dashboardOf(t.service);
    // Let the events of the setup settle, so only the step change below can invalidate the feed.
    await Bun.sleep(600);
    feed.snapshot();
    await Bun.sleep(600);
    const messages: unknown[] = [];
    const subscription = feed.subscribe((message) => messages.push(message), null);
    // The lease stays active; only the current step changes, as the executor records it.
    const journal = t.store.executions();
    const epoch = journal.stageEpoch(issueId);
    journal.planExecution({ itemId: issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "localScript" });
    t.current(31, "localScript");
    await Bun.sleep(1_500);
    subscription.unsubscribe();
    const text = JSON.stringify(messages);
    expect(text).toContain('"machine":"coordinator"');
    expect(t.card(31).machine).toBe("coordinator");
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

  test("AC-5.1 AC-5.2 without workers in the configuration no machine is named, even with a lease in the store", async () => {
    const t = await fixture({ workers: false });
    const pi = t.worker("pi");
    t.running(27);
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    t.lease(pi.id, 27);
    const board = t.dashboard();
    expect(board.activeWork.runs.map((run) => run.issueNumber)).toEqual([27, 29]);
    expect(board.activeWork.runnerCount).toBe(2);
    expect(board.activeWork.runs).toMatchObject([
      { id: "run-27", issueNumber: 27, stageId: "refinement", kind: "producer", repositoryColor: 1 },
      { issueNumber: 29, stageId: "refinement", kind: "orchestration", repositoryColor: 1 },
    ]);
    for (const run of board.activeWork.runs) expect("machine" in run).toBe(false);
    for (const card of t.cards()) expect("machine" in card).toBe(false);
    expect(renderDashboard(board)).not.toContain("coordinator");
    expect(renderDashboard(board)).not.toContain('class="issue-machine"');
    expect(renderDashboard(board)).not.toContain('class="active-work-machine"');
    t.store.close();
  });

  test("AC-5.3 configuring workers turns the machine on and changes nothing else", async () => {
    const t = await fixture({ workers: false });
    t.running(27);
    const before = { card: t.card(27), entry: t.entry(27) };
    Object.assign(t.config, { workers: WORKERS });
    const after = { card: t.card(27), entry: t.entry(27) };
    expect([before.card.machine, before.entry.machine]).toEqual([undefined, undefined]);
    expect([after.card.machine, after.entry.machine]).toEqual(["coordinator", "coordinator"]);
    const strip = <T extends object>(value: T) => JSON.parse(JSON.stringify(value, (key, field) => (key === "machine" ? undefined : field)));
    expect(strip(after.card)).toEqual(strip(before.card));
    expect(strip(after.entry)).toEqual(strip(before.entry));
    t.store.close();
  });
});

describe("a step that waits for a worker", () => {
  const park = (t: Awaited<ReturnType<typeof fixture>>, number: number, message: string, wakeInMs: number, since = "2026-12-20T02:00:00.000Z", wait: { task: string; topic: string } = { task: "runScript", topic: "workers" }) => {
    const issueId = t.issue(number);
    const journal = t.store.executions();
    const epoch = journal.stageEpoch(issueId);
    const wakeAt = new Date(Date.now() + wakeInMs).toISOString();
    const { record } = journal.planExecution({ itemId: issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: wait.task });
    journal.markPending(record.id, { wakeAt, deadlineAt: null, message, waitFor: { topics: [wait.topic], kind: "default" } }, epoch);
    journal.saveCursor({ issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions", taskInstanceId: wait.task, state: "pending", feedback: null, pendingSince: since, wakeAt, deadlineAt: null }, epoch);
    return issueId;
  };

  const waitingLine = (t: Awaited<ReturnType<typeof fixture>>, page: string, number: number) => t.article(page, number)!.match(/<p class="issue-waiting worker-wait">.*?<\/p>/)?.[0] ?? "";
  const occurrences = (text: string, part: string) => text.split(part).length - 1;
  const SINCE = "2026-12-20T02:00:00.000Z";

  test("AC-6.1 AC-7.1 each card says since when and what is missing, once", async () => {
    const t = await fixture();
    const messages = ["every worker that fits is busy", "no worker is connected", "no worker has the harness claude-code"];
    messages.forEach((missing, index) => park(t, 41 + index, `Waiting for a worker: ${missing}`, 3_600_000));
    const page = t.html();
    messages.forEach((missing, index) => {
      const card = t.card(41 + index);
      expect(card.waiting).toMatchObject({ kind: "waiting", missing, since: SINCE, reason: `Waiting for a worker: ${missing}` });
      expect(card.machine).toBeNull();
      const line = waitingLine(t, page, 41 + index);
      expect(occurrences(line, missing)).toBe(1);
      expect(occurrences(line, "Waiting for a worker:")).toBe(1);
      expect(line).toContain(`<time datetime="${SINCE}"`);
    });
    t.store.close();
  });

  test("AC-6.2 the wait is still shown when its next look is due", async () => {
    const t = await fixture();
    park(t, 41, "Waiting for a worker: every worker that fits is busy", -5_000);
    expect(t.card(41).waiting).toMatchObject({ since: SINCE, missing: "every worker that fits is busy", reason: "Waiting for a worker: every worker that fits is busy" });
    t.store.close();
  });

  test("AC-6.2 the control status of a due worker wait is left as it was", async () => {
    const t = await fixture();
    const issueId = park(t, 41, "Waiting for a worker: every worker that fits is busy", -5_000);
    expect(t.service.liveIssueStatus(issueId)?.kind).not.toBe("waiting");
    t.store.close();
  });

  test("AC-6.2 without workers in the configuration a due wait is not shown", async () => {
    const t = await fixture({ workers: false });
    park(t, 41, "Waiting for a worker: every worker that fits is busy", -5_000);
    expect(t.card(41).waiting).toBeNull();
    t.store.close();
  });

  test("AC-6.3 AC-7.2 the item's own page shows the same since and missing part, before and at the next look", async () => {
    for (const [index, wakeInMs] of [3_600_000, -5_000].entries()) {
      const t = await fixture();
      const issueId = park(t, 41 + index, "Waiting for a worker: every worker that fits is busy", wakeInMs);
      const board = t.dashboard(issueId);
      expect(board.selectedIssue?.id).toBe(issueId);
      expect(board.selectedIssue?.waiting).toMatchObject({ since: SINCE, missing: "every worker that fits is busy" });
      expect(dashboardViews(t.service).issueJourney(issueId)?.now).toMatchObject({ since: SINCE });
      const detail = renderDashboard(board).match(/<p class="waiting-detail worker-wait">.*?<\/p>/)?.[0] ?? "";
      expect(occurrences(detail, "every worker that fits is busy")).toBe(1);
      expect(detail).toContain(`<time datetime="${SINCE}"`);
      t.store.close();
    }
  });

  test("AC-5.1 AC-6.1 without workers in the configuration a future worker wait keeps its markup", async () => {
    const t = await fixture({ workers: false });
    park(t, 41, "Waiting for a worker: every worker that fits is busy", 3_600_000);
    expect("missing" in t.card(41).waiting!).toBe(false);
    const page = t.html();
    expect(t.article(page, 41)).toContain('<p class="issue-waiting">');
    expect(t.article(page, 41)).not.toContain("worker-wait");
    expect("missing" in t.dashboard(t.card(41).id).selectedIssue!.waiting!).toBe(false);
    t.store.close();
  });

  test("AC-6.3 the Journey shows the same since as the card while another item holds the runner slot", async () => {
    const t = await fixture();
    t.running(50);
    // Its wake-up is due and the stage is ready, so without the worker wait it would read as queued behind #50.
    t.store.setStageState({ issueId: t.issue(41), stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: t.config.hash });
    t.store.setQueueRank(id(41), 1);
    const issueId = park(t, 41, "Waiting for a worker: every worker that fits is busy", -5_000);
    expect(t.service.liveIssueStatus(issueId)).toMatchObject({ kind: "queued" });
    expect(t.card(41).waiting).toMatchObject({ since: SINCE });
    expect(t.dashboard(issueId).selectedIssue?.waiting).toMatchObject({ since: SINCE });
    expect(dashboardViews(t.service).issueJourney(issueId)?.now).toMatchObject({ since: SINCE });
    t.store.close();
  });

  test("AC-6.4 another wait keeps its reason and since, with nothing about a worker", async () => {
    const t = await fixture();
    park(t, 41, "Waiting for CI", 3_600_000, SINCE, { task: "ciGate", topic: "ci" });
    const blocker = t.issue(44);
    const blocked = t.issue(45);
    t.store.setStageState({ issueId: blocked, stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: t.config.hash });
    t.store.setQueueRank(blocked, 1);
    t.store.replaceRelationships(blocked, null, [blocker]);
    expect(t.card(41).waiting).toMatchObject({ reason: "Waiting for CI", since: SINCE });
    expect(t.card(45).waiting).toMatchObject({ reason: "Waiting for dependencies: #44", since: t.store.getStageState(blocked)!.updatedAt });
    const page = t.html();
    for (const number of [41, 45]) {
      expect("missing" in t.card(number).waiting!).toBe(false);
      expect(t.article(page, number)).not.toContain("worker-wait");
      expect(t.article(page, number)).not.toContain("worker");
    }
    t.store.close();
  });
});

describe("the machine and the worker wait as the board and Active work draw them", () => {
  const long = "w".repeat(60);
  const sections = (page: string) => [
    page.slice(page.indexOf('class="runner-status"'), page.indexOf("</details>", page.indexOf('class="runner-status"'))),
    page.slice(page.indexOf('class="mobile-active-work"')),
  ];
  const rows = (section: string) => section.split("<li").slice(1).map((row) => row.split("</li>")[0]!);
  const rowOf = (section: string, number: number) => rows(section).find((row) => row.includes(`/issues/repo/${number}"`)) ?? "";
  /** The real dashboard of three running items and an orchestration-only one, with the machines set by hand. */
  async function drawn(machines: Record<number, string | undefined>) {
    const t = await fixture();
    t.running(31); t.running(32);
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    const board = t.dashboard();
    const set = <T extends { machine?: string | null }>(entry: T, number: number): T => ({ ...entry, machine: machines[number] ?? null });
    const model: DashboardViewModel = {
      ...board,
      stages: board.stages.map((stage) => ({ ...stage, issues: stage.issues.map((entry) => set(entry, entry.number)) })),
      activeWork: { ...board.activeWork, runs: board.activeWork.runs.map((run) => set(run, run.issueNumber)) },
    };
    const page = renderDashboard(model);
    t.store.close();
    return { page, article: (number: number) => t.article(page, number) ?? "" };
  }

  test("AC-1.3 a card escapes its machine and shows a long name in full", async () => {
    const { page, article } = await drawn({ 31: "<b>x</b>", 32: long });
    expect(article(31)).toContain("&lt;b>x&lt;/b>");
    expect(page).not.toContain("<b>x</b>");
    expect(article(32)).toContain(`<strong>${long}</strong>`);
    expect(article(29)).not.toContain("issue-machine");
  });

  test("AC-3.1 AC-3.2 AC-4.1 Active work names each entry's machine in both lists, escaped, producer and orchestration alike", async () => {
    const { page } = await drawn({ 31: "pi", 32: "<b>x</b>", 29: "coordinator" });
    for (const section of sections(page)) {
      expect(rowOf(section, 29)).toContain("#29");
      expect(rowOf(section, 29)).toContain("<strong>coordinator</strong>");
      expect(rowOf(section, 31)).toContain("<strong>pi</strong>");
      expect(rowOf(section, 32)).not.toContain("<strong>pi</strong>");
      expect(rowOf(section, 29)).not.toContain("<strong>pi</strong>");
      expect(rowOf(section, 32)).toContain("&lt;b>x&lt;/b>");
      expect(section).not.toContain("<b>x</b>");
    }
  });

  test("AC-3.1 AC-3.2 AC-4.1 each row of the real Active work names its own machine, in both lists", async () => {
    const t = await fixture();
    const pi = t.worker("pi"); const alpha = t.worker("alpha");
    t.running(31); t.running(32); t.running(27);
    t.lease(pi.id, 31); t.lease(alpha.id, 32);
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    expect(t.entry(29).kind).toBe("orchestration");
    expect(t.entry(27).kind).toBe("producer");
    const page = t.html();
    t.store.close();
    for (const section of sections(page)) {
      expect(rowOf(section, 31)).toContain("<strong>pi</strong>");
      expect(rowOf(section, 31)).not.toContain("alpha");
      expect(rowOf(section, 32)).toContain("<strong>alpha</strong>");
      expect(rowOf(section, 32)).not.toContain("<strong>pi</strong>");
      for (const number of [27, 29]) {
        expect(rowOf(section, number)).toContain("<strong>coordinator</strong>");
        expect(rowOf(section, number)).not.toContain("<strong>pi</strong>");
        expect(rowOf(section, number)).not.toContain("<strong>alpha</strong>");
      }
    }
  });

  test("AC-2.1 AC-4.1 an entry with no machine shows no machine element", async () => {
    const { page } = await drawn({ 31: "pi" });
    for (const section of sections(page)) {
      const named = rows(section).filter((row) => row.includes("active-work-machine"));
      expect(named.length).toBeGreaterThan(0);
      expect(named.every((row) => row === rowOf(section, 31))).toBe(true);
      expect(rowOf(section, 32)).toContain("Item 32");
    }
  });

  test("AC-7.3 a wait reason with markup or a long label is escaped inside the waiting line", async () => {
    const t = await fixture();
    const issueId = t.issue(41);
    const journal = t.store.executions();
    const epoch = journal.stageEpoch(issueId);
    const reason = `Waiting for a worker: no worker with the label <img src=x onerror=1> ${"l".repeat(300)}`;
    const wakeAt = new Date(Date.now() + 3_600_000).toISOString();
    const { record } = journal.planExecution({ itemId: issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "runScript" });
    journal.markPending(record.id, { wakeAt, deadlineAt: null, message: reason, waitFor: { topics: ["workers"], kind: "default" } }, epoch);
    journal.saveCursor({ issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions", taskInstanceId: "runScript", state: "pending", feedback: null, pendingSince: "2026-12-20T02:00:00.000Z", wakeAt, deadlineAt: null }, epoch);
    const line = t.article(t.html(), 41)!.match(/<p class="issue-waiting worker-wait">.*?<\/p>/)?.[0] ?? "";
    expect(line).not.toContain("<img");
    expect(line).toContain(`<span>Waiting for a worker: no worker with the label &lt;img src=x onerror=1> ${"l".repeat(300)}</span>`);
    t.store.close();
  });

  test("AC-8.1 the machine and the worker wait, as drawn with long names, use wrapping rules with theme colours only", async () => {
    const t = await fixture();
    const worker = t.worker(long);
    t.running(31);
    t.lease(worker.id, 31);
    const reason = `no worker with the label ${"l".repeat(300)}`;
    const issueId = t.issue(41);
    const journal = t.store.executions();
    const epoch = journal.stageEpoch(issueId);
    const wakeAt = new Date(Date.now() + 3_600_000).toISOString();
    const { record } = journal.planExecution({ itemId: issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "runScript" });
    journal.markPending(record.id, { wakeAt, deadlineAt: null, message: `Waiting for a worker: ${reason}`, waitFor: { topics: ["workers"], kind: "default" } }, epoch);
    journal.saveCursor({ issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions", taskInstanceId: "runScript", state: "pending", feedback: null, pendingSince: "2026-12-20T02:00:00.000Z", wakeAt, deadlineAt: null }, epoch);
    const page = t.html();
    const machine = t.article(page, 31)!.match(/<p class="([^"]*)"[^>]*>Runs on <strong>(w+)<\/strong>/);
    const wait = t.article(page, 41)!.match(/<p class="([^"]*worker-wait[^"]*)">(.*?)<\/p>/);
    const entry = sections(page)[0]!.match(/<span class="([^"]*)"[^>]*>on <strong>(w+)<\/strong>/);
    t.store.close();
    expect(machine?.[2]).toBe(long);
    expect(entry?.[2]).toBe(long);
    expect(wait?.[2]).toContain(reason);
    const rule = (className: string) => dashboardCss.match(new RegExp(`(?:^|[}\n])([^{}]*\\.${className}(?![\\w-])[^{}]*)\\{([^}]*)\\}`))?.[2] ?? "";
    for (const classes of [machine![1]!, entry![1]!, wait![1]!]) {
      // Every class the element carries that has a wrapping rule: the rule must also keep the element inside its parent.
      const wrapping = classes.split(" ").map(rule).filter((body) => body.includes("overflow-wrap"));
      expect(wrapping.length).toBeGreaterThan(0);
      for (const body of wrapping) {
        expect(body).toContain("min-width:0");
        expect(body).toContain("overflow-wrap:anywhere");
      }
      for (const name of classes.split(" ")) expect(rule(name)).not.toMatch(/#[0-9a-f]{3,8}\b|rgb/i);
    }
    expect(rule("issue-machine")).toContain("var(--steel)");
    expect(dashboardCss).toContain(".issue-machine strong,.active-work-machine strong{color:var(--ink)");
  });
});
