// What the deploy check reads from a code host: the result of a deploy workflow or of a commit status, whether
// one commit contains another, the commits after one, and a rerun of a run's failed jobs. Provider-neutral: a host
// maps its own vocabulary onto these.

export type DeployRunState = "queued" | "in_progress" | "success" | "failure" | "cancelled" | "timed_out";

export interface DeployJob {
  name: string;
  state: DeployRunState | "skipped";
}

/** One run of the deploying workflow on a commit, as of its latest attempt. */
export interface DeployRun {
  id: string;
  /** Which attempt of the run this is; a rerun of the failed jobs makes the next one. */
  attempt: number;
  url: string;
  state: DeployRunState;
  jobs: DeployJob[];
}

export type DeployStatusState = "success" | "failure" | "error" | "pending";

/** The newest report of a named commit status. */
export interface DeployStatus {
  state: DeployStatusState;
  url: string | null;
}

/** The reads and the one write the deploy check makes. Optional on a code host: without them the check cannot run. */
export interface DeployReads {
  /** The runs of the workflow (by file name) on a commit, newest first; empty when it has none. */
  deployRuns(input: { address: string; workflow: string; commit: string }): Promise<DeployRun[]>;
  /** The newest report of the named status on a commit; null when none was reported. */
  commitStatus(input: { address: string; context: string; commit: string }): Promise<DeployStatus | null>;
  /** Whether `candidate` contains `commit` (is it or descends from it). */
  commitContains(input: { address: string; commit: string; candidate: string }): Promise<boolean>;
  /** The newest commits of a branch after `commit`, newest first, without it; at most one page of them. */
  commitsAfter(input: { address: string; branch: string; commit: string }): Promise<string[]>;
  /** Reruns only the failed jobs of a run. Throws `CiRerunRejectedError` for a refusal that retrying cannot mend and `CiRerunDeferredError` for one that waiting mends. */
  rerunFailedJobs(input: { address: string; runId: string }): Promise<void>;
}
