// Carrying out what an owner chose for a stopped item (#1067): one of the options of the item's current stop,
// or an answer in their own words. Every choice goes through the paths an owner already has: a retry (now,
// later or to an earlier stage) is ItemRetries.retry and a pause is Admission.pauseItem. A choice is checked
// against the item's current stop when it is carried out, and a retry chosen for later is stored, fenced by its
// stop, and does nothing when the item has moved on.

import type { ConveyorConfig } from "../config/load";
import { explainStop, isStepKind, isStoppedState, type ExplainStore, type ExplanationOption, type StepKind } from "../core/stop-explanation";
import type { ConversationStore, EventStore } from "../db/ports";
import { log } from "../log/logger";
import { MOVED_ON } from "./retry";

export type ChoiceResult =
  | { status: "started" | "queued"; stageId: string }
  | { status: "scheduled"; runAt: string }
  | { status: "paused"; stageId: string | null };

export interface StopChoiceDeps {
  config: Pick<ConveyorConfig, "labels">;
  store: ExplainStore & Pick<ConversationStore, "appendConversationMessage"> & EventStore;
  retry: (issueId: string, note: string, actor: string, options: StopRetryOptions) => Promise<{ status: "started" | "queued"; stageId: string }>;
  pause: (issueId: string, actor: string, expectedStopId: string) => Promise<{ stageId: string | null }>;
  /** Verifies and carries out one of the four steps for the stop; says how the item is then resumed ("same" stage, or a stage id). Throws the reason when it is refused. */
  step: (input: { issueId: string; stopId: string; step: { kind: StepKind; checkName?: string | undefined } }) => Promise<{ status: string; resume: string | null }>;
  /** Called after a retry was stored, so the timer for it can be armed. */
  scheduled: () => void;
}

export interface StopRetryOptions { returnStage?: string; sameStage?: boolean; expectedStopId: string; choice?: string }

const MAX_NOTE = 4_000;
/** How long a chosen retry is kept and tried again when the source cannot be reached at its time. */
const RETRY_BACKOFF_MS = 5 * 60_000;
const RETRY_GIVE_UP_MS = 6 * 60 * 60_000;

/** A scheduled retry keeps the choice text Conveyor wrote and the owner's note apart. */
function scheduledText(stored: string): { choice: string; note: string } {
  try {
    const parsed = JSON.parse(stored) as { choice?: unknown; note?: unknown };
    if (typeof parsed.choice === "string" && typeof parsed.note === "string") return { choice: parsed.choice, note: parsed.note };
  } catch { /* an older row holds the text as it was */ }
  return { choice: "", note: stored };
}

export class StopChoices {
  readonly #deps: StopChoiceDeps;
  #running = false;

  constructor(deps: StopChoiceDeps) {
    this.#deps = deps;
  }

  /** Carries out the option of the item's current stop; refused when the option is not one of them. */
  async choose(issueId: string, optionId: string, note: string, actor: string): Promise<ChoiceResult> {
    const { store } = this.#deps;
    if (note.trim().length > MAX_NOTE) throw new Error("The note must not exceed 4000 characters");
    const view = explainStop(store, issueId);
    if (!view) throw new Error(`${MOVED_ON}: it is no longer stopped.`);
    const option = view.options.find((candidate) => candidate.id === optionId);
    if (!option) throw new Error(`${MOVED_ON}, or the option ${optionId} is not one of its current stop's options.`);
    const choice = `${actor} chose "${option.label}". ${option.action}`;
    const result = await this.#carryOut(issueId, view.stopId, option, choice, note.trim(), actor);
    store.events().append("item.optionChosen", { stopId: view.stopId, kind: option.kind }, { issueId });
    return result;
  }

  async #carryOut(issueId: string, stopId: string, option: ExplanationOption, choice: string, note: string, actor: string): Promise<ChoiceResult> {
    switch (option.kind) {
      case "retry-now":
        return await this.#deps.retry(issueId, note, actor, { expectedStopId: stopId, choice });
      case "return":
        return await this.#deps.retry(issueId, note, actor, { expectedStopId: stopId, returnStage: option.stage!, choice });
      case "retry-later": {
        const runAt = new Date(Date.now() + option.delayMinutes! * 60_000).toISOString();
        this.#deps.store.stopExplanations().schedule({ issueId, stopId, note: JSON.stringify({ choice, note }), actor, runAt });
        this.#message(issueId, actor, `${actor} chose "${option.label}". Conveyor will retry at ${runAt} if the item is still stopped then.`);
        this.#deps.scheduled();
        return { status: "scheduled", runAt };
      }
      case "rerun-deploy":
      case "start-check":
      case "update-branch":
      case "re-review": {
        if (!isStepKind(option.kind)) throw new Error(`unknown option kind ${option.kind}`);
        const done = await this.#deps.step({ issueId, stopId, step: { kind: option.kind, ...(option.checkName === undefined ? {} : { checkName: option.checkName }) } });
        const resume = done.resume === null || done.resume === "same" ? { sameStage: true } : { returnStage: done.resume };
        return await this.#deps.retry(issueId, note, actor, { expectedStopId: stopId, choice, ...resume });
      }
      case "pause": {
        const paused = await this.#deps.pause(issueId, actor, stopId);
        this.#message(issueId, actor, choice + (note ? ` Note: ${note}` : ""));
        return { status: "paused", stageId: paused.stageId };
      }
    }
  }

  /** Answers the item's stop in the owner's own words: the stopped stage is retried with the text as the agent's note. */
  async answer(issueId: string, text: string, actor: string): Promise<{ status: "started" | "queued"; stageId: string }> {
    const { store } = this.#deps;
    if (text.trim().length > MAX_NOTE) throw new Error("The answer must not exceed 4000 characters");
    const view = explainStop(store, issueId);
    if (!view) throw new Error(`${MOVED_ON}: it is no longer stopped.`);
    const outcome = await this.#deps.retry(issueId, text.trim(), actor, { expectedStopId: view.stopId, sameStage: true });
    store.events().append("item.optionChosen", { stopId: view.stopId, kind: "answer" }, { issueId });
    return outcome;
  }

  /** The time of the earliest retry waiting for its turn. */
  nextRunAt(): string | null {
    return this.#deps.store.stopExplanations().nextRunAt();
  }

  /** Carries out the chosen retries whose time has come, each only while its stop is still the item's current one. */
  async runDue(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      const { store } = this.#deps;
      const stops = store.stopExplanations();
      for (const retry of stops.due(new Date())) {
        if (!stops.isWaiting(retry)) continue;
        const issue = store.getIssue(retry.issueId);
        const current = issue !== null && store.currentStopId(retry.issueId) === retry.stopId &&
          isStoppedState(issue.projectedState) && !issue.labels.includes(this.#deps.config.labels.metadata.paused);
        if (!current) {
          stops.finish(retry, "moved-on");
          continue;
        }
        try {
          const { choice, note } = scheduledText(retry.note);
          await this.#deps.retry(retry.issueId, note, retry.actor, { expectedStopId: retry.stopId, choice });
          stops.finish(retry, "ran");
        } catch (error) {
          const movedOn = error instanceof Error && error.message.startsWith(MOVED_ON);
          const waited = Date.now() - Date.parse(retry.runAt);
          if (movedOn || waited > RETRY_GIVE_UP_MS || store.currentStopId(retry.issueId) !== retry.stopId) {
            log.warn("A retry chosen for later was not carried out", { item: retry.issueId }, error);
            stops.finish(retry, "moved-on");
          } else {
            // The source or the repository was not available: keep the owner's choice and try again soon.
            log.warn("A retry chosen for later could not be carried out yet; it is tried again", { item: retry.issueId }, error);
            stops.postpone(retry, new Date(Date.now() + RETRY_BACKOFF_MS).toISOString());
            this.#deps.scheduled();
          }
        }
      }
    } finally {
      this.#running = false;
    }
  }

  #message(issueId: string, actor: string, message: string): void {
    this.#deps.store.appendConversationMessage({
      issueId, runId: null, stageId: this.#deps.store.getIssue(issueId)?.projectedStage ?? null, actorType: "user", actorId: actor,
      actorName: actor, actorTitle: null, message,
    });
  }
}
