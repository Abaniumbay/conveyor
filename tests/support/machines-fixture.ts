import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import { h } from "preact";
import renderToString from "preact-render-to-string";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { configSchema } from "../../src/config/schema";
import { ConveyorStore } from "../../src/db/store";
import { boardSelectionFromUrl, boardViewModel } from "../../src/web/app/derive";
import { normalizeDashboard } from "../../src/web/model";
import { StateCard } from "../../src/web/state-card";
import { dashboardViews } from "./dashboard";
import { renderDashboard } from "./render-dashboard";

const directories: string[] = [];
/** Removes the temporary directories of the fixtures after each test. */
export function cleanFixtures() {
  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });
}

export const WORKERS = { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 15_000, leaseMs: 300_000, machines: { pi: { publicRepositories: false, slots: 2 } } };
export const id = (number: number) => `github:owner/my-app#${number}`;

export async function fixture(options: { workers?: boolean } = {}) {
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
  /** The item page's state card, with the item's Active work entry as the browser hands it over (`machine` replaces the entry's). */
  const stateCard = (number: number, machine?: string | null) => {
    const found = dashboard().activeWork.runs.find((run) => run.issueNumber === number);
    const run = found && machine !== undefined ? { ...found, machine } : found;
    return renderToString(h(StateCard, { issue: card(number), id: "item", canManage: true, live: run ? { run } : {} }));
  };
  /** The board the browser draws from the live model. */
  const liveBoard = () => {
    const model = dashboard();
    return renderDashboard(boardViewModel({
      model: normalizeDashboard(model), account: { id: "admin", username: "admin", role: "superuser" as const, avatar: "🦊" }, csrfToken: model.csrfToken,
      selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/board")),
    }));
  };
  return { config, store, service, workers, worker, issue, running, current, lease, dashboard, card, cards, entry, article, placements, stateCard, liveBoard, html: () => renderDashboard(dashboard()) };
}
