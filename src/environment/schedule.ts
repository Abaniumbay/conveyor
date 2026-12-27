// When an environment is checked again. The values are documented in docs/operations.md and a test keeps both equal.

/** A healthy environment is checked again this long after its last completed check. */
export const RECHECK_HEALTHY_MS = 24 * 60 * 60_000;
/** While a problem is open, the failed check is tried again this often. */
export const RETRY_PROBLEM_MS = 5 * 60_000;
/** A check that is not done after this long ends inconclusive. */
export const CHECK_TIME_LIMIT_MS = 2 * 60_000;

export interface Standing {
  /** When the environment's last check completed; null when it never was checked. */
  completedAt: string | null;
  result: "healthy" | "failed" | "inconclusive" | null;
  /** Whether a problem is open for it. */
  problem: boolean;
}

/** Whether an environment is due for a check at `now`: never checked, a problem retried at its interval, a healthy one after 24 hours. */
export function checkDue(standing: Standing, now: number): boolean {
  if (standing.completedAt === null) return true;
  const since = now - Date.parse(standing.completedAt);
  if (standing.problem) return since >= RETRY_PROBLEM_MS;
  // Inconclusive without a problem says nothing: it is tried again at the retry interval.
  if (standing.result === "inconclusive") return since >= RETRY_PROBLEM_MS;
  return since >= RECHECK_HEALTHY_MS;
}

/** The service looks for environments that are due this often; the intervals above decide which are. */
export const ENVIRONMENT_PASS_MS = 30_000;
