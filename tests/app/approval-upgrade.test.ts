import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { configSchema } from "../../src/config/schema";
import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

function config(root: string, extra: { approvalAliases?: Record<string, string> } = {}): ConveyorConfig {
  const parsed = configSchema.parse({
    settings: {
      database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), artifacts: path.join(root, "artifacts"),
      workspaces: path.join(root, "workspaces"), runners: 1, reconcileInterval: "1m",
    },
    sources: { github: { type: "github" } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }, ...extra },
    pipelines: {
      default: {
        successStatuses: ["done"], failureStatuses: ["blocked"],
        stages: [
          { id: "implementation", concurrency: 1, actions: [], "exit-gate": [{ id: "acknowledge", task: "item.followUps", manual: true }] },
          { id: "review", concurrency: 1, actions: [], "exit-gate": [{ id: "acknowledge", task: "item.followUps", manual: true }] },
        ],
      },
    },
    repositories: { app: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" } },
    agents: {},
  });
  return { ...parsed, hash: "upgrade-test", root, plans: [] };
}

describe("AC-17: onboarding creates the approval labels", () => {
  async function created(extra: { approvalAliases?: Record<string, string> } = {}) {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-approval-labels-"));
    directories.push(root);
    const settings = config(root, extra);
    const store = await ConveyorStore.open(settings.settings.database);
    const names: string[] = [];
    const github = {
      async repositoryVisibility() { return "private" as const; },
      async collaboratorPermission() { return "admin" as const; },
      async ensureLabels(_address: string, labels: Array<{ name: string }>) { names.push(...labels.map((label) => label.name)); },
      async listIssues() { return []; },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
    };
    const service = new ConveyorService(settings, store, github as never);
    service.drain("tests");
    await service.onboardRepositories();
    await service.close();
    return names;
  }

  test("AC-17.1 every configured stage gets its approval label and no other stage does", async () => {
    const names = await created();
    expect(names).toEqual(expect.arrayContaining(["conveyor:implementation:approval-required", "conveyor:review:approval-required"]));
    expect(names.filter((name) => name.endsWith(":approval-required")).sort()).toEqual(["conveyor:implementation:approval-required", "conveyor:review:approval-required"]);
  });

  test("AC-17.2 an aliased stage gets its alias label instead of the default", async () => {
    const names = await created({ approvalAliases: { review: "conveyor:sign-off-review" } });
    expect(names).toContain("conveyor:sign-off-review");
    expect(names).not.toContain("conveyor:review:approval-required");
  });
});

describe("AC-46: requirements kept before the upgrade become labels", () => {
  async function upgraded() {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-approval-upgrade-"));
    directories.push(root);
    const settings = config(root);
    const store = await ConveyorStore.open(settings.settings.database);
    store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/my-app", folder: root, configHash: settings.hash });
    const seed = [{ id: "active", number: 1, state: "active" }, { id: "finished", number: 2, state: "done" }];
    const live = new Map<number, string[]>([[1, ["conveyor", "conveyor:implementation"]], [2, ["conveyor", "conveyor:implementation"]]]);
    for (const issue of seed) {
      store.upsertIssue({
        id: issue.id, repositoryId: "app", sourceNumber: issue.number, sourceUrl: `https://example.com/issues/${issue.number}`,
        title: issue.id, body: "", sourceState: "open", labels: live.get(issue.number)!, sourceUpdatedAt: "2026-01-01T00:00:00Z",
      });
      store.setIssueProjection(issue.id, { stage: "implementation", state: issue.state as "active", warning: null });
      store.manualGates().setBoardApprovalRequirement({ issueId: issue.id, stageId: "review", changedAt: "2026-01-01T00:00:00Z", required: true });
    }
    const writes: Array<{ issue: number; labels: string[] }> = [];
    const sourceIssue = (number: number) => ({
      id: `source-${number}`, number, url: `https://example.com/issues/${number}`, title: `issue ${number}`, body: "",
      state: "open" as const, labels: live.get(number)!, updatedAt: "2026-01-02T00:00:00Z",
    });
    const github = {
      async repositoryVisibility() { return "private" as const; },
      async collaboratorPermission() { return "admin" as const; },
      async ensureLabels() {},
      async listIssues() { return [1, 2].map(sourceIssue); },
      async getIssue(_address: string, number: number) { return sourceIssue(number); },
      async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        writes.push({ issue: number, labels: [...labels] });
        live.set(number, [...labels]);
      },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
    };
    const service = new ConveyorService(settings, store, github as never);
    service.drain("tests");
    await service.syncRepository("app");
    await service.syncRepository("app");
    return { store, service, writes, live };
  }

  test("AC-46.1 an active item's requirement becomes its label once and the old row is gone", async () => {
    const { store, service, writes, live } = await upgraded();
    expect(writes.filter((write) => write.issue === 1)).toEqual([{ issue: 1, labels: ["conveyor", "conveyor:implementation", "conveyor:review:approval-required"] }]);
    expect(live.get(1)).toContain("conveyor:review:approval-required");
    expect(store.manualGates().listLegacyBoardRequirements().map((row) => row.issueId)).not.toContain("active");
    await service.close();
  });

  test("AC-46.2 a finished item gets no label write and no stage without a requirement gets a label", async () => {
    const { store, service, writes, live } = await upgraded();
    expect(writes.filter((write) => write.issue === 2)).toEqual([]);
    expect(live.get(2)).not.toContain("conveyor:review:approval-required");
    expect(live.get(1)).not.toContain("conveyor:implementation:approval-required");
    expect(store.manualGates().listLegacyBoardRequirements()).toEqual([]);
    await service.close();
  });
});
