// A digest of what a working folder holds, for deciding whether anything a step could read has changed. Git runs
// without hooks or filter drivers (`transferGit`), and only digests leave this module: no file content is kept, and
// nothing is written to the repository (not even its object database), so a file that is later deleted leaves no copy.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { transferGit, type TransferGit } from "./transfer";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** A commit that `ref` names, or null when there is no such ref. */
async function commitOf(git: TransferGit, ref: string): Promise<string | null> {
  return (await git.ask(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) ? git(["rev-parse", "--verify", `${ref}^{commit}`]) : null;
}

/**
 * The merge base of HEAD with the base branch as last fetched (else the local one); "none" only when the two have no commit
 * in common. Throws when the branch cannot be resolved: the comparison is then unknown, not empty.
 */
async function mergeBaseOf(git: TransferGit, baseBranch: string): Promise<string> {
  const base = await commitOf(git, `refs/remotes/origin/${baseBranch}`) ?? await commitOf(git, `refs/heads/${baseBranch}`);
  if (base === null) throw new Error(`the base branch ${baseBranch} does not resolve to a commit`);
  try {
    return await git(["merge-base", "HEAD", base]);
  } catch (error) {
    // Exit 1 without a message: the commits have nothing in common. Anything else is a failure.
    if (error instanceof Error && /exit 1$/.test(error.message)) return "none";
    throw error;
  }
}

/** What one working file is, as the bytes a step reads: its kind, whether it is executable, and a digest of its content. */
async function fileState(file: string): Promise<string> {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
  if (info.isSymbolicLink()) return `link:${digest(await readlink(file))}`;
  // A directory (an untracked nested repository) or a device is listed as one entry whose files are not read here.
  if (!info.isFile()) throw new Error(`${file} is neither a file nor a link, so what it holds is not part of the state`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return `file:${(info.mode & 0o111) !== 0 ? "x" : "-"}:${hash.digest("hex")}`;
}

/**
 * One digest of the commit HEAD names, the index, every working file that is tracked or not ignored (the bytes on disk,
 * deletions and additions included) and the merge base with the base branch. Throws when the folder is not a Git worktree,
 * Git fails or the base branch is unknown.
 */
export async function workingState(folder: string, baseBranch: string): Promise<string> {
  const git = await transferGit(folder);
  // A folder inside another repository is not a worktree of its own: what it holds would be read through the parent.
  if (await realpath(await git(["rev-parse", "--show-toplevel"])) !== await realpath(folder)) throw new Error(`${folder} is not the top of a Git worktree`);
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
  const index = await git(["ls-files", "--stage", "-z"]);
  // A checked-out submodule is one entry whose files this digest does not read: what a step reads there cannot be proved unchanged.
  if (index.split("\0").some((entry) => entry.startsWith("160000 "))) throw new Error(`${folder} holds a submodule, whose files are not part of the state`);
  // Tracked paths (a deleted one is listed too) and untracked ones that are not ignored; the working files are read as they
  // are on disk, so what a text or line-ending attribute would normalise in Git's own trees still counts.
  const paths = [...new Set((await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean))].sort();
  // Git's output is decoded as text: a name that is not valid UTF-8 comes back changed and could not be read as the file it names.
  if (paths.some((name) => name.includes("\uFFFD"))) throw new Error(`${folder} holds a file whose name is not valid UTF-8`);
  const files: string[] = [];
  for (const name of paths) files.push(`${name}\0${await fileState(path.join(folder, name))}`);
  return digest(JSON.stringify({ head, index: digest(index), files: digest(files.join("\n")), mergeBase: await mergeBaseOf(git, baseBranch) }));
}
