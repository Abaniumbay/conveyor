// Carrying out what an owner chose for a stopped item (#1067): one of the options of the item's current stop,
// or an answer in their own words. Every choice goes through the paths an owner already has: a retry (now,
// later or to an earlier stage) is ItemRetries.retry and a pause is Admission.pauseItem. A choice is checked
// against the item's current stop when it is carried out, and a retry chosen for later is stored, fenced by its
// stop, and does nothing when the item has moved on.

import type { ConveyorConfig } from "../config/load";
import { explainStop, isStoppedState, type ExplainStore, type ExplanationOption } from "../core/stop-explanation";
import type { ConversationStore, EventStore } from "../db/ports";
import { log } from "../log/logger";

export type ChoiceResult =
  | { status: "started" | "queued"; stageId: string }
  | { status: "scheduled"; runAt: string }
  | { status: "paused"; stageId: string | null };

export interface StopChoiceDeps {
  config: Pick<ConveyorConfig, "labels">;
  store: ExplainStore & Pick<ConversationStore, "appendConversationMessage"> & EventStore;
  retry: (issueId: string, note: string, actor: string, returnStage?: string) => Promise<{ status: "started" | "queued"; stageId: string }>;
  pause: (issueId: string, actor: string) => Promise<{ stageId: string | null }>;
  /** Called after a retry was stored, so the timer for it can be armed. */
  scheduled: () => void;
}

const MOVED_ON = "The item has moved on";

export class StopChoices {
  readonly #deps: StopChoiceDeps;
  #running = false;

  constructor(deps: StopChoiceDeps) {
    this.#deps = deps;
  }

  /** Carries out the option of the item's current stop; refused when the option is not one of them. */
  async choose(issueId: string, optionId: string, note: string, actor: string): Promise<ChoiceResult> {
    const { store } = this.#deps;
    const view = explainStop(store, issueId);
    if (!view) throw new Error(`${MOVED_ON}: it is no longer stopped.`);
    const option = view.options.find((candidate) => candidate.id === optionId);
    if (!option) throw new Error(`${MOVED_ON}, or the option ${optionId} is not one of its current stop's options.`);
    const text = `${actor} chose "${option.label}". ${option.action}${note.trim() ? ` Note: ${note.trim()}` : ""}`;
    const result = await this.#carryOut(issueId, view.stopId, option, text, actor);
    store.events().append("item.optionChosen", { stopId: view.stopId, kind: option.kind }, { issueId });
    return result;
  }

  async #carryOut(issueId: string, stopId: string, option: ExplanationOption, text: string, actor: string): Promise<ChoiceResult> {
    switch (option.kind) {
      case "retry-now":
        return await this.#deps.retry(issueId, text, actor);
      case "return":
        return await this.#deps.retry(issueId, text, actor, option.stage!);
      case "retry-later": {
        const runAt = new Date(Date.now() + option.delayMinutes! * 60_000).toISOString();
        this.#deps.store.stopExplanations().schedule({ issueId, stopId, note: text, actor, runAt });
        this.#message(issueId, actor, `${actor} chose "${option.label}". Conveyor will retry at ${runAt} if the item is still stopped then.`);
        this.#deps.scheduled();
        return { status: "scheduled", runAt };
      }
      case "pause": {
        const paused = await this.#deps.pause(issueId, actor);
        this.#message(issueId, actor, text);
        return { status: "paused", stageId: paused.stageId };
      }
    }
  }

  /** Answers the item's stop in the owner's own words: the stopped stage is retried with the text as the agent's note. */
  async answer(issueId: string, text: string, actor: string): Promise<{ status: "started" | "queued"; stageId: string }> {
    const { store } = this.#deps;
    const view = explainStop(store, issueId);
    if (!view) throw new Error(`${MOVED_ON}: it is no longer stopped.`);
    const outcome = await this.#deps.retry(issueId, text.trim(), actor);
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
          await this.#deps.retry(retry.issueId, retry.note, retry.actor);
          stops.finish(retry, "ran");
        } catch (error) {
          log.warn("A retry chosen for later could not be carried out", { item: retry.issueId }, error);
          stops.finish(retry, "moved-on");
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
