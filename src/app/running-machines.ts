import type { ActiveIssueRun } from "../db/store";
import type { Workers } from "../db/workers";

/** What a running step with no active lease is called: it runs on the coordinator itself. */
export const COORDINATOR_MACHINE = "coordinator";

/**
 * The machine each running entry runs on, by run id: the worker whose active lease names its item, stage and
 * current step, else the coordinator. `stepOf` gives the step an item is on now; with no current step no lease matches
 * and the entry runs on the coordinator. The worker is read even when it was revoked, as its lease holds until it runs out.
 * Read only from the live leases and the running runs, never from history.
 */
export function runningMachines(
  runs: readonly Pick<ActiveIssueRun, "id" | "issueId" | "stageId">[],
  workers: Pick<Workers, "get" | "activeLeases">,
  stepOf: (issueId: string, stageId: string) => string | null,
): Map<string, string> {
  const leases = workers.activeLeases();
  return new Map(runs.map((run) => {
    const step = stepOf(run.issueId, run.stageId);
    const lease = leases.find(({ origin }) => origin?.itemId === run.issueId && origin.stageId === run.stageId && step !== null && origin.stepId === step);
    return [run.id, (lease && workers.get(lease.workerId)?.name) ?? COORDINATOR_MACHINE];
  }));
}
