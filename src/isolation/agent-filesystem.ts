import { existsSync } from "node:fs";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";

export interface SandboxedCommand {
  argv: string[];
  env: Record<string, string>;
  /** Proxy environment for commands the wrapped process runs (data-plane proxy). */
  dataEnv: Record<string, string>;
}

/** What an agent's container may see: the harness's executable, the run's folders and its declared grants. */
/** The file that marks a standalone Codex release (its installer keeps one release per directory). */
export const CODEX_RELEASE_MANIFEST = "codex-package.json";

export interface AgentFilesystemOptions {
  command: string;
  env: Record<string, string>;
  workspace: string;
  artifacts: string;
  home: string;
  scratch: string;
  /** Plan only to validate: the workspace and the private directories need not exist yet. */
  unprepared?: boolean;
  /** Whether Git's worktree metadata and shared object paths need local write access. */
  writableGit?: boolean;
  writable?: readonly string[];
  readable?: readonly string[];
  /**
   * Folders of the working folder (relative paths) the run may write even where the working folder is
   * read-only: nothing else of it becomes writable. They are created if absent and checked first (see
   * `writableFolderMounts`).
   */
  writableFolders?: readonly string[];
  /** The host directory behind a writable folder, by the folder, where it is not the folder itself (a worker's job directory). */
  writableFolderSources?: Readonly<Record<string, string>>;
  /** Existing files inside a mounted path that the agent sees as empty (a credential file in a writable directory). */
  hidden?: readonly string[];
  runtime?: readonly string[];
  /**
   * Repository-declared SDK and toolchain directories, mounted read-only. Unlike `readable`, one that
   * is missing or overlaps run material fails the plan, so no agent command starts without it.
   */
  toolchain?: readonly string[];
  /**
   * The manifest file name that marks the harness's standalone release layout (see
   * `standaloneRelease`); absent: the executable is always mounted on its own.
   */
  releaseManifest?: string;
  /** The directory the command starts in (one of the mounted paths); absent: the launching process's. */
  workingDirectory?: string;
  /** Only a container launch mounts it, read-write: the directory in the run's artifacts where the harness writes its result. */
  resultDirectory?: string;
}

/**
 * The path to launch an agent by inside its confined filesystem. The plan mounts only the fully
 * resolved file, at its real path, so neither the `PATH` entry nor the intermediate symlinks of an
 * installer layout (`~/.local/bin/claude` -> `.../versions/<version>`) exist in the container. The
 * resolved path is launched instead of mounting the file under the symlink's name: the kernel reports
 * a running program's resolved path (`/proc/self/exe`) either way, so an agent that looks for files
 * relative to its own path sees the same real path as outside, and no directory holding the symlink
 * or the installation has to be exposed.
 */
export function agentLaunchCommand(options: Pick<AgentFilesystemOptions, "command" | "env">): string {
  const executable = resolveCommand(options.command, options.env);
  if (!executable) throw new Error(`cannot confine a command that is not installed: ${options.command} (searched PATH: ${options.env.PATH ?? "unset"}). Install it, or set the runner's command to an installed executable or an absolute path.`);
  return executable;
}

function resolveCommand(command: string, env: Record<string, string>): string | undefined {
  const executable = path.isAbsolute(command) ? resolveFilesystemPath(command) : findOnPath(command, env.PATH);
  return executable && existsSync(executable) ? executable : undefined;
}

function findOnPath(command: string, pathValue: string | undefined): string | undefined {
  if (path.isAbsolute(command)) return resolveFilesystemPath(command);
  for (const directory of (pathValue ?? process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, command);
    if (existsSync(candidate)) return resolveFilesystemPath(candidate);
  }
  return undefined;
}
