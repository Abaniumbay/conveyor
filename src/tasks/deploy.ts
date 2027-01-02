// The `deploy` task group. `deploy.deployed` is an exit-gate check that passes once the merged change is deployed:
// the result of a deploying workflow (or of a named commit status) on the merge commit, or on a later commit of the
// base branch that contains it. It reads only through the code host's provider-neutral deploy reads, so it needs
// no script and no sandbox rule, and it waits as a parked gate that holds no runner.

import { z } from "zod";

import { CiRerunDeferredError, CiRerunRejectedError } from "../app/ci-provider";
import type { DeployJob, DeployReads, DeployRun } from "../codehost/deploy";
import type { CodeHost } from "../codehost/types";
import type { JournalStore } from "../db/ports";
import { StaleEpochError } from "../db/journal";
import type { ChangeContext } from "./context";
import { defineGroup, fail, pass, pending, type TaskArgs, type TaskDefinition, type TaskResult } from "./contract";
import type { TaskDeps } from "./deps";

/** What the deploy group uses: the code host's deploy reads, the repository, the clock and the gate's journal marks. */
export interface DeployTaskDeps extends Pick<TaskDeps, "repository" | "issueId" | "clock"> {
  store: Pick<JournalStore, "executions">;
  codeHost?: Partial<Pick<CodeHost, keyof DeployReads>> | null;
}

/** How many of the newest commits after the merge commit are looked at for a deploy. */
export const LATER_COMMITS = 20;

const deployedConfig = z.object({
  workflow: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  reruns: z.number().int().min(0).optional(),
}).strict().superRefine((value, context) => {
  if ((value.workflow === undefined) === (value.status === undefined)) {
    context.addIssue({ code: "custom", message: "name exactly one of `workflow` (a workflow file name such as cd.yml) and `status` (a commit status name such as deploy/production)" });
  }
  if (value.status !== undefined && value.reruns !== undefined) {
    context.addIssue({ code: "custom", message: "`reruns` is allowed only with `workflow`: a status cannot be rerun" });
  }
}).transform((value) => ({ ...value, reruns: value.reruns ?? 0 }));
type DeployedConfig = z.output<typeof deployedConfig>;

type Args = TaskArgs<DeployedConfig, unknown, DeployTaskDeps>;

/** What one commit shows of the deploy: success, failure, or a result still to come. */
interface Seen {
  commit: string;
  state: "success" | "failed" | "active";
  url: string | null;
  /** Workflow only: the run, and the jobs that did not succeed in it (skipped ones did not fail). */
  run?: DeployRun;
  failedJobs: string[];
  jobs: DeployJob[];
}

const short = (sha: string) => sha.slice(0, 7);
const now = (deps: DeployTaskDeps): Date => (deps.clock ?? (() => new Date()))();
const stop = (message: string): TaskResult => fail(message, { route: { stop: "needs-intervention" } });

const FAILED_JOB = new Set(["failure", "cancelled", "timed_out"]);

function readerOf(deps: DeployTaskDeps): DeployReads {
  const host = deps.codeHost;
  if (!host?.deployRuns || !host.commitStatus || !host.commitContains || !host.commitsAfter || !host.rerunFailedJobs) {
    throw new Error(`the code host of ${deps.repository.address} cannot read deploy results`);
  }
  return host as DeployReads;
}

async function seenOn(reads: DeployReads, deps: DeployTaskDeps, config: DeployedConfig, commit: string): Promise<Seen | null> {
  const address = deps.repository.address;
  if (config.workflow !== undefined) {
    const run = (await reads.deployRuns({ address, workflow: config.workflow, commit }))[0];
    if (!run) return null;
    const state = run.state === "success" ? "success" : run.state === "queued" || run.state === "in_progress" ? "active" : "failed";
    return { commit, state, url: run.url, run, jobs: run.jobs, failedJobs: run.jobs.filter((job) => FAILED_JOB.has(job.state)).map((job) => job.name) };
  }
  const status = await reads.commitStatus({ address, context: config.status!, commit });
  if (!status) return null;
  return { commit, state: status.state === "success" ? "success" : status.state === "pending" ? "active" : "failed", url: status.url, failedJobs: [], jobs: [] };
}

/** The newest commit of the base branch that contains the change and deployed in the way the check asks, judged by what failed before. */
function goodLater(counted: Seen[], workflow: boolean): { good: Seen | null; missed: string[] } {
  const required = workflow ? [...new Set(counted.filter((seen) => seen.state === "failed").flatMap((seen) => seen.failedJobs))] : [];
  let missed: string[] = [];
  for (const seen of counted.filter((candidate) => candidate.state === "success")) {
    const notRerun = required.filter((name) => seen.jobs.find((job) => job.name === name)?.state !== "success");
    if (notRerun.length === 0) return { good: seen, missed: [] };
    missed = notRerun;
  }
  return { good: null, missed };
}

function fenceEpoch(deps: DeployTaskDeps, run: { stageEpoch: number } | null | undefined): void {
  if (!run) return;
  const current = deps.store.executions().stageEpoch(deps.issueId);
  if (current !== run.stageEpoch) throw new StaleEpochError(deps.issueId, run.stageEpoch, current);
}

/** Asks for the failed jobs to be rerun when the budget allows; the result is what the check answers while it waits, or null to fail now. */
async function rerunFailed(args: Args, reads: DeployReads, mergeCommit: string, failed: Seen, target: string): Promise<TaskResult | null> {
  const { config, deps, context } = args;
  const run = failed.run;
  if (!run || config.reruns === 0) return null;
  const marks = deps.store.executions();
  const entry = JSON.stringify({ run: run.id, attempt: run.attempt });
  const at = now(deps).toISOString();
  // The request was made for this very attempt: the host may not show the rerun yet, and it is not asked again.
  if (marks.ciMarks(deps.issueId, mergeCommit, "deploy-rerun").includes(entry)) {
    return pending(`Waiting for the rerun of the failed jobs of ${target} at ${short(failed.commit)} to start (${run.url}).`);
  }
  if (marks.ciMarks(deps.issueId, mergeCommit, "deploy-rerun").length >= config.reruns) return null;
  fenceEpoch(deps, context.run);
  marks.markCi(deps.issueId, mergeCommit, "deploy-rerun", entry, at);
  try {
    await reads.rerunFailedJobs({ address: deps.repository.address, runId: run.id });
  } catch (error) {
    if (error instanceof CiRerunDeferredError) {
      marks.unmarkCi(deps.issueId, mergeCommit, "deploy-rerun", entry);
      return pending(`Waiting to rerun the failed jobs of ${target} at ${short(failed.commit)}: ${error.message}.`, { after: 60_000 });
    }
    if (error instanceof CiRerunRejectedError) return stop(`${failureText(failed, target)} The failed jobs could not be rerun: ${error.message}`);
    throw error;
  }
  return pending(`Rerunning the failed jobs of ${target} at ${short(failed.commit)} (${run.url}).`);
}

function failureText(failed: Seen, target: string): string {
  const where = failed.url === null ? "" : ` (${failed.url})`;
  if (failed.run === undefined) return `The status ${target} is ${failed.state === "failed" ? "not successful" : failed.state} at ${short(failed.commit)}${where}.`;
  const jobs = failed.failedJobs.length > 0 ? `; failed jobs: ${failed.failedJobs.join(", ")}` : "";
  return `The workflow ${target} did not succeed at ${short(failed.commit)} (${failed.run.state})${where}${jobs}.`;
}

/** The results that count: the merge commit's own, and the newest-first results on later commits that the host says contain it (only if the merge commit's is not a success). */
async function countedResults(reads: DeployReads, deps: DeployTaskDeps, config: DeployedConfig, branch: string, merge: string): Promise<Seen[]> {
  const address = deps.repository.address;
  const onMerge = await seenOn(reads, deps, config, merge);
  const counted: Seen[] = onMerge ? [onMerge] : [];
  if (onMerge?.state === "success") return counted;
  // A later deploy counts only on a commit the host says contains the merge commit; the newest comes first.
  const later = (await reads.commitsAfter({ address, branch, commit: merge })).slice(0, LATER_COMMITS);
  const found: Seen[] = [];
  for (const commit of later) {
    const seen = await seenOn(reads, deps, config, commit);
    if (seen && await reads.commitContains({ address, commit: merge, candidate: commit })) found.push(seen);
  }
  return [...found, ...counted];
}

function passed(good: Seen, config: DeployedConfig, target: string): TaskResult {
  const what = config.workflow !== undefined ? `workflow ${target}` : `status ${target}`;
  const link = good.url === null ? "" : ` (${good.url})`;
  return pass({ commit: good.commit, url: good.url, note: `Deployed at ${short(good.commit)}: ${what} succeeded${link}.` });
}

async function evaluate(args: Args): Promise<TaskResult> {
  const { config, deps, context } = args;
  const change: ChangeContext | null | undefined = context.change;
  const target = config.workflow ?? config.status!;
  const merge = change?.mergeCommitSha;
  if (!change || !merge) return stop("The change has no recorded merge commit, so there is nothing to look for a deploy of.");
  const reads = readerOf(deps);
  const counted = await countedResults(reads, deps, config, change.baseBranch, merge);
  const { good, missed } = goodLater(counted, config.workflow !== undefined);
  if (good) return passed(good, config, target);
  // Every wait names the merge commit too: the timeout stop quotes the last one.
  const forMerge = ` The merge commit is ${short(merge)}.`;
  const active = counted.find((seen) => seen.state === "active");
  if (active) return pending(`Waiting for ${target} to finish at ${short(active.commit)}${active.url === null ? "" : ` (${active.url})`}.${forMerge}`);
  const failed = counted.find((seen) => seen.state === "failed");
  if (!failed) return pending(`Waiting for ${target} to finish at ${short(merge)}, the merge commit, or a later commit that contains it.`);
  const rerun = await rerunFailed(args, reads, merge, failed, target);
  if (rerun) return rerun.status === "pending" ? { ...rerun, message: `${rerun.message}${forMerge}` } : rerun;
  const notRerun = missed.length > 0 ? ` A later deploy that succeeded did not run these failed jobs successfully: ${missed.join(", ")}.` : "";
  return stop(`${failureText(failed, target)}${notRerun}`);
}

const deployed: TaskDefinition<DeployedConfig, unknown, DeployTaskDeps> = {
  name: "deploy.deployed",
  kind: "check",
  description: "Passes once the merged change is deployed, without a script or `sandbox: false`. Configure exactly one target: `workflow` (a deploying workflow's file name such as `cd.yml`) or `status` (a commit status a deploying machine reports, such as `deploy/production`); `reruns` (default 0, only with `workflow`) is how many times the failed jobs of a failed workflow run are rerun. Reads through the code host only: the target's result on the merge commit, or on a later commit of the base branch that the host reports contains it, since some installations deploy only the newest commit. Pending while there is no finished result, and while a later deploy that contains the change or a rerun is still queued or running; with the entry's `wait` settings, its timeout stops the item as needs-intervention naming the target and the merge commit. Passes when the workflow run succeeded as a whole (a job skipped on purpose is no failure) or the status is `success`, and records the deployed commit and a link to the run or status in the item's history. A later workflow run counts only if every job that failed for this change ran and succeeded in it. Fails, stopping the item as needs-intervention unless the entry has an `onFail`, naming what failed with the commit and a link; a later successful deploy makes a failure good, also when the check runs again after the stop. Never starts a deploy and never reads the running application.",
  reads: ["change", "run"],
  writes: [],
  invalidates: [],
  observesExternal: true,
  requestsRerun: true,
  defaultOnFail: { stop: "needs-intervention" },
  config: deployedConfig,
  defaultWait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 },
  run: evaluate,
};

export const deployGroup = defineGroup<DeployTaskDeps>("deploy", [deployed]);
