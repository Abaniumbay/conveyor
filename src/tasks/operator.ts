// The deliberately small MCP surface for an owner-started Conveyor steering run.  These tools are
// registered like every other MCP task so grants, validation, idempotency and durable source-mutation
// journalling stay in the common dispatcher rather than becoming a second control plane.

import { z } from "zod";

import { CERTAINTIES, FINISHED_WORK, OPTION_KINDS, earlierStages, explanationError, finishedWorkText, type RecordedExplanation } from "../core/stop-explanation";
import { STOP_CAUSES } from "../core/stop-cause";
import { defineGroup, pass, type TaskDefinition } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";

const emptyInput = z.object({}).strict();
const findItemInput = z.object({ reference: z.string().min(1) }).strict();
const historyInput = z.object({
  itemId: z.string().min(1),
  beforeRunId: z.string().min(1).optional(),
  eventRunId: z.string().min(1).optional(),
  beforeEventSequence: z.number().int().positive().optional(),
  runLimit: z.number().int().min(1).max(20).default(5),
  eventLimit: z.number().int().min(1).max(100).default(20),
}).strict().superRefine((input, context) => {
  if (input.beforeEventSequence !== undefined && !input.eventRunId) {
    context.addIssue({ code: "custom", path: ["eventRunId"], message: "is required when continuing an event page" });
  }
});
const retryInput = z.object({
  itemId: z.string().min(1),
  note: z.string().max(4_000).default(""),
}).strict();
const observationInput = z.object({ kind: z.string().min(1).max(60), reference: z.string().min(1).max(500).optional() }).strict();
const scheduledRetryInput = retryInput.extend({
  evidence: z.string().min(12).max(4_000),
  /** Evidence Conveyor verifies against observed state (recovery runs): a dependency merged, a cleared limit, a green head... */
  observation: observationInput.optional(),
}).strict();
const failureLogInput = z.object({
  itemId: z.string().min(1),
  checkName: z.string().min(1).optional(),
  stepId: z.string().min(1).optional(),
  headSha: z.string().min(1).optional(),
  /** The provider's id of a check run on the current head (named `checkRunId` because `runId` is the grant's own scope). */
  checkRunId: z.string().min(1).optional(),
  /** A CI job or run of the item's repository, by URL or id, whichever change it belongs to (the same input as `ci.getLogs`). */
  job: z.string().min(1).optional(),
  /** Return the part of the log around this text. */
  find: z.string().min(1).optional(),
}).strict();
const ciRerunInput = z.object({ itemId: z.string().min(1), checkName: z.string().min(1), headSha: z.string().min(7) }).strict();
const deployRerunInput = z.object({ itemId: z.string().min(1), deployRunId: z.string().min(1) }).strict();
const startCheckInput = z.object({ itemId: z.string().min(1), checkName: z.string().min(1), headSha: z.string().min(7) }).strict();
const headStepInput = z.object({ itemId: z.string().min(1), headSha: z.string().min(7) }).strict();
/** What the Operator found when it returns an item on a failed required check: every part is required. */
const diagnosisInput = z.object({
  cause: z.string().min(1).max(800),
  certainty: z.enum(["confirmed", "suspicion"]),
  where: z.string().min(1).max(500),
}).strict();
const returnToStageInput = z.object({
  itemId: z.string().min(1), stage: z.string().min(1), evidence: z.string().min(12).max(4_000), note: z.string().max(4_000).optional(),
  observation: observationInput.optional(), diagnosis: diagnosisInput.optional(),
}).strict();
const trackCauseInput = z.object({
  itemId: z.string().min(1), kind: z.string().min(1).max(100), fingerprint: z.string().min(1).max(300),
  evidence: z.string().min(12).max(4_000), observation: observationInput.optional(), title: z.string().min(1).max(200).optional(),
}).strict();
const groupByCauseInput = z.object({
  cause: z.string().min(1).max(300),
  itemIds: z.array(z.string().min(1)).min(1).max(100),
  groupId: z.string().min(1).optional(),
}).strict();
const handOverInput = z.object({ itemId: z.string().min(1), reason: z.string().min(1).max(4_000), choices: z.string().min(1).max(2_000).optional() }).strict();
/** The categories that always stay with the owner: the Operator hands such a question over instead of answering it. */
export const OWNER_CATEGORIES = [
  "deleting data", "spending money", "secrets and access", "changing what a feature does for its users", "a major dependency update", "a criterion marked [Manual]",
] as const;

const answerInput = z.object({
  questionId: z.string().min(1),
  answer: z.string().min(1).max(4_000),
  /** A quote of current source text or a person's message that decides the question. */
  evidence: z.string().min(12).max(4_000).optional(),
  /** Where the owner allowed it: why this option of the question is the right one, without a quote. */
  reason: z.string().max(4_000).optional(),
}).strict().superRefine((input, context) => {
  if (input.evidence === undefined && input.reason === undefined) context.addIssue({ code: "custom", path: ["evidence"], message: "give a quote as evidence, or a reason for one of the question's options" });
  if (input.evidence !== undefined && input.reason !== undefined) context.addIssue({ code: "custom", path: ["reason"], message: "give either a quote as evidence or a reason, not both" });
});
const handQuestionInput = z.object({
  questionId: z.string().min(1),
  category: z.enum(OWNER_CATEGORIES),
  recommended: z.string().min(1).max(4_000),
  reason: z.string().trim().min(1).max(4_000),
}).strict();
const approveDependencyInput = z.object({
  itemId: z.string().min(1),
  headSha: z.string().min(7),
  reason: z.string().trim().min(1).max(4_000),
}).strict();
const scheduledOutcomeInput = z.object({
  itemId: z.string().min(1),
  reason: z.string().min(1).max(4_000),
}).strict();
const shown = (max: number) => z.string().trim().min(1).max(max);
const stopExplanationInput = z.object({
  itemId: z.string().min(1),
  stopId: z.string().min(1),
  whatHappened: shown(400),
  cause: shown(600),
  certainty: z.enum(CERTAINTIES),
  finishedWork: z.enum(FINISHED_WORK),
  whoActs: shown(400),
  options: z.array(z.object({
    label: shown(80),
    kind: z.enum(OPTION_KINDS),
    recommended: z.boolean(),
    recommendedReason: shown(400).optional(),
    cost: shown(400),
    delayMinutes: z.number().optional(),
    stage: z.string().min(1).optional(),
    checkName: z.string().min(1).max(200).optional(),
  }).strict()).max(20),
}).strict();
const stopCauseInput = z.object({
  itemId: z.string().min(1),
  stopId: z.string().min(1),
  cause: z.enum(STOP_CAUSES),
}).strict();
const moveInput = z.object({
  itemId: z.string().min(1),
  position: z.enum(["up", "down", "before", "end"]),
  beforeItemId: z.string().min(1).optional(),
}).strict().superRefine((input, context) => {
  if (input.position === "before" && !input.beforeItemId) {
    context.addIssue({ code: "custom", path: ["beforeItemId"], message: "is required when position is before" });
  }
  if (input.position !== "before" && input.beforeItemId) {
    context.addIssue({ code: "custom", path: ["beforeItemId"], message: "is only valid when position is before" });
  }
  if (input.itemId === input.beforeItemId) {
    context.addIssue({ code: "custom", path: ["beforeItemId"], message: "must name a different backlog item" });
  }
});

/** What the operator group uses: the steering facade, the steering run and its audit events and stop summaries. */
export interface OperatorTaskDeps extends Pick<TaskDeps, "operator" | "run" | "config"> {
  store: Pick<TaskStore, "appendRunEvent" | "stopExplanations" | "findings" | "getIssue" | "listStageTransitions" | "correctStopCause">;
}

type Deps = OperatorTaskDeps;

function operator(deps: Deps): NonNullable<Deps["operator"]> {
  if (!deps.operator) throw new Error("operator tools require an active steering run");
  return deps.operator;
}

function audit(deps: Deps, action: string, target: unknown, outcome: unknown): void {
  const steeringRunId = deps.run?.id;
  if (!steeringRunId) throw new Error("operator tools require a steering run");
  deps.store.appendRunEvent(steeringRunId, "operator.control", {
    steeringRunId,
    action,
    target,
    outcome,
  });
}

const board: TaskDefinition<unknown, z.infer<typeof emptyInput>, Deps> = {
  name: "operator.getBoard",
  kind: "tool",
  description: "Read the reconciled board, configured repository health, and item state without changing anything.",
  reads: [], writes: [], invalidates: [], input: emptyInput,
  run({ deps }) {
    return pass(operator(deps).board());
  },
};

const findItem: TaskDefinition<unknown, z.infer<typeof findItemInput>, Deps> = {
  name: "operator.findItem",
  kind: "tool",
  description: "Find visible board items by #123, 123, repository 123, repository#123, owner/repository#123, or repository-id:123. Returns every visible match and says explicitly when none is on this configured board.",
  reads: [], writes: [], invalidates: [], input: findItemInput,
  run({ deps, input }) {
    return pass(operator(deps).findItem(input!.reference));
  },
};

const itemHistory: TaskDefinition<unknown, z.infer<typeof historyInput>, Deps> = {
  name: "operator.getItemHistory",
  kind: "tool",
  description: "Read a bounded, pageable diagnostic history for one visible configured board item. Its itemId accepts the same supported reference forms as operator.findItem.",
  reads: [], writes: [], invalidates: [], input: historyInput,
  async run({ deps, input }) {
    return pass(await operator(deps).itemHistory({
      itemId: input!.itemId,
      runLimit: input!.runLimit,
      eventLimit: input!.eventLimit,
      ...(input!.beforeRunId ? { beforeRunId: input!.beforeRunId } : {}),
      ...(input!.eventRunId ? { eventRunId: input!.eventRunId } : {}),
      ...(input!.beforeEventSequence ? { beforeEventSequence: input!.beforeEventSequence } : {}),
    }));
  },
};

const retry: TaskDefinition<unknown, z.infer<typeof retryInput>, Deps> = {
  name: "operator.retryItem",
  kind: "tool",
  description: "Retry an eligible stopped board item after the owner explicitly requests it.",
  reads: [], writes: [], invalidates: [], input: retryInput, mutating: true,
  async run({ deps, input }) {
    const outcome = await operator(deps).retry(input!.itemId, input!.note);
    const result = { issueId: input!.itemId, action: "retry", ...outcome };
    audit(deps, "retry", { issueId: input!.itemId }, result);
    return pass(result);
  },
};

const moveBacklog: TaskDefinition<unknown, z.infer<typeof moveInput>, Deps> = {
  name: "operator.moveBacklogItem",
  kind: "tool",
  description: "Move an eligible top-level backlog item up, down, before another item, or to the end.",
  reads: [], writes: [], invalidates: [], input: moveInput, mutating: true,
  run({ deps, input }) {
    const outcome = operator(deps).moveBacklog({
      itemId: input!.itemId,
      position: input!.position,
      ...(input!.beforeItemId ? { beforeItemId: input!.beforeItemId } : {}),
    });
    const result = { issueId: input!.itemId, action: "move-backlog", ...((outcome as object) ?? {}) };
    audit(deps, "move-backlog", {
      issueId: input!.itemId,
      position: input!.position,
      ...(input!.beforeItemId ? { beforeIssueId: input!.beforeItemId } : {}),
    }, result);
    return pass(result);
  },
};

const scheduledRetry: TaskDefinition<unknown, z.infer<typeof scheduledRetryInput>, Deps> = {
  name: "operator.retryStoppedItem",
  kind: "tool",
  description: "Retry a scheduled-check target only after inspecting its history and quoting current evidence that the blocker is resolved or a new attempt is warranted.",
  reads: [], writes: [], invalidates: [], input: scheduledRetryInput, mutating: true,
  async run({ deps, input }) {
    if (!operator(deps).scheduled || !operator(deps).scheduledRetry) throw new Error("operator.retryStoppedItem requires a scheduled Operator check");
    const outcome = await operator(deps).scheduledRetry!(input!.itemId, input!.note, input!.evidence, input!.observation);
    const result = { issueId: input!.itemId, action: "scheduled-retry", ...outcome };
    audit(deps, "scheduled-retry", { issueId: input!.itemId, evidence: input!.evidence }, result);
    return pass(result);
  },
};

function recovery(deps: Deps, name: string): NonNullable<NonNullable<Deps["operator"]>["recovery"]> {
  const facade = operator(deps).recovery;
  if (!facade) throw new Error(`${name} requires an autonomous recovery run`);
  return facade;
}

const getFailureLog: TaskDefinition<unknown, z.infer<typeof failureLogInput>, Deps> = {
  name: "operator.getFailureLog",
  kind: "tool",
  description: "Read the complete failure log (no tail limit) of a failed check on the stop's current head, or of the failed script step of the stopped attempt. With `job` (a URL or id of a CI job or run of the item's repository, whichever pull request or commit it belongs to) it reads that job at the attempt the link names, or a run's failed jobs (or the one named by `checkName`); a job of another repository is refused. With `find` it returns the lines around that text. Returns an explicit unavailable result when the log cannot be read.",
  reads: [], writes: [], invalidates: [], input: failureLogInput,
  async run({ deps, input }) {
    return pass(await recovery(deps, "operator.getFailureLog").getFailureLog({
      itemId: input!.itemId,
      ...(input!.checkName ? { checkName: input!.checkName } : {}), ...(input!.stepId ? { stepId: input!.stepId } : {}),
      ...(input!.headSha ? { headSha: input!.headSha } : {}), ...(input!.checkRunId ? { checkRunId: input!.checkRunId } : {}),
      ...(input!.job ? { job: input!.job } : {}), ...(input!.find ? { find: input!.find } : {}),
    }));
  },
};

const requestCiRerun: TaskDefinition<unknown, z.infer<typeof ciRerunInput>, Deps> = {
  name: "operator.requestCiRerun",
  kind: "tool",
  description: "Request a rerun of one failed, rerunnable required check on the stopped item's current head through the CI provider.",
  reads: [], writes: [], invalidates: [], input: ciRerunInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "ci-rerun", ...await recovery(deps, "operator.requestCiRerun").requestCiRerun(input!) });
  },
};

const requestDeployRerun: TaskDefinition<unknown, z.infer<typeof deployRerunInput>, Deps> = {
  name: "operator.requestDeployRerun",
  kind: "tool",
  description: "Rerun the failed jobs of one failed deployment run of the stopped item's deploy check. Conveyor verifies with the code host that the run is of the configured workflow and of the merge commit (or a later base-branch commit that contains it) and failed; it never starts a new deployment. Once per run per stop.",
  reads: [], writes: [], invalidates: [], input: deployRerunInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "deploy-rerun", ...await recovery(deps, "operator.requestDeployRerun").requestDeployRerun(input!) });
  },
};

const startCheck: TaskDefinition<unknown, z.infer<typeof startCheckInput>, Deps> = {
  name: "operator.startCheck",
  kind: "tool",
  description: "Start one required check that has no run on the change's current head, through a trigger the CI provider's configuration already has. Refused when the check already ran or is running, or no trigger names it. Once per check and head per stop.",
  reads: [], writes: [], invalidates: [], input: startCheckInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "start-check", ...await recovery(deps, "operator.startCheck").startCheck(input!) });
  },
};

const updateBranch: TaskDefinition<unknown, z.infer<typeof headStepInput>, Deps> = {
  name: "operator.updateBranch",
  kind: "tool",
  description: "Update the change's branch when the code host reports it behind its base and free of conflicts; the item then goes back to its review stage, so CI and review run on the new head before any merge. Never resolves a conflict. Once per head per stop.",
  reads: [], writes: [], invalidates: [], input: headStepInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "update-branch", ...await recovery(deps, "operator.updateBranch").updateBranch(input!) });
  },
};

const requestReview: TaskDefinition<unknown, z.infer<typeof headStepInput>, Deps> = {
  name: "operator.requestReview",
  kind: "tool",
  description: "Send the item back to its review stage when the code host reports a change head that differs from the commit its review passed for. Refused when the head is the reviewed commit or no review passed. Once per reviewed head per stop.",
  reads: [], writes: [], invalidates: [], input: headStepInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "request-review", ...await recovery(deps, "operator.requestReview").requestReview(input!) });
  },
};

const returnToStage: TaskDefinition<unknown, z.infer<typeof returnToStageInput>, Deps> = {
  name: "operator.returnToStage",
  kind: "tool",
  description: "Return the stopped item to an earlier configured stage of its pipeline when verified evidence shows the work belongs there. Evidence is source text or a person's message recorded after the stop, or observation ci-failed with the current head and a diagnosis (cause, certainty confirmed or suspicion, where to look): Conveyor then verifies a failed required check on the current head, which must not be a flaky-only failure, a check that never started or a check still running. At most two returns per failing test or check.",
  reads: [], writes: [], invalidates: [], input: returnToStageInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "return-to-stage", ...await recovery(deps, "operator.returnToStage").returnToStage(input!) });
  },
};

const trackExternalCause: TaskDefinition<unknown, z.infer<typeof trackCauseInput>, Deps> = {
  name: "operator.trackExternalCause",
  kind: "tool",
  description: "Report a verified cause outside the item: files one tracking issue per cause (or links the item to the existing one). Needs an observation Conveyor can verify.",
  reads: [], writes: [], invalidates: [], input: trackCauseInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "track-external-cause", ...await recovery(deps, "operator.trackExternalCause").trackExternalCause(input!) });
  },
};

function groups(deps: Deps, name: string): NonNullable<NonNullable<Deps["operator"]>["groups"]> {
  const facade = operator(deps).groups;
  if (!facade) throw new Error(`${name} needs an owner-started or scheduled steering run`);
  return facade;
}

const getOpenCauses: TaskDefinition<unknown, z.infer<typeof emptyInput>, Deps> = {
  name: "operator.getOpenCauses",
  kind: "tool",
  description: "Read the open questions and stops of every configured repository with their causes (a stop's recorded cause and reason, a question's prompt and reason) and the groups that already exist, without changing anything.",
  reads: [], writes: [], invalidates: [], input: emptyInput,
  run({ deps }) {
    return pass(groups(deps, "operator.getOpenCauses").openCauses());
  },
};

const groupByCause: TaskDefinition<unknown, z.infer<typeof groupByCauseInput>, Deps> = {
  name: "operator.groupByCause",
  kind: "tool",
  description: "Group open questions and stops that share one cause, across repositories, under a cause you name; the owner then sees them as one entry and answers or retries them once. Pass `groupId` to add items to an existing group. Refused as a whole, naming the item, when an item has no open question or stop, is paused, is in a paused repository or belongs to another group. An item that joins a group sends the owner no notification of its own.",
  reads: [], writes: [], invalidates: [], input: groupByCauseInput, mutating: true,
  run({ deps, input }) {
    const result = groups(deps, "operator.groupByCause").group({ cause: input!.cause, itemIds: input!.itemIds, ...(input!.groupId ? { groupId: input!.groupId } : {}) });
    audit(deps, "group-by-cause", { itemIds: input!.itemIds }, result);
    return pass(result);
  },
};

const handOver: TaskDefinition<unknown, z.infer<typeof handOverInput>, Deps> = {
  name: "operator.handOver",
  kind: "tool",
  description: "Hand the current stop to the owner when only a person can act: records the reason, what was tried and the owner's choices, and releases the stop notification.",
  reads: [], writes: [], invalidates: [], input: handOverInput, mutating: true,
  async run({ deps, input }) {
    return pass({ issueId: input!.itemId, action: "hand-over", ...await recovery(deps, "operator.handOver").handOver(input!) });
  },
};

const answerQuestion: TaskDefinition<unknown, z.infer<typeof answerInput>, Deps> = {
  name: "operator.answerItemQuestion",
  kind: "tool",
  description: "Answer an open question for a scheduled-check target only when the answer follows unambiguously from the quoted current source or recorded conversation evidence (`evidence`). Where the owner allowed it (`web.steering.recovery.decide.questions`), a question that has options can instead be answered with exactly one of them and a `reason`, without a quote; the answer is recorded as the Operator's. A question in a category that always stays with the owner is handed over with operator.handQuestionToOwner, never answered.",
  reads: [], writes: [], invalidates: [], input: answerInput, mutating: true,
  async run({ deps, input }) {
    if (!operator(deps).scheduled || !operator(deps).answerQuestion) throw new Error("operator.answerItemQuestion requires a scheduled Operator check");
    const proof = input!.evidence !== undefined ? { evidence: input!.evidence } : { reason: input!.reason! };
    await operator(deps).answerQuestion!(input!.questionId, input!.answer, proof);
    const result = { questionId: input!.questionId, action: "scheduled-answer", status: "answered" };
    audit(deps, "scheduled-answer", { questionId: input!.questionId, ...proof }, result);
    return pass(result);
  },
};

function decision(deps: Deps, name: string): NonNullable<NonNullable<Deps["operator"]>["decide"]> {
  const facade = operator(deps).decide;
  if (!facade) throw new Error(`${name} requires an Operator run the owner allowed to decide (web.steering.recovery.decide)`);
  return facade;
}

const handQuestionToOwner: TaskDefinition<unknown, z.infer<typeof handQuestionInput>, Deps> = {
  name: "operator.handQuestionToOwner",
  kind: "tool",
  description: `Hand an open question over as the owner's, naming exactly one category that keeps it theirs (${OWNER_CATEGORIES.join("; ")}) and the option you recommend. The question stays open and the owner sees the category and your recommendation with it; nothing is answered.`,
  reads: [], writes: [], invalidates: [], input: handQuestionInput, mutating: true,
  async run({ deps, input }) {
    const result = { questionId: input!.questionId, action: "hand-question-to-owner", ...await decision(deps, "operator.handQuestionToOwner").handQuestionToOwner(input!) };
    audit(deps, "hand-question-to-owner", { questionId: input!.questionId, category: input!.category }, result);
    return pass(result);
  },
};

const approveDependencyUpdate: TaskDefinition<unknown, z.infer<typeof approveDependencyInput>, Deps> = {
  name: "operator.approveDependencyUpdate",
  kind: "tool",
  description: "Approve the change head a protected-paths gate waits on, for an item whose only protected changes are a small dependency update. Conveyor itself reads the manifests and lock files of the head, the package registry and the required checks, and approves only when every changed protected file is a supported manifest or lock file, no direct dependency was added, every version change is within `web.steering.recovery.decide.dependencyUpdates` and old enough (`minPackageAge`), and every required check is green; your reason is recorded, never trusted. The approval covers only `headSha`, the head the gate waits on; a major update always waits for the owner.",
  reads: [], writes: [], invalidates: [], input: approveDependencyInput, mutating: true,
  async run({ deps, input }) {
    const result = { itemId: input!.itemId, action: "approve-dependency-update", ...await decision(deps, "operator.approveDependencyUpdate").approveDependencyUpdate(input!) };
    audit(deps, "approve-dependency-update", { itemId: input!.itemId, headSha: input!.headSha }, result);
    return pass(result);
  },
};

const reportStoppedItemOutcome: TaskDefinition<unknown, z.infer<typeof scheduledOutcomeInput>, Deps> = {
  name: "operator.reportStoppedItemOutcome",
  kind: "tool",
  description: "Record why an inspected scheduled-check target remains stopped when the Operator cannot safely retry it or answer its question.",
  reads: [], writes: [], invalidates: [], input: scheduledOutcomeInput, mutating: true,
  run({ deps, input }) {
    if (!operator(deps).scheduled || !operator(deps).scheduledOutcome) {
      throw new Error("operator.reportStoppedItemOutcome requires a scheduled Operator check");
    }
    operator(deps).scheduledOutcome!(input!.itemId, input!.reason);
    const result = { issueId: input!.itemId, action: "scheduled-unresolved", reason: input!.reason };
    audit(deps, "scheduled-unresolved", { issueId: input!.itemId }, result);
    return pass(result);
  },
};

const recordStopExplanation: TaskDefinition<unknown, z.infer<typeof stopExplanationInput>, Deps> = {
  name: "operator.recordStopExplanation",
  kind: "tool",
  description: "Record the explanation of the item's current stop for its owner, in plain words: what happened (one sentence), the cause and how sure you are (certain, likely or unknown; say unknown when it is), whether finished work is at risk (finishedWork: safe or at-risk; Conveyor words it and lists the waiting items itself), who has to act, and two to four options with exactly one recommended. Each option has a label, a kind (retry-now, retry-later with delayMinutes, return with an earlier stage, pause, or one of the four steps Conveyor verifies and carries out itself: rerun-deploy, start-check with checkName, update-branch, re-review), its cost or risk, and for the recommended one the reason. Conveyor writes what each option does. Never write finding ids, criterion numbers, commit hashes or tool names. Only for the item and stop this run was started for; it never changes the item.",
  reads: [], writes: [], invalidates: [], input: stopExplanationInput, mutating: true,
  async run({ deps, input }) {
    const scope = operator(deps).stopExplanation;
    if (!scope) throw new Error("operator.recordStopExplanation requires a stop-explanation Operator run");
    if (input!.itemId !== scope.itemId) throw new Error("operator.recordStopExplanation: this run was started for another item");
    if (input!.stopId !== scope.stopId) throw new Error("operator.recordStopExplanation: this run was started for another stop");
    const issue = deps.store.getIssue(scope.itemId);
    if (!issue) throw new Error("operator.recordStopExplanation: the item is not on this board");
    const stops = deps.store.stopExplanations();
    const stage = deps.store.listStageTransitions(scope.itemId).find((transition) => transition.id === scope.stopId)?.toStage ?? issue.projectedStage;
    const { createTaskRegistry } = await import("./catalogue");
    const explanation: RecordedExplanation = {
      whatHappened: input!.whatHappened, cause: input!.cause, certainty: input!.certainty, holdsUp: finishedWorkText(input!.finishedWork), whoActs: input!.whoActs,
      options: input!.options.map(({ recommendedReason, delayMinutes, stage: returnStage, checkName, ...option }) => ({
        ...option, ...(recommendedReason === undefined ? {} : { recommendedReason }),
        ...(delayMinutes === undefined ? {} : { delayMinutes }), ...(returnStage === undefined ? {} : { stage: returnStage }),
        ...(checkName === undefined ? {} : { checkName }),
      })),
    };
    const error = explanationError(explanation, {
      findingIds: deps.store.findings().list(scope.itemId).map((finding) => finding.id),
      taskNames: createTaskRegistry().list().map((task) => task.name),
      earlierStages: earlierStages(deps.config, issue.repositoryId, stage),
      repeated: stops.repeated(scope.itemId, scope.stopId),
    });
    if (error) throw new Error(`operator.recordStopExplanation: ${error}`);
    stops.record(scope.itemId, scope.stopId, explanation);
    return pass({ itemId: scope.itemId, stopId: scope.stopId, action: "record-stop-explanation", status: "recorded" });
  },
};

const correctStopCause: TaskDefinition<unknown, z.infer<typeof stopCauseInput>, Deps> = {
  name: "operator.correctStopCause",
  kind: "tool",
  description: `Correct the recorded cause of the item's current stop to one of: ${STOP_CAUSES.join(", ")}. Only for the item and stop this run was started for. It never changes the item's stage, state, labels or stop reason.`,
  reads: [], writes: [], invalidates: [], input: stopCauseInput, mutating: true,
  run({ deps, input }) {
    const scope = operator(deps).stopExplanation;
    if (!scope) throw new Error("operator.correctStopCause requires a stop-explanation Operator run");
    if (input!.itemId !== scope.itemId) throw new Error("operator.correctStopCause: this run was started for another item");
    if (input!.stopId !== scope.stopId) throw new Error("operator.correctStopCause: this run was started for another stop");
    const changed = deps.store.correctStopCause({ issueId: scope.itemId, stopId: scope.stopId, cause: input!.cause });
    return pass({ itemId: scope.itemId, stopId: scope.stopId, action: "correct-stop-cause", status: changed ? "corrected" : "unchanged" });
  },
};

export const OPERATOR_STEERING_TOOLS = new Set([
  "operator.getBoard",
  "operator.findItem",
  "operator.getItemHistory",
  "operator.retryItem",
  "operator.moveBacklogItem",
  "operator.retryStoppedItem",
  "operator.answerItemQuestion",
  "operator.handQuestionToOwner",
  "operator.approveDependencyUpdate",
  "operator.reportStoppedItemOutcome",
  "operator.recordStopExplanation",
  "operator.getFailureLog",
  "operator.requestCiRerun",
  "operator.requestDeployRerun",
  "operator.startCheck",
  "operator.updateBranch",
  "operator.requestReview",
  "operator.returnToStage",
  "operator.trackExternalCause",
  "operator.handOver",
  "operator.correctStopCause",
  "operator.getOpenCauses",
  "operator.groupByCause",
]);

export const operatorGroup = defineGroup<OperatorTaskDeps>("operator", [
  board,
  findItem,
  itemHistory,
  retry,
  moveBacklog,
  scheduledRetry,
  answerQuestion,
  handQuestionToOwner,
  approveDependencyUpdate,
  reportStoppedItemOutcome,
  recordStopExplanation,
  getFailureLog,
  requestCiRerun,
  requestDeployRerun,
  startCheck,
  updateBranch,
  requestReview,
  returnToStage,
  trackExternalCause,
  handOver,
  correctStopCause,
  getOpenCauses,
  groupByCause,
]);
