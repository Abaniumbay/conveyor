// Which state card the item page shows directly under the item's track (#1156): one card, by the first rule that matches.

import type { IssueCardViewModel } from "./types";

export type StateCardKind = "stopped" | "paused" | "blocked" | "waiting";

type CardFields = Pick<IssueCardViewModel, "state" | "blocked" | "stopExplanation" | "paused" | "repositoryPaused" | "working" | "dependencies" | "waiting">;

/** The item's state card; null when it has none (a finished item, or one that is simply being worked on). */
export function stateCardKind(issue: CardFields): StateCardKind | null {
  if (issue.state === "done") return null;
  if (issue.blocked || issue.stopExplanation) return "stopped";
  if (issue.paused || issue.repositoryPaused) return "paused";
  if (!issue.working && issue.dependencies.some((dependency) => !dependency.satisfied)) return "blocked";
  return issue.waiting ? "waiting" : null;
}
