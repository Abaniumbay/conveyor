import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { localBackend } from "../../src/execution/local";
import { placedBackend } from "../../src/execution/remote";
import { PLUGINS } from "../../src/cli/plugins";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask } from "../../src/tasks/contract";
import { joinCoordinator, WorkerClient } from "../../src/worker/client";
import type { WorkerCoordinatorOptions } from "../../src/worker/coordinator";
import { WorkerJobs } from "../../src/worker/jobs";
import { WorkerRepositories } from "../../src/worker/repositories";
import { WorkerStorage } from "../../src/worker/storage";
import { load } from "../config/run-access-fixture";
import type { MultiplexedStream } from "../../src/worker/multiplexer";
import { fakePodman } from "./fake-podman";
import { shortTemporaryDirectory } from "./short-temporary-directory";
import { WORKER_FACTS, workerWorld } from "./worker-world";

const registry = createTaskRegistry();

export const BRANCH = "conveyor/1-r1-change";
const PROBE = /^conveyor-script-(?:script|agent)check-/;
/** An agent environment's check runs through an agent run's launch: its container is the agent's, in a pod named for the check. */
const AGENT_PROBE_POD = /^conveyor-pod-agentcheck-/;
export const OK = `printf '{"outcome":"success","summary":"ok"}'`;

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

export interface RemoteWorldOptions {
  root?: Record<string, unknown>;
  agents?: NonNullable<Parameters<typeof load>[0]>["agents"];
  /** Without it, the harnesses the worker says it has. */
  harnesses?: Record<string, string>;
  /** The executable each harness has on the worker (a path or a name on its PATH); without it, the harnesses' own names. */
  executables?: Record<string, string>;
  agentEgress?: Record<string, unknown>;
  /** More keys of the repository's configuration, such as `requires`. */
  extra?: Record<string, unknown>;
  /** The services the repository declares, by name; a function is given the folder the step's scripts report in. */
  services?: Record<string, unknown> | ((folders: { seen: string }) => Record<string, unknown>);
  /** The `settings` of the implementation stage. */
  stage?: Record<string, unknown>;
  connection?: Partial<Pick<WorkerCoordinatorOptions, "heartbeatMs" | "leaseMs" | "machines" | "visibility" | "promotion" | "avoids">>;
  noWorkspace?: boolean;
  noWorker?: boolean;
  /** Makes the worker's folder as deep as a long home would. */
  deepWorker?: boolean;
  /** Sees, without taking any of it from the worker's own consumer, the bytes of each stream the coordinator opens to the worker. */
  onStream?: (label: string, bytes: Promise<Buffer>) => void;
  /** The labels of the streams that the worker does not know and resets, as a worker of an earlier release does. */
  unsupported?: string[];
  /** The real `podman` on PATH runs the containers (the image names must then be one it holds), where otherwise a fake of it does. `podman` of the world only reads it. */
  realEngine?: boolean;
}

/**
 * What the real engine holds of the world's containers and pods, in the shape of the fake's own readings. Its `podman` is
 * first on PATH as a thin wrapper that records each call's arguments and runs the real one, so that the starts are counted.
 */
async function realPodman(directory: string, cleanups: (() => unknown)[]) {
  const real = Bun.which("podman");
  if (!real) throw new Error("podman is not installed");
  const bin = path.join(directory, "real-bin");
  const log = path.join(directory, "real-calls.log");
  await mkdir(bin, { recursive: true });
  await writeFile(log, "");
  await writeFile(path.join(bin, "podman"), `#!/bin/sh\nprintf '%s\\0' "$@" >> ${log}; printf -- '--END--\\0' >> ${log}\nexec ${real} "$@"\n`, { mode: 0o755 });
  const path_ = process.env.PATH;
  process.env.PATH = `${bin}:${path_}`;
  cleanups.push(() => { process.env.PATH = path_; });
  const names = async (args: string[]) => {
    const listed = Bun.spawn([real, ...args], { stdout: "pipe", stderr: "ignore" });
    return (await new Response(listed.stdout).text()).split("\n").map((line) => line.trim()).filter(Boolean).sort();
  };
  return {
    containers: () => names(["ps", "--all", "--format", "{{.Names}}", "--filter", "name=conveyor-"]),
    pods: () => names(["pod", "ps", "--format", "{{.Name}}", "--filter", "name=conveyor-"]),
    calls: async () => (await Bun.file(log).text()).split("\0--END--\0").filter(Boolean).map((call) => call.split("\0").filter((_, at, all) => at < all.length - 1 || all[at] !== "")),
  };
}

/** The stream, with its incoming bytes also handed to a watcher. */
function observed(stream: MultiplexedStream, watch: (label: string, bytes: Promise<Buffer>) => void): MultiplexedStream {
  const [mine, theirs] = stream.readable.tee();
  watch(stream.label, new Response(theirs).arrayBuffer().then((bytes) => Buffer.from(bytes), () => Buffer.alloc(0)));
  return { label: stream.label, readable: mine, write: (bytes) => stream.write(bytes), end: () => stream.end(), reset: () => stream.reset() };
}

/** An item's worktree, the service's side of a script step, and a worker over a connection that can be cut. */
export async function remoteWorld(cleanups: (() => unknown)[], options: RemoteWorldOptions = {}) {
  const base = await shortTemporaryDirectory("cv-rem-", { visibleInSandbox: true, socketPath: "worker/runs/000000000000/net/service-65535.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  // A real engine has none of the fake's settings; a test that uses them has no business with a real one.
  const podman = (options.realEngine ? await realPodman(path.join(base, "podman"), cleanups) : await fakePodman(path.join(base, "podman"))) as Awaited<ReturnType<typeof fakePodman>>;
  const [repository, workspace, scripts, seen] = ["repo", "ws", "scripts", "seen"].map((name) => path.join(base, name)) as [string, string, string, string];
  await Promise.all([repository, scripts, seen].map((directory) => mkdir(directory)));
  git(repository, "init", "-q", "-b", "main");
  await mkdir(path.join(repository, "tools"));
  await writeFile(path.join(repository, "tools/check.sh"), `cat > /dev/null; ${OK}\n`);
  await writeFile(path.join(repository, ".gitignore"), "ignored.sh\n");
  await writeFile(path.join(repository, "kept.txt"), "kept\n");
  git(repository, "add", "-A");
  git(repository, "commit", "-qm", "initial");
  git(repository, "worktree", "add", "-q", "-b", BRANCH, workspace);
  const state = path.join(base, "state");
  const config = await load({
    repositories: { repo: { extra: { ...options.extra, ...(options.agentEgress ? { agentEgress: options.agentEgress } : {}), ...(options.services ? { services: typeof options.services === "function" ? options.services({ seen }) : options.services } : {}) } } },
    ...(options.stage ? { stages: { implementation: options.stage } } : {}),
    ...(options.agents ? { agents: options.agents } : {}),
    root: {
      artifacts: `${state}/artifacts`, database: `${state}/db.sqlite`, logs: `${state}/logs`, workspaces: `${state}/workspaces`,
      interruptGrace: "2s", image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" }, ...options.root,
    },
  });
  const connection = await workerWorld(cleanups, options.connection);
  config.workers = { listen: "127.0.0.1:0", url: connection.url, heartbeatMs: 25, leaseMs: 60_000, machines: {} };
  const deep = 95 - path.join(base, "worker//runs/000000000000/net/data.sock").length;
  const folder = path.join(base, "worker", options.deepWorker ? "d".repeat(deep) : "");
  /** A worker process, as `conveyor worker` sets it up. */
  const startWorker = async (identity: Awaited<ReturnType<typeof joinCoordinator>>, work = folder, harnesses = options.harnesses) => {
    const repositories = await WorkerRepositories.open(work);
    const jobs = await WorkerJobs.open({
      root: path.join(work, "runs"), repositories, storage: await WorkerStorage.open(work), backend: localBackend, owner: identity.workerId, user: { uid: process.getuid!() || 1000, gid: process.getgid!() || 1000 },
      leases: { hold: (lease, stop) => client.hold(lease, stop), open: (label, signal) => client.open(label, signal) }, harnesses: { ...Object.fromEntries(PLUGINS.flatMap((plugin) => (plugin.role === "harness" && plugin.executable ? [[plugin.type, plugin.executable]] : []))), ...options.executables },
      launches: Object.fromEntries(PLUGINS.flatMap((plugin) => (plugin.role === "harness" && plugin.workerLaunch ? [[plugin.type, plugin.workerLaunch.bind(plugin)]] : []))),
    });
    const started = connection.start(identity, { facts: { ...WORKER_FACTS, ...(harnesses ? { harnesses } : {}), architecture: process.arch === "arm64" ? "arm64" : "x64", memory: 8 * 1024 ** 3, cpus: 4 }, onConnected: ({ repositories: configured }) => void repositories.keepOnly(configured), onStream: (stream) => (options.unsupported?.includes(stream.label) ? stream.reset() : void jobs.serve(options.onStream ? observed(stream, options.onStream) : stream)) });
    const client: WorkerClient = started.client;
    await started.connected();
    return started;
  };
  const identity = options.noWorker ? null : await joinCoordinator(connection.url, connection.enroll());
  const worker = identity ? await startWorker(identity) : null;
  let coordinator = connection.coordinator;
  /** What the coordinator itself starts: only `sandbox: false` steps may; a container, Bubblewrap or an agent here fails the test and is counted. */
  const startedHere: string[] = [];
  const here: typeof localBackend = {
    ...localBackend,
    async script(job) {
      if (job.confinement === "host") return localBackend.script(job);
      startedHere.push(`script ${job.confinement}`);
      throw new Error(`a ${job.confinement} script step started on the coordinator`);
    },
    async agent() {
      startedHere.push("agent");
      throw new Error("an agent run started on the coordinator");
    },
  };
  const execution = placedBackend(here, () => coordinator);
  const run = (body: string | { path: string }, step: { resumed?: boolean; recovery?: string; signal?: AbortSignal; key?: string; step?: Record<string, unknown>; settings?: Record<string, unknown> } = {}) => (async () => {
    const script = typeof body === "string" ? path.join(scripts, "job.sh") : body.path;
    if (typeof body === "string") await writeFile(script, `${body}\n`);
    return runTask(registry.require("script.run"), {
      context: { repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main", ciMode: "disabled", systemLabels: [] }, run: { stage: "implementation", attempt: 2, taskInstanceId: step.key ?? "check", feedback: "again" } } as never,
      deps: {
        store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), stepExecutions: () => connection.store.stepExecutions(), environmentChecks: () => connection.store.environmentChecks(), getActiveWorkspace: () => (options.noWorkspace ? null : { path: workspace, branch: BRANCH }) },
        config, repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" }, issueId: "i1", execution, ...(step.signal ? { signal: step.signal } : {}),
      } as never,
      config: { recovery: step.recovery ?? "replay-safe", script, interpreter: ["sh"], ...step.step, settings: { ...step.settings } },
      instance: { id: step.key ?? "check", stage: "implementation", idempotencyKey: "key-1", resumed: step.resumed ?? false },
    });
  })();
  const listing = async (directory: string) => (existsSync(directory) ? await readdir(directory) : []);
  return {
    ...connection, startedHere, base, seen, repository, workspace, scripts, podman, config, run, startWorker, execution, identity: identity!, worker: worker!,
    /** Another machine in place of the first one, which goes away: nothing on the first can help a later run. */
    replaceWorker: async () => {
      worker!.stop.abort();
      await worker!.ended.catch(() => undefined);
      await rm(folder, { recursive: true, force: true });
      const other = await joinCoordinator(connection.url, connection.enroll("other"));
      await startWorker(other, path.join(base, "second"));
      return other;
    },
    restartCoordinator: async () => { await coordinator.close(); coordinator = connection.coordinate(); },
    /** What the worker still has of any job. */
    leftovers: async () => ({ containers: await podman.containers(), pods: await podman.pods(), folders: [...(await listing(path.join(folder, "jobs"))), ...(await listing(path.join(folder, "runs")))], leases: connection.store.workers().activeLeases().length }),
    /** Where each step of item i1 ran and how it ended, the newest first. */
    executions: () => connection.store.stepExecutions().ofItem("i1"),
    /** The ones that ran on a worker. */
    onWorkers: () => connection.store.stepExecutions().ofItem("i1").filter(({ machine }) => machine?.kind === "worker"),
    /** The repositories whose commits the worker keeps. */
    cached: () => listing(path.join(folder, "repositories")),
    /** The containers of the jobs: an environment check's probe is not one. */
    runs: async () => (await podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-script-") && !PROBE.test(argument))),
    /** The containers of environment checks. */
    probes: async () => (await podman.calls()).filter((call) => call[0] === "run" && (call.some((argument) => PROBE.test(argument)) || (call.some((argument) => argument.startsWith("conveyor-agent-")) && call.some((argument) => AGENT_PROBE_POD.test(argument))))),
  };
}

/** A worker on which nothing of any job is left. */
export const NOTHING = { containers: [], pods: [], folders: [], leases: 0 };
