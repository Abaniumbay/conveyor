// Which state card the item page shows directly under the item's track (#1156): one card, by the first rule that matches.

import type { IssueCardViewModel } from "./types";

export type StateCardKind = "question" | "approval" | "follow-up" | "stopped" | "paused" | "blocked" | "working" | "waiting";

type CardFields = Pick<IssueCardViewModel, "state" | "blocked" | "stopExplanation" | "paused" | "repositoryPaused" | "working" | "dependencies" | "waiting" | "approval" | "manualGates">;

/**
 * The item's state card; null when it has none (a finished item, or one that neither runs nor waits). What a person must
 * do comes first, in the order of the Needs you list: an agent's question, an approval, follow-ups, then a stop.
 */
export function stateCardKind(issue: CardFields, hasQuestion = false): StateCardKind | null {
  if (issue.state === "done") return null;
  if (hasQuestion) return "question";
  if (issue.approval) return "approval";
  if (issue.manualGates?.some((gate) => gate.kind === "follow-up" && gate.waiting)) return "follow-up";
  if (issue.blocked || issue.stopExplanation) return "stopped";
  if (issue.paused || issue.repositoryPaused) return "paused";
  if (!issue.working && issue.dependencies.some((dependency) => !dependency.satisfied)) return "blocked";
  if (issue.working) return "working";
  return issue.waiting ? "waiting" : null;
}
