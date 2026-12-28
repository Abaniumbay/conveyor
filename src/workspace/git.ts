import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { classifyUpstreamError } from "../tasks/upstream-error";

// The git operations workspace tasks need, behind an interface so tests use a fake.

export interface GitOps {
  /** Whether the working tree has no uncommitted or untracked changes. */
  status(path: string): Promise<{ clean: boolean }>;
  /** The commit a ref resolves to, or null when it does not exist. */
  revParse(path: string, ref: string): Promise<string | null>;
  /** HEAD against the local remote-tracking ref `origin/<branch>`; null when that ref does not exist. */
  aheadBehind(path: string, branch: string): Promise<{ ahead: number; behind: number } | null>;
  /** Fetches a remote branch; false when the remote has no such branch (an item branch before its first push). */
  fetch(path: string, remote: string, branch: string): Promise<boolean>;
  /** The current head of the branch on origin, or null when origin does not have it. */
  remoteBranchHead(path: string, branch: string): Promise<string | null>;
  /**
   * Commits in source whose changes are absent from candidate's history, or null when source is
   * unavailable locally. With a base ref, a source commit that a commit of `base..candidate`
   * rewrites (a rebase that resolved a conflict) counts as present.
   */
  missingPatchCommits(path: string, source: string, candidate: string, base?: string): Promise<string[] | null>;
  /** The item's own changes between two of its heads, by the later head's line numbers, with base-only changes of a rebase excluded. */
  reviewRange(path: string, baseBranch: string, start: string, end: string): Promise<ReviewRangeResult>;
  /** Whether the item's own committed code differs between two of its heads: deletions, binary and mode changes included, base-only changes of a rebase excluded. */
  itemChanged(path: string, baseBranch: string, start: string, end: string): Promise<ItemChangeResult>;
  push(path: string, branch: string, options: PushOptions): Promise<void>;
}

export type PushOptions =
  | { forceWithLease: false }
  | { forceWithLease: true; expectedRemoteHead: string };

/** A lease push was refused because the remote branch no longer has the observed head. */
export class GitPushRejectedError extends Error {
  constructor(readonly currentHeadSha: string) {
    super(`The remote branch moved to ${currentHeadSha}; use workspace.fetch, rebase, and retry.`);
    this.name = "GitPushRejectedError";
  }
}

async function run(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}

async function mustRun(cwd: string, args: string[]): Promise<string> {
  const result = await run(cwd, args);
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || `exit ${result.exitCode}`}`);
  return result.stdout;
}

function isPushRejection(result: { stdout: string; stderr: string }): boolean {
  return /stale info|fetch first|non-fast-forward|\[rejected\]|failed to push some refs/i.test(`${result.stdout}\n${result.stderr}`);
}

async function remoteBranchHead(path: string, branch: string): Promise<string | null> {
  const output = await mustRun(path, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  const match = output.match(/^([0-9a-f]{40})\s/m);
  return match?.[1] ?? null;
}

/**
 * The git metadata a worktree's own commands write: its private git dir (index, HEAD, rebase state)
 * and the shared objects, refs and reflogs. A linked worktree keeps all of these under the main
 * repository's .git, outside the worktree, so a sandbox scoped to the worktree leaves them read-only.
 * Only existing paths are returned; none when the directory is not a git checkout.
 */
export async function worktreeGitPaths(workspace: string): Promise<string[]> {
  const result = await run(workspace, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (result.exitCode !== 0) return [];
  const [gitDir, commonDir] = result.stdout.split("\n");
  if (!gitDir || !commonDir) return [];
  return [gitDir, ...["objects", "refs", "logs"].map((name) => path.join(commonDir, name))];
}

/**
 * Adds patterns to the repository's local exclude file (`info/exclude` in the common git dir, shared by
 * every worktree), so files tools write inside a worktree are never committed. Existing lines are kept;
 * nothing happens outside a git checkout.
 */
export async function ensureGitExcludes(workspace: string, patterns: readonly string[]): Promise<void> {
  if (patterns.length === 0) return;
  const result = await run(workspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (result.exitCode !== 0 || !result.stdout) return;
  const file = path.join(result.stdout, "info", "exclude");
  const current = existsSync(file) ? await readFile(file, "utf8") : "";
  const present = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = [...new Set(patterns)].filter((pattern) => !present.has(pattern));
  if (missing.length === 0) return;
  await mkdir(path.dirname(file), { recursive: true });
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  await appendFile(file, `${separator}${missing.join("\n")}\n`);
}

/** Waits between attempts of a push GitHub rejected temporarily; the push is tried once more after each. */
const DEFAULT_PUSH_RETRY_DELAYS_MS: readonly number[] = [1000, 3000, 8000, 20000];

/** `git` CLI implementation. Reads use local refs only; fetch and push are the sole network calls. */
export function createCliGit(options: { pushRetryDelaysMs?: readonly number[] } = {}): GitOps {
  const pushRetryDelaysMs = options.pushRetryDelaysMs ?? DEFAULT_PUSH_RETRY_DELAYS_MS;
  return {
  async status(path) {
    return { clean: (await mustRun(path, ["status", "--porcelain"])) === "" };
  },
  async revParse(path, ref) {
    const result = await run(path, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return result.exitCode === 0 ? result.stdout : null;
  },
  async aheadBehind(path, branch) {
    const result = await run(path, ["rev-list", "--left-right", "--count", `HEAD...refs/remotes/origin/${branch}`]);
    if (result.exitCode !== 0) return null;
    const counts = result.stdout;
    const [ahead = "0", behind = "0"] = counts.split(/\s+/);
    return { ahead: Number(ahead), behind: Number(behind) };
  },
  async fetch(path, remote, branch) {
    const result = await run(path, ["fetch", remote, branch]);
    if (result.exitCode === 0) return true;
    if (/couldn't find remote ref/i.test(result.stderr)) return false;
    throw new Error(`git fetch failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
  },
  remoteBranchHead,
  reviewRange,
  itemChanged,
  async missingPatchCommits(path, source, candidate, base) {
    const object = await run(path, ["rev-parse", "--verify", "--quiet", `${source}^{commit}`]);
    if (object.exitCode === 1) return null;
    if (object.exitCode !== 0) {
      throw new Error(`git rev-parse failed: ${object.stderr || `exit ${object.exitCode}`}`);
    }
    const result = await run(path, ["cherry", candidate, source]);
    if (result.exitCode !== 0) {
      throw new Error(`git cherry failed: ${result.stderr || `exit ${result.exitCode}`}`);
    }
    const missing = result.stdout.split("\n")
      .flatMap((line) => {
        const match = line.match(/^\+\s+([0-9a-f]{40})\b/i);
        return match ? [match[1]!] : [];
      });
    if (missing.length === 0 || base === undefined) return missing;
    const rewritten = await rewrittenCommits(path, source, candidate, base);
    return missing.filter((sha) => !rewritten.some((abbreviated) => sha.startsWith(abbreviated)));
  },
  async push(path, branch, options) {
    const args = ["push", "--set-upstream"];
    if (options.forceWithLease) args.push(`--force-with-lease=${branch}:${options.expectedRemoteHead}`);
    args.push("origin", branch);
    for (let attempt = 0; ; attempt += 1) {
      const result = await run(path, args);
      if (result.exitCode === 0) return;
      const failure = new Error(`git push failed: ${result.stderr || `exit ${result.exitCode}`}`);
      // A temporary GitHub rejection is waited out; anything else (stale lease, non-fast-forward,
      // protected branch) is final and must reach the caller at once.
      if (classifyUpstreamError(failure).kind === "transient") {
        const delay = pushRetryDelaysMs[attempt];
        if (delay === undefined) throw failure;
        await Bun.sleep(delay);
        continue;
      }
      if (options.forceWithLease && isPushRejection(result)) {
        const currentHead = await remoteBranchHead(path, branch);
        if (currentHead !== null) throw new GitPushRejectedError(currentHead);
        throw new Error("The remote branch disappeared during the lease push; push without forceWithLease only after confirming it is safe to create the branch.");
      }
      throw failure;
    }
  },
  };
}

export const cliGit: GitOps = createCliGit();

/**
 * Abbreviated source commits that `git range-diff` pairs with a commit of `base..candidate`.
 * Patch IDs miss a commit a rebase rewrote to resolve a conflict; range-diff pairs it. Comparing
 * only the commits on top of base keeps a base commit from standing in for a dropped change.
 * Anything git cannot answer pairs nothing, so the caller keeps its strict result.
 */
async function rewrittenCommits(path: string, source: string, candidate: string, base: string): Promise<string[]> {
  const mergeBase = await run(path, ["merge-base", source, base]);
  if (mergeBase.exitCode !== 0) return [];
  const oldBase = mergeBase.stdout.trim();
  const result = await run(path, ["range-diff", "--no-color", `${oldBase}..${source}`, `${base}..${candidate}`]);
  if (result.exitCode !== 0) return [];
  return result.stdout.split("\n").flatMap((line) => {
    const match = line.match(/^\s*\d+:\s+([0-9a-f]{4,40}) [=!] +\d+:/i);
    return match ? [match[1]!] : [];
  });
}

export interface WorktreeInspection {
  /** Null when HEAD is detached or git could not tell. */
  branch: string | null;
  headSha: string | null;
  clean: boolean | null;
  /** The git operation left unfinished in the worktree, with the commit it stopped on (null when git cannot name it); undefined when git could not be read. */
  operation: { kind: "rebase" | "merge" | "cherry-pick"; commit: string | null } | null | undefined;
  /** HEAD against the locally fetched `origin/<base>`; null when that ref is missing. */
  aheadBehind: { ahead: number; behind: number } | null;
}

/** Reads a worktree's state from local git only; every fact git cannot give is null. */
export async function inspectWorktree(workspace: string, baseBranch: string): Promise<WorktreeInspection> {
  const optional = async (args: string[]) => {
    const result = await run(workspace, args).catch(() => null);
    return result && result.exitCode === 0 && result.stdout ? result.stdout : null;
  };
  const gitDir = await optional(["rev-parse", "--absolute-git-dir"]);
  const status = await run(workspace, ["status", "--porcelain"]).catch(() => null);
  const counts = await optional(["rev-list", "--left-right", "--count", `HEAD...refs/remotes/origin/${baseBranch}`]);
  const [ahead, behind] = counts ? counts.split(/\s+/).map(Number) : [];
  let operation: WorktreeInspection["operation"] = undefined;
  if (gitDir) {
    operation = null;
    const verify = (ref: string) => optional(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (existsSync(path.join(gitDir, "rebase-merge")) || existsSync(path.join(gitDir, "rebase-apply"))) {
      const stopped = existsSync(path.join(gitDir, "rebase-merge", "stopped-sha"))
        ? (await readFile(path.join(gitDir, "rebase-merge", "stopped-sha"), "utf8")).trim() : null;
      operation = { kind: "rebase", commit: (await verify("REBASE_HEAD")) ?? (stopped || null) };
    } else if (existsSync(path.join(gitDir, "MERGE_HEAD"))) {
      operation = { kind: "merge", commit: await verify("MERGE_HEAD") };
    } else if (existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
      operation = { kind: "cherry-pick", commit: await verify("CHERRY_PICK_HEAD") };
    }
  }
  return {
    branch: await optional(["symbolic-ref", "--short", "-q", "HEAD"]),
    headSha: await optional(["rev-parse", "--verify", "--quiet", "HEAD"]),
    clean: status && status.exitCode === 0 ? status.stdout === "" : null,
    operation,
    aheadBehind: counts && Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead: ahead!, behind: behind! } : null,
  };
}

/** The lines of one file, as inclusive 1-based `[from, to]` ranges in the later commit. */
export interface ChangedFile { path: string; ranges: Array<[number, number]> }

export interface ReviewRange {
  /** Whether the earlier commit is not an ancestor of the later one (the branch was rebased). */
  crossesRebase: boolean;
  /** The item's own changes between the two commits, by the later commit's line numbers. */
  changed: ChangedFile[];
}

/** What a review range read found: the range, a commit or the base ref git does not have locally, or a git failure. */
export type ReviewRangeResult =
  | { status: "ok"; range: ReviewRange }
  | { status: "missing"; missing: "start" | "end" | "base" }
  | { status: "error"; message: string };

/** What an item-change read found: whether the code differs, a commit or the base ref git does not have locally, or a git failure. */
export type ItemChangeResult =
  | { status: "ok"; changed: boolean }
  | Exclude<ReviewRangeResult, { status: "ok" }>;

const FULL_SHA = /^[0-9a-f]{40}$/i;
const QUOTE_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Git's C-style quoting of a path with a tab, newline, quote or backslash: back to the name. */
function unquotePath(quoted: string): string {
  const bytes: number[] = [];
  const inner = quoted.slice(1, -1);
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i]!;
    if (char !== "\\") { bytes.push(...new TextEncoder().encode(char)); continue; }
    const octal = inner.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) { bytes.push(parseInt(octal, 8)); i += 3; continue; }
    const escaped = QUOTE_ESCAPES[inner[i + 1] ?? ""];
    if (escaped !== undefined) { bytes.push(escaped); i += 1; continue; }
    bytes.push(92);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The earlier head's own change on top of the later head's merge base: the head itself when both share one. */
async function replayed(workspace: string, from: string, fromBase: string, toBase: string): Promise<{ tree: string; conflicted: boolean } | { message: string }> {
  if (fromBase === toBase) return { tree: from, conflicted: false };
  // A conflict (exit 1) still names the tree, with its markers: the later head's resolution then counts as the item's own change.
  const merged = await run(workspace, ["merge-tree", "--write-tree", `--merge-base=${fromBase}`, toBase, from]);
  if (merged.exitCode > 1) return { message: `git merge-tree failed: ${merged.stderr.trim() || `exit ${merged.exitCode}`}` };
  const tree = merged.stdout.split("\n")[0]!.trim();
  return FULL_SHA.test(tree) ? { tree, conflicted: merged.exitCode === 1 } : { message: "git merge-tree did not name a tree." };
}

/**
 * What the item itself changed between two of its heads, read from local git only. The earlier head's
 * own change (its work since the merge base with `origin/<base>`) is replayed onto the later head's merge base with
 * `git merge-tree`, and what the later head differs by from that replay is the item's delta: commits and lines that
 * only came from the base branch in a rebase or a merge are the same on both sides and never appear. A commit or the
 * base ref missing locally is told apart from a git failure.
 */
async function reviewRange(workspace: string, baseBranch: string, start: string, end: string): Promise<ReviewRangeResult> {
  const replay = await replayRange(workspace, baseBranch, start, end);
  if (replay.status !== "ok") return replay;
  if (replay.tree === null) return { status: "ok", range: { crossesRebase: false, changed: [] } };
  const diff = await run(workspace, ["-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames", replay.tree, replay.to]);
  if (diff.exitCode !== 0) return { status: "error", message: `git diff failed: ${diff.stderr.trim() || `exit ${diff.exitCode}`}` };
  return { status: "ok", range: { crossesRebase: replay.crossesRebase, changed: parseChangedLines(diff.stdout) } };
}

/**
 * Whether the item's own committed code differs between two of its heads, by the same replay as `reviewRange` but compared as
 * trees: a deleted file, a changed binary file and a changed mode count, which a diff of line numbers cannot show.
 */
async function itemChanged(workspace: string, baseBranch: string, start: string, end: string): Promise<ItemChangeResult> {
  const replay = await replayRange(workspace, baseBranch, start, end);
  if (replay.status !== "ok") return replay;
  if (replay.tree === null) return { status: "ok", changed: false };
  // A replay that conflicted cannot show the item's change as unchanged: whoever resolved it decided what the item keeps.
  if (replay.conflicted) return { status: "ok", changed: true };
  // Tree ids, not a diff: a diff honours the repository's display settings (ignored submodules, renames) and can hide a real change.
  const trees = await Promise.all([replay.to, replay.tree].map((ref) => run(workspace, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`])));
  const failed = trees.find((tree) => tree.exitCode !== 0);
  if (failed) return { status: "error", message: `git rev-parse failed: ${failed.stderr.trim() || `exit ${failed.exitCode}`}` };
  return { status: "ok", changed: trees[0]!.stdout.trim() !== trees[1]!.stdout.trim() };
}

/** The earlier head's own change replayed onto the later head's merge base, with both heads; `tree` is null when the heads are the same commit. */
async function replayRange(workspace: string, baseBranch: string, start: string, end: string): Promise<
  { status: "ok"; crossesRebase: boolean; tree: string | null; conflicted: boolean; to: string } | Exclude<ReviewRangeResult, { status: "ok" }>
> {
  const error = (message: string) => ({ status: "error" as const, message });
  if (!FULL_SHA.test(start)) return { status: "missing", missing: "start" };
  if (!FULL_SHA.test(end)) return error(`The review head ${end} is not a commit id.`);
  const resolve = async (ref: string) => {
    const result = await run(workspace, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return result.exitCode === 0 && result.stdout ? result.stdout : null;
  };
  const [from, to, base] = await Promise.all([resolve(start), resolve(end), resolve(`refs/remotes/origin/${baseBranch}`)]);
  if (!from) return { status: "missing", missing: "start" };
  if (!to) return { status: "missing", missing: "end" };
  if (!base) return { status: "missing", missing: "base" };
  const ancestor = await run(workspace, ["merge-base", "--is-ancestor", from, to]);
  if (ancestor.exitCode > 1) return error(`git merge-base failed: ${ancestor.stderr.trim() || `exit ${ancestor.exitCode}`}`);
  const crossesRebase = ancestor.exitCode !== 0;
  if (from === to) return { status: "ok", crossesRebase: false, tree: null, conflicted: false, to };
  const [fromBase, toBase] = await Promise.all([run(workspace, ["merge-base", from, base]), run(workspace, ["merge-base", to, base])]);
  if (fromBase.exitCode !== 0 || toBase.exitCode !== 0) return error(`git merge-base failed: ${(fromBase.stderr || toBase.stderr).trim()}`);
  const replay = await replayed(workspace, from, fromBase.stdout, toBase.stdout);
  if ("message" in replay) return error(replay.message);
  return { status: "ok", crossesRebase, tree: replay.tree, conflicted: replay.conflicted, to };
}

function parseChangedLines(diff: string): ChangedFile[] {
  const files = new Map<string, Array<[number, number]>>();
  let current: Array<[number, number]> | null = null;
  let header = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { header = true; current = null; continue; }
    if (header && line.startsWith("+++ ")) {
      // A path with a tab, newline, quote or backslash is quoted; any other trailing tab is git's padding for a name with a space.
      const raw = line.slice(4);
      const target = raw.startsWith('"') ? unquotePath(raw.replace(/\t$/, "")) : raw.replace(/\t.*$/, "");
      if (target === "/dev/null") { current = null; continue; }
      const name = target.startsWith("b/") ? target.slice(2) : target;
      current = files.get(name) ?? [];
      files.set(name, current);
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!hunk) continue;
    header = false;
    if (!current) continue;
    const first = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count > 0) current.push([first, first + count - 1]);
  }
  return [...files].filter(([, ranges]) => ranges.length > 0).map(([path, ranges]) => ({ path, ranges }));
}
