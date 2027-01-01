/** A configured id (a stage, a runner, a state) as words: `needs-input` reads "Needs Input", `ci` reads "CI". */
export function displayName(value: string): string {
  const acronyms = new Set(["api", "ci", "qa", "sre", "ui", "ux"]);
  return value
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => acronyms.has(part.toLowerCase())
      ? part.toUpperCase()
      : `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

export function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

function formatTokens(count: number): string {
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (count >= size) {
      const scaled = count / size;
      return `${scaled >= 10 ? Math.round(scaled) : scaled.toFixed(1)}${unit}`;
    }
  }
  return String(count);
}

/** How a dollar amount of runs is labelled wherever it is shown. */
export const PRICE_UNKNOWN = "price unknown";
export const ESTIMATE_NOTE = "(estimate at API prices, not a subscription charge)";
export const ESTIMATE_INCOMPLETE = "(estimate at API prices, incomplete: some runs have no price)";

/**
 * Usage of a set of runs for the board: tokens always, prefixed with the dollar amount the runs reported. The amount is an
 * estimate at API prices, not what a subscription pays; a total with unpriced runs is marked incomplete, and one with none
 * priced says "price unknown".
 */
export function formatUsage(usage: {
  runs: number;
  amount: number;
  unavailableRuns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}): string | null {
  if (usage.runs === 0) return null;
  const cached = usage.cachedTokens > 0 ? ` (${formatTokens(usage.cachedTokens)} cached)` : "";
  const parts = [
    `${formatTokens(usage.inputTokens)} in${cached}`,
    `${formatTokens(usage.outputTokens)} out`,
    `${usage.runs} run${usage.runs === 1 ? "" : "s"}`,
  ];
  if (usage.unavailableRuns >= usage.runs) parts.unshift(PRICE_UNKNOWN);
  else parts.unshift(`$${usage.amount.toFixed(4)} ${usage.unavailableRuns > 0 ? ESTIMATE_INCOMPLETE : ESTIMATE_NOTE}`);
  return parts.join(" · ");
}

/**
 * A stop reason short enough for a list: its first paragraph, cut at `limit` characters. Some
 * reasons carry whole log excerpts after that; the item's own view shows them in full.
 */
export function reasonSummary(reason: string, limit = 280): string {
  const first = reason.trim().split(/\n\s*\n/)[0]!.replace(/\s+/g, " ").trim();
  return first.length <= limit ? first : `${first.slice(0, limit - 1).trimEnd()}…`;
}

/** How long ago a report was, against `now` (both ISO times): "just now" under a minute and for a time ahead of `now`. */
export function formatAge(at: string, now: string): string {
  const seconds = (Date.parse(now) - Date.parse(at)) / 1_000;
  if (!Number.isFinite(seconds) || seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/** A load of one thread averaged over a minute as a percentage of the machine; null when it is not a usable number. */
export function formatCpuLoad(load: number | undefined | null): string | null {
  return typeof load === "number" && Number.isFinite(load) && load >= 0 ? `${Math.round(load * 100)}%` : null;
}
