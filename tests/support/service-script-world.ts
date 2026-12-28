import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import type { Harness } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { BRANCH, remoteWorld, type RemoteWorldOptions } from "./remote-world";
import { shortTemporaryDirectory } from "./short-temporary-directory";

const CRITERIA = "<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:a -->\n<!-- conveyor:acceptance-criteria:end -->\n";
export const FAILURE = `{"outcome":"failure","summary":"bad","reason":"two tests failed"}`;
export const SUCCESS = `{"outcome":"success","summary":"ok"}`;

export const CRASH = "cat > /dev/null; echo broken >&2; exit 3";
export const PROTOCOL_FAILURE = `cat > /dev/null; printf '${FAILURE}'`;
/** Fails the first time, in the way of the protocol, and succeeds afterwards. */
export const RETURNED = `cat > /dev/null; if [ -e MARK ]; then printf '${SUCCESS}'; else touch MARK; printf '${FAILURE}'; fi`;
export const EXIT_ONE = "cat > /dev/null; exit 1";

/** A stage that runs the step script and gates on it; `onFail` is the gate's route. */
const check = (id: string, onFail: string) => `
          - id: ${id}
            concurrency: 1
            actions:
              - { id: run-${id}, task: script.run, with: { script: ./check.sh, interpreter: [sh], recovery: replay-safe } }
            exit-gate: [{ id: gate-${id}, task: script.succeeded, with: { run: run-${id} }${onFail} }]`;

export const STAGES = {
  alone: () => check("implementation", ""),
  returns: () => `${check("planning", "")}${check("implementation", ", onFail: { return: planning }")}`,
  agent: () => `
          - id: implementation
            concurrency: 1
            actions: [{ task: agent.run, with: { agent: worker } }]
            exit-gate: [{ task: item.criteriaDefined }]${check("verify", ", onFail: { return: implementation }")}`,
};

const configuration = (root: string, repository: string, stages: string, image: string, memory: string | null) => `
settings:
  database: ${root}/state/db.sqlite
  logs: ${root}/state/logs
  workspaces: ${root}/state/workspaces
  artifacts: ${root}/state/artifacts
  image: { reference: ${image} }
${memory === null ? "" : `  resources: { memory: ${memory} }\n`}  retries: { infrastructureAttempts: 2, usageLimitAttempts: unlimited, minBackoff: 20ms, maxBackoff: 40ms }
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
    stages:${stages}
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repository}
    pipeline: default
`;

/** The source host, which the stage never reaches here beyond the labels it writes. */
function sourceHost(store: ConveyorStore, labelWrites: string[][]) {
  const toIssue = () => {
    const issue = store.getIssue("issue")!;
    return { id: issue.id, number: issue.sourceNumber, url: issue.sourceUrl, title: issue.title, body: issue.body, state: issue.sourceState, stateReason: issue.sourceStateReason, labels: issue.labels, updatedAt: issue.sourceUpdatedAt };
  };
  return {
    async listIssues() { return [toIssue()]; },
    async getIssue() { return toIssue(); },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async collaboratorPermission() { return "write" as const; },
    async listSubIssues() { return []; },
    async listDependencies() { return []; },
    async replaceConveyorLabels(_address: string, _number: number, labels: string[]) {
      labelWrites.push([...labels]);
      const issue = store.getIssue("issue")!;
      store.upsertIssue({ id: issue.id, repositoryId: issue.repositoryId, sourceNumber: issue.sourceNumber, sourceUrl: issue.sourceUrl, title: issue.title, body: issue.body, sourceState: issue.sourceState, labels, sourceUpdatedAt: new Date().toISOString() });
    },
    async upsertStatusComment() { return 1; },
    async hasCommentWithMarker() { return false; },
    async addComment() { return 1; },
  };
}

/** The agent of the first stage: a stand-in harness that counts its runs. */
function harnessOf(runs: string[]): Harness {
  return {
    id: "fake",
    capabilities: { sessionResume: false },
    profile: codexProfile,
    async run(input): Promise<RunEnvelope> {
      runs.push(path.basename(input.artifactsDirectory));
      return { stageResult: { outcome: "success", status: "done", summary: "Done", reason: null, metrics: {} }, sessionId: "sess-1", usage: { ...EMPTY_USAGE }, cost: { ...UNAVAILABLE_COST }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "" };
    },
  };
}

/**
 * A real service and stage executor over a real configuration, with its script steps on the real remote worker of
 * `remoteWorld`: only the container engine (the fake podman, which reports a memory kill when asked) and the agent's
 * harness are stand-ins.
 */
export async function setup(script: string, killed: boolean, stages: keyof typeof STAGES, scope: { cleanups: (() => unknown)[]; directories: string[]; world?: RemoteWorldOptions; image?: string; memory?: string | null; /** What the killed container records (see `killsForMemory`). */ kill?: Parameters<Awaited<ReturnType<typeof remoteWorld>>["podman"]["killsForMemory"]>[0] }) {
  const { directories, image = "example.com/app:1" } = scope;
  const w = await remoteWorld(scope.cleanups, { harnesses: { codex: "0.50.0" }, ...scope.world });
  // The worker says it has the harness, so its executable is there: an environment check looks for it.
  const harnessBin = path.join(w.base, "harness-bin");
  await mkdir(harnessBin, { recursive: true });
  await writeFile(path.join(harnessBin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const pathBefore = process.env.PATH;
  process.env.PATH = `${harnessBin}:${pathBefore}`;
  scope.cleanups.push(() => { process.env.PATH = pathBefore; });
  const root = await shortTemporaryDirectory("cv-oom-", { visibleInSandbox: true });
  directories.push(root);
  await mkdir(path.join(root, "config"));
  await writeFile(path.join(root, "config", "worker.md"), "Work.");
  await writeFile(path.join(root, "config", "check.sh"), `${script.replaceAll("MARK", path.join(w.seen, "returned"))}\n`);
  await writeFile(path.join(root, "config", "config.yml"), configuration(root, w.repository, STAGES[stages](), image, scope.memory === undefined ? "64MiB" : scope.memory));
  const config = await loadConfig(path.join(root, "config", "config.yml"), createTaskRegistry());
  config.workers = w.config.workers;
  const store = await ConveyorStore.open(config.settings.database);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: w.repository, configHash: config.hash });
  if (killed && !scope.world?.realEngine) await w.podman.killsForMemory(scope.kill);
  const labelWrites: string[][] = [];
  const harnessRuns: string[] = [];
  const service = new ConveyorService(config, store, sourceHost(store, labelWrites) as never, { execution: w.execution, harnesses: { codex: harnessOf(harnessRuns) } });
  const internals = service as unknown as Record<string, unknown>;
  internals.updateStatusComment = async () => {};
  internals.schedule = () => {};
  // The worktree is the world's own, which the worker takes its code from; the lifecycle manager is modelled (as the agent service tests do).
  internals.workspaceManager = { create: async () => ({ path: w.workspace, branch: BRANCH }), ensureScratch: async () => {}, restore: async () => {}, remove: async () => {} };
  const delays: number[] = [];
  internals.retryLater = (_issueId: string, delayMs: number) => { delays.push(delayMs); };
  store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: CRITERIA, sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
  store.setQueueRank("issue", store.nextQueueRank());
  store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
  store.recordWorkspace({ id: "w1", enrollmentId: store.activateEnrollment("issue").id, path: w.workspace, branch: BRANCH, status: "active" });
  const execute = () => (internals.execute as (i: StoredIssue, s: AbortSignal) => Promise<void>).call(service, store.getIssue("issue")!, new AbortController().signal);
  return { w, service, store, labelWrites, delays, execute, started: async () => (await w.runs()).length, harnessRuns };
}

