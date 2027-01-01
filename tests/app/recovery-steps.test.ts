import { afterEach, describe, expect, test } from "bun:test";

import type { DeployRun } from "../../src/codehost/deploy";
import { explainStop } from "../../src/core/stop-explanation";
import { deliverPushEvents } from "../../src/web/push";
import type { ConveyorStore } from "../../src/db/store";
import { ciRun, recoveryWorld, type RecoveryWorld } from "../support/recovery-world";

const worlds: RecoveryWorld[] = [];
/** The owner's subscription, made before the item exists so that its stopped notification reaches it. */
const owners = new Map<RecoveryWorld, ReturnType<typeof subscriber>>();
const ownerOf = (w: RecoveryWorld) => owners.get(w)!;
afterEach(async () => { await Promise.all(worlds.splice(0).map((world) => world.close())); });
async function make(...args: Parameters<typeof recoveryWorld>): Promise<RecoveryWorld> {
  const world = await recoveryWorld(...args);
  worlds.push(world);
  owners.set(world, subscriber(world.store));
  return world;
}

/** An account with a stopped-notification subscription (two endpoints), and a sender that records what it was asked to send. */
function subscriber(store: ConveyorStore) {
  const account = store.createDashboardUser("reader", "hash");
  store.putPushSubscription(account.id, "https://push.example/one", { p256dh: "k1", auth: "a1" });
  store.putPushSubscription(account.id, "https://push.example/two", { p256dh: "k2", auth: "a2" });
  store.setPushPreferences(account.id, { questions: true, stopped: true, done: true });
  const sent: Array<{ endpoint: string; payload: string }> = [];
  const deliver = () => deliverPushEvents(store, (issueId) => `/issues/${issueId}`, { publicKey: "p", privateKey: "k", subject: "mailto:ops@example.com" },
    async (subscription, payload) => { sent.push({ endpoint: subscription.endpoint, payload }); });
  return { sent, deliver };
}

type Attempted = { ok: true; value: unknown } | { ok: false; error: string };
const errorOf = (result: Attempted | undefined): string => (result && !result.ok ? result.error.toLowerCase() : "");
const messages = (w: RecoveryWorld) => w.store.listConversationMessages("item").map((message) => message.message);
const events = (w: RecoveryWorld, type = "operator.recoveryAction") => w.store.listIssueRuns("item").flatMap((run) => w.store.listRunEvents(run.id).filter((event) => event.type === type));
const ciUpdated = (w: RecoveryWorld) => w.store.events().append("ci.runUpdated", { repository: "owner/my-app", sha: "head-0001", changes: [5], completed: true }, { repositoryId: "repo" });
const attempts = (w: RecoveryWorld) => w.store.listRecoveryAttempts("item");

const STAGES = (gate: object = { workflow: "cd.yml" }) => [
  { id: "implementation", exitGate: [{ task: "workspace.pushed" }] },
  { id: "review", exitGate: [{ task: "change.findingsResolved" }] },
  { id: "merge" },
  { id: "deploy", exitGate: [{ task: "deploy.deployed", with: gate }] },
];
const URL_OF = (id: string) => `https://github.com/owner/my-app/actions/runs/${id}`;
const deployRun = (id: string, attempt: number, state: DeployRun["state"]): DeployRun => ({
  id, attempt, state, url: URL_OF(id),
  jobs: [{ name: "build", state: "success" }, { name: "deploy", state: state === "failure" ? "failure" : state === "success" ? "success" : "in_progress" }],
});
const KEY = (workflow: string, commit: string, address = "owner/my-app") => `${address}|${workflow}|${commit}`;
const DEPLOY_REASON = "The workflow cd.yml did not succeed at m1 (failure)";

/** An item stopped at a deploy check for `cd.yml` whose newest run 7 failed on the merge commit m1. */
async function deployWorld(options: Parameters<typeof recoveryWorld>[0] = {}, gate: object = { workflow: "cd.yml" }) {
  const w = await make({ stages: STAGES(gate), ...options });
  w.seed("item", 1, { stage: "deploy" });
  w.withChange("item");
  w.hostState.mergeCommit = "m1";
  w.hostState.runs[KEY("cd.yml", "m1")] = [deployRun("7", 1, "failure")];
  return w;
}
const stopDeploy = (w: RecoveryWorld) => w.stop("stop-1", "item", DEPLOY_REASON, "deploy");

/** A stop a step resolved: no stopped notification, one history event and one conversation message with the evidence. */
async function expectResolved(w: RecoveryWorld, owner: ReturnType<typeof subscriber>, action: string, needles: string[]) {
  await owner.deliver();
  await owner.deliver();
  expect(owner.sent).toEqual([]);
  const recorded = events(w).filter((event) => (event.payload as { action?: string }).action === action);
  expect(recorded).toHaveLength(1);
  expect((recorded[0]!.payload as { stopId: string }).stopId).toBe("stop-1");
  const said = messages(w).filter((message) => message.startsWith(`Recovery action ${action} (`));
  expect(said).toHaveLength(1);
  for (const needle of needles) expect(said[0]).toContain(needle);
}

describe("rerun a failed deployment", () => {
  test("AC-1.1/AC-9.1 a failed deployment run on the merge commit is rerun and the item resumes when it succeeds", async () => {
    const w = await deployWorld();
    const owner = ownerOf(w);
    let result: Attempted | undefined;
    w.setBody(async ({ attempt, index }) => { if (index === 0) result = await attempt("operator.requestDeployRerun", { itemId: "item", deployRunId: "7" }); });
    stopDeploy(w);
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { status: "requested" } });
    expect(w.hostState.reruns).toEqual([{ address: "owner/my-app", runId: "7" }]);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");

    w.hostState.runs[KEY("cd.yml", "m1")] = [deployRun("7", 2, "in_progress")];
    ciUpdated(w);
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
    expect(w.labelWrites).toEqual([]);

    w.hostState.runs[KEY("cd.yml", "m1")] = [deployRun("7", 2, "success")];
    ciUpdated(w);
    await w.settle();
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:deploy");
    expect(w.store.listStageTransitions("item").at(-1)?.kind).toBe("resumed");
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    expect(w.hostState.reruns).toHaveLength(1);
    await expectResolved(w, owner, "deploy-rerun", ["run 7", "cd.yml", "m1", "requested"]);
  });

  test("AC-1.2 a failed run on a later commit that contains the merge commit is rerun", async () => {
    const w = await deployWorld();
    w.hostState.runs[KEY("cd.yml", "m1")] = [];
    w.hostState.after = ["m2"];
    w.hostState.contains["m1>m2"] = true;
    w.hostState.runs[KEY("cd.yml", "m2")] = [deployRun("9", 1, "failure")];
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => { result = await attempt("operator.requestDeployRerun", { itemId: "item", deployRunId: "9" }); });
    stopDeploy(w);
    await w.settle();
    expect(result?.ok).toBe(true);
    expect(w.hostState.reruns).toEqual([{ address: "owner/my-app", runId: "9" }]);
    const evidence = attempts(w)[0]!.evidence;
    expect(evidence).toContain("m2");
    expect(evidence).toContain("m1");
  });

  test("AC-2.1 a deployment rerun is refused, sending nothing, for any run that is not the configured workflow's failed run on the merge commit", async () => {
    const w = await deployWorld();
    w.hostState.runs[KEY("other.yml", "m1")] = [deployRun("11", 1, "failure")];
    w.hostState.runs[KEY("cd.yml", "m0")] = [deployRun("12", 1, "failure")];
    w.hostState.runs[KEY("cd.yml", "m1", "owner/other")] = [deployRun("13", 1, "failure")];
    w.hostState.runs[KEY("cd.yml", "m1")] = [deployRun("7", 1, "failure"), deployRun("14", 1, "success"), deployRun("15", 1, "in_progress")];
    const results: Record<string, Attempted> = {};
    w.setBody(async ({ attempt }) => {
      for (const id of ["11", "12", "13", "14", "15", "7"]) results[id] = await attempt("operator.requestDeployRerun", { itemId: "item", deployRunId: id });
      // The same request again, naming the item by its source number, so the tool call is no replay of the first.
      results["7-again"] = await attempt("operator.requestDeployRerun", { itemId: "#1", deployRunId: "7" });
    });
    stopDeploy(w);
    await w.settle();
    for (const id of ["11", "12", "13"]) expect(errorOf(results[id])).toContain("is not a run of the workflow cd.yml");
    expect(errorOf(results["14"])).toContain("has not failed");
    expect(errorOf(results["15"])).toContain("has not failed");
    expect(results["7"]?.ok).toBe(true);
    expect(errorOf(results["7-again"])).toContain("already rerun for this stop");
    expect(w.hostState.reruns).toHaveLength(1);
    expect(attempts(w).map((attempt) => attempt.action)).toEqual(["deploy-rerun"]);
    expect(w.hostState.merges).toBe(0);

    const status = await deployWorld({}, { status: "deploy/production" });
    let statusResult: Attempted | undefined;
    status.setBody(async ({ attempt }) => { statusResult = await attempt("operator.requestDeployRerun", { itemId: "item", deployRunId: "7" }); });
    stopDeploy(status);
    await status.settle();
    expect(errorOf(statusResult)).toContain("commit status cannot be rerun");
    expect(status.hostState.reruns).toEqual([]);
    expect(attempts(status)).toEqual([]);
  });

  test("AC-3.1 getFailureLog with only the item returns the failed deployment run's failed jobs", async () => {
    const w = await deployWorld();
    w.ci.targets.push({
      repository: "owner/my-app", references: [URL_OF("7")],
      target: { kind: "run", jobs: [
        { ...ciRun("deploy", "failed"), id: "70", attempt: "1", commit: "m1" },
        { ...ciRun("build", "passed"), id: "71", attempt: "1", commit: "m1" },
      ] },
    });
    w.ci.fullLogs["70"] = "deploy failed: exit 1";
    w.ci.fullLogs["71"] = "build fine";
    let result: Attempted | undefined;
    w.setBody(async ({ attempt }) => { result = await attempt("operator.getFailureLog", { itemId: "item" }); });
    stopDeploy(w);
    await w.settle();
    const value = (result as { ok: true; value: { status: string; content: string } }).value;
    expect(value.status).toBe("available");
    expect(value.content).toContain("== deploy (job 70, attempt 1, commit m1, result failed) ==");
    expect(value.content).toContain("deploy failed: exit 1");
    expect(value.content).not.toContain("build fine");
  });
});

/** Item 'item' stopped at `stage` with a change and a body that runs `act` in the recovery run. */
async function stoppedAt(stage: string, reason: string, act: Parameters<RecoveryWorld["setBody"]>[0], options: Parameters<typeof recoveryWorld>[0] = {}) {
  const w = await make({ stages: STAGES(), ...options });
  w.seed("item", 1, { stage });
  w.withChange("item");
  w.setBody(act);
  w.stop("stop-1", "item", reason, stage);
  return w;
}
const LATER = "2099-01-01T00:00:00Z";
function addedText(w: RecoveryWorld, text: string) {
  const issue = w.sourceIssues.get(1)!;
  issue.body = `${issue.body}\n${text}`;
  issue.updatedAt = LATER;
}

describe("start a check that never ran", () => {
  test("AC-4.1/AC-9.1 a required check that never ran is started and the item resumes when it passes", async () => {
    let result: Attempted | undefined;
    const w = await make({ stages: STAGES() });
    const owner = ownerOf(w);
    w.seed("item", 1, { stage: "review" });
    w.withChange("item");
    w.ci.runs = [ciRun("build", "passed"), ciRun("unit", "running")];
    w.setBody(async ({ attempt }) => { result = await attempt("operator.startCheck", { itemId: "item", checkName: "e2e", headSha: "head-0001" }); });
    w.stop("stop-1", "item", "CI has not run", "review");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { status: "started" } });
    expect(w.ci.starts).toEqual([["e2e", "head-0001"]]);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");
    expect(w.labelWrites).toEqual([]);

    w.ci.runs = [ciRun("build", "passed"), ciRun("unit", "passed"), ciRun("e2e", "passed")];
    ciUpdated(w);
    await w.settle();
    expect(w.labelWrites).toHaveLength(1);
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    expect(w.ci.starts).toHaveLength(1);
    await expectResolved(w, owner, "start-check", ["e2e", "head-0001", "started"]);
  });

  test("AC-4.2 a check that ran, is running, is not required or names a stale head is not started", async () => {
    const results: Attempted[] = [];
    const w = await stoppedAt("review", "CI has not run", async ({ attempt }) => {
      for (const [checkName, headSha] of [["build", "head-0001"], ["unit", "head-0001"], ["lint", "head-0001"], ["e2e", "head-9999"]] as const) {
        results.push(await attempt("operator.startCheck", { itemId: "item", checkName, headSha }));
      }
    });
    w.ci.runs = [ciRun("build", "failed"), ciRun("unit", "running"), ciRun("lint", "failed")];
    await w.settle();
    const reasons = results.map(errorOf);
    expect(reasons.every((reason) => reason.length > 0)).toBe(true);
    expect(new Set(reasons).size).toBe(4);
    expect(reasons[0]).toContain("already ran");
    expect(reasons[2]).toContain("not a required check");
    expect(reasons[3]).toContain("not the current head");
    expect(w.ci.starts).toEqual([]);
    expect(attempts(w)).toEqual([]);
  });

  test("AC-8.2 a started check that fails is not started again and keeps the return-to-implementation route", async () => {
    const results: Attempted[] = [];
    const w = await make({ stages: STAGES() });
    const owner = ownerOf(w);
    w.seed("item", 1, { stage: "review" });
    w.withChange("item");
    w.ci.runs = [ciRun("build", "passed"), ciRun("unit", "running")];
    w.setBody(async ({ attempt, index }) => {
      if (index === 0) results.push(await attempt("operator.startCheck", { itemId: "item", checkName: "e2e", headSha: "head-0001" }));
      else {
        results.push(await attempt("operator.startCheck", { itemId: "item", checkName: "e2e", headSha: "head-0001" }));
        results.push(await attempt("operator.returnToStage", {
          itemId: "item", stage: "implementation", evidence: "Required checks failed on head-0001",
          observation: { kind: "ci-failed", reference: "head-0001" },
          diagnosis: { cause: "The parser rejects an empty string", certainty: "confirmed", where: "src/parser.ts" },
        }));
      }
    });
    w.stop("stop-1", "item", "CI has not run", "review");
    await w.settle();
    expect(results[0]?.ok).toBe(true);
    w.ci.runs = [ciRun("build", "passed"), ciRun("unit", "passed"), ciRun("e2e", "failed")];
    w.ci.fullLogs["id-e2e"] = "(fail) parses the string [1.20ms]";
    ciUpdated(w);
    await w.settle();
    expect(errorOf(results[1])).toContain("already started");
    expect(results[2]?.ok).toBe(true);
    expect(w.ci.starts).toHaveLength(1);
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:implementation");
    expect(w.store.recoveryStop("stop-1")?.status).toBe("cleared");
    await owner.deliver();
    expect(owner.sent).toEqual([]);
  });
});

describe("update a branch that is behind its base", () => {
  const OUTDATED = "Change request #5 is outdated against its base branch.";

  test("AC-5.1/AC-9.1 a branch behind its base is updated through the code host and the item goes back to review", async () => {
    let result: Attempted | undefined;
    const w = await make({ stages: STAGES() });
    const owner = ownerOf(w);
    w.seed("item", 1, { stage: "merge" });
    w.withChange("item");
    w.hostState.behind = true;
    w.setBody(async ({ attempt }) => { result = await attempt("operator.updateBranch", { itemId: "item", headSha: "head-0001" }); });
    w.stop("stop-1", "item", OUTDATED, "merge");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { status: "updated", stageId: "review" } });
    expect(w.hostState.updates).toEqual([{ address: "owner/my-app", id: "pr-5", expectedHeadSha: "head-0001" }]);
    expect(w.hostState.merges).toBe(0);
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:review");
    expect(w.labelWrites[0]!.labels).not.toContain("conveyor:merge");
    await expectResolved(w, owner, "update-branch", ["head-0001", "head-0002", "updated"]);
  });

  test("AC-5.2 a conflicting, not-behind or stale-head branch is not updated and the item can still go to implementation", async () => {
    const results: Attempted[] = [];
    const w = await stoppedAt("merge", OUTDATED, async ({ attempt }) => {
      w.hostState.behind = true;
      w.hostState.conflict = true;
      results.push(await attempt("operator.updateBranch", { itemId: "item", headSha: "head-0001" }));
      w.hostState.behind = false;
      w.hostState.conflict = false;
      results.push(await attempt("operator.updateBranch", { itemId: "item", headSha: "head-0001" }));
      results.push(await attempt("operator.updateBranch", { itemId: "item", headSha: "head-9999" }));
      addedText(w, "The parser must accept an empty string.");
      results.push(await attempt("operator.returnToStage", { itemId: "item", stage: "implementation", evidence: "The parser must accept an empty string." }));
    });
    await w.settle();
    expect(errorOf(results[0])).toContain("conflict");
    expect(errorOf(results[1])).toContain("not behind");
    expect(errorOf(results[2])).toContain("not the current head");
    expect(w.hostState.updates).toEqual([]);
    expect(attempts(w).map((attempt) => attempt.action)).toEqual(["return-to-stage"]);
    expect(results[3]?.ok).toBe(true);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:implementation");
  });
});

describe("ask for a new review", () => {
  test("AC-6.1/AC-9.1 a head that moved after the reviewed commit sends the item back to review", async () => {
    let result: Attempted | undefined;
    const w = await make({ stages: STAGES() });
    const owner = ownerOf(w);
    w.seed("item", 1, { stage: "merge" });
    w.withChange("item");
    w.store.reviewBaselines().record("item", "head-0000");
    w.setBody(async ({ attempt }) => { result = await attempt("operator.requestReview", { itemId: "item", headSha: "head-0001" }); });
    w.stop("stop-1", "item", "The head moved after the review", "merge");
    await w.settle();
    expect(result).toMatchObject({ ok: true, value: { stageId: "review" } });
    expect(w.labelWrites).toHaveLength(1);
    expect(w.labelWrites[0]!.labels).toContain("conveyor:review");
    expect(w.store.listStageTransitions("item").at(-1)?.kind).toBe("resumed");
    await expectResolved(w, owner, "request-review", ["head-0000", "head-0001"]);
  });

  test("AC-6.2 a review is not requested when the head equals the reviewed commit", async () => {
    const results: Attempted[] = [];
    const equal = await stoppedAt("merge", "stopped", async ({ attempt }) => {
      results.push(await attempt("operator.requestReview", { itemId: "item", headSha: "head-0001" }));
      results.push(await attempt("operator.requestReview", { itemId: "item", headSha: "head-9999" }));
    });
    equal.store.reviewBaselines().record("item", "head-0001");
    await equal.settle();
    const none = await stoppedAt("merge", "stopped", async ({ attempt }) => {
      results.push(await attempt("operator.requestReview", { itemId: "item", headSha: "head-0001" }));
    });
    await none.settle();
    expect(errorOf(results[0])).toContain("is the reviewed commit");
    expect(errorOf(results[1])).toContain("not the current head");
    expect(errorOf(results[2])).toContain("no review has passed");
    for (const w of [equal, none]) {
      expect(w.labelWrites).toEqual([]);
      expect(attempts(w)).toEqual([]);
      expect(w.store.listStageTransitions("item").map((transition) => transition.kind)).toEqual(["stopped"]);
    }
  });
});

describe("limits of a step", () => {
  test("AC-8.1 a deployment rerun that fails again is not repeated and the owner gets one notification with the step listed", async () => {
    const results: Attempted[] = [];
    const w = await deployWorld();
    const owner = ownerOf(w);
    w.setBody(async ({ attempt }) => {
      results.push(await attempt("operator.requestDeployRerun", { itemId: "item", deployRunId: "7" }));
      // The provider still shows the first attempt: the same run is not rerun a second time.
      results.push(await attempt("operator.requestDeployRerun", { itemId: "#1", deployRunId: "7" }));
    });
    stopDeploy(w);
    await w.settle();
    expect(results[0]?.ok).toBe(true);
    expect(errorOf(results[1])).toContain("already rerun for this stop");
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");

    w.hostState.runs[KEY("cd.yml", "m1")] = [deployRun("7", 2, "failure")];
    ciUpdated(w);
    await w.settle();
    expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
    const handover = messages(w).find((message) => message.startsWith("Operator handover"))!;
    expect(handover).toContain("deploy-rerun");
    expect(handover).toContain("run 7");
    expect(handover).toContain("failed again");
    await owner.deliver();
    expect(owner.sent).toHaveLength(2);
    expect(JSON.parse(owner.sent[0]!.payload)).toMatchObject({ category: "stopped" });
    expect(w.hostState.reruns).toHaveLength(1);
  });

  /** Each fence closes after the run started and before it acts; the four steps are then tried. */
  const FENCES: Array<[string, (w: RecoveryWorld, held: ReturnType<RecoveryWorld["holdRuns"]>, results: Attempted[]) => Promise<() => Promise<void>>, string, number]> = [
    ["a paused repository", async (w) => { w.store.pauseRepository("repo", "maintenance", "operator"); return async () => undefined; }, "paused", 0],
    ["a person handling the item", async (w) => {
      const { until } = await import("../support/wait");
      const gate = Promise.withResolvers<void>();
      w.gates.getIssue = gate.promise;
      const manual = w.service.retryIssue("item", "person retries", "maintainer");
      await until(() => w.gates.arrivals > 0);
      return async () => { gate.resolve(); await manual.catch(() => undefined); };
    }, "person", 1],
    ["a newer stop", async (w) => {
      w.store.recordJourneyEvent({ issueId: "item", stage: "deploy", kind: "resumed", reason: "a person retried" });
      w.stop("stop-2", "item", "The workflow cd.yml did not succeed at m1 (failure)", "deploy");
      return async () => undefined;
    }, "superseded", 0],
    ["a stage epoch bumped by a resume", async (w) => { w.store.executions().bumpStageEpoch("item"); return async () => undefined; }, "moved since this run started", 0],
  ];
  test("AC-7.1 every step is refused without effect under each fence", async () => {
    const { until } = await import("../support/wait");
    for (const [name, apply, reason, ownWrites] of FENCES) {
      const w = await deployWorld();
      w.hostState.behind = true;
      w.ci.runs = [ciRun("build", "passed"), ciRun("unit", "running")];
      w.store.reviewBaselines().record("item", "head-0000");
      const held = w.holdRuns();
      const results: Attempted[] = [];
      w.setBody(async ({ attempt, index }) => {
        if (index !== 0) return;
        await held.gate;
        results.push(await attempt("operator.requestDeployRerun", { itemId: "item", deployRunId: "7" }));
        results.push(await attempt("operator.startCheck", { itemId: "item", checkName: "e2e", headSha: "head-0001" }));
        results.push(await attempt("operator.updateBranch", { itemId: "item", headSha: "head-0001" }));
        results.push(await attempt("operator.requestReview", { itemId: "item", headSha: "head-0001" }));
      });
      stopDeploy(w);
      await held.started;
      const finish = await apply(w, held, results);
      held.open();
      await until(() => results.length === 4);
      await finish();
      await w.settle();
      expect(results.map(errorOf).every((message) => message.includes(reason)), `${name}: ${results.map(errorOf).join(" | ")}`).toBe(true);
      expect(w.hostState.reruns, name).toEqual([]);
      expect(w.ci.starts, name).toEqual([]);
      expect(w.hostState.updates, name).toEqual([]);
      expect(attempts(w), name).toEqual([]);
      // Only a person's own retry (the fence itself) wrote a label.
      expect(w.labelWrites, name).toHaveLength(ownWrites);
    }
  });
});

describe("steps as options of a stop explanation", () => {
  const OWNER = { kind: "user", id: "owner", name: "owner", role: "superuser" } as const;
  const PAUSE = { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." };
  const RERUN = { label: "Rerun the failed deployment", kind: "rerun-deploy", recommended: true, recommendedReason: "Only the failed steps run again.", cost: "One rerun of the failed jobs." };
  /** The Operator's explanation of the stop, as its recording tool stores it (the tool itself is proved in tests/tasks/stop-explanation.test.ts). */
  const explain = async (w: RecoveryWorld, options: unknown[]) => {
    // The explanation run of this world has no harness and clears what it finds when it fails: let it finish first.
    await w.service.waitForStopSummaryRuns();
    w.store.stopExplanations().record("item", "stop-1", {
      whatHappened: "The deployment failed after the merge.", cause: "One step of the deployment failed.", certainty: "likely",
      holdsUp: "Nothing finished is at risk.", whoActs: "Conveyor can run the failed steps again.", options: options as never,
    });
  };
  const conversation = (w: RecoveryWorld, needle: string) => messages(w).filter((message) => message.includes(needle));
  /** A deploy stop whose recovery run stays open until `held.open()`. */
  async function held(options: Parameters<typeof recoveryWorld>[0] = {}, act?: Parameters<RecoveryWorld["setBody"]>[0]) {
    const w = await deployWorld(options);
    const hold = w.holdRuns();
    w.setBody(async (context) => { await act?.(context); await hold.gate; });
    stopDeploy(w);
    await hold.started;
    return { w, hold };
  }

  test("AC-10.2 a recommended step is carried out by Conveyor while recovery is enabled", async () => {
    const { w, hold } = await held();
    await explain(w, [RERUN, PAUSE]);
    hold.open();
    await w.settle();
    expect(w.hostState.reruns).toEqual([{ address: "owner/my-app", runId: "7" }]);
    expect(attempts(w).map((attempt) => attempt.action)).toEqual(["deploy-rerun"]);
    const said = conversation(w, "Recovery action deploy-rerun");
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("run 7");
    expect(said[0]).toContain("requested");
    expect(w.store.recoveryStop("stop-1")?.status).toBe("owned");

    const plain = await held();
    await explain(plain.w, [{ label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "It failed once.", cost: "Uses a run." }, PAUSE]);
    plain.hold.open();
    await plain.w.settle();
    expect(plain.w.hostState.reruns).toEqual([]);
    expect(attempts(plain.w)).toEqual([]);
  });

  test("AC-10.3 without autonomous recovery the step waits for the owner's choice", async () => {
    const w = await deployWorld({ recovery: false });
    stopDeploy(w);
    await w.settle();
    await explain(w, [RERUN, PAUSE]);
    await w.settle();
    expect(w.hostState.reruns).toEqual([]);
    const option = explainStop(w.store, "item")!.options.find((candidate) => candidate.kind === "rerun-deploy")!;
    expect(option.recommended).toBe(true);

    const choose = () => w.service.webSources().commands.dispatch("item.choose", { issueId: "item", optionId: option.id, note: "" }, OWNER);
    await choose();
    expect(w.hostState.reruns).toEqual([{ address: "owner/my-app", runId: "7" }]);
    expect(w.labelWrites).toHaveLength(1);
    expect(w.store.events().read({ afterSeq: 0 }).some((event) => event.type === "item.optionChosen" && (event.payload as { kind: string }).kind === "rerun-deploy")).toBe(true);
    await expect(choose()).rejects.toThrow();
    expect(w.hostState.reruns).toHaveLength(1);
  });

  test("AC-10.4 a refused or already tried recommended step is left to the owner with the reason", async () => {
    const succeeded = await held();
    succeeded.w.hostState.runs[KEY("cd.yml", "m1")] = [deployRun("7", 1, "success")];
    await explain(succeeded.w, [RERUN, PAUSE]);
    succeeded.hold.open();
    await succeeded.w.settle();
    const refused = conversation(succeeded.w, "did not carry out");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("has not failed");
    expect(refused[0]).toContain("The choice stays with you");
    expect(succeeded.w.hostState.reruns).toEqual([]);
    expect(attempts(succeeded.w)).toEqual([]);
    expect(explainStop(succeeded.w.store, "item")!.options.some((option) => option.kind === "rerun-deploy")).toBe(true);

    const tried = await held({}, async ({ attempt }) => { await attempt("operator.requestDeployRerun", { itemId: "item", deployRunId: "7" }); });
    await explain(tried.w, [RERUN, PAUSE]);
    tried.hold.open();
    await tried.w.settle();
    expect(tried.w.hostState.reruns).toHaveLength(1);
    expect(conversation(tried.w, "did not carry out")[0]).toContain("already rerun for this stop");
    expect(attempts(tried.w)).toHaveLength(1);
  });
});
