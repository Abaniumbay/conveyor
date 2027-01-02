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
    if (entry.kind === "paused") return;
    if (entry.kind !== "stopped") { seconds.set(entry.toStage!, (seconds.get(entry.toStage!) ?? 0) + (end - start) / 1000); return; }
    if (!next && !finished) waited = { stage: entry.toStage!, seconds: (end - start) / 1000 };
  });
  return { seconds, waited };
}

/** A finished item's whole time in seconds: from its first entry into a stage to the move that reached Done, waits included; null while unfinished. */
export function wholeTime(transitions: readonly TimedTransition[], now: { state: string }): number | null {
  if (now.state !== "done" && now.state !== "completed") return null;
  const sorted = [...transitions].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const first = sorted.find((transition) => transition.toStage);
  const last = sorted.at(-1);
  if (!first || !last) return null;
  const seconds = (Date.parse(last.createdAt) - Date.parse(first.createdAt)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** What sent the item back into a stage it had been in before. */
export type RoundCause =
  | { kind: "review-finding"; text: string; fixes: readonly string[] }
  | { kind: "failed-gate"; gate: string | null; text: string; fixes: readonly string[] }
  | { kind: "person"; actor: string; text: string | null };

/** One stay of an item in a stage: from an entry into it to the next move, a stop's wait left out. */
export interface StageRound {
  seconds: number;
  /** Absent for the first round of a stage. */
  cause?: RoundCause;
}

/** The part of a transition the rounds need beyond the times. */
export interface RoundTransition extends TimedTransition {
  reason?: string | null;
  requiredFixes?: readonly string[];
  /** The gate or step that sent the item back (a correction). */
  gate?: string | null;
  /** Who moved the item, as "Name · Title". */
  actor?: string | null;
}

/** Moves that continue the stay in a stage instead of starting a new one. */
const CONTINUES_ROUND = new Set(["stopped", "paused", "resumed", "restarted"]);
/** The titles of Conveyor's own actors; a return made by anyone else is a person's. */
const SYSTEM_ACTOR = /·\s*(Orchestrator|Script|AI Agent)$/;

function roundCause(entry: RoundTransition): RoundCause {
  const text = entry.reason?.trim() || "";
  const fixes = entry.requiredFixes ?? [];
  const gate = entry.gate ?? null;
  if (gate !== null && /finding/i.test(gate)) return { kind: "review-finding", text, fixes };
  if (gate === null && entry.actor && !SYSTEM_ACTOR.test(entry.actor)) return { kind: "person", actor: entry.actor, text: text || null };
  return { kind: "failed-gate", gate, text, fixes };
}

/**
 * The rounds of each stage, oldest first: one per entry into the stage, with the working time of that stay and, for every round after
 * the first, what sent the item back. The seconds of a stage's rounds add up to its time in `stageTimes`.
 */
export function stageRounds(transitions: readonly RoundTransition[], now: { state: string }, nowMs: number): ReadonlyMap<string, readonly StageRound[]> {
  const finished = now.state === "done" || now.state === "completed";
  const entries = transitions.filter((transition) => transition.toStage).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const rounds = new Map<string, StageRound[]>();
  let open: StageRound | null = null;
  entries.forEach((entry, index) => {
    const stage = entry.toStage!;
    const list = rounds.get(stage) ?? [];
    if (!open || !CONTINUES_ROUND.has(entry.kind) || open !== list.at(-1)) {
      open = { seconds: 0, ...(list.length > 0 ? { cause: roundCause(entry) } : {}) };
      list.push(open);
      rounds.set(stage, list);
    }
    const start = Date.parse(entry.createdAt);
    const next = entries[index + 1];
    const end = next ? Date.parse(next.createdAt) : finished ? start : nowMs;
    if (entry.kind !== "stopped" && entry.kind !== "paused" && Number.isFinite(start) && Number.isFinite(end) && end > start) open.seconds += (end - start) / 1000;
  });
  return rounds;
}
