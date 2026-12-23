// Retention of finished work (settings.retention): run events and per-run artifact directories of
// runs whose item is closed or done, once older than the configured age. Terminal run
// homes are reclaimed independently, even for open items; running homes are never touched. Service
// log retention is separate (settings.logging).

import { lstat, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import { restoreDirectoryAccess } from "../core/directory-access";
import type { ContextHistoryStore, DeliveryLogStore, EventStore, MirrorStore, RunLogStore } from "../db/ports";
import { TRACE_RETENTION_MS } from "../db/event-log";

export interface RetentionPolicy {
  /** Run events older than this are deleted; null keeps them. */
  runHistoryMs: number | null;
  /** Per-run artifact directories older than this are deleted; null keeps them. */
  artifactsMs: number | null;
  /** Superseded context versions of items finished this long ago are deleted; null or absent keeps them. */
  contextHistoryMs?: number | null;
}

export interface RetentionReport {
  dryRun: boolean;
  runHistory: { runs: number; events: number };
  artifacts: { directories: number; bytes: number };
  /** Per-run sanitized homes, reclaimed independently of artifact and event retention. */
  homes: { directories: number; bytes: number; failures: string[] };
  /** Recorded events older than `settings.events.retention`. */
  eventLog: { events: number };
  /** Stored webhook deliveries older than `settings.retention.webhookDeliveries`. */
  webhookDeliveries: { deliveries: number };
  /** Superseded context versions of finished items older than `settings.retention.contextHistory`. */
  contextHistory: { versions: number };
  /** Cached GitHub reads older than `settings.retention.githubMirror` that only finished work owns. */
  githubMirror: { entries: number };
}

async function size(target: string): Promise<number> {
  const info = await lstat(target).catch(() => null);
  if (!info) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(target).catch(() => [] as string[])) total += await size(path.join(target, entry));
  return total;
}

/** Apparent size without following a symlink outside the selected private home. */
async function homeSize(target: string): Promise<number> {
  const info = await lstat(target);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(target)) total += await homeSize(path.join(target, entry));
  return total;
}

/** Removes a run's artifact directory, private home included; absent is fine. Run ids never leave the artifacts directory. */
export async function removeRunArtifacts(artifacts: string, runId: string): Promise<void> {
  const selected = runHome(artifacts, runId);
  if (!selected) throw new Error(`run id ${runId} does not name an artifact directory`);
  try {
    await restoreDirectoryAccess(selected.directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await rm(selected.directory, { recursive: true, force: true });
}

function runHome(artifacts: string, runId: string): { directory: string; home: string } | null {
  const root = path.resolve(artifacts);
  const directory = path.resolve(root, runId);
  const home = path.resolve(directory, "home");
  return path.dirname(directory) === root && path.dirname(home) === directory ? { directory, home } : null;
}

/** The longest a delivery may be redelivered after it was first received; deliveries inside it are never pruned. */
const REDELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The most rows one deletion transaction removes. */
export const RETENTION_BATCH_SIZE = 1_000;

/**
 * The shared batch contract of retention: each `deleteBatch` call deletes at most the limit and commits; between
 * full batches the pass yields to the event loop (a timer, so queued control work and I/O run) and the next batch
 * judges eligibility again. Stops at the first short batch; an interrupted pass leaves only whole batches deleted.
 */
export async function pruneInBatches(deleteBatch: (limit: number) => number): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = deleteBatch(RETENTION_BATCH_SIZE);
    total += deleted;
    if (deleted < RETENTION_BATCH_SIZE) return total;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** Stored webhook deliveries retention removes (or, on a dry run, would remove); the redelivery window is already applied to `cutoff`. */
async function retainWebhookDeliveries(store: DeliveryLogStore, cutoff: Date, dryRun: boolean): Promise<number> {
  const before = cutoff.toISOString();
  return dryRun ? store.countSourceEventsBefore(before) : pruneInBatches((limit) => store.pruneSourceEventsBatch(before, limit));
}

/** Superseded context versions of items finished `ageMs` or longer before `now` that retention removes (or, on a dry run, would remove). */
async function retainContextHistory(store: ContextHistoryStore, ageMs: number | null | undefined, now: Date, dryRun: boolean): Promise<number> {
  if (ageMs === undefined || ageMs === null) return 0;
  const before = new Date(now.getTime() - ageMs).toISOString();
  const executions = store.executions();
  return dryRun ? executions.countExpiredContextHistory(before) : pruneInBatches((limit) => executions.pruneContextHistoryBatch(before, limit));
}

/** Cached GitHub reads owned only by finished work, last written `ageMs` or longer before `now`, that retention removes (or, on a dry run, would remove). */
async function retainGithubMirror(store: MirrorStore, ageMs: number | null | undefined, now: Date, dryRun: boolean): Promise<number> {
  if (ageMs === undefined || ageMs === null) return 0;
  const before = new Date(now.getTime() - ageMs).toISOString();
  return dryRun ? store.countGithubMirrorBefore(before) : pruneInBatches((limit) => store.pruneGithubMirrorBatch(before, limit));
}

async function listArtifactEntries(artifacts: string, failures: string[]): Promise<string[]> {
  try {
    return await readdir(artifacts);
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) {
      failures.push(`artifact directory: ${error instanceof Error ? error.message : String(error)}`);
    }
    return [];
  }
}

export async function applyRetention(input: {
  store: RunLogStore & DeliveryLogStore & EventStore & ContextHistoryStore & MirrorStore;
  artifacts: string;
  policy: RetentionPolicy;
  /** How long the event log keeps events; null keeps them all. */
  eventsMs?: number | null;
  /** How long stored webhook deliveries are kept; null keeps them all. */
  webhookDeliveriesMs?: number | null;
  /** How long cached GitHub reads owned only by finished work are kept; null keeps them all. */
  githubMirrorMs?: number | null;
  now?: Date;
  dryRun?: boolean;
}): Promise<RetentionReport> {
  const now = input.now ?? new Date();
  const dryRun = input.dryRun === true;
  const report: RetentionReport = {
    dryRun,
    runHistory: { runs: 0, events: 0 },
    artifacts: { directories: 0, bytes: 0 },
    homes: { directories: 0, bytes: 0, failures: [] },
    eventLog: { events: 0 },
    webhookDeliveries: { deliveries: 0 },
    contextHistory: { versions: 0 },
    githubMirror: { entries: 0 },
  };
  const selectedHomeBytes = new Map<string, number>();
  const reportHomeFailure = (runId: string, error: unknown) => {
    const failure = `${runId}: ${error instanceof Error ? error.message : String(error)}`;
    if (dryRun || input.store.recordTerminalHomeReclamationFailure(runId)) report.homes.failures.push(failure);
  };
  const artifactEntries = await listArtifactEntries(input.artifacts, report.homes.failures);
  for (const runId of artifactEntries) {
    const run = input.store.getRun(runId);
    if (!run || run.status === "running" || run.finishedAt === null) continue;
    const selected = runHome(input.artifacts, run.id);
    if (!selected) continue;
    try {
      const directory = await lstat(selected.directory);
      if (!directory.isDirectory()) {
        reportHomeFailure(run.id, "run artifact directory is not a directory");
        continue;
      }
      await lstat(selected.home);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
        if (!dryRun) input.store.clearTerminalHomeReclamationFailure(run.id);
        continue;
      }
      reportHomeFailure(run.id, error);
      continue;
    }
    const { home } = selected;
    if (dryRun) {
      let bytes: number;
      try {
        bytes = await homeSize(home);
      } catch (error) {
        reportHomeFailure(run.id, error);
        continue;
      }
      report.homes.directories += 1;
      report.homes.bytes += bytes;
      selectedHomeBytes.set(selected.directory, bytes);
      continue;
    }
    let bytes = 0;
    try {
      await restoreDirectoryAccess(home);
      bytes = await homeSize(home).catch(() => 0);
      await rm(home, { recursive: true, force: false });
      report.homes.directories += 1;
      report.homes.bytes += bytes;
      input.store.clearTerminalHomeReclamationFailure(run.id);
    } catch (error) {
      reportHomeFailure(run.id, error);
    }
  }
  if (input.policy.runHistoryMs !== null) {
    const runs = input.store.listRetiredRuns(new Date(now.getTime() - input.policy.runHistoryMs).toISOString()).filter((run) => run.events > 0);
    report.runHistory = { runs: runs.length, events: runs.reduce((total, run) => total + run.events, 0) };
    if (!dryRun && runs.length > 0) input.store.deleteRunEvents(runs.map((run) => run.id));
  }
  if (input.policy.artifactsMs !== null) {
    const runs = input.store.listRetiredRuns(new Date(now.getTime() - input.policy.artifactsMs).toISOString());
    for (const run of runs) {
      const directory = path.join(input.artifacts, run.id);
      // Run ids are UUIDs: never follow anything that could leave the artifacts directory.
      if (path.dirname(path.resolve(directory)) !== path.resolve(input.artifacts) || !(await stat(directory).catch(() => null))?.isDirectory()) continue;
      report.artifacts.directories += 1;
      const bytes = await size(directory);
      report.artifacts.bytes += dryRun ? Math.max(0, bytes - (selectedHomeBytes.get(path.resolve(directory)) ?? 0)) : bytes;
      if (!dryRun) await rm(directory, { recursive: true, force: true });
    }
  }
  // Traces show recent activity: kept for a day even when the event log keeps everything else longer.
  const tracesBefore = new Date(now.getTime() - TRACE_RETENTION_MS).toISOString();
  if (input.eventsMs !== undefined && input.eventsMs !== null) {
    const before = new Date(now.getTime() - input.eventsMs).toISOString();
    report.eventLog.events = dryRun
      ? input.store.events().countBefore(before)
      : input.store.events().prune(before, before > tracesBefore ? before : tracesBefore);
  } else if (!dryRun) {
    report.eventLog.events = input.store.events().prune("", tracesBefore);
  }
  if (input.webhookDeliveriesMs !== undefined && input.webhookDeliveriesMs !== null) {
    report.webhookDeliveries.deliveries = await retainWebhookDeliveries(input.store, new Date(now.getTime() - Math.max(input.webhookDeliveriesMs, REDELIVERY_WINDOW_MS)), dryRun);
  }
  report.contextHistory.versions = await retainContextHistory(input.store, input.policy.contextHistoryMs, now, dryRun);
  report.githubMirror.entries = await retainGithubMirror(input.store, input.githubMirrorMs, now, dryRun);
  return report;
}
