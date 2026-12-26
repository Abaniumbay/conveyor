// A real stage whose exit gate sends the item back for an unrelated reason: the step that opted in to reuse is not launched
// again, the step that did not is, and the gate on the reused step passes. Real service driven through its public tick, store,
// configuration, Git repository and script processes; only the source provider is a fake.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildReport } from "../../src/app/reports";
import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { workingState } from "../../src/workspace/state";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const CRITERIA = "<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:a -->\n<!-- conveyor:acceptance-criteria:end -->\n";

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

/** A service over the configuration and the database; the source provider is a fake that serves the stored item. */
async function open(configFile: string) {
  const config = await loadConfig(configFile, createTaskRegistry());
  const store = await ConveyorStore.open(config.settings.database);
  const toIssue = () => {
    const issue = store.getIssue("issue")!;
    return { id: issue.id, number: issue.sourceNumber, url: issue.sourceUrl, title: issue.title, body: issue.body, state: issue.sourceState, stateReason: issue.sourceStateReason, labels: issue.labels, updatedAt: issue.sourceUpdatedAt };
  };
  const github = {
    async listIssues() { return [toIssue()]; },
    async getIssue() { return toIssue(); },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async collaboratorPermission() { return "write" as const; },
    async listSubIssues() { return []; },
    async listDependencies() { return []; },
    async replaceConveyorLabels(_address: string, _number: number, labels: string[]) {
      const issue = store.getIssue("issue")!;
      store.upsertIssue({ id: issue.id, repositoryId: issue.repositoryId, sourceNumber: issue.sourceNumber, sourceUrl: issue.sourceUrl, title: issue.title, body: issue.body, sourceState: issue.sourceState, labels, sourceUpdatedAt: new Date().toISOString() });
    },
    async rateLimit() { return { core: null, graphql: null }; },
    async upsertStatusComment() { return 1; },
    async hasCommentWithMarker() { return false; },
    async addComment() { return 1; },
  };
  const service = new ConveyorService(config, store, github as never);
  return { config, store, service };
}

async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** The flaky step answers each of its launches by the next of `sequence` (`fail`: reports failure, so its gate sends the stage back; `hold`: does not end until it is stopped), then succeeds. */
async function setup(sequence: ("fail" | "hold")[]) {
  const root = await shortTemporaryDirectory("cv-reuse-", { visibleInSandbox: true });
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  const outside = path.join(root, "outside");
  await mkdir(repositoryPath);
  await mkdir(outside);
  await mkdir(path.join(root, "config"));
  writeFileSync(path.join(repositoryPath, "README.md"), "hello");
  git(repositoryPath, "init", "-q", "-b", "main");
  git(repositoryPath, "add", "-A");
  git(repositoryPath, "commit", "-q", "-m", "first");
  await writeFile(path.join(root, "config", "worker.md"), "Work.");
  const script = (log: string, body: string) => `
import { appendFileSync } from "node:fs";
await new Response(Bun.stdin.stream()).text();
appendFileSync(${JSON.stringify(path.join(outside, log))}, "run\\n");
${body}
console.log(JSON.stringify({ outcome: "success", summary: "ok" }));
`;
  await writeFile(path.join(root, "config", "reuse.ts"), script("reuse.log", ""));
  await writeFile(path.join(root, "config", "flaky.ts"), script("flaky.log", `
const launches = (await Bun.file(${JSON.stringify(path.join(outside, "flaky.log"))}).text()).split("\\n").filter(Boolean).length;
const mode = ${JSON.stringify(sequence)}[launches - 1];
if (mode === "fail") { console.log(JSON.stringify({ outcome: "failure", summary: "flaky" })); process.exit(0); }
if (mode === "hold") { setInterval(() => {}, 1000); await new Promise(() => {}); }`));
  const configFile = path.join(root, "config", "config.yml");
  await writeFile(configFile, `
settings:
  database: ${root}/state/db.sqlite
  logs: ${root}/state/logs
  workspaces: ${root}/state/workspaces
  artifacts: ${root}/state/artifacts
  retries: { infrastructureAttempts: 2, usageLimitAttempts: unlimited, minBackoff: 20ms, maxBackoff: 40ms }
web: {}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./worker.md } }
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", needs-intervention: "conveyor:needs-intervention" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    stages:
      - id: implementation
        concurrency: 1
        actions:
          - { id: reuseStep, task: script.run, with: { script: ./reuse.ts, recovery: replay-safe, sandbox: false, reuse: unchanged-inputs } }
          - { id: flakyStep, task: script.run, with: { script: ./flaky.ts, recovery: replay-safe, sandbox: false } }
        exit-gate:
          - { id: reuseGate, task: script.succeeded, with: { run: reuseStep } }
          - { id: flakyGate, task: script.succeeded, with: { run: flakyStep } }
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
`);
  const world = await open(configFile);
  world.store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: world.config.hash });
  world.store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: CRITERIA,
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  world.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
  world.store.setQueueRank("issue", world.store.nextQueueRank());
  world.store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
  world.store.activateEnrollment("issue");
  const launches = (log: string) => (existsSync(path.join(outside, log)) ? readFileSync(path.join(outside, log), "utf8").split("\n").filter(Boolean).length : 0);
  /** The task instances that passed and that failed so far, in order. */
  const tasks = (store: ConveyorStore, type: "task.passed" | "task.failed") =>
    store.events().read({ issueId: "issue", limit: 5_000 }).filter((event) => event.type === type).map((event) => (event.payload as { taskInstanceId: string }).taskInstanceId);
  /** Waits until both exit gates have passed once the stage ran to its end. */
  const finished = (store: ConveyorStore) => until(() => tasks(store, "task.passed").includes("reuseGate") && tasks(store, "task.passed").includes("flakyGate"), "the stage to pass both gates");
  return { ...world, root, configFile, launches, tasks, finished };
}

describe("a stage that an unrelated exit gate sends back", () => {
  test("the opted-in step is not launched again, the other is, and the gate on the reused step passes [AC-1.2][AC-2.1]", async () => {
    const w = await setup(["fail"]);
    try {
      await w.service.tick();
      await w.finished(w.store);
      // The flaky gate failed and sent the stage back once; the stage ran its actions again.
      expect(w.launches("flaky.log")).toBe(2);
      expect(w.launches("reuse.log")).toBe(1);
      const results = w.store.executions().getContext("issue")?.context.script?.results ?? {};
      expect(results.reuseStep).toMatchObject({ passed: true, summary: "ok" });
      expect(results.flakyStep).toMatchObject({ passed: true });
      // The first gate evaluation failed on the flaky step only; the final one passed both gates.
      expect(w.tasks(w.store, "task.failed").filter((id) => id.includes("Gate"))).toEqual(["flakyGate"]);
      expect(w.tasks(w.store, "task.passed").filter((id) => id === "flakyGate")).toHaveLength(1);
      // The gate on the reused step passed on the attempt that reused it, and the stage reached its end.
      expect(w.tasks(w.store, "task.passed").filter((id) => id === "reuseGate")).toHaveLength(2);
      expect(w.store.getStageState("issue")?.status).toBe("done");
      expect(w.store.events().read({ issueId: "issue", limit: 1_000 }).filter((event) => event.type === "step.reused")).toHaveLength(1);
    } finally {
      await w.service.close();
    }
  }, 60_000);

  test("the success survives a restart: a fresh service over the same database reuses it on a later attempt [AC-29.1]", async () => {
    const w = await setup(["fail"]);
    const reused = (store: ConveyorStore) => store.events().read({ issueId: "issue", limit: 1_000 }).filter((event) => event.type === "step.reused").length;
    try {
      await w.service.tick();
      await w.finished(w.store);
      // The first service ran the stage twice (the flaky gate sent it back once); the opted-in step ran once and was reused once.
      expect(w.launches("reuse.log")).toBe(1);
      expect(reused(w.store)).toBe(1);
    } finally {
      await w.service.close();
    }
    const restarted = await open(w.configFile);
    try {
      // The item is sent back to the stage: a new attempt on a new service, over a code folder that did not change.
      const state = restarted.store.getStageState("issue")!;
      const issue = restarted.store.getIssue("issue")!;
      restarted.store.upsertIssue({ id: issue.id, repositoryId: issue.repositoryId, sourceNumber: issue.sourceNumber, sourceUrl: issue.sourceUrl, title: issue.title, body: issue.body, sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: new Date().toISOString() });
      restarted.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
      restarted.store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: state.feedbackCycle + 1, configHash: state.configHash });
      await restarted.service.tick();
      await until(() => reused(restarted.store) === 2, "the new service to reuse the success of the old one");
      await until(() => w.launches("flaky.log") === 3 && restarted.store.getIssue("issue")?.projectedState === "done", "the stage to end");
      expect(w.launches("reuse.log")).toBe(1);
    } finally {
      await restarted.service.close();
    }
  }, 60_000);

  test("real script steps record the code they ran on: a repeat without a code change adds its run time to the Reports' unchanged-code check time, a reused result adds none, and a new commit changes the code reference [AC-62.1][AC-64.1]", async () => {
    const w = await setup(["fail"]);
    try {
      await w.service.tick();
      await w.finished(w.store);
      const rows = w.store.stepExecutions().ofItem("issue").filter((row) => row.kind === "script");
      const flaky = rows.filter((row) => row.stepId === "flakyStep" && row.reusedFrom === null).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const reuse = rows.filter((row) => row.stepId === "reuseStep");
      expect(flaky).toHaveLength(2);
      // Both real executions recorded the working state they started on, and with no code change it is the same.
      const codeRef = (id: string) => (w.store.sqlite().query("SELECT code_ref FROM step_executions WHERE id = ?").get(id) as { code_ref: string | null }).code_ref;
      expect(codeRef(flaky[0]!.id)).toMatch(/\S/);
      expect(codeRef(flaky[1]!.id)).toBe(codeRef(flaky[0]!.id));
      // The reused attempt of the opted-in step ran nothing.
      expect(reuse.some((row) => row.reusedFrom !== null)).toBe(true);
      const second = flaky[1]!;
      expect(second.finishedAt).not.toBeNull();
      const expectedMs = Date.parse(second.finishedAt!) - Date.parse(second.startedAt);
      const now = new Date(Date.now() + 60_000);
      const built = buildReport({ store: w.store, config: w.config, period: "all", repository: null, range: null, now });
      // Only the repeat of the step that ran again on unchanged code counts; the reused result adds nothing.
      expect(built.delivery.unchangedCodeCheckMs).toBe(expectedMs);
      // A new commit changes the reference a later execution would record.
      const folder = path.join(w.root, "repo");
      writeFileSync(path.join(folder, "new.txt"), "changed");
      git(folder, "add", "-A");
      git(folder, "commit", "-q", "-m", "second");
      expect(await workingState(folder, "main")).not.toBe(codeRef(flaky[0]!.id)!);
    } finally {
      await w.service.close();
    }
  }, 60_000);
});
