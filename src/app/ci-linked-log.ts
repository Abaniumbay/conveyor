// Reads the log of a CI job or run that an agent was linked to, inside the item's own repository: the one
// resolver behind `ci.getLogs` and `operator.getFailureLog`. It refuses another repository before any provider
// read, returns the attempt that was asked for, masks secrets before it cuts anything, and can return the part
// of a long log around a given text.

import { boundLog } from "./ci-gate";
import { CiLinkNotFoundError, type CiChange, type CiLinkedJob, type CiProvider } from "./ci-provider";

/** The read was refused or failed; the message is safe to show to an agent (secrets are masked). */
export class LinkedLogError extends Error {
  override readonly name = "LinkedLogError";
}

export interface LinkedLogRequest {
  /** A job or run of the item's repository, by URL or id. */
  job: string;
  /** For a run: read this job instead of every failed one. */
  checkName?: string | undefined;
  /** Bounds the answer to this many lines; without it (and without `find`) the complete log is read. */
  lines?: number | undefined;
  /** Return the part of the log around the first occurrence of this text. */
  find?: string | undefined;
}

export interface LinkedLog {
  id: string;
  name: string;
  url: string | null;
  attempt: string | null;
  commit: string | null;
  result: CiLinkedJob["state"];
  log: string | null;
  /** The log holds everything the provider has for the job. */
  complete: boolean;
  note?: string;
}

/** Jobs of one run that are read at most. */
const MAX_JOBS = 5;

/** `owner/repo` of a URL, or null when the reference is not a URL. */
function repositoryOfUrl(reference: string): string | null {
  const match = /^https?:\/\/[^/\s]+\/([^/\s]+)\/([^/\s?#]+)/i.exec(reference.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** The `lines` lines around the first line holding `find`, or null when no line does. */
function around(text: string, find: string, lines: number): string | null {
  const all = text.split("\n");
  const at = all.findIndex((line) => line.includes(find));
  if (at < 0) return null;
  const start = Math.max(0, Math.min(at - Math.floor(lines / 2), all.length - lines));
  return all.slice(start, start + lines).join("\n");
}

export async function readLinkedLogs(
  provider: CiProvider,
  repository: string,
  request: LinkedLogRequest,
  redact: (text: string) => string,
): Promise<LinkedLog[]> {
  const refuse = (message: string): never => { throw new LinkedLogError(redact(message)); };
  const owner = repositoryOfUrl(request.job);
  if (owner !== null && owner.toLowerCase() !== repository.toLowerCase()) {
    refuse(`${request.job} is not in ${repository}: only jobs and runs of ${repository} can be read`);
  }
  if (!provider.linked) refuse(`the CI provider cannot read a linked job or run of ${repository}`);
  const change: CiChange = { repository, changeId: "", url: "" };
  let target;
  try { target = await provider.linked!(repository, request.job); }
  catch (error) {
    if (error instanceof CiLinkNotFoundError) refuse(`${error.message}; only jobs and runs of ${repository} can be read`);
    return refuse(`could not look up ${request.job} in ${repository}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const jobs = target.kind === "job"
    ? target.jobs
    : target.jobs.filter((job) => request.checkName !== undefined ? job.name === request.checkName : job.state === "failed" || job.state === "cancelled").slice(0, MAX_JOBS);
  const lines = request.lines === undefined ? undefined : Math.min(Math.max(Math.floor(request.lines), 20), 1_000);
  const checks: LinkedLog[] = [];
  for (const job of jobs) {
    const entry: LinkedLog = {
      id: job.id, name: job.name, url: job.url, attempt: job.attempt ?? null, commit: job.commit, result: job.state, log: null, complete: false,
    };
    if (job.hasLog) {
      try { Object.assign(entry, await readJob(provider, change, job, lines, request.find, redact)); }
      catch (error) {
        const message = `could not read the log of ${job.name}: ${error instanceof Error ? error.message : String(error)}`;
        if (target.kind === "job") refuse(message);
        entry.note = redact(message);
      }
    }
    checks.push(entry);
  }
  return checks;
}

async function readJob(
  provider: CiProvider, change: CiChange, job: CiLinkedJob, lines: number | undefined, find: string | undefined, redact: (text: string) => string,
): Promise<Pick<LinkedLog, "log" | "complete" | "note">> {
  if (find === undefined && lines !== undefined) {
    return { log: boundLog(redact(await provider.log(change, job.id, lines)), { lines }), complete: false };
  }
  const full = provider.fullLog ? await provider.fullLog(change, job.id) : null;
  // Masked before anything is cut, so a secret cannot survive a cut.
  const text = redact(full ?? await provider.log(change, job.id));
  if (find === undefined) return { log: lines === undefined ? text : boundLog(text, { lines }), complete: full !== null };
  const window = around(text, find, lines ?? 200);
  if (window !== null) return { log: boundLog(window, { lines: lines ?? 200 }), complete: false };
  return { log: boundLog(text, { lines: lines ?? 200 }), complete: false, note: `"${redact(find)}" does not occur in this log; the last lines are returned instead` };
}
