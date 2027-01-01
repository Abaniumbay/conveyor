import { approvalLabelOf, evaluateIssueState, unknownApprovalLabels, unknownApprovalWarning, type LabelConfiguration } from "./issue-state";
import type { ConversationStore, EvidenceStore, ItemStore, JournalStore, RunLogStore } from "../db/ports";
import type { RepositoryRecord, StoredIssue } from "../db/store";
import { log } from "../log/logger";
import { isIssueGone } from "../source/types";
import type { ActorTrust } from "../source/trust";
import type { IssueSourceAdapter, SourceEventActor, SourceIssue, SourceIssueProvenance } from "../source/types";

export interface ReconcileRepositoryInput {
  store: ItemStore & JournalStore & EvidenceStore & RunLogStore & ConversationStore;
  configHash: string;
  repository: Omit<RepositoryRecord, "configHash">;
  stages: readonly string[];
  /** The ids of the pipeline's implementation stages (found by role); an item that enters one from another stage starts a new todo round. */
  implementationStages?: readonly string[];
  labels: LabelConfiguration;
  source: Pick<IssueSourceAdapter, "listIssues" | "getIssueProvenance"> & Partial<Pick<IssueSourceAdapter, "getIssue">>;
  trust: ActorTrust;
  extraTrustedLogins: readonly string[];
  expectedPostMergeClosure?: (issueId: string) => boolean;
  /** Read only issues updated since this time; issues not returned are left as they are rather than marked missing. */
  since?: string;
  /** Issue numbers named by a webhook, whose current source state must be read even if a recent listing omits them. */
  includeIssueNumbers?: readonly number[];
  /** Exactly these issues, already read: no listing, and nothing else is marked missing. */
  issues?: readonly SourceIssue[];
  /**
   * Re-read every enrolled issue's provenance and re-check its actors' permissions. Otherwise an
   * issue whose enrollment and accepted text are unchanged keeps its earlier trust decision.
   */
  verifyTrust?: boolean;
  /**
   * Per issue number, who made the change a webhook delivery reports. It stands in for the provenance
   * read when it answers every trust question the change raises.
   */
  delivered?: ReadonlyMap<number, DeliveredActors>;
  /**
   * Called synchronously for an item that left Conveyor, before anything else is read for it, so
   * the owner can stop the item's run and begin its purge. Without it the purge is only recorded.
   */
  onLeft?: (issueId: string) => void;
  /**
   * Called with the stored row of each listed issue just before it is written (undefined for an issue
   * never stored), so the owner learns what changed without the pass reading every stored item.
   */
  onApply?: (prior: StoredIssue | undefined, sourceIssue: SourceIssue) => void;
}

/** Who changed each trust-relevant part of an issue in one delivery; "unchanged" when it did not change it. */
export interface DeliveredActors {
  enrollment: SourceEventActor | "unchanged";
  title: SourceEventActor | "unchanged";
  body: SourceEventActor | "unchanged";
}

export interface ReconcileRepositoryResult {
  seen: number;
  enrolled: number;
  /** Items that had lost their Conveyor labels and were handed to the purge. */
  purged: number;
}

/** Projected states an item resumes from when its stopping label is removed (or enrolment restored). */
const STOPPED_STATES = new Set(["blocked", "error", "needs-input", "needs-intervention", "rejected", "paused", "waiting"]);

/** Whether the item moved forward from its prior stage, or finished altogether. */
function movedForward(
  stages: readonly string[],
  priorStage: string | null,
  stage: string | null,
  state: string | null,
): boolean {
  if (state === "done" || state === "completed") return true;
  const prior = priorStage === null ? -1 : stages.indexOf(priorStage);
  const current = stage === null ? -1 : stages.indexOf(stage);
  return prior >= 0 && current > prior;
}

type TrustDecision = { trusted: boolean; unavailable: boolean; error?: unknown };

async function decideTrust(input: ReconcileRepositoryInput, actor: SourceEventActor | null): Promise<TrustDecision> {
  if (actor === null || actor.login === null) return { trusted: false, unavailable: false };
  try {
    return { trusted: await input.trust.isTrusted({
      address: input.repository.address,
      login: actor.login,
      extraTrustedLogins: input.extraTrustedLogins,
    }), unavailable: false };
  } catch (error) {
    return { trusted: false, unavailable: true, error };
  }
}

function actorName(actor: SourceEventActor | null): string {
  return actor?.login === null || actor === null ? "" : ` by @${actor.login}`;
}

function itemFields(input: ReconcileRepositoryInput, sourceIssue: SourceIssue) {
  return { repository: input.repository.id, item: `${input.repository.id}:${sourceIssue.number}` };
}

async function readProvenance(input: ReconcileRepositoryInput, sourceIssue: SourceIssue) {
  try {
    return await input.source.getIssueProvenance(input.repository.address, sourceIssue.number, input.labels.enrollment);
  } catch (error) {
    log.warn("Enrollment provenance could not be read", itemFields(input, sourceIssue), error);
    throw error;
  }
}

async function listIssues(input: ReconcileRepositoryInput) {
  try {
    return await input.source.listIssues(input.repository.address, input.since !== undefined ? { since: input.since } : {});
  } catch (error) {
    log.warn("Issue listing could not be fetched", { repository: input.repository.id }, error);
    throw error;
  }
}

function blockedEnrollmentWarning(input: ReconcileRepositoryInput, sourceIssue: SourceIssue, provenance: SourceEventActor | "unchanged" | null, decision: TrustDecision): string {
  const actor = provenance === "unchanged" ? null : provenance;
  const fields = itemFields(input, sourceIssue);
  if (decision.unavailable) log.warn("Enrollment blocked: the labeler's permission could not be verified", { ...fields, labeler: actor?.login }, decision.error);
  else if (actor === null || actor.login === null) log.warn("Enrollment blocked: the label has no verifiable actor", fields);
  else log.warn("Enrollment blocked: the labeler is untrusted", { ...fields, labeler: actor.login });
  return enrollmentWarning(actor, decision.unavailable);
}

function enrollmentWarning(actor: SourceEventActor | null, unavailable: boolean): string {
  if (unavailable) return "Enrollment blocked: the conveyor label actor could not be verified.";
  if (actor === null || actor.login === null) return "Enrollment blocked: the conveyor label has no verifiable actor.";
  return `Enrollment blocked: the conveyor label was added by untrusted account @${actor.login}.`;
}

function textWarning(field: "title" | "body", actor: SourceEventActor | null, unavailable: boolean): string {
  if (unavailable) return `Ignored ${field} edit because its editor could not be verified; keeping the accepted ${field}.`;
  if (actor === null || actor.login === null) return `Ignored ${field} edit with no verifiable editor; keeping the accepted ${field}.`;
  return `Ignored untrusted ${field} edit${actorName(actor)}; keeping the accepted ${field}.`;
}

function rowFingerprint(row: ReturnType<ItemStore["getIssue"]> | undefined): string {
  return row ? JSON.stringify([row.id, row.title, row.body, row.acceptedTextAt ?? null, row.sourceUpdatedAt, row.sourceState, row.labels, row.warning]) : "";
}

async function acceptedSnapshot(input: ReconcileRepositoryInput, sourceIssue: SourceIssue, prior: ReturnType<ItemStore["getIssue"]> | undefined, enrolled: boolean): Promise<{
  title: string;
  body: string;
  acceptedTextAt: string | null;
  enrollmentTrusted: boolean;
  warnings: string[];
}> {
  if (!enrolled) {
    return { title: prior?.title ?? "", body: prior?.body ?? "", acceptedTextAt: prior?.acceptedTextAt ?? null, enrollmentTrusted: true, warnings: [] };
  }
  // Provenance answers who enrolled the issue and who wrote its text. An issue GitHub reports
  // unchanged since a trusted decision (same updated_at) cannot have a new labeler or editor, so
  // reading it again (three requests per issue) learns nothing.
  if (!input.verifyTrust && prior && prior.acceptedTextAt !== null && prior.acceptedTextAt !== undefined &&
    prior.sourceUpdatedAt === sourceIssue.updatedAt &&
    prior.labels.includes(input.labels.enrollment) && !(prior.warning ?? "").includes("Enrollment blocked") &&
    sourceIssue.title === prior.title && sourceIssue.body === prior.body) {
    return { title: prior.title, body: prior.body, acceptedTextAt: prior.acceptedTextAt, enrollmentTrusted: true, warnings: [] };
  }
  const priorTrusted = prior !== null && prior !== undefined && prior.acceptedTextAt !== null && prior.acceptedTextAt !== undefined &&
    prior.labels.includes(input.labels.enrollment) && !(prior.warning ?? "").includes("Enrollment blocked");
  // A delivery names who made its change. It answers every question when the enrollment is either
  // its own change or an earlier trusted one, and each text that differs was its own change.
  const delivered = input.verifyTrust ? undefined : input.delivered?.get(sourceIssue.number);
  // Without accepted text yet, a trusted enrollment adopts the issue's text as it is.
  const noAcceptedText = prior === null || prior === undefined || prior.acceptedTextAt === null || prior.acceptedTextAt === undefined;
  const answered = delivered !== undefined &&
    (delivered.enrollment !== "unchanged" || priorTrusted) &&
    (noAcceptedText || (["title", "body"] as const).every((field) => sourceIssue[field] === prior[field] || delivered[field] !== "unchanged"));
  // Source-event lookup is evidence, not a negative trust decision.  Propagate
  // an outage so the caller retries without replacing the existing projection.
  const provenance: { enrollment: SourceEventActor | "unchanged" | null; title: SourceEventActor | "unchanged" | null; body: SourceEventActor | "unchanged" | null } = answered
    ? delivered
    : await readProvenance(input, sourceIssue);
  const enrollment: TrustDecision = provenance.enrollment === "unchanged" ? { trusted: true, unavailable: false } : await decideTrust(input, provenance.enrollment);
  if (!enrollment.trusted) {
    return {
      title: prior?.title ?? "", body: prior?.body ?? "", acceptedTextAt: prior?.acceptedTextAt ?? null,
      enrollmentTrusted: false,
      warnings: [blockedEnrollmentWarning(input, sourceIssue, provenance.enrollment, enrollment)],
    };
  }
  if (prior === null || prior === undefined || prior.acceptedTextAt === null || prior.acceptedTextAt === undefined) {
    return { title: sourceIssue.title, body: sourceIssue.body, acceptedTextAt: sourceIssue.updatedAt, enrollmentTrusted: true, warnings: [] };
  }
  let title = prior.title;
  let body = prior.body;
  let acceptedTextAt = prior.acceptedTextAt;
  const warnings: string[] = [];
  for (const [field, value, actor] of [["title", sourceIssue.title, provenance.title], ["body", sourceIssue.body, provenance.body]] as const) {
    if (value === prior[field]) continue;
    // "unchanged" cannot reach here: a delivery answers only when each differing text was its own change.
    const editor = actor === "unchanged" ? null : actor;
    const decision = await decideTrust(input, editor);
    if (decision.trusted) {
      if (field === "title") title = value;
      else body = value;
      acceptedTextAt = sourceIssue.updatedAt;
    } else {
      warnings.push(textWarning(field, editor, decision.unavailable));
    }
  }
  return { title, body, acceptedTextAt: acceptedTextAt ?? null, enrollmentTrusted: true, warnings };
}

/**
 * An advance can commit `awaiting-source` after the source's label change was already reconciled
 * (the reconcile saw the previous stage still running), and the source then never changes again.
 * A pass that lists only changed issues does not revisit such an item, so settle it from the
 * projection of the labels already read: when they show its target stage, it is ready.
 */
function releaseAwaitingSource(input: ReconcileRepositoryInput, seen: ReadonlySet<string>): void {
  const openQuestionIssues = new Set(input.store.listOpenQuestions().map((question) => question.issueId));
  for (const stored of input.store.listIssuesAtStageStatus({ repositoryId: input.repository.id, status: "awaiting-source", projectedState: "active" })) {
    if (seen.has(stored.id) || !stored.projectedStage) continue;
    if (input.store.isPurging(stored.id) || openQuestionIssues.has(stored.id)) continue;
    const stageState = input.store.getStageState(stored.id);
    if (stageState?.status !== "awaiting-source" || stageState.stageId !== stored.projectedStage) continue;
    input.store.setStageState({
      issueId: stored.id,
      stageId: stored.projectedStage,
      status: "ready",
      feedbackCycle: 0,
      configHash: input.configHash,
    });
  }
}

/** Tells the caller what is about to be applied and records a person's edit of the workflow labels. */
function applySnapshot(input: ReconcileRepositoryInput, issueId: string, current: StoredIssue | undefined, sourceIssue: SourceIssue): void {
  input.onApply?.(current, sourceIssue);
  recordWorkflowLabelEdit(input, issueId, current, sourceIssue);
}

/** A change of the stage or state labels that is not the echo of Conveyor's own label write is a person's edit. */
function recordWorkflowLabelEdit(input: ReconcileRepositoryInput, issueId: string, current: StoredIssue | undefined, sourceIssue: SourceIssue): void {
  if (!current || current.projectedState === "unlisted") return;
  const workflow = new Set([...input.stages.map((stage) => input.labels.stageTemplate.replace("{stage}", stage)), ...Object.values(input.labels.states)]);
  const workflowOf = (labels: readonly string[]) => labels.filter((label) => workflow.has(label)).sort().join("\0");
  const after = workflowOf(sourceIssue.labels);
  const written = input.store.lastConveyorLabelWrite(issueId);
  if (after !== workflowOf(current.labels) && (written === null || workflowOf(written) !== after)) {
    input.store.recordWorkflowLabelsEdited({ issueId, repositoryId: input.repository.id, number: sourceIssue.number });
  }
}

/** A pause the labels show for the first time is recorded in the item's journey. */
function recordPause(input: ReconcileRepositoryInput, issueId: string, stage: string | null, state: string, priorState: string | null): void {
  if (state !== "paused" || priorState === "paused") return;
  input.store.recordJourneyEvent({ issueId, stage, kind: "paused", reason: `Paused: the ${input.labels.metadata.paused} label is present.` });
}

/** A warning about an approval label is shown from the labels on demand: a stored one would be lost to the next status message. */
function withoutApprovalWarnings(input: ReconcileRepositoryInput, warnings: readonly string[], labels: readonly string[]): string[] {
  const approval = unknownApprovalLabels(input.labels, input.stages, labels).map(unknownApprovalWarning);
  return warnings.filter((warning) => !approval.includes(warning));
}

/**
 * A change of an approval label is a change of the item's approval requirement for that stage: it is
 * recorded once, whoever made it (a person on the source, the panel, the CLI), because the label is the
 * requirement. A requirement turned on for the stage the item is gating now fences an exit gate that may
 * have read the old requirement, unless the move out of the stage is already recorded.
 */
function recordApprovalLabelChanges(
  input: ReconcileRepositoryInput,
  issueId: string,
  current: StoredIssue | undefined,
  labels: readonly string[],
  currentStage: string | null,
): void {
  const before = current?.labels ?? [];
  for (const stageId of input.stages) {
    const label = approvalLabelOf(input.labels, stageId);
    const was = before.includes(label);
    const is = labels.includes(label);
    if (was === is) continue;
    input.store.manualGates().recordBoardRequirementChange(issueId, stageId, is);
    if (!is || stageId !== currentStage) continue;
    const journal = input.store.executions();
    const cursor = journal.getCursor(issueId);
    if (cursor?.stage === stageId && cursor.list === "exit-gate" &&
      !input.store.listStageTransitions(issueId).some((transition) => transition.fromStage === stageId && transition.status === "pending")) {
      // The fence is synchronous: a decision read just before this label would otherwise advance the item.
      journal.onStageChange(issueId);
    }
  }
}

/** A stop ends when the item turns active again, or done when a person marked it so. */
function recordClearance(
  store: JournalStore,
  pausedLabel: string,
  issueId: string,
  stage: string | null,
  state: string,
  priorState: string | null,
): boolean {
  if (priorState === null || !STOPPED_STATES.has(priorState)) return false;
  if (state === "done") {
    store.recordJourneyEvent({ issueId, stage, kind: "resumed", reason: `Finished from ${priorState}: the item is done.` });
  } else if (state === "active") {
    store.recordJourneyEvent({
      issueId,
      stage,
      kind: "resumed",
      reason: priorState === "paused"
        ? `Resumed: the ${pausedLabel} label was removed.`
        : `Resumed from ${priorState}: the ${priorState} label was removed.`,
    });
  }
  return state === "active";
}

/**
 * A process can stop after the source labels advance but before its local transition commits, so reconciliation
 * completes the idempotent todo closeout. A person's return (or any label move) into the implementation stage starts a
 * new todo round; the stage the item already was in never does, so a restart or a repeated webhook keeps the round.
 */
function closeOrStartTodoRound(
  input: ReconcileRepositoryInput, issueId: string, current: { projectedStage: string | null } | null | undefined,
  projected: { mode: string; stage: string | null; state: string | null }, eligible: boolean,
): void {
  if (!eligible) return;
  if (movedForward(input.stages, current?.projectedStage ?? null, projected.stage, projected.state)) input.store.todos().closeOut(issueId);
  if (projected.mode === "active" && projected.stage !== null && current?.projectedStage && current.projectedStage !== projected.stage && input.implementationStages?.includes(projected.stage)) {
    input.store.todos().startRound(issueId);
  }
}

/**
 * Refresh the local read model from one complete source snapshot, or from the issues changed
 * `since` a time (which cannot tell a deleted issue from an unchanged one).
 *
 * This function only reads the source and updates SQLite. It deliberately performs no
 * source mutations, making polling safe even when an issue just left Conveyor.
 */
export async function reconcileRepository(
  input: ReconcileRepositoryInput,
): Promise<ReconcileRepositoryResult> {
  input.store.upsertRepository({
    ...input.repository,
    configHash: input.configHash,
  });

  let sourceIssues = input.issues
    ? [...input.issues]
    : await listIssues(input);
  const goneNumbers: number[] = [];
  if (input.includeIssueNumbers && input.includeIssueNumbers.length > 0) {
    if (!input.source.getIssue) throw new Error("source adapter cannot refresh webhook-named issues");
    const refreshed = (await Promise.all(
      [...new Set(input.includeIssueNumbers)].map(async (number) => {
        try {
          return await input.source.getIssue!(input.repository.address, number);
        } catch (error) {
          // 404/410 proves the issue is gone; any other failure says nothing about it.
          if (isIssueGone(error)) {
            goneNumbers.push(number);
            return null;
          }
          log.warn("Webhook-named issue refresh failed", { repository: input.repository.id, issue: `${input.repository.address}:${number}` }, error);
          return null;
        }
      }),
    )).filter((issue) => issue !== null);
    const refreshedByNumber = new Map(refreshed.map((issue) => [issue.number, issue]));
    sourceIssues = sourceIssues.map((issue) => refreshedByNumber.get(issue.number) ?? issue);
    const listedNumbers = new Set(sourceIssues.map((issue) => issue.number));
    sourceIssues.push(...refreshed.filter((issue) => !listedNumbers.has(issue.number)));
  }
  const fullListing = input.issues === undefined && input.since === undefined;
  // Only a full listing weighs every stored item (it confirms the ones the listing omits). A pass over named
  // or recently changed issues reads just the stored rows of the issues it was given.
  const storedIssues = fullListing ? input.store.listIssues(input.repository.id) : [];
  const existing = new Map(storedIssues.map((issue) => [issue.id, issue]));
  const existingByNumber = new Map(
    storedIssues.map((issue) => [issue.sourceNumber, issue]),
  );
  const storedByNumber = (number: number): StoredIssue | undefined =>
    existingByNumber.get(number) ?? (fullListing ? undefined : input.store.getIssueByNumber(input.repository.id, number) ?? undefined);
  const seen = new Set<string>();
  let enrolled = 0;
  let purged = 0;

  const purgeGone = (issueId: string): void => {
    if (input.store.isPurging(issueId)) return;
    if (input.onLeft) input.onLeft(issueId);
    else input.store.beginPurge(issueId);
    purged += 1;
  };
  for (const number of goneNumbers) {
    const stored = storedByNumber(number);
    if (stored && stored.projectedState !== "unlisted") purgeGone(stored.id);
  }

  for (const sourceIssue of sourceIssues) {
    // Source adapters may include a repository address in their IDs. Preserve
    // the stored identity when a repository is renamed or transferred so its
    // enrollments, runs, workspaces, relationships, and conversation remain
    // attached to the same issue.
    const prior =
      existing.get(sourceIssue.id) ?? (fullListing
        ? existingByNumber.get(sourceIssue.number)
        : input.store.getIssue(sourceIssue.id) ?? storedByNumber(sourceIssue.number) ?? undefined);
    const issueId = prior?.id ?? sourceIssue.id;
    seen.add(issueId);
    if (fullListing && prior && sourceIssue.updatedAt < prior.sourceUpdatedAt) continue;
    const hasEnrollment = sourceIssue.labels.includes(input.labels.enrollment);
    // An issue without the Conveyor label does not exist for Conveyor. One Conveyor knows is purged;
    // a dependency stub (unlisted, not being purged) keeps being refreshed but stays unlisted.
    if (!hasEnrollment) {
      if (!prior) continue;
      if (input.store.isPurging(issueId)) continue;
      if (prior.projectedState !== "unlisted") {
        if (input.onLeft) input.onLeft(issueId);
        else input.store.beginPurge(issueId);
        purged += 1;
        continue;
      }
    }
    // A purge in progress finishes first; the issue is onboarded afresh once its rows are gone.
    if (input.store.isPurging(issueId)) continue;
    // The snapshot awaits the source; a row stored meanwhile (a delivery, another pass) must not
    // be overwritten from the earlier read, so decide again against the current row.
    let current = prior;
    let snapshot = await acceptedSnapshot(input, sourceIssue, current, hasEnrollment);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fresh = input.store.getIssue(issueId) ?? input.store.getIssueByNumber(input.repository.id, sourceIssue.number) ?? undefined;
      if (rowFingerprint(fresh) === rowFingerprint(current)) break;
      current = fresh;
      snapshot = await acceptedSnapshot(input, sourceIssue, current, hasEnrollment);
    }
    // The awaits above let a purge begin or finish (a deletion delivery bypasses this pass's lock);
    // a stale read must never put a purged item back.
    if (input.store.isPurging(issueId) || (prior && !current)) continue;

    applySnapshot(input, issueId, current, sourceIssue);
    input.store.upsertIssue({
      id: issueId,
      repositoryId: input.repository.id,
      sourceNumber: sourceIssue.number,
      sourceUrl: sourceIssue.url,
      title: snapshot.title,
      body: snapshot.body,
      sourceState: sourceIssue.state,
      sourceStateReason: sourceIssue.stateReason ?? null,
      labels: sourceIssue.labels,
      sourceUpdatedAt: sourceIssue.updatedAt,
      acceptedTextAt: snapshot.acceptedTextAt,
      ...(sourceIssue.type !== undefined ? { issueType: sourceIssue.type } : {}),
    });

    const projected = evaluateIssueState({
      sourceState: sourceIssue.state,
      sourceLabels: sourceIssue.labels,
      labels: input.labels,
      stages: input.stages,
      expectedPostMergeClosure:
        (input.expectedPostMergeClosure?.(issueId) ?? false) ||
        // A roll-up reaches done before Conveyor closes it with GitHub's completed reason.
        // That final source delivery confirms the result; it must not turn the completed parent
        // into an uncorrelated manual closure.
        (current?.projectedState === "done" && sourceIssue.state === "closed" && sourceIssue.stateReason === "completed"),
    });
    // A question is durable local state. Source updates which race with relationship
    // roll-up must not turn its parked owner back into an active item.
    const openQuestion = input.store.getOpenQuestionForIssue(issueId) ?? undefined;
    const questionRun = openQuestion?.runId ? input.store.getRun(openQuestion.runId) : null;
    const visible = projected.visible;
    const eligible = visible && snapshot.enrollmentTrusted;
    const projectedState = !visible
      ? "unlisted"
      : !snapshot.enrollmentTrusted ? "waiting"
      // The paused label wins over a parked question: the question stays open, nothing runs.
      : projected.mode === "paused" ? "paused"
      : openQuestion ? "needs-input" : projected.state ?? projected.mode;
    const projectedStage = openQuestion
      ? questionRun?.stageId ?? current?.projectedStage ?? projected.stage
      : projected.stage;
    const priorState = current?.projectedState ?? null;
    recordPause(input, issueId, projected.stage, projectedState, priorState);
    const resumed = recordClearance(input.store, input.labels.metadata.paused, issueId, projected.stage, projectedState, priorState);
    input.store.setIssueProjection(issueId, {
      stage: visible ? projectedStage : null,
      state: projectedState,
      warning: [...withoutApprovalWarnings(input, projected.warnings, sourceIssue.labels), ...snapshot.warnings].join("; ") || null,
    });

    if (visible) recordApprovalLabelChanges(input, issueId, current, sourceIssue.labels, projected.mode === "active" ? projected.stage : null);

    closeOrStartTodoRound(input, issueId, current, projected, eligible);

    if (!visible) {
      // A dependency stub: never enrolled, nothing to end.
    } else if (!snapshot.enrollmentTrusted) {
      input.store.endActiveEnrollment(issueId, "trust-blocked");
    } else if (!openQuestion && projected.mode === "active" && projected.stage) {
      const stageState = input.store.getStageState(issueId);
      const awaitingDifferentStage =
        stageState?.status === "awaiting-source" &&
        stageState.stageId !== projected.stage;
      // A stage that failed is resumed by its retry backoff; a reconcile (for example the webhook of
      // Conveyor's own status-comment update) must not restart it at once, which bypassed the backoff.
      // Once retries are used up the stage stays in error under a stopped label, and nothing else
      // resumes it: removing that label (Retry, or a person on GitHub) must make it ready again.
      const backingOff = !resumed && stageState?.status === "error" && stageState.stageId === projected.stage;
      const waitingForInFlight = stageState?.status === "waiting-in-flight" && stageState.stageId === projected.stage;
      // An explicit child-creation retry is admitted by the scheduler from this durable marker.
      // Reconciliation must not replace it with ready before the scheduler claims it.
      const childCreationRetry = stageState?.status === "retry-ready" && stageState.stageId === projected.stage;
      if (!awaitingDifferentStage && !backingOff && !waitingForInFlight && !childCreationRetry && stageState?.status !== "running") {
        input.store.setStageState({
          issueId,
          stageId: projected.stage,
          status: "ready",
          feedbackCycle: 0,
          configHash: input.configHash,
        });
      }
    }

    // Dependencies are stored before their own repository snapshot is read. A visible item
    // without a rank has therefore never completed onboarding, even when it already has a row.
    if (eligible && (current === undefined || current.queueRank === null)) {
      input.store.setQueueRank(issueId, input.store.nextQueueRank());
      input.store.recordJourneyEvent({
        issueId,
        stage: projected.stage,
        kind: "onboarded",
        reason: `Enrolled: the ${input.labels.enrollment} label was added${projected.stage ? ` at ${projected.stage}` : ""}.`,
      });
      enrolled += 1;
    }
  }

  releaseAwaitingSource(input, seen);

  // A full listing that omits a stored issue proves nothing: confirm it by number. Only 404/410 purges;
  // any other failure leaves the item as it is, and nothing is ever marked missing.
  if (fullListing && input.source.getIssue) {
    for (const stored of storedIssues) {
      if (seen.has(stored.id) || stored.projectedState === "unlisted" || input.store.isPurging(stored.id)) continue;
      if (!input.store.getIssue(stored.id)) continue;
      try {
        await input.source.getIssue(input.repository.address, stored.sourceNumber);
      } catch (error) {
        if (isIssueGone(error)) purgeGone(stored.id);
        else log.warn("Issue missing from the listing could not be confirmed", { repository: input.repository.id, issue: stored.id }, error);
      }
    }
  }

  return { seen: sourceIssues.length, enrolled, purged };
}
