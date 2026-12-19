// The container launch of an agent run (#859). An agent run whose effective image is set starts its harness in a
// container from that image instead of in Bubblewrap. It reuses the run network's forwarding endpoints (data-plane
// and control-plane proxy, credential relay, MCP route, declared local services), which stay on the host as Unix
// sockets; a holder container (container-holder.ts) turns them into the same loopback ports Bubblewrap's bridge
// gives, and the harness container joins the holder's network namespace. It never joins the host network.
//
// How the harness is available: the harness executable (with its standalone release directory when that layout
// applies), the Conveyor MCP command and each configured MCP server command are mounted read-only from the host at
// their resolved paths, as explicit grants. The image supplies the libraries they need; a mismatch is an
// infrastructure error. The service's own state is never mounted to do this.

import { randomBytes } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ImageSettings } from "../config/image-settings";
import { resolveFilesystemPath } from "../core/paths";
import { sourceCheckoutRuntime } from "../self";
import { startHolder } from "./container-holder";
import { assertDockerIdentityMapped, assertServiceUser, CONTAINER_WORKSPACE, removeContainer, renderContainerArgv, renderEnvironmentFile, withoutInheritedProxies, type ContainerLaunchSpec, type ContainerMount } from "./container-launch";
import { hostPlatform, prepareImage, type ContainerEngine } from "./image-preparation";
import { agentLaunchCommand, checkToolchainPath, standaloneRelease, type AgentFilesystemOptions, type SandboxedCommand } from "./sandbox";
import { overlaps } from "./toolchain-paths";

/** How long the holder container may take to start listening (the engine starts a container, which can be slow). */
const DEFAULT_READY_MS = 60_000;

/** The container an agent run's harness starts in, resolved from the configuration by the agent task. */
export interface AgentContainer {
  engine: ContainerEngine;
  /** The engine's OCI runtime (`--runtime`); absent leaves the engine's default. */
  ociRuntime?: string | undefined;
  image: ImageSettings;
  /** Bounds each engine call that stops or removes a container. */
  graceMs: number;
  /** Bounds the wait for the holder to listen (default 60s). */
  readyTimeoutMs?: number | undefined;
  /** Service state no mount may expose: the database, logs, artifacts and workspaces roots, the configuration folder and the Conveyor home. */
  stateLocations: readonly string[];
  /** Ends the preparation when the run is interrupted. */
  signal?: AbortSignal | undefined;
}

/**
 * A containerized run that cannot be set up or started: the image, the engine, the run network, or a harness, MCP
 * server or relay that is not reachable inside the container. It is an infrastructure error (retried under
 * `settings.retries`) and never falls back to Bubblewrap or the host.
 */
export class ContainerSetupError extends Error {
  override readonly name = "ContainerSetupError";
}

function setup(error: unknown, prefix = ""): ContainerSetupError {
  if (error instanceof ContainerSetupError) return error;
  return new ContainerSetupError(`${prefix}${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

/** The engine's exit codes for a container that could not be created (125) or whose command could not be invoked (126, 127). */
const ENGINE_FAILURES = [125, 126, 127];

/**
 * The infrastructure error for a harness that exited as the engine does when the container could not start
 * (nothing on stdout), as a library mismatch gives; a harness that ran and failed has output and keeps its own failure.
 */
export function containerStartFailure(container: { engine: string }, exitCode: number | null, stdout: string, stderr: string): ContainerSetupError | undefined {
  if (exitCode === null || !ENGINE_FAILURES.includes(exitCode) || stdout.trim() !== "") return undefined;
  const detail = stderr.trim().split("\n").slice(-5).join(" ");
  return new ContainerSetupError(`the ${container.engine} container for the harness could not start (exit ${exitCode})${detail ? `: ${detail}` : ""}`);
}

/** What a harness's run showed: how it ended, whether it printed anything (`output`), and its stderr. */
export interface HarnessOutcome {
  exitCode: number | null;
  timedOut: boolean;
  interrupted: boolean;
  /** Anything the harness wrote to stdout, valid or not. */
  output: unknown;
  stderr: string;
}

/**
 * Throws the infrastructure error (through `decorate`, which a runner uses to attach its cleanup error) when the run
 * was containerized and the container could not start; a run that was stopped, or that ran and failed, is untouched.
 */
export function assertContainerStarted(container: { engine: string } | undefined, outcome: HarnessOutcome, decorate: (error: ContainerSetupError) => Error): void {
  const stopped = outcome.timedOut || outcome.interrupted;
  const failure = container && !stopped ? containerStartFailure(container, outcome.exitCode, outcome.output ? "output" : "", outcome.stderr) : undefined;
  if (failure) throw decorate(failure);
}

/** The service state a mount must not expose, from the root configuration. */
export function serviceStateLocations(config: { root: string; settings: { database: string; logs: string; workspaces: string; artifacts: string } }): string[] {
  const home = process.env.CONVEYOR_HOME ?? path.join(homedir(), ".conveyor");
  return [...new Set([config.root, path.dirname(config.settings.database), config.settings.logs, config.settings.workspaces, config.settings.artifacts, home].map((location) => resolveFilesystemPath(location)))];
}

/** Whether a command that names a path (not just a program name) can be mounted: it exists and lies outside service state. */
export function checkMountableCommand(command: string, stateLocations: readonly string[]): string | undefined {
  if (!path.isAbsolute(command)) return undefined;
  if (!existsSync(command)) return `the command ${command} does not exist`;
  const real = resolveFilesystemPath(command);
  const clash = stateLocations.find((location) => overlaps(real, location));
  return clash ? `the command ${command} lies in the protected service location ${clash}` : undefined;
}

/** Fails the run before any container starts when a configured MCP server cannot be made available inside it. */
export function checkContainerMcpServers(servers: Record<string, { command: string }> | undefined, stateLocations: readonly string[]): void {
  for (const [name, server] of Object.entries(servers ?? {})) {
    const problem = checkMountableCommand(server.command, stateLocations);
    if (problem) throw new ContainerSetupError(`MCP server ${name} cannot be made available in the container: ${problem}`);
  }
}

export interface PreparedContainer {
  executable: string;
  /** The environment the engine client runs with. */
  env: Record<string, string>;
  user: { uid: number; gid: number };
  platform: string;
}

/** Everything that can fail before anything is started: the service user, the image, the engine. Throws {@link ContainerSetupError}. */
export async function prepareAgentContainer(container: AgentContainer): Promise<PreparedContainer> {
  try {
    const user = { uid: process.getuid!(), gid: process.getgid!() };
    assertServiceUser(user);
    await prepareImage({ engine: container.engine, ...container.image });
    const executable = Bun.which(container.engine, { PATH: process.env.PATH ?? "" });
    if (executable === null) throw new Error(`container engine ${container.engine} is not installed: install ${container.engine} and make it available on PATH`);
    // The engine client needs the service's own environment (daemon address, rootless runtime directory); the harness gets only its environment file.
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (container.engine === "docker") await assertDockerIdentityMapped(executable, env, container.graceMs);
    if (container.signal?.aborted) throw new Error("the run was interrupted before the container started");
    return { executable, env, user, platform: hostPlatform() };
  } catch (error) {
    throw setup(error);
  }
}

export interface AgentHolder {
  name: string;
  close(): Promise<void>;
}

/** Starts the holder for the run's forwarded ports. Throws {@link ContainerSetupError}; nothing is then left running. */
export async function startAgentHolder(options: {
  container: AgentContainer;
  prepared: PreparedContainer;
  directory: string;
  forwards: readonly { port: number; socket: string }[];
}): Promise<AgentHolder> {
  const { container, prepared } = options;
  const directory = resolveFilesystemPath(path.resolve(options.directory));
  const extraSockets = options.forwards.map((forward) => forward.socket).filter((socket) => !resolveFilesystemPath(socket).startsWith(`${directory}/`));
  try {
    const holder = await startHolder({
      directory,
      forwards: options.forwards,
      extraSockets,
      signal: container.signal,
      engine: {
        engine: container.engine, ociRuntime: container.ociRuntime, executable: prepared.executable, env: prepared.env,
        image: container.image.reference, platform: prepared.platform, user: prepared.user,
        timeoutMs: container.graceMs, readyTimeoutMs: container.readyTimeoutMs ?? DEFAULT_READY_MS,
      },
    });
    return { name: holder.name, close: () => holder.close().catch((error: unknown) => { throw setup(error); }) };
  } catch (error) {
    throw setup(error);
  }
}

/** The path as the container sees it: the working folder is `/workspace`. */
function mapper(folder: string): (value: string) => string {
  const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`${escaped}(?![\\w.-])`, "g");
  return (value) => value.replace(pattern, CONTAINER_WORKSPACE);
}

/** The harness executable to mount and start, by its resolved host path; throws when it is not installed. */
export function containerHarnessCommand(filesystem: Pick<AgentFilesystemOptions, "command" | "env">): string {
  try {
    return agentLaunchCommand(filesystem);
  } catch (error) {
    throw new ContainerSetupError(`the harness command cannot be made available in the container: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** The mounts of one run: the working folder, private home and scratch, the harness and the commands it starts, and the declared grants. */
function agentMounts(container: AgentContainer, filesystem: AgentFilesystemOptions, skip: ReadonlySet<string>): { mounts: ContainerMount[]; executable: string } {
  const folder = resolveFilesystemPath(filesystem.workspace);
  const home = resolveFilesystemPath(filesystem.home);
  const scratch = resolveFilesystemPath(filesystem.scratch);
  const artifacts = resolveFilesystemPath(filesystem.artifacts);
  const inside = (candidate: string, directory: string) => candidate === directory || candidate.startsWith(`${directory}/`);
  const mounts = new Map<string, ContainerMount>();
  const add = (source: string, target: string, readOnly: boolean) => {
    if (!mounts.has(target)) mounts.set(target, { source, target, readOnly });
  };
  // The run's own material (working folder, private home and scratch) may lie in service state; everything else may not.
  const guard = (label: string, real: string, own: readonly string[] = [folder, home, scratch]) => {
    if (own.some((material) => inside(real, material))) return;
    const clash = container.stateLocations.find((location) => overlaps(real, location));
    if (clash) throw new ContainerSetupError(`${label} ${real} would expose the protected service location ${clash}`);
  };

  const writable = new Set((filesystem.writable ?? []).filter(existsSync).map(resolveFilesystemPath));
  add(folder, CONTAINER_WORKSPACE, !writable.has(folder));
  add(home, home, false);
  add(scratch, scratch, false);
  const roots = [...writable].filter((root) => !inside(root, folder) && !inside(root, home) && !inside(root, scratch));
  for (const root of roots) {
    if (!statSync(root).isDirectory()) continue;
    guard("agent writable root", root);
    add(root, root, false);
  }

  if (filesystem.resultDirectory) {
    const real = resolveFilesystemPath(filesystem.resultDirectory);
    guard("the result directory", real, [folder, home, scratch, artifacts]);
    add(real, real, false);
  }

  const executable = containerHarnessCommand(filesystem);
  const program = (label: string, real: string) => {
    guard(label, real);
    add(real, real, true);
  };
  program(`the harness command ${filesystem.command}`, executable);
  const release = filesystem.releaseManifest ? standaloneRelease(executable, filesystem.releaseManifest) : undefined;
  if (release) program(`the release directory of the harness command ${filesystem.command}`, release);
  for (const runtime of filesystem.runtime ?? []) {
    // A bare command name is found by the image's own PATH.
    if (!path.isAbsolute(runtime)) continue;
    if (!existsSync(runtime)) throw new ContainerSetupError(`the command ${runtime} cannot be made available in the container: it does not exist`);
    program(`the command ${runtime}`, resolveFilesystemPath(runtime));
  }
  // A source install starts the run-scoped MCP server from the checkout's src and node_modules; a compiled build adds nothing.
  for (const source of sourceCheckoutRuntime()) if (existsSync(source)) add(resolveFilesystemPath(source), resolveFilesystemPath(source), true);

  const around = [folder, home, scratch, ...roots];
  for (const declared of filesystem.toolchain ?? []) {
    const real = checkToolchainPath(declared, around);
    add(real, real, true);
  }
  for (const readable of filesystem.readable ?? []) {
    const real = existsSync(readable) ? resolveFilesystemPath(readable) : undefined;
    // The forwarded sockets reach the holder, never the harness's container.
    if (!real || skip.has(real) || skip.has(path.resolve(readable))) continue;
    // A file the launch itself wrote into the run's own directory (the shell prefix) is the one readable path inside state.
    guard("agent readable path", real, [folder, home, scratch, artifacts]);
    add(real, real, true);
  }
  for (const hidden of filesystem.hidden ?? []) {
    const target = path.join(resolveFilesystemPath(path.dirname(hidden)), path.basename(hidden));
    if (existsSync(target)) add("/dev/null", target, true);
  }
  return { mounts: [...mounts.values()], executable };
}

export interface AgentContainerLaunch {
  /** The engine command that starts `argv` with `environment` in the harness's container. */
  command(options: { environment: Record<string, string>; argv: readonly string[]; filesystem: AgentFilesystemOptions }): SandboxedCommand;
  /** Stops and removes the harness's container; an already absent one is fine, a failed removal throws. */
  close(): Promise<void>;
}

/**
 * The container launch over a started holder. `command` is pure apart from the private environment file; the
 * container's name is registered so `close` can remove it however the engine client ended.
 */
export function agentContainerLaunch(options: {
  container: AgentContainer;
  prepared: PreparedContainer;
  holder: AgentHolder;
  /** The run's private network directory, where the environment file is written. */
  directory: string;
  /** Host sockets the harness's container must not mount. */
  forwarded: readonly string[];
}): AgentContainerLaunch {
  const { container, prepared, holder } = options;
  const skip = new Set(options.forwarded.flatMap((socket) => [path.resolve(socket), resolveFilesystemPath(socket)]));
  const environmentFile = path.join(path.resolve(options.directory), "harness-environment");
  let name: string | undefined;
  return {
    command({ environment, argv, filesystem }) {
      const { mounts } = agentMounts(container, filesystem, skip);
      const inContainer = mapper(resolveFilesystemPath(filesystem.workspace));
      const variables = withoutInheritedProxies(container.engine, Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, inContainer(value)])));
      name = `conveyor-agent-${randomBytes(6).toString("hex")}`;
      writeFileSync(environmentFile, renderEnvironmentFile(variables), { mode: 0o600 });
      const spec: ContainerLaunchSpec = {
        engine: container.engine,
        ociRuntime: container.ociRuntime,
        name,
        image: container.image.reference,
        platform: prepared.platform,
        workdir: CONTAINER_WORKSPACE,
        mounts,
        network: { mode: "container", name: holder.name },
        environment: variables,
        environmentFile,
        user: prepared.user,
        command: argv.map(inContainer),
      };
      return { argv: [prepared.executable, ...renderContainerArgv(spec)], env: prepared.env, dataEnv: {} };
    },
    async close() {
      try {
        if (name) await removeContainer(prepared.executable, name, prepared.env, container.graceMs);
      } catch (error) {
        throw setup(error);
      } finally {
        await rm(environmentFile, { force: true });
      }
    },
  };
}
