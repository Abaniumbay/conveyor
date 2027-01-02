// Open questions and stops with one cause (#1256): the Operator reads them across repositories and groups them; the owner
// answers or retries a group once. Every item gets its own result, and one item's refusal never stops the others.

import type { ConveyorConfig } from "../config/load";
import { GroupRefusal, type GroupMember } from "../db/operator-groups";
import type { StoredIssue, ConveyorStore } from "../db/store";
import { latestStopReason } from "./item-history";
import { MOVED_ON } from "./retry";

export interface OperatorGroupDeps {
  config: Pick<ConveyorConfig, "repositories" | "labels">;
  store: Pick<ConveyorStore, "getIssue" | "listIssues" | "repositoryPause" | "getQuestion" | "stopCause" | "operatorGroups" | "listStageTransitions" | "listIssueRuns">;
  /** The existing answer path (its option checks, repository pause and resume). */
  answer: (questionId: string, answer: string, actor: string) => Promise<void>;
  /** The existing retry path, refused when the stop is no longer the item's current one. */
  retry: (issueId: string, note: string, actor: string, expectedStopId: string) => Promise<{ status: "started" | "queued"; stageId: string }>;
  /** Whether a person is working on the item right now. */
  personIntervening: (issueId: string) => boolean;
}

/** What an owner's answer or retry of a group did for one item. */
export interface GroupItemResult {
  itemId: string;
  title: string;
  status: "answered" | "open" | "started" | "queued" | "skipped" | "moved-on";
  message: string;
  stageId?: string;
}

export interface GroupResults { groupId: string; cause: string; results: GroupItemResult[] }

const NOT_AN_OPTION = "Choose one of the available answers.";

export class OperatorGroupActions {
  constructor(private readonly deps: OperatorGroupDeps) {}

  #visible(issue: StoredIssue | null): issue is StoredIssue {
    return issue !== null && Boolean(this.deps.config.repositories[issue.repositoryId]) && issue.projectedState !== "unlisted";
  }

  /** Why the Operator may not group the item, or null: the fences of recovery (paused item, paused repository, not enrolled). */
  #fence(issue: StoredIssue): string | null {
    const { config, store } = this.deps;
    if (!issue.labels.includes(config.labels.enrollment)) return "is not enrolled";
    if (issue.projectedState === "paused" || issue.labels.includes(config.labels.metadata.paused)) return "is paused";
    if (store.repositoryPause(issue.repositoryId) !== null) return "is in a paused repository";
    if (this.deps.personIntervening(issue.id)) return "has a person handling it";
    return null;
  }

  /** Every open question and stop of the configured repositories with its cause, and the group the item is in. */
  openCauses(): unknown {
    const { store } = this.deps;
    const groups = store.operatorGroups();
    const items = store.listIssues().filter((issue): issue is StoredIssue => this.#visible(issue)).flatMap((issue): Array<Record<string, unknown>> => {
      const open = groups.openOf(issue.id);
      if (open === null) return [];
      const group = groups.groupOf(issue.id);
      const base = { itemId: issue.id, repositoryId: issue.repositoryId, number: issue.sourceNumber, title: issue.title, groupId: group?.id ?? null };
      if (open.kind === "question") {
        const question = store.getQuestion(open.ref);
        return [{ ...base, kind: "question", questionId: open.ref, prompt: question?.prompt ?? "", reason: question?.reason ?? "", options: question?.options ?? [], allowFreeText: question?.allowFreeText ?? false }];
      }
      return [{ ...base, kind: "stop", stopId: open.ref, cause: store.stopCause(open.ref), reason: latestStopReason(store, issue.id) }];
    });
    return { items, groups: groups.list().map((group) => ({ groupId: group.id, cause: group.cause, itemIds: group.members.map((member) => member.issueId) })) };
  }

  /** Groups the items under one cause, or adds them to `groupId`; refused as a whole, naming the first item that cannot be grouped. */
  group(input: { cause: string; itemIds: readonly string[]; groupId?: string | undefined }, resolve: (reference: string) => StoredIssue[]) {
    const issues: StoredIssue[] = [];
    for (const reference of input.itemIds) {
      const matches = resolve(reference);
      if (matches.length !== 1) throw new GroupRefusal(reference, `Item ${reference} ${matches.length === 0 ? "is not on this configured board" : "matches several board items; use a repository-qualified reference"}; nothing was grouped.`);
      const issue = matches[0]!;
      const fence = this.#fence(issue);
      if (fence !== null) throw new GroupRefusal(issue.id, `Item ${issue.id} ${fence}; nothing was grouped.`);
      if (!issues.some((known) => known.id === issue.id)) issues.push(issue);
    }
    const { group, added } = this.deps.store.operatorGroups().join({
      cause: input.cause, issueIds: issues.map((issue) => issue.id), at: new Date().toISOString(), id: () => crypto.randomUUID(),
      ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
    });
    return { groupId: group.id, cause: group.cause, added, members: group.members.map((member) => ({ itemId: member.issueId, kind: member.kind })) };
  }

  #members(groupId: string): { cause: string; members: GroupMember[] } {
    const group = this.deps.store.operatorGroups().get(groupId);
    if (group === null) throw new Error("This group no longer exists: all its questions and stops were resolved.");
    return { cause: group.cause, members: group.members };
  }

  #titleOf(issueId: string): string {
    return this.deps.store.getIssue(issueId)?.title ?? issueId;
  }

  #record(groupId: string, cause: string, results: GroupItemResult[]): GroupResults {
    for (const result of results) this.deps.store.operatorGroups().setResult(groupId, result.itemId, `${result.status}: ${result.message}`);
    return { groupId, cause, results };
  }

  /** Answers every question of the group with the same answer; a question the answer does not fit stays open and is named. */
  async answer(groupId: string, answer: string, actor: string): Promise<GroupResults> {
    const { cause, members } = this.#members(groupId);
    const results: GroupItemResult[] = [];
    for (const member of members) {
      const base = { itemId: member.issueId, title: this.#titleOf(member.issueId) };
      if (member.kind !== "question") { results.push({ ...base, status: "skipped", message: "Its open item is a stop, not a question; retry the group to retry it." }); continue; }
      const question = this.deps.store.getQuestion(member.ref);
      if (question === null || question.status !== "open") { results.push({ ...base, status: "skipped", message: "Its question is not open: it was answered already." }); continue; }
      try {
        await this.deps.answer(member.ref, answer, actor);
        results.push({ ...base, status: "answered", message: `Answered “${answer}”.` });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ ...base, status: "open", message: message === NOT_AN_OPTION ? "The answer is not one of this question's options; the question stays open." : message });
      }
    }
    return this.#record(groupId, cause, results);
  }

  /** Retries every stop of the group once; a stop that is no longer the item's current one is not retried. */
  async retry(groupId: string, note: string, actor: string): Promise<GroupResults> {
    const { cause, members } = this.#members(groupId);
    const results: GroupItemResult[] = [];
    for (const member of members) {
      const base = { itemId: member.issueId, title: this.#titleOf(member.issueId) };
      const issue = this.deps.store.getIssue(member.issueId);
      if (member.kind !== "stop") { results.push({ ...base, status: "skipped", message: "Its open item is a question, not a stop; answer the group to answer it." }); continue; }
      if (issue === null) { results.push({ ...base, status: "moved-on", message: "The item is gone." }); continue; }
      const fence = this.#fence(issue);
      if (fence !== null) { results.push({ ...base, status: "skipped", message: `Not retried: the item ${fence}.` }); continue; }
      try {
        const outcome = await this.deps.retry(member.issueId, note, actor, member.ref);
        results.push({ ...base, status: outcome.status, stageId: outcome.stageId, message: outcome.status === "started" ? `Retried: stage ${outcome.stageId} started.` : `Retried: stage ${outcome.stageId} queued.` });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ ...base, status: message.startsWith(MOVED_ON) ? "moved-on" : "skipped", message: message.startsWith(MOVED_ON) ? "The item moved on: its stop is no longer the one grouped; not retried." : `Not retried: ${message}` });
      }
    }
    return this.#record(groupId, cause, results);
  }
}
