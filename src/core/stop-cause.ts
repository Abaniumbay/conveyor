// Why an item stopped: one cause per stop, from a fixed list. The cause is recorded with the stop and a person or the
// Operator can correct it. A stop recorded before causes existed has none; reports label it "Not recorded", which is
// never a value a stop can be given.

export const STOP_CAUSES = [
  "Environment", "Usage limit or login", "CI failure", "Flaky test", "Deploy", "Return limit", "Missing evidence", "Dependency", "Needs a decision", "Other",
] as const;
export type StopCause = (typeof STOP_CAUSES)[number];

export const NOT_RECORDED = "Not recorded";

export const isStopCause = (value: unknown): value is StopCause => typeof value === "string" && (STOP_CAUSES as readonly string[]).includes(value);
