// `change.codeUnchanged`: the item's committed code did not change while it was in this stage. The stage's entry commits are
// recorded when the item enters it (see `IssueExecutor`), so a retry, a restart or a failed run never moves the starting point.

import { fail, InfrastructureError, pass, type TaskDefinition, type TaskResult } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import type { GitOps, ItemChangeResult } from "../workspace/git";

export type ChangeCodeDeps = Pick<TaskDeps, "issueId" | "repository"> & {
  store: Pick<TaskStore, "stageEntryBaselines" | "getActiveWorkspace">;
  git: Pick<GitOps, "itemChanged" | "fetch" | "revParse" | "remoteBranchHead">;
};

/** The commits to compare: where one began and where it stands now. */
interface Side { label: string; from: string; to: string }

async function compare(deps: ChangeCodeDeps, workspace: { path: string; branch: string }, side: Side): Promise<ItemChangeResult> {
  const base = deps.repository.baseBranch;
  const read = () => deps.git.itemChanged(workspace.path, base, side.from, side.to);
  let result = await read();
  // A head a person pushed, or a base that moved, is not in this clone until it is fetched.
  if (result.status === "missing" && result.missing !== "start") {
    for (const branch of [base, workspace.branch]) await deps.git.fetch(workspace.path, "origin", branch).catch(() => false);
    result = await read();
  }
  return result;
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
    const worktree = await deps.git.revParse(workspace.path, "HEAD");
    const published = await deps.git.remoteBranchHead(workspace.path, workspace.branch);
    const sides: Side[] = [];
    if (entry.worktreeHead !== null && worktree !== null) sides.push({ label: "workspace", from: entry.worktreeHead, to: worktree });
    const publishedFrom = entry.publishedHead ?? entry.worktreeHead;
    if (publishedFrom !== null && published !== null && published !== worktree) sides.push({ label: "published", from: publishedFrom, to: published });
    if (sides.length === 0) return fail(`The item's commits at the entry of stage ${stage} and now could not be read, so its code cannot be compared.`);
    for (const side of sides) {
      const result = await compare(deps, workspace, side);
      if (result.status === "error") throw new InfrastructureError(`Comparing the item's code failed: ${result.message}`);
      if (result.status === "missing") {
        const what = result.missing === "start" ? `the commit ${side.from} from the entry of stage ${stage}` : result.missing === "end" ? `the ${side.label} head ${side.to}` : `the base branch ${deps.repository.baseBranch}`;
        return fail(`The item's code cannot be compared with its code at the entry of stage ${stage}: ${what} is not in the repository.`);
      }
      if (result.changed) {
        return fail(`The item's code changed during stage ${stage}: its ${side.label} commits differ between ${side.from} (stage entry) and ${side.to} (evaluated at the gate). Compare exactly those two commits; base-branch commits that came in through a rebase do not count.`);
      }
    }
    return pass();
  },
};
