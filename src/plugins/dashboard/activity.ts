// What the Activity page shows of the event log: which events, the kind of entry each becomes and the
// sentence that says what happened. Stage moves and completions come from their own records; these
// are the decisions, questions, changes, runs and system changes around them. Payloads carry
// identifiers and states only, so every sentence is built from those.

import type { DashboardStore } from "../../app/dashboard-sources";
import { displayName } from "../../web/format";
import type { RecentActivityType } from "../../web/types";

type StoredActivity = ReturnType<DashboardStore["listRecentActivity"]>[number];
type LoggedEvent = NonNullable<StoredActivity["event"]>;

interface Describe {
  (event: LoggedEvent, context: { stage: string | null; stageName: (id: string) => string }): string;
}

const text = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;

const worker = (event: LoggedEvent): string => `Worker ${event.workerName ?? text(event.payload.name) ?? "(removed)"}`;

const runName = (event: LoggedEvent, stage: string | null, stageName: (id: string) => string): string => {
  const kind = displayName(event.runKind ?? "agent");
  return stage ? `${stageName(stage)} ${kind.toLocaleLowerCase()} run` : `${kind} run`;
};

const OPTION_CHOICES: Record<string, string> = {
  "retry-now": "Chose to retry the stop now",
  "retry-later": "Chose to retry the stop later",
  return: "Chose to send the item back",
  pause: "Chose to pause the item",
  "rerun-deploy": "Chose to rerun the failed deployment",
  "start-check": "Chose to start the check that never ran",
  "update-branch": "Chose to update the branch",
  "re-review": "Chose to review the current head again",
  answer: "Answered the stop in their own words",
};

const PRESENCE: Record<string, string> = { connected: "connected", draining: "started draining", lost: "was lost" };

/** The logged events the Activity page shows, with the kind of entry and the sentence of each. */
export const ACTIVITY_EVENTS: Readonly<Record<string, { type: RecentActivityType; describe: Describe }>> = {
  "question.asked": { type: "question", describe: () => "Asked a question" },
  "answer.recorded": { type: "question", describe: () => "Question answered" },
  "gate.approved": {
    type: "decision",
    describe: ({ payload }, { stageName }) => `Approved the ${displayName(text(payload.gateId) ?? "manual")} gate in ${stageName(text(payload.stageId) ?? "")}`,
  },
  "gate.boardApproved": { type: "decision", describe: ({ payload }, { stageName }) => `Approved the item in ${stageName(text(payload.stageId) ?? "")}` },
  "item.optionChosen": { type: "decision", describe: ({ payload }) => OPTION_CHOICES[text(payload.kind) ?? ""] ?? "Chose how the stop continues" },
  "item.promoted": { type: "decision", describe: () => "Promoted to the front of the queue" },
  "change.opened": { type: "change", describe: ({ payload }) => `Opened change #${String(payload.number)}` },
  "change.stateChanged": { type: "change", describe: ({ payload }) => `Change #${String(payload.number)} ${text(payload.state) ?? "changed"}` },
  "run.started": { type: "run", describe: (event, { stage, stageName }) => `${runName(event, stage, stageName)} started` },
  "run.finished": {
    type: "run",
    describe: (event, { stage, stageName }) => `${runName(event, stage, stageName)} finished: ${text(event.payload.status) ?? "unknown"}`,
  },
  "repository.removed": { type: "system", describe: () => "Repository removed with its history" },
  "repository.paused": {
    type: "system",
    describe: ({ payload }) => text(payload.reason) ? `Repository paused: ${text(payload.reason)}` : "Repository paused",
  },
  "repository.resumed": { type: "system", describe: () => "Repository resumed" },
  "repository.healthChanged": {
    type: "system",
    describe: ({ payload }) => `${payload.check === "onboarding" ? "Onboarding" : "Reading the repository"} ${payload.healthy === true ? "works again" : "started failing"}`,
  },
  "webhook.healthChanged": { type: "system", describe: ({ payload }) => payload.healthy === true ? "Webhook delivers again" : "Webhook stopped delivering" },
  "admission.paused": { type: "system", describe: () => "Conveyor stopped taking new work" },
  "admission.resumed": { type: "system", describe: () => "Conveyor takes new work again" },
  "config.recorded": { type: "system", describe: () => "Configuration changed" },
  "worker.joined": { type: "system", describe: (event) => `${worker(event)} joined` },
  "worker.presenceChanged": { type: "system", describe: (event) => `${worker(event)} ${PRESENCE[text(event.payload.presence) ?? ""] ?? "changed"}` },
  "worker.drainChanged": { type: "system", describe: (event) => `${worker(event)} ${event.payload.drained === true ? "takes no new jobs" : "takes jobs again"}` },
  "worker.releaseChanged": {
    type: "system",
    describe: (event) => `${worker(event)} moved from ${text(event.payload.from) ?? "?"} to ${text(event.payload.to) ?? "?"}`,
  },
  "worker.revoked": { type: "system", describe: (event) => `${worker(event)} revoked` },
  "environment.problemReported": { type: "system", describe: ({ payload }) => `Missing prerequisite: ${text(payload.prerequisite) ?? "unknown"}` },
  "environment.problemResolved": { type: "system", describe: ({ payload }) => `Prerequisite available again: ${text(payload.prerequisite) ?? "unknown"}` },
  "account.created": { type: "system", describe: ({ payload }) => `Account created (${text(payload.role) ?? "user"})` },
  "account.deleted": { type: "system", describe: () => "Account deleted" },
};

/** The logged event types behind the chosen kinds of entry. */
export function activityEventTypes(types: ReadonlySet<RecentActivityType>): string[] {
  return Object.entries(ACTIVITY_EVENTS).filter(([, entry]) => types.has(entry.type)).map(([type]) => type);
}

/** Who did it, when it was not Conveyor itself. */
export function activityActor(event: LoggedEvent): string | null {
  if (event.actor.kind === "user") return event.actor.name ?? "A removed account";
  if (event.actor.kind === "cli") return "CLI";
  if (event.actor.kind === "agent") return "Agent";
  return null;
}
