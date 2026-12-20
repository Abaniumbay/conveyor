// Code and uncommitted work as files that travel between the coordinator and a worker: a Git bundle with the commits the
// other side lacks, and the working files as one extra commit (the snapshot) that never enters a branch. Git runs here
// without hooks and without filter drivers, so nothing that came back from a worker is ever executed.

import { copyFile, lstat, rename, stat } from "node:fs/promises";
import path from "node:path";

/** What came back, or what should be sent, is not acceptable; the worktree was not changed. */
export class CodeTransferError extends Error {
  override readonly name = "CodeTransferError";
}

export const COMMIT_ID = /^[0-9a-f]{40}$/;
/** A job id names refs and folders. */
export const TRANSFER_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

export interface SentCode {
  branch: string;
  head: string;
  base: { branch: string; commit: string };
  /** A commit on top of `head` that holds the uncommitted files; null when there are none. */
  snapshot: string | null;
  /** The repository's local exclude patterns, so both sides ignore the same files. */
  excludes: string;
}

export interface ReturnedCode {
  head: string;
  snapshot: string | null;
}

interface GitResult { stdout: string; stderr: string; exitCode: number }
export interface TransferGit {
  /** Runs git and returns what it printed; throws when it fails. */
  (args: readonly string[], options?: { index?: string; input?: string }): Promise<string>;
  /** Whether git succeeded; for questions it answers with its exit code. */
  ask(args: readonly string[]): Promise<boolean>;
}

const IDENTITY = { GIT_AUTHOR_NAME: "Conveyor", GIT_AUTHOR_EMAIL: "conveyor@localhost", GIT_COMMITTER_NAME: "Conveyor", GIT_COMMITTER_EMAIL: "conveyor@localhost" };
const SAFE_SETTINGS: readonly (readonly [string, string])[] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
  ["protocol.allow", "never"],
  ["protocol.file.allow", "always"],
  ["gc.autoDetach", "false"],
  ["advice.addEmbeddedRepo", "false"],
];

async function run(cwd: string, args: readonly string[], env: Record<string, string | undefined>, input?: string): Promise<GitResult> {
  const child = Bun.spawn(["git", ...args], { cwd, env, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}

/**
 * Git for one directory, without hooks or filter drivers. `gitDir` reads `cwd` as plain files of another repository, so
 * the configuration of a `.git` inside it is never used.
 */
export async function transferGit(cwd: string, gitDir?: string): Promise<TransferGit> {
  const environment: Record<string, string | undefined> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    ...IDENTITY, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
    ...(gitDir ? { GIT_DIR: gitDir, GIT_WORK_TREE: cwd } : {}),
  };
  // The tree names a filter, the configuration its command, which may be a script of the tree: files travel unfiltered.
  const configured = await run(cwd, ["config", "--name-only", "--get-regexp", "^filter\\."], environment);
  const drivers = new Set(configured.stdout.split("\n").filter(Boolean).map((key) => key.slice(0, key.lastIndexOf("."))));
  const settings = [...SAFE_SETTINGS, ...[...drivers].flatMap((driver) => [[`${driver}.clean`, ""], [`${driver}.smudge`, ""], [`${driver}.process`, ""], [`${driver}.required`, "false"]] as const)];
  environment.GIT_CONFIG_COUNT = String(settings.length);
  settings.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  const git = async (args: readonly string[], options: { index?: string; input?: string } = {}) => {
    const result = await run(cwd, args, options.index ? { ...environment, GIT_INDEX_FILE: options.index } : environment, options.input);
    if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || `exit ${result.exitCode}`}`);
    return result.stdout;
  };
  return Object.assign(git, { ask: async (args: readonly string[]) => (await run(cwd, args, environment)).exitCode === 0 });
}

const refs = (id: string) => {
  if (!TRANSFER_ID.test(id)) throw new CodeTransferError("the transfer id is not valid");
  const root = `refs/conveyor/transfer/${id}`;
  return { root, head: `${root}/head`, base: `${root}/base`, snapshot: `${root}/snapshot` };
};

/** Removes every ref a transfer created. */
export async function dropTransferRefs(git: TransferGit, id: string): Promise<void> {
  const names = (await git(["for-each-ref", "--format=%(refname)", refs(id).root])).split("\n").filter(Boolean);
  if (names.length > 0) await git(["update-ref", "--stdin"], { input: names.map((name) => `delete ${name}\n`).join("") });
}

/** The tree of the working files: tracked changes, deletions and untracked files, never ignored ones. */
async function workingTree(git: TransferGit, index: string): Promise<string> {
  await git(["add", "--all", "."], { index });
  return git(["write-tree"], { index });
}

/** Writes the commits that `have` lacks to `file`; false when it lacks none. */
async function writeBundle(git: TransferGit, id: string, tips: { head: string; base?: string; snapshot: string | null }, have: readonly string[], file: string): Promise<boolean> {
  const names = refs(id);
  const present = Object.entries(tips).filter((tip): tip is ["head" | "base" | "snapshot", string] => tip[1] !== null);
  const range = [...present.map(([name]) => names[name]), "--not", ...have];
  try {
    for (const [name, commit] of present) await git(["update-ref", names[name], commit]);
    if ((await git(["rev-list", "--max-count=1", ...range])) === "") return false;
    await git(["bundle", "create", "--quiet", file, ...range]);
    return true;
  } finally {
    await dropTransferRefs(git, id);
  }
}

/** Those of the commits that this repository holds; the others say nothing about what must be sent. */
async function known(git: TransferGit, commits: readonly string[]): Promise<string[]> {
  const asked = commits.filter((commit) => COMMIT_ID.test(commit));
  if (asked.length === 0) return [];
  const answers = await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${asked.join("\n")}\n` });
  return answers.split("\n").flatMap((line) => (line.endsWith(" commit") ? [line.slice(0, 40)] : []));
}

const snapshotOf = async (git: TransferGit, head: string, tree: string) =>
  tree === (await git(["rev-parse", `${head}^{tree}`])) ? null : git(["commit-tree", tree, "-p", head, "-m", "Uncommitted work"]);

async function indexCopy(git: TransferGit, scratch: string): Promise<{ real: string; copy: string }> {
  const real = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const copy = path.join(scratch, "index");
  // The copy keeps the file times, so only changed files are read again.
  if (await stat(real).catch(() => null)) await copyFile(real, copy);
  return { real, copy };
}

async function headOf(git: TransferGit, branch: string): Promise<string> {
  if (!(await git.ask(["symbolic-ref", "--quiet", "HEAD"])) || (await git(["symbolic-ref", "HEAD"])) !== `refs/heads/${branch}`) {
    throw new CodeTransferError(`the worktree is not on branch ${branch}`);
  }
  return git(["rev-parse", "--verify", "HEAD^{commit}"]);
}

/**
 * Packs a worktree for a worker that already holds `have`. `tree` identifies the working files as they were sent.
 * `scratch` is an empty private folder.
 */
export async function packWorkspace(input: { id: string; workspace: string; branch: string; baseBranch: string; have: readonly string[]; scratch: string }): Promise<{ code: SentCode; tree: string; bundle: string | null }> {
  const git = await transferGit(input.workspace);
  const head = await headOf(git, input.branch);
  const remote = `refs/remotes/origin/${input.baseBranch}`;
  const base = await git(["rev-parse", "--verify", `${(await git.ask(["rev-parse", "--verify", "--quiet", remote])) ? remote : `refs/heads/${input.baseBranch}`}^{commit}`]);
  const tree = await workingTree(git, (await indexCopy(git, input.scratch)).copy);
  const snapshot = await snapshotOf(git, head, tree);
  const file = path.join(input.scratch, "out.bundle");
  const written = await writeBundle(git, input.id, { head, base, snapshot }, await known(git, input.have), file);
  const excludes = Bun.file(await git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]));
  return {
    code: { branch: input.branch, head, base: { branch: input.baseBranch, commit: base }, snapshot, excludes: (await excludes.exists()) ? await excludes.text() : "" },
    tree,
    bundle: written ? file : null,
  };
}

/** Packs what a job left in `workspace`, read as plain files with the trusted repository `gitDir`, which gets the commits. */
export async function packResult(input: { id: string; workspace: string; gitDir: string; branch: string; sent: { head: string; base: string }; scratch: string }): Promise<{ code: ReturnedCode; bundle: string | null }> {
  // The job could have replaced it with a pointer to another repository.
  if (!(await lstat(path.join(input.workspace, ".git"))).isDirectory()) throw new CodeTransferError("the job replaced its repository");
  const git = await transferGit(input.workspace, input.gitDir);
  const names = refs(input.id);
  await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", path.join(input.workspace, ".git"), `+refs/heads/${input.branch}:${names.head}`]);
  const head = await git(["rev-parse", "--verify", `${names.head}^{commit}`]);
  const index = path.join(input.scratch, "index");
  await git(["read-tree", head], { index });
  const snapshot = await snapshotOf(git, head, await workingTree(git, index));
  const file = path.join(input.scratch, "back.bundle");
  const written = await writeBundle(git, input.id, { head, snapshot }, [input.sent.head, input.sent.base], file);
  return { code: { head, snapshot }, bundle: written ? file : null };
}

/** Makes the working files those of `tree` and the index that of `head`, given an index that matches the files now. */
async function checkOut(git: TransferGit, index: string, tree: string, head: string, moveBranch?: () => Promise<unknown>): Promise<void> {
  // Files of the index that the tree lacks are deleted; ignored files are in neither and stay.
  await git(["read-tree", "--reset", "-u", tree], { index });
  await moveBranch?.();
  await git(["read-tree", "--reset", head], { index });
}

/** Fills a new folder with a job's own repository: it borrows the objects of `gitDir` and shares nothing else with it. */
export async function createJobRepository(input: { workspace: string; gitDir: string; code: SentCode }): Promise<void> {
  const { workspace, code } = input;
  const seed = await transferGit(path.dirname(workspace));
  await seed(["check-ref-format", `refs/heads/${code.branch}`]);
  await seed(["check-ref-format", `refs/remotes/origin/${code.base.branch}`]);
  await seed(["init", "--quiet", "--template=", workspace]);
  await Bun.write(path.join(workspace, ".git/objects/info/alternates"), `${path.join(input.gitDir, "objects")}\n`);
  await Bun.write(path.join(workspace, ".git/info/exclude"), code.excludes);
  const git = await transferGit(workspace);
  await git(["update-ref", `refs/remotes/origin/${code.base.branch}`, code.base.commit]);
  await git(["update-ref", `refs/heads/${code.branch}`, code.head]);
  await git(["symbolic-ref", "HEAD", `refs/heads/${code.branch}`]);
  await checkOut(git, path.join(workspace, ".git/index"), code.snapshot ?? code.head, code.head);
}

/** Refuses a bundle that holds anything but the announced head and snapshot. */
async function checkRefs(git: TransferGit, id: string, bundle: string | null, returned: ReturnedCode, sentHead: string): Promise<void> {
  const names = refs(id);
  const offered = new Map((bundle ? await git(["bundle", "list-heads", bundle]) : "").split("\n").filter(Boolean).map((line) => [line.slice(41), line.slice(0, 40)]));
  const expected = new Map<string, string>([
    // A head that did not move is not in the bundle.
    ...(returned.head === sentHead ? [] : [[names.head, returned.head] as const]),
    ...(returned.snapshot ? [[names.snapshot, returned.snapshot] as const] : []),
  ]);
  if (offered.size !== expected.size || [...expected].some(([name, commit]) => offered.get(name) !== commit)) {
    throw new CodeTransferError("the returned bundle holds other refs than the job's branch and its uncommitted work");
  }
}

/**
 * Checks what a worker returned and only then updates the worktree: the branch moves forward from the commit that was
 * sent, and the working files become the returned ones. Nothing changes when anything is refused.
 */
export async function acceptResult(input: { id: string; workspace: string; branch: string; sent: { head: string; tree: string }; returned: ReturnedCode; bundle: string | null; scratch: string }): Promise<void> {
  const { id, returned, sent } = input;
  const git = await transferGit(input.workspace);
  const names = refs(id);
  await checkRefs(git, id, input.bundle, returned, sent.head);
  try {
    if (input.bundle) {
      await git(["-c", "fetch.fsckObjects=true", "-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", input.bundle, `+${names.root}/*:${names.root}/*`])
        .catch((error: unknown) => { throw new CodeTransferError(`the returned bundle is not usable: ${error instanceof Error ? error.message : String(error)}`); });
    }
    if (!(await git.ask(["merge-base", "--is-ancestor", sent.head, returned.head]))) throw new CodeTransferError("the returned branch does not continue from the commit that was sent");
    if (returned.snapshot && (await git(["rev-parse", `${returned.snapshot}^@`])) !== returned.head) throw new CodeTransferError("the returned uncommitted work does not belong to the returned branch");
    const { real, copy } = await indexCopy(git, input.scratch);
    if ((await headOf(git, input.branch)) !== sent.head || (await workingTree(git, copy)) !== sent.tree) throw new CodeTransferError("the worktree changed while the job ran elsewhere");
    await checkOut(git, copy, returned.snapshot ?? returned.head, returned.head, () => git(["update-ref", `refs/heads/${input.branch}`, returned.head, sent.head]));
    // Beside the index first, so it is replaced in one step even from another filesystem.
    await copyFile(copy, `${real}.conveyor`);
    await rename(`${real}.conveyor`, real);
  } finally {
    await dropTransferRefs(git, id);
  }
}
