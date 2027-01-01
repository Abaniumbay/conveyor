import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { pushTarget } from "../../src/app/web-sources";
import { explainStop, fallbackSentence } from "../../src/core/stop-explanation";
import { deliverPushEvents } from "../../src/web/push";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { dashboardViews } from "../support/dashboard";
import type { Harness, HarnessRunInput } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import type { RunEnvelope } from "../../src/runner/result";
import { until as waitUntil } from "../support/wait";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const ENVELOPE: RunEnvelope = {
  stageResult: { outcome: "success", status: "done", summary: "recorded", reason: null, metrics: {} },
  sessionId: "session", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
  cost: { amount: 0, currency: "USD", source: "unavailable" }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "",
};

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(options: { runner?: "codex" | "claude-code"; steering?: boolean; stopSummaryTimeoutMs?: number; run: (input: HarnessRunInput, fixture: () => Fixture) => Promise<RunEnvelope> }) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-stop-summary-"));
  temporaryDirectories.push(root);
  const instructions = path.join(root, "operator.md");
  await writeFile(instructions, "Operator instructions.");
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const runnerType = options.runner ?? "codex";
  const config = {
    hash: "config-hash", root,
    settings: { containerRuntime: { engine: "podman" }, image: { reference: "example.com/app:1" }, database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), workspaces: path.join(root, "worktrees"), artifacts: path.join(root, "artifacts"), interruptGraceMs: 100, labelPrefix: "conveyor", retention: { runHistoryMs: null, artifactsMs: null } },
    web: { listen: "127.0.0.1:4300", ...(options.steering === false ? {} : { steering: { agent: "operator", workspace: root } }) },
    runners: { [runnerType]: runnerType === "codex"
      ? { type: "codex", command: "codex", sandbox: "workspace-write", automaticApprovals: true }
      : { type: "claude-code", command: "claude" } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" } },
    agents: { operator: { runner: runnerType, model: "model", effort: "high", instructions, workspaceAccess: "read-only", tasks: ["operator.getBoard", "operator.findItem", "operator.getItemHistory", "operator.retryItem", "operator.moveBacklogItem", "operator.retryStoppedItem", "operator.answerItemQuestion", "operator.reportStoppedItemOutcome", "operator.recordStopExplanation"] } },
    pipelines: { default: { stages: [{ id: "implementation", run: { type: "agent", agent: "operator" }, actions: [], exitGate: [], concurrency: 1 }] } },
    repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
    sources: { github: { type: "github" } }, checks: {}, ci: {},
  } as unknown as ConveyorConfig;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
  store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Add search", body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.setIssueProjection("item", { stage: "implementation", state: "blocked", warning: "CI failed" });
  const calls: HarnessRunInput[] = [];
  const harness = (): Harness => ({
    id: runnerType, capabilities: { sessionResume: false } as Harness["capabilities"],
    profile: runnerType === "codex" ? codexProfile : claudeCodeProfile,
    async run(input) { calls.push(input); return options.run(input, () => current); },
  });
  const service = new ConveyorService(config, store, {} as never, { harnesses: { [runnerType]: harness() }, ...(options.stopSummaryTimeoutMs ? { stopSummaryTimeoutMs: options.stopSummaryTimeoutMs } : {}) });
  const current = { root, store, config, service, calls, stop };
  function stop(id: string, stopFacts?: Record<string, unknown>) {
    store.beginStageTransition({
      id, issueId: "item", fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null,
      detail: { reason: "CI failed", requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: "Item", body: "" }, ...(stopFacts ? { stopFacts } : {}) } as never,
    });
    store.completeStageTransition(id);
  }
  return current;
}

async function token(input: HarnessRunInput): Promise<{ token: string; allowedTools: string[] }> {
  const context = JSON.parse(await readFile(input.mcp.args[input.mcp.args.indexOf("--context") + 1]!, "utf8")) as { control: { token: string }; allowedTools: string[] };
  return { token: context.control.token, allowedTools: context.allowedTools };
}

function snapshot(store: ConveyorStore) {
  const issue = store.getIssue("item")!;
  return { stage: issue.projectedStage, state: issue.projectedState, labels: issue.labels, warning: issue.warning, stopId: store.currentStopId("item") };
}

async function finish(f: Fixture): Promise<void> {
  await f.store.events().settled();
  await f.service.waitForStopSummaryRuns();
}

function failures(f: Fixture) {
  return f.calls.flatMap((call) => f.store.listRunEvents(path.basename(call.artifactsDirectory))).filter((event) => event.type === "operator.stopSummaryFailed");
}

const EXPLANATION: Record<string, unknown> = {
  whatHappened: "The build failed in the check that runs the string tests.",
  cause: "A test expects `ok` and gets nothing.", certainty: "likely", finishedWork: "safe", whoActs: "You: choose an option.",
  options: [
    { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "It failed only once.", cost: "Uses another agent run." },
    { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." },
  ],
};
const recorded = (f: Fixture) => f.store.stopExplanations().get("item", f.store.currentStopId("item") ?? "");

describe("stop-summary Operator run", () => {
  test("AC-25.1 AC-25.2 starts exactly one run per stop on a Claude Code runner, grants only read-only tools plus the recorder, and changes nothing else", async () => {
    let tokenValue = "";
    let allowed: string[] = [];
    const rejected: string[] = [];
    const f = await fixture({
      runner: "claude-code",
      async run(input, get) {
        const grant = await token(input);
        tokenValue = grant.token;
        allowed = grant.allowedTools;
        const { service } = get();
        for (const tool of ["operator.retryItem", "operator.answerItemQuestion", "operator.moveBacklogItem", "operator.reportStoppedItemOutcome", "operator.retryStoppedItem", "item.pause", "item.retry", "item.choose"]) {
          await service.handleMcp({ tool, input: { itemId: "item", note: "n", questionId: "q", answer: "a", evidence: "e", reason: "r", position: "up" } }, grant.token)
            .then(() => rejected.push(`${tool}: ran`), () => undefined);
        }
        await service.handleMcp({ tool: "operator.getItemHistory", input: { itemId: "item" } }, grant.token);
        await service.handleMcp({ tool: "operator.recordStopExplanation", input: { itemId: "item", stopId: get().store.currentStopId("item"), ...EXPLANATION } }, grant.token);
        return ENVELOPE;
      },
    });
    f.stop("stop-1");
    const before = snapshot(f.store);
    await finish(f);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.sandbox).toBe("read-only");
    expect(f.calls[0]!.shell).toBe(false);
    expect(allowed.sort()).toEqual(["operator.correctStopCause", "operator.findItem", "operator.getBoard", "operator.getItemHistory", "operator.recordStopExplanation"]);
    expect(rejected).toEqual([]);
    expect(tokenValue).not.toBe("");
    expect(recorded(f)?.whatHappened).toBe(EXPLANATION.whatHappened as string);
    expect(snapshot(f.store)).toEqual(before);
    f.stop("stop-2");
    await finish(f);
    expect(f.calls).toHaveLength(2);
    await f.service.close();
  });

  test("starts no run when no steering agent is configured", async () => {
    const f = await fixture({ steering: false, run: async () => ENVELOPE });
    f.stop("stop-1");
    await finish(f);
    expect(f.calls).toHaveLength(0);
    expect(f.store.currentStopId("item")).toBe("stop-1");
    expect(recorded(f)).toBeNull();
    await f.service.close();
  });

  test("a failed run records its reason as an event and leaves no summary or other change", async () => {
    const f = await fixture({ run: async () => ({ ...ENVELOPE, stageResult: { ...ENVELOPE.stageResult, outcome: "failure", reason: "agent crashed" } }) });
    f.stop("stop-1");
    const before = snapshot(f.store);
    await finish(f);
    const events = failures(f);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ issueId: "item", stopId: "stop-1", kind: "failed", reason: "agent crashed" });
    expect(recorded(f)).toBeNull();
    expect(snapshot(f.store)).toEqual(before);
    await f.service.close();
  });

  test("a failed run is listed in the item's Activity, and a running one is not a step of the item", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = await fixture({ run: async () => { await gate; throw new Error("Codex exited with code 1: unavailable"); } });
    f.stop("stop-1");
    await f.store.events().settled();
    await waitUntil(() => f.calls.length !== 0);
    const during = dashboardViews(f.service).issueActivity("item")!;
    expect(during.runs).toHaveLength(1);
    expect(during.runs[0]).toMatchObject({ kind: "steering", status: "running" });
    expect(f.store.listActiveIssueRuns()).toEqual([]);
    release();
    await f.service.waitForStopSummaryRuns();
    const after = dashboardViews(f.service).issueActivity("item")!;
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]).toMatchObject({ id: during.runs[0]!.id, status: "failed", result: { reason: "Codex exited with code 1: unavailable" } });
    expect(after.runs[0]!.events.some((event) => event.type === "operator.stopSummaryFailed")).toBe(true);
    await f.service.close();
  });

  test("a run that times out records the timeout reason and leaves no summary", async () => {
    const f = await fixture({
      stopSummaryTimeoutMs: 30,
      run: (input) => new Promise((_resolve, reject) => {
        input.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    });
    f.stop("stop-1");
    const before = snapshot(f.store);
    await finish(f);
    const events = failures(f);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ kind: "timeout", reason: expect.stringContaining("timed out") });
    expect(recorded(f)).toBeNull();
    expect(snapshot(f.store)).toEqual(before);
    await f.service.close();
  });

  test("a run that fails after recording a summary removes that summary", async () => {
    const f = await fixture({
      async run(input, get) {
        const grant = await token(input);
        await get().service.handleMcp({ tool: "operator.recordStopExplanation", input: { itemId: "item", stopId: get().store.currentStopId("item"), ...EXPLANATION } }, grant.token);
        throw new Error("agent crashed");
      },
    });
    f.stop("stop-1");
    await finish(f);
    expect(failures(f)).toHaveLength(1);
    expect(recorded(f)).toBeNull();
    await f.service.close();
  });
});

/** An account that wants stop notifications, a push subscription, and a sender that keeps what it is sent. */
function pushWorld(f: Fixture) {
  const account = f.store.createDashboardUser("reader", "hash");
  f.store.putPushSubscription(account.id, "https://push.example/endpoint", { p256dh: "key", auth: "secret" });
  f.store.setPushPreferences(account.id, { questions: false, stopped: true, done: false });
  const sent: Array<Record<string, string>> = [];
  const deliver = () => deliverPushEvents(f.store, (issueId, stopId) => pushTarget(f.service.webSources().store, issueId, stopId),
    { publicKey: "public", privateKey: "private", subject: "mailto:ops@example.test" }, async (_subscription, payload) => { sent.push(JSON.parse(payload)); });
  const projection = (state: "active" | "blocked") => f.store.setIssueProjection("item", { stage: "implementation", state, warning: state === "blocked" ? "CI failed" : null });
  /** An item that resumes and stops again as the real projection and journey record it; the notification is queued by the projection. */
  const stop = (id: string, order: "journey-first" | "projection-first" = "journey-first") => {
    projection("active");
    if (order === "journey-first") { f.stop(id); projection("blocked"); } else { projection("blocked"); f.stop(id); }
  };
  return { sent, deliver, stop, projection };
}

async function record(input: HarnessRunInput, f: Fixture): Promise<void> {
  const grant = await token(input);
  await f.service.handleMcp({ tool: "operator.recordStopExplanation", input: { itemId: "item", stopId: f.store.currentStopId("item"), ...EXPLANATION } }, grant.token);
}

describe("the stop notification", () => {
  test("AC-10.1: shows the item's title and the explanation's sentence, not the technical reason", async () => {
    const f = await fixture({ async run(input, get) { await record(input, get()); return ENVELOPE; } });
    const push = pushWorld(f);
    push.stop("stop-1");
    await finish(f);
    await push.deliver();
    expect(push.sent).toEqual([{ category: "stopped", url: "/issues/repo/1", title: "Add search", body: EXPLANATION.whatHappened as string }]);
    expect(JSON.stringify(push.sent)).not.toContain("CI failed");
    await f.service.close();
  });

  test("AC-10.2: waits for the run, then sends once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = await fixture({ async run(input, get) { await gate; await record(input, get()); return ENVELOPE; } });
    const push = pushWorld(f);
    push.stop("stop-1");
    await f.store.events().settled();
    await waitUntil(() => f.calls.length !== 0);
    await push.deliver();
    expect(push.sent).toEqual([]);
    release();
    await finish(f);
    await push.deliver();
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]!.body).toBe(EXPLANATION.whatHappened as string);
    await push.deliver();
    expect(push.sent).toHaveLength(1);
    await f.service.close();
  });

  test("AC-10.2: a stop journaled after its projection is held for its run as well", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = await fixture({ async run(input, get) { await gate; await record(input, get()); return ENVELOPE; } });
    const push = pushWorld(f);
    push.stop("stop-1", "projection-first");
    await f.store.events().settled();
    await waitUntil(() => f.calls.length !== 0);
    await push.deliver();
    expect(push.sent).toEqual([]);
    release();
    await finish(f);
    await push.deliver();
    expect(push.sent.map((payload) => payload.body)).toEqual([EXPLANATION.whatHappened as string]);
    await f.service.close();
  });

  test("a queued notification never takes the sentence of a later stop", async () => {
    let call = 0;
    const f = await fixture({ async run(input, get) { call += 1; if (call === 2) await record(input, get()); return ENVELOPE; } });
    const push = pushWorld(f);
    push.stop("stop-1");
    await finish(f);
    // The first stop's run recorded nothing and has ended; the item resumes and stops again, and the second run records.
    push.stop("stop-2");
    await finish(f);
        await push.deliver();
    // The first stop was left without an explanation before the second one: it says nothing of the second stop's text.
    expect(push.sent.map((payload) => payload.body)).toEqual([undefined, EXPLANATION.whatHappened as string]);
    await f.service.close();
  });

  test("a hold does not outlive a restart", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = await fixture({ async run() { await gate; return ENVELOPE; } });
    const push = pushWorld(f);
    push.stop("stop-1");
    await f.store.events().settled();
    await push.deliver();
    expect(push.sent).toEqual([]);
    f.store.stopExplanations().releaseAllPush();
    await push.deliver();
    expect(push.sent).toHaveLength(1);
    release();
    await finish(f);
    await f.service.close();
  });

  test("AC-11.1: a failed run leaves the title and the fallback sentence", async () => {
    const f = await fixture({ run: async () => ({ ...ENVELOPE, stageResult: { ...ENVELOPE.stageResult, outcome: "failure", reason: "agent crashed" } }) });
    const push = pushWorld(f);
    push.stop("stop-1");
    await finish(f);
    await push.deliver();
    expect(push.sent).toEqual([{ category: "stopped", url: "/issues/repo/1", title: "Add search", body: fallbackSentence("blocked") }]);
    expect(JSON.stringify(push.sent)).not.toContain("CI failed");
    await f.service.close();
  });

  test("AC-11.2: a run that times out leaves the title and the fallback sentence", async () => {
    const f = await fixture({
      stopSummaryTimeoutMs: 50,
      run: (input) => new Promise((_resolve, reject) => { input.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); }),
    });
    const push = pushWorld(f);
    push.stop("stop-1");
    await finish(f);
    await push.deliver();
    expect(push.sent).toEqual([{ category: "stopped", url: "/issues/repo/1", title: "Add search", body: fallbackSentence("blocked") }]);
    expect(failures(f).map((event) => (event.payload as { kind: string }).kind)).toEqual(["timeout"]);
    await f.service.close();
  });
});

describe("the explanation of a stop that has no recorded one", () => {
  test("AC-33.1: with no steering agent the item shows the fallback with retry now (recommended) and pause, and no run starts", async () => {
    const f = await fixture({ steering: false, run: async () => ENVELOPE });
    f.stop("stop-1");
    await finish(f);
    expect(f.calls).toHaveLength(0);
    const view = explainStop(f.store, "item")!;
    expect(view.source).toBe("fallback");
    expect(view.options.map((option) => [option.kind, option.recommended])).toEqual([["retry-now", true], ["pause", false]]);
    expect(view.options.every((option) => option.cost.length > 0 && option.recommended === (option.recommendedReason !== null))).toBe(true);
    const details = dashboardViews(f.service).issueDetails("csrf", "item")!;
    expect(details.stopExplanation?.whatHappened).toBe(fallbackSentence("blocked"));
    await f.service.close();
  });

  test("AC-34.1: a failed run, even after it recorded an explanation, leaves the fallback with retry now and pause", async () => {
    const f = await fixture({ async run(input, get) { await record(input, get()); throw new Error("agent crashed"); } });
    f.stop("stop-1");
    await finish(f);
    expect(failures(f)).toHaveLength(1);
    const view = explainStop(f.store, "item")!;
    expect(view.source).toBe("fallback");
    expect(view.options.map((option) => [option.kind, option.recommended])).toEqual([["retry-now", true], ["pause", false]]);
    await f.service.close();
  });

  test("AC-34.2: a run that times out leaves the fallback", async () => {
    const f = await fixture({
      stopSummaryTimeoutMs: 50,
      run: (input) => new Promise((_resolve, reject) => { input.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); }),
    });
    f.stop("stop-1");
    await finish(f);
    expect(explainStop(f.store, "item")!.options.map((option) => option.kind)).toEqual(["retry-now", "pause"]);
    expect(failures(f).map((event) => (event.payload as { kind: string }).kind)).toEqual(["timeout"]);
    await f.service.close();
  });

  test("AC-38.1: an item waiting on an agent's question has no stop explanation and starts no run", async () => {
    const f = await fixture({ run: async () => ENVELOPE });
    f.store.setIssueProjection("item", { stage: "implementation", state: "needs-input", warning: null });
    f.store.openQuestion({ issueId: "item", runId: null, prompt: "Which database?", reason: "The issue names none.", options: [], allowFreeText: true });
    await finish(f);
    expect(f.calls).toHaveLength(0);
    expect(explainStop(f.store, "item")).toBeNull();
    const details = dashboardViews(f.service).issueDetails("csrf", "item")!;
    expect(details.stopExplanation ?? null).toBeNull();
    expect(dashboardViews(f.service).dashboard("csrf").questions.map((question) => question.prompt)).toEqual(["Which database?"]);
    await f.service.close();
  });
});

describe("the stop-explanation run's prompt", () => {
  test("AC-52.1: asks for the five parts, the option rules and a plain vocabulary, and no longer for a 300-character summary", async () => {
    const f = await fixture({ run: async () => ENVELOPE });
    f.stop("stop-1");
    await finish(f);
    const prompt = f.calls[0]!.prompt;
    for (const needle of ["operator.recordStopExplanation", "whatHappened", "certain, likely or unknown", "Say unknown", "finishedWork", "whoActs", "two to four", "exactly one recommended", "recommendedReason", "cost or risk", "finding ids, criterion numbers, commit hashes"]) {
      expect(prompt).toContain(needle);
    }
    expect(prompt).not.toContain("300");
    expect(prompt).not.toContain("one or two short plain sentences");
    await f.service.close();
  });
});

// --- Conveyor's own explanation beside the Operator's (#1091) ------------------------------------------------------

const RETURN_LIMIT = { kind: "return-limit", maxReturns: 3, lastFailure: "2 review findings are still open." };
const INFRASTRUCTURE = { kind: "repeated-failures", attempts: 3, lastError: "runner crashed" };
const AGENT = { kind: "agent", cause: "The database migration needs a decision.", options: [
  { label: "Option D", description: "Drops the old table.", recommended: false, recommendedReason: null },
  { label: "Option B", description: "Renames the table.", recommended: true, recommendedReason: "Least risky." },
] };
const crash = async () => { throw new Error("agent crashed"); };
const texts = (view: NonNullable<ReturnType<typeof explainStop>>) => [view.whatHappened, view.why, view.holdsUp.summary, view.whoActs].join("\n");

describe("the explanation of a stop beside the Operator's run", () => {
  test("AC-26.1: the Operator's recorded explanation replaces the one Conveyor built, and none of Conveyor's wording stays", async () => {
    const f = await fixture({ async run(input, get) { await record(input, get()); return ENVELOPE; } });
    f.stop("stop-1", RETURN_LIMIT);
    await finish(f);
    const view = explainStop(f.store, "item")!;
    expect(view.source).toBe("operator");
    expect(view.whatHappened).toBe(EXPLANATION.whatHappened as string);
    expect(view.options.map((option) => option.label)).toEqual(["Run it again", "Pause the item"]);
    expect(dashboardViews(f.service).issueDetails("csrf", "item")?.stopExplanation?.whatHappened).toBe(EXPLANATION.whatHappened as string);
    for (const text of [view.whatHappened, view.why, ...view.options.map((option) => `${option.label} ${option.action} ${option.cost}`)]) {
      expect(text).not.toContain("sent back");
      expect(text).not.toContain("2 review findings are still open");
    }
    await f.service.close();
  });

  test("AC-27.1 AC-28.1: when the Operator's run failed the cause Conveyor recorded still shows, and the explanation says the Operator could not write its own", async () => {
    const f = await fixture({ run: crash });
    f.stop("stop-1", RETURN_LIMIT);
    await finish(f);
    const view = explainStop(f.store, "item")!;
    expect(view.source).not.toBe("operator");
    expect(view.why).toContain("2 review findings are still open.");
    expect(view.whatHappened).toContain("sent back");
    const recommended = view.options.filter((option) => option.recommended);
    expect(recommended).toHaveLength(1);
    expect(recommended[0]!.kind).not.toBe("retry-now");
    expect(texts(view)).toMatch(/Operator.*could not write/s);
    await f.service.close();
  });

  test("AC-27.2 AC-28.2: a timed-out run leaves the agent's cause and options, in order, and says the Operator could not write", async () => {
    const f = await fixture({ stopSummaryTimeoutMs: 50, run: (input) => new Promise((_resolve, reject) => { input.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); }) });
    f.stop("stop-1", AGENT);
    await finish(f);
    const view = explainStop(f.store, "item")!;
    expect(view.why).toContain("The database migration needs a decision.");
    expect(view.options.map((option) => option.label)).toEqual(["Option D", "Option B"]);
    expect(texts(view)).toMatch(/Operator.*could not write/s);
    await f.service.close();
  });

  test("AC-28.3: while the run has not failed, the explanation does not claim it did", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const f = await fixture({ run: async () => { entered(); await gate; return ENVELOPE; } });
    f.stop("stop-1", RETURN_LIMIT);
    await started;
    const view = explainStop(f.store, "item")!;
    expect(texts(view)).not.toMatch(/Operator/i);
    expect(view.why).toContain("2 review findings are still open.");
    release();
    await finish(f);
    await f.service.close();
  });

  test("AC-28.4: a failure of an earlier stop's run is not shown for the current stop", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let runs = 0;
    let secondEntered!: () => void;
    const second_ = new Promise<void>((resolve) => { secondEntered = resolve; });
    const f = await fixture({ run: async () => { runs += 1; if (runs === 1) throw new Error("agent crashed"); secondEntered(); await gate; throw new Error("agent crashed"); } });
    f.stop("stop-1", RETURN_LIMIT);
    await finish(f);
    expect(texts(explainStop(f.store, "item")!)).toMatch(/Operator.*could not write/s);
    f.stop("stop-2", RETURN_LIMIT);
    await second_;
    const second = explainStop(f.store, "item")!;
    expect(second.stopId).toBe("stop-2");
    expect(texts(second)).not.toMatch(/Operator/i);
    release();
    await finish(f);
    expect(texts(explainStop(f.store, "item")!)).toMatch(/Operator.*could not write/s);
    await f.service.close();
  });

  test("AC-29.1: with no Operator configured nothing says the Operator failed, for a stop with facts and one without", async () => {
    const f = await fixture({ steering: false, run: async () => ENVELOPE });
    f.stop("stop-1", RETURN_LIMIT);
    await finish(f);
    expect(texts(explainStop(f.store, "item")!)).not.toMatch(/Operator/i);
    f.stop("stop-2");
    await finish(f);
    expect(texts(explainStop(f.store, "item")!)).not.toMatch(/Operator/i);
    expect(f.calls).toHaveLength(0);
    await f.service.close();
  });

  test("a legacy stop with no facts still says the Operator could not write, and so does a stop whose retry is scheduled", async () => {
    const f = await fixture({ run: crash });
    f.stop("stop-1");
    await finish(f);
    const legacy = explainStop(f.store, "item")!;
    expect(legacy.certainty).toBe("unknown");
    expect(legacy.why).toBe("The cause is not known. Open the technical reason for the details.");
    expect(legacy.whoActs).toMatch(/Operator.*could not write/s);
    f.store.stopExplanations().schedule({ issueId: "item", stopId: "stop-1", note: "", actor: "owner", runAt: "2099-01-01T00:00:00.000Z" });
    expect(explainStop(f.store, "item")!.whoActs).toMatch(/Nobody needs to act.*Operator.*could not write/s);
    await f.service.close();
  });

  test("a multiline failure keeps the line that holds the real error, not only its heading or warning", async () => {
    const f = await fixture({ steering: false, run: async () => ENVELOPE });
    f.stop("stop-1", { kind: "failure", message: "WARN approval needed\nYou've hit your usage limit. It resets at 17:00." });
    expect(explainStop(f.store, "item")!.why).toContain("usage limit. It resets at 17:00.");
    f.stop("stop-2", { kind: "repeated-failures", attempts: 3, lastError: "Codex warning\nQuota exceeded until tomorrow" });
    expect(explainStop(f.store, "item")!.why).toContain("Quota exceeded until tomorrow");
    await f.service.close();
  });

  test("reopening a stopped item with the Operator removed from the configuration no longer reports its failure", async () => {
    const f = await fixture({ run: crash });
    f.stop("stop-1", RETURN_LIMIT);
    await finish(f);
    expect(texts(explainStop(f.store, "item")!)).toMatch(/Operator.*could not write/s);
    const { steering: _removed, ...web } = f.config.web as { steering?: unknown };
    const reopened = new ConveyorService({ ...f.config, web } as ConveyorConfig, f.store, {} as never, { harnesses: {} });
    expect(texts(explainStop(f.store, "item")!)).not.toMatch(/Operator/i);
    await reopened.close();
  });

  test("AC-13.5: with the Operator's run failed, a return-limit stop and an infrastructure stop still have a known cause", async () => {
    const f = await fixture({ run: crash });
    for (const [id, facts] of [["stop-1", RETURN_LIMIT], ["stop-2", INFRASTRUCTURE]] as const) {
      f.stop(id, facts);
      await finish(f);
      const view = explainStop(f.store, "item")!;
      expect(view.stopId).toBe(id);
      expect(view.certainty).not.toBe("unknown");
      expect(view.why).not.toMatch(/not known/i);
    }
    await f.service.close();
  });
});
