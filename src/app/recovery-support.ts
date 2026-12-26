// Helpers of autonomous recovery that read configuration and recorded step logs.

import type { ConveyorConfig } from "../config/load";
import type { ConveyorStore } from "../db/store";
import { readScriptLog } from "../tasks/script-log";

/** The check names a pipeline's CI gates ignore: those are not required checks. */
export function ignoredChecksOf(pipeline: unknown): string[] {
  const names = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const entry of value) walk(entry); return; }
    if (typeof value !== "object" || value === null) return;
    for (const [key, entry] of Object.entries(value)) {
      if (key === "ignoreChecks" && Array.isArray(entry)) for (const name of entry) { if (typeof name === "string") names.add(name); }
      else walk(entry);
    }
  };
  walk(pipeline);
  return [...names];
}

/** The complete log of the last script step that ran before the stop, or why there is none. */
export async function readStoppedScriptLog(
  store: Pick<ConveyorStore, "stepExecutions" | "listStageTransitions">,
  artifacts: string,
  issueId: string,
  stopId: string,
): Promise<{ content: string } | { unavailable: string } | null> {
  const stop = store.listStageTransitions(issueId).find((transition) => transition.id === stopId);
  const stoppedAt = stop ? Date.parse(stop.completedAt ?? stop.createdAt) : Number.NaN;
  const candidates = store.stepExecutions().ofItem(issueId)
    .filter((execution) => execution.kind === "script" && execution.finishedAt !== null && (!Number.isFinite(stoppedAt) || Date.parse(execution.finishedAt) <= stoppedAt))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const last = candidates[0];
  if (!last) return null;
  const content = await readScriptLog(artifacts, issueId, last.id);
  return content === null ? { unavailable: `the log of script step ${last.stepId ?? last.id} was not captured or has expired` } : { content };
}

export type { ConveyorConfig };
