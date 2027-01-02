import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

import { resolveFilesystemPath } from "../core/paths";

/** Repository-level read-only SDK and toolchain directories an agent run may see. */
export const agentToolchainPathsSchema = z
  .object({
    paths: z
      .array(z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path"))
      .min(1),
  })
  .strict();

export type AgentToolchainPathsConfig = z.output<typeof agentToolchainPathsSchema>;

/** The service's own state which a toolchain path must never expose. */
export interface ProtectedLocationInput {
  /** The Conveyor home, when known. */
  home?: string | undefined;
  root: string;
  settings: { database: string; logs: string; workspaces: string; artifacts: string };
  repositories: Record<string, { folder: string }>;
  runners: Record<string, object>;
}

/** Directories under the service user's home which hold credentials or agent state. */
const CREDENTIAL_ROOTS = [
  ".ssh", ".aws", ".gnupg", ".config", ".claude", ".claude.json", ".codex", ".pi", ".conveyor", ".docker", ".kube",
  ".netrc", ".npmrc", ".git-credentials", ".local/share", ".azure", ".gcloud",
];

export function protectedServiceLocations(input: ProtectedLocationInput): string[] {
  const home = process.env.CONVEYOR_HOME ?? path.join(homedir(), ".conveyor");
  const serviceHome = homedir();
  const locations = [
    input.home ?? home,
    home,
    input.root,
    path.dirname(input.settings.database),
    input.settings.logs,
    input.settings.workspaces,
    input.settings.artifacts,
    ...Object.values(input.repositories).map((repository) => repository.folder),
    ...Object.values(input.runners).flatMap((runner) => ("configDir" in runner && typeof runner.configDir === "string" ? [runner.configDir] : [])),
    ...CREDENTIAL_ROOTS.map((name) => path.join(serviceHome, name)),
    ...[process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR, process.env.PI_CODING_AGENT_DIR].filter((value): value is string => Boolean(value)),
  ];
  return [...new Set(locations.map((location) => resolveFilesystemPath(location)))];
}

/** Whether one path equals, contains or lies inside the other. */
export function overlaps(left: string, right: string): boolean {
  const within = (child: string, parent: string) => child === parent || parent === "/" || child.startsWith(`${parent}/`);
  return within(left, right) || within(right, left);
}

/**
 * Resolves symbolic links and returns the real directories to mount read-only. A path that equals,
 * lies inside, or is an ancestor of a protected location is refused, since mounting it would
 * expose that location.
 */
export function resolveToolchainPaths(paths: readonly string[], protectedLocations: readonly string[], label = "agentToolchainPaths"): string[] {
  const resolved: string[] = [];
  for (const declared of paths) {
    if (!path.isAbsolute(declared)) throw new Error(`${label} entry "${declared}" must be an absolute path`);
    const real = resolveFilesystemPath(declared);
    const clash = protectedLocations.find((location) => overlaps(real, location));
    if (clash) {
      const via = real === path.resolve(declared) ? "" : ` (resolves to ${real})`;
      throw new Error(`${label} entry "${declared}"${via} would expose the protected service location ${clash}`);
    }
    if (existsSync(real) && !statSync(real).isDirectory()) {
      throw new Error(`${label} entry "${declared}" is not a directory`);
    }
    resolved.push(real);
  }
  return [...new Set(resolved)];
}

/** The canonical path of a toolchain path that can be mounted read-only beside the run's own material; throws the launch's refusal otherwise. */
export function checkToolchainPath(declared: string, runMaterial: readonly string[]): string {
  const source = resolveFilesystemPath(declared);
  if (!path.isAbsolute(declared) || !existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(`agent toolchain path cannot be mounted: ${declared}`);
  }
  if (source === "/" || source === "/usr" || source.startsWith("/usr/")) {
    throw new Error(`agent toolchain path cannot be mounted: ${declared}`);
  }
  const overlap = runMaterial.find((run) => run === source || run.startsWith(`${source}/`) || source.startsWith(`${run}/`));
  if (overlap) throw new Error(`agent toolchain path ${declared} overlaps run path ${overlap}`);
  return source;
}

/**
 * The installation root of a standalone agent release, when the resolved executable is
 * `<root>/bin/<name>` and `<root>/<manifest>` is a regular file. Some installers keep one release per
 * directory and the harness finds helpers and resources relative to its own resolved path, so those
 * siblings must exist. The harness plugin names its manifest (`releaseManifest`); the root itself is
 * recognised by that file, so it needs no configuration, and a plain single-file executable (no
 * manifest) keeps mounting only itself. Only this root is mounted, read-only: never the harness's
 * home, which holds credentials, nor other releases.
 */
export function standaloneRelease(executable: string, manifest: string): string | undefined {
  const resolved = resolveFilesystemPath(executable);
  const binDirectory = path.dirname(resolved);
  if (path.basename(binDirectory) !== "bin") return undefined;
  const root = path.dirname(binDirectory);
  if (root === "/" || root === "/usr" || root.startsWith("/usr/")) return undefined;
  try {
    return statSync(path.join(root, manifest)).isFile() ? root : undefined;
  } catch {
    return undefined;
  }
}

export function linkedGitPaths(workspace: string): { directories: string[]; files: string[]; commonDir?: string } {
  const dotGit = path.join(workspace, ".git");
  const none = { directories: [], files: [] };
  try {
    if (!statSync(dotGit).isFile()) return none;
    const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    if (!match?.[1]) return none;
    const gitDir = resolveFilesystemPath(path.resolve(workspace, match[1]));
    const common = path.join(gitDir, "commondir");
    const commonDir = existsSync(common)
      ? resolveFilesystemPath(path.resolve(gitDir, readFileSync(common, "utf8").trim()))
      : gitDir;
    const inCommon = (names: string[]) => names.map((name) => path.join(commonDir, name)).filter(existsSync);
    return {
      directories: [gitDir, ...inCommon(["objects", "refs", "logs"])],
      files: inCommon(["packed-refs", "config", "info/exclude"]),
      commonDir,
    };
  } catch {
    // A non-Git workspace has no administrative paths to expose.
    return none;
  }
}

/**
 * For a script step: the working folder's `.git`, when it is a file, must name this worktree's own metadata,
 * `<repository>/worktrees/<name>`, which points back at that `.git` file and whose `commondir` is that repository.
 * Otherwise a changed file could expose another host folder. Throws a setup failure; a folder whose `.git` is a
 * directory, or that has none, is not a linked worktree and passes.
 */
export function assertOwnGitMetadata(workspace: string): void {
  const dotGit = path.join(workspace, ".git");
  let isFile = false;
  try {
    isFile = statSync(dotGit).isFile();
  } catch {
    return;
  }
  if (!isFile) return;
  const refuse = (why: string): never => {
    throw new Error(`the worktree's Git metadata is not its own (${why}): ${dotGit}`);
  };
  const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, "utf8"));
  if (!match?.[1]) return refuse("its .git file names no git dir");
  try {
    const gitDir = resolveFilesystemPath(path.resolve(workspace, match[1]));
    const repository = path.dirname(path.dirname(gitDir));
    if (path.basename(path.dirname(gitDir)) !== "worktrees") return refuse("the git dir is not a linked worktree's");
    const back = path.resolve(gitDir, readFileSync(path.join(gitDir, "gitdir"), "utf8").trim());
    if (resolveFilesystemPath(back) !== resolveFilesystemPath(dotGit)) return refuse("the git dir does not point back at this folder");
    const common = path.join(gitDir, "commondir");
    if (existsSync(common) && resolveFilesystemPath(path.resolve(gitDir, readFileSync(common, "utf8").trim())) !== repository) {
      return refuse("its commondir names another repository");
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("the worktree's Git metadata")) throw error;
    return refuse("it cannot be read");
  }
}
