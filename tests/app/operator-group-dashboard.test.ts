import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { dashboardViews } from "../support/dashboard";
import { renderDashboard } from "../support/render-dashboard";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-operator-group-dashboard-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const repository = (address: string) => ({ source: "github", address, folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] });
  const config = {
    hash: "h", root,
    settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
    labels: {
      enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
      states: { done: "conveyor:done", "needs-intervention": "conveyor:needs-intervention" },
      metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
    },
    pipelines: { default: { stages: ["implementation", "review"].map((id) => ({ id, run: { type: "agent", agent: "worker" }, actions: [], exitGate: [], concurrency: 1 })) } },
    repositories: { repo: repository("owner/my-app"), tracker: repository("owner/tracker") },
    agents: {},
  } as unknown as ConveyorConfig;
  for (const [id, address] of [["repo", "owner/my-app"], ["tracker", "owner/tracker"]] as const) store.upsertRepository({ id, configName: id, source: "github", address, folder: root, configHash: "h" });
  let numbers = 0;
  const add = (id: string, title: string, state: string, repositoryId = "repo") => {
    store.upsertIssue({ id, repositoryId, sourceNumber: ++numbers, sourceUrl: `https://example.com/${numbers}`, title, body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-11-04T10:00:00Z" });
    store.activateEnrollment(id);
    store.setIssueProjection(id, { stage: "implementation", state, warning: null });
  };
  const stop = (id: string) => {
    store.beginStageTransition({ id: `stop-${id}`, issueId: id, fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null, detail: { reason: "README unreadable", requiredFixes: [], resultStatus: null } });
    store.completeStageTransition(`stop-${id}`);
  };
  const service = new ConveyorService(config, store, {} as never);
  return { store, add, stop, views: dashboardViews(service) };
}

const needsYou = (html: string) => { const start = html.indexOf('class="needs-you-menu'); return html.slice(start, html.indexOf("</details>", start)); };

test("a group is one Needs you entry with its cause and items", async () => {
  const { store, add, stop, views } = await world();
  add("s1", "First stop", "blocked");
  stop("s1");
  add("s2", "Second stop <b>", "blocked", "tracker");
  stop("s2");
  add("q1", "Asking item", "needs-input");
  const grouped = store.openQuestion({ issueId: "q1", runId: null, prompt: "Which track?", reason: "r", options: ["stable", "beta"] });
  add("q2", "Lonely question", "needs-input");
  store.openQuestion({ issueId: "q2", runId: null, prompt: "Own prompt?", reason: "r", options: ["yes", "no"] });
  const cause = "GitHub README unreadable";
  store.operatorGroups().join({ cause, issueIds: ["s1", "s2", "q1"], at: "2026-11-04T10:00:00Z", id: () => "g1" });

  const model = views.dashboard("csrf");
  expect(model.groups).toHaveLength(1);
  expect(model.groups![0]).toMatchObject({ id: "g1", cause, hasQuestions: true, hasStops: true });
  expect(model.groups![0]!.items.map((item) => item.issueId)).toEqual(["s1", "s2", "q1"]);
  expect(model.questions.map((question) => question.issueId)).toEqual(["q2"]);
  expect(model.needsYou.map((issue) => issue.id)).not.toContain("s1");

  const list = needsYou(renderDashboard(model));
  expect(list.split(cause)).toHaveLength(2);
  for (const title of ["First stop", "Second stop &lt;b>", "Asking item"]) expect(list).toContain(title);
  expect(list).not.toContain("Second stop <b>");
  expect(list).toContain('action="/groups/g1/answer"');
  expect(list).toContain('action="/groups/g1/retry"');
  for (const id of ["s1", "s2", "q1"]) expect(list).not.toContain(`data-issue-id="${id}"`);
  expect(list).not.toContain(`/questions/${grouped.id}/answer`);
  // The ungrouped question keeps its own entry; the group counts once.
  expect(list).toContain("Lonely question");
  expect(list).toContain('data-count="2"');

  store.answerQuestion(grouped.id, "web", { answer: "beta" });
  for (const id of ["s1", "s2"]) store.setIssueProjection(id, { stage: "implementation", state: "active", warning: null });
  expect(views.dashboard("csrf").groups).toEqual([]);
  expect(needsYou(renderDashboard(views.dashboard("csrf")))).not.toContain(cause);
});
