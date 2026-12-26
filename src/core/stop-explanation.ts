// What an owner is told about a stopped item (#1067): what happened, why, what it holds up, who has to
// act and the options to choose from. The Operator writes the words the owner reads about the stop; Conveyor
// writes everything that states what an option does, the list of items that wait, and the fallback used
// when no explanation exists. Nothing here reads the database: callers pass what it needs.

import type { ConveyorConfig } from "../config/load";
import type { ItemStore, JournalStore } from "../db/ports";

export const STOPPED_STATES = ["blocked", "error", "needs-intervention", "rejected"] as const;
export type StoppedState = (typeof STOPPED_STATES)[number];

export const OPTION_KINDS = ["retry-now", "retry-later", "return", "pause"] as const;
export type OptionKind = (typeof OPTION_KINDS)[number];

export const CERTAINTIES = ["certain", "likely", "unknown"] as const;
export type Certainty = (typeof CERTAINTIES)[number];

export const MAX_RETRY_LATER_MINUTES = 24 * 60;

/** An option as the Operator records it: only words about cost and reason; what it does comes from kind and parameters. */
export interface RecordedOption {
  label: string;
  kind: OptionKind;
  recommended: boolean;
  recommendedReason?: string | undefined;
  cost: string;
  delayMinutes?: number | undefined;
  stage?: string | undefined;
}

export interface RecordedExplanation {
  whatHappened: string;
  cause: string;
  certainty: Certainty;
  holdsUp: string;
  whoActs: string;
  options: RecordedOption[];
}

/** One option as every surface shows it. `action` is written by Conveyor. */
export interface ExplanationOption {
  id: string;
  label: string;
  kind: OptionKind;
  action: string;
  cost: string;
  recommended: boolean;
  recommendedReason: string | null;
  delayMinutes: number | null;
  stage: string | null;
}

export interface StopExplanationView {
  stopId: string;
  /** Whether the Operator wrote it or Conveyor's fixed wording stands in. */
  source: "operator" | "fallback";
  whatHappened: string;
  /** The whole why part, as a sentence a reader can take as it is. */
  why: string;
  certainty: Certainty;
  /** The cause as recorded; null when it is not known (an unknown cause is never presented as one). */
  cause: string | null;
  holdsUp: { waiting: string[]; summary: string };
  whoActs: string;
  /** When a chosen retry-later will run; null when none waits. */
  retryAt: string | null;
  options: ExplanationOption[];
}

const FALLBACK_SENTENCES: Record<StoppedState, string> = {
  blocked: "The item is blocked and cannot go on until something it needs is put right.",
  error: "The item stopped because a step failed with an error.",
  "needs-intervention": "The item stopped and needs a person to look at it before it can continue.",
  rejected: "The item was turned down and will not continue by itself.",
};

export function isStoppedState(state: string | null): state is StoppedState {
  return state !== null && (STOPPED_STATES as readonly string[]).includes(state);
}

/** The fixed plain sentence for a stopped state; it never repeats the technical reason. */
export function fallbackSentence(state: StoppedState): string {
  return FALLBACK_SENTENCES[state];
}

/** The why part: the cause with how sure Conveyor is, or the statement that it is not known. */
export function whyText(cause: string, certainty: Certainty): string {
  if (certainty === "unknown") return "The cause is not known. Open the technical reason for the details.";
  return `${certainty === "certain" ? "Cause (certain)" : "Likely cause"}: ${cause.trim()}`;
}

export function formatDelay(minutes: number): string {
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** What choosing the option does, from its kind and parameters only. */
export function actionText(option: { kind: OptionKind; delayMinutes?: number | null | undefined; stage?: string | null | undefined }, stoppedStage: string | null): string {
  const where = stoppedStage ? `the ${stoppedStage} stage` : "its stage";
  switch (option.kind) {
    case "retry-now":
      return `Runs ${where} again now. The agent gets this choice and your note.`;
    case "retry-later":
      return `Waits ${formatDelay(option.delayMinutes ?? 0)}, then runs ${where} again if the item is still stopped at that point. The agent gets this choice and your note.`;
    case "return":
      return `Sends the item back to the ${option.stage ?? "earlier"} stage. Its agent gets this choice and your note.`;
    case "pause":
      return "Pauses the item and keeps its branch, change request and history. Nothing is closed or deleted; resume it when you are ready.";
  }
}

/**
 * The id an option has while its stop is current. It depends on the stop and on the revision of the explanation
 * it belongs to (the recorded options, or the fallback), so a control rendered for an earlier revision or an
 * earlier stop never selects another option.
 */
export function optionId(stopId: string, index: number, revision = ""): string {
  let hash = 5381;
  for (const char of `${stopId}\u0000${revision}`) hash = ((hash * 33) ^ char.codePointAt(0)!) >>> 0;
  return `${hash.toString(36).padStart(6, "0").slice(-6)}-${index + 1}`;
}

export interface FallbackContext { stage: string | null; repeated: boolean }

const fallbackRevision = (context: FallbackContext) => `fallback:${context.repeated}`;

/** Conveyor's explanation when none was recorded: retry now (or pause after a repeated stop) and pause. */
export function fallbackOptions(stopId: string, context: FallbackContext): ExplanationOption[] {
  const retry: ExplanationOption = {
    id: optionId(stopId, 0, fallbackRevision(context)), label: "Retry now", kind: "retry-now", action: actionText({ kind: "retry-now" }, context.stage),
    cost: "Uses another agent run, and the same stop may come back.", recommended: !context.repeated,
    recommendedReason: context.repeated ? null : "Nothing is known yet that would make a fresh attempt worse, and finished work is kept if it stops again.",
    delayMinutes: null, stage: null,
  };
  const pause: ExplanationOption = {
    id: optionId(stopId, 1, fallbackRevision(context)), label: "Pause", kind: "pause", action: actionText({ kind: "pause" }, context.stage),
    cost: "Nothing moves until you resume the item.", recommended: context.repeated,
    recommendedReason: context.repeated ? "The same stop came back after a retry with nothing changed, so another retry is unlikely to help." : null,
    delayMinutes: null, stage: null,
  };
  return [retry, pause];
}

// --- What the recorder refuses ---------------------------------------------------------------

export interface RecordContext {
  /** The ids of the item's review findings. */
  findingIds: readonly string[];
  /** Every task and tool name of the catalogue. */
  taskNames: readonly string[];
  /** The stages before the stopped one, in the item's pipeline. */
  earlierStages: readonly string[];
  /** The same stage stopped again after a retry with the change unchanged. */
  repeated: boolean;
}

const CRITERION_NUMBER = /\bAC-\d+\b/;
/** Words with which the Operator would claim that other work waits; Conveyor reads that from its recorded dependencies. */
const WAITING_CLAIM = /\b(wait(s|ing|ed)?|blocks?|blocking|blocked|depend(s|ing|ent|ents|encies)?|held up|holds? up)\b/i;
const COMMIT_HASH = /\b[0-9a-f]{7,40}\b/i;

/** The owner-facing texts of an explanation, as `[where, text]`. */
function shownTexts(input: RecordedExplanation): Array<[string, string]> {
  const texts: Array<[string, string]> = [
    ["what happened", input.whatHappened], ["cause", input.cause], ["what it holds up", input.holdsUp], ["who acts", input.whoActs],
  ];
  input.options.forEach((option, index) => {
    texts.push([`option ${index + 1} label`, option.label], [`option ${index + 1} cost`, option.cost]);
    if (option.recommendedReason !== undefined) texts.push([`option ${index + 1} reason`, option.recommendedReason]);
  });
  return texts;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Why the holds-up text claims that other work waits, or null: only Conveyor's dependency records say that. */
function waitingClaimError(where: string, text: string): string | null {
  const claims = where === "what it holds up" && WAITING_CLAIM.test(text);
  return claims ? "The what-it-holds-up text may only say whether finished work is at risk; Conveyor lists the waiting items itself" : null;
}

/** The first shown text that carries something an owner cannot read, or null. */
function textError(input: RecordedExplanation, context: RecordContext): string | null {
  const names = context.taskNames.map((name) => new RegExp(`(?<![A-Za-z0-9.])${escapeRegExp(name)}(?![A-Za-z0-9])`));
  for (const [where, text] of shownTexts(input)) {
    const claim = waitingClaimError(where, text);
    if (claim !== null) return claim;
    for (const id of context.findingIds) if (id.length > 0 && text.includes(id)) return `The ${where} contains a review finding id; say it in plain words`;
    if (CRITERION_NUMBER.test(text)) return `The ${where} contains a criterion number; say it in plain words`;
    if (COMMIT_HASH.test(text)) return `The ${where} contains a commit hash; say it in plain words`;
    if (names.some((pattern) => pattern.test(text))) return `The ${where} contains the name of a Conveyor task or tool; say it in plain words`;
  }
  return null;
}

/** Why the set of options is not one to choose from, or null: two to four, exactly one recommended with its reason. */
function optionCountError(options: RecordedExplanation["options"]): string | null {
  if (options.length < 2) return "Give at least two options";
  if (options.length > 4) return "Give at most four options";
  const recommended = options.filter((option) => option.recommended);
  if (recommended.length === 0) return "Recommend exactly one option; none is recommended";
  if (recommended.length > 1) return "Recommend exactly one option; more than one is recommended";
  if ((recommended[0]!.recommendedReason ?? "").trim() === "") return "The recommended option needs the reason for the recommendation";
  return null;
}

/** Why one option cannot be offered, or null: its cost, its delay and its stage must fit its kind. */
function optionError(option: RecordedExplanation["options"][number], number: number, context: RecordContext): string | null {
  if (option.cost.trim() === "") return `Option ${number} needs its cost or risk`;
  if (option.kind === "retry-later") {
    if (!Number.isInteger(option.delayMinutes) || option.delayMinutes! < 1 || option.delayMinutes! > MAX_RETRY_LATER_MINUTES) {
      return `Option ${number} needs delayMinutes, a whole number from 1 to ${MAX_RETRY_LATER_MINUTES}`;
    }
  } else if (option.delayMinutes !== undefined) return `Option ${number}: delayMinutes belongs to retry-later only`;
  if (option.kind !== "return") return option.stage !== undefined ? `Option ${number}: stage belongs to return only` : null;
  if (option.stage !== undefined && context.earlierStages.includes(option.stage)) return null;
  return `Option ${number} must return to a stage before the stopped one${context.earlierStages.length > 0 ? ` (${context.earlierStages.join(", ")})` : ""}`;
}

/** Why an explanation cannot be recorded, or null. Texts are plain words for a product owner. */
export function explanationError(input: RecordedExplanation, context: RecordContext): string | null {
  const { options } = input;
  const found = textError(input, context) ?? optionCountError(options);
  if (found !== null) return found;
  for (const [index, option] of options.entries()) {
    const problem = optionError(option, index + 1, context);
    if (problem !== null) return problem;
  }
  if (context.repeated && options.find((option) => option.recommended)!.kind === "retry-now") {
    return "Retry now cannot be recommended after a repeated stop: the same stage stopped again after a retry with the change unchanged";
  }
  return null;
}

// --- The view ---------------------------------------------------------------------------------

/** The reads the view needs. */
export type ExplainStore =
  & Pick<ItemStore, "getIssue" | "listDependents">
  & Pick<JournalStore, "currentStopId" | "listStageTransitions" | "stopExplanations">;

const OPEN_DEPENDENT_STATES = new Set(["done", "unlisted"]);

/** Titles of the open items that depend on the item, read when asked. */
export function waitingTitles(store: Pick<ItemStore, "getIssue" | "listDependents">, issueId: string): string[] {
  return store.listDependents(issueId).flatMap((id) => {
    const dependent = store.getIssue(id);
    return dependent && dependent.sourceState === "open" && !OPEN_DEPENDENT_STATES.has(dependent.projectedState ?? "") ? [dependent.title] : [];
  });
}

/** The options as the owner sees them: the recorded ones with Conveyor's action text, or the fallback's two. */
function viewOptions(recorded: RecordedExplanation | null, stopId: string, stage: string | null, repeated: () => boolean): ExplanationOption[] {
  if (!recorded) return fallbackOptions(stopId, { stage, repeated: repeated() });
  const revision = `recorded:${JSON.stringify(recorded)}`;
  return recorded.options.map((option, index): ExplanationOption => ({
    id: optionId(stopId, index, revision), label: option.label, kind: option.kind, action: actionText(option, stage), cost: option.cost,
    recommended: option.recommended, recommendedReason: option.recommended ? option.recommendedReason ?? null : null,
    delayMinutes: option.delayMinutes ?? null, stage: option.stage ?? null,
  }));
}

/**
 * The explanation of the item's current stop as an owner reads it; null when the item is not stopped in one
 * of the four stopped states or has no recorded current stop (an item waiting on an agent's question has none).
 */
export function explainStop(store: ExplainStore, issueId: string): StopExplanationView | null {
  const issue = store.getIssue(issueId);
  if (!issue || !isStoppedState(issue.projectedState)) return null;
  const stopId = store.currentStopId(issueId);
  if (stopId === null) return null;
  const stops = store.stopExplanations();
  const transition = store.listStageTransitions(issueId).find((candidate) => candidate.id === stopId);
  const stoppedStage = transition?.toStage ?? issue.projectedStage;
  // Retry now and retry later go where a retry of the item goes: a stopped CI gate with a recorded handoff retries the stage the handoff names.
  const stage = transition?.retryTargetStage && transition.retryFeedback ? transition.retryTargetStage : stoppedStage;
  const recorded = stops.get(issueId, stopId);
  const waiting = waitingTitles(store, issueId);
  const waitsText = waiting.length === 0 ? "Nothing waits for it." : `Waiting for it: ${waiting.join("; ")}.`;
  const scheduled = stops.pendingRetry(issueId, stopId);
  const options = viewOptions(recorded, stopId, stage, () => stops.repeated(issueId, stopId));
  return {
    stopId,
    source: recorded ? "operator" : "fallback",
    ...viewTexts(recorded, issue.projectedState),
    holdsUp: { waiting, summary: holdsUpText(recorded, waitsText) },
    whoActs: scheduled
      ? `Nobody needs to act: Conveyor will retry at ${scheduled.runAt} unless the item has moved on by then.`
      : recorded ? recorded.whoActs : "You: choose an option below, or answer in your own words.",
    retryAt: scheduled?.runAt ?? null,
    options,
  };
}

function holdsUpText(recorded: RecordedExplanation | null, waitsText: string): string {
  return recorded ? `${waitsText} ${recorded.holdsUp}` : `${waitsText} Finished work is kept: the branch, change request and history stay as they are.`;
}

/** What happened, why and how sure: the recorded explanation's words, or the fixed fallback sentences. */
function viewTexts(recorded: RecordedExplanation | null, state: Parameters<typeof fallbackSentence>[0]) {
  if (!recorded) {
    return {
      whatHappened: fallbackSentence(state), why: "The cause is not known. Open the technical reason for the details.",
      certainty: "unknown" as const, cause: null,
    };
  }
  return {
    whatHappened: recorded.whatHappened, why: whyText(recorded.cause, recorded.certainty), certainty: recorded.certainty,
    cause: recorded.certainty !== "unknown" ? recorded.cause.trim() : null,
  };
}

/** The earlier stages of the item's pipeline before `stageId`. */
export function earlierStages(config: Pick<ConveyorConfig, "repositories" | "pipelines">, repositoryId: string, stageId: string | null): string[] {
  const repository = config.repositories[repositoryId];
  const stages = repository ? config.pipelines[repository.pipeline]?.stages.map((stage) => stage.id) ?? [] : [];
  const at = stageId === null ? -1 : stages.indexOf(stageId);
  return at < 0 ? [] : stages.slice(0, at);
}
