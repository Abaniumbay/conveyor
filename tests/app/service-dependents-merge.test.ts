import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { parse, stringify } from "yaml";

import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { ConsoleSink, log } from "../../src/log/logger";
import { githubPlugins } from "../support/plugins";

const directories: string[] = [];
afterEach(async () => {
  log.configure({ sinks: [new ConsoleSink()] });
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** The packaged stages (`builtin:`), a real service whose only stub is `execute`, never started or ticked. */
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-dependents-merge-"));
  directories.push(root);
  log.configure({ sinks: [] });
  const folder = path.join(root, "repo");
  await mkdir(folder);
  const entrypoint = path.join(root, "conveyor.yaml");
  const example = parse(await readFile(path.resolve(import.meta.dir, "../../examples/local/repositories.example.yaml"), "utf8")) as { repositories: Record<string, any> };
  await writeFile(entrypoint, [
    stringify({
      settings: { database: `${root}/db.sqlite`, logs: `${root}/logs`, workspaces: `${root}/workspaces`, artifacts: `${root}/artifacts` },
      repositories: { repo: {
        ...example.repositories.service, address: "owner/repo", folder,
        overrides: { stages: {
          deploy: { actions: { deployScript: { with: { script: path.join(root, "deploy.ts"), recovery: "replay-safe" } } } },
          verify: { actions: { verifyScript: { with: { script: path.join(root, "verify.ts"), recovery: "replay-safe" } } } },
        } },
      } },
    }),
    ...["providers", "harnesses", "agents", "stages"].map((section) => `${section}: !include builtin:${section}.yaml`),
    "",
  ].join("\n"));
  const config = await loadConfig(entrypoint, undefined, { home: root });
  const store = await ConveyorStore.open(config.settings.database);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder, configHash: config.hash });
  const github = {
    async listIssues() { return []; },
    async listSubIssues() { return []; },
    async listDependencies() { return []; },
    async collaboratorPermission() { return "write" as const; },
    async upsertStatusComment() { return 1; },
    async replaceConveyorLabels() {},
  };
  const service = new ConveyorService(config, store, github as never, { plugins: githubPlugins(config, github as never) });
  const launched: string[] = [];
  (service as unknown as { execute(issue: { id: string }): Promise<void> }).execute = async (issue) => {
    launched.push(issue.id);
    store.setIssueProjection(issue.id, { stage: store.getStageState(issue.id)!.stageId!, state: "needs-input", warning: null });
  };
  const stages = config.plans!.find((plan) => plan.repositoryId === "repo")!.stages.map((stage) => stage.id);
  let number = 1;
  const add = (id: string, stage: string, options: { parent?: string; ready?: boolean } = {}) => {
    if (options.parent !== undefined && !store.getIssue(options.parent)) add(options.parent, "implementation", { ready: false });
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number++, sourceUrl: "u", title: id, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z", parentId: options.parent ?? null });
    store.setIssueProjection(id, { stage, state: "active", warning: null });
    if (options.ready !== false) store.setStageState({ issueId: id, stageId: stage, status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.setQueueRank(id, store.nextQueueRank());
  };
  const move = (id: string, stage: string, state = "active") => store.setIssueProjection(id, { stage, state, warning: null });
  /** Records that the item passed refinement, the stage with the dependency check, and moved on. */
  const passRefinement = (id: string) => {
    store.beginStageTransition({
      id: `${id}:refined`, issueId: id, fromStage: "refinement", toStage: "refinement-review", kind: "advance", sourceMutationId: null,
      detail: { reason: "Completed refinement", requiredFixes: [], resultStatus: null, actor: null },
    });
    store.completeStageTransition(`${id}:refined`);
  };
  const satisfied = (id: string) => (service as unknown as { schedulerCandidates(): Array<{ id: string; dependenciesSatisfied: boolean }> }).schedulerCandidates().find((c) => c.id === id)?.dependenciesSatisfied;
  return { config, store, service, launched, stages, add, move, passRefinement, satisfied };
}

describe("packaged stages release dependents at merge", () => {
  test("AC-1.1 the packaged dependencies step carries after: merge, a later-than-refinement stage of the plan", async () => {
    const w = await setup();
    const plan = w.config.plans!.find((p) => p.repositoryId === "repo")!;
    const refinement = plan.stages.find((s) => s.id === "refinement")!;
    const gate = refinement.exitGate.find((e) => e.id === "dependencies" && e.task === "item.dependenciesMet")!;
    expect(gate.with.after).toBe("merge");
    expect(w.stages.indexOf("merge")).toBeGreaterThan(w.stages.indexOf("refinement"));
    await w.service.close();
  });

  test.each(["deploy", "verify", "cleanup"])("AC-1.2 a child held at planning starts when its blocker is at %s, still open", async (stage) => {
    const w = await setup();
    w.add("blocker", "implementation", { ready: false });
    w.add("child", "planning", { parent: "root" });
    w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["blocker"]);
    await w.service.eventsSettled();
    expect(w.launched).toEqual([]);
    w.move("blocker", stage);
    await w.service.eventsSettled();
    expect(w.launched).toEqual(["child"]);
    expect(w.store.getIssue("blocker")?.sourceState).toBe("open");
    await w.service.close();
  });

  test("AC-1.3 a blocker inherited from the parent follows the same threshold", async () => {
    const w = await setup();
    w.add("blocker", "review", { ready: false });
    w.add("parent", "work-breakdown", { ready: false });
    w.store.replaceRelationships("parent", null, ["blocker"]);
    w.add("child", "planning", { parent: "parent" });
    await w.service.eventsSettled();
    expect(w.launched).toEqual([]);
    w.move("blocker", "deploy");
    await w.service.eventsSettled();
    expect(w.launched).toEqual(["child"]);
    await w.service.close();
  });

  test("AC-1.4 a dependent that passed its check is not stopped when its blocker is sent back; one that never ran it is", async () => {
    const w = await setup();
    w.add("blocker", "deploy", { ready: false });
    for (const id of ["refined", "created-later"]) {
      w.add(id, "implementation", { parent: "root" });
      w.store.replaceRelationships(id, { parentId: "root", siblingOrder: null }, ["blocker"]);
    }
    w.passRefinement("refined");
    w.move("blocker", "review");
    await w.service.eventsSettled();
    expect(w.satisfied("created-later")).toBe(false);
    expect(w.launched).toEqual(["refined"]);
    await w.service.close();
  });

  test("AC-1.4b an item without a parent that passed its check is not held at refinement-review, work-breakdown or planning", async () => {
    const w = await setup();
    w.add("blocker", "review", { ready: false });
    for (const stage of ["refinement-review", "work-breakdown", "planning"]) {
      w.add(`item-${stage}`, stage);
      w.store.replaceRelationships(`item-${stage}`, null, ["blocker"]);
      w.passRefinement(`item-${stage}`);
    }
    for (const stage of ["refinement-review", "work-breakdown", "planning"]) expect(w.satisfied(`item-${stage}`)).toBe(true);
    await w.service.close();
  });

  test("AC-3.1 a child at planning keeps waiting while its blocker is at merge or earlier", async () => {
    const w = await setup();
    w.add("blocker", "implementation", { ready: false });
    w.add("child", "planning", { parent: "root" });
    w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["blocker"]);
    const upToMerge = w.stages.slice(0, w.stages.indexOf("merge") + 1);
    expect(upToMerge.length).toBeGreaterThan(5);
    for (const stage of upToMerge) {
      w.move("blocker", stage);
      await w.service.eventsSettled();
      (w.service as unknown as { schedule(): void }).schedule();
      await w.service.eventsSettled();
      expect(w.satisfied("child")).toBe(false);
    }
    expect(w.launched).toEqual([]);
    await w.service.close();
  });

  test("AC-3.2 a blocker sent back to merge holds a child that has not started, until it returns to deploy", async () => {
    const w = await setup();
    w.add("blocker", "deploy", { ready: false });
    w.add("child", "planning", { parent: "root", ready: false });
    w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["blocker"]);
    w.move("blocker", "merge");
    w.store.setStageState({ issueId: "child", stageId: "planning", status: "ready", feedbackCycle: 0, configHash: w.config.hash });
    w.move("child", "planning");
    await w.service.eventsSettled();
    expect(w.launched).toEqual([]);
    w.move("blocker", "deploy");
    await w.service.eventsSettled();
    expect(w.launched).toEqual(["child"]);
    await w.service.close();
  });

  test("AC-3.3 with one blocker past merge and one at merge the child waits, then starts", async () => {
    const w = await setup();
    w.add("b1", "verify", { ready: false });
    w.add("b2", "merge", { ready: false });
    w.add("child", "planning", { parent: "root" });
    w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["b1", "b2"]);
    await w.service.eventsSettled();
    expect(w.launched).toEqual([]);
    w.move("b2", "deploy");
    await w.service.eventsSettled();
    expect(w.launched).toEqual(["child"]);
    await w.service.close();
  });

  test("AC-4.1 the last unmet blocker passing merge starts the child with no reconcile tick and no worker release", async () => {
    const w = await setup();
    w.add("blocker", "review", { ready: false });
    w.add("child", "planning", { parent: "root" });
    w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["blocker"]);
    await w.service.eventsSettled();
    expect(w.launched).toEqual([]);
    w.move("blocker", "deploy");
    await w.service.eventsSettled();
    expect(w.launched).toEqual(["child"]);
    await w.service.close();
  });

  test("AC-4.2 a blocker reaching done, or closing, releases the held child", async () => {
    for (const mode of ["done", "closed"]) {
      const w = await setup();
      w.add("blocker", "implementation", { ready: false });
      w.add("child", "planning", { parent: "root" });
      w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["blocker"]);
      await w.service.eventsSettled();
      expect(w.launched).toEqual([]);
      if (mode === "done") w.move("blocker", "implementation", "done");
      else w.store.upsertIssue({ ...w.store.getIssue("blocker")!, sourceState: "closed" });
      await w.service.eventsSettled();
      expect(w.launched).toEqual(["child"]);
      await w.service.close();
    }
  });

  test("AC-4.3 a change that keeps the child held, or an unrelated item's change, does not start it", async () => {
    const w = await setup();
    w.add("blocker", "review", { ready: false });
    w.add("other", "implementation", { ready: false });
    w.add("child", "planning", { parent: "root" });
    w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["blocker"]);
    w.move("blocker", "merge");
    w.move("other", "quality");
    await w.service.eventsSettled();
    expect(w.launched).toEqual([]);
    await w.service.close();
  });

  test("AC-4.4 a burst of projection changes launches the held child once", async () => {
    const w = await setup();
    w.add("blocker", "review", { ready: false });
    w.add("child", "planning", { parent: "root" });
    w.store.replaceRelationships("child", { parentId: "root", siblingOrder: null }, ["blocker"]);
    for (let i = 0; i < 10; i += 1) w.add(`o${i}`, "implementation", { ready: false });
    for (let i = 0; i < 10; i += 1) w.move(`o${i}`, "quality");
    w.move("blocker", "deploy");
    for (let i = 0; i < 10; i += 1) w.move(`o${i}`, "review");
    await w.service.eventsSettled();
    expect(w.launched).toEqual(["child"]);
    await w.service.close();
  });
});
