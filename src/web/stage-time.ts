// How long an item worked in each stage and how long it has waited for a person since it stopped. The dashboard's journey and
// `conveyor item show` both read it, so the two never disagree; it takes no DOM and no clock of its own.

/** The part of a stage transition the times need. */
export interface TimedTransition {
  toStage: string | null;
  kind: string;
  createdAt: string;
}

export interface StageTimes {
  /** Seconds the item spent working in each stage, a stopped item's wait left out. */
  seconds: ReadonlyMap<string, number>;
  /** The open wait of an item whose latest move is a stop: the stage it stopped in and the seconds since; null otherwise. */
  waited: { stage: string; seconds: number } | null;
}

/**
 * Each move holds until the next; the time after a stop is the wait for a person, not the stage's own time. A finished item's last
 * move holds no time.
 */
export function stageTimes(transitions: readonly TimedTransition[], now: { state: string }, nowMs: number): StageTimes {
  const finished = now.state === "done" || now.state === "completed";
  const entries = transitions.filter((transition) => transition.toStage).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const seconds = new Map<string, number>();
  let waited: StageTimes["waited"] = null;
  entries.forEach((entry, index) => {
    const start = Date.parse(entry.createdAt);
    const next = entries[index + 1];
    const end = next ? Date.parse(next.createdAt) : finished ? start : nowMs;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    if (entry.kind !== "stopped") { seconds.set(entry.toStage!, (seconds.get(entry.toStage!) ?? 0) + (end - start) / 1000); return; }
    if (!next && !finished) waited = { stage: entry.toStage!, seconds: (end - start) / 1000 };
  });
  return { seconds, waited };
}
