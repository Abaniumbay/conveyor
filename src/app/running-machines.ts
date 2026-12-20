import type { ActiveIssueRun } from "../db/store";
import type { Workers } from "../db/workers";

/** What a running step with no active lease is called: it runs on the coordinator itself. */
export const COORDINATOR_MACHINE = "coordinator";

/**
 * The machine each running entry runs on, by run id: the worker whose active lease names its item and
 * stage, else the coordinator. Read only from the live leases and the running runs, never from history.
 */
export function runningMachines(runs: readonly ActiveIssueRun[], workers: Pick<Workers, "list" | "activeLeases">): Map<string, string> {
  const names = new Map(workers.list().map((worker) => [worker.id, worker.name]));
  const leases = workers.activeLeases();
  return new Map(runs.map((run) => {
    const lease = leases.find(({ origin }) => origin?.itemId === run.issueId && origin.stageId === run.stageId);
    return [run.id, (lease && names.get(lease.workerId)) ?? COORDINATOR_MACHINE];
  }));
}
