import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskDeps } from "../../src/tasks/deps";
import { dispatchTool } from "../../src/tasks/dispatch";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const ITEM = "github:owner/my-app#1";
const OTHER = "github:owner/my-app#2";
const TOOL = "operator.correctStopCause";

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-stop-cause-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  for (const [id, number] of [[ITEM, 1], [OTHER, 2]] as const) {
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: "T", body: "B", sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-17T00:00:00Z" });
    store.activateEnrollment(id);
  }
  let sequence = 0;
  const stop = (issueId: string, cause: "Other" | "Deploy" = "Other") => {
    const id = `t${String(++sequence).padStart(4, "0")}`;
    store.beginStageTransition({ id, issueId, fromStage: "implementation", toStage: "implementation", kind: "stopped", cause, sourceMutationId: null, detail: { reason: "red", requiredFixes: [], resultStatus: null } });
    store.completeStageTransition(id);
    return id;
  };
  const call = (scope: { itemId: string; stopId: string } | undefined, input: unknown) =>
    dispatchTool(
      { name: TOOL, input, actor: null, grant: { runId: "run-1", stageId: "steering", issueScoped: false, actor: null, tasks: new Set([TOOL]) } },
      {
        registry: createTaskRegistry(),
        deps: () => ({ store, operator: scope ? { stopExplanation: scope } : {} }) as unknown as TaskDeps,
        liveHeadSha: async () => null,
        store,
      },
    );
  return { store, stop, call };
}

describe("operator.correctStopCause", () => {
  test("AC-45.1 AC-47.1 corrects the cause of the stop the run was started for, leaving the item's stage and state alone", async () => {
    const { store, stop, call } = await world();
    const stopId = stop(ITEM);
    const before = store.getIssue(ITEM)!;
    const result = await call({ itemId: ITEM, stopId }, { itemId: ITEM, stopId, cause: "Deploy" });
    expect(JSON.stringify(result)).toContain("corrected");
    expect(store.stopCause(stopId)).toBe("Deploy");
    const after = store.getIssue(ITEM)!;
    expect([after.projectedStage, after.projectedState, after.labels]).toEqual([before.projectedStage, before.projectedState, before.labels]);
  });

  test("AC-48.1 rejects a cause outside the list, another item, another stop and a run with no stop-summary scope", async () => {
    const { store, stop, call } = await world();
    const stopId = stop(ITEM);
    const otherStop = stop(OTHER);
    const scope = { itemId: ITEM, stopId };
    await expect(call(scope, { itemId: ITEM, stopId, cause: "Gremlins" })).rejects.toThrow();
    await expect(call(scope, { itemId: OTHER, stopId: otherStop, cause: "Deploy" })).rejects.toThrow();
    await expect(call(scope, { itemId: ITEM, stopId: otherStop, cause: "Deploy" })).rejects.toThrow();
    await expect(call(undefined, { itemId: ITEM, stopId, cause: "Deploy" })).rejects.toThrow();
    expect(store.stopCause(stopId)).toBe("Other");
    expect(store.stopCause(otherStop)).toBe("Other");
  });

  test("a correction to the same cause records nothing", async () => {
    const { store, stop, call } = await world();
    const stopId = stop(ITEM, "Deploy");
    const result = await call({ itemId: ITEM, stopId }, { itemId: ITEM, stopId, cause: "Deploy" });
    expect(JSON.stringify(result)).toContain("unchanged");
    expect(store.sqlite().query("SELECT COUNT(*) AS n FROM events WHERE type = 'stop.causeCorrected'").get()).toEqual({ n: 0 });
  });
});
