// What the checks of a repository's working environment say now, for the dashboard and `conveyor doctor`.

import type { EnvironmentStore } from "../db/ports";

export interface EnvironmentSummary {
  /** Failed while a problem is open; unchecked until a check completed. */
  status: "healthy" | "failed" | "unchecked";
  problems: Array<{ prerequisite: string; detail: string; engineMessage?: string; workerId: string; openedAt: string }>;
  /** When the last conclusive check completed; null when none did. */
  checkedAt: string | null;
}

export function environmentSummary(store: Partial<EnvironmentStore>, repositoryId: string): EnvironmentSummary {
  const checks = store.environmentChecks?.();
  if (!checks) return { status: "unchecked", problems: [], checkedAt: null };
  const problems = checks.openProblems(repositoryId).map(({ prerequisite, detail, engineMessage, workerId, openedAt }) => ({ prerequisite, detail, ...(engineMessage === null ? {} : { engineMessage }), workerId, openedAt }));
  const checkedAt = checks.lastConclusiveAt(repositoryId);
  return { status: problems.length > 0 ? "failed" : checkedAt === null ? "unchecked" : "healthy", problems, checkedAt };
}
