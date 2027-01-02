// Every store and engine write records its change as an event in the same transaction. One test per
// writer: the change happens, and its event is the newest one in the log.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { AdvisoryCiWatches } from "../../src/app/advisory-ci";
import { ManualGateApprovals } from "../../src/db/manual-gates";
import { CriterionApprovals } from "../../src/db/review-records";
import { ReviewFindings } from "../../src/db/review-findings";
import { ItemTodos } from "../../src/db/todos";
import type { EventType, StoredEvent } from "../../src/events/catalogue";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const ISSUE = "github:owner/my-app#1";

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-store-events-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  store.upsertIssue({ id: ISSUE, repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "T", body: "B", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z" });
  const enrollment = store.activateEnrollment(ISSUE);
  /** The events appended by `change`, without the payload noise of unrelated ones. */
  const during = (change: () => void): StoredEvent[] => {
    const after = store.events().latestSeq();
    change();
    return store.events().read({ afterSeq: after });
  };
  const types = (change: () => void): EventType[] => during(change).map((event) => event.type);
  return { store, enrollment, during, types, root };
}

const issueProjection = (over: Record<string, unknown> = {}) => ({
  id: ISSUE, repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "T", body: "B",
  sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z", ...over,
});

describe("item events", () => {
  test("a new source issue is discovered", async () => {
    const { store, types } = await world();
    expect(types(() => store.upsertIssue({ ...issueProjection(), id: "github:owner/my-app#2", sourceNumber: 2 }))).toEqual(["item.discovered"]);
  });
  test("an unchanged source issue records nothing", async () => {
    const { store, types } = await world();
    expect(types(() => store.upsertIssue(issueProjection()))).toEqual([]);
  });
  test("a changed source issue names the fields that changed", async () => {
    const { store, during } = await world();
    expect(during(() => store.upsertIssue(issueProjection({ title: "New", labels: ["bug", "conveyor"] })))[0]).toMatchObject({
      type: "item.updated", payload: { number: 1, changed: ["title", "labels"] },
    });
  });
  test("a new enrollment generation", async () => {
    const { store, types } = await world();
    store.endActiveEnrollment(ISSUE, "offboarded");
    expect(types(() => store.activateEnrollment(ISSUE))).toContain("item.enrolled");
  });
  test("an ended enrollment", async () => {
    const { store, types } = await world();
    expect(types(() => store.endActiveEnrollment(ISSUE, "offboarded"))).toContain("item.offboarded");
  });
  test("a projected stage change", async () => {
    const { store, during } = await world();
    expect(during(() => store.setIssueProjection(ISSUE, { stage: "review", state: "active", warning: null }))[0]).toMatchObject({
      type: "item.stageChanged", payload: { fromStage: null, fromState: null, toStage: "review", toState: "active" },
    });
  });
  test("a warning-only projection change records nothing", async () => {
    const { store, types } = await world();
    store.setIssueProjection(ISSUE, { stage: "review", state: "active", warning: null });
    expect(types(() => store.setIssueProjection(ISSUE, { stage: "review", state: "active", warning: "careful" }))).toEqual([]);
  });
  test("a queue rank change", async () => {
    const { store, types } = await world();
    expect(types(() => store.setQueueRank(ISSUE, 10))).toEqual(["item.queueChanged"]);
  });
  test("a promotion and the end of one", async () => {
    const { store, types } = await world();
    store.setIssueProjection(ISSUE, { stage: "review", state: "active", warning: null });
    expect(types(() => store.promoteIssue(ISSUE))).toEqual(["item.promoted"]);
    expect(types(() => store.promoteIssue(ISSUE))).toEqual([]);
    expect(types(() => store.unpromoteIssue(ISSUE))).toEqual(["item.unpromoted"]);
    expect(types(() => store.unpromoteIssue(ISSUE))).toEqual([]);
  });
  test("a relationship change", async () => {
    const { store, types } = await world();
    store.upsertIssue({ ...issueProjection(), id: "github:owner/my-app#2", sourceNumber: 2 });
    expect(types(() => store.replaceRelationships(ISSUE, null, ["github:owner/my-app#2"]))).toEqual(["item.relationshipsChanged"]);
  });
  test("an issue type change", async () => {
    const { store, types } = await world();
    expect(types(() => store.setIssueMetadata(ISSUE, { type: "Bug" }))).toEqual(["item.metadataChanged"]);
  });
  test("a stage record change", async () => {
    const { store, types } = await world();
    expect(types(() => store.setStageState({ issueId: ISSUE, stageId: "review", status: "ready", feedbackCycle: 0, configHash: "h" }))).toContain("stage.stateChanged");
  });
  test("a completed journey entry", async () => {
    const { store, types } = await world();
    expect(types(() => store.recordJourneyEvent({ issueId: ISSUE, stage: "review", kind: "resume", reason: "resumed" }))).toEqual(["journey.recorded"]);
  });
});

describe("execution events", () => {
  test("planned, pending, passed and woken tasks", async () => {
    const { store, types } = await world();
    const journal = store.executions();
    const epoch = journal.stageEpoch(ISSUE);
    let id = "";
    expect(types(() => {
      id = journal.planExecution({ itemId: ISSUE, stage: "review", stageEpoch: epoch, attempt: 1, list: "exit-gate", taskInstanceId: "gate" }).record.id;
    })).toEqual(["task.planned"]);
    expect(types(() => journal.markPending(id, { wakeAt: "2026-10-17T00:01:00Z", deadlineAt: null }, epoch))).toEqual(["task.pending"]);
    journal.saveCursor({ issueId: ISSUE, stage: "review", stageEpoch: epoch, attempt: 1, returns: 0, list: "exit-gate", taskInstanceId: "gate", state: "pending", feedback: null, pendingSince: null, wakeAt: "2026-10-17T00:01:00Z", deadlineAt: null }, epoch);
    expect(types(() => journal.wakeNow(ISSUE))).toEqual(["task.woken"]);
    expect(types(() => journal.completeExecution(id, { status: "pass" }, epoch))).toEqual(["task.passed"]);
  });
  test("a cursor that moves to another task or list records one task.moved, an unchanged save none", async () => {
    const { store, types, during } = await world();
    const journal = store.executions();
    const epoch = journal.stageEpoch(ISSUE);
    const cursor = { issueId: ISSUE, stage: "review", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions" as const, taskInstanceId: "a", state: "planned" as const, feedback: null, pendingSince: null, wakeAt: null, deadlineAt: null };
    expect(types(() => journal.saveCursor(cursor, epoch))).toEqual([]);
    expect(types(() => journal.saveCursor(cursor, epoch))).toEqual([]);
    expect(types(() => journal.saveCursor({ ...cursor, taskInstanceId: "b" }, epoch))).toEqual(["task.moved"]);
    const moved = during(() => journal.saveCursor({ ...cursor, taskInstanceId: "b", list: "exit-gate" }, epoch));
    expect(moved.map((event) => event.type)).toEqual(["task.moved"]);
    expect(moved[0]).toMatchObject({ issueId: ISSUE });
    expect(types(() => journal.saveCursor({ ...cursor, taskInstanceId: "b", list: "exit-gate" }, epoch))).toEqual([]);
  });
  test("flaky CI records one ci.flakyFailure with the check names, and an unchanged head none", async () => {
    const { store, during, types } = await world();
    const journal = store.executions();
    const recorded = during(() => { expect(journal.recordFlakyCi(ISSUE, "head1", ["Tests", "Lint"], "2026-10-17T00:00:00Z")).toBe(true); });
    expect(recorded.map((event) => event.type)).toEqual(["ci.flakyFailure"]);
    expect(recorded[0]).toMatchObject({ issueId: ISSUE, payload: { checkNames: ["Lint", "Tests"] } });
    expect(types(() => { expect(journal.recordFlakyCi(ISSUE, "head1", ["Tests"], "2026-10-17T00:01:00Z")).toBe(false); })).toEqual([]);
    // Another head is its own record.
    expect(types(() => { journal.recordFlakyCi(ISSUE, "head2", ["Tests"], "2026-10-17T00:02:00Z"); })).toEqual(["ci.flakyFailure"]);
  });
  test("a failed task", async () => {
    const { store, types } = await world();
    const journal = store.executions();
    const epoch = journal.stageEpoch(ISSUE);
    const { record } = journal.planExecution({ itemId: ISSUE, stage: "review", stageEpoch: epoch, attempt: 1, list: "exit-gate", taskInstanceId: "gate" });
    expect(types(() => journal.failExecution(record.id, { status: "fail" }, epoch))).toEqual(["task.failed"]);
  });
});

describe("run, conversation and review events", () => {
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "unavailable", durationMs: 0 };

  test("a run starts and finishes", async () => {
    const { store, types } = await world();
    expect(types(() => store.createRun({ id: "run-1", issueId: ISSUE, stageId: "review", attempt: 1, kind: "agent", status: "running", configHash: "h", startedAt: "2026-10-17T00:00:00Z" }))).toEqual(["run.started"]);
    expect(types(() => store.finishRun("run-1", { status: "succeeded", exitCode: 0, result: null, sessionId: null, usage }))).toContain("run.finished");
  });
  test("a run interrupted by a restart finishes as interrupted", async () => {
    const { store, during } = await world();
    store.createRun({ id: "run-1", issueId: ISSUE, stageId: "review", attempt: 1, kind: "agent", status: "running", configHash: "h", startedAt: "2026-10-17T00:00:00Z" });
    expect(during(() => store.recoverInterruptedExecutions("h")).find((event) => event.type === "run.finished")?.payload).toEqual({ runId: "run-1", status: "interrupted" });
  });
  test("a step starts and ends once", async () => {
    const { store, during } = await world();
    let id = "";
    expect(during(() => { id = store.stepExecutions().start({ itemId: ISSUE, stageId: "review", stepId: "check", kind: "script", machine: { kind: "coordinator" } }); }).map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "step.started", payload: { executionId: id, kind: "script", stage: "review" } },
    ]);
    expect(during(() => store.stepExecutions().setMachine(id, { kind: "coordinator" })).map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "step.placed", payload: { executionId: id, machine: "coordinator" } },
    ]);
    let waiting = "";
    during(() => { waiting = store.stepExecutions().start({ itemId: ISSUE, stageId: "review", stepId: "check", kind: "script" }); });
    expect(during(() => store.stepExecutions().discard(waiting)).map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "step.discarded", payload: { executionId: waiting } },
    ]);
    expect(store.stepExecutions().get(waiting)).toBeNull();
    expect(during(() => store.stepExecutions().discard(waiting))).toEqual([]);
    // A step that finds no worker starts waiting once; trying again keeps the first time and records nothing more.
    const parked = { itemId: ISSUE, stageId: "review", stepId: "check", attemptKey: "key-1" };
    expect(during(() => store.stepExecutions().waitForWorker(parked)).map(({ type, payload }) => ({ type, payload }))).toEqual([{ type: "step.waiting", payload: { stage: "review" } }]);
    expect(during(() => store.stepExecutions().waitForWorker(parked))).toEqual([]);
    const since = (store.sqlite().query("SELECT since FROM step_worker_waits").get() as { since: string }).since;
    // The step that then starts carries the wait; it ends when the step is placed, not when it starts unplaced.
    const placed = store.stepExecutions().start({ ...parked, kind: "script" });
    expect(store.sqlite().query("SELECT waiting_since FROM step_executions WHERE id = ?").get(placed)).toEqual({ waiting_since: since });
    expect(store.sqlite().query("SELECT count(*) AS n FROM step_worker_waits").get()).toEqual({ n: 1 });
    store.stepExecutions().setMachine(placed, { kind: "worker", workerId: "w", name: "pi" });
    expect(store.sqlite().query("SELECT count(*) AS n FROM step_worker_waits").get()).toEqual({ n: 0 });
    store.stepExecutions().finish(placed, "done");
    expect(during(() => store.stepExecutions().finish(id, "done")).map(({ type, payload }) => ({ type, payload }))).toEqual([{ type: "step.finished", payload: { executionId: id, outcome: "done" } }]);
    expect(during(() => store.stepExecutions().finish(id, "failed"))).toEqual([]);
    expect(store.stepExecutions().get(id)?.outcome).toBe("done");
  });
  test("a reuse records one event naming the original execution, a launch none [AC-25.2]", async () => {
    const { store, during } = await world();
    const steps = store.stepExecutions();
    const step = { itemId: ISSUE, stageId: "review", stepId: "check" };
    const original = steps.start({ ...step, kind: "script", machine: { kind: "coordinator" } });
    steps.finish(original, "done");
    expect(during(() => steps.keepResult(step, { executionId: original, fingerprint: "f", worker: null, result: { passed: true } }))).toEqual([]);
    let reused = "";
    expect(during(() => { reused = steps.reuse({ ...step, attemptKey: "key-2" }, original); }).map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "step.reused", payload: { executionId: original, stage: "review" } },
    ]);
    expect(steps.get(reused)).toMatchObject({ reusedFrom: original, outcome: "done", stepId: "check", kind: "script" });
    // The same attempt replayed (a crash after this write, before the task settled) records neither a second row nor a second event.
    expect(during(() => { expect(steps.reuse({ ...step, attemptKey: "key-2" }, original)).toBe(reused); })).toEqual([]);
    expect(steps.ofItem(ISSUE).filter((execution) => execution.reusedFrom !== null)).toHaveLength(1);
    expect(during(() => { steps.reuse({ ...step, attemptKey: "key-3" }, original); }).map(({ type }) => type)).toEqual(["step.reused"]);
    expect(steps.keptResult(step)).toMatchObject({ executionId: original, fingerprint: "f", result: { passed: true } });
  });
  test("AC-1.8: a memory kill is recorded once per execution, with the limit and the recorded peak (null when not known) and no text", async () => {
    const { store, during } = await world();
    const steps = store.stepExecutions();
    const first = steps.start({ itemId: ISSUE, stageId: "review", stepId: "check", kind: "script", machine: { kind: "coordinator" } });
    expect(during(() => steps.memoryKilled(first, 64 * 1024 ** 2, 60 * 1024 ** 2)).map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "step.memoryKilled", payload: { executionId: first, kind: "script", stage: "review", runId: null, memory: 67108864, peak: 62914560 } },
    ]);
    expect(during(() => steps.memoryKilled(first, 64 * 1024 ** 2, 60 * 1024 ** 2))).toEqual([]);
    const other = steps.start({ itemId: ISSUE, stageId: "review", stepId: "second", kind: "script", machine: { kind: "coordinator" } });
    expect(during(() => steps.memoryKilled(other, 64 * 1024 ** 2, null)).map(({ payload }) => payload)).toEqual([{ executionId: other, kind: "script", stage: "review", runId: null, memory: 67108864, peak: null }]);
    expect(during(() => steps.memoryKilled("unknown", null, null))).toEqual([]);
    const run = steps.start({ itemId: ISSUE, stageId: "review", stepId: null, kind: "agent", runId: "run-1", machine: { kind: "coordinator" } });
    expect(during(() => steps.memoryKilled(run, 0, 0)).map(({ payload }) => payload)).toEqual([{ executionId: run, kind: "agent", stage: "review", runId: "run-1", memory: null, peak: null }]);
    expect(steps.previousRunKilledForMemory(ISSUE, "run-2")).toBe(true);
    expect(steps.previousRunKilledForMemory(ISSUE, "run-1")).toBe(false);
  });
  test("a question is asked and answered", async () => {
    const { store, types } = await world();
    let questionId = "";
    expect(types(() => { questionId = store.openQuestion({ issueId: ISSUE, runId: null, prompt: "Which?", reason: "r", options: ["a", "b"] }).id; })).toEqual(["question.asked"]);
    expect(types(() => store.answerQuestion(questionId, "web", "a"))).toEqual(["answer.recorded"]);
  });
  test("a recorded answer counts once it completes", async () => {
    const { store, types } = await world();
    const { id } = store.openQuestion({ issueId: ISSUE, runId: null, prompt: "Which?", reason: "r", options: ["a"] });
    expect(types(() => store.recordQuestionAnswer(id, "web", "a"))).toEqual([]);
    expect(types(() => store.completeQuestionAnswer(id))).toEqual(["answer.recorded"]);
  });
  test("a conversation message", async () => {
    const { store, during } = await world();
    expect(during(() => store.appendConversationMessage({ issueId: ISSUE, runId: null, stageId: null, actorType: "user", actorId: "a", actorName: "A", actorTitle: null, message: "Hello" }))[0]).toMatchObject({
      type: "message.posted", payload: { role: "user" },
    });
  });
  test("a configured manual gate and board approval changes", async () => {
    const { store, types } = await world();
    const gates = new ManualGateApprovals(store.sqlite());
    expect(types(() => gates.approve({ issueId: ISSUE, stageId: "review", gateId: "gate", stageEpoch: 1, attempt: 1, accountId: "a", accountName: "A", approvedAt: "2026-10-17T00:00:00Z" }))).toEqual(["gate.approved"]);
    expect(types(() => gates.setBoardApprovalRequirement({ issueId: ISSUE, stageId: "review", changedAt: "2026-10-17T00:00:00Z", required: true }))).toEqual(["gate.boardApprovalChanged"]);
    expect(types(() => gates.approveBoard({ issueId: ISSUE, stageId: "review", stageEpoch: 1, attempt: 1, accountId: "a", accountName: "A", approvedAt: "2026-10-17T00:00:00Z" }))).toEqual(["gate.boardApproved"]);
  });
  test("an Operator decision is recorded once, corrected once, and a handover once", async () => {
    const { store, during, types } = await world();
    const decisions = store.operatorDecisions();
    const input = { key: "answer:q1", issueId: ISSUE, kind: "answer" as const, ref: "q1", stageId: "review", subject: "Which track?", choice: "beta", reason: "The plan says beta", createdAt: "2026-10-17T00:00:00Z" };
    const recorded = during(() => { expect(decisions.record(input)).toBe(true); });
    expect(recorded.map((event) => event.type)).toEqual(["operator.decisionRecorded"]);
    expect(JSON.stringify(recorded[0]!.payload)).not.toContain("beta");
    expect(types(() => { expect(decisions.record(input)).toBe(false); })).toEqual([]);
    expect(decisions.list()).toHaveLength(1);
    const id = decisions.list()[0]!.id;
    expect(types(() => { decisions.markCorrected(id, "changed", "2026-10-17T00:01:00Z"); })).toEqual(["operator.decisionCorrected"]);
    expect(types(() => { decisions.markCorrected(id, "changed", "2026-10-17T00:02:00Z"); })).toEqual([]);
    const question = store.openQuestion({ issueId: ISSUE, runId: null, prompt: "Which track?", reason: "r", options: ["stable", "beta"] });
    const handover = { issueId: ISSUE, questionId: question.id, category: "deleting data", recommended: "stable", reason: "r", createdAt: "2026-10-17T00:00:00Z" };
    expect(types(() => { decisions.recordHandover(handover); })).toEqual(["operator.questionHandedOver"]);
    expect(types(() => { decisions.recordHandover(handover); })).toEqual([]);
  });
  test("operator groups record an event when created or joined and none when unchanged", async () => {
    const { store, during, types } = await world();
    const other = "github:owner/my-app#2";
    store.upsertIssue({ id: other, repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.com/2", title: "T2", body: "B", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z" });
    store.openQuestion({ issueId: ISSUE, runId: null, prompt: "Which track?", reason: "r", options: ["stable", "beta"] });
    store.openQuestion({ issueId: other, runId: null, prompt: "Which track?", reason: "r", options: ["stable", "beta"] });
    const groups = store.operatorGroups();
    const input = { cause: "README unreadable", at: "2026-10-17T00:00:00Z", id: () => "g1" };
    const created = during(() => { groups.join({ ...input, issueIds: [ISSUE] }); });
    expect(created.map((event) => event.type)).toEqual(["operator.groupCreated", "operator.groupMemberAdded"]);
    expect(JSON.stringify(created.map((event) => event.payload))).not.toContain("README");
    expect(types(() => { groups.join({ ...input, groupId: "g1", issueIds: [other] }); })).toEqual(["operator.groupMemberAdded"]);
    expect(types(() => { groups.join({ ...input, groupId: "g1", issueIds: [other] }); })).toEqual([]);
  });
  test("an unchanged board approval requirement records nothing", async () => {
    const { store, types } = await world();
    const gates = new ManualGateApprovals(store.sqlite());
    expect(types(() => gates.setBoardApprovalRequirement({ issueId: ISSUE, stageId: "review", changedAt: "2026-10-17T00:00:00Z", required: false }))).toEqual([]);
    expect(types(() => gates.setBoardApprovalRequirement({ issueId: ISSUE, stageId: "review", changedAt: "2026-10-17T00:00:00Z", required: true }))).toEqual(["gate.boardApprovalChanged"]);
    expect(types(() => gates.setBoardApprovalRequirement({ issueId: ISSUE, stageId: "review", changedAt: "2026-10-17T00:01:00Z", required: true }))).toEqual([]);
  });
  test("a finding is created and dismissed", async () => {
    const { store, during } = await world();
    const findings = new ReviewFindings(store.sqlite());
    let findingId = "";
    const body = "Fix the confidential review text";
    const created = during(() => { findingId = findings.create({ issueId: ISSUE, runId: null, author: "reviewer", headSha: "abc", body, type: "security" }).id; }).map((event) => event.payload);
    expect(created).toEqual([{ findingId, type: "security", change: "created" }]);
    const dismissed = during(() => findings.dismiss(ISSUE, findingId, { actor: "a", reason: "fine", at: "2026-10-17T00:00:00Z" })).map((event) => event.payload);
    expect(dismissed).toEqual([{ findingId, type: "security", change: "dismissed" }]);
    expect(JSON.stringify([...created, ...dismissed])).not.toContain(body);
  });
  test("AC-1.3: an open finding is closed as won't fix once; a closed one is left alone and nothing is recorded", async () => {
    const { store, during } = await world();
    const findings = new ReviewFindings(store.sqlite());
    const make = (body: string) => findings.create({ issueId: ISSUE, runId: null, author: "reviewer", headSha: "abc", body, priority: "P3" }).id;
    const [a, b, c] = [make("A"), make("B"), make("C")] as [string, string, string];
    findings.resolve(ISSUE, b, "kaveh");
    findings.dismiss(ISSUE, c, { actor: "a", reason: "fine", at: "2026-10-17T00:00:00Z" });
    let first = false;
    const closed = during(() => { first = findings.wontFix(ISSUE, a, "conveyor", "2026-10-17T00:00:00Z"); }).map((event) => event.payload);
    expect(first).toBe(true);
    expect(closed).toEqual([{ findingId: a, type: "general", change: "wontfix" }]);
    expect(findings.get(ISSUE, a)?.state).toBe("wontfix");
    expect(findings.events(a).at(-1)?.kind).toBe("wontfix");
    const again = during(() => { expect([a, b, c].map((id) => findings.wontFix(ISSUE, id, "conveyor"))).toEqual([false, false, false]); });
    expect(again).toEqual([]);
    expect([b, c].map((id) => findings.get(ISSUE, id)?.state)).toEqual(["resolved", "dismissed"]);
    expect(findings.events(a).filter((event) => event.kind === "wontfix")).toHaveLength(1);
  });
  test("a finding is reclassified once and a repeated type records nothing", async () => {
    const { store, during } = await world();
    const findings = new ReviewFindings(store.sqlite());
    const id = findings.create({ issueId: ISSUE, runId: null, author: "reviewer", headSha: "abc", body: "text" }).id;
    const changed = during(() => findings.reclassify(ISSUE, id, "security", "operator")).map((event) => event.payload);
    expect(changed).toEqual([{ findingId: id, type: "security", change: "reclassified" }]);
    expect(during(() => findings.reclassify(ISSUE, id, "security", "operator"))).toEqual([]);
  });
  test("AC-5.1: reclassifying a prioritized finding as security records one finding.changed event and makes it P1", async () => {
    const { store, during } = await world();
    const findings = new ReviewFindings(store.sqlite());
    const id = findings.create({ issueId: ISSUE, runId: null, author: "reviewer", headSha: "abc", body: "text", type: "bug", priority: "P3" }).id;
    const changed = during(() => findings.reclassify(ISSUE, id, "security", "human:amir")).map((event) => event.payload);
    expect(changed).toEqual([{ findingId: id, type: "security", change: "reclassified" }]);
    expect(findings.get(ISSUE, id)?.priority).toBe("P1");
  });
  test("a to-do list change", async () => {
    const { store, types } = await world();
    expect(types(() => new ItemTodos(store.sqlite()).set(ISSUE, [{ id: "a", text: "A", status: "pending" }], null, "2026-10-17T00:00:00Z"))).toEqual(["todo.changed"]);
  });
  test("a recorded release lookup", async () => {
    const { store, types } = await world();
    const lookup = {
      runId: null, source: { kind: "github", repository: "owner/my-app" }, sourceName: "owner/my-app", options: { includePrereleases: false, count: 1 },
      fetchedAt: "2026-12-21T00:00:00Z", recordedAt: "2026-12-21T00:00:00Z", versions: [{ tag: "v1", url: "https://example.com/v1" }],
    };
    expect(types(() => store.releaseLookups().record(ISSUE, lookup))).toEqual(["release.lookedUp"]);
    expect(types(() => store.releaseLookups().list(ISSUE))).toEqual([]);
  });
  test("a criterion approval and its withdrawal", async () => {
    const { store, types } = await world();
    const approvals = new CriterionApprovals(store.sqlite());
    expect(types(() => approvals.approve({ issueId: ISSUE, criterionId: "c1", reviewer: "r", headSha: "abc", checkedAt: "2026-10-17T00:00:00Z", textHash: "x" }))).toEqual(["criterion.approvalChanged"]);
    expect(types(() => approvals.withdraw(ISSUE, "c1"))).toEqual(["criterion.approvalChanged"]);
  });
  test("a review baseline, only when the head changes", async () => {
    const { store, types } = await world();
    const sha = "a".repeat(40);
    expect(types(() => store.reviewBaselines().record(ISSUE, sha))).toEqual(["review.baselineRecorded"]);
    expect(types(() => store.reviewBaselines().record(ISSUE, sha))).toEqual([]);
  });
  test("criterion test evidence", async () => {
    const { store, types } = await world();
    expect(types(() => store.replaceCriterionTestEvidence(ISSUE, [{ criterionId: "c1", manual: true, tests: [], baseSatisfiedReason: null, recordedHead: "abc", sourceLinkHead: "abc", recordedAt: "2026-10-17T00:00:00Z" }]))).toEqual(["criterion.testsRecorded"]);
  });
});

describe("change, CI and source events", () => {
  const indicator = (state: "running" | "passing") => ({
    id: "ci", label: "CI", state, detail: state, progress: state === "passing" ? "1/1" : "0/1", url: null,
    observedAt: "2026-10-17T00:00:00Z", entries: [], reference: null,
  });

  test("a pull request is opened, then merged", async () => {
    const { store, types } = await world();
    expect(types(() => store.upsertPullRequest({ issueId: ISSUE, id: "pr-5", number: 5, url: "https://example.com/pull/5", state: "open" }))).toEqual(["change.opened"]);
    expect(types(() => store.upsertPullRequest({ issueId: ISSUE, id: "pr-5", number: 5, url: "https://example.com/pull/5", state: "closed", mergedAt: "2026-10-17T00:00:00Z" }))).toEqual(["change.stateChanged"]);
  });
  test("an indicator changes, repeats unchanged and is cleared", async () => {
    const { store, types } = await world();
    expect(types(() => store.saveIndicator(ISSUE, "abc", indicator("running"), true))).toEqual(["indicator.changed"]);
    expect(types(() => store.saveIndicator(ISSUE, "abc", indicator("running"), true))).toEqual([]);
    expect(types(() => store.clearIndicator(ISSUE, "ci"))).toEqual(["indicator.cleared"]);
  });
  test("an advisory CI watch starts", async () => {
    const { store, types } = await world();
    const watches = new AdvisoryCiWatches(store.advisoryWatchStore(), store.executions(), {
      resolve: () => { throw new Error("not polled"); }, post: () => {},
    });
    expect(types(() => watches.ensureWatch({ repositoryId: "repo", itemId: ISSUE, headSha: "abc", stage: "review", change: { changeId: "pr-5", url: "https://example.com/pull/5" }, now: Date.now() }))).toEqual(["advisoryCi.watchStarted"]);
  });
  test("a webhook delivery is stored once", async () => {
    const { store, types } = await world();
    expect(types(() => store.recordSourceEvent({ source: "github", deliveryId: "d1", eventType: "issues", payload: {}, repositoryId: "repo" }))).toEqual(["webhook.received"]);
    expect(types(() => store.recordSourceEvent({ source: "github", deliveryId: "d1", eventType: "issues", payload: {}, repositoryId: "repo" }))).toEqual([]);
  });
  test("a source mutation starts, completes and fails", async () => {
    const { store, types } = await world();
    let id = "";
    expect(types(() => { id = store.beginSourceMutation({ idempotencyKey: "k1", source: "github", operation: "labels", request: {} }).id; })).toEqual(["source.mutationStarted"]);
    expect(types(() => store.completeSourceMutation(id, {}))).toEqual(["source.mutationCompleted"]);
    const failing = store.beginSourceMutation({ idempotencyKey: "k2", source: "github", operation: "labels", request: {} });
    expect(types(() => store.failSourceMutation(failing.id, "denied"))).toEqual(["source.mutationFailed"]);
  });
  test("a workspace is recorded and removed", async () => {
    const { store, enrollment, types, root } = await world();
    expect(types(() => store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: root, branch: "conveyor/1", status: "active" }))).toEqual(["workspace.recorded"]);
    expect(types(() => store.markWorkspaceRemoved("w1"))).toEqual(["workspace.removed"]);
  });
});

describe("system events", () => {
  test("a repository is onboarded once and removed", async () => {
    const { store, types, root } = await world();
    expect(types(() => store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" }))).toEqual([]);
    expect(types(() => store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h2" }))).toEqual(["repository.onboarded"]);
    expect(types(() => store.removeRepositoriesExcept([]))).toEqual(["repository.removed"]);
  });
  test("a repository's visibility change", async () => {
    const { store, types } = await world();
    expect(types(() => store.setRepositoryTrustStatus({ repositoryId: "repo", visibility: "private", checkedAt: "2026-10-17T00:00:00Z", warning: null }))).toEqual(["repository.trustChanged"]);
    expect(types(() => store.setRepositoryTrustStatus({ repositoryId: "repo", visibility: "private", checkedAt: "2026-10-17T01:00:00Z", warning: null }))).toEqual([]);
  });
  test("a new configuration snapshot", async () => {
    const { store, types } = await world();
    expect(types(() => store.recordConfigSnapshot("hash-1", {}))).toEqual(["config.recorded"]);
    expect(types(() => store.recordConfigSnapshot("hash-1", {}))).toEqual([]);
  });
  test("account events never carry a password, its hash or a session", async () => {
    const { store, during } = await world();
    const events = during(() => {
      store.seedDashboardSuperuser("admin", "hash-of-secret-password");
      const user = store.createDashboardUser("someone", "another-password-hash");
      store.changeDashboardPassword(user.id, "third-password-hash");
      store.changeDashboardAvatar(user.id, "fox");
      store.deleteDashboardAccount(user.id);
    });
    expect(events.map((event) => event.type)).toEqual(["account.created", "account.created", "account.passwordChanged", "account.avatarChanged", "account.deleted"]);
    expect(JSON.stringify(events)).not.toMatch(/password-hash|secret-password|session/);
  });
  test("operator MCP tokens record creation and the first revocation only", async () => {
    const { store, types } = await world();
    let id = "";
    expect(types(() => { id = store.createOperatorMcpToken("laptop", "hash-1").id; })).toEqual(["operatorMcpToken.created"]);
    expect(types(() => store.revokeOperatorMcpToken(id))).toEqual(["operatorMcpToken.revoked"]);
    expect(types(() => store.revokeOperatorMcpToken(id))).toEqual([]);
    expect(types(() => store.revokeOperatorMcpToken("missing"))).toEqual([]);
  });
  test("workers record enrollment, joining, presence, leases and revocation, each only when it changes", async () => {
    const { store, types } = await world();
    const workers = store.workers();
    const later = new Date(Date.now() + 60_000).toISOString();
    let id = "";
    let lease = "";
    expect(types(() => workers.createEnrollment("pi", "hash-1", later))).toEqual(["worker.enrollmentCreated"]);
    expect(types(() => { id = workers.join("hash-1", "key-1")!.id; })).toEqual(["worker.joined"]);
    expect(types(() => workers.join("hash-1", "key-2"))).toEqual([]);
    expect(types(() => workers.createEnrollment("pi", "hash-2", later))).toEqual([]);
    expect(types(() => workers.setPresence(id, "connected"))).toEqual(["worker.presenceChanged"]);
    expect(types(() => workers.setPresence(id, "connected"))).toEqual([]);
    const version = (value: string) => ({ protocol: 1, version: value, architecture: "arm64" as const, slots: 1, engine: null, harnesses: {} });
    expect(types(() => workers.setPresence(id, "connected", version("1.0.0")))).toEqual([]);
    expect(types(() => workers.setPresence(id, "connected", version("1.0.0")))).toEqual([]);
    expect(types(() => workers.setPresence(id, "connected", version("1.1.0")))).toEqual(["worker.releaseChanged"]);
    expect(types(() => { lease = workers.grantLease(id, "job-1")!.id; })).toEqual(["worker.leaseGranted"]);
    expect(types(() => workers.grantLease(id, "job-1"))).toEqual([]);
    expect(types(() => workers.endLease("another-worker", lease, "released"))).toEqual([]);
    expect(types(() => workers.endLease(id, lease, "released"))).toEqual(["worker.leaseEnded"]);
    expect(types(() => workers.endLease(id, lease, "lost"))).toEqual([]);
    expect(types(() => workers.setDrained(id, false))).toEqual([]);
    expect(types(() => workers.setDrained(id, true))).toEqual(["worker.drainChanged"]);
    expect(types(() => workers.setDrained(id, true))).toEqual([]);
    expect(types(() => workers.setDrained(id, false))).toEqual(["worker.drainChanged"]);
    expect(types(() => workers.revoke(id))).toEqual(["worker.revoked"]);
    expect(types(() => workers.revoke(id))).toEqual([]);
  });
  test("push notification settings and subscriptions", async () => {
    const { store, types } = await world();
    const account = store.createDashboardUser("someone", "hash");
    expect(types(() => store.setPushPreferences(account.id, { questions: true, stopped: false, done: false }))).toEqual(["notifications.settingsChanged"]);
    expect(types(() => store.putPushSubscription(account.id, "https://push.example.com/1", { p256dh: "k", auth: "a" }))).toEqual(["notifications.subscribed"]);
    expect(types(() => store.deletePushSubscription(account.id, "https://push.example.com/1"))).toEqual(["notifications.unsubscribed"]);
  });
});
