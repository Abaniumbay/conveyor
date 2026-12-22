// A scratch copy of an item's worktree with production code as it is at the merge base: the files to keep are at the
// change head, every other tracked file is at the merge base (files the change added are absent), and files Git ignores
// (installed dependencies, caches) are copied from the worktree. The worktree itself is only read, and Git runs without
// hooks or filter drivers. Files come out of Git's object store as stored, never through a filter or a line-ending rule.

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { restoreDirectoryAccess } from "../core/directory-access";
import { COMMIT_ID, transferGit, type TransferGit } from "./transfer";

export interface PrepareBaseCopyInput {
  /** The item's worktree; only read. */
  worktree: string;
  /** The change head commit. */
  headSha: string;
  /** The base branch as last fetched, for example `origin/main`. */
  baseRef: string;
  /** Repository-relative files that stay at their content at `headSha`; a path that is not in that commit is rejected. */
  keep: readonly string[];
}

export interface BaseCopy {
  folder: string;
  /** The merge base of `headSha` and `baseRef`. */
  mergeBase: string;
  /** Removes the copy; harmless when it is already gone. */
  release(): Promise<void>;
}

export class BaseCopyError extends Error {
  override readonly name = "BaseCopyError";
}

interface TreeEntry { mode: string; type: string; sha: string; path: string }

/** Where the copies of one worktree live: beside it, in the scratch folder the workspace cleanup already removes. */
const copiesFolder = (worktree: string) => path.join(`${path.resolve(worktree)}.tmp`, "base-copy");

async function removeFolder(folder: string): Promise<void> {
  try {
    await restoreDirectoryAccess(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await rm(folder, { recursive: true, force: true });
}

async function listTree(git: TransferGit, commit: string, paths: readonly string[] = []): Promise<TreeEntry[]> {
  const out = await git(["ls-tree", "-r", "-z", "--full-tree", commit, ...(paths.length > 0 ? ["--", ...paths] : [])]);
  return out.split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    const [mode = "", type = "", sha = ""] = line.slice(0, tab).split(" ");
    return { mode, type, sha, path: line.slice(tab + 1) };
  });
}

/** The stored bytes of blobs, in order. */
async function readBlobs(worktree: string, shas: readonly string[]): Promise<Buffer[]> {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))), GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" };
  const child = Bun.spawn(["git", "cat-file", "--batch"], { cwd: worktree, env, stdin: new TextEncoder().encode(shas.map((sha) => `${sha}\n`).join("")), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new BaseCopyError(`git cat-file failed: ${err.trim() || `exit ${code}`}`);
  const data = Buffer.from(out);
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const sha of shas) {
    const newline = data.indexOf(0x0a, offset);
    const [, type, size] = data.subarray(offset, newline).toString().split(" ");
    if (type !== "blob" || size === undefined) throw new BaseCopyError(`object ${sha} is not a blob`);
    blobs.push(data.subarray(newline + 1, newline + 1 + Number(size)));
    offset = newline + 1 + Number(size) + 1;
  }
  return blobs;
}

async function writeEntries(worktree: string, folder: string, entries: readonly TreeEntry[]): Promise<void> {
  const files = entries.filter((entry) => entry.type === "blob");
  for (let start = 0; start < files.length; start += 500) {
    const chunk = files.slice(start, start + 500);
    const blobs = await readBlobs(worktree, chunk.map((entry) => entry.sha));
    for (const [index, entry] of chunk.entries()) {
      const target = path.join(folder, entry.path);
      await mkdir(path.dirname(target), { recursive: true });
      await rm(target, { recursive: true, force: true });
      const content = blobs[index] as Buffer;
      if (entry.mode === "120000") await symlink(content.toString(), target);
      else {
        await writeFile(target, content);
        await chmod(target, entry.mode === "100755" ? 0o755 : 0o644);
      }
    }
  }
}

async function copyIgnored(worktree: string, git: TransferGit, folder: string): Promise<void> {
  const listed = await git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  for (const name of listed.split("\0").filter(Boolean)) {
    const relative = name.replace(/\/$/, "");
    if (relative === ".git" || relative.startsWith(".git/")) continue;
    const target = path.join(folder, relative);
    await mkdir(path.dirname(target), { recursive: true });
    // A real copy, reflinked where the filesystem allows: a write in the copy must never reach the worktree.
    for (const flags of [["-a", "--reflink=auto"], ["-a"]]) {
      const child = Bun.spawn(["cp", ...flags, "--", path.join(worktree, relative), target], { stdout: "ignore", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      if (code === 0) break;
      if (flags.length === 1) throw new BaseCopyError(`copying ${relative} failed: ${err.trim()}`);
      await rm(target, { recursive: true, force: true });
    }
  }
}

/**
 * Builds the copy. One copy per worktree at a time: copies a crash left behind are removed first. Rejects, leaving no
 * folder, when `headSha` or `baseRef` is not a commit or a `keep` path is not in the head commit.
 */
export async function prepareBaseCopy(input: PrepareBaseCopyInput): Promise<BaseCopy> {
  const { worktree, headSha, baseRef, keep } = input;
  if (!COMMIT_ID.test(headSha)) throw new BaseCopyError(`the head ${headSha} is not a full commit id`);
  for (const file of keep) {
    if (path.isAbsolute(file) || file.split("/").includes("..") || file === "") throw new BaseCopyError(`the keep path ${file} is not inside the repository`);
  }
  const git = await transferGit(worktree);
  const resolve = async (name: string, ref: string) => {
    try {
      return await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    } catch {
      throw new BaseCopyError(`${name} ${ref} is not a commit in the repository`);
    }
  };
  const head = await resolve("the head", headSha);
  const base = await resolve("the base", baseRef);
  let mergeBase: string;
  try {
    mergeBase = await git(["merge-base", head, base]);
  } catch {
    throw new BaseCopyError(`the head and ${baseRef} have no merge base`);
  }
  const kept = keep.length > 0 ? await listTree(git, head, keep) : [];
  for (const file of keep) {
    const prefix = `${file.replace(/\/$/, "")}/`;
    if (!kept.some((entry) => entry.path === file || entry.path.startsWith(prefix))) throw new BaseCopyError(`the keep path ${file} is not in commit ${head}`);
  }

  const parent = copiesFolder(worktree);
  await removeFolder(parent);
  await mkdir(parent, { recursive: true });
  const folder = await mkdtemp(path.join(parent, "copy-"));
  try {
    await copyIgnored(worktree, git, folder);
    await writeEntries(worktree, folder, await listTree(git, mergeBase));
    await writeEntries(worktree, folder, kept);
  } catch (error) {
    await removeFolder(folder).catch(() => undefined);
    throw error;
  }
  return { folder, mergeBase, release: () => removeFolder(folder) };
}
