import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { DeployJob, DeployRun, DeployStatus } from "../../src/codehost/deploy";
import { ConveyorStore } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ChangeContext, TaskContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { DeployTaskDeps } from "../../src/tasks/deploy";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const definition = createTaskRegistry().require("deploy.deployed");
const RUN_URL = "https://github.com/owner/my-app/actions/runs/7";
type Fail = Extract<TaskResult, { status: "fail" }>;

/** The code host's deploy reads, scripted: runs and statuses by commit, the commits after the merge commit and which of them contain it. */
class FakeDeploy {
  runs: Record<string, DeployRun[]> = {};
  statuses: Record<string, DeployStatus | null> = {};
  after: string[] = [];
  containing = new Set<string>();
  reruns: string[] = [];
  async deployRuns(input: { workflow: string; commit: string }) { return this.runs[input.commit] ?? []; }
  async commitStatus(input: { commit: string }) { return this.statuses[input.commit] ?? null; }
  async commitContains(input: { candidate: string }) { return this.containing.has(input.candidate); }
  async commitsAfter() { return this.after; }
  async rerunFailedJobs(input: { runId: string }) { this.reruns.push(input.runId); }
}

const job = (name: string, state: DeployJob["state"]): DeployJob => ({ name, state });
const wf = (id: number, state: DeployRun["state"], jobs: DeployJob[] = [], attempt = 1): DeployRun => ({ id: String(id), attempt, url: `https://github.com/owner/my-app/actions/runs/${id}`, state, jobs });
const later = (fake: FakeDeploy, commit: string) => { fake.after.unshift(commit); fake.containing.add(commit); };

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-deploy-"));
  directories.push(root);
  const dbPath = path.join(root, "db.sqlite");
  const open = async () => {
    const store = await ConveyorStore.open(dbPath);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "/f", configHash: "h" });
    store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "T", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    return store;
  };
  return { open, store: await open(), fake: new FakeDeploy() };
}
type World = Awaited<ReturnType<typeof world>>;

const merged = (over: Partial<ChangeContext> = {}): ChangeContext => ({
  ref: { provider: "github", id: "github:owner/my-app#pr-5", number: 5 }, url: "https://x/pull/5", state: "merged", draft: false,
  headSha: "h1", baseBranch: "main", mergeable: "unknown", mergeCommitSha: "m1", criteria: [], projectedCriterionIds: [], projectionError: null, findings: [],
  reviewThreads: { importedHeadSha: "h1", threads: [] }, ...over,
});

function check(w: World, config: Record<string, unknown>, options: { store?: ConveyorStore; fake?: FakeDeploy; change?: ChangeContext } = {}): Promise<TaskResult> {
  const deps: DeployTaskDeps = {
    store: options.store ?? w.store, repository: { id: "repo", address: "owner/my-app", folder: "/f", baseBranch: "main" }, issueId: "i1",
    codeHost: options.fake ?? w.fake, clock: () => new Date("2026-01-01T00:10:00.000Z"),
  };
  return runTask(definition, {
    config, deps, context: { change: options.change ?? merged() } as Partial<TaskContext>, issueId: "i1",
    instance: { id: "deployed", stage: "verify", idempotencyKey: "k", resumed: false },
  } as never);
}
const status = (result: TaskResult) => result.status;
const message = (result: TaskResult) => (result as { message: string }).message;

const WORKFLOW = { workflow: "cd.yml" };
const STATUS = { status: "deploy/production" };

describe("deploy.deployed", () => {
  test("pending until a result is finished", async () => {
    const cases: Array<[string, Record<string, unknown>, (fake: FakeDeploy) => void]> = [
      ["no runs", WORKFLOW, () => {}],
      ["a queued run", WORKFLOW, (fake) => { fake.runs.m1 = [wf(7, "queued")]; }],
      ["a run in progress", WORKFLOW, (fake) => { fake.runs.m1 = [wf(7, "in_progress")]; }],
      ["only a run on a commit without the change", WORKFLOW, (fake) => { fake.after = ["x1"]; fake.runs.x1 = [wf(8, "success")]; }],
      ["no status", STATUS, () => {}],
      ["a pending status", STATUS, (fake) => { fake.statuses.m1 = { state: "pending", url: null }; }],
    ];
    for (const [name, config, arrange] of cases) {
      const w = await world();
      arrange(w.fake);
      const result = await check(w, config);
      expect([name, status(result)]).toEqual([name, "pending"]);
      expect(message(result)).toContain(String(config.workflow ?? config.status));
      expect(message(result)).toContain("m1");
      expect(w.fake.reruns).toEqual([]);
    }
  });

  test("workflow run succeeded with skipped jobs passes", async () => {
    const w = await world();
    w.fake.runs.m1 = [wf(7, "success", [job("build", "success"), job("deploy", "success"), job("notify-slack", "skipped")])];
    const result = await check(w, WORKFLOW);
    expect(result).toMatchObject({ status: "pass", output: { commit: "m1", url: RUN_URL } });
    expect(JSON.stringify((result as { output: unknown }).output)).toContain("m1");
    expect(w.fake.reruns).toEqual([]);
  });

  test("a workflow run that did not succeed fails and is not rerun by default", async () => {
    for (const state of ["failure", "cancelled", "timed_out"] as const) {
      const w = await world();
      w.fake.runs.m1 = [wf(7, state, [job("deploy", "failure")])];
      expect(status(await check(w, WORKFLOW))).toBe("fail");
      expect(w.fake.reruns).toEqual([]);
    }
  });

  test("named status decides the check", async () => {
    const w = await world();
    w.fake.statuses.m1 = { state: "success", url: "https://deploy.example.com/runs/9" };
    expect(await check(w, STATUS)).toMatchObject({ status: "pass", output: { commit: "m1", url: "https://deploy.example.com/runs/9" } });
    for (const state of ["failure", "error"] as const) {
      w.fake.statuses.m1 = { state, url: null };
      expect(status(await check(w, STATUS))).toBe("fail");
    }
  });

  test("a later deploy that contains the change passes", async () => {
    const w = await world();
    later(w.fake, "m2");
    w.fake.runs.m2 = [wf(7, "success", [job("deploy", "success")])];
    expect(await check(w, WORKFLOW)).toMatchObject({ status: "pass", output: { commit: "m2", url: RUN_URL } });
    const statusWorld = await world();
    later(statusWorld.fake, "m2");
    statusWorld.fake.statuses.m2 = { state: "success", url: "https://deploy.example.com/runs/9" };
    expect(await check(statusWorld, STATUS)).toMatchObject({ status: "pass", output: { commit: "m2", url: "https://deploy.example.com/runs/9" } });
  });

  test("a later success replaces an earlier failure, also on a later evaluation", async () => {
    const w = await world();
    w.fake.runs.m1 = [wf(7, "failure", [job("deploy", "failure"), job("build", "success")])];
    const first = await check(w, WORKFLOW);
    expect(first).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
    later(w.fake, "m2");
    w.fake.runs.m2 = [wf(9, "success", [job("build", "skipped"), job("deploy", "success")])];
    expect(await check(w, WORKFLOW)).toMatchObject({ status: "pass", output: { commit: "m2" } });
  });

  test("a result on a commit without the change never counts", async () => {
    for (const config of [WORKFLOW, STATUS]) {
      const arrange = (fake: FakeDeploy) => {
        fake.after = ["x1"];
        fake.runs.x1 = [wf(8, "success")];
        fake.statuses.x1 = { state: "success", url: null };
      };
      const none = await world();
      arrange(none.fake);
      expect(status(await check(none, config))).toBe("pending");
      const failed = await world();
      arrange(failed.fake);
      failed.fake.runs.m1 = [wf(7, "failure", [job("deploy", "failure")])];
      failed.fake.statuses.m1 = { state: "failure", url: null };
      expect(status(await check(failed, config))).toBe("fail");
    }
  });

  test("a failure waits for a later deploy in progress", async () => {
    const w = await world();
    w.fake.runs.m1 = [wf(7, "failure", [job("deploy", "failure")])];
    later(w.fake, "m2");
    for (const state of ["queued", "in_progress"] as const) {
      w.fake.runs.m2 = [wf(9, state)];
      const result = await check(w, WORKFLOW);
      expect(status(result)).toBe("pending");
      expect(message(result)).toContain("m2");
    }
    w.fake.runs.m2 = [wf(9, "failure", [job("deploy", "failure")])];
    expect(status(await check(w, WORKFLOW))).toBe("fail");

    const s = await world();
    s.fake.statuses.m1 = { state: "failure", url: null };
    later(s.fake, "m2");
    s.fake.statuses.m2 = { state: "pending", url: null };
    expect(status(await check(s, STATUS))).toBe("pending");
    s.fake.statuses.m2 = { state: "error", url: null };
    expect(status(await check(s, STATUS))).toBe("fail");
  });

  test("a later run must have re-run every failed job", async () => {
    const variants: Array<[string, DeployJob[], string]> = [
      ["i", [job("build", "success"), job("deploy-eu", "skipped"), job("deploy-us", "success")], "fail"],
      ["ii", [job("build", "success"), job("deploy-us", "success")], "fail"],
      ["iii", [job("deploy-eu", "success"), job("deploy-us", "skipped")], "fail"],
      ["iv", [job("deploy-eu", "success"), job("deploy-us", "success")], "pass"],
    ];
    for (const [name, jobs, expected] of variants) {
      const w = await world();
      w.fake.runs.m1 = [wf(7, "failure", [job("build", "success"), job("deploy-eu", "failure"), job("deploy-us", "failure")])];
      later(w.fake, "m2");
      w.fake.runs.m2 = [wf(9, "success", jobs)];
      const result = await check(w, WORKFLOW);
      expect([name, status(result)]).toEqual([name, expected]);
      if (expected === "pass") expect(result).toMatchObject({ output: { commit: "m2" } });
      else expect(message(result)).toContain("deploy-");
    }
  });

  test("a failure names what failed, the commit and the link", async () => {
    const w = await world();
    w.fake.runs.m1 = [wf(7, "failure", [job("build", "success"), job("deploy-eu", "failure")])];
    const workflow = await check(w, WORKFLOW) as Fail;
    expect(workflow.route).toEqual({ stop: "needs-intervention" });
    for (const part of ["cd.yml", "deploy-eu", "m1", RUN_URL]) expect(workflow.message).toContain(part);
    expect(workflow.message).not.toContain("build");

    const s = await world();
    s.fake.statuses.m1 = { state: "failure", url: "https://deploy.example.com/runs/9" };
    const named = await check(s, STATUS) as Fail;
    expect(named.route).toEqual({ stop: "needs-intervention" });
    for (const part of ["deploy/production", "m1", "https://deploy.example.com/runs/9"]) expect(named.message).toContain(part);
  });

  test("failed jobs are rerun at most N times", async () => {
    const w = await world();
    const config = { ...WORKFLOW, reruns: 2 };
    const failed = (attempt: number) => { w.fake.runs.m1 = [wf(7, "failure", [job("deploy", "failure")], attempt)]; };
    failed(1);
    expect(status(await check(w, config))).toBe("pending");
    expect(w.fake.reruns).toEqual(["7"]);
    w.fake.runs.m1 = [wf(7, "in_progress", [], 2)];
    expect(status(await check(w, config))).toBe("pending");
    expect(w.fake.reruns).toHaveLength(1);
    failed(2);
    expect(status(await check(w, config))).toBe("pending");
    expect(w.fake.reruns).toHaveLength(2);
    w.fake.runs.m1 = [wf(7, "queued", [], 3)];
    expect(status(await check(w, config))).toBe("pending");
    expect(w.fake.reruns).toHaveLength(2);
    failed(3);
    expect(await check(w, config)).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
    expect(status(await check(w, config))).toBe("fail");
    expect(w.fake.reruns).toHaveLength(2);
  });

  test("a requested rerun is not requested again after a restart", async () => {
    const w = await world();
    const config = { ...WORKFLOW, reruns: 1 };
    w.fake.runs.m1 = [wf(7, "failure", [job("deploy", "failure")], 1)];
    expect(status(await check(w, config))).toBe("pending");
    w.store.close();
    const restarted = await w.open();
    expect(status(await check(w, config, { store: restarted }))).toBe("pending");
    expect(w.fake.reruns).toEqual(["7"]);
    w.fake.runs.m1 = [wf(7, "failure", [job("deploy", "failure")], 2)];
    expect(status(await check(w, config, { store: restarted }))).toBe("fail");
    expect(w.fake.reruns).toEqual(["7"]);
    restarted.close();
  });

  test("a change without a merge commit stops for intervention", async () => {
    const w = await world();
    expect(await check(w, WORKFLOW, { change: merged({ mergeCommitSha: null }) })).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
  });
});
