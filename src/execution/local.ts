// The local execution backend: every job's process starts on this host, confined by Bubblewrap or in a container.

import { rm } from "node:fs/promises";

import { resolvePathEnvironment } from "../core/paths";
import { containerHarnessCommand, spawnContainerClient } from "../isolation/agent-container";
import { startRunNetwork, withBridgeSockets, type RunNetwork } from "../isolation/run-network";
import { agentFilesystemCommand, agentLaunchCommand, privateTmpCommand, reportsVanishedMask, verifyAgentWrapper, withoutGoneMasks, withoutVanishedMask } from "../isolation/sandbox";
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

/**
 * Starts a process. With `group` it leads its own process group, so stopping it reaches what it started.
 * A Bubblewrap launch that masks sockets is started again without a masked socket that vanished from the host
 * while its mounts were being made (another run released it); any other failure is passed on as it came.
 */
export function startProcess(launch: LocalLaunch, cwd: string, input: string, group: boolean): ExecutionProcess {
  const first = withoutGoneMasks(launch.argv);
  let child = spawnAttempt(first, launch, cwd, input, group);
  let stopped = false;
  const signal = (name: NodeJS.Signals): void => {
    stopped = true;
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
  const terminate = () => signal("SIGTERM");
  const kill = () => signal("SIGKILL");
  const separator = first.indexOf("--");
  const masked = first.some((word, index) => word === "--ro-bind" && first[index + 1] === "/dev/null" && (separator < 0 || index < separator));
  if (!masked) return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, terminate, kill };

  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let stderrController!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start: (controller) => { stdoutController = controller; } });
  const stderr = new ReadableStream<Uint8Array>({ start: (controller) => { stderrController = controller; } });
  const exited = (async (): Promise<number> => {
    let argv: readonly string[] = first;
    for (;;) {
      const attempt = child;
      let forwarded = false;
      let held: Uint8Array[] | undefined;
      await Promise.all([
        (async () => {
          for await (const chunk of attempt.stdout) {
            forwarded = true;
            stdoutController.enqueue(chunk);
          }
        })(),
        (async () => {
          for await (const chunk of attempt.stderr) {
            // Bubblewrap's report of a vanished mask comes before anything the command writes: hold it until the exit decides.
            if (held) held.push(chunk);
            else if (!forwarded && reportsVanishedMask(Buffer.from(chunk).toString("utf8"))) held = [chunk];
            else {
              forwarded = true;
              stderrController.enqueue(chunk);
            }
          }
        })(),
      ]);
      const code = await attempt.exited;
      if (held) {
        const retry = code !== 0 && !forwarded && !stopped ? withoutVanishedMask(argv, Buffer.concat(held).toString("utf8")) : undefined;
        if (retry) {
          argv = retry;
          child = spawnAttempt(argv, launch, cwd, input, group);
          continue;
        }
        for (const chunk of held) stderrController.enqueue(chunk);
      }
      return code;
    }
  })();
  const finish = (error?: unknown) => {
    for (const controller of [stdoutController, stderrController]) {
      if (error === undefined) controller.close();
      else controller.error(error);
    }
  };
  exited.then(() => finish(), finish);
  return { stdout, stderr, exited, terminate, kill };
}

/**
 * Sets up an agent run's confinement and network and builds its launch. Every harness goes through this one path;
 * what differs between them is in the job. Nothing is left running when it throws.
 */
export async function prepareAgentLaunch(job: AgentJob): Promise<LocalLaunch & { network: RunNetwork | null }> {
  const { filesystem, container } = job;
  if (!job.network) {
    if (container) throw new Error("a containerized agent run needs a network policy");
    const command = job.privateTmpOnly ? filesystem.command : agentLaunchCommand(filesystem);
    const { argv, environment } = await job.launch({ command, commandEnvironment: {} });
    if (job.privateTmpOnly) return { ...privateTmpCommand({ argv, env: environment }), network: null };
    const launch = agentFilesystemCommand({ ...filesystem, env: environment }, argv);
    return { argv: verifyAgentWrapper(launch, argv[0]), env: launch.env, network: null };
  }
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
    const command = container ? containerHarnessCommand(filesystem) : agentLaunchCommand(filesystem);
    const { argv, environment, files = [] } = await job.launch({ command, commandEnvironment: network.commandEnvironment, relay: network.relay });
    launchFiles = files;
    // The launch files are bound read-only over the writable artifacts mount, so the agent cannot rewrite them.
    const mounted = withBridgeSockets(files.length > 0 ? { ...filesystem, readable: [...(filesystem.readable ?? []), ...files] } : filesystem, job.network);
    const launch = network.wrap(environment, () => argv, mounted);
    // A container launch has no Bubblewrap to verify; its engine reports a container that cannot start.
    return { argv: container ? launch.argv : verifyAgentWrapper(launch, argv[0]), env: launch.env, network };
  } catch (error) {
    await network.close().catch(() => undefined);
    throw error;
  }
}

async function prepareAgent(job: AgentJob): Promise<PreparedExecution> {
  const { network, ...launch } = await prepareAgentLaunch(job);
  const close = async () => { await network?.close(); };
  return {
    container: network?.container,
    ...(network?.execute ? { execute: network.execute } : {}),
    close,
    start(input) {
      const started = spawnContainerClient(job.container, () => startProcess(launch, job.container ? job.directory : job.filesystem.workspace, input, job.stopDescendants === true));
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
  const launch = await startScriptConfinement(job);
  return {
    container: launch.container,
    // The engine client's working directory is never the worktree: what the engine's monitor writes there (an empty `oom` file) would end up in the item's code.
    start: (input) => startProcess({ argv: launch.argv, env: resolvePathEnvironment(launch.env) }, job.confinement === "container" ? job.directories.directory : job.folder, input, true),
    close: launch.close,
  };
}

/** Runs every job on the service's own host. */
export const localBackend: ExecutionBackend = { agent: prepareAgent, script: prepareScript };
