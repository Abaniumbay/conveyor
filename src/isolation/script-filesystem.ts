import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import {
  agentFilesystemCommand,
  agentFilesystemPlan,
  agentLaunchCommand,
  type AgentFilesystemOptions,
  type AgentFilesystemPlan,
  type SandboxedCommand,
} from "./sandbox";
import { overlaps } from "./toolchain-paths";

/** What a native script step may see in its otherwise empty mount namespace. All paths are already resolved by the caller. */
export interface ScriptFilesystemOptions {
  /** The configured interpreter and its leading arguments; the first entry is an executable or a name on `env.PATH`. */
  interpreter: readonly string[];
  /** The exact script file; only this file is mounted, never its folder. */
  script: string;
  env: Record<string, string>;
  /** The active workspace; it wins over `repository` and is the working directory. */
  workspace?: string;
  /** The repository folder, the working directory when there is no workspace. */
  repository?: string;
  artifacts: string;
  home: string;
  scratch: string;
  writable?: readonly string[];
  readable?: readonly string[];
  /** Explicitly declared auxiliary files, mounted read-only as exact files. A missing one or a directory fails. */
  readableFiles?: readonly string[];
  toolchain?: readonly string[];
  runtime?: readonly string[];
  /**
   * Service state no mount may expose, compared by canonical path. A mount that equals, contains or lies
   * inside one fails setup. The working folder alone may contain protected files; they are masked. The caller
   * leaves the working folder itself out of this list.
   */
  protectedLocations?: readonly string[];
}

/** The filesystem plan plus the command line to run inside it. */
export interface ScriptFilesystemPlan extends AgentFilesystemPlan {
  /** The resolved interpreter, its arguments and the canonical script path. */
  argv: string[];
}

interface Prepared {
  agent: AgentFilesystemOptions;
  argv: string[];
}

function prepare(options: ScriptFilesystemOptions): Prepared {
  const locations = [...new Set((options.protectedLocations ?? []).map((location) => resolveFilesystemPath(location)))];
  const guard = (label: string, declared: string): string => {
    const real = resolveFilesystemPath(declared);
    const clash = locations.find((location) => overlaps(real, location));
    if (clash) {
      const via = real === path.resolve(declared) ? "" : ` (resolves to ${real})`;
      throw new Error(`script ${label} "${declared}"${via} would expose the protected service location ${clash}`);
    }
    return real;
  };

  const declaredFolder = options.workspace || options.repository;
  if (!declaredFolder) throw new Error("script filesystem confinement requires a workspace or repository folder as the working folder");
  const folder = resolveFilesystemPath(declaredFolder);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`script working folder does not exist: ${declaredFolder}`);
  // Protected files inside the working folder are masked; anything else that overlaps it is refused.
  const hidden: string[] = [];
  for (const location of locations) {
    if (!overlaps(folder, location)) continue;
    const maskable = location.startsWith(`${folder}/`) && existsSync(location) && statSync(location).isFile();
    if (!maskable) throw new Error(`script working folder "${declaredFolder}" would expose the protected service location ${location}`);
    hidden.push(location);
  }

  const file = (label: string, declared: string): string => {
    const real = guard(label, declared);
    if (!existsSync(real)) throw new Error(`script ${label} does not exist: ${declared}`);
    if (!statSync(real).isFile()) throw new Error(`script ${label} is not a regular file: ${declared}`);
    return real;
  };
  const script = file("file", options.script);
  const readableFiles = (options.readableFiles ?? []).map((declared) => file("declared file", declared));
  const writable = (options.writable ?? []).map((declared) => (resolveFilesystemPath(declared) === folder ? folder : guard("writable root", declared)));
  const readable = (options.readable ?? []).map((declared) => guard("readable path", declared));
  const toolchain = (options.toolchain ?? []).map((declared) => guard("toolchain path", declared));

  const [command, ...interpreterArguments] = options.interpreter;
  if (!command) throw new Error("script filesystem confinement requires an interpreter");
  const agent: AgentFilesystemOptions = {
    command,
    env: options.env,
    workspace: folder,
    artifacts: options.artifacts,
    home: options.home,
    scratch: options.scratch,
    writable,
    readable: [...readable, ...readableFiles, script],
    hidden,
    toolchain,
    workingDirectory: folder,
    ...(options.runtime ? { runtime: options.runtime } : {}),
  };
  return { agent, argv: [command, ...interpreterArguments, script] };
}

/**
 * The empty-root filesystem for a native script step: the agent plan with the script and declared files as
 * exact read-only mounts and every mount checked against the protected service locations first. Throws
 * before any process can start.
 */
export function scriptFilesystemPlan(options: ScriptFilesystemOptions): ScriptFilesystemPlan {
  const { agent, argv } = prepare(options);
  const plan = agentFilesystemPlan(agent);
  return { ...plan, argv: [agentLaunchCommand(agent), ...argv.slice(1)] };
}

/** The filesystem-only launch of a script; use `scriptFilesystemPlan` with `sandboxCommand` for an egress launch. */
export function scriptFilesystemCommand(options: ScriptFilesystemOptions, scriptArguments: readonly string[] = []): SandboxedCommand {
  const { agent, argv } = prepare(options);
  return agentFilesystemCommand(agent, [...argv, ...scriptArguments]);
}
