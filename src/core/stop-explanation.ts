// What an owner is told about a stopped item (#1067): what happened, why, what it holds up, who has to
// act and the options to choose from. The Operator writes the words the owner reads about the stop; Conveyor
// writes everything that states what an option does, the list of items that wait, and the fallback used
// when no explanation exists. Nothing here reads the database: callers pass what it needs.

import type { ConveyorConfig } from "../config/load";
import type { ItemStore, JournalStore } from "../db/ports";
import type { StopFacts, AgentStopOption } from "./stop-facts";

export const STOPPED_STATES = ["blocked", "error", "needs-intervention", "rejected"] as const;
export type StoppedState = (typeof STOPPED_STATES)[number];

/** The four steps Conveyor carries out itself after verifying their facts with the code host or CI provider. */
export const STEP_KINDS = ["rerun-deploy", "start-check", "update-branch", "re-review"] as const;
export type StepKind = (typeof STEP_KINDS)[number];
export const OPTION_KINDS = ["retry-now", "retry-later", "return", "pause", ...STEP_KINDS] as const;
export type OptionKind = (typeof OPTION_KINDS)[number];
export const isStepKind = (kind: string): kind is StepKind => (STEP_KINDS as readonly string[]).includes(kind);

export const CERTAINTIES = ["certain", "likely", "unknown"] as const;
export type Certainty = (typeof CERTAINTIES)[number];
/** `reported`: the words of the agent that stopped, which Conveyor has not checked. */
export type ViewCertainty = Certainty | "reported";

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
  /** The check a `start-check` option starts. */
  checkName?: string | undefined;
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
  /** The check a `start-check` option starts; absent for every other kind. */
  checkName?: string;
}

export interface StopExplanationView {
  stopId: string;
  /** Whether the Operator wrote it or Conveyor's fixed wording stands in. */
  source: "operator" | "fallback";
  whatHappened: string;
  /** The whole why part, as a sentence a reader can take as it is. */
  why: string;
  certainty: ViewCertainty;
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
export function whyText(cause: string, certainty: ViewCertainty): string {
  if (certainty === "reported") return `The agent says: ${cause.trim()}`;
  // Recorded explanations are written by the Operator: its words, with how sure it says it is.
  if (certainty === "unknown") return "The cause is not known. Open the technical reason for the details.";
  return `${certainty === "certain" ? "Cause (certain)" : "Likely cause"}: ${cause.trim()}`;
}

export function formatDelay(minutes: number): string {
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** What choosing the option does, from its kind and parameters only. */
export function actionText(option: { kind: OptionKind; delayMinutes?: number | null | undefined; stage?: string | null | undefined; checkName?: string | null | undefined }, stoppedStage: string | null): string {
  const where = stoppedStage ? `the ${stoppedStage} stage` : "its stage";
  switch (option.kind) {
    case "retry-now":
      return `Runs ${where} again now. The agent gets this choice and your note.`;
    case "retry-later":
      return `Waits ${formatDelay(option.delayMinutes ?? 0)}, then runs ${where} again if the item is still stopped at that point. The agent gets this choice and your note.`;
    case "return":
      return `Sends the item back to the ${option.stage ?? "earlier"} stage. Its agent gets this choice and your note.`;
    case "rerun-deploy":
      return "Conveyor checks with the code host that a deployment run of the configured workflow failed on the merged commit, then reruns only its failed jobs. It never starts a new deployment. Once per stop.";
    case "start-check":
      return `Conveyor checks with the CI provider that ${option.checkName ?? "the check"} has no run on the current head, then starts it through the trigger the CI configuration already has. Once per stop.`;
    case "update-branch":
      return "Conveyor checks with the code host that the branch is behind its base and has no conflict, then updates it and sends the item back to its review stage, so CI and review run on the new head before any merge. A conflict is never resolved.";
    case "re-review":
      return "Conveyor checks with the code host that the change head moved after the reviewed commit, then sends the item back to its review stage to review the current head.";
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
/** The Operator only says whether finished work is at risk; Conveyor words it and lists waiting items from its dependencies. */
export const FINISHED_WORK = ["safe", "at-risk"] as const;
export type FinishedWork = (typeof FINISHED_WORK)[number];
const FINISHED_WORK_TEXT: Record<FinishedWork, string> = {
  safe: "Nothing finished is at risk.",
  "at-risk": "Finished work may be at risk.",
};
export const finishedWorkText = (value: FinishedWork): string => FINISHED_WORK_TEXT[value];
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

/** The first shown text that carries something an owner cannot read, or null. */
function textError(input: RecordedExplanation, context: RecordContext): string | null {
  const names = context.taskNames.map((name) => new RegExp(`(?<![A-Za-z0-9.])${escapeRegExp(name)}(?![A-Za-z0-9])`));
  for (const [where, text] of shownTexts(input)) {
    for (const id of context.findingIds) if (id.length > 0 && text.includes(id)) return `The ${where} contains a review finding id; say it in plain words`;
    if (CRITERION_NUMBER.test(text)) return `The ${where} contains a criterion number; say it in plain words`;
    if (COMMIT_HASH.test(text)) return `The ${where} contains a commit hash; say it in plain words`;
    if (names.some((pattern) => pattern.test(text))) return `The ${where} contains the name of a Conveyor task or tool; say it in plain words`;
  }
  return null;
}

/** Why the set of options is not one to choose from, or null: two to four, exactly one recommended with its reason. */
export function optionCountError(options: ReadonlyArray<{ recommended: boolean; recommendedReason?: string | null | undefined }>): string | null {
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
  if (option.kind === "start-check") {
    if (option.checkName === undefined || option.checkName.trim() === "") return `Option ${number} needs checkName, the check to start`;
  } else if (option.checkName !== undefined) return `Option ${number}: checkName belongs to start-check only`;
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
    delayMinutes: option.delayMinutes ?? null, stage: option.stage ?? null, ...(option.checkName === undefined ? {} : { checkName: option.checkName }),
  }));
}

/** Who has to act: nobody while a retry is scheduled, else the recorded or built sentence; a failed Operator is said either way. */
function actsText(recorded: RecordedExplanation | null, built: Built | null, scheduled: { runAt: string } | null | undefined, operatorFailed: boolean): string {
  const unwritten = operatorFailed ? " The Operator could not write its explanation for this stop, so this is Conveyor's own wording." : "";
  if (scheduled) return `Nobody needs to act: Conveyor will retry at ${scheduled.runAt} unless the item has moved on by then.${unwritten}`;
  const acts = recorded ? recorded.whoActs : (built?.whoActs ?? "You: choose an option below, or answer in your own words.");
  return `${acts}${unwritten}`;
}

/** What happened and why, from the facts when Conveyor built them, else from the recorded explanation or the fixed sentences. */
function headline(built: Built | null, recorded: RecordedExplanation | null, state: Parameters<typeof fallbackSentence>[0], facts: StopFacts | null, sentBack: string | null) {
  const texts = built ? { whatHappened: built.whatHappened, why: whyText(built.cause, built.certainty), certainty: built.certainty, cause: built.cause } : viewTexts(recorded, state);
  return { ...texts, why: withRecorded(texts.why, facts, recorded !== null, sentBack) };
}

/** The Operator's explanation is its account of the stop, said as such, never as something Conveyor checked. */
function operatorWhy(cause: string, certainty: Certainty): string {
  if (certainty === "unknown") return whyText(cause, certainty);
  return `The Operator says${certainty === "likely" ? " this is likely" : ""}: ${cause.trim()}`;
}

/**
 * What the stopped stage was last sent back with, while it has not passed since: the failure itself (a CI log's error
 * lines, a finding), shown beside whatever the agent or the Operator made of it.
 */
function sentBackWith(transitions: ReadonlyArray<{ id: string; kind: string; toStage: string | null; fromStage: string | null; reason: string | null }>, stopId: string, stage: string | null): string | null {
  const before = transitions.slice(0, Math.max(0, transitions.findIndex((entry) => entry.id === stopId)));
  const last = before.findLast((entry) => (entry.kind === "correction" && entry.toStage === stage) || (entry.kind === "advance" && entry.fromStage === stage));
  return last?.kind === "correction" ? last.reason : null;
}

/** The raw error a stop was made with, word for word; null when its facts carry none (a return limit is Conveyor's own summary). */
function recordedError(facts: StopFacts | null): string | null {
  switch (facts?.kind) {
    case "script-failed": return facts.output;
    case "failure": return facts.message;
    case "repeated-failures":
    case "github-outage":
    case "script-temporary": return facts.lastError;
    default: return null;
  }
}

/**
 * The why with what was really recorded under it. An agent's or the Operator's words are an account, so the failure
 * itself always follows: what the stage was sent back with, and, when the Operator wrote the why, the stop's own error.
 */
function withRecorded(why: string, facts: StopFacts | null, recorded: boolean, sentBack: string | null): string {
  const agent = facts?.kind === "agent" || facts?.kind === "agent-reason";
  if (!recorded && !agent) return why;
  const failure = (agent ? facts.sentBack : undefined) ?? sentBack;
  const error = recorded ? recordedError(facts) : null;
  return [why, ...(error ? [`The error, as it was recorded:\n${exact(error)}`] : []), ...(failure ? [`It had been sent back with:\n${exact(failure)}`] : [])].join("\n");
}

/**
 * The explanation of the item's current stop as an owner reads it; null when the item is not stopped in one
 * of the four stopped states or has no recorded current stop (an item waiting on an agent's question has none).
 * The Operator's recorded explanation wins; otherwise the words are built from the facts journaled with the stop.
 */
export function explainStop(store: ExplainStore, issueId: string): StopExplanationView | null {
  const issue = store.getIssue(issueId);
  if (!issue || !isStoppedState(issue.projectedState)) return null;
  const stopId = store.currentStopId(issueId);
  if (stopId === null) return null;
  const stops = store.stopExplanations();
  const transitions = store.listStageTransitions(issueId);
  const transition = transitions.find((candidate) => candidate.id === stopId);
  const stoppedStage = transition?.toStage ?? issue.projectedStage;
  // Retry now and retry later go where a retry of the item goes: a stopped CI gate with a recorded handoff retries the stage the handoff names.
  const handoff = Boolean(transition?.retryTargetStage && transition.retryFeedback);
  const stage = handoff ? transition!.retryTargetStage! : stoppedStage;
  const recorded = stops.get(issueId, stopId);
  const facts = transition?.stopFacts ?? null;
  const waiting = waitingTitles(store, issueId);
  const waitsText = waiting.length === 0 ? "Nothing waits for it." : `Waiting for it: ${waiting.join("; ")}.`;
  const scheduled = stops.pendingRetry(issueId, stopId);
  const built = recorded || !facts ? null : factsView(facts, stopId, stage, issue.projectedState, handoff, () => stops.repeated(issueId, stopId));
  const operatorFailed = !recorded && stops.summaryFailed(issueId, stopId);
  const options = built ? built.options : viewOptions(recorded, stopId, stage, () => stops.repeated(issueId, stopId));
  return {
    stopId,
    source: recorded ? "operator" : "fallback",
    ...headline(built, recorded, issue.projectedState, facts, sentBackWith(transitions, stopId, stoppedStage)),
    holdsUp: { waiting, summary: holdsUpText(recorded, waitsText) },
    whoActs: actsText(recorded, built, scheduled, operatorFailed),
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
    whatHappened: recorded.whatHappened, why: operatorWhy(recorded.cause, recorded.certainty), certainty: recorded.certainty === "unknown" ? "unknown" as const : "reported" as const,
    cause: recorded.certainty !== "unknown" ? recorded.cause.trim() : null,
  };
}

// --- Conveyor's own words for the stops it makes and the stops agents explain --------------------

interface Built { whatHappened: string; cause: string; certainty: ViewCertainty; whoActs?: string; options: ExplanationOption[] }
interface OptionSpec { label: string; kind: OptionKind; cost: string; recommended?: string; delayMinutes?: number }

const RETRY_COST = "Uses another agent run, and the same stop may come back.";
const PAUSE_COST = "Nothing moves until you resume the item.";
const OUTAGE_RETRY_MINUTES = 15;

/** The options of a Conveyor-made stop: the one with a `recommended` reason is the recommendation. */
function specOptions(stopId: string, revision: string, stage: string | null, specs: OptionSpec[]): ExplanationOption[] {
  return specs.map((spec, index): ExplanationOption => ({
    id: optionId(stopId, index, revision), label: spec.label, kind: spec.kind, action: actionText({ kind: spec.kind, delayMinutes: spec.delayMinutes ?? null }, stage),
    cost: spec.cost, recommended: spec.recommended !== undefined, recommendedReason: spec.recommended ?? null, delayMinutes: spec.delayMinutes ?? null, stage: null,
  }));
}

const list = (items: readonly string[]) => items.join(", ");
/** An error as it was written, line by line. A long one keeps its first line, which says what failed, and its end, where the error usually is. */
function exact(text: string): string {
  const lines = text.split("\n").map((entry) => entry.trimEnd()).filter((entry) => entry.trim() !== "");
  const whole = lines.join("\n");
  if (whole.length <= 2_000) return whole;
  return `${lines[0]!.slice(0, 300)}\n…\n${whole.slice(-1_600)}`;
}
const sentence = (text: string) => { const trimmed = text.trim(); return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`; };

/** An agent's options, each with the action Conveyor really carries out for it. */
function agentOptions(options: readonly AgentStopOption[], stopId: string, stage: string | null): ExplanationOption[] {
  const revision = `agent:${JSON.stringify(options)}`;
  return options.map((option, index): ExplanationOption => {
    const kind = option.action === "pause" || option.action === "return" ? option.action : "retry-now";
    return {
      id: optionId(stopId, index, revision), label: option.label, kind,
      action: `${option.description.trim()} ${actionText({ kind, stage: option.stage }, stage)}`, cost: kind === "pause" ? PAUSE_COST : "Uses another agent run.",
      recommended: option.recommended, recommendedReason: option.recommended ? option.recommendedReason : null, delayMinutes: null, stage: kind === "return" ? option.stage ?? null : null,
    };
  });
}

/** A stop whose words come from whoever failed or stopped it: a task's message, or an agent's own account. */
function toldView(facts: Extract<StopFacts, { kind: "failure" | "agent" | "agent-reason" }>, stopId: string, stage: string | null, state: StoppedState, repeated: () => boolean): Built {
  const whatHappened = fallbackSentence(state);
  if (facts.kind === "failure") return { whatHappened, cause: exact(facts.message), certainty: "certain", options: fallbackOptions(stopId, { stage, repeated: repeated() }) };
  const options = facts.kind === "agent" ? agentOptions(facts.options, stopId, stage) : fallbackOptions(stopId, { stage, repeated: repeated() });
  return { whatHappened, cause: exact(facts.cause), certainty: "reported", options };
}

/** The words and options of a stop from its facts. */
function factsView(facts: StopFacts, stopId: string, stage: string | null, state: StoppedState, handoff: boolean, repeated: () => boolean): Built {
  const revision = (extra = "") => `facts:${JSON.stringify(facts)}:${extra}`;
  const again = "The same stop came back after a retry with nothing changed, so another retry is unlikely to help.";
  switch (facts.kind) {
    case "return-limit":
      return {
        whatHappened: `The item was sent back the maximum number of times (${facts.maxReturns}) and still did not pass, so it stopped.`,
        cause: exact(facts.lastFailure), certainty: "certain",
        options: specOptions(stopId, revision(), stage, [
          { label: "Pause", kind: "pause", cost: PAUSE_COST, recommended: `Sending it back ${facts.maxReturns === 1 ? "once" : `${facts.maxReturns} times`} did not fix the last failure, so a plain retry would likely end the same way. Read the failure first.` },
          { label: "Retry now", kind: "retry-now", cost: RETRY_COST },
        ]),
      };
    case "ci-rerun-failed":
      return {
        whatHappened: "Required CI failed again after Conveyor had rerun it, so the item stopped.",
        cause: `The required check${facts.checks.length === 1 ? "" : "s"} ${list(facts.checks)} failed again after being rerun automatically.`, certainty: "certain",
        options: ciOptions(stopId, revision(), stage, handoff, repeated()),
      };
    case "flaky-tests":
      return {
        whatHappened: "Required CI still fails in tests that are known to be flaky, and the automatic reruns are used up, so the item stopped.",
        cause: `${list(facts.tests)} ${facts.tests.length === 1 ? "is a known flaky test" : "are known flaky tests"}, and failed again after the reruns were spent.`, certainty: "certain",
        options: ciOptions(stopId, revision(), stage, handoff, repeated()),
      };
    case "out-of-memory":
      return {
        whatHappened: "A script step stopped because a process in its container was killed because memory ran out.",
        cause: `A process in the step's container was killed because memory ran out (limit ${facts.memory ?? "not known"}, peak ${facts.peak ?? "not known"}).`, certainty: "certain",
        whoActs: "You: raise settings.resources.memory for the step, its stage, the repository or the root, then retry the item.",
        options: specOptions(stopId, revision(), stage, [
          { label: "Pause", kind: "pause", cost: PAUSE_COST, recommended: "The step would be killed again until the memory limit is raised; pause, raise it, then retry." },
          { label: "Retry now", kind: "retry-now", cost: "Fails the same way unless the memory limit was raised first." },
        ]),
      };
    case "script-failed":
      return {
        whatHappened: "A script of this stage failed, so the item stopped. Its error is below, as it was written.",
        cause: exact(facts.output), certainty: "certain",
        options: specOptions(stopId, revision(), stage, [
          { label: "Pause", kind: "pause", cost: PAUSE_COST, recommended: "Running it again without changing anything would fail the same way. Fix what the error names, then retry." },
          { label: "Retry now", kind: "retry-now", cost: RETRY_COST },
        ]),
      };
    case "repeated-failures":
      return {
        whatHappened: "The stage failed outside its own tasks several times in a row, and Conveyor stopped retrying it.",
        cause: `${facts.attempts} attempts failed; the last error was:\n${exact(facts.lastError)}`, certainty: "certain",
        options: repeatedOptions(stopId, revision(), stage, repeated()),
      };
    case "github-outage":
      return {
        whatHappened: "GitHub stayed unavailable for longer than Conveyor waits for it, so the item stopped.",
        cause: `GitHub was unavailable since ${facts.since}. The last error was: ${sentence(exact(facts.lastError))}`, certainty: "certain",
        options: outageOptions(stopId, revision(), stage, "GitHub usually recovers on its own; a later attempt costs nothing while it is down."),
      };
    case "script-temporary":
      return {
        whatHappened: "A stage script kept reporting a temporary failure for longer than Conveyor waits, so the item stopped.",
        cause: `A stage script reported a temporary failure since ${facts.since}. The last error was: ${sentence(exact(facts.lastError))}`, certainty: "certain",
        options: outageOptions(stopId, revision(), stage, "A temporary failure may clear by itself; a later attempt costs nothing while it lasts."),
      };
    default:
      return toldView(facts, stopId, stage, state, repeated);
    }

  function ciOptions(id: string, rev: string, at: string | null, handedOff: boolean, isRepeated: boolean): ExplanationOption[] {
    const retry: OptionSpec = { label: "Retry now", kind: "retry-now", cost: RETRY_COST };
    const pause: OptionSpec = { label: "Pause", kind: "pause", cost: PAUSE_COST };
    if (handedOff && !isRepeated) {
      return specOptions(id, rev + "ci", at, [
        { ...retry, label: `Retry: hand the failure to ${at ? `the ${at} stage` : "its stage"}`, recommended: "The failure is handed to the stage that can fix it, together with the failing checks." }, pause,
      ]);
    }
    return specOptions(id, rev + "ci", at, [retry, { ...pause, recommended: isRepeated ? again : "Nothing tells the stage what to fix, so a retry would only meet the same failure." }]);
  }
}

function repeatedOptions(stopId: string, revision: string, stage: string | null, isRepeated: boolean): ExplanationOption[] {
  return specOptions(stopId, `${revision}:${isRepeated}`, stage, isRepeated
    ? [{ label: "Retry now", kind: "retry-now", cost: RETRY_COST }, { label: "Pause", kind: "pause", cost: PAUSE_COST, recommended: "The same stop came back after a retry with nothing changed, so another retry is unlikely to help." }]
    : [{ label: "Retry now", kind: "retry-now", cost: RETRY_COST, recommended: "The failures were outside the work itself, and finished work is kept if it stops again." }, { label: "Pause", kind: "pause", cost: PAUSE_COST }]);
}

function outageOptions(stopId: string, revision: string, stage: string | null, reason: string): ExplanationOption[] {
  return specOptions(stopId, revision, stage, [
    { label: `Retry in ${formatDelay(OUTAGE_RETRY_MINUTES)}`, kind: "retry-later", delayMinutes: OUTAGE_RETRY_MINUTES, cost: "The item stays stopped until then.", recommended: reason },
    { label: "Retry now", kind: "retry-now", cost: RETRY_COST },
    { label: "Pause", kind: "pause", cost: PAUSE_COST },
  ]);
}

/** The earlier stages of the item's pipeline before `stageId`. */
export function earlierStages(config: Pick<ConveyorConfig, "repositories" | "pipelines">, repositoryId: string, stageId: string | null): string[] {
  const repository = config.repositories[repositoryId];
  const stages = repository ? config.pipelines[repository.pipeline]?.stages.map((stage) => stage.id) ?? [] : [];
  const at = stageId === null ? -1 : stages.indexOf(stageId);
  return at < 0 ? [] : stages.slice(0, at);
}
