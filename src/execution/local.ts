// The local execution backend: every job's process starts on this host, in a container (a script with `sandbox: false` runs on the host on purpose).

import { rm } from "node:fs/promises";

import { ConfigError } from "../config/errors";
import { resolvePathEnvironment } from "../core/paths";
import { containerHarnessCommand, spawnContainerClient } from "../isolation/agent-container";
import { startRunNetwork, type RunNetwork } from "../isolation/run-network";
import { startScriptConfinement } from "../isolation/script-launch";
import type { AgentJob, ExecutionBackend, ExecutionProcess, PreparedExecution, ScriptJob } from "./types";

/** A process ready to start: its exact argv and environment. */
export interface LocalLaunch {
  argv: string[];
  env: Record<string, string>;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/** Spawns one attempt of a process with its input written. */
function spawnAttempt(argv: readonly string[], launch: LocalLaunch, cwd: string, input: string, group: boolean) {
  const child = Bun.spawn([...argv], { cwd, env: launch.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: group });
  try {
    child.stdin.write(input);
    child.stdin.end();
  } catch (error) {
    // A process that exits without reading its input has already finished; only a closed pipe is ignored.
    if (!isErrno(error, "EPIPE")) throw error;
  }
  return child;
}

/** Starts a process. With `group` it leads its own process group, so stopping it reaches what it started. */
export function startProcess(launch: LocalLaunch, cwd: string, input: string, group: boolean): ExecutionProcess {
  const child = spawnAttempt(launch.argv, launch, cwd, input, group);
  const signal = (name: NodeJS.Signals): void => {
    if (group) {
      try {
        process.kill(-child.pid, name);
        return;
      } catch (error) {
        if (!isErrno(error, "ESRCH")) throw error;
      }
    }
    if (child.exitCode !== null) return;
    try {
      child.kill(name);
    } catch (error) {
      if (!isErrno(error, "ESRCH")) throw error;
    }
  };
  return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, terminate: () => signal("SIGTERM"), kill: () => signal("SIGKILL") };
}

/** The refusal of a job that has no container: the run's image and engine come from the configuration, and nothing starts without them. */
function noContainer(what: string): ConfigError {
  return new ConfigError(`${what} has no container to run in: set settings.image and settings.containerRuntime (engine docker or podman) in the root settings; nothing runs on the host or in another sandbox`);
}

/**
 * Sets up an agent run's confinement and network and builds its launch. Every harness goes through this one path;
 * what differs between them is in the job. Nothing is left running when it throws.
 */
export async function prepareAgentLaunch(job: AgentJob): Promise<LocalLaunch & { network: RunNetwork }> {
  const { filesystem, container } = job;
  if (!container) throw noContainer("an agent run");
  if (!job.network) throw new Error("a containerized agent run needs a network policy");
  const started = await startRunNetwork({ directory: job.directory, policy: job.network, container, filesystem });
  let launchFiles: readonly string[] = [];
  const network: RunNetwork = {
    ...started,
    close: async () => {
      try {
        await started.close();
      } finally {
        await Promise.all(launchFiles.map((file) => rm(file, { force: true })));
      }
    },
  };
  try {
    const command = containerHarnessCommand(filesystem);
    const { argv, environment, files = [] } = await job.launch({ command, commandEnvironment: network.commandEnvironment, relay: network.relay });
    launchFiles = files;
    // The launch files are bound read-only over the writable artifacts mount, so the agent cannot rewrite them.
    const mounted = files.length > 0 ? { ...filesystem, readable: [...(filesystem.readable ?? []), ...files] } : filesystem;
    const launch = network.wrap(environment, () => argv, mounted);
    // The engine reports a container that cannot start.
    return { argv: launch.argv, env: launch.env, network };
  } catch (error) {
    await network.close().catch(() => undefined);
    throw error;
  }
}

async function prepareAgent(job: AgentJob): Promise<PreparedExecution> {
  const { network, ...launch } = await prepareAgentLaunch(job);
  const close = async () => { await network.close(); };
  return {
    container: network.container,
    execute: network.execute,
    close,
    start(input) {
      const started = spawnContainerClient(job.container, () => startProcess(launch, job.directory, input, job.stopDescendants === true));
      // Release the run's network whenever the process ends, even if the caller fails meanwhile; it reports a failed release where it closes the job.
      void started.exited.finally(close).catch(() => undefined);
      return started;
    },
  };
}

async function prepareScript(job: ScriptJob): Promise<PreparedExecution> {
  if (job.confinement === "host") {
    return {
      start: (input) => startProcess({ argv: [...job.command], env: job.environment }, job.workingDirectory, input, true),
      close: async () => undefined,
    };
  }
  // A job that is not a container job (the removed sandbox confinement) is refused before anything is created.
  if (job.confinement !== "container") throw noContainer("a sandboxed script");
  const launch = await startScriptConfinement(job);
  return {
    container: launch.container,
    // The engine client's working directory is never the worktree: what the engine's monitor writes there (an empty `oom` file) would end up in the item's code.
    start: (input) => startProcess({ argv: launch.argv, env: resolvePathEnvironment(launch.env) }, job.directories.directory, input, true),
    close: launch.close,
  };
}

/** Runs every job on the service's own host. */
export const localBackend: ExecutionBackend = { agent: prepareAgent, script: prepareScript };
