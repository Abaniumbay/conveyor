// `change.codeUnchanged`: the item's committed code did not change while it was in this stage. The stage's entry commits are
// recorded when the item enters it (see `IssueExecutor`), so a retry, a restart or a failed run never moves the starting point.

import { fail, InfrastructureError, pass, type TaskDefinition, type TaskResult } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import type { GitOps } from "../workspace/git";

export type ChangeCodeDeps = Pick<TaskDeps, "issueId" | "repository"> & {
  store: Pick<TaskStore, "stageEntryBaselines" | "getActiveWorkspace">;
  git: Pick<GitOps, "itemChanged" | "fetch" | "revParse" | "remoteBranchHead">;
};

/** One pair to compare: the commit the item had at stage entry (or another entry commit that counts as the same code) and where it stands now. */
interface Side { label: string; froms: string[]; to: string }

type Heads = { worktree: string | null; published: string | null };
type Entry = { worktreeHead: string | null; publishedHead: string | null };

/**
 * The pairs the gate compares, or the reason it cannot: a head that was readable at entry must be readable now. The workspace's head
 * counts as unchanged when it equals either entry head, since catching up with a branch a person pushed before entry changes nothing.
 * The published head is held to the published entry head alone, so a force-push back to the workspace's head still counts.
 */
function sidesOf(entry: Entry, now: Heads, stage: string): Side[] | string {
  if (entry.worktreeHead !== null && now.worktree === null) return `The workspace's head could not be read, so its code cannot be compared with its code at the entry of stage ${stage}.`;
  if (entry.publishedHead !== null && now.published === null) return `The change's published branch could not be read, though it existed at the entry of stage ${stage}, so its code cannot be compared.`;
  const sides: Side[] = [];
  if (entry.worktreeHead !== null && now.worktree !== null) {
    sides.push({ label: "workspace", froms: [entry.worktreeHead, ...(entry.publishedHead === null ? [] : [entry.publishedHead])], to: now.worktree });
  }
  const publishedFrom = entry.publishedHead ?? entry.worktreeHead;
  if (publishedFrom !== null && now.published !== null) sides.push({ label: "published", froms: [publishedFrom], to: now.published });
  return sides.length > 0 ? sides : `The item's commits at the entry of stage ${stage} and now could not be read, so its code cannot be compared.`;
}

/** Brings the base and the item's branch up to date, so that a base that moved or a head a person pushed is known here. A git failure is not a verdict. */
async function refresh(deps: ChangeCodeDeps, workspace: { path: string; branch: string }): Promise<void> {
  for (const branch of [deps.repository.baseBranch, workspace.branch]) {
    try {
      await deps.git.fetch(workspace.path, "origin", branch);
    } catch (error) {
      throw new InfrastructureError(`Fetching ${branch} to compare the item's code failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Why the pair differs or cannot be compared, or null when its code is the same. */
async function difference(deps: ChangeCodeDeps, workspace: { path: string }, side: Side, stage: string): Promise<string | null> {
  let unavailable: string | null = null;
  for (const from of side.froms) {
    const result = await deps.git.itemChanged(workspace.path, deps.repository.baseBranch, from, side.to);
    if (result.status === "error") throw new InfrastructureError(`Comparing the item's code failed: ${result.message}`);
    if (result.status === "ok" && !result.changed) return null;
    if (result.status === "missing") {
      const what = result.missing === "start" ? `the commit ${from} from the entry of stage ${stage}` : result.missing === "end" ? `the ${side.label} head ${side.to}` : `the base branch ${deps.repository.baseBranch}`;
      unavailable ??= `The item's code cannot be compared with its code at the entry of stage ${stage}: ${what} is not in the repository.`;
    }
  }
  return unavailable ?? `The item's code changed during stage ${stage}: its ${side.label} commits differ between ${side.froms[0]} (stage entry) and ${side.to} (evaluated at the gate). Compare exactly those two commits; base-branch commits that came in through a rebase do not count.`;
}

export const codeUnchanged: TaskDefinition<unknown, unknown, ChangeCodeDeps> = {
  name: "change.codeUnchanged",
  kind: "check",
  description: "Passes when the item's committed code is the same at this gate as when the item entered the stage, so a stage that may change code can send the item back for another review of it. Compares the commit the workspace had at stage entry with the workspace's head now, and the head published on the change then with its head now, whoever made the commits: an agent, a script or a person, pushed or only in the workspace. Base-branch commits that a rebase brought in do not count; a deleted file, a binary change and a changed mode do; uncommitted edits do not. The starting point is taken once per entry into the stage, so retries, restarts and failed or interrupted runs do not move it. A failure names the two commits. A comparison that cannot be made fails. Its `onFail.return` must name an earlier stage, and a return counts against `settings.maxReturns`.",
  reads: [],
  writes: [],
  invalidates: [],
  stageEntryGuard: true,
  observesExternal: true,
  async run({ instance, deps }): Promise<TaskResult> {
    const stage = instance.stage;
    const entry = deps.store.stageEntryBaselines().get(deps.issueId, stage);
    const workspace = deps.store.getActiveWorkspace(deps.issueId);
    if (!entry) return fail(`The commits the item had when it entered stage ${stage} were not recorded, so a change during the stage cannot be ruled out.`);
    if (!workspace) return fail(`The item has no workspace, so its code cannot be compared with its code at the entry of stage ${stage}.`);
    const now = { worktree: await deps.git.revParse(workspace.path, "HEAD"), published: await deps.git.remoteBranchHead(workspace.path, workspace.branch) };
    const sides = sidesOf(entry, now, stage);
    if (typeof sides === "string") return fail(sides);
    if (sides.some((side) => side.froms.some((from) => from !== side.to))) await refresh(deps, workspace);
    for (const side of sides) {
      const reason = await difference(deps, workspace, side, stage);
      if (reason !== null) return fail(reason);
    }
    return pass();
  },
};
