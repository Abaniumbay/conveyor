// Review findings for the `change` group, independent of the code host: an agent records one
// with `change.comment` (the record comes first, the code host comment is its projection), native
// human review is imported by `change.load`, and a finding ends resolved, dismissed by a person,
// or withdrawn when its native artifact disappears. `change.findingsResolved` gates on them.

import { z } from "zod";

import type { CodeHost } from "../codehost/types";
import { DEFAULT_FINDING_TYPE, FINDING_PRIORITIES, FINDING_TYPES, type Finding } from "../db/review-findings";
import { reviewPolicyOf } from "../config/review-policy";
import { DEFAULT_REVIEW_PRIORITY_POLICY, findingBlocks, type ReviewPriorityPolicy } from "../engine/finding-types";
import type { ReleaseLookup } from "../db/release-lookups";
import { threadIsOpen } from "../db/review-threads";
import type { ChangeContext } from "./context";
import { fail, InfrastructureError, pass, pending, type TaskArgs, type TaskDefinition, type TaskResult } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import { stageIdHasRole } from "../config/stage-roles";
import { inScope, outOfScopeMessage, reviewScopeOf } from "./review-scope";
import { citedLookups, lookupIds, lookupText, unknownLookups } from "./release-citations";

/** What the finding tasks of the change group use: findings, review threads, their source mutations and the code host's review projection. */
export interface ChangeFindingsDeps extends Pick<TaskDeps, "config" | "repository" | "issueId" | "run" | "clock" | "git"> {
  store: Pick<TaskStore,
    | "findings" | "reviewThreads" | "reviewRounds" | "releaseLookups" | "getCurrentPullRequest" | "reviewBaselines" | "getActiveWorkspace"
    | "beginSourceMutation" | "completeSourceMutation" | "failSourceMutation" | "getSourceMutationByKey">;
  codeHost?: Pick<CodeHost,
    | "getChange" | "getChangeDelivery" | "createFinding" | "resolveNativeFinding" | "resolveFindingProjection" | "projectAdvisoryFinding"
    | "listReviewArtifacts" | "listReviewThreadStates"> | null;
}

type Deps = ChangeFindingsDeps;

const NO_CHANGE = "No change request exists yet";

const commentInput = z.object({
  body: z.string().trim().min(1),
  headSha: z.string().min(1),
  path: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  /** What kind of problem this is; omit it (or pick `general`) when unsure. */
  type: z.enum(FINDING_TYPES).optional(),
  /** How much the finding matters: P1 always blocks, P2 in the early review rounds, P3 never. Required in a review run. */
  priority: z.enum(FINDING_PRIORITIES).nullish(),
  /** Why a performance finding matters more than P3; required for a performance finding at P1 or P2. */
  escalation: z.string().optional(),
  /** The acceptance criterion IDs the finding concerns. */
  criteria: z.array(z.string().trim().min(1)).optional(),
}).strict().refine((input) => input.line === undefined || input.path !== undefined, { message: "line needs a path" });
type CommentInput = z.output<typeof commentInput>;

const resolveInput = z.object({
  findingId: z.string().min(1),
  /** fixed: the problem is fixed at the current head. invalid: the finding is wrong, not applicable or already satisfied. wontfix: an advisory finding that will not be fixed; refused for a finding that blocks. */
  verdict: z.enum(["fixed", "invalid", "wontfix"]),
  /** What changed (fixed) or why nothing changed (invalid); posted as the reply on the finding. */
  comment: z.string().trim().min(1).max(2000),
  /** Release lookups recorded on the item that back the answer; the reply names each one. */
  lookups: lookupIds.default([]),
}).strict();
const listInput = z.object({ state: z.enum(["open", "resolved", "dismissed", "withdrawn", "wontfix"]).optional() }).strict();
const dismissInput = z.object({ findingId: z.string().min(1), reason: z.string().trim().min(1).max(2000) }).strict();

const findingsOf = (deps: Deps) => deps.store.findings();

/** The priorities that block the review in `round`: P1 whatever the settings, plus the configured set of that round. */
const blockingPriorities = (round: number, policy: ReviewPriorityPolicy) => FINDING_PRIORITIES.filter((priority) => findingBlocks(priority, round, policy));

export const policyOf = (deps: Pick<Deps, "config">): ReviewPriorityPolicy => reviewPolicyOf(deps.config);

function actorOf(name: string, args: { actor?: string; deps: Deps }): string {
  const actor = args.actor ?? args.deps.run?.actor?.id;
  if (!actor) throw new Error(`${name} needs an actor`);
  return actor;
}

function codeHostOf(deps: Deps): NonNullable<Deps["codeHost"]> {
  if (!deps.codeHost) throw new Error(`no code host configured for ${deps.issueId}`);
  return deps.codeHost;
}

/** The findings of the item as `ChangeContext.findings` carries them. */
export function findingsView(deps: Deps): ChangeContext["findings"] {
  return findingsOf(deps).listVisible(deps.issueId).map((finding) => ({
    id: finding.id, providerKey: finding.providerKey, author: finding.author, source: finding.source, headSha: finding.headSha,
    state: finding.state, path: finding.path, line: finding.line, url: finding.url, type: finding.type, criterionIds: finding.criterionIds,
    ...(finding.priority ? { priority: finding.priority } : {}),
    ...(finding.dismissal ? { dismissal: finding.dismissal } : {}),
    ...(finding.withdrawal ? { withdrawal: finding.withdrawal } : {}),
  }));
}

/** The source mutation that resolves the code host thread of a Conveyor finding; one per finding, so a repeat is the same operation. */
const resolveThreadKey = (findingId: string) => `finding-thread-resolve:${findingId}`;

interface ResolveThreadRequest {
  changeId: string; findingId: string; projection: string; body: string; type: Finding["type"]; priority?: Finding["priority"]; actor: string;
  verdict: "fixed" | "invalid"; message: string;
  /** Set for an imported finding: its native thread is resolved instead of a Conveyor projection. */
  providerKey?: string;
}

/**
 * Resolves the code host thread of a resolved Conveyor finding as a recorded source mutation. A failure
 * leaves the mutation failed, and `retryThreadResolutions` repeats it until the host accepts it.
 */
async function resolveThread(deps: Deps, request: ResolveThreadRequest): Promise<void> {
  const mutation = deps.store.beginSourceMutation({
    idempotencyKey: resolveThreadKey(request.findingId), source: deps.config.repositories[deps.repository.id]?.source ?? "github", operation: "finding.resolveThread", request,
  });
  if (mutation.status === "succeeded") return;
  try {
    if (request.providerKey) {
      await codeHostOf(deps).resolveNativeFinding({
        address: deps.repository.address, id: request.changeId, providerKey: request.providerKey, verdict: request.verdict, message: request.message,
      });
    } else {
      await codeHostOf(deps).resolveFindingProjection({
        address: deps.repository.address, id: request.changeId, findingId: request.findingId, projection: request.projection,
        body: request.body, type: request.type, ...(request.priority ? { priority: request.priority } : {}), actor: request.actor, verdict: request.verdict, message: request.message,
      });
    }
    deps.store.completeSourceMutation(mutation.id, { findingId: request.findingId });
  } catch (error) {
    deps.store.failSourceMutation(mutation.id, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** Repeats the thread resolves that did not succeed (a code host outage); one that fails again stays recorded for the next load. */
async function retryThreadResolutions(deps: Deps): Promise<void> {
  for (const finding of findingsOf(deps).list(deps.issueId)) {
    if (finding.state !== "resolved" && finding.state !== "dismissed") continue;
    const mutation = deps.store.getSourceMutationByKey(resolveThreadKey(finding.id));
    if (!mutation || mutation.status === "succeeded") continue;
    try {
      await resolveThread(deps, mutation.request as ResolveThreadRequest);
    } catch {
      // Recorded as failed by resolveThread; the next load retries.
    }
  }
}

/** The source mutation that shows an advisory finding as not fixed and settles its thread; one per finding, so a repeat is the same operation. */
const advisoryKey = (findingId: string) => `finding-advisory:${findingId}`;

const advisoryMessage = (priority: string) =>
  `Won't fix: this ${priority} finding will not be fixed because its priority (${priority}) does not block in this review round, so review went on without it.`;

/** Whether a finding blocks the review: it blocked the last decision (recorded with it) or the policy makes it block in that round; before any decision, the policy says for the current round. */
function blocksReview(deps: Deps, finding: Pick<Finding, "id" | "priority">): boolean {
  const rounds = deps.store.reviewRounds();
  const latest = rounds.latest(deps.issueId);
  const policy = policyOf(deps);
  return latest
    ? latest.blockers.includes(finding.id) || findingBlocks(finding.priority, latest.round, policy)
    : findingBlocks(finding.priority, rounds.current(deps.issueId), policy);
}

interface AdvisoryRequest {
  changeId: string; findingId: string; projection: string; body: string; type: Finding["type"]; priority: NonNullable<Finding["priority"]>;
}

/** Projects an advisory finding as won't fix on the code host and settles its thread, as a recorded source mutation. */
async function projectAdvisory(deps: Deps, request: AdvisoryRequest): Promise<void> {
  const mutation = deps.store.beginSourceMutation({
    idempotencyKey: advisoryKey(request.findingId), source: deps.config.repositories[deps.repository.id]?.source ?? "github", operation: "finding.projectAdvisory", request,
  });
  if (mutation.status === "succeeded") return;
  try {
    await codeHostOf(deps).projectAdvisoryFinding({
      address: deps.repository.address, id: request.changeId, findingId: request.findingId, projection: request.projection,
      body: request.body, type: request.type, priority: request.priority, message: advisoryMessage(request.priority),
      extraTrustedLogins: deps.config.repositories[deps.repository.id]?.extraTrustedLogins ?? [],
    });
    deps.store.reviewThreads().settleFindingThread(deps.issueId, request.findingId);
    deps.store.completeSourceMutation(mutation.id, { findingId: request.findingId });
  } catch (error) {
    deps.store.failSourceMutation(mutation.id, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** Gives a finding whose code host comment was never created (the call failed when it was recorded) its comment. */
async function ensureProjected(deps: Deps, changeId: string, finding: Finding): Promise<string | null> {
  if (finding.projection) return String(finding.projection);
  const projected = await codeHostOf(deps).createFinding({
    address: deps.repository.address, id: changeId, findingId: finding.id, body: finding.body, headSha: finding.headSha, type: finding.type,
    ...(finding.priority ? { priority: finding.priority } : {}),
    ...(finding.path ? { path: finding.path } : {}), ...(finding.line ? { line: finding.line } : {}),
  });
  findingsOf(deps).project(finding.id, projected.url, projected.projection);
  return projected.projection;
}

/** Repeats the advisory projections that did not succeed (a code host outage); one that fails again stays recorded and is tried again. */
async function retryAdvisoryProjections(deps: Deps): Promise<void> {
  for (const finding of findingsOf(deps).list(deps.issueId)) {
    if (finding.state !== "wontfix") continue;
    const mutation = deps.store.getSourceMutationByKey(advisoryKey(finding.id));
    if (!mutation || mutation.status === "succeeded") continue;
    try {
      await projectAdvisory(deps, mutation.request as AdvisoryRequest);
    } catch {
      // Recorded as failed by projectAdvisory; the next load retries.
    }
  }
}

/** Projects every open advisory finding of the item's decided review round; a code host failure is recorded and never fails the caller. */
async function projectAdvisoryFindingsOf(deps: Deps): Promise<void> {
  const stored = deps.store.getCurrentPullRequest(deps.issueId);
  if (!stored || !deps.codeHost) return;
  const latest = deps.store.reviewRounds().latest(deps.issueId);
  if (!latest) return;
  const policy = policyOf(deps);
  for (const finding of findingsOf(deps).list(deps.issueId)) {
    if (finding.state !== "open" || finding.source !== "agent" || !finding.priority) continue;
    if (latest.blockers.includes(finding.id) || findingBlocks(finding.priority, latest.round, policy)) continue;
    // The store closes the finding first and once; a failed reply is retried from the recorded mutation and never reopens it.
    findingsOf(deps).wontFix(deps.issueId, finding.id, "conveyor");
    try {
      const projection = await ensureProjected(deps, stored.id, finding);
      if (!projection) continue;
      await projectAdvisory(deps, {
        changeId: stored.id, findingId: finding.id, projection, body: finding.body, type: finding.type, priority: finding.priority,
      });
    } catch {
      // Recorded as failed (or not yet created); the next attempt retries, and the review is not sent back for a code host outage.
    }
  }
}

const emptyConfig = z.object({}).strict();

const ADVISORY_DESCRIPTION = "Closes every open advisory finding (one that did not block the review: a priority that does not block in the decided round, not among its blockers) as won't fix in Conveyor, a result of its own beside fixed and invalid, and shows it as won't fix on the change: the reply says it will not be fixed because its priority does not block in this review round, and its thread is resolved. The dashboard lists the finding as \"Won't fix\"; it no longer counts as open. A finding that blocks is never closed this way, and a person's new comment on the thread still blocks. Each finding is closed and projected once (a recorded source mutation); a code host failure is retried at the next attempt (this action, the review exit, or a load of the change) and never fails the stage or reopens the finding. A thread with a counted reply nobody answered is left open.";

const projectAdvisoryFindings: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.projectAdvisoryFindings",
  kind: "act",
  description: `After review advanced: ${ADVISORY_DESCRIPTION}`,
  reads: [], writes: [], invalidates: [],
  config: emptyConfig,
  async run({ deps }: TaskArgs<unknown, unknown, Deps>) {
    await projectAdvisoryFindingsOf(deps);
    return pass();
  },
};

/** The last step of the review's exit: once every other gate passed, the advisory findings are closed as won't fix without waiting for the merge. */
const advisoryProjected: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.advisoryProjected",
  kind: "check",
  description: `Always passes. ${ADVISORY_DESCRIPTION}`,
  reads: [], writes: [], invalidates: [], refreshesProjection: true,
  async run({ deps }: TaskArgs<unknown, unknown, Deps>) {
    await projectAdvisoryFindingsOf(deps);
    return pass();
  },
};

/** Reads the code host's native review and brings the imported findings and the thread record in line with it (Conveyor-owned writes, safe to repeat). */
export async function importNativeReview(deps: Deps, changeId: string, headSha: string): Promise<void> {
  const repository = deps.config.repositories[deps.repository.id];
  if (!repository) throw new InfrastructureError(`No configuration exists for repository ${deps.repository.id}`);
  try {
    await retryThreadResolutions(deps);
    await retryAdvisoryProjections(deps);
    const host = codeHostOf(deps);
    const input = { address: deps.repository.address, id: changeId, extraTrustedLogins: repository.extraTrustedLogins };
    const [artifacts, states] = await Promise.all([host.listReviewArtifacts(input), host.listReviewThreadStates(input)]);
    const at = (deps.clock?.() ?? new Date()).toISOString();
    const record = deps.store.reviewThreads().record(deps.issueId, headSha, states, at);
    // A resolved thread with an unanswered counted comment is open again for the agent.
    const reopened = new Set(record.threads.filter((thread) => thread.resolved && threadIsOpen(thread)).map((thread) => thread.providerKey));
    findingsOf(deps).importNative(deps.issueId, artifacts.map((artifact) => reopened.has(artifact.providerKey) ? { ...artifact, resolved: false } : artifact), headSha, at);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InfrastructureError(`Could not verify native review author trust: ${message}`, { cause: error });
  }
}

/** Why a finding's priority is refused, or null when it is valid. Checked before anything is recorded or projected. */
function priorityRefusal(type: string, priority: string | null, escalation: string | null, review: boolean): string | null {
  if (priority === null && review) return "A review finding needs a priority: pass priority P1, P2 or P3 next to its type";
  if (type === "security" && priority !== null && priority !== "P1") return `A security finding is always P1; it cannot be ${priority}`;
  if (type === "performance" && (priority === "P1" || priority === "P2") && escalation === null) {
    return `A performance finding above P3 needs an escalation explaining why it matters more; ${priority} was given without one`;
  }
  return null;
}

/** The code host copy of a recorded finding; the record stands (and blocks the gate) when it cannot be created. */
async function projectNewFinding(deps: Deps, changeId: string, finding: Finding, input: CommentInput): Promise<TaskResult> {
  const recorded = { findingId: finding.id, type: finding.type, priority: finding.priority, criterionIds: finding.criterionIds };
  try {
    const projected = await codeHostOf(deps).createFinding({
      address: deps.repository.address, id: changeId, findingId: finding.id, body: input.body, headSha: input.headSha, type: finding.type,
      ...(finding.priority ? { priority: finding.priority } : {}),
      ...(input.path ? { path: input.path } : {}), ...(input.line ? { line: input.line } : {}),
    });
    findingsOf(deps).project(finding.id, projected.url, projected.projection);
    return pass({ ...recorded, url: projected.url });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return pass({ ...recorded, url: "", projection: `Recorded, but the code host comment could not be created: ${message}` });
  }
}

const comment: TaskDefinition<unknown, CommentInput, Deps> = {
  name: "change.comment",
  kind: "tool",
  description: "Record a review finding on the change. In a re-review (the item's earlier review completed) a finding anchored to a line the item did not change since that review is refused, except type security; a finding without a path is never refused for scope. Whether it blocks the review gate depends on its priority (P1 always; P2 in the early review rounds; P3 never) and it is open until it is resolved or dismissed; when review passes, an advisory finding is closed as won't fix instead. priority (P1, P2 or P3) is required in a review run; a security finding is always P1; a performance finding is P3 unless escalation explains why it matters more. Give path and line to anchor it to the diff (otherwise, or when the host rejects the position, it becomes a change comment). Optional type classifies it (default general) and criteria lists the acceptance criterion IDs it concerns. headSha must be the current head.",
  reads: [], writes: [], invalidates: ["change"],
  mutating: true,
  input: commentInput,
  // A re-review holds a new finding on a line to the lines the item changed in its range; only security is exempt.
  // Asked before the call is journaled: a refusal records nothing.
  async refuse({ deps, input, stage }) {
    if (!stageIdHasRole(deps.config, deps.repository.id, stage, "review") || !input) return null;
    // A finding the range holds out is refused for that first; a review finding must then carry a valid priority, before anything is journaled.
    if (input.path !== undefined && (input.type ?? DEFAULT_FINDING_TYPE) !== "security") {
      const scope = await reviewScopeOf(deps, input.headSha);
      if (scope.kind === "range" && !inScope(scope, input.path, input.line)) return outOfScopeMessage(scope, input.path, input.line);
    }
    return priorityRefusal(input.type ?? DEFAULT_FINDING_TYPE, input.priority ?? null, input.escalation?.trim() || null, true);
  },
  async run(args: TaskArgs<unknown, CommentInput, Deps>) {
    const { deps, input } = args;
    const type = input!.type ?? DEFAULT_FINDING_TYPE;
    const priority = input!.priority ?? null;
    const escalation = input!.escalation?.trim() || null;
    const refused = priorityRefusal(type, priority, escalation, stageIdHasRole(deps.config, deps.repository.id, args.instance?.stage, "review"));
    if (refused) return fail(refused);
    const stored = deps.store.getCurrentPullRequest(deps.issueId);
    if (!stored) return fail(NO_CHANGE);
    const author = actorOf("change.comment", args);
    const findings = findingsOf(deps);
    const finding = findings.create({
      issueId: deps.issueId, runId: deps.run?.id ?? null, author, headSha: input!.headSha,
      path: input!.path ?? null, line: input!.line ?? null, body: input!.body,
      type, priority, escalation: type === "performance" && priority !== "P3" ? escalation : null, criterionIds: [...new Set(input!.criteria ?? [])],
    });
    return projectNewFinding(deps, stored.id, finding, input!);
  },
};

/** An imported finding follows its native thread, so the thread must be answered and resolved first. */
async function resolveImported(
  deps: Deps, finding: Finding, stored: { id: string } | null | undefined, actor: string, verdict: "fixed" | "invalid", message: string,
): Promise<TaskResult> {
  if (!stored || !finding.providerKey) return fail(`Finding ${finding.id} cannot be resolved: it has no change or native review reference`);
  try {
    await codeHostOf(deps).resolveNativeFinding({
      address: deps.repository.address, id: stored.id, providerKey: finding.providerKey, verdict, message,
    });
  } catch (error) {
    return fail(`Could not resolve the review thread of finding ${finding.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  findingsOf(deps).resolve(deps.issueId, finding.id, actor);
  return pass({ findingId: finding.id, state: "resolved", verdict });
}

const resolveFinding: TaskDefinition<unknown, z.output<typeof resolveInput>, Deps> = {
  name: "change.resolveFinding",
  kind: "tool",
  description: "Close an open review finding, whoever wrote it (a reviewer agent, a person or a review bot): verdict wontfix closes an advisory finding of an agent as won't fix (refused for a finding that blocks: a P1, one without a priority, a blocker of the last decision, or one whose priority blocks in the round); verdict fixed when the problem is fixed and pushed, invalid when the finding is wrong, not applicable or already satisfied. The comment says what changed or why nothing did; it is posted as a reply naming the current head commit and you, with a thumbs up (fixed) or down (invalid), and the thread is resolved. Optional lookups are the ids of release lookups (release.latest) that back the answer: each id must be a lookup recorded on the item, and the reply names its source, version, lookup time and URL. A resolved finding stays so; dismissed and withdrawn findings cannot be resolved.",
  reads: [], writes: [], invalidates: ["change"],
  mutating: true,
  // A state change that is idempotent by itself: replaying a journaled response is never needed.
  journal: false,
  input: resolveInput,
  async run(args: TaskArgs<unknown, z.output<typeof resolveInput>, Deps>) {
    const { deps, input } = args;
    const findings = findingsOf(deps);
    const finding = findings.get(deps.issueId, input!.findingId);
    if (!finding) return fail(`Unknown finding "${input!.findingId}"; read change.listFindings`);
    const unknown = unknownLookups(deps.store, deps.issueId, input!.lookups);
    if (unknown) return fail(`${unknown}; finding ${finding.id} was not resolved`);
    if (finding.state === "resolved") return pass({ findingId: finding.id, state: "resolved" });
    if (finding.state === "wontfix" && input!.verdict === "wontfix") return pass({ findingId: finding.id, state: "wontfix", verdict: "wontfix" });
    if (finding.state !== "open") return fail(`Finding ${finding.id} is ${finding.state}, not open`);
    const actor = actorOf("change.resolveFinding", args);
    const stored = deps.store.getCurrentPullRequest(deps.issueId);
    if (input!.verdict === "wontfix") {
      if (finding.source !== "agent" || !finding.priority || blocksReview(deps, finding)) {
        return fail(`Finding ${finding.id}${finding.priority ? ` (${finding.priority})` : ""} blocks the review, so it cannot be closed as won't fix; fix it or close it as invalid with evidence`);
      }
      findings.wontFix(deps.issueId, finding.id, actor);
      if (stored) {
        try {
          const projection = await ensureProjected(deps, stored.id, finding);
          if (projection) await projectAdvisory(deps, { changeId: stored.id, findingId: finding.id, projection, body: finding.body, type: finding.type, priority: finding.priority });
        } catch {
          // The record is the authority and stays won't fix; the failed mutation is retried on the next load.
        }
      }
      return pass({ findingId: finding.id, state: "wontfix", verdict: "wontfix" });
    }
    const verdict = input!.verdict;
    const host = stored ? codeHostOf(deps) : null;
    const head = stored ? await host!.getChange({ address: deps.repository.address, id: stored.id }).then((change) => change.headSha, () => null) : null;
    const message = resolutionMessage(verdict, displayNameOf(actor, deps), head, input!.comment)
      + lookupsReply(citedLookups(deps.store, deps.issueId, input!.lookups));
    if (finding.source === "human") return resolveImported(deps, finding, stored, actor, verdict, message);
    findings.resolve(deps.issueId, finding.id, actor);
    if (finding.projection && stored) {
      try {
        await resolveThread(deps, {
          changeId: stored.id, findingId: finding.id, projection: String(finding.projection), body: finding.body, type: finding.type, ...(finding.priority ? { priority: finding.priority } : {}), actor,
          verdict, message,
        });
      } catch {
        // The record is the authority and stays resolved; the failed mutation is retried on the next load.
      }
    }
    return pass({ findingId: finding.id, state: "resolved", verdict });
  },
};

/** The agent's display name ("Kaveh"), falling back to its id. */
function displayNameOf(actor: string, deps: Deps): string {
  return deps.run?.actor?.id === actor && deps.run.actor.name ? deps.run.actor.name : deps.config.agents?.[actor]?.name ?? actor;
}

/** The reply posted on a closed finding: verdict, commit, agent and explanation. */
export function resolutionMessage(verdict: "fixed" | "invalid", agent: string, headSha: string | null, comment: string): string {
  const commit = headSha ? ` in ${headSha.slice(0, 7)}` : "";
  return verdict === "fixed"
    ? `👍 Fixed${commit} by ${agent}: ${comment}`
    : `👎 Not changed by ${agent}${headSha ? ` (checked at ${headSha.slice(0, 7)})` : ""}: ${comment}`;
}

/** What the reply says about the release lookups that back it: nothing when there are none. */
function lookupsReply(lookups: readonly ReleaseLookup[]): string {
  return lookups.length === 0 ? "" : `\n\nRelease lookups: ${lookups.map((lookup) => `${lookupText(lookup)} as of ${lookup.fetchedAt}`).join("; ")}`;
}

const listFindings: TaskDefinition<unknown, z.output<typeof listInput>, Deps> = {
  name: "change.listFindings",
  kind: "tool",
  description: "List the review findings of the change (id, author, state, location, URL, text, type, priority), optionally only those in one state, reviewRound, the round the review gate decides next, and blockingPriorities, the priorities that block in that round under the configured policy (P1 always; a finding without a priority always blocks). An open finding has blocking: true when it blocked the last review decision or the configured policy makes it block in that round (a finding without a priority, or a P1, always does), and blocking: false when it is advisory (still open, not fixed). A finding closed as won't fix when review passed has the state wontfix and no blocking flag.",
  reads: [], writes: [], invalidates: [],
  input: listInput,
  async run({ deps, input }) {
    // Agents act on this list, so it must include review threads resolved or added on the code host
    // since the last change.load; otherwise a resolved thread still reads as open.
    const stored = deps.store.getCurrentPullRequest(deps.issueId);
    if (stored) {
      const delivery = await codeHostOf(deps).getChangeDelivery({ address: deps.repository.address, id: stored.id });
      await importNativeReview(deps, stored.id, delivery.change.headSha);
    }
    const state = input?.state;
    const rows = findingsOf(deps).listVisible(deps.issueId).filter((finding) => !state || finding.state === state);
    const rounds = deps.store.reviewRounds();
    // A finding blocks when it blocked the last decision (recorded with it) or the policy makes it block in that round (so a finding
    // without a priority, or one raised to P1 since, blocks); before any decision, the policy says. The dashboard follows the same rule.
    const blocks = (finding: Pick<Finding, "id" | "priority">): boolean => blocksReview(deps, finding);
    return pass({
      reviewRound: rounds.current(deps.issueId),
      blockingPriorities: blockingPriorities(rounds.current(deps.issueId), policyOf(deps)),
      findings: rows.map(({ projection: _projection, ...rest }: Finding) => (
        rest.state === "open" ? { ...rest, blocking: blocks(rest) } : rest
      )),
    });
  },
};

const dismissFinding: TaskDefinition<unknown, z.output<typeof dismissInput>, Deps> = {
  name: "change.dismissFinding",
  kind: "tool",
  description: "Dismiss an open finding with a reason. Operator only: never grantable to an agent; called by the authenticated web route.",
  reads: [], writes: [], invalidates: ["change"],
  mutating: true,
  journal: false,
  input: dismissInput,
  async run(args: TaskArgs<unknown, z.output<typeof dismissInput>, Deps>) {
    const { deps, input } = args;
    const findings = findingsOf(deps);
    const finding = findings.get(deps.issueId, input!.findingId);
    if (!finding) return fail(`Unknown finding "${input!.findingId}"`);
    const actor = actorOf("change.dismissFinding", args);
    const at = (deps.clock?.() ?? new Date()).toISOString();
    if (!findings.dismiss(deps.issueId, finding.id, { actor, reason: input!.reason, at })) {
      return fail(`Finding ${finding.id} is ${finding.state}, not open`);
    }
    // The dismissed finding's thread would stay counted and block the merge gate, so it is resolved too (recorded, retried on load).
    const stored = deps.store.getCurrentPullRequest(deps.issueId);
    const target = finding.source === "human" ? finding.providerKey : finding.projection;
    if (stored && target) {
      try {
        await resolveThread(deps, {
          changeId: stored.id, findingId: finding.id, projection: String(finding.projection ?? ""), body: finding.body, type: finding.type, ...(finding.priority ? { priority: finding.priority } : {}), actor,
          verdict: "invalid", message: `👎 Dismissed by ${displayNameOf(actor, deps)}: ${input!.reason}`,
          ...(finding.source === "human" ? { providerKey: String(finding.providerKey) } : {}),
        });
      } catch {
        // The dismissal stands; the failed mutation is retried on the next load.
      }
    }
    return pass({ findingId: finding.id, state: "dismissed" });
  },
};

export const findingsResolved: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.findingsResolved",
  kind: "check",
  description: "Passes when no open review finding blocks in the current review round: resolved, dismissed and withdrawn findings never block, and an open finding blocks by its priority under `settings.reviewPriorities` (P1 always; by default P2 in the first three rounds; P3 never). An open finding without a priority always blocks. The message lists the blocking ones with their URLs. Reaching a pass or a fail counts the review as a round. The review gate passing at this head records the `reviewPassed` checkpoint.",
  reads: ["change"],
  writes: [],
  invalidates: [],
  checkpoint: { name: "reviewPassed", scope: "gate" },
  reviewDecision: true,
  run({ context }) {
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    const round = change.reviewRound ?? 1;
    const policy = change.reviewPolicy ?? DEFAULT_REVIEW_PRIORITY_POLICY;
    const open = change.findings.filter((finding) => finding.state === "open" && findingBlocks(finding.priority, round, policy));
    if (open.length === 0) return pass();
    // Listed in words: the ids stay in the details and in change.listFindings.
    const lines = open.map((finding) => `- ${finding.path ? `${finding.path}${finding.line ? `:${finding.line}` : ""}` : "A comment"} by ${finding.author}${finding.url ? `: ${finding.url}` : ""}`);
    return fail(`${open.length} review finding${open.length === 1 ? " is" : "s are"} still open:\n${lines.join("\n")}`, { details: { blockers: open.map((finding) => finding.id) } });
  },
};

export const reviewThreadsResolved: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.reviewThreadsResolved",
  kind: "check",
  description: "Passes when every counted review thread of the change is resolved on the code host (the thread of an open advisory finding, or of one closed as won't fix, does not count until someone else comments on it; `round: decided` judges which findings are advisory by the last decided review round, for stages after the review), from the thread record `change.load` imported for the current head (pending until it exists; no model is called). Counted threads are those whose first comment is from the repository owner or a contributor (permission threshold or `extraTrustedLogins`), from a bot, or Conveyor's own finding threads; threads by other accounts are ignored. A resolved thread with an unanswered counted comment is open again. The message lists each open thread with its author and link.",
  reads: ["change"],
  writes: [],
  invalidates: [],
  config: z.object({ round: z.enum(["current", "decided"]).default("current") }).strict(),
  run({ context, config }) {
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    if (change.reviewThreads.importedHeadSha !== change.headSha) {
      return pending(`Review threads have not been imported for head ${change.headSha}`);
    }
    // After the review (the merge stage) the findings are judged by the round that decided, not by the next one.
    const round = (config as { round?: string } | undefined)?.round === "decided" ? change.reviewDecidedRound ?? change.reviewRound ?? 1 : change.reviewRound ?? 1;
    const policy = change.reviewPolicy ?? DEFAULT_REVIEW_PRIORITY_POLICY;
    // The thread of an advisory finding is not a reason to return, until someone else comments on it.
    const advisory = new Set(change.findings
      .filter((finding) => finding.state === "wontfix" || (finding.state === "open" && !findingBlocks(finding.priority, round, policy))).map((finding) => finding.id));
    const open = change.reviewThreads.threads.filter((thread) => threadIsOpen(thread)
      && !(thread.findingId !== undefined && advisory.has(thread.findingId) && !thread.unanswered && !thread.newComment));
    if (open.length === 0) return pass();
    const lines = open.map((thread) => `- ${thread.url} by ${thread.author ?? "an unknown account"}${thread.resolved ? " (new comment on a resolved thread)" : ""}`);
    return fail(`${open.length} review thread${open.length === 1 ? " is" : "s are"} still open on the code host; answer and resolve ${open.length === 1 ? "it" : "each"}:\n${lines.join("\n")}`);
  },
};

export const findingTools = [comment, resolveFinding, listFindings, dismissFinding];
export const advisoryTasks = [projectAdvisoryFindings, advisoryProjected];
