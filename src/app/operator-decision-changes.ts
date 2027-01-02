// The owner's corrections of what the Operator decided for them: another option for an answered question, or an approval taken back.
// Both send the item back to the stage that asked, and neither is possible once the item is merged.

import type { ConveyorConfig } from "../config/load";
import { preservedLabels } from "../core/issue-state";
import type { ConversationStore, EvidenceStore, ItemStore, JournalStore } from "../db/ports";
import type { OperatorDecision } from "../db/operator-decisions";
import { questionOptions, validatedQuestionAnswer } from "../questions";
import type { ItemSourceClient } from "../source/client";
import { metadataLabels } from "./question-answers";

export interface OperatorDecisionChangeDeps {
  config: ConveyorConfig;
  store: Pick<ItemStore, "getIssue" | "hasMergedPullRequest" | "repositoryPause"> & Pick<ConversationStore, "getQuestion" | "appendConversationMessage">
    & Pick<JournalStore, "openStopId" | "recordRequeue"> & Pick<EvidenceStore, "operatorDecisions">;
  source: (repositoryId: string) => Pick<ItemSourceClient, "replaceConveyorLabels">;
  reconcile: (repositoryId: string, sourceNumber: number) => Promise<unknown>;
  schedule: () => void;
}

export class OperatorDecisionChanges {
  constructor(private readonly deps: OperatorDecisionChangeDeps) {}

  /** The decision the owner may still correct: it exists, is the Operator's as made, and its item is not merged. */
  #correctable(decisionId: number, kind: OperatorDecision["kind"]): OperatorDecision {
    const { store } = this.deps;
    const decision = store.operatorDecisions().get(decisionId);
    if (!decision || decision.kind !== kind) throw new Error("decision not found");
    if (decision.state !== "decided") throw new Error("This decision was already changed.");
    if (store.hasMergedPullRequest(decision.issueId)) throw new Error("The item is merged; the Operator's decision can no longer be changed.");
    const issue = store.getIssue(decision.issueId);
    if (issue && store.repositoryPause(issue.repositoryId)) throw new Error("The repository is paused; resume it before changing the Operator's decision.");
    return decision;
  }

  async changeAnswer(decisionId: number, answer: string, actor: { id: string | null; name: string }): Promise<void> {
    const { store } = this.deps;
    const decision = this.#correctable(decisionId, "answer");
    const question = store.getQuestion(decision.ref);
    if (!question) throw new Error("question not found");
    if (questionOptions(question.options).length === 0) throw new Error("This question has no options to choose from.");
    let choice: string;
    try { choice = validatedQuestionAnswer({ options: question.options, allowFreeText: false }, answer); } catch {
      throw new Error(`"${answer}" is not one of the question's options: ${questionOptions(question.options).map((option) => option.id).join(", ")}`);
    }
    if (choice === decision.choice) throw new Error("That is the answer the Operator already gave; choose another option.");
    const changed = store.operatorDecisions().changeAnswer({
      id: decision.id, source: actor.name, choice, actor: { id: actor.id ?? actor.name, name: actor.name }, stageId: decision.stageId,
      message: `**Question:** ${question.prompt}\n\n**Changed answer:** ${choice} (the Operator had answered ${decision.choice})`, at: new Date().toISOString(),
    });
    if (!changed) throw new Error("This decision was already changed.");
    await this.#sendBack(decision, "answer");
  }

  async withdrawApproval(decisionId: number, actor: { id: string | null; name: string }): Promise<void> {
    const { store } = this.deps;
    const decision = this.#correctable(decisionId, "approval");
    if (!store.operatorDecisions().markCorrected(decision.id, "withdrawn", new Date().toISOString())) throw new Error("This decision was already changed.");
    store.appendConversationMessage({
      issueId: decision.issueId, runId: null, stageId: decision.stageId, actorType: "user", actorId: actor.id ?? actor.name, actorName: actor.name, actorTitle: "Superuser",
      message: `Withdrew the Operator's approval of ${decision.subject} for head ${decision.headSha?.slice(0, 12) ?? ""}. The gate waits for a person.`,
    });
    await this.#sendBack(decision, "resume");
  }

  /** Puts the item at the stage that asked, active, so it continues there; the reconcile and the scheduler take it from the source's labels. */
  async #sendBack(decision: OperatorDecision, reason: "answer" | "resume"): Promise<void> {
    const { config, store } = this.deps;
    const issue = store.getIssue(decision.issueId);
    const repository = issue && config.repositories[issue.repositoryId];
    if (!issue || !repository || issue.projectedState === "unlisted" || decision.stageId === null) return;
    if (store.repositoryPause(issue.repositoryId)) return;
    await this.deps.source(issue.repositoryId).replaceConveyorLabels(repository.address, issue.sourceNumber, [
      config.labels.enrollment, config.labels.stageTemplate.replace("{stage}", decision.stageId), ...metadataLabels(issue.labels, config, issue.projectedStage),
    ], preservedLabels(config.labels, issue.labels, issue.projectedStage));
    await this.deps.reconcile(issue.repositoryId, issue.sourceNumber);
    store.recordRequeue({ issueId: issue.id, reason, stopId: store.openStopId(issue.id) });
    this.deps.schedule();
  }
}
