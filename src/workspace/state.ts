// A digest of what a working folder holds, for deciding whether anything a step could read has changed. Git runs
// without hooks or filter drivers (`transferGit`), and only digests leave this module: no file content is kept.

import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { indexCopy, transferGit, workingTree, type TransferGit } from "./transfer";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** A commit that `ref` names, or null when there is no such ref. */
async function commitOf(git: TransferGit, ref: string): Promise<string | null> {
  return (await git.ask(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) ? git(["rev-parse", "--verify", `${ref}^{commit}`]) : null;
}

/** The merge base of HEAD with the base branch as last fetched (else the local one); "none" when there is no branch or no common commit. */
async function mergeBaseOf(git: TransferGit, baseBranch: string): Promise<string> {
  const base = await commitOf(git, `refs/remotes/origin/${baseBranch}`) ?? await commitOf(git, `refs/heads/${baseBranch}`);
  if (base === null) return "none";
  try {
    return await git(["merge-base", "HEAD", base]);
  } catch (error) {
    // Exit 1 without a message: the commits have nothing in common. Anything else is a failure.
    if (error instanceof Error && /exit 1$/.test(error.message)) return "none";
    throw error;
  }
}

/**
 * One digest of the commit HEAD names, the index, every working file that is tracked or not ignored (by content, deletions and
 * additions included) and the merge base with the base branch. Throws when the folder is not a Git worktree or Git fails.
 */
export async function workingState(folder: string, baseBranch: string): Promise<string> {
  const git = await transferGit(folder);
  // A folder inside another repository is not a worktree of its own: what it holds would be read through the parent.
  if (await realpath(await git(["rev-parse", "--show-toplevel"])) !== await realpath(folder)) throw new Error(`${folder} is not the top of a Git worktree`);
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
  const scratch = await mkdtemp(path.join(tmpdir(), "conveyor-state-"));
  try {
    const index = await git(["ls-files", "--stage"]);
    const tree = await workingTree(git, (await indexCopy(git, scratch)).copy);
    return digest(JSON.stringify({ head, index: digest(index), tree, mergeBase: await mergeBaseOf(git, baseBranch) }));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
