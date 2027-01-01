import { parse as parseYaml } from "yaml";
import { inflateRawSync } from "node:zlib";

import { FOCUSED_LOG_BREAK } from "../../../app/ci-gate";
import { CiLinkNotFoundError, CiRerunDeferredError, CiRerunRejectedError, CiStartRefusedError, type CiChange, type CiDefinition, type CiLinkedJob, type CiLinkedTarget, type CiReportReadOptions, type CiProvider, type CiRun, type CiTestReport, type CiTestReportLocator } from "../../../app/ci-provider";
import { GitHubTransportError, type GitHubActionsJob, type GitHubAdapter, type GitHubCheckRun } from "../shared/adapter";

export interface GitHubActionsTrigger {
  label: string;
  workflow: string;
  check: string;
  replaces: string[];
}

export function parseGitHubActionsTriggers(value: unknown, path = "ci provider triggers"): GitHubActionsTrigger[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${path} must be a list`);
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${path}[${index}] must be an object`);
    const trigger = item as Record<string, unknown>;
    if (typeof trigger.label !== "string" || !trigger.label || typeof trigger.workflow !== "string" || !/^[\w.-]+\.ya?ml$/.test(trigger.workflow) || typeof trigger.check !== "string" || !trigger.check) {
      throw new Error(`${path}[${index}] needs a label, workflow file name and check name`);
    }
    const replaces = trigger.replaces ?? [];
    if (!Array.isArray(replaces) || replaces.some((name) => typeof name !== "string" || !name)) throw new Error(`${path}[${index}].replaces must be a list of names`);
    return { label: trigger.label, workflow: trigger.workflow, check: trigger.check, replaces: replaces as string[] };
  });
}

/** The pull request number a log read is attributed to; a linked read has none. */
function changeNumber(change: CiChange): number | undefined {
  return change.changeId === "" ? undefined : Number(change.changeId);
}

function linkedJob(job: GitHubActionsJob, id: number): CiLinkedJob {
  const status = job.status ?? "completed";
  return {
    id: String(id), name: job.name ?? String(id), url: job.html_url ?? null, state: neutralState(status, job.conclusion ?? null),
    canRerun: false, hasLog: true, ...(job.run_attempt === undefined ? {} : { attempt: String(job.run_attempt) }),
    ...(job.run_id === undefined ? {} : { group: String(job.run_id) }), commit: job.head_sha ?? null,
  };
}

function skipped(run: CiRun): boolean { return run.state === "skipped"; }

function neverStarted(job: GitHubActionsJob): boolean {
  return !job.runner_name
    && Array.isArray(job.steps)
    && !job.steps.some((step) => step.status === "completed" || step.status === "in_progress");
}

function neutralState(status: string, conclusion: string | null): CiRun["state"] {
  if (status !== "completed") return status === "queued" || status === "requested" ? "queued" : "running";
  if (conclusion === "success" || conclusion === "neutral") return "passed";
  if (conclusion === "skipped") return "skipped";
  if (conclusion === "cancelled" || conclusion === "stale") return "cancelled";
  return "failed";
}

function canRerun(status: string, conclusion: string | null): boolean {
  return status === "completed" && ["failure", "cancelled", "timed_out", "action_required", "stale"].includes(conclusion ?? "");
}

/** Lines that mark an individual failing test in common runners' output. */
const FAILURE_MARKERS = [
  /^not ok \d+/, // TAP (node --test, tap)
  /^(##\[group\])?\s*(✖|✗|❌|×)\s/, // node, mocha, flutter/dart reporters (GitHub groups failed tests)
  /^\(fail\)\s/, // Bun
  /EXCEPTION CAUGHT BY FLUTTER TEST FRAMEWORK/, // followed by the Expected/Actual of a Flutter test
  /^\s*FAIL\s/, // jest, vitest
  /^--- FAIL:/, // go test
  /AssertionError|Assertion failed/,
];
const FAILURE_CONTEXT_BEFORE = 1;
const FAILURE_CONTEXT_AFTER = 12;

/**
 * The part of a job log that explains a failure: every failing-test block found anywhere in the
 * log (a runner can report it hundreds of lines before the job's final error), followed by the
 * `lines` lines that end at the last `##[error]`. Cleanup output is dropped.
 */
export function focusGitHubActionsLog(text: string, lines: number): string {
  const all = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "").replace(/\u001b\[[0-9;]*m/g, ""))
    .filter((line) => line.trim().length > 0);
  const cleanup = all.findIndex((line) => /^Post job cleanup\.|^Cleaning up orphan processes/.test(line));
  const body = cleanup >= 0 ? all.slice(0, cleanup) : all;
  let end = body.length;
  for (let index = body.length - 1; index >= 0; index -= 1) {
    if (body[index]!.startsWith("##[error]")) { end = index + 1; break; }
  }
  const tailStart = Math.max(0, end - lines);
  const picked = new Set<number>();
  for (let index = 0; index < tailStart && picked.size < lines; index += 1) {
    if (!FAILURE_MARKERS.some((marker) => marker.test(body[index]!))) continue;
    const from = Math.max(0, index - FAILURE_CONTEXT_BEFORE);
    const to = Math.min(tailStart, index + FAILURE_CONTEXT_AFTER + 1);
    for (let line = from; line < to && picked.size < lines; line += 1) picked.add(line);
  }
  const failures = [...picked].sort((left, right) => left - right).map((index) => body[index]!);
  const tail = body.slice(tailStart, end);
  return failures.length > 0 ? [...failures, FOCUSED_LOG_BREAK, ...tail].join("\n") : tail.join("\n");
}

const CHANGE_EVENTS = ["pull_request", "pull_request_target", "push"];

function u16(bytes: Uint8Array, offset: number): number { return bytes[offset]! | (bytes[offset + 1]! << 8); }
function u32(bytes: Uint8Array, offset: number): number { return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0; }

/** A size limit alone (`boundOnly`) still reads every matching entry; a quality read is strict about the archive and ambiguity. */
const readsStrictly = (options: CiReportReadOptions): boolean => options.maxBytes !== undefined && options.boundOnly !== true;

/**
 * Extracts matching regular ZIP entries. Actions artifacts are ZIP files. With `maxBytes` (quality
 * reads) the archive is validated strictly and a bad entry becomes an entry-level error that keeps
 * its path, so the caller still sees every match; without it (JUnit) a bad entry fails the archive.
 */
function zipEntries(bytes: Uint8Array, pattern: string, maxBytes: number | undefined, decode: boolean, strict: boolean): Array<{ path: string; content: string; error?: string }> {
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65_557); at -= 1) {
    if (u32(bytes, at) === 0x06054b50) { eocd = at; break; }
  }
  if (eocd < 0) throw new Error("artifact is not a ZIP archive");
  const glob = new Bun.Glob(pattern);
  const decoder = new TextDecoder();
  const matches: Array<{ path: string; compression: number; compressed: number; declared: number; local: number }> = [];
  let at = u32(bytes, eocd + 16);
  const end = at + u32(bytes, eocd + 12);
  if (strict && end > eocd) throw new Error("artifact ZIP central directory is out of range");
  let walked = 0;
  while (at < end) {
    if (strict && at + 46 > end) throw new Error("artifact ZIP central directory is malformed");
    if (u32(bytes, at) !== 0x02014b50) throw new Error("artifact ZIP central directory is malformed");
    const nameLength = u16(bytes, at + 28);
    const extraLength = u16(bytes, at + 30);
    const commentLength = u16(bytes, at + 32);
    const path = decoder.decode(bytes.slice(at + 46, at + 46 + nameLength));
    const entry = { path, compression: u16(bytes, at + 10), compressed: u32(bytes, at + 20), declared: u32(bytes, at + 24), local: u32(bytes, at + 42) };
    at += 46 + nameLength + extraLength + commentLength;
    walked += 1;
    if (glob.match(path)) matches.push(entry);
  }
  if (strict && (at !== end || walked !== u16(bytes, eocd + 10))) throw new Error("artifact ZIP central directory does not match its declared entries");
  const utf8 = strict ? new TextDecoder("utf-8", { fatal: true }) : decoder;
  const entries: Array<{ path: string; content: string; error?: string }> = [];
  // Once a quality read is ambiguous only the count and paths matter, so nothing is inflated.
  if (strict && (matches.length > 1 || !decode)) {
    return matches.map(({ path }) => ({ path, content: "", error: `artifact entry ${path} is not read because the report is ambiguous` }));
  }
  for (const { path, compression, compressed, declared, local } of matches) {
    try {
      const tooLarge = { path, content: "", error: `artifact entry ${path} is larger than the ${maxBytes} byte limit` };
      if (maxBytes !== undefined && declared > maxBytes) { entries.push(tooLarge); continue; }
      if (u32(bytes, local) !== 0x04034b50) throw new Error(`artifact entry ${path} is malformed`);
      const localName = u16(bytes, local + 26);
      const localExtra = u16(bytes, local + 28);
      const data = bytes.slice(local + 30 + localName + localExtra, local + 30 + localName + localExtra + compressed);
      if (compression !== 0 && compression !== 8) throw new Error(`artifact entry ${path} uses unsupported ZIP compression`);
      let content: Uint8Array = data;
      if (compression === 8) {
        try {
          content = maxBytes === undefined ? inflateRawSync(data) : inflateRawSync(data, { maxOutputLength: maxBytes });
        } catch (error) {
          if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") { entries.push(tooLarge); continue; }
          throw error;
        }
      }
      if (maxBytes !== undefined && content.length > maxBytes) { entries.push(tooLarge); continue; }
      try {
        entries.push({ path, content: utf8.decode(content) });
      } catch {
        entries.push({ path, content: "", error: `artifact entry ${path} is not valid UTF-8` });
      }
    } catch (error) {
      if (!strict) throw error;
      entries.push({ path, content: "", error: `artifact entry ${path} is not readable: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return entries;
}

/** The change-triggering events a workflow listens to (`on` as a string, list or map). Branch filters are ignored. */
function changeEvents(source: string): string[] {
  let on: unknown;
  try { on = (parseYaml(source) as { on?: unknown } | null)?.on; } catch { return []; }
  const events = typeof on === "string" ? [on]
    : Array.isArray(on) ? on.filter((event): event is string => typeof event === "string")
    : on && typeof on === "object" ? Object.keys(on) : [];
  return events.filter((event) => CHANGE_EVENTS.includes(event));
}

/** The workflow run a check's details link points at (`/actions/runs/<id>/job/<id>`); a job rerun keeps it. */
function workflowRun(url: string | null | undefined): { group?: string } {
  const id = /\/actions\/runs\/(\d+)(?:\/|$)/.exec(url ?? "")?.[1];
  return id === undefined ? {} : { group: id };
}

const REJECTION_REASON = {
  "401": "the GitHub credentials are invalid or expired; renew the token or app credentials with the Actions write permission",
  "403": "the token cannot rerun checks; grant the Actions write permission to the GitHub token or app",
  "404": "the job no longer exists or the token cannot see it",
  "422": "the job cannot be rerun in its current state, for example it is still running or too old to rerun",
} as const;

/** GitHub Actions adapter. GitHub vocabulary stays at this provider boundary. */
export class GitHubActionsCiProvider implements CiProvider {
  readonly #started = new Map<string, number>();
  readonly #definitions = new Map<string, CiDefinition>();

  constructor(
    private readonly github: GitHubAdapter,
    private readonly triggers: GitHubActionsTrigger[] = [],
  ) {}

  async start(change: CiChange, commit: string, retryWindowMs: number, now: number): Promise<string[]> {
    const present: GitHubActionsTrigger[] = [];
    for (const trigger of this.triggers) {
      if (await this.github.workflowExists(change.repository, trigger.workflow, commit)) present.push(trigger);
    }
    const replaced = new Set(present.flatMap((trigger) => trigger.replaces));
    const configured = present.filter((trigger) => !replaced.has(trigger.label));
    const runs = await this.list(change, commit);
    const waiting: string[] = [];
    for (const trigger of configured) {
      const existing = runs.find((run) => run.name === trigger.check);
      if (existing && existing.state !== "skipped") continue;
      const key = `${change.repository}#${change.changeId}@${commit}:${trigger.label}`;
      const last = this.#started.get(key);
      if (last === undefined || now - last >= retryWindowMs) {
        await this.github.retriggerLabel(change.repository, Number(change.changeId), trigger.label);
        this.github.awaitCheck(change.repository, commit, trigger.check);
        this.#started.set(key, now);
      }
      waiting.push(trigger.check);
    }
    return waiting;
  }

  async startCheck(change: CiChange, commit: string, checkName: string): Promise<void> {
    const trigger = this.triggers.find((candidate) => candidate.check === checkName);
    if (!trigger) throw new CiStartRefusedError(`no configured trigger names the check ${checkName}`);
    if (!(await this.github.workflowExists(change.repository, trigger.workflow, commit))) {
      throw new CiStartRefusedError(`the workflow ${trigger.workflow} of the trigger for ${checkName} is not present at ${commit}`);
    }
    const existing = (await this.list(change, commit)).find((run) => run.name === checkName);
    if (existing && existing.state !== "skipped") throw new CiStartRefusedError(`the check ${checkName} already ran or is running on ${commit}`);
    await this.github.retriggerLabel(change.repository, Number(change.changeId), trigger.label);
    this.github.awaitCheck(change.repository, commit, trigger.check);
  }

  async list(change: CiChange, commit: string): Promise<CiRun[]> {
    const runs = await this.github.listCheckRuns(change.repository, commit, Number(change.changeId));
    const latest = new Map<string, { raw: GitHubCheckRun; run: CiRun; skipped: boolean; order: number }>();
    for (const raw of runs) {
      const run = this.#toRun(raw);
      const order = raw.id;
      const current = latest.get(run.name);
      const isSkipped = skipped(run);
      if (!current || (current.skipped && !isSkipped) || (current.skipped === isSkipped && order > current.order)) {
        latest.set(run.name, { raw, run, skipped: isSkipped, order });
      }
    }
    const selected = await this.#markOpen(change, commit, await this.#markNeverStarted(change, [...latest.values()]));
    return selected.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The newest result of each wanted check within its own invocation, whatever its state: a skipped rerun is a result too. */
  async invocations(change: CiChange, commit: string, wanted: ReadonlyArray<{ name: string; group: string }>): Promise<CiRun[]> {
    const runs = await this.github.listCheckRuns(change.repository, commit, Number(change.changeId));
    const found: Array<{ raw: GitHubCheckRun; run: CiRun }> = [];
    for (const { name, group } of wanted) {
      const newest = runs
        .filter((raw) => raw.name === name && workflowRun(raw.details_url).group === group)
        .sort((a, b) => b.id - a.id)[0];
      if (newest) found.push({ raw: newest, run: this.#toRun(newest) });
    }
    return this.#markOpen(change, commit, await this.#markNeverStarted(change, found));
  }

  /** Flags the failed or cancelled runs whose workflow run has not completed; the workflow runs are read only when there is one to ask about. */
  async #markOpen(change: CiChange, commit: string, runs: CiRun[]): Promise<CiRun[]> {
    const asked = runs.filter((run) => (run.state === "failed" || run.state === "cancelled") && run.hasLog && run.group !== undefined);
    if (asked.length === 0) return runs;
    const open = new Set((await this.github.listWorkflowRuns(change.repository, commit)).filter((candidate) => candidate.status !== "completed").map((candidate) => String(candidate.id)));
    return runs.map((run) => asked.includes(run) && open.has(run.group!) ? { ...run, invocationOpen: true } : run);
  }

  #toRun(raw: GitHubCheckRun): CiRun {
    return {
      id: String(raw.id),
      name: raw.name,
      url: raw.details_url,
      state: neutralState(raw.status, raw.conclusion),
      canRerun: raw.app?.slug === "github-actions" && canRerun(raw.status, raw.conclusion),
      hasLog: raw.app?.slug === "github-actions",
      startedAt: raw.started_at ?? null,
      completedAt: raw.completed_at ?? null,
      ...workflowRun(raw.details_url),
    };
  }

  async #markNeverStarted(change: CiChange, entries: Array<{ raw: GitHubCheckRun; run: CiRun }>): Promise<CiRun[]> {
    return Promise.all(entries.map(async ({ raw, run }) => {
      if (run.state !== "failed" || raw.app?.slug !== "github-actions") return run;
      const job = await this.github.githubActionsJob(change.repository, raw.id);
      if (!neverStarted(job)) return run;
      const annotations = await this.github.checkRunAnnotations(change.repository, raw.id);
      const annotation = annotations
        .map((candidate) => candidate.message?.trim())
        .find((message): message is string => Boolean(message)) ?? null;
      return { ...run, neverStarted: { annotation } };
    }));
  }

  async rerun(change: CiChange, runId: string): Promise<void> {
    try {
      await this.github.rerunJob(change.repository, Number(runId));
    } catch (error) {
      // Only a definite refusal is acted on. A rate limit was refused before it did anything; an authentication,
      // permission or state rejection cannot be fixed by retrying. Any other failure (a 5xx, a lost response)
      // may follow an accepted request, so it is rethrown unchanged.
      if (error instanceof GitHubTransportError) {
        const text = `${error.stderr} ${error.message}`;
        const status = /\(HTTP (\d{3})\)/.exec(text)?.[1];
        if (status === "429" || (status === "403" && /rate limit/i.test(text)) || (status === undefined && /skipped: GitHub rate limit, paused/.test(error.message))) {
          throw new CiRerunDeferredError("GitHub rate-limited the rerun request");
        }
        // A job cannot be rerun while its workflow run is going: that is a matter of time, not of permission.
        if (status === "403" && /already running|in progress|still running/i.test(text)) {
          throw new CiRerunDeferredError("GitHub refused the rerun because the workflow run is still in progress", true);
        }
        if (status === "401" || status === "403" || status === "404" || status === "422") {
          throw new CiRerunRejectedError(`GitHub refused the rerun (HTTP ${status}): ${REJECTION_REASON[status]}`);
        }
      }
      throw error;
    }
  }

  async log(change: CiChange, runId: string, lines = 200): Promise<string> {
    return focusGitHubActionsLog(await this.github.jobLog(change.repository, Number(runId), changeNumber(change)), lines);
  }

  async fullLog(change: CiChange, runId: string): Promise<string> {
    return this.github.jobLog(change.repository, Number(runId), changeNumber(change));
  }

  async linked(repository: string, reference: string): Promise<CiLinkedTarget> {
    const text = reference.trim();
    const job = /\/actions\/runs\/\d+\/job\/(\d+)|\/actions\/jobs\/(\d+)|^(\d+)$/.exec(text);
    const attempt = /\/actions\/runs\/(\d+)\/attempts\/(\d+)/.exec(text);
    const run = /\/actions\/runs\/(\d+)\/?(?:[?#].*)?$/.exec(text);
    try {
      if (job) {
        const id = Number(job[1] ?? job[2] ?? job[3]);
        return { kind: "job", jobs: [linkedJob(await this.github.githubActionsJob(repository, id), id)] };
      }
      if (attempt || run) {
        const found = attempt ?? run!;
        const jobs = await this.github.workflowRunJobs(repository, Number(found[1]), attempt ? Number(attempt[2]) : undefined);
        return { kind: "run", jobs: jobs.map((entry) => linkedJob(entry, entry.id ?? 0)) };
      }
    } catch (error) {
      if (error instanceof GitHubTransportError && /\b404\b|Not Found/i.test(`${error.stderr} ${error.message}`)) {
        throw new CiLinkNotFoundError(`${text} is not a job or run of ${repository}`);
      }
      throw error;
    }
    throw new CiLinkNotFoundError(`${text} is not a job or run of ${repository}: give a job or run URL, or a job id`);
  }

  async checkIdentity(change: CiChange, run: CiRun): Promise<string | null> {
    const job = await this.github.githubActionsJob(change.repository, Number(run.id));
    return job.workflow_name ? `${job.workflow_name}\u0000${run.name}` : null;
  }

  async baseCommit(change: CiChange, headCommit: string): Promise<string | null> {
    return this.github.pullRequestMergeBase(change.repository, Number(change.changeId), headCommit);
  }

  async reports(change: CiChange, commit: string, runs: readonly CiRun[], locator: CiTestReportLocator, options: CiReportReadOptions = {}): Promise<CiTestReport[]> {
    const reports: CiTestReport[] = [];
    const { workflowIds, attemptStarts } = await this.#attempts(change, runs);
    const workflowRuns = await this.github.listWorkflowRuns(change.repository, commit);
    for (const run of workflowRuns.filter((candidate) => workflowIds.has(candidate.id) && candidate.status === "completed" && candidate.head_sha === commit)) {
      const artifacts = await this.github.listWorkflowArtifacts(change.repository, run.id);
      for (const artifact of artifacts.filter((candidate) => candidate.name === locator.artifact && !candidate.expired)) {
        const archive = await this.github.downloadWorkflowArtifact(change.repository, artifact.id);
        // A rerun leaves the artifact of the attempt before it in place: one made before this attempt's jobs started is not theirs.
        const made = artifact.created_at ? Date.parse(artifact.created_at) : Number.NaN;
        // Only the jobs the provider says belong to this attempt date it: a sibling job left over from an earlier attempt does not.
        const started = attemptStarts.get(run.id)?.get(run.run_attempt ?? 1);
        const earlier = (run.run_attempt ?? 1) > 1 && (Number.isNaN(made) || started === undefined || made < started);
        try {
          for (const report of zipEntries(archive, locator.path, options.maxBytes, reports.length === 0, readsStrictly(options))) reports.push({ runId: String(run.id), artifactId: String(artifact.id), ...(run.run_attempt === undefined ? {} : { attempt: String(run.run_attempt) }), ...(earlier ? { stale: true } : {}), ...report });
        } catch (error) {
          reports.push({
            runId: String(run.id),
            artifactId: String(artifact.id),
            path: locator.path,
            content: "",
            error: `artifact ${artifact.name} is not a readable ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
    }
    return reports;
  }

  /** The workflow runs of the given jobs, and when each attempt's jobs started (an artifact made before that belongs to an earlier attempt). */
  async #attempts(change: CiChange, runs: readonly CiRun[]): Promise<{ workflowIds: Set<number>; attemptStarts: Map<number, Map<number, number>> }> {
    const workflowIds = new Set<number>();
    const attemptStarts = new Map<number, Map<number, number>>();
    for (const run of runs.filter((candidate) => candidate.hasLog)) {
      const job = await this.github.githubActionsJob(change.repository, Number(run.id));
      if (job.run_id === undefined) continue;
      workflowIds.add(job.run_id);
      const started = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
      // A job whose own attempt the provider does not say dates nothing.
      if (Number.isNaN(started) || job.run_attempt === undefined) continue;
      const byAttempt = attemptStarts.get(job.run_id) ?? new Map<number, number>();
      byAttempt.set(job.run_attempt, Math.min(byAttempt.get(job.run_attempt) ?? Infinity, started));
      attemptStarts.set(job.run_id, byAttempt);
    }
    return { workflowIds, attemptStarts };
  }

  /** Workflow files at the commit that run for a change, plus configured label triggers whose workflow exists. */
  async definitions(change: CiChange, commit: string): Promise<CiDefinition> {
    const key = `${change.repository}@${commit}`;
    const cached = this.#definitions.get(key);
    if (cached) return cached;
    let files: string[] | null;
    const applicable: string[] = [];
    try {
      files = await this.github.listWorkflowFiles(change.repository, commit);
      for (const file of (files ?? []).filter((name) => /\.ya?ml$/.test(name))) {
        const events = changeEvents(await this.github.workflowSource(change.repository, file, commit));
        if (events.length > 0) applicable.push(`${file} (${events.join(", ")})`);
      }
    } catch (error) {
      return { defined: false, provable: false, summary: `Could not read the workflows at ${commit.slice(0, 7)}: ${error instanceof Error ? error.message : String(error)}` };
    }
    const present = new Set(files ?? []);
    const triggers = this.triggers.filter((trigger) => present.has(trigger.workflow)).map((trigger) => `label ${trigger.label} -> ${trigger.workflow}`);
    const parts = [...applicable.map((entry) => `workflow ${entry}`), ...triggers.map((entry) => `trigger ${entry}`)];
    const result: CiDefinition = parts.length > 0
      ? { defined: true, provable: true, summary: parts.join("; ") }
      : { defined: false, provable: true, summary: files === null ? "No .github/workflows directory" : "No workflow runs for pull requests or pushes" };
    this.#definitions.set(key, result);
    return result;
  }
}
