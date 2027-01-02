// What a recovery run may rerun of a deployment: the runs the code host itself reports for the deploy check's
// workflow, on the item's merge commit or on a later commit of the base branch that contains it.

import type { DeployReads, DeployRun, DeployRunState } from "../codehost/deploy";
import { LATER_COMMITS } from "../tasks/deploy";

/** What a stage's `deploy.deployed` check is configured with; null when the stage has no such check. */
export function deployGateOf(stage: { exitGate?: readonly { task: string; with?: unknown }[] | undefined } | undefined): { workflow?: string; status?: string } | null {
  const entry = stage?.exitGate?.find((candidate) => candidate.task === "deploy.deployed");
  if (!entry) return null;
  const config = (entry.with ?? {}) as { workflow?: unknown; status?: unknown };
  return {
    ...(typeof config.workflow === "string" ? { workflow: config.workflow } : {}),
    ...(typeof config.status === "string" ? { status: config.status } : {}),
  };
}

export interface FoundDeployRun { run: DeployRun; commit: string }

const FAILED: ReadonlySet<DeployRunState> = new Set(["failure", "cancelled", "timed_out"]);

export const deployRunFailed = (run: DeployRun): boolean => FAILED.has(run.state);

/** Every run of the workflow on the merge commit, then on later commits the host says contain it (newest first). */
export async function deployRunsOf(reads: DeployReads, input: { address: string; workflow: string; branch: string; mergeCommit: string }): Promise<FoundDeployRun[]> {
  const { address, workflow, branch, mergeCommit } = input;
  const found: FoundDeployRun[] = (await reads.deployRuns({ address, workflow, commit: mergeCommit })).map((run) => ({ run, commit: mergeCommit }));
  const later = (await reads.commitsAfter({ address, branch, commit: mergeCommit })).slice(0, LATER_COMMITS);
  for (const commit of later) {
    const runs = await reads.deployRuns({ address, workflow, commit });
    if (runs.length > 0 && await reads.commitContains({ address, commit: mergeCommit, candidate: commit })) found.push(...runs.map((run) => ({ run, commit })));
  }
  return found;
}
