/** Provider-neutral CI contract used by the gate and delivery tools. */
export type CiRunState = "queued" | "running" | "passed" | "failed" | "cancelled" | "skipped";

export interface CiRun {
  id: string;
  name: string;
  url: string | null;
  state: CiRunState;
  canRerun: boolean;
  hasLog: boolean;
  /** GitHub proved this failed check's job never reached a runner or an executable step. */
  neverStarted?: { annotation: string | null };
  /** The invocation this failed or cancelled run belongs to has not finished: it cannot be rerun yet, though it may be later. */
  invocationOpen?: boolean;
  /** When the provider started / finished the run; absent or null when it did not say. */
  startedAt?: string | null;
  completedAt?: string | null;
  /** The invocation this run belongs to; a rerun of a run stays in its group, an unrelated run of the same name does not. */
  group?: string;
  /** Which attempt of its invocation this run is; absent when the provider does not say. */
  attempt?: string;
}

export interface CiChange {
  repository: string;
  changeId: string;
  url: string;
}

/** A JUnit XML file obtained from an artifact belonging to this change's commit. */
export interface CiTestReport {
  runId: string;
  artifactId: string;
  path: string;
  /** The attempt of the invocation that produced the report; absent when the provider does not say. */
  attempt?: string;
  /** The provider could not tie the report to the attempt being read: an earlier attempt's report that a rerun left in place. */
  stale?: boolean;
  content: string;
  /** A completed artifact was found but could not be read as a report. */
  error?: string;
}

export interface CiTestReportLocator {
  artifact: string;
  path: string;
}

export interface CiReportReadOptions {
  /** Decoded bytes an entry may have; a larger entry is returned with `error` and no content. Unset reads any size. */
  maxBytes?: number;
  /** Apply `maxBytes` as a size limit only: every matching entry is still read, as without a limit (multi-file JUnit). */
  boundOnly?: boolean;
}

/** Whether CI is defined for a commit. `provable: false` means the provider could not tell. */
export interface CiDefinition {
  defined: boolean;
  summary: string;
  provable: boolean;
}

/** The provider refused a rerun for good (missing permission, a run that no longer exists); retrying cannot help. */
export class CiRerunRejectedError extends Error {
  override readonly name = "CiRerunRejectedError";
}

/** The provider refused a rerun request without performing it (a rate limit): sending it again later is safe. */
export class CiRerunDeferredError extends Error {
  override readonly name = "CiRerunDeferredError";
  /** The refusal is because the run's invocation has not finished, not a rate limit. */
  constructor(message: string, readonly invocationOpen = false) { super(message); }
}

/** A job of the item's repository that was named by a link or an id; `commit` is the commit it ran on. */
export type CiLinkedJob = CiRun & { commit: string | null };

/** What a link or an id names: one job, or the jobs of one attempt of a run. */
export interface CiLinkedTarget {
  kind: "job" | "run";
  jobs: CiLinkedJob[];
}

/** The link or id names nothing in the item's repository (a missing job, or text that is not a job or run). */
export class CiLinkNotFoundError extends Error {
  override readonly name = "CiLinkNotFoundError";
}

export interface CiProvider {
  start(change: CiChange, commit: string, retryWindowMs: number, now: number): Promise<string[]>;
  list(change: CiChange, commit: string): Promise<CiRun[]>;
  /**
   * The current result of each named check within the given invocation, which `list` may hide behind a newer
   * same-name run of another invocation. Optional: a provider without invocations has nothing to add.
   */
  invocations?(change: CiChange, commit: string, wanted: ReadonlyArray<{ name: string; group: string }>): Promise<CiRun[]>;
  /**
   * The commit of the base branch the change would merge into (the merge base with the head), where CI results for the base
   * branch can be read with `list`. Optional: without it there is no base comparison.
   */
  baseCommit?(change: CiChange, headCommit: string): Promise<string | null>;
  /**
   * A stable identity of the check a run belongs to (its workflow and job), so that equal labels from different workflows are not
   * compared across commits; null when the provider cannot establish it. Optional: without it the check name is the identity.
   */
  checkIdentity?(change: CiChange, run: CiRun): Promise<string | null>;
  rerun(change: CiChange, runId: string): Promise<void>;
  /**
   * Starts the one check `checkName` through a trigger the provider's configuration already has, for a check with no run on
   * `commit`. Throws {@link CiStartRefusedError} when no trigger names it, it already has a run, or its workflow is not there.
   * Optional: without it no check is started.
   */
  startCheck?(change: CiChange, commit: string, checkName: string): Promise<void>;
  definitions(change: CiChange, commit: string): Promise<CiDefinition>;
  log(change: CiChange, runId: string, lines?: number): Promise<string>;
  /** The complete log of a run, with no limit on its length; optional so a provider that cannot supply it keeps the bounded `log`. */
  fullLog?(change: CiChange, runId: string): Promise<string>;
  /**
   * The job, or the jobs of the attempt, that a URL or an id names inside `repository`, whichever change or commit they belong
   * to. A job keeps its own attempt: it is never replaced by a later one. Throws {@link CiLinkNotFoundError} when nothing in
   * `repository` matches. Optional: without it a provider cannot read linked logs.
   */
  linked?(repository: string, reference: string): Promise<CiLinkedTarget>;
  /** Reports are optional so non-GitHub and older providers retain the source-link fallback. */
  reports?(change: CiChange, commit: string, runs: readonly CiRun[], locator: CiTestReportLocator, options?: CiReportReadOptions): Promise<CiTestReport[]>;
}

export function isCiRunState(value: unknown): value is CiRunState {
  return value === "queued" || value === "running" || value === "passed" || value === "failed" || value === "cancelled" || value === "skipped";
}

/** The provider refused to start a check: no configured trigger names it, it already ran or is running, or its workflow is not at the commit. */
export class CiStartRefusedError extends Error {
  override readonly name = "CiStartRefusedError";
}
