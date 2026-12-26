import { afterEach, describe, expect, test } from "bun:test";

import { ConveyorStore } from "../../src/db/store";
import { deliverPushEvents } from "../../src/web/push";
import { externalCauseKey } from "../../src/app/recovery";
import { codexProfile } from "../../src/plugins/codex/profile";
import { keepScriptLog } from "../../src/tasks/script-log";
import { ciRun, recoveryWorld, type RecoveryWorld } from "../support/recovery-world";

const worlds: RecoveryWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map((world) => world.close())); });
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
    await new Promise((resolve) => setTimeout(resolve, 20));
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
    for (const recovery of [false, undefined] as const) {
      const w = await make({ recovery: recovery ?? false });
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
      ];
    });
    w.stop("stop-1", "item");
    await w.service.reconcileAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    w.store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "item", body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked", "conveyor:paused"], sourceUpdatedAt: "2026-01-02T00:00:00Z" });
    w.store.setIssueProjection("item", { stage: "implementation", state: "paused", warning: null });
    held.open();
    await w.settle();
    expect(outcome.map((entry) => entry.ok)).toEqual([false, false]);
    expect(outcome.map((entry) => (entry as { error: string }).error.toLowerCase())).toEqual([expect.stringContaining("paused"), expect.stringContaining("paused")]);
    expect(w.labelWrites).toEqual([]);
    expect(w.ci.reruns).toEqual([]);
    expect(await w.service.runScheduledOperatorCheck()).toBeNull();
  });

  test("AC-7.1 a paused repository's stopped item is left untouched", async () => {
    const w = await make({ periodic: true });
    w.seed("item", 1);
    const held = w.holdRuns();
    let error = "";
    w.setBody(async ({ attempt }) => {
      await held.gate;
      const result = await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" });
      error = result.ok ? "" : result.error;
    });
    w.stop("stop-1", "item");
    await w.service.reconcileAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    w.store.pauseRepository("repo", "maintenance", "operator");
    held.open();
    await w.settle();
    expect(error).toContain("Repository is paused");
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
    });
    w.stop("stop-1", "item");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const gate = Promise.withResolvers<void>();
    w.gates.getIssue = gate.promise;
    const manual = w.service.retryIssue("item", "person retries", "maintainer");
    await new Promise((resolve) => setTimeout(resolve, 20));
    held.open();
    await new Promise((resolve) => setTimeout(resolve, 60));
    gate.resolve();
    await manual.catch(() => undefined);
    await w.settle();
    expect(results.map(errorOf).every((message) => message.includes("person"))).toBe(true);
    expect(results).toHaveLength(2);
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
      result = await attempt("operator.handOver", { itemId: "item", reason: "Needs a decision from the owner" });
    });
    w.stop("stop-1", "item");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const gate = Promise.withResolvers<void>();
    w.gates.getIssue = gate.promise;
    const manual = w.service.retryIssue("other", "person retries", "maintainer");
    await new Promise((resolve) => setTimeout(resolve, 20));
    held.open();
    await new Promise((resolve) => setTimeout(resolve, 40));
    gate.resolve();
    await manual.catch(() => undefined);
    await w.settle();
    expect(result?.ok).toBe(true);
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    const issue = w.sourceIssues.get(1)!;
    issue.body = "Added after the stop: use the stable track";
    issue.updatedAt = "2099-01-01T00:00:00Z";
    const gate = Promise.withResolvers<void>();
    w.gates.getIssue = gate.promise;
    held.open();
    await new Promise((resolve) => setTimeout(resolve, 40));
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
    w.setBody(async ({ attempt, index }) => {
      if (index === 0) {
        await held.gate;
        results.push(await attempt("operator.retryStoppedItem", { itemId: "item", note: "n", evidence: "x".repeat(20), observation: { kind: "ci-green", reference: "head-0001" } }));
        results.push(await attempt("operator.requestCiRerun", { itemId: "item", checkName: "build", headSha: "head-0001" }));
        results.push(await attempt("operator.returnToStage", { itemId: "item", stage: "implementation", evidence: "x".repeat(20) }));
      } else secondRun += 1;
    });
    w.stop("stop-1", "item");
    await new Promise((resolve) => setTimeout(resolve, 20));
    w.store.recordJourneyEvent({ issueId: "item", stage: "implementation", kind: "resumed", reason: "a person retried" });
    w.stop("stop-2", "item", "CI failed: test");
    await new Promise((resolve) => setTimeout(resolve, 40));
    held.open();
    await w.settle();
    expect(results.map(errorOf).every((message) => message.includes("superseded"))).toBe(true);
    expect(w.ci.reruns).toEqual([]);
    expect(w.labelWrites).toEqual([]);
    expect(secondRun).toBe(1);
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
    await new Promise((resolve) => setTimeout(resolve, 5));
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      result = await attempt("operator.getFailureLog", { itemId: "item", stepId: "test" });
    });
    w.stop("stop-1", "item");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = w.store.stepExecutions().start({ itemId: "item", stageId: "implementation", stepId: "test", kind: "script" });
    w.store.stepExecutions().finish(later, "failed");
    await keepScriptLog(w.config.settings.artifacts, "item", later, "a later attempt");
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
    await new Promise((resolve) => setTimeout(resolve, 5));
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

  test("AC-26.1 a suitable worker verified available lets the Operator retry; a drained one does not", async () => {
    const w = await make();
    w.seed("item", 1);
    const worker = (() => {
      expect(w.store.workers().createEnrollment("w1", "token-hash", "2099-01-01T00:00:00Z")).toBe(true);
      return w.store.workers().join("token-hash", "public-key")!;
    })();
    w.store.workers().setPresence(worker.id, "connected");
    w.store.workers().setDrained(worker.id, true);
    const results: Attempted[] = [];
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.retryStoppedItem", retryWith("A worker connected again", { kind: "worker-available" })));
      w.store.workers().setDrained(worker.id, false);
      results.push(await attempt("operator.retryStoppedItem", retryWith("A worker connected again", { kind: "worker-available" })));
    });
    w.stop("stop-1", "item", "No worker is available for the step");
    await w.settle();
    expect(results.map((result) => result.ok)).toEqual([false, true]);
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
    const { configSchema } = await import("../../src/config/schema");
    expect(configSchema.safeParse({}).success).toBe(false);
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
    await new Promise((resolve) => setTimeout(resolve, 60));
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
