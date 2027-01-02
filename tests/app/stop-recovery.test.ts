import { ContainerSetupError } from "../../src/isolation/agent-container";
import { readFile } from "node:fs/promises";

import { WORKER_FACTS } from "../support/worker-world";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import type { CiLinkedTarget, CiRun } from "../../src/app/ci-provider";
import { ConveyorStore } from "../../src/db/store";
import { deliverPushEvents } from "../../src/web/push";
import { causeKey, externalCauseKey } from "../../src/app/recovery";
import { codexProfile } from "../../src/plugins/codex/profile";
import { keepScriptLog } from "../../src/tasks/script-log";
import { ciRun, recoveryWorld, type RecoveryWorld } from "../support/recovery-world";
import { afterReactions, until as waitUntil } from "../support/wait";
import { ControlledClock } from "../support/controlled-clock";
import { systemClock } from "../../src/app/clock";

const worlds: RecoveryWorld[] = [];
afterEach(async () => { setSystemTime(); await Promise.all(worlds.splice(0).map((world) => world.close())); });
async function make(...args: Parameters<typeof recoveryWorld>): Promise<RecoveryWorld> {
  const world = await recoveryWorld(...args);
  worlds.push(world);
  return world;
}

/** An account with a stopped-notification subscription (two endpoints), and a sender that records what it was asked to send. */
function subscriber(store: ConveyorStore, preferences = { questions: true, stopped: true, done: true }) {
  const account = store.createDashboardUser("reader", "hash");
  store.putPushSubscription(account.id, "https://push.example/one", { p256dh: "k1", auth: "a1" });
  store.putPushSubscription(account.id, "https://push.example/two", { p256dh: "k2", auth: "a2" });
  store.setPushPreferences(account.id, preferences);
  const sent: Array<{ endpoint: string; payload: string }> = [];
  const deliver = () => deliverPushEvents(store, (issueId) => `/issues/${issueId}`, { publicKey: "p", privateKey: "k", subject: "mailto:ops@example.com" },
    async (subscription, payload) => { sent.push({ endpoint: subscription.endpoint, payload }); });
  return { sent, deliver };
}

describe("recovery ownership and eligibility", () => {
  test("AC-1.1 a completed stop starts exactly one initial recovery run, scoped to that stop, with no timer tick", async () => {
    const w = await make();
    w.seed("item", 1);
    w.setBody(async () => undefined);
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]!.prompt).toContain("Item item, stop stop-1");
    const run = w.store.getRun(w.runs[0]!.runId);
    expect(run).toMatchObject({ kind: "steering", issueId: "item" });
    expect(w.store.recoveryStop("stop-1")).toMatchObject({ issueId: "item" });
    w.store.events().append("journey.recorded", { transitionId: "stop-1", kind: "stopped", fromStage: "implementation", toStage: "implementation", status: "completed" }, { issueId: "item" });
    await w.settle();
    expect(w.runs).toHaveLength(1);
  });

  test("AC-1.3 without a periodic check, a stop owned by a dead run is resumed by the next tick", async () => {
    const w = await make();
    w.seed("item", 1);
    w.stopQuietly("stop-1", "item");
    expect(w.store.claimRecoveryStop({ stopId: "stop-1", issueId: "item", runId: "dead-run", baseSha: null })).toBe(true);
    const { service } = await w.restart();
    w.setBody(async () => undefined);
    await service.reconcileAll();
    await service.tick();
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
  });

  test("AC-1.4 without a periodic check, a stop recorded while the repository was paused is recovered once it resumes", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.store.pauseRepository("repo", "maintenance", "operator");
    w.setBody(async () => undefined);
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(0);
    await w.service.reconcileAll();
    await w.service.resumeRepository("repo");
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-1.2 a stop that is not completed, not a stop, or not enrolled starts no run", async () => {
    const w = await make();
    w.seed("pending", 1);
    w.seed("advanced", 2);
    w.seed("plain", 3, { labels: [] });
    w.store.beginStageTransition({ id: "p-1", issueId: "pending", fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null, detail: { reason: "x", requiredFixes: [], resultStatus: "blocked" } });
    w.store.beginStageTransition({ id: "a-1", issueId: "advanced", fromStage: "implementation", toStage: "review", kind: "advanced", sourceMutationId: null, detail: { reason: "x", requiredFixes: [], resultStatus: null } });
    w.store.completeStageTransition("a-1");
    w.stop("u-1", "plain");
    await w.settle();
    expect(w.runs).toHaveLength(0);
  });

  test("AC-2.1 a missed initial run is started for the current stop by the periodic check", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    w.stopQuietly("stop-1", "item");
    await w.service.reconcileAll();
    w.setBody(async () => undefined);
    expect(await w.service.runScheduledOperatorCheck()).not.toBeNull();
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]!.prompt).toContain("stop stop-1");
    expect(w.store.recoveryStop("stop-1")).toMatchObject({ issueId: "item", runs: 1 });
  });

  test("AC-2.2 the periodic check recovers only the stop that is current", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    w.stopQuietly("stop-1", "item");
    w.store.recordJourneyEvent({ issueId: "item", stage: "implementation", kind: "resumed", reason: "a person retried" });
    w.stopQuietly("stop-2", "item", "CI failed: test");
    await w.service.reconcileAll();
    await w.service.runScheduledOperatorCheck();
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]!.prompt).toContain("stop stop-2");
    expect(w.runs[0]!.prompt).not.toContain("stop-1");
    expect(w.store.recoveryStop("stop-1")).toBeNull();
  });
});

describe("recovery stop ownership under overlap, and when it is off", () => {
  test("AC-3.1 one run owns a stop while the initial run is live and the periodic check overlaps", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    const held = w.holdRuns();
    w.setBody(async () => { await held.gate; });
    w.stop("stop-1", "item");
    await w.service.reconcileAll();
    await held.started;
    expect(await w.service.runScheduledOperatorCheck()).toBeNull();
    expect(await w.service.runScheduledOperatorCheck()).toBeNull();
    held.open();
    await w.settle();
    expect(w.runs).toHaveLength(1);
  });

  test("AC-3.2 the periodic check and the stop event race for one owner", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    w.setBody(async () => undefined);
    w.stopQuietly("stop-1", "item");
    await w.service.reconcileAll();
    await Promise.all([
      w.service.runScheduledOperatorCheck(),
      (async () => { w.store.events().append("journey.recorded", { transitionId: "stop-1", kind: "stopped", fromStage: "implementation", toStage: "implementation", status: "completed" }, { issueId: "item" }); await w.store.events().settled(); })(),
    ]);
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.store.listIssueRuns("item").filter((run) => w.store.listRunEvents(run.id).some((event) => event.type === "operator.recovery"))).toHaveLength(1);
  });

  test("AC-4.1 with recovery off or absent, a stop starts no recovery run and notifies at once", async () => {
    for (const recovery of [{ enabled: false }, false] as const) {
      const w = await make({ recovery });
      const owner = subscriber(w.store);
      w.seed("item", 1);
      w.stop("stop-1", "item");
      await w.settle();
      expect(w.runs).toHaveLength(0);
      expect(w.store.recoveryStop("stop-1")).toBeNull();
      await owner.deliver();
      expect(owner.sent.map((entry) => JSON.parse(entry.payload))).toEqual([{ category: "stopped", url: "/issues/item" }, { category: "stopped", url: "/issues/item" }]);
    }
  });

  test("AC-5.1 with no Operator configured a stop starts no run and notifies at once; recovery needs a steering block", async () => {
    const w = await make({ steering: false });
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(0);
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-6.1 a paused item is left untouched, including by a run that started before the pause", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    const held = w.holdRuns();
    let outcome: Awaited<ReturnType<Parameters<Parameters<typeof w.setBody>[0]>[0]["attempt"]>>[] = [];
    w.setBody(async ({ attempt }) => {
      await held.gate;
      outcome = [
        await attempt("operator.retryStoppedItem", { itemId: "item", note: "retry", evidence: "The dependency has merged and the limit is gone", observation: { kind: "worker-available" } }),
        await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }),
        await attempt("operator.handOver", { itemId: "item", reason: "Needs the owner" }),
        await attempt("operator.reportStoppedItemOutcome", { itemId: "item", reason: "Needs the owner" }),
      ];
    });
    w.stop("stop-1", "item");
    await w.service.reconcileAll();
    await held.started;
    w.store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "item", body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked", "conveyor:paused"], sourceUpdatedAt: "2026-01-02T00:00:00Z" });
    w.store.setIssueProjection("item", { stage: "implementation", state: "paused", warning: null });
    held.open();
    await w.settle();
    expect(outcome.map((entry) => entry.ok)).toEqual([false, false, false, false]);
    expect(outcome.map((entry) => (entry as { error: string }).error.toLowerCase())).toEqual(Array(4).fill(expect.stringContaining("paused")));
    expect(w.labelWrites).toEqual([]);
    expect(w.ci.reruns).toEqual([]);
    expect(await w.service.runScheduledOperatorCheck()).toBeNull();
  });

  test("AC-7.1 a paused repository's stopped item is left untouched", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    const held = w.holdRuns();
    let error = "";
    let handOver = "";
    w.setBody(async ({ attempt }) => {
      await held.gate;
      const result = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" });
      error = result.ok ? "" : result.error;
      handOver = errorOf(await attempt("operator.handOver", { itemId: "item", reason: "Needs the owner" }));
    });
    w.stop("stop-1", "item");
    await w.service.reconcileAll();
    await held.started;
    w.store.pauseRepository("repo", "maintenance", "operator");
    held.open();
    await w.settle();
    expect(error).toContain("Repository is paused");
    expect(handOver).toContain("repository is paused");
    expect(w.ci.reruns).toEqual([]);
    expect(w.labelWrites).toEqual([]);
    w.stopQuietly("stop-2", "item", "CI failed: other");
    expect(await w.service.runScheduledOperatorCheck()).toBeNull();
    expect(w.runs).toHaveLength(1);
  });
});


type Attempted = { ok: true; value: unknown } | { ok: false; error: string };
const errorOf = (result: Attempted | undefined): string => (result && !result.ok ? result.error.toLowerCase() : "");
const messages = (w: RecoveryWorld, issueId = "item") => w.store.listConversationMessages(issueId).map((message) => message.message);
const mutationEvents = (w: RecoveryWorld, issueId = "item") => w.store.listIssueRuns(issueId).flatMap((run) => w.store.listRunEvents(run.id).filter((event) => event.type === "operator.recoveryAction"));
/** An item stopped at its CI gate with one failed rerunnable check, and a body that runs `act` inside the recovery run. */
async function ciStop(act: (context: Parameters<Parameters<RecoveryWorld["setBody"]>[0]>[0]) => Promise<void>, options: Parameters<typeof recoveryWorld>[0] = {}) {
  const w = await make(options);
  w.seed("item", 1);
  w.withChange("item");
  w.ci.runs = [ciRun("build", "failed")];
  w.ci.logs["id-build"] = "tail only";
  w.setBody(act);
  w.stop("stop-1", "item");
  await w.settle();
  return w;
}

describe("scope and fences of a recovery run", () => {
  test("AC-8.1 an action is refused while a person's manual retry of the item is in progress", async () => {
    const w = await make();
    w.seed("item", 1);
    const held = w.holdRuns();
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      await held.gate;
      results.push(await attempt("operator.retryStoppedItem", { itemId: "item", note: "n", evidence: "A person edited the text after the stop", observation: { kind: "worker-available" } }));
      results.push(await attempt("operator.returnToStage", { itemId: "item", stage: "implementation", evidence: "The work belongs to implementation" }));
      results.push(await attempt("operator.handOver", { itemId: "item", reason: "Needs the owner" }));
      results.push(await attempt("operator.reportStoppedItemOutcome", { itemId: "item", reason: "Needs the owner" }));
    });
    w.stop("stop-1", "item");
    await held.started;
    const gate = Promise.withResolvers<void>();
    w.gates.getIssue = gate.promise;
    const manual = w.service.retryIssue("item", "person retries", "maintainer");
    await waitUntil(() => w.gates.arrivals > 0);
    held.open();
    await waitUntil(() => results.length === 4);
    gate.resolve();
    await manual.catch(() => undefined);
    await w.settle();
    expect(results.map(errorOf).every((message) => message.includes("person"))).toBe(true);
    expect(results).toHaveLength(4);
    expect(messages(w).some((message) => message.includes("Recovery action"))).toBe(false);
  });

  test("AC-8.2 a person's work on another item does not block this item's recovery action", async () => {
    const w = await make();
    w.seed("item", 1);
    w.seed("other", 2);
    w.stopQuietly("other-stop", "other");
    const held = w.holdRuns();
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => {
      await held.gate;
      addedText(w, "The release is the stable track.");
      result = await attempt("operator.retryStoppedItem", retryWith("The release is the stable track."));
    });
    w.stop("stop-1", "item");
    await held.started;
    const gate = Promise.withResolvers<void>();
    w.gates.getIssue = gate.promise;
    w.gates.only = 2;
    const manual = w.service.retryIssue("other", "person retries", "maintainer");
    await waitUntil(() => w.gates.arrivals > 0);
    held.open();
    await waitUntil(() => result !== undefined);
    // The person's retry of the other item is still in progress when the Operator's action on this item was accepted.
    expect(result?.ok).toBe(true);
    expect(w.labelWrites.some((write) => write.number === 1)).toBe(true);
    gate.resolve();
    await manual.catch(() => undefined);
    await w.settle();
  });

  test("AC-8.1 an answer is refused while a person's answer to the item's question is in progress", async () => {
    const w = await make();
    w.seed("item", 1, { body: "The accepted release is stable." });
    const question = w.store.openQuestion({ issueId: "item", runId: null, prompt: "Which release track?", reason: "r", options: ["stable", "beta"] });
    const held = w.holdRuns();
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => {
      await held.gate;
      result = await attempt("operator.answerItemQuestion", { questionId: question.id, answer: "stable", evidence: "The accepted release is stable." });
    });
    w.stop("stop-1", "item", "Waiting for an answer");
    await held.started;
    const gate = Promise.withResolvers<void>();
    w.gates.labels = gate.promise;
    const person = w.service.answerQuestion(question.id, "beta", "web");
    await waitUntil(() => w.gates.arrivals > 0);
    held.open();
    await waitUntil(() => result !== undefined);
    gate.resolve();
    await person.catch(() => undefined);
    await w.settle();
    expect(errorOf(result)).toContain("person");
  });

  test("AC-9.1 a pending action is refused when a person resumed the item before it was applied", async () => {
    const w = await make();
    w.seed("item", 1, { body: "" });
    const held = w.holdRuns();
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => {
      await held.gate;
      result = await attempt("operator.retryStoppedItem", { itemId: "item", note: "n", evidence: "Added after the stop: use the stable track", });
    });
    w.stop("stop-1", "item");
    await held.started;
    const issue = w.sourceIssues.get(1)!;
    issue.body = "Added after the stop: use the stable track";
    issue.updatedAt = "2099-01-01T00:00:00Z";
    const gate = Promise.withResolvers<void>();
    w.gates.getIssue = gate.promise;
    held.open();
    await waitUntil(() => w.gates.arrivals > 0);
    w.gates.getIssue = null;
    await w.service.retryIssue("item", "person resumes", "maintainer");
    gate.resolve();
    await w.settle();
    expect(errorOf(result)).toMatch(/resumed|stale|superseded|person/);
    expect(w.labelWrites).toHaveLength(1);
    expect(w.store.recoveryAttemptCount("item", w.store.listRecoveryAttempts("item")[0]?.cause ?? "")).toBe(0);
  });

  test("AC-10.1 an action for a superseded stop is refused and the newer stop's run is unaffected", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    const held = w.holdRuns();
    const results: Attempted[] = [];
    let secondRun = 0;
    let reached!: () => void;
    const first = new Promise<void>((resolve) => { reached = resolve; });
    w.setBody(async ({ attempt, index }) => {
      if (index === 0) {
        reached();
        await held.gate;
        results.push(await attempt("operator.retryStoppedItem", { itemId: "item", note: "n", evidence: "x".repeat(20), observation: { kind: "ci-green", reference: "head-0001" } }));
        results.push(await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }));
        results.push(await attempt("operator.returnToStage", { itemId: "item", stage: "implementation", evidence: "x".repeat(20) }));
      } else secondRun += 1;
    });
    w.stop("stop-1", "item");
    await first;
    w.store.recordJourneyEvent({ issueId: "item", stage: "implementation", kind: "resumed", reason: "a person retried" });
    w.stop("stop-2", "item", "CI failed: test");
    await waitUntil(() => secondRun === 1);
    held.open();
    await w.settle();
    expect(results.map(errorOf).every((message) => message.includes("superseded"))).toBe(true);
    expect(w.ci.reruns).toEqual([]);
    expect(w.labelWrites).toEqual([]);
    expect(secondRun).toBe(1);
  });

  test("AC-10.2 a superseded run cannot hand over, and the newer stop's notification stays withheld", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    const first = w.holdRuns();
    const second = Promise.withResolvers<void>();
    const results: Attempted[] = [];
    let reached!: () => void;
    const started = new Promise<void>((resolve) => { reached = resolve; });
    w.setBody(async ({ attempt, index }) => {
      if (index === 1) { await second.promise; return; }
      reached();
      await first.gate;
      results.push(await attempt("operator.handOver", { itemId: "item", reason: "stale hand-over" }));
      results.push(await attempt("operator.reportStoppedItemOutcome", { itemId: "item", reason: "stale outcome" }));
    });
    w.stop("stop-1", "item");
    await started;
    w.store.recordJourneyEvent({ issueId: "item", stage: "implementation", kind: "resumed", reason: "a person retried" });
    w.store.setIssueProjection("item", { stage: "implementation", state: "active", warning: null });
    w.store.setIssueProjection("item", { stage: "implementation", state: "blocked", warning: "stopped" });
    w.stop("stop-2", "item", "CI failed: test");
    await waitUntil(() => w.runs.length === 2);
    first.open();
    await waitUntil(() => results.length === 2);
    expect(results.map(errorOf).every((message) => message.includes("superseded"))).toBe(true);
    expect(results).toHaveLength(2);
    expect(w.store.recoveryStop("stop-2")?.status).toBe("owned");
    expect(messages(w).some((message) => message.startsWith("Operator handover"))).toBe(false);
    await owner.deliver();
    expect(owner.sent).toEqual([]);
    second.resolve();
    await w.settle();
    // The older run finished first and cleared only its own stop: the newer stop, handed over later, still notifies once.
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    expect(w.store.recoveryStop("stop-2")?.status).toBe("handed-over");
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-11.1 a request to change an item outside the assigned stop is refused", async () => {
    const w = await make();
    w.seed("item", 1);
    w.seed("other", 2);
    w.stopQuietly("other-stop", "other");
    const question = w.store.openQuestion({ issueId: "other", runId: null, prompt: "Which release track?", reason: "r", options: ["stable", "beta"] });
    const results: Record<string, Attempted> = {};
    let own: Attempted | undefined;
    w.setBody(async ({ attempt }) => {
      results.retry = await attempt("operator.retryStoppedItem", { itemId: "other", note: "n", evidence: "x".repeat(20), observation: { kind: "worker-available" } });
      results.stage = await attempt("operator.returnToStage", { itemId: "other", stage: "implementation", evidence: "x".repeat(20) });
      results.answer = await attempt("operator.answerItemQuestion", { questionId: question.id, answer: "stable", evidence: "stable is the track" });
      results.rerun = await attempt("operator.requestCiRerun", { itemId: "other", checkName: "build", headSha: "head-0001" });
      results.track = await attempt("operator.trackExternalCause", { itemId: "other", kind: "outage", fingerprint: "f", evidence: "x".repeat(20), observation: { kind: "worker-available" } });
      own = await attempt("operator.handOver", { itemId: "item", reason: "Needs the owner to decide" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    for (const result of Object.values(results)) expect(result.ok).toBe(false);
    expect(Object.values(results).map(errorOf).every((message) => message.includes("assigned"))).toBe(true);
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open" });
    expect(w.labelWrites).toEqual([]);
    expect(w.ci.reruns).toEqual([]);
    expect(messages(w, "other")).toEqual([]);
    expect(own?.ok).toBe(true);
  });

  test("AC-12.1 failure logs outside the granted stop are refused", async () => {
    const w = await make();
    w.seed("item", 1);
    w.seed("other", 2);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.ci.fullLogs["id-build"] = "line 1\nfull";
    const results: Record<string, Attempted> = {};
    w.setBody(async ({ attempt }) => {
      results.other = await attempt("operator.getFailureLog", { itemId: "other", checkName: "build" });
      results.foreignRun = await attempt("operator.getFailureLog", { itemId: "item", checkRunId: "id-unrelated" });
      results.wrongHead = await attempt("operator.getFailureLog", { itemId: "item", checkName: "build", headSha: "head-0099" });
      results.own = await attempt("operator.getFailureLog", { itemId: "item", checkName: "build" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(results.other!.ok).toBe(false);
    expect(results.foreignRun!.ok).toBe(false);
    expect(results.wrongHead!.ok).toBe(false);
    expect(results.own).toMatchObject({ ok: true, value: { status: "available" } });
    expect(w.ci.reads).toEqual(["full id-build"]);
  });
});

describe("operator.getFailureLog of a linked job or run", () => {
  const job = (id: string, attempt: string, state: CiRun["state"]): CiLinkedTarget["jobs"][number] => ({
    id, name: "unit", state, url: `https://github.com/owner/my-app/actions/runs/5/job/${id}`, canRerun: false, hasLog: true, attempt, commit: "commit-other",
  });
  const setup = async () => {
    const w = await make();
    w.seed("item", 1);
    w.seed("other", 2);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.ci.fullLogs["id-build"] = "own log";
    const long = Array.from({ length: 500 }, (_, index) => index === 99 ? "it parses the string" : `row ${index + 1}`).join("\n");
    w.ci.fullLogs["j1"] = long;
    w.ci.fullLogs["j2"] = "later attempt passed";
    w.ci.targets.push(
      { repository: "owner/my-app", references: ["j1", "https://github.com/owner/my-app/actions/runs/5/job/j1"], target: { kind: "job", jobs: [job("j1", "1", "failed")] } },
      { repository: "owner/my-app", references: ["j2"], target: { kind: "job", jobs: [job("j2", "2", "passed")] } },
      { repository: "other/repo", references: ["foreign-1"], target: { kind: "job", jobs: [job("foreign-1", "1", "failed")] } },
    );
    w.ci.fullLogs["foreign-1"] = "secret of other/repo";
    return w;
  };

  test("AC-6.1 reads the linked attempt, the part around a text, and works as before without a link", async () => {
    const w = await setup();
    (w.config as { secrets?: string[] }).secrets = ["row 7 configured-secret"];
    w.ci.fullLogs["j1"] = `${w.ci.fullLogs["j1"]}\nrow 7 configured-secret`;
    const results: Record<string, Attempted> = {};
    w.setBody(async ({ attempt }) => {
      results.linked = await attempt("operator.getFailureLog", { itemId: "item", job: "https://github.com/owner/my-app/actions/runs/5/job/j1" });
      results.found = await attempt("operator.getFailureLog", { itemId: "item", job: "j1", find: "parses the string" });
      results.later = await attempt("operator.getFailureLog", { itemId: "item", job: "j2" });
      results.plain = await attempt("operator.getFailureLog", { itemId: "item", checkName: "build" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    const linked = (results.linked as { ok: true; value: { status: string; complete: boolean; content: string } }).value;
    expect(linked.status).toBe("available");
    expect(linked.content).toContain("attempt 1, commit commit-other, result failed");
    expect(linked.content).toContain("row 500");
    expect(linked.content).not.toContain("later attempt passed");
    expect(linked.content).not.toContain("configured-secret");
    const found = (results.found as { ok: true; value: { complete: boolean; content: string } }).value;
    expect(found.content).toContain("it parses the string");
    expect(found.content).not.toContain("row 500");
    expect(found.complete).toBe(false);
    expect((results.later as { ok: true; value: { content: string } }).value.content).toContain("attempt 2, commit commit-other, result passed");
    expect(results.plain).toMatchObject({ ok: true, value: { status: "available", complete: true, content: "own log", source: "ci:build" } });
  });

  test("AC-6.2 refuses another repository's job without reading it, and still enforces the granted item", async () => {
    const w = await setup();
    const results: Record<string, Attempted> = {};
    w.setBody(async ({ attempt }) => {
      results.url = await attempt("operator.getFailureLog", { itemId: "item", job: "https://github.com/other/repo/actions/runs/5/job/99" });
      results.id = await attempt("operator.getFailureLog", { itemId: "item", job: "foreign-1" });
      results.other = await attempt("operator.getFailureLog", { itemId: "other", job: "j1" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    for (const key of ["url", "id"]) {
      expect(results[key]).toMatchObject({ ok: true, value: { status: "unavailable" } });
      expect(JSON.stringify(results[key])).toContain("owner/my-app");
      expect(JSON.stringify(results[key])).not.toContain("secret of other/repo");
    }
    expect(results.other!.ok).toBe(false);
    expect(w.ci.reads.filter((read) => read.startsWith("full") || read.startsWith("log"))).toEqual([]);
  });
});


describe("CI evidence, reruns and logs", () => {
  test("AC-13.1 a stopped CI gate whose required checks are all green on the same current head resumes without a person", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "passed"), ciRun("test", "passed"), ciRun("lint", "failed")];
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(0);
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).not.toContain("conveyor:blocked");
    expect(messages(w).some((message) => message.includes("head-00") && message.includes("build, test"))).toBe(true);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    await owner.deliver();
    expect(owner.sent).toEqual([]);
  });

  test("AC-13.2 a mix of green and failing required checks does not resume", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "passed"), ciRun("test", "failed")];
    w.setBody(async () => undefined);
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.labelWrites).toEqual([]);
    expect(w.runs).toHaveLength(1);
  });

  test("AC-14.1 green checks on a superseded head cannot authorize resuming the current head", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.byCommit["head-old"] = [ciRun("build", "passed")];
    w.ci.byCommit["head-0001"] = [ciRun("build", "failed")];
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => {
      result = await attempt("operator.retryStoppedItem", { itemId: "item", note: "n", evidence: "Required checks passed on the previous head", observation: { kind: "ci-green", reference: "head-old" } });
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(errorOf(result)).toContain("head mismatch");
    expect(w.labelWrites).toEqual([]);
  });

  test("AC-15.1 the Operator can request a rerun of a rerunnable failed required check on the current head", async () => {
    let result: Attempted | undefined;
    const w = await ciStop(async ({ attempt }) => {
      result = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" });
    });
    expect(result).toMatchObject({ ok: true, value: { status: "requested" } });
    expect(w.ci.reruns).toEqual(["id-build"]);
    expect(mutationEvents(w)).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ action: "ci-rerun", stopId: "stop-1" }) }));
  });

  test("AC-15.2 a rerun is refused for a non-rerunnable, passing, non-required run or a stale head", async () => {
    const results: Record<string, Attempted> = {};
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("fixed", "failed", { canRerun: false }), ciRun("green", "passed"), ciRun("lint", "failed"), ciRun("build", "failed")];
    w.setBody(async ({ attempt }) => {
      results.fixed = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "fixed", headSha: "head-0001" });
      results.green = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "green", headSha: "head-0001" });
      results.lint = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "lint", headSha: "head-0001" });
      results.stale = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-9999" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    const reasons = Object.values(results).map(errorOf);
    expect(reasons.every((reason) => reason !== "")).toBe(true);
    expect(new Set(reasons).size).toBe(4);
    expect(w.ci.reruns).toEqual([]);
  });

  test("AC-15.3 repeating a rerun request for the same head and check reruns once", async () => {
    const second: Attempted[] = [];
    const w = await ciStop(async ({ attempt }) => {
      const input = { itemId: "item", checkName: "build", headSha: "head-0001" };
      await attempt("operator.requestCiRerun", input);
      second.push(await attempt("operator.requestCiRerun", input));
    });
    expect(w.ci.reruns).toEqual(["id-build"]);
    expect(second[0]).toMatchObject({ ok: true, value: { status: expect.stringMatching(/requested/) } });
  });

  test("AC-16.1 when the rerun completes the passing checks, Conveyor resumes the item without a person", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.setBody(async ({ attempt }) => { await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.labelWrites).toEqual([]);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
    w.ci.runs[0]!.state = "passed";
    w.store.events().append("ci.runUpdated", { repository: "owner/my-app", sha: "head-0001", changes: [5], completed: true }, { repositoryId: "repo" });
    await w.settle();
    expect(w.labelWrites).toHaveLength(1);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    expect(w.store.recoveryAttemptCount("item", w.store.listRecoveryAttempts("item")[0]!.cause)).toBe(0);
    await owner.deliver();
    expect(owner.sent).toEqual([]);
    expect(w.runs).toHaveLength(1);
  });

  test("AC-16.2 a rerun that fails again hands the stop over with the rerun listed, and notifies once", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.setBody(async ({ attempt, index }) => { if (index === 0) await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
    w.ci.runs[0]!.id = "id-build-2";
    w.ci.runs[0]!.state = "failed";
    w.store.events().append("ci.runUpdated", { repository: "owner/my-app", sha: "head-0001", changes: [5], completed: true }, { repositoryId: "repo" });
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    const handover = messages(w).find((message) => message.startsWith("Operator handover"))!;
    expect(handover).toContain("ci-rerun");
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
    expect(w.ci.reruns).toEqual(["id-build"]);
  });

  test("AC-17.1 a pending rerun cannot authorize retrying past the CI gate", async () => {
    let result: Attempted | undefined;
    const w = await ciStop(async ({ attempt }) => {
      await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" });
      result = await attempt("operator.retryStoppedItem", { itemId: "item", note: "n", evidence: "The rerun was requested", observation: { kind: "ci-green", reference: "head-0001" } });
    });
    expect(errorOf(result)).toContain("rerun is still pending");
    expect(w.labelWrites).toEqual([]);
  });

  test("AC-18.1 a permanent provider refusal is stated in the handover", async () => {
    const { CiRerunRejectedError } = await import("../../src/app/ci-provider");
    let result: Attempted | undefined;
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.ci.rerunError = new CiRerunRejectedError("Resource not accessible");
    w.setBody(async ({ attempt }) => { result = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { status: "refused" } });
    expect(w.ci.reruns).toEqual(["id-build"]);
    const handover = messages(w).find((message) => message.startsWith("Operator handover"))!;
    expect(handover).toContain("Resource not accessible");
    expect(handover).toContain("unavailable");
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
  });

  test("AC-18.2 a deferred rerun is not treated as permanent and spends no attempt", async () => {
    const { CiRerunDeferredError } = await import("../../src/app/ci-provider");
    let result: Attempted | undefined;
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.ci.rerunError = new CiRerunDeferredError("rate limited");
    w.setBody(async ({ attempt }) => { result = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { status: "deferred" } });
    expect(messages(w).join("\n")).not.toContain("permanently");
    expect(w.store.listRecoveryAttempts("item")).toEqual([]);
  });

  test("AC-13.1 a rerun of a check whose run is still open is deferred without a request or a record, and sent once it has completed", async () => {
    const results: Attempted[] = [];
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed", { invocationOpen: true })];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }));
      expect(w.ci.reruns).toEqual([]);
      expect(w.store.listRecoveryAttempts("item")).toEqual([]);
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(results[0]).toMatchObject({ ok: true, value: { status: "deferred" } });
    expect(messages(w).join("\n")).not.toMatch(/permanently|unavailable/);
    // The run has completed: the next request is sent.
    w.ci.runs = [ciRun("build", "failed")];
    w.setBody(async ({ attempt }) => { results.push(await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" })); });
    w.stop("stop-2", "item");
    await w.settle();
    expect(results[1]).toMatchObject({ ok: true, value: { status: "requested" } });
    expect(w.ci.reruns).toEqual(["id-build"]);
  });

  test("AC-19.1 the complete failed-check log is read without a tail limit", async () => {
    const lines = Array.from({ length: 5000 }, (_, index) => index === 11 ? "FAIL tests/a.test.ts > parses the string" : `line ${index + 1}`);
    let result: Attempted | undefined;
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.ci.fullLogs["id-build"] = lines.join("\n");
    w.setBody(async ({ attempt }) => { result = await attempt("operator.getFailureLog", { itemId: "item", checkName: "build" }); });
    w.stop("stop-1", "item");
    await w.settle();
    const value = (result as { value: { status: string; complete: boolean; content: string } }).value;
    expect(value).toMatchObject({ status: "available", complete: true });
    expect(value.content).toContain("line 1\n");
    expect(value.content).toContain("line 5000");
    expect(value.content.split("\n")).toHaveLength(5000);
  });

  test("AC-23.1 an unavailable log is an explicit unavailable result", async () => {
    const results: Record<string, Attempted> = {};
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("nolog", "failed", { hasLog: false }), ciRun("gone", "failed")];
    w.setBody(async ({ attempt }) => {
      results.hasLog = await attempt("operator.getFailureLog", { itemId: "item", checkName: "nolog" });
      results.notFound = await attempt("operator.getFailureLog", { itemId: "item", checkName: "gone" });
      results.script = await attempt("operator.getFailureLog", { itemId: "item", stepId: "test-step" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    for (const result of Object.values(results)) {
      expect(result).toMatchObject({ ok: true, value: { status: "unavailable" } });
      expect(((result as { value: { reason: string } }).value.reason).length).toBeGreaterThan(0);
      expect((result as { value: object }).value).not.toHaveProperty("content");
    }
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Logs unavailable");
  });
});


const LATER = "2099-01-01T00:00:00Z";
/** The source text of the item gains `text` after the stop, and the retry quotes it. */
function addedText(w: RecoveryWorld, text: string, number = 1) {
  const issue = w.sourceIssues.get(number)!;
  issue.body = `${issue.body}\n${text}`;
  issue.updatedAt = LATER;
}
const retryWith = (evidence: string, observation?: { kind: string; reference?: string }) =>
  ({ itemId: "item", note: "n", evidence, ...(observation ? { observation } : {}) });
const attemptsOf = (w: RecoveryWorld) => w.store.listRecoveryAttempts("item");

describe("evidence the Operator may retry on", () => {
  test("AC-20.1 the complete log of the failed script step of the stopped attempt is readable; a later attempt's is not", async () => {
    const w = await make();
    w.seed("item", 1);
    const first = w.store.stepExecutions().start({ itemId: "item", stageId: "implementation", stepId: "test", kind: "script" });
    w.store.stepExecutions().finish(first, "failed");
    await keepScriptLog(w.config.settings.artifacts, "item", first, Array.from({ length: 3000 }, (_, index) => `step line ${index + 1}`).join("\n"));
    setSystemTime(new Date(Date.now() + 5));
    let result: Attempted | undefined;
    const laterWritten = Promise.withResolvers<void>();
    w.setBody(async ({ attempt }) => {
      await laterWritten.promise;
      result = await attempt("operator.getFailureLog", { itemId: "item", stepId: "test" });
    });
    w.stop("stop-1", "item");
    setSystemTime(new Date(Date.now() + 5));
    const later = w.store.stepExecutions().start({ itemId: "item", stageId: "implementation", stepId: "test", kind: "script" });
    w.store.stepExecutions().finish(later, "failed");
    await keepScriptLog(w.config.settings.artifacts, "item", later, "a later attempt");
    laterWritten.resolve();
    await w.settle();
    const value = (result as { value: { status: string; complete: boolean; content: string } }).value;
    expect(value).toMatchObject({ status: "available", complete: true });
    expect(value.content).toContain("step line 1\n");
    expect(value.content).toContain("step line 3000");
    expect(value.content).not.toContain("a later attempt");
  });

  test("AC-21.1 a failed check log that identifies a failing test makes the recovery feedback name it", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed"), ciRun("quiet", "failed")];
    w.ci.fullLogs["id-build"] = "noise\nFAIL tests/a.test.ts > parses the string\nmore";
    w.ci.fullLogs["id-quiet"] = "nothing recognisable here";
    w.setBody(async ({ call }) => {
      await call("operator.getFailureLog", { itemId: "item", checkName: "build" });
      addedText(w, "The parser must accept an empty string.");
      await call("operator.retryStoppedItem", retryWith("The parser must accept an empty string."));
    });
    w.stop("stop-1", "item");
    await w.settle();
    const note = messages(w).find((message) => message.includes("Operator recovery retry"))!;
    expect(note).toContain("Failing test: parses the string (tests/a.test.ts)");
    const quiet = await make();
    quiet.seed("item", 1);
    quiet.withChange("item");
    quiet.ci.runs = [ciRun("quiet", "failed")];
    quiet.ci.fullLogs["id-quiet"] = "nothing recognisable here";
    quiet.setBody(async ({ call }) => {
      await call("operator.getFailureLog", { itemId: "item", checkName: "quiet" });
      addedText(quiet, "The parser must accept an empty string.");
      await call("operator.retryStoppedItem", retryWith("The parser must accept an empty string."));
    });
    quiet.stop("stop-1", "item");
    await quiet.settle();
    expect(messages(quiet).find((message) => message.includes("Operator recovery retry"))).not.toContain("Failing test");
  });

  test("AC-22.1 a failed script log that identifies a failing test makes the recovery feedback name it", async () => {
    const w = await make();
    w.seed("item", 1);
    const execution = w.store.stepExecutions().start({ itemId: "item", stageId: "implementation", stepId: "test", kind: "script" });
    w.store.stepExecutions().finish(execution, "failed");
    await keepScriptLog(w.config.settings.artifacts, "item", execution, "(fail) suite > parses the string [1.2ms]\n 1 fail");
    setSystemTime(new Date(Date.now() + 5));
    w.setBody(async ({ call }) => {
      addedText(w, "The parser must accept an empty string.");
      await call("operator.retryStoppedItem", retryWith("The parser must accept an empty string."));
    });
    w.stop("stop-1", "item", "script failed: test");
    await w.settle();
    expect(messages(w).find((message) => message.includes("Operator recovery retry"))).toContain("Failing test: suite > parses the string");
  });

  test("AC-24.1/AC-31.1 a blocking dependency verified merged lets the Operator retry, and the resumed agent hears what changed", async () => {
    const w = await make();
    w.seed("item", 1);
    w.seed("dep", 7);
    w.store.replaceRelationships("item", null, ["dep"]);
    w.store.upsertPullRequest({ issueId: "dep", id: "pr-7", number: 7, url: "https://example.com/owner/my-app/pull/7", state: "merged", mergedAt: "2026-01-02T00:00:00Z" });
    w.setBody(async ({ call }) => { await call("operator.retryStoppedItem", retryWith("The dependency was merged", { kind: "dependency-merged", reference: "dep" })); });
    w.stop("stop-1", "item", "Blocked by an unmerged dependency");
    await w.settle();
    expect(w.labelWrites).toHaveLength(1);
    expect(messages(w).find((message) => message.includes("Operator recovery retry"))).toContain("Verified change since the stop: dependency dep merged");
    expect(mutationEvents(w)).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ action: "retry", evidence: expect.stringContaining("dependency dep merged") }) }));
  });

  test("AC-24.2 a dependency that is open, or not a recorded blocker, gives no retry evidence", async () => {
    const results: Attempted[] = [];
    const w = await make();
    w.seed("item", 1);
    w.seed("dep", 7);
    w.seed("unrelated", 8);
    w.store.replaceRelationships("item", null, ["dep"]);
    w.store.upsertPullRequest({ issueId: "unrelated", id: "pr-8", number: 8, url: "https://example.com/owner/my-app/pull/8", state: "merged", mergedAt: "2026-01-02T00:00:00Z" });
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.retryStoppedItem", retryWith("The dependency was merged", { kind: "dependency-merged", reference: "dep" })));
      results.push(await attempt("operator.retryStoppedItem", retryWith("The dependency was merged", { kind: "dependency-merged", reference: "unrelated" })));
    });
    w.stop("stop-1", "item", "Blocked by an unmerged dependency");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(w.labelWrites).toEqual([]);
  });

  test("AC-25.1 a usage limit verified cleared lets the Operator retry; while it is active the retry is refused", async () => {
    let remaining = 0;
    const harness = { id: "codex", capabilities: { sessionResume: false }, profile: codexProfile, run: async () => { throw new Error("no"); }, quota: () => ({ fiveHour: { remaining, resetsAt: "2099-01-01T05:00:00Z", reportedAt: "2026-01-01T00:00:00Z" } }) };
    const w = await make({ harnesses: { codex: harness as never } });
    w.seed("item", 1);
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.retryStoppedItem", retryWith("The five hour window reset", { kind: "usage-limit-cleared" })));
      remaining = 100;
      results.push(await attempt("operator.retryStoppedItem", retryWith("The five hour window reset", { kind: "usage-limit-cleared" })));
    });
    w.stop("stop-1", "item", "Usage limit reached for the agent");
    await w.settle();
    expect(results[0]!.ok).toBe(false);
    expect(results[1]!.ok).toBe(true);
    expect(w.labelWrites).toHaveLength(1);
  });

  test("AC-26.1 a suitable worker verified available lets the Operator retry; a drained or unsuitable one does not", async () => {
    const w = await make();
    w.seed("item", 1);
    w.store.setRepositoryTrustStatus({ repositoryId: "repo", visibility: "private", checkedAt: new Date().toISOString(), warning: null });
    const worker = (() => {
      expect(w.store.workers().createEnrollment("w1", "token-hash", "2099-01-01T00:00:00Z")).toBe(true);
      return w.store.workers().join("token-hash", "public-key")!;
    })();
    w.store.workers().setPresence(worker.id, "connected", { ...WORKER_FACTS, memory: 8 * 1024 ** 3 });
    w.store.workers().setDrained(worker.id, true);
    const settings = w.config.settings as unknown as { resources?: { memory: string } };
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      const retry = async () => results.push(await attempt("operator.retryStoppedItem", retryWith("A worker connected again", { kind: "worker-available" })));
      await retry();
      // Connected and not draining, but the step asks for more memory than the worker has.
      w.store.workers().setDrained(worker.id, false);
      settings.resources = { memory: "64GiB" };
      await retry();
      delete settings.resources;
      await retry();
    });
    w.stop("stop-1", "item", "No worker is available for the step");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false, true]);
  });

  test("AC-27.1 a base ref that moved since the stop is accepted as evidence; an unchanged base is refused", async () => {
    const w = await make();
    w.seed("item", 1);
    const base = { sha: "base-aaaa" };
    (w.host as unknown as { baseSha: () => Promise<string> }).baseSha = async () => base.sha;
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.retryStoppedItem", retryWith("The base branch moved", { kind: "base-moved" })));
      base.sha = "base-bbbb";
      results.push(await attempt("operator.retryStoppedItem", retryWith("The base branch moved", { kind: "base-moved" })));
    });
    w.stop("stop-1", "item", "Merge conflict with the base branch");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, true]);
    expect(mutationEvents(w)[0]!.payload).toMatchObject({ evidence: expect.stringContaining("base moved base-aa -> base-bb") });
  });

  test("AC-28.1 source text the owner added after the stop remains valid evidence; text already in the stop is refused", async () => {
    const w = await make();
    w.seed("item", 1, { body: "Original text of the item." });
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.retryStoppedItem", retryWith("Original text of the item.")));
      addedText(w, "The release is the stable track.");
      results.push(await attempt("operator.retryStoppedItem", retryWith("The release is the stable track.")));
    });
    w.stop("stop-1", "item", "Needs a decision", "implementation", "Original text of the item.");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, true]);
  });

  test("AC-29.1 a person's conversation message after the stop is valid evidence; the Operator's own message is not", async () => {
    const w = await make();
    w.seed("item", 1);
    w.seed("other", 2);
    w.stopQuietly("other-stop", "other");
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      w.store.appendConversationMessage({ issueId: "item", runId: null, stageId: "implementation", actorType: "user", actorId: "maintainer", actorName: "Maintainer", actorTitle: null, message: "Use the stable track please" });
      w.store.appendConversationMessage({ issueId: "item", runId: null, stageId: "implementation", actorType: "conveyor", actorId: "recovery-operator", actorName: "Operator", actorTitle: null, message: "Operator note about the beta track" });
      results.push(await attempt("operator.retryStoppedItem", retryWith("Operator note about the beta track")));
      results.push(await attempt("operator.retryStoppedItem", retryWith("Use the stable track please")));
    });
    w.stop("stop-1", "item", "Needs a decision");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, true]);
  });

  test("AC-30.1 an unverified assertion that the blocker cleared is refused and spends no attempt", async () => {
    let result: Attempted | undefined;
    const w = await make();
    w.seed("item", 1);
    w.setBody(async ({ attempt }) => { result = await attempt("operator.retryStoppedItem", retryWith("The dependency has been merged and the limit is gone")); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(errorOf(result)).toContain("not verified");
    expect(w.labelWrites).toEqual([]);
    expect(attemptsOf(w)).toEqual([]);
  });
});

describe("returning to a stage and answering questions", () => {
  test("AC-32.1 verified evidence returns the item to an earlier configured stage through the ordinary transition", async () => {
    const w = await make();
    w.seed("item", 1, { stage: "review" });
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => {
      addedText(w, "The change must be reworked in implementation.");
      result = await attempt("operator.returnToStage", { itemId: "item", stage: "implementation", evidence: "The change must be reworked in implementation." });
    });
    w.stop("stop-1", "item", "Review is blocked", "review");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { stageId: "implementation" } });
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:implementation");
    expect(w.labelWrites[0]!.labels).not.toContain("conveyor:review");
    expect(w.store.listStageTransitions("item").at(-1)).toMatchObject({ kind: "resumed" });
    expect(messages(w).some((message) => message.includes("return-to-stage") && message.includes("reworked in implementation"))).toBe(true);
  });

  test("AC-33.1 a return target outside the configured earlier stages is refused", async () => {
    const results: Attempted[] = [];
    const w = await make();
    w.seed("item", 1, { stage: "review" });
    w.setBody(async ({ attempt }) => {
      for (const stage of ["deploy", "review", "merge"]) results.push(await attempt("operator.returnToStage", { itemId: "item", stage, evidence: "The work belongs elsewhere" }));
    });
    w.stop("stop-1", "item", "Review is blocked", "review");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false, false]);
    expect(results.map(errorOf).every((message) => message.includes("allowed earlier stages are implementation"))).toBe(true);
    expect(w.labelWrites).toEqual([]);
  });

  test("AC-34.1 authoritative evidence that decides an open question lets the Operator answer through the existing flow", async () => {
    const w = await make();
    w.seed("item", 1, { body: "The accepted release is stable." });
    const question = w.store.openQuestion({ issueId: "item", runId: null, prompt: "Which release track?", reason: "r", options: ["stable", "beta"] });
    w.setBody(async ({ call }) => { await call("operator.answerItemQuestion", { questionId: question.id, answer: "stable", evidence: "The accepted release is stable." }); });
    w.stop("stop-1", "item", "Waiting for an answer");
    await w.settle();
    await w.service.answerFollowUpsSettled();
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "answered" });
    expect(mutationEvents(w)).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ action: "answer", evidence: "The accepted release is stable." }) }));
  });

  test("AC-34.2 an answer for a question of another item is refused", async () => {
    let result: Attempted | undefined;
    const w = await make();
    w.seed("item", 1);
    w.seed("other", 2, { body: "The accepted release is stable." });
    const question = w.store.openQuestion({ issueId: "other", runId: null, prompt: "Which release track?", reason: "r", options: ["stable", "beta"] });
    w.setBody(async ({ attempt }) => { result = await attempt("operator.answerItemQuestion", { questionId: question.id, answer: "stable", evidence: "The accepted release is stable." }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(result?.ok).toBe(false);
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open" });
  });

  test("AC-35.1 a product choice left open is not answered, and the stop is handed over", async () => {
    const results: Attempted[] = [];
    const w = await make();
    w.seed("item", 1, { body: "Both blue and green were discussed." });
    const question = w.store.openQuestion({ issueId: "item", runId: null, prompt: "Should it be blue or green?", reason: "r", options: ["blue", "green"] });
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.answerItemQuestion", { questionId: question.id, answer: "blue", evidence: "Both blue and green were discussed." }));
      results.push(await attempt("operator.answerItemQuestion", { questionId: question.id, answer: "blue", evidence: "The owner prefers blue, made up." }));
    });
    w.stop("stop-1", "item", "Waiting for an answer");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open" });
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
  });
});


const outage = (item = "item") => ({ itemId: item, kind: "ci-outage", fingerprint: "runner-pool-down", evidence: "The runner pool never started the build check", observation: { kind: "ci-never-started" } });
const neverStarted = ciRun("build", "failed", { neverStarted: { annotation: "no runner" } });

describe("external cause tracking", () => {
  test("AC-36.1 a verified external cause with no tracking issue is filed with its evidence, in the item's repository by default", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [neverStarted];
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => { result = await attempt("operator.trackExternalCause", outage()); });
    w.stop("stop-1", "item", "Check build never started");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { status: "linked", issueNumber: 101 } });
    expect(w.created).toHaveLength(1);
    expect(w.created[0]!.address).toBe("owner/my-app");
    expect(w.created[0]!.body).toContain("The runner pool never started the build check");
    expect(w.created[0]!.labels).toEqual([]);
    expect(mutationEvents(w)).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ action: "track-external-cause", target: expect.objectContaining({ issueNumber: 101 }) }) }));
  });

  test("AC-36.2 an authorized configured tracking repository is used; an unauthorized one is refused and nothing is created", async () => {
    const w = await make({ recovery: { trackingRepository: "tracker" } });
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [neverStarted];
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      w.store.pauseRepository("tracker", "maintenance", "operator");
      results.push(await attempt("operator.trackExternalCause", outage()));
      w.store.resumeRepository("tracker");
      results.push(await attempt("operator.trackExternalCause", outage()));
    });
    w.stop("stop-1", "item", "Check build never started");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, true]);
    expect(w.created.map((issue) => issue.address)).toEqual(["owner/tracker"]);
  });

  test("AC-36.3 an unverified external cause files nothing", async () => {
    const results: Attempted[] = [];
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.trackExternalCause", { itemId: "item", kind: "ci-outage", fingerprint: "f", evidence: "The runner pool is down, trust me" }));
      results.push(await attempt("operator.trackExternalCause", outage()));
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(w.created).toEqual([]);
  });

  test("AC-37.1 a second item with the same verified cause is linked to the existing tracking issue", async () => {
    const w = await make();
    for (const [id, number] of [["item", 1], ["second", 2]] as const) { w.seed(id, number); w.withChange(id); }
    w.ci.runs = [neverStarted];
    w.setBody(async ({ call, input }) => { await call("operator.trackExternalCause", outage(input.prompt.includes("Item second") ? "second" : "item")); });
    w.stop("stop-1", "item", "Check build never started");
    await w.settle();
    w.stop("stop-2", "second", "Check build never started");
    await w.settle();
    expect(w.created).toHaveLength(1);
    expect(mutationEvents(w, "second")).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ target: expect.objectContaining({ issueNumber: 101 }) }) }));
    expect(messages(w, "second").some((message) => message.includes("issues/101"))).toBe(true);
    expect(w.comments.map((comment) => comment.number)).toEqual([101]);
  });

  test("AC-38.1 two runs reporting the same cause concurrently produce a single tracking issue", async () => {
    const w = await make();
    for (const [id, number] of [["item", 1], ["second", 2]] as const) { w.seed(id, number); w.withChange(id); }
    w.ci.runs = [neverStarted];
    const gate = Promise.withResolvers<void>();
    w.gates.createIssue = gate.promise;
    w.setBody(async ({ call, input }) => { await call("operator.trackExternalCause", outage(input.prompt.includes("Item second") ? "second" : "item")); });
    w.stop("stop-1", "item", "Check build never started");
    w.stop("stop-2", "second", "Check build never started");
    await waitUntil(() => w.runs.length === 2 && w.gates.arrivals > 0);
    gate.resolve();
    await w.settle();
    expect(w.created).toHaveLength(1);
    expect(mutationEvents(w, "item")).toHaveLength(1);
    expect(mutationEvents(w, "second")).toHaveLength(1);
  });

  test("AC-39.1 after a restart a later report reuses the recorded tracking issue, and an interrupted filing resumes without a duplicate", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [neverStarted];
    const itemOf = (prompt: string) => /Item (\w+),/.exec(prompt)![1]!;
    w.setBody(async ({ call, input }) => { await call("operator.trackExternalCause", outage(itemOf(input.prompt))); });
    w.stop("stop-1", "item", "Check build never started");
    await w.settle();
    expect(w.created).toHaveLength(1);
    await w.restart();
    w.seed("second", 2);
    w.withChange("second");
    w.stop("stop-2", "second", "Check build never started");
    await w.settle();
    expect(w.created).toHaveLength(1);
    expect(mutationEvents(w, "second")).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ target: expect.objectContaining({ issueNumber: 101 }) }) }));
    // An interrupted filing: the row was claimed and the source created the issue, but the link was never recorded.
    const interrupted = externalCauseKey("ci-outage", "other-outage");
    w.store.claimRecoveryCause(interrupted, "repo");
    w.created.push({ address: "owner/my-app", title: "t", body: `<!-- conveyor-recovery-cause:${interrupted} -->`, labels: [], number: 555 });
    w.seed("third", 3);
    w.withChange("third");
    w.setBody(async ({ call }) => { await call("operator.trackExternalCause", { ...outage("third"), fingerprint: "other-outage" }); });
    w.stop("stop-3", "third", "Check build never started");
    await w.settle();
    expect(w.created).toHaveLength(2);
    expect(w.store.recoveryCause(interrupted)).toMatchObject({ issueNumber: 555 });
  });
});


/** Puts the item back into a stopped state on the source and records a new stop with the same stage and reason. */
function restop(w: RecoveryWorld, id: string, reason = "CI failed: build", issueId = "item", number = 1) {
  const labels = ["conveyor", "conveyor:implementation", "conveyor:blocked"];
  w.sourceIssues.get(number)!.labels = labels;
  w.store.upsertIssue({ id: issueId, repositoryId: "repo", sourceNumber: number, sourceUrl: "https://example.com/1", title: issueId, body: "", sourceState: "open", labels, sourceUpdatedAt: new Date().toISOString() });
  w.store.setIssueProjection(issueId, { stage: "implementation", state: "active", warning: null });
  w.store.setIssueProjection(issueId, { stage: "implementation", state: "blocked", warning: "stopped" });
  w.store.setStageState({ issueId, stageId: "implementation", status: "blocked", feedbackCycle: 0, configHash: w.config.hash });
  w.stop(id, issueId, reason);
}
const X = causeKey("implementation", "CI failed: build");
const spend = (w: RecoveryWorld, cause: string, times: number, stopId = "old") => {
  for (let index = 0; index < times; index += 1) w.store.recordRecoveryAttempt({ issueId: "item", cause, stopId, action: "retry", evidence: `earlier attempt ${index + 1}`, limit: 2 });
};

describe("attempts and handover", () => {
  test("AC-40.1 a third attempt against the same unresolved cause is refused", async () => {
    const results: Attempted[] = [];
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("a", "failed"), ciRun("b", "failed"), ciRun("c", "failed")];
    w.setBody(async ({ attempt }) => {
      for (const checkName of ["a", "b", "c"]) results.push(await attempt("operator.requestCiRerun", { itemId: "item", checkName, headSha: "head-0001" }));
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([true, true, false]);
    expect(errorOf(results[2])).toContain("attempt limit");
    expect(w.ci.reruns).toEqual(["id-a", "id-b"]);
    expect(w.store.recoveryAttemptCount("item", X)).toBe(2);
  });

  test("AC-40.2 refused, stale and transiently failed runs spend no attempt; two real attempts then succeed", async () => {
    const results: Attempted[] = [];
    const w = await make({ backoff: 5 });
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("a", "failed"), ciRun("b", "failed")];
    w.setBody(async ({ attempt, index }) => {
      if (index === 0) {
        results.push(await attempt("operator.retryStoppedItem", retryWith("The dependency has been merged and the limit is gone")));
        expect(w.store.recoveryAttemptCount("item", X)).toBe(0);
        throw new Error("the Operator is temporarily unavailable");
      }
      for (const checkName of ["a", "b"]) results.push(await attempt("operator.requestCiRerun", { itemId: "item", checkName, headSha: "head-0001" }));
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, true, true]);
    expect(w.store.recoveryAttemptCount("item", X)).toBe(2);
  });

  test("AC-41.1 the two-attempt limit survives a restart", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("a", "failed"), ciRun("b", "failed")];
    w.setBody(async ({ attempt }) => { for (const checkName of ["a", "b"]) await attempt("operator.requestCiRerun", { itemId: "item", checkName, headSha: "head-0001" }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.store.recoveryAttemptCount("item", X)).toBe(2);
    const { store, service } = await w.restart();
    expect(store.recordRecoveryAttempt({ issueId: "item", cause: X, stopId: "stop-2", action: "retry", evidence: "third", limit: 2 })).toBeNull();
    w.setBody(async () => { throw new Error("must not run"); });
    restop(w, "stop-2");
    w.stopQuietly("stop-3", "item");
    await service.reconcileAll();
    await service.runScheduledOperatorCheck();
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(store.recoveryStop("stop-3")?.status).toBe("handed-over");
  });

  test("AC-42.1 a new stop with a different verified cause starts a fresh attempt count", async () => {
    const w = await make();
    w.seed("item", 1);
    w.seed("dep", 7);
    w.store.replaceRelationships("item", null, ["dep"]);
    w.store.upsertPullRequest({ issueId: "dep", id: "pr-7", number: 7, url: "https://example.com/owner/my-app/pull/7", state: "merged", mergedAt: "2026-01-02T00:00:00Z" });
    spend(w, X, 2);
    const Y = causeKey("implementation", "Blocked by an unmerged dependency");
    w.setBody(async ({ call }) => { await call("operator.retryStoppedItem", retryWith("The dependency was merged", { kind: "dependency-merged", reference: "dep" })); });
    w.stop("stop-1", "item", "Blocked by an unmerged dependency");
    await w.settle();
    expect(w.labelWrites).toHaveLength(1);
    expect(w.store.recoveryAttemptCount("item", Y)).toBe(1);
    expect(w.store.recoveryAttemptCount("item", X)).toBe(2);
  });

  test("AC-43.1 two failed attempts hand the current stop to the owner, who is notified once", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    spend(w, X, 2);
    w.setBody(async () => { throw new Error("must not run"); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(0);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).some((message) => message.startsWith("Operator handover") && message.includes("2 recovery attempts"))).toBe(true);
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-44.1 a stop whose only remaining action needs a person is handed over at once, spending no attempt", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.setBody(async ({ call }) => { await call("operator.handOver", { itemId: "item", reason: "Only a person can grant the repository permission" }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(w.store.recoveryAttemptCount("item", X)).toBe(0);
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-45.1 a handover after attempted recovery records what the Operator tried, in order", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("a", "failed"), ciRun("b", "failed")];
    w.setBody(async ({ call }) => {
      await call("operator.requestCiRerun", { itemId: "item", checkName: "a", headSha: "head-0001" });
      await call("operator.requestCiRerun", { itemId: "item", checkName: "b", headSha: "head-0001" });
      await call("operator.handOver", { itemId: "item", reason: "Both reruns failed" });
    });
    w.stop("stop-1", "item");
    await w.settle();
    const handover = messages(w).find((message) => message.startsWith("Operator handover"))!;
    expect(handover.indexOf("1. ")).toBeGreaterThan(-1);
    expect(handover.indexOf("a@head-0001")).toBeLessThan(handover.indexOf("b@head-0001"));
    expect(handover).toContain("ci-rerun");
  });

  test("AC-46.1 a handover that needs a decision states the owner's choices as plain text", async () => {
    const w = await make();
    w.seed("item", 1);
    w.store.openQuestion({ issueId: "item", runId: null, prompt: "Which release track?", reason: "r", options: ["stable", "beta"] });
    w.setBody(async ({ call }) => { await call("operator.handOver", { itemId: "item", reason: "The product choice is open" }); });
    w.stop("stop-1", "item", "Waiting for an answer");
    await w.settle();
    const handover = messages(w).find((message) => message.startsWith("Operator handover"))!;
    expect(handover).toContain("Choices: answer the open question; retry the item");
    expect(handover).toContain("move the item to another stage");
  });

  test("AC-47.1 the stop's recorded reason is available on handover and unchanged", async () => {
    const w = await make();
    w.seed("item", 1);
    w.setBody(async ({ call }) => { await call("operator.handOver", { itemId: "item", reason: "Needs the owner" }); });
    w.stop("stop-1", "item", "CI failed: build");
    await w.settle();
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Stop reason: CI failed: build");
    const { latestStopReason } = await import("../../src/app/item-history");
    expect(latestStopReason(w.store, "item")).toBe("CI failed: build");
    expect(w.store.getIssue("item")).toMatchObject({ projectedState: "blocked", warning: "stopped" });
  });
});

describe("the Operator's availability", () => {
  const usageLimit = () => Object.assign(new Error("usage limit reached"), { kind: "usage-limit" });

  test("AC-48.1/AC-50.1 on a usage limit or a transient failure with a usable fallback agent, recovery runs on the fallback", async () => {
    for (const failure of [usageLimit(), new Error("the harness exited 1")]) {
      const w = await make({ recovery: { fallbackAgent: "standby" } });
      w.seed("item", 1);
      w.setBody(async ({ agent, call }) => {
        if (agent === "primary") throw failure;
        await call("operator.handOver", { itemId: "item", reason: "Needs the owner" });
      });
      w.stop("stop-1", "item");
      await w.settle();
      expect(w.runs.map((run) => run.agent)).toEqual(["primary", "fallback"]);
      expect(w.runs.every((run) => run.prompt.includes("stop stop-1"))).toBe(true);
      expect(w.store.listRecoveryAttempts("item")).toEqual([]);
      expect(w.store.listIssueRuns("item").filter((run) => w.store.listRunEvents(run.id).some((event) => event.type === "operator.recovery"))).toHaveLength(2);
    }
  });

  const SETUP = "the working folder /h would expose the protected service location /h/.conveyor";

  test("AC-6.1/AC-4.3 a container that cannot be set up hands the stop over at once, with the setup error, and the dashboard says the Operator cannot work", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ recovery: { windowMs: 10_000 }, clock });
    w.seed("item", 1);
    w.setBody(async () => { throw new ContainerSetupError(SETUP); });
    w.stop("stop-1", "item");
    // No backoff is ever waited for: the controlled clock would fire one, and the run count would show it.
    await clock.driveBackoffs(() => w.store.recoveryStop("stop-1")?.status === "handed-over");
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(clock.fired).toEqual([]);
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain(SETUP);
    expect(w.service.dashboardSources().operatorProblem()?.reason).toContain(SETUP);
  });

  test("AC-6.2 with a fallback agent the setup failure is tried once on it, then handed over without a retry", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ recovery: { windowMs: 10_000, fallbackAgent: "standby" }, clock });
    w.seed("item", 1);
    w.setBody(async () => { throw new ContainerSetupError(SETUP); });
    w.stop("stop-1", "item");
    // No backoff is ever waited for: the controlled clock would fire one, and the run count would show it.
    await clock.driveBackoffs(() => w.store.recoveryStop("stop-1")?.status === "handed-over");
    await w.settle();
    expect(w.runs.map((run) => run.agent)).toEqual(["primary", "fallback"]);
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain(SETUP);
  });

  test("AC-49.1 without a usable fallback a usage-limited run runs again after a delay, spending no attempt", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ backoff: 40, clock });
    w.seed("item", 1);
    w.setBody(async ({ index, call }) => {
      if (index === 0) throw usageLimit();
      await call("operator.handOver", { itemId: "item", reason: "Needs the owner" });
    });
    w.stop("stop-1", "item");
    await clock.driveBackoffs(() => w.store.recoveryStop("stop-1")?.status === "handed-over");
    await w.settle();
    expect(w.runs).toHaveLength(2);
    expect(clock.fired).toEqual([40]);
    expect(w.store.listRecoveryAttempts("item")).toEqual([]);
    expect(w.store.recoveryStop("stop-1")).toMatchObject({ status: "handed-over", runs: 2 });
  });

  test("AC-51.1 repeated transient failures wait longer each time, within the window", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ backoff: 30, recovery: { windowMs: 5_000 }, clock });
    w.seed("item", 1);
    w.setBody(async ({ index, call }) => {
      if (index < 3) throw new Error("the harness exited 1");
      await call("operator.handOver", { itemId: "item", reason: "Needs the owner" });
    });
    w.stop("stop-1", "item");
    await clock.driveBackoffs(() => w.store.recoveryStop("stop-1")?.status === "handed-over");
    await w.settle();
    expect(w.runs).toHaveLength(4);
    expect(clock.fired).toEqual([30, 60, 120]);
    expect(w.store.recoveryStop("stop-1")).toMatchObject({ status: "handed-over", runs: 4 });
  });

  test("AC-52.1 a configured harness other than Codex performs the recovery", async () => {
    const w = await make({ primary: "standby" });
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => { result = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs[0]!.agent).toBe("primary");
    expect(w.runs[0]!.prompt).toContain("requestCiRerun");
    expect(result).toMatchObject({ ok: true, value: { status: "requested" } });
  });

  test("AC-53.1 temporary failures that outlast the window hand the stop to the owner, naming the last error", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ backoff: 20, recovery: { windowMs: 150 }, clock });
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.setBody(async () => { throw new Error("harness exited 1"); });
    w.stop("stop-1", "item");
    await clock.driveBackoffs(() => w.store.recoveryStop("stop-1")?.status === "handed-over");
    await w.settle();
    // Runs start at 0, 20, 60 and 140 ms of the window; the fourth failure's next backoff (80) would end at 220 > 150.
    expect(w.runs).toHaveLength(4);
    expect(clock.fired).toEqual([20, 40, 80]);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Operator unavailable: harness exited 1");
    expect(w.store.listRecoveryAttempts("item")).toEqual([]);
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
    await w.settle();
    expect(w.runs).toHaveLength(4);
  });

  test("AC-53.4 a run that fails once the clock is at the deadline hands the stop over at once, with no backoff", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ backoff: 20, recovery: { windowMs: 150 }, clock });
    w.seed("item", 1);
    w.setBody(async () => { clock.jump(150); throw new Error("harness exited 1"); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Operator unavailable: harness exited 1");
    expect(clock.log.map((timer) => timer.state)).toEqual(["cancelled"]);
  });

  test("AC-53.5 a backoff that would end after the deadline hands the stop over at once, without waiting", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ backoff: 60, recovery: { windowMs: 50 }, clock });
    w.seed("item", 1);
    w.setBody(async () => { throw new Error("harness exited 1"); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.runs).toHaveLength(1);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Operator unavailable: harness exited 1");
    expect(clock.log.map((timer) => timer.state)).toEqual(["cancelled"]);
  });

  test("AC-53.6 a backoff ending exactly at the deadline is waited, but no run starts at the deadline", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ backoff: 60, recovery: { windowMs: 60 }, clock });
    w.seed("item", 1);
    w.setBody(async () => { throw new Error("harness exited 1"); });
    w.stop("stop-1", "item");
    await clock.driveBackoffs(() => w.store.recoveryStop("stop-1")?.status === "handed-over");
    await w.settle();
    expect(clock.fired).toEqual([60]);
    expect(w.runs).toHaveLength(1);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Operator unavailable: harness exited 1");
  });

  test("AC-53.7 a service shutdown while recovery waits for a backoff cancels the wait", async () => {
    const clock = new ControlledClock(1_000_000);
    const w = await make({ backoff: 20, recovery: { windowMs: 5_000 }, clock });
    w.seed("item", 1);
    w.setBody(async () => { throw new Error("harness exited 1"); });
    w.stop("stop-1", "item");
    await waitUntil(() => w.runs.length === 1 && clock.pending.length === 1 && clock.pending[0]!.delay === 20);
    const { store } = await w.restart();
    expect(clock.pending).toEqual([]);
    clock.advance(100);
    await afterReactions();
    expect(w.runs).toHaveLength(1);
    expect(store.recoveryStop("stop-1")?.status).toBe("owned");
  });
});

describe("what a recovery run may never do", () => {
  const refused = (tool: string, input: Record<string, unknown>) => async () => {
    const w = await make();
    w.seed("item", 1);
    let result: Attempted | undefined;
    let tools: string[] = [];
    w.setBody(async ({ attempt, allowedTools }) => { tools = allowedTools; result = await attempt(tool, input); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(result?.ok).toBe(false);
    expect([...tools].sort()).toEqual([
      "operator.answerItemQuestion", "operator.getFailureLog", "operator.getItemHistory", "operator.handOver", "operator.reportStoppedItemOutcome",
      "operator.requestCiRerun", "operator.requestDeployRerun", "operator.requestReview", "operator.retryStoppedItem", "operator.returnToStage",
      "operator.startCheck", "operator.trackExternalCause", "operator.updateBranch",
    ]);
    expect(w.labelWrites).toEqual([]);
    expect(w.sourceIssues.get(1)!.state).toBe("open");
  };
  test("AC-54.1 merge is refused and changes nothing", refused("change.merge", { headSha: "head-0001" }));
  test("AC-55.1 deploy is refused and changes nothing", refused("release.deploy", {}));
  test("AC-56.1 change configuration is refused and changes nothing", refused("config.update", { key: "value" }));
  test("AC-57.1 close an item is refused and changes nothing", refused("item.close", { itemId: "item" }));
  test("AC-58.1 pause an item is refused and changes nothing", refused("item.pause", { itemId: "item" }));
  test("AC-59.1 approve a criterion is refused and changes nothing", refused("change.checkCriterion", { criterionId: "AC-1" }));
  test("AC-60.1 dismiss a finding is refused and changes nothing", refused("change.dismissFinding", { findingId: "f" }));
});

describe("audit and notifications", () => {
  test("AC-61.1/AC-62.1 every recovery action is recorded in the item's history and shared conversation with its evidence", async () => {
    const w = await make();
    w.seed("item", 1, { body: "The accepted release is stable." });
    w.withChange("item");
    w.ci.runs = [neverStarted, ciRun("build", "failed")];
    const question = w.store.openQuestion({ issueId: "item", runId: null, prompt: "Which release track?", reason: "r", options: ["stable", "beta"] });
    w.setBody(async ({ call }) => {
      await call("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" });
      await call("operator.trackExternalCause", outage());
      await call("operator.answerItemQuestion", { questionId: question.id, answer: "stable", evidence: "The accepted release is stable." });
    });
    w.stop("stop-1", "item", "Check build never started");
    await w.settle();
    const events = mutationEvents(w).map((event) => event.payload as { action: string; evidence: string; result: string; stopId: string });
    expect(events.map((event) => event.action)).toEqual(["ci-rerun", "track-external-cause", "answer"]);
    expect(events.every((event) => event.stopId === "stop-1" && event.evidence.length > 0 && event.result.length > 0)).toBe(true);
    const recorded = w.store.listConversationMessages("item").filter((message) => message.message.startsWith("Recovery action"));
    expect(recorded).toHaveLength(3);
    expect(recorded.every((message) => message.actorType === "conveyor" && message.actorId === "recovery-operator")).toBe(true);
    expect(recorded[2]!.message).toContain("The accepted release is stable.");
  });

  test("AC-63.1 while a stop is under recovery the owner's stopped notification is withheld, not dropped", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    const held = w.holdRuns();
    w.setBody(async () => { await held.gate; });
    w.stop("stop-1", "item");
    await held.started;
    await owner.deliver();
    expect(owner.sent).toEqual([]);
    held.open();
    await w.settle();
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-64.1 a stop cleared by recovery sends no stopped notification, now or later; other categories still deliver", async () => {
    const w = await make();
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "passed")];
    w.stop("stop-1", "item");
    await w.settle();
    w.store.recordPushEvent({ id: "done-1", category: "done", target: "item" });
    await owner.deliver();
    await owner.deliver();
    expect(owner.sent.map((entry) => JSON.parse(entry.payload).category)).toEqual(["done", "done"]);
  });

  test("AC-65.1 a handed-over stop sends exactly one stopped notification through each subscription, once", async () => {
    const w = await make({ periodic: true });
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.setBody(async ({ call }) => { await call("operator.handOver", { itemId: "item", reason: "Needs the owner" }); });
    w.stop("stop-1", "item");
    await w.settle();
    await owner.deliver();
    expect(owner.sent.map((entry) => JSON.parse(entry.payload))).toEqual([{ category: "stopped", url: "/issues/item" }, { category: "stopped", url: "/issues/item" }]);
    await w.service.reconcileAll();
    await w.service.runScheduledOperatorCheck();
    w.store.events().append("journey.recorded", { transitionId: "stop-1", kind: "stopped", fromStage: "implementation", toStage: "implementation", status: "completed" }, { issueId: "item" });
    await w.settle();
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-65.2 an account that turned stopped notifications off receives nothing", async () => {
    const w = await make();
    const owner = subscriber(w.store, { questions: true, stopped: false, done: true });
    w.seed("item", 1);
    w.setBody(async ({ call }) => { await call("operator.handOver", { itemId: "item", reason: "Needs the owner" }); });
    w.stop("stop-1", "item");
    await w.settle();
    await owner.deliver();
    expect(owner.sent).toEqual([]);
  });
});

describe("review round 3: rerun settlement, stale runs, window, evidence", () => {
  const rerunOf = (name: string) => ({ itemId: "item", checkName: name, headSha: "head-0001" });
  const ciUpdated = (w: RecoveryWorld) => w.store.events().append("ci.runUpdated", { repository: "owner/my-app", sha: "head-0001", changes: [5], completed: true }, { repositoryId: "repo" });
  /** A provider that accepts a rerun and keeps showing the original failure until its own result appears. */
  function lazyRerun(w: RecoveryWorld) { w.ci.rerun = async (_change, runId) => { w.ci.reruns.push(runId); }; }
  const until = (condition: () => boolean) => waitUntil(condition);

  test("AC-16.3 an accepted rerun the provider has not shown yet keeps the stop under recovery, and its later green result resumes the item", async () => {
    const w = await make({ recovery: { windowMs: 10_000 } });
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    lazyRerun(w);
    w.setBody(async ({ attempt, index }) => { if (index === 0) await attempt("operator.requestCiRerun", rerunOf("build")); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.ci.reruns).toEqual(["id-build"]);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
    await owner.deliver();
    expect(owner.sent).toEqual([]);
    // The rerun's own run appears and passes.
    w.ci.runs = [ciRun("build", "passed", { id: "id-build-2" })];
    ciUpdated(w);
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    expect(w.labelWrites).toHaveLength(1);
    // The Operator's recovery ended the stop, whichever delivery reported the green result.
    expect(w.store.reports().clearances()).toEqual([{ stop_id: "stop-1", actor: "Operator" }]);
    await owner.deliver();
    expect(owner.sent).toEqual([]);
    expect(w.ci.reruns).toEqual(["id-build"]);
  });

  test("AC-16.4 a rerun the provider never shows hands the stop over once the recovery window has passed", async () => {
    // The store stamps the rerun request with the real time, so the controlled clock starts there.
    const clock = new ControlledClock(systemClock.now());
    const w = await make({ recovery: { windowMs: 300 }, clock });
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    lazyRerun(w);
    w.setBody(async ({ attempt, index }) => { if (index === 0) await attempt("operator.requestCiRerun", rerunOf("build")); });
    w.stop("stop-1", "item");
    await w.settle();
    const requested = Date.parse(w.store.listRecoveryAttempts("item")[0]!.createdAt);
    const scheduledAt = clock.now();
    clock.advance(requested + 299 - clock.now());
    await afterReactions();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
    expect(w.ci.reruns).toEqual(["id-build"]);
    expect(clock.pending).toHaveLength(1);
    expect(clock.pending[0]!.delay).toBeGreaterThanOrEqual(requested + 300 - scheduledAt);
    expect(clock.pending[0]!.delay).toBeLessThanOrEqual(requested + 300 - scheduledAt + 5);
    await owner.deliver();
    expect(owner.sent).toEqual([]);
    clock.advance(requested + 300 + 5 - clock.now() + 5);
    // No backoff is ever waited for: the controlled clock would fire one, and the run count would show it.
    await clock.driveBackoffs(() => w.store.recoveryStop("stop-1")?.status === "handed-over");
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("not visible");
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-16.5 an unrelated queued check does not keep the stop owned once the requested rerun has finished", async () => {
    const w = await make({ recovery: { windowMs: 10_000 } });
    const owner = subscriber(w.store);
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed"), ciRun("test", "queued")];
    w.setBody(async ({ attempt, index }) => { if (index === 0) await attempt("operator.requestCiRerun", rerunOf("build")); });
    w.stop("stop-1", "item");
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
    // The rerun finished and failed again (its own run), while an unrelated check is still queued.
    w.ci.runs = [ciRun("build", "failed", { id: "id-build-2" }), ciRun("test", "queued")];
    ciUpdated(w);
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
  });

  test("AC-9.2 an action that was waiting for failure feedback is refused when the item was resumed and stopped again meanwhile", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [ciRun("build", "failed")];
    w.ci.fullLogs["id-build"] = "FAIL tests/a.test.ts > parses the string";
    const held = w.holdRuns();
    let result: Attempted | undefined;
    w.setBody(async ({ attempt, index }) => {
      if (index > 0) return;
      await held.gate;
      result = await attempt("operator.retryStoppedItem", { itemId: "item", note: "n", evidence: "Added after the stop: use the stable track" });
    });
    w.stop("stop-1", "item");
    await held.started;
    const issue = w.sourceIssues.get(1)!;
    issue.body = "Added after the stop: use the stable track";
    issue.updatedAt = "2099-01-01T00:00:00Z";
    const gate = Promise.withResolvers<void>();
    w.ci.listGate = gate.promise;
    held.open();
    await waitUntil(() => w.ci.listArrivals > 0);
    // The Operator's call is reading the failure log; a person resumes the item and it stops again.
    w.ci.listGate = null;
    await w.service.retryIssue("item", "person resumes", "maintainer");
    restop(w, "stop-2", "CI failed: test");
    gate.resolve();
    await w.settle();
    expect(errorOf(result)).toMatch(/superseded|resumed|stale/);
    expect(w.labelWrites).toHaveLength(1);
    expect(w.store.listRecoveryAttempts("item", "stop-1")).toEqual([]);
  });

  test("AC-12.2 a failure log of a head other than the stop's is refused for a grant that outlived a re-push, by name and by run id", async () => {
    const w = await make();
    w.seed("item", 1);
    w.withChange("item");
    w.ci.byCommit["head-0001"] = [ciRun("build", "failed")];
    w.ci.byCommit["head-0002"] = [ciRun("build", "failed", { id: "id-build-new" })];
    w.ci.fullLogs["id-build"] = "old head log";
    w.ci.fullLogs["id-build-new"] = "NEW HEAD LOG";
    const held = w.holdRuns();
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      await held.gate;
      results.push(await attempt("operator.getFailureLog", { itemId: "item", checkName: "build" }));
      results.push(await attempt("operator.getFailureLog", { itemId: "item", checkRunId: "id-build-new" }));
    });
    w.stop("stop-1", "item");
    await held.started;
    w.changes.head = "head-0002";
    held.open();
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(w.ci.reads).not.toContain("full id-build-new");
  });

  test("AC-20.2 the failed script step's log is the one returned, not a later step that succeeded before the stop", async () => {
    const w = await make();
    w.seed("item", 1);
    const failed = w.store.stepExecutions().start({ itemId: "item", stageId: "implementation", stepId: "test", kind: "script" });
    w.store.stepExecutions().finish(failed, "failed");
    await keepScriptLog(w.config.settings.artifacts, "item", failed, "noise\n(fail) suite > parses the string\nmore");
    setSystemTime(new Date(Date.now() + 5));
    const cleanup = w.store.stepExecutions().start({ itemId: "item", stageId: "implementation", stepId: "cleanup", kind: "script" });
    w.store.stepExecutions().finish(cleanup, "done");
    await keepScriptLog(w.config.settings.artifacts, "item", cleanup, "cleanup went fine");
    setSystemTime(new Date(Date.now() + 5));
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.getFailureLog", { itemId: "item", stepId: "test" }));
      results.push(await attempt("operator.getFailureLog", { itemId: "item", stepId: "cleanup" }));
      addedText(w, "The parser must accept an empty string.");
      results.push(await attempt("operator.retryStoppedItem", retryWith("The parser must accept an empty string.")));
    });
    w.stop("stop-1", "item");
    await w.settle();
    expect(results[0]).toMatchObject({ ok: true, value: { status: "available", content: expect.stringContaining("parses the string") } });
    expect(results[1]).toMatchObject({ ok: true, value: { status: "unavailable" } });
    expect(messages(w).find((message) => message.includes("Operator recovery retry"))).toContain("Failing test: suite > parses the string");
  });

  test("AC-27.2 a base ref that moved between the stop and the first invocation is accepted as evidence", async () => {
    const w = await make();
    w.seed("item", 1);
    const reads: string[] = [];
    // The first read is the stop's own base; the ref moves right after it, before anything else reads it.
    (w.host as unknown as { baseSha: () => Promise<string> }).baseSha = async () => { reads.push("read"); return reads.length === 1 ? "base-aaaa" : "base-bbbb"; };
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => { result = await attempt("operator.retryStoppedItem", retryWith("The base branch moved", { kind: "base-moved" })); });
    w.stop("stop-1", "item", "Merge conflict with the base branch");
    await w.settle();
    expect(result?.ok).toBe(true);
    expect(mutationEvents(w)[0]!.payload).toMatchObject({ evidence: expect.stringContaining("base moved base-aa -> base-bb") });
  });

  test("AC-26.2 a connected worker that lacks what the stopped step's agent needs does not make the stop retryable", async () => {
    const { NoWorkerError } = await import("../../src/execution/types");
    const { localBackend } = await import("../../src/execution/local");
    type ExecutionBackend = import("../../src/execution/types").ExecutionBackend;
    const placed: Array<{ harness: string; image: string }> = [];
    let workerHarness = "claude-code";
    const execution: ExecutionBackend = {
      ...localBackend,
      assertWorker(container) {
        placed.push({ harness: container.remote!.harness, image: container.image.reference });
        if (container.remote!.harness !== workerHarness) throw new NoWorkerError(`no worker has the harness ${container.remote!.harness}`);
      },
    };
    const w = await make({ execution });
    w.seed("item", 1);
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.retryStoppedItem", retryWith("A worker connected again", { kind: "worker-available" })));
      workerHarness = "codex";
      results.push(await attempt("operator.retryStoppedItem", retryWith("A worker connected again", { kind: "worker-available" })));
    });
    w.stop("stop-1", "item", "No worker is available for the step");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, true]);
    expect(placed[0]).toEqual({ harness: "codex", image: "example.com/agent:1" });
  });

  test("AC-36.4 a tracking repository whose visibility was never checked, or is unknown, is not authorized", async () => {
    const w = await make({ recovery: { trackingRepository: "tracker" } });
    w.seed("item", 1);
    w.withChange("item");
    w.ci.runs = [neverStarted];
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      w.store.sqlite().exec("DELETE FROM repository_trust_statuses WHERE repository_id = 'tracker'");
      results.push(await attempt("operator.trackExternalCause", outage()));
      w.store.setRepositoryTrustStatus({ repositoryId: "tracker", visibility: "unknown", checkedAt: new Date().toISOString(), warning: null });
      results.push(await attempt("operator.trackExternalCause", outage()));
      w.store.setRepositoryTrustStatus({ repositoryId: "tracker", visibility: "private", checkedAt: new Date().toISOString(), warning: null });
      results.push(await attempt("operator.trackExternalCause", outage()));
    });
    w.stop("stop-1", "item", "Check build never started");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false, true]);
    expect(w.created).toHaveLength(1);
  });

  test("AC-53.2 a restart after the recovery window launches no Operator run and hands the stop over", async () => {
    const w = await make({ periodic: true, recovery: { windowMs: 1_500 } });
    w.seed("item", 1);
    w.stopQuietly("stop-1", "item");
    expect(w.store.claimRecoveryStop({ stopId: "stop-1", issueId: "item", runId: "dead-run", baseSha: null })).toBe(true);
    w.store.sqlite().exec("UPDATE recovery_stops SET started_at = '2020-01-01T00:00:00.000Z' WHERE stop_id = 'stop-1'");
    const { service } = await w.restart();
    await service.reconcileAll();
    await service.tick();
    await service.runScheduledOperatorCheck();
    await w.settle();
    expect(w.runs).toHaveLength(0);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Operator unavailable");
  });

  describe("AC-53.3 an Operator run still going when the window ends", () => {
    async function held() {
      const clock = new ControlledClock(1_000_000);
      const w = await make({ recovery: { windowMs: 250, fallbackAgent: "standby" }, clock });
      const owner = subscriber(w.store);
      w.seed("item", 1);
      w.setBody(async ({ agent }) => { if (agent === "primary") await new Promise<never>(() => {}); });
      w.stop("stop-1", "item");
      await waitUntil(() => w.runs.length === 1 && clock.pending.length === 1 && clock.pending[0]!.delay === 250);
      return { clock, w, owner };
    }
    const handedOver = async (w: RecoveryWorld, owner: ReturnType<typeof subscriber>) => {
      await w.settle();
      expect(w.runs.map((run) => run.agent)).toEqual(["primary"]);
      expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
      expect(messages(w).find((message) => message.startsWith("Operator handover"))).toContain("Operator unavailable");
      await owner.deliver();
      expect(owner.sent).toHaveLength(2);
    };

    test("is interrupted at the deadline and the fallback does not start", async () => {
      const { clock, w, owner } = await held();
      expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
      clock.advance(250);
      await handedOver(w, owner);
    });

    test("is not interrupted a millisecond before the deadline", async () => {
      const { clock, w, owner } = await held();
      clock.advance(249);
      await afterReactions();
      expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
      expect(w.runs).toHaveLength(1);
      clock.advance(1);
      await handedOver(w, owner);
    });
  });

  test("AC-63.2 a stop whose transition is still being recorded keeps its notification withheld; a source-only stop releases it", async () => {
    const pending = await make({ periodic: true });
    const owner = subscriber(pending.store);
    pending.seed("item", 1);
    pending.store.beginStageTransition({
      id: "stop-1", issueId: "item", fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null,
      detail: { reason: "CI failed: build", requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: "item", body: "" } },
    });
    await pending.service.reconcileAll();
    await pending.service.runScheduledOperatorCheck();
    await pending.settle();
    await owner.deliver();
    expect(owner.sent).toEqual([]);
    expect(pending.runs).toHaveLength(0);
    pending.setBody(async ({ call }) => { await call("operator.handOver", { itemId: "item", reason: "Needs the owner" }); });
    pending.store.completeStageTransition("stop-1");
    await pending.settle();
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);

    const source = await make({ periodic: true });
    const reader = subscriber(source.store);
    source.seed("item", 1);
    await source.service.reconcileAll();
    await source.service.runScheduledOperatorCheck();
    await source.settle();
    await reader.deliver();
    expect(source.runs).toHaveLength(0);
    expect(reader.sent).toHaveLength(2);
  });

  test("AC-61.2 the history events of the Operator's retry and return to a stage carry their stop, target, evidence and result", async () => {
    for (const action of ["retry", "return"] as const) {
      const w = await make();
      w.seed("item", 1, { stage: "review" });
      const evidence = "The work belongs to implementation.";
      w.setBody(async ({ call }) => {
        addedText(w, evidence);
        if (action === "retry") await call("operator.retryStoppedItem", retryWith(evidence));
        else await call("operator.returnToStage", { itemId: "item", stage: "implementation", evidence });
      });
      w.stop("stop-1", "item", "Needs a decision", "review");
      await w.settle();
      const events = mutationEvents(w).map((event) => event.payload as { action: string; target: unknown; evidence: string; result: string; stopId: string });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: action === "retry" ? "retry" : "return-to-stage", stopId: "stop-1", evidence: expect.stringContaining(evidence), result: expect.stringMatching(/started|queued/) });
      expect(events[0]!.target).toBeDefined();
      if (action === "return") expect(events[0]!.target).toMatchObject({ stage: "implementation" });
      const recorded = w.store.listConversationMessages("item").filter((message) => message.message.startsWith("Recovery action"));
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ actorType: "conveyor", actorId: "recovery-operator" });
      expect(recorded[0]!.message).toContain(evidence);
    }
  });
});


describe("returning to implementation on a failed required check", () => {
  const UNIT_FAIL = "noise\n(fail) parses the string [1.20ms]\nmore";
  const CONFIG_FAIL = "(fail) reads the config [3.00ms]";
  const TS_FAIL = "error TS2322: Type string is not assignable";
  const failedReturn = (head = "head-0001", over: Record<string, unknown> = {}) => ({
    itemId: "item", stage: "implementation", evidence: `Required checks failed on ${head}`,
    observation: { kind: "ci-failed", reference: head },
    diagnosis: { cause: "The parser rejects an empty string", certainty: "confirmed", where: "src/parser.ts, the empty-input branch" },
    ...over,
  });
  /** Item 'item' stopped at `stage` with a change, the given runs and logs, and a body that runs `act`. */
  async function failedWorld(runs: CiRun[], logs: Record<string, string>, act: Parameters<RecoveryWorld["setBody"]>[0], stage = "review", options: Parameters<typeof recoveryWorld>[0] = {}) {
    const w = await make(options);
    w.seed("item", 1, { stage });
    w.withChange("item");
    w.ci.runs = runs;
    Object.assign(w.ci.fullLogs, logs);
    w.setBody(act);
    return w;
  }
  const known = (w: RecoveryWorld, check: string, name: string) => w.store.flakyTests().detect({
    repositoryId: "repo", check, test: { suite: null, file: null, name }, commit: "head-0000", at: "2026-01-01T00:00:00Z",
    evidence: [{ executionKey: "ci:1", role: "failing", commit: "head-0000", runRef: null, error: null }],
  });
  /** Puts the item back to a stop at `stage` (as restop, for the review stage). */
  function restopAt(w: RecoveryWorld, id: string, reason: string, stage = "review") {
    const labels = ["conveyor", `conveyor:${stage}`, "conveyor:blocked"];
    w.sourceIssues.get(1)!.labels = labels;
    w.store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "item", body: "", sourceState: "open", labels, sourceUpdatedAt: new Date().toISOString() });
    w.store.setIssueProjection("item", { stage, state: "active", warning: null });
    w.store.setIssueProjection("item", { stage, state: "blocked", warning: "stopped" });
    w.store.setStageState({ issueId: "item", stageId: stage, status: "blocked", feedbackCycle: 0, configHash: w.config.hash });
    w.stop(id, "item", reason, stage);
  }
  const twoFailed = () => [ciRun("unit", "failed"), ciRun("typecheck", "failed"), ciRun("lint", "failed"), ciRun("e2e", "passed")];

  test("AC-1.1/AC-4.1 a failed required check returns the item to implementation with its evidence and feedback", async () => {
    let result: Attempted | undefined;
    const w = await failedWorld(twoFailed(), { "id-unit": UNIT_FAIL, "id-typecheck": TS_FAIL }, async ({ attempt }) => {
      result = await attempt("operator.returnToStage", failedReturn("head-0001", { evidence: "Required checks unit and typecheck failed on head-0001" }));
    });
    const owner = subscriber(w.store);
    w.stop("stop-1", "item", "CI failed: unit", "review");
    await w.settle();
    await owner.deliver();
    await owner.deliver();
    expect(result).toMatchObject({ ok: true, value: { status: expect.stringMatching(/started|queued/), stageId: "implementation" } });
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:implementation");
    expect(w.labelWrites[0]!.labels).not.toContain("conveyor:review");
    expect(w.store.listStageTransitions("item").at(-1)).toMatchObject({ kind: "resumed" });
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    expect(owner.sent).toEqual([]);
    const events = mutationEvents(w).map((event) => event.payload as { action: string; stopId: string; evidence: string });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "return-to-stage", stopId: "stop-1" });
    for (const needle of ["unit", "typecheck", "head-0001"]) expect(events[0]!.evidence).toContain(needle);
    const recorded = w.store.listConversationMessages("item").filter((message) => message.message.startsWith("Recovery action return-to-stage"));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ actorId: "recovery-operator" });
    for (const needle of ["unit", "typecheck", "head-0001"]) expect(recorded[0]!.message).toContain(needle);
    // One attempt per failing key: the named test of unit, and the typecheck check that names none.
    expect(attemptsOf(w)).toHaveLength(2);
    // What the implementation run is handed.
    const feedback = (w.store.getLatestSourceMutationByKeyPrefix("web-retry:item:")!.request as { retryFeedback: { message: string } }).retryFeedback.message;
    for (const needle of ["unit", "https://ci.example.com/unit", "typecheck", "https://ci.example.com/typecheck", "The parser rejects an empty string", "confirmed", "src/parser.ts, the empty-input branch"]) expect(feedback).toContain(needle);
    expect(feedback).not.toContain("https://ci.example.com/lint");
    expect(feedback).not.toContain("e2e");
    expect(feedback.length).toBeLessThanOrEqual(4_000);
    expect(w.store.listConversationMessages("item").some((message) => message.stageId === "implementation" && message.message === feedback)).toBe(true);
  });

  test("AC-2.1 a return on a failed check that is not a finished code failure on the current head is refused", async () => {
    const scenarios: Array<{ name: string; setup: (w: RecoveryWorld) => void; reference?: string; reason?: RegExp }> = [
      { name: "not required", setup: (w) => { w.ci.runs = [ciRun("lint", "failed"), ciRun("unit", "passed")]; } },
      { name: "older head", setup: (w) => { w.ci.byCommit = { "head-0001": [ciRun("unit", "passed")], "head-0000": [ciRun("unit", "failed")] }; } },
      { name: "older head reference", reference: "head-0000", setup: (w) => { w.ci.byCommit = { "head-0001": [ciRun("unit", "passed")], "head-0000": [ciRun("unit", "failed")] }; } },
      { name: "passed", setup: (w) => { w.ci.runs = [ciRun("unit", "passed"), ciRun("typecheck", "passed")]; } },
      { name: "running", reason: /running/, setup: (w) => { w.ci.runs = [ciRun("unit", "failed"), ciRun("typecheck", "running")]; } },
      { name: "queued", reason: /running|queued/, setup: (w) => { w.ci.runs = [ciRun("unit", "failed"), ciRun("typecheck", "queued")]; } },
      { name: "never started", reason: /never started/, setup: (w) => { w.ci.runs = [ciRun("unit", "failed", { neverStarted: { annotation: null } })]; } },
    ];
    for (const scenario of scenarios) {
      let result: Attempted | undefined;
      const w = await failedWorld([], { "id-unit": UNIT_FAIL }, async ({ attempt }) => { result = await attempt("operator.returnToStage", failedReturn(scenario.reference ?? "head-0001")); });
      scenario.setup(w);
      // A reason that names no CI or check: a stop whose checks are all green would otherwise be resumed before the Operator runs.
      w.stop("stop-1", "item", "The build is broken", "review");
      await w.settle();
      expect(result?.ok, scenario.name).toBe(false);
      expect(errorOf(result), scenario.name).not.toBe("");
      if (scenario.reason) expect(errorOf(result), scenario.name).toMatch(scenario.reason);
      expect(w.labelWrites, scenario.name).toEqual([]);
      expect(attemptsOf(w), scenario.name).toEqual([]);
      expect(w.store.listStageTransitions("item").at(-1)!.kind, scenario.name).toBe("stopped");
      expect(messages(w).some((message) => message.startsWith("Recovery action")), scenario.name).toBe(false);
    }
  });

  test("AC-2.2 a failed-check return to a stage without the implementation role is refused", async () => {
    const results: Attempted[] = [];
    const w = await failedWorld([ciRun("unit", "failed")], { "id-unit": "(fail) parses the string [1.20ms]" }, async ({ attempt }) => {
      for (const stage of ["review", "merge"]) results.push(await attempt("operator.returnToStage", failedReturn("head-0001", { stage })));
    }, "merge");
    w.stop("stop-1", "item", "CI failed: unit", "merge");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(errorOf(results[0])).toContain("not an implementation stage");
    expect(w.labelWrites).toEqual([]);
    expect(attemptsOf(w)).toEqual([]);
  });

  test("AC-3.1 a failure that only known flaky tests explain is not a reason for a return", async () => {
    let result: Attempted | undefined;
    const w = await failedWorld([ciRun("unit", "failed"), ciRun("integration", "failed")], { "id-unit": "(fail) parses the string [1.20ms]", "id-integration": CONFIG_FAIL }, async ({ attempt }) => {
      result = await attempt("operator.returnToStage", failedReturn());
    });
    known(w, "unit", "parses the string");
    known(w, "integration", "reads the config");
    w.stop("stop-1", "item", "CI failed: unit", "review");
    await w.settle();
    expect(result?.ok).toBe(false);
    expect(errorOf(result)).toContain("flaky");
    expect(w.labelWrites).toEqual([]);
    expect(attemptsOf(w)).toEqual([]);
    expect(w.store.listStageTransitions("item").at(-1)!.kind).toBe("stopped");
  });

  test("AC-3.2 one failing test that is not known flaky makes the return valid", async () => {
    let result: Attempted | undefined;
    const w = await failedWorld([ciRun("unit", "failed"), ciRun("integration", "failed")], { "id-unit": "(fail) parses the string [1.20ms]", "id-integration": CONFIG_FAIL }, async ({ attempt }) => {
      result = await attempt("operator.returnToStage", failedReturn());
    });
    known(w, "unit", "parses the string");
    w.stop("stop-1", "item", "CI failed: unit", "review");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { stageId: "implementation" } });
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:implementation");
    expect(attemptsOf(w)).toHaveLength(1);
  });

  test("AC-4.2 a failed-check return without a full diagnosis is refused", async () => {
    const results: Attempted[] = [];
    const full = failedReturn().diagnosis;
    const without = (key: string) => Object.fromEntries(Object.entries(full).filter(([name]) => name !== key));
    const w = await failedWorld(twoFailed(), { "id-unit": UNIT_FAIL, "id-typecheck": TS_FAIL }, async ({ attempt }) => {
      const incomplete = [undefined, without("cause"), without("certainty"), { ...full, certainty: "maybe" }, without("where")];
      for (const diagnosis of incomplete) {
        const input = failedReturn();
        if (diagnosis === undefined) delete (input as Partial<typeof input>).diagnosis;
        else input.diagnosis = diagnosis as typeof input.diagnosis;
        results.push(await attempt("operator.returnToStage", input));
      }
      expect(w.labelWrites).toEqual([]);
      expect(attemptsOf(w)).toEqual([]);
      results.push(await attempt("operator.returnToStage", failedReturn("head-0001", { diagnosis: { ...full, certainty: "suspicion" } })));
    });
    w.stop("stop-1", "item", "CI failed: unit", "review");
    await w.settle();
    expect(results.slice(0, 5).map((result) => result.ok)).toEqual([false, false, false, false, false]);
    expect(results[5]!.ok).toBe(true);
    const feedback = (w.store.getLatestSourceMutationByKeyPrefix("web-retry:item:")!.request as { retryFeedback: { message: string } }).retryFeedback.message;
    expect(feedback).toContain("suspicion");
  });

  /** Runs `stops` in order at the review stage, each with its head, runs and log; returns what each return answered. */
  async function runStops(w: RecoveryWorld, reason: string, stops: Array<{ run: string; log: string }>, results: Attempted[], current: { n: number }) {
    for (const [index, stop] of stops.entries()) {
      const head = `head-000${index + 1}`;
      current.n = index + 1;
      w.changes.head = head;
      w.ci.runs = [ciRun(stop.run, "failed")];
      w.ci.fullLogs[`id-${stop.run}`] = stop.log;
      restopAt(w, `stop-${index + 1}`, reason);
      await w.settle();
    }
    expect(results).toHaveLength(stops.length);
  }

  test("AC-5.1 a third failed-check return for the same test is refused and handed to the owner", async () => {
    const results: Attempted[] = [];
    const current = { n: 0 };
    const w = await failedWorld([], {}, async ({ attempt }) => {
      results.push(await attempt("operator.returnToStage", failedReturn(`head-000${current.n}`, { diagnosis: { cause: `cause of stop ${current.n}`, certainty: "confirmed", where: "src/parser.ts" } })));
    });
    const owner = subscriber(w.store);
    await runStops(w, "CI failed: unit", [
      { run: "unit", log: "(fail) parses the string [1.20ms]" }, { run: "unit", log: "(fail) parses the string [1.20ms]" },
      { run: "unit", log: "(fail) reads the config [3.00ms]" }, { run: "unit", log: "(fail) parses the string [1.20ms]" },
    ], results, current);
    await owner.deliver();
    expect(results.slice(0, 3).map((result) => result.ok)).toEqual([true, true, true]);
    expect(results[3]!.ok).toBe(false);
    expect(errorOf(results[3])).toContain("two returns");
    expect(w.labelWrites).toHaveLength(3);
    expect(w.store.recoveryStop("stop-4")?.status).toBe("handed-over");
    const handover = messages(w).filter((message) => message.startsWith("Operator handover"));
    expect(handover).toHaveLength(1);
    for (const needle of ["head-0001", "head-0002", "cause of stop 1", "cause of stop 2", "unit"]) expect(handover[0]).toContain(needle);
    expect(handover[0]).not.toContain("head-0003");
    expect(owner.sent).toHaveLength(2);
    expect(attemptsOf(w).filter((attempt) => attempt.action === "return-to-stage")).toHaveLength(3);
  });

  test("AC-5.2 a third failed-check return for the same check without a named test is refused", async () => {
    const results: Attempted[] = [];
    const current = { n: 0 };
    const w = await failedWorld([], {}, async ({ attempt }) => {
      results.push(await attempt("operator.returnToStage", failedReturn(`head-000${current.n}`, { diagnosis: { cause: `cause of stop ${current.n}`, certainty: "confirmed", where: "src/types.ts" } })));
    });
    await runStops(w, "CI failed: typecheck", [{ run: "typecheck", log: TS_FAIL }, { run: "typecheck", log: TS_FAIL }, { run: "typecheck", log: TS_FAIL }], results, current);
    expect(results.map((result) => result.ok)).toEqual([true, true, false]);
    expect(errorOf(results[2])).toContain("two returns");
    expect(w.store.recoveryStop("stop-3")?.status).toBe("handed-over");
    const handover = messages(w).find((message) => message.startsWith("Operator handover"))!;
    for (const needle of ["head-0001", "head-0002", "typecheck"]) expect(handover).toContain(needle);
    expect(w.labelWrites).toHaveLength(2);
  });

  test("AC-6.1 a failed-check return is refused and writes nothing when a fence closes while the CI provider is asked", async () => {
    const conditions: Array<{ name: string; reason: RegExp; apply: (w: RecoveryWorld) => Promise<(() => Promise<void>) | void> }> = [
      { name: "repository paused", reason: /paused/, apply: async (w) => { w.store.pauseRepository("repo", "maintenance", "operator"); } },
      { name: "item paused", reason: /paused/, apply: async (w) => {
        w.store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "item", body: "", sourceState: "open", labels: ["conveyor", "conveyor:review", "conveyor:blocked", "conveyor:paused"], sourceUpdatedAt: "2026-01-02T00:00:00Z" });
        w.store.setIssueProjection("item", { stage: "review", state: "paused", warning: null });
      } },
      { name: "person handling", reason: /person/, apply: async (w) => {
        const gate = Promise.withResolvers<void>();
        w.gates.getIssue = gate.promise;
        const manual = w.service.retryIssue("item", "person retries", "maintainer");
        await waitUntil(() => w.gates.arrivals > 0);
        return async () => { gate.resolve(); await manual.catch(() => undefined); };
      } },
      { name: "newer stop", reason: /superseded/, apply: async (w) => {
        w.store.recordJourneyEvent({ issueId: "item", stage: "review", kind: "resumed", reason: "a person retried" });
        w.stop("stop-2", "item", "CI failed: other", "review");
      } },
      { name: "resumed", reason: /resumed|stale|superseded/, apply: async (w) => { await w.service.retryIssue("item", "person resumes", "maintainer"); } },
    ];
    for (const condition of conditions) {
      let result: Attempted | undefined;
      const later: { run?: (() => Promise<void>) | undefined } = {};
      const gate = Promise.withResolvers<void>();
      const w = await failedWorld([ciRun("unit", "failed")], { "id-unit": "(fail) parses the string [1.20ms]" }, async ({ attempt, index }) => {
        if (index > 0) return;
        w.ci.listGate = gate.promise;
        const pending = attempt("operator.returnToStage", failedReturn());
        await waitUntil(() => w.ci.listArrivals > 0);
        later.run = await condition.apply(w) ?? undefined;
        gate.resolve();
        result = await pending;
      });
      w.stop("stop-1", "item", "CI failed: unit", "review");
      await w.settle();
      await later.run?.();
      await w.settle();
      expect(result?.ok, condition.name).toBe(false);
      expect(errorOf(result), condition.name).toMatch(condition.reason);
      expect(messages(w).some((message) => message.startsWith("Recovery action return-to-stage")), condition.name).toBe(false);
      expect(mutationEvents(w), condition.name).toEqual([]);
      expect(attemptsOf(w).filter((attempt) => attempt.action === "return-to-stage"), condition.name).toEqual([]);
      expect(w.labelWrites.every((write) => !write.labels.includes("conveyor:implementation") || condition.name === "resumed" || condition.name === "person handling"), condition.name).toBe(true);
    }
  });

  test("AC-7.1 the prompt, the skill, SPEC.md and the Operator documentation state the failed-check return rule", async () => {
    const w = await make();
    w.seed("item", 1);
    w.setBody(() => undefined);
    w.stop("stop-1", "item");
    await w.settle();
    const texts = [w.runs[0]!.prompt, await readFile("skills/conveyor-operator/SKILL.md", "utf8"), await readFile("SPEC.md", "utf8"), await readFile("docs/operator-mcp.md", "utf8")];
    for (const text of texts) {
      for (const needle of ["failed required check", "current head", "known flaky", "never started", "still running", "confirmed", "suspicion", "where to look", "two returns"]) expect(text).toContain(needle);
    }
    for (const text of texts.slice(2)) expect(text).toContain("operator.returnToStage");
  });
});
