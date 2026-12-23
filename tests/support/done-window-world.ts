// A real SQLite store with a history of finished items, for the dashboard's bounded Done window.

import { spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import { dashboardOf, webDependenciesOf } from "./dashboard";

export interface ItemSpec {
  repo?: string;
  number: number;
  title?: string;
  /** Days after 2026-01-01 the source last updated the item. */
  day?: number;
  /** An exact timestamp, instead of `day`. */
  updatedAt?: string;
  body?: string;
  sourceState?: "open" | "closed";
  /** The projected state; "done" by default for a closed item. */
  state?: string;
  stage?: string | null;
  labels?: string[];
  reason?: string | null;
}

const DAY = 86_400_000;
export const dayAt = (day: number) => new Date(Date.UTC(2026, 0, 1) + day * DAY).toISOString();
export const idOf = (repo: string, number: number) => `${repo}#${number}`;

export async function doneWorld() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-done-window-"));
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const stage = (id: string) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] });
  const repository = (name: string) => ({ source: "github", address: `owner/${name}`, folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] });
  const config = {
    hash: "config-hash", root,
    settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
    web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [stage("implementation")] } },
    repositories: { alpha: repository("alpha"), beta: repository("beta") },
    agents: {},
  } as unknown as ConveyorConfig;
  for (const name of ["alpha", "beta"]) {
    store.upsertRepository({ id: name, configName: name, source: "github", address: `owner/${name}`, folder: root, configHash: config.hash });
  }
  const service = new ConveyorService(config, store, {} as never);

  const add = (spec: ItemSpec): string => {
    const repo = spec.repo ?? "alpha";
    const id = idOf(repo, spec.number);
    const sourceState = spec.sourceState ?? "closed";
    store.upsertIssue({
      id, repositoryId: repo, sourceNumber: spec.number, sourceUrl: `https://example.com/${repo}/issues/${spec.number}`,
      title: spec.title ?? `Item ${spec.number}`, body: spec.body ?? "", sourceState, sourceStateReason: sourceState === "closed" ? spec.reason ?? "completed" : null,
      labels: spec.labels ?? ["conveyor"], sourceUpdatedAt: spec.updatedAt ?? dayAt(spec.day ?? spec.number),
    });
    store.setIssueProjection(id, { stage: spec.stage ?? null, state: spec.state ?? (sourceState === "closed" ? "done" : "active"), warning: null });
    return id;
  };
  /** An open item in the implementation stage. */
  const live = (number: number, extra: Partial<ItemSpec> = {}) => {
    const id = add({ number, sourceState: "open", stage: "implementation", labels: ["conveyor", "conveyor:implementation"], day: 1_000 + number, ...extra });
    store.setQueueRank(id, number);
    store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    return id;
  };
  /** Finished items 1..count of one repository, item N updated on day N. */
  const finished = (count: number, repo = "alpha") => { for (let number = 1; number <= count; number += 1) add({ repo, number }); };

  const issueReaders = ["listIssues", "getIssue", "listBoardIssues", "listFinishedIssues", "listIssuesWithSkippedReviews", "listRecoveryCandidates"] as const;
  /** Observes every issue record the store hands out from now on. */
  const recorder = () => {
    const spies = issueReaders.map((name) => spyOn(store, name as "listIssues"));
    const records = (): StoredIssue[] => spies.flatMap((spy) => spy.mock.results.flatMap((result) => {
      const value = result.value as StoredIssue | StoredIssue[] | null;
      return value === null ? [] : Array.isArray(value) ? value : [value];
    }));
    return {
      records,
      ids: () => new Set(records().map((issue) => issue.id)),
      reset: () => spies.forEach((spy) => spy.mockClear()),
      calls: (name: (typeof issueReaders)[number]) => spies[issueReaders.indexOf(name)]!.mock.calls.length,
    };
  };

  const feed = () => dashboardOf(service).feed;
  const snapshot = () => feed().snapshot().model;
  const doneCards = () => Object.values(snapshot().items).filter((item) => item.placement === "done").sort((left, right) => left.order - right.order);

  const auth = createWebAuth({
    passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }),
    sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
    secureCookies: false,
  });
  const handler = createWebHandler(webDependenciesOf(service, auth, "operator") as never);
  const login = async () => {
    const response = await handler(new Request("http://localhost/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "operator", password: "correct horse" }),
    }));
    return response.headers.get("set-cookie")!.split(";")[0]!;
  };
  const get = async (url: string, cookie: string | null) =>
    handler(new Request(`http://localhost${url}`, { headers: cookie ? { cookie } : {} }));

  return {
    root, store, service, config, add, live, finished, recorder, feed, snapshot, doneCards, handler, login, get,
    close: async () => { await service.close(); store.close(); await rm(root, { recursive: true, force: true }); },
  };
}
