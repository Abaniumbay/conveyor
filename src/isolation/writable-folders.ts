// The folders of a worktree an MCP server may write in every run, also when the worktree is read-only (#929).
// A run mounts each of them read-write over the read-only working folder and nothing else of it. The folder
// is made to exist in the working folder first (an engine or Bubblewrap cannot create a mount point in a
// read-only mount), and it is checked at every run: a symbolic link or Git metadata is never granted.

import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";

/** One folder as a run mounts it: the folder named in the configuration, the host directory behind it and where it appears. */
export interface WritableFolderMount {
  /** The canonical path inside the working folder. */
  folder: string;
  /** The host directory whose contents the run sees there. */
  source: string;
  /** The folder's place in the working folder on this host (the mount point). */
  target: string;
}

/** The entry as a canonical path inside the worktree (no `./`, no trailing slash). */
export function canonicalWritableFolder(entry: string): string {
  return path.posix.normalize(entry.replaceAll("\\", "/")).replace(/\/+$/, "");
}

/** The git directories of a worktree, which no writable folder may be or reach. */
function gitDirectories(workspace: string): string[] {
  const found = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd: workspace, stdout: "pipe", stderr: "ignore" });
  if (found.exitCode !== 0) return [];
  return found.stdout.toString().split("\n").filter(Boolean).map((directory) => resolveFilesystemPath(directory));
}

const within = (candidate: string, directory: string) => candidate === directory || candidate.startsWith(`${directory}/`);

/** Why a symbolic link on the way to a writable folder is refused, by where it points. */
function linkReason(root: string, link: string): string {
  let real: string;
  try {
    real = realpathSync(link);
  } catch {
    return `follows a dangling symbolic link at ${path.relative(root, link)}`;
  }
  if (gitDirectories(root).some((directory) => within(real, directory))) return `follows a symbolic link into Git metadata (${real})`;
  if (!within(real, root)) return `follows a symbolic link to ${real}, outside the worktree`;
  return `follows a symbolic link at ${path.relative(root, link)}: name the folder itself`;
}

/**
 * Checks that the entry is an ordinary folder path inside the worktree: not Git metadata, and with no
 * symbolic link on its way (an existing one is refused, wherever it points). Throws a message naming `label`
 * and the entry. Creates nothing. Returns the canonical folder and its place in the worktree.
 */
export function checkWritableFolder(workspace: string, entry: string, label: string): { folder: string; target: string } {
  const folder = canonicalWritableFolder(entry);
  const root = resolveFilesystemPath(workspace);
  const refuse = (reason: string) => new Error(`${label}: writable folder ${entry} ${reason}`);
  if (folder === "" || folder === "." || folder === ".." || folder.startsWith("../") || path.isAbsolute(folder)) throw refuse("is not a folder inside the worktree");
  if (folder.split("/").includes(".git")) throw refuse("is Git metadata of the worktree, which a server may never write");
  let current = root;
  for (const segment of folder.split("/")) {
    const next = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    if (stat.isSymbolicLink()) throw refuse(linkReason(root, next));
    if (!stat.isDirectory()) throw refuse(`is not a directory (${path.relative(root, next)} is a file)`);
    current = next;
  }
  return { folder, target: path.join(root, folder) };
}

/** Whether Git tracks a file at or below the folder. */
function holdsTrackedFiles(workspace: string, folder: string): boolean {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", folder], { cwd: workspace, stdout: "pipe", stderr: "ignore" });
  return listed.exitCode === 0 && listed.stdout.length > 0;
}

/**
 * Prepares the folders of a run and returns how each is mounted, shallowest first. A folder is created in the
 * working folder (unless `unprepared`). It is backed by itself, by `sources` when the caller names a directory, or
 * by a private directory in `scratch` when it holds tracked files, so what a server writes can never change them.
 */
export function writableFolderMounts(options: {
  workspace: string;
  scratch: string;
  folders: readonly string[] | undefined;
  sources?: Readonly<Record<string, string>> | undefined;
  unprepared?: boolean | undefined;
}): WritableFolderMount[] {
  const checked = [...new Set((options.folders ?? []).map((entry) => checkWritableFolder(options.workspace, entry, "agent filesystem").folder))]
    .map((folder) => checkWritableFolder(options.workspace, folder, "agent filesystem"))
    .sort((a, b) => a.folder.split("/").length - b.folder.split("/").length);
  return checked.map(({ folder, target }) => {
    if (!options.unprepared) mkdirSync(target, { recursive: true });
    const named = options.sources?.[folder];
    let source = named ?? target;
    if (named === undefined && !options.unprepared && holdsTrackedFiles(options.workspace, folder)) {
      source = path.join(resolveFilesystemPath(options.scratch), "writable-folders", folder);
      mkdirSync(source, { recursive: true });
    }
    return { folder, source, target };
  });
}

const escapePattern = (value: string) => value.replace(/[\\*?[\]]/g, "\\$&");

/** The local git exclude patterns that keep the folders' contents out of the change: anchored at the worktree root. */
export function writableFolderExcludes(folders: readonly string[]): string[] {
  return [...new Set(folders.map((entry) => `/${escapePattern(canonicalWritableFolder(entry))}/`))];
}

/** `{ writableFolders }` for a spread into an option object, or nothing when there are no folders. */
export function writableFoldersOption(folders: readonly string[] | undefined): { writableFolders?: string[] } {
  return folders?.length ? { writableFolders: [...folders] } : {};
}

/** The Bubblewrap `--bind` arguments of a run's writable folders, given the plan's options. */
export function writableFolderBinds(options: Parameters<typeof writableFolderMounts>[0]): string[] {
  return writableFolderMounts(options).flatMap(({ source, target }) => (existsSync(source) && existsSync(target) ? ["--bind", source, target] : []));
}

/** The filesystem options of a worker's launch for the folders of its job and the job directories backing them. */
export function writableFolderLaunch(named: readonly { folder: string; source: string }[]): { writableFolders?: string[]; writableFolderSources?: Record<string, string> } {
  return named.length > 0 ? { writableFolders: named.map(({ folder }) => folder), writableFolderSources: Object.fromEntries(named.map(({ folder, source }) => [folder, source])) } : {};
}
