// A real stage whose exit gate sends the item back for an unrelated reason: the step that opted in to reuse is not launched
// again, the step that did not is, and the gate on the reused step passes. Real service, store, configuration, Git
// repository and script processes.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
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

async function open(root: string, configFile: string) {
  const config = await loadConfig(configFile, createTaskRegistry());
  const store = await ConveyorStore.open(config.settings.database);
  const service = new ConveyorService(config, store, {
    async replaceConveyorLabels() {}, async upsertStatusComment() { return 1; }, async addComment() { return 1; },
    async getIssue(_address: string, number: number) {
      return { id: `source-${number}`, number, url: "https://example.test/1", title: "Feature", body: CRITERIA, state: "open" as const, labels: ["conveyor", "conveyor:implementation"], updatedAt: "2026-01-01T00:00:00Z" };
    },
    async listSubIssues() { return []; },
    async listDependencies() { return []; },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
  } as never);
  const internals = service as unknown as Record<string, unknown>;
  internals.updateStatusComment = async () => {};
  internals.schedule = () => {};
  internals.retryLater = () => {};
  const execute = () =>
    (internals.execute as (i: StoredIssue, s: AbortSignal) => Promise<void>).call(service, store.getIssue("issue")!, new AbortController().signal);
  return { config, store, service, execute };
}

/** The flaky step answers each of its launches by the next of `sequence` (`fail`: reports failure, so its gate sends the stage back; `tempfail`: exits 75, so the stage waits for a retry), then succeeds. */
async function setup(sequence: ("fail" | "tempfail")[]) {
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
if (mode === "tempfail") process.exit(75);`));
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
  const world = await open(root, configFile);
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
  /** The retry timer's resume: the stage is ready to run again. */
  const resume = (store: ConveyorStore, hash: string, feedbackCycle = 0) => store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle, configHash: hash });
  /** The task instances that passed and that failed so far, in order. */
  const tasks = (store: ConveyorStore, type: "task.passed" | "task.failed") =>
    store.events().read({ issueId: "issue", limit: 5_000 }).filter((event) => event.type === type).map((event) => (event.payload as { taskInstanceId: string }).taskInstanceId);
  return { ...world, root, configFile, launches, resume, tasks };
}

describe("a stage that an unrelated exit gate sends back", () => {
  test("the opted-in step is not launched again, the other is, and the gate on the reused step passes [AC-1.2][AC-2.1]", async () => {
    const w = await setup(["fail"]);
    try {
      await w.execute();
      // The flaky gate failed and sent the stage back once; the stage ran its actions again within the same execution.
      expect(w.launches("flaky.log")).toBe(2);
      expect(w.launches("reuse.log")).toBe(1);
      const results = w.store.executions().getContext("issue")?.context.script?.results ?? {};
      expect(results.reuseStep).toMatchObject({ passed: true, summary: "ok" });
      expect(results.flakyStep).toMatchObject({ passed: true });
      // The first gate evaluation failed on the flaky step only; the final one passed both gates.
      expect(w.tasks(w.store, "task.failed").filter((id) => id.includes("Gate"))).toEqual(["flakyGate"]);
      expect(w.tasks(w.store, "task.passed")).toEqual(expect.arrayContaining(["reuseGate", "flakyGate"]));
      expect(w.tasks(w.store, "task.passed").filter((id) => id === "flakyGate")).toHaveLength(1);
      expect(w.store.events().read({ issueId: "issue", limit: 1_000 }).filter((event) => event.type === "step.reused")).toHaveLength(1);
    } finally {
      await w.service.close();
    }
  }, 60_000);

  test("the success survives a restart: a fresh service over the same database reuses it [AC-29.1]", async () => {
    // The flaky step fails once (its gate sends the stage back, and the reused step is reused), then asks for a retry, which ends this service's work.
    const w = await setup(["fail", "tempfail", "fail"]);
    const hash = w.config.hash;
    const reused = (store: ConveyorStore) => store.events().read({ issueId: "issue", limit: 1_000 }).filter((event) => event.type === "step.reused").length;
    let before = 0;
    try {
      await w.execute();
      expect(w.launches("reuse.log")).toBe(1);
      expect(w.launches("flaky.log")).toBe(2);
      before = reused(w.store);
      expect(before).toBe(1);
    } finally {
      await w.service.close();
    }
    const restarted = await open(w.root, w.configFile);
    try {
      w.resume(restarted.store, hash);
      await restarted.execute();
      // Another stage attempt happened (the flaky step failed again, then passed) and the reused step was not launched again.
      expect(w.launches("flaky.log")).toBe(4);
      expect(w.launches("reuse.log")).toBe(1);
      expect(reused(restarted.store)).toBeGreaterThan(before);
      expect(w.tasks(restarted.store, "task.passed")).toEqual(expect.arrayContaining(["reuseGate", "flakyGate"]));
    } finally {
      await restarted.service.close();
    }
  }, 60_000);
});
