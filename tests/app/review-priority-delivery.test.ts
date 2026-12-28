// Review finding priorities through a whole delivery: real stage executor, store, service and packaged pipeline, with fakes only
// for CI, the code host and the harness. The round driver (RD) is the review agent's hook: it records each round's findings through
// the real change.comment tool and the implementer's hook closes the blocking ones through change.resolveFinding.
import { afterEach, describe, expect, test as bunTest } from "bun:test";

import type { ReviewArtifact } from "../../src/codehost/types";
import type { FindingPriority } from "../../src/engine/finding-types";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask } from "../../src/tasks/contract";
import { dispatchTool } from "../../src/tasks/dispatch";
import { cliGit } from "../../src/workspace/git";
import { dashboardViews } from "../support/dashboard";
import { deliveryWorld, type DeliveryWorld, type HookEvent } from "../support/delivery-world";
import { until as waitUntil } from "../support/wait";

// A whole delivery per case can take several seconds on a shared host: the limit is a hang guard.
const test = (name: string, body: () => Promise<void>) => bunTest(name, body, 120_000);

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const registry = createTaskRegistry();
const reviewer = { id: "shaghayegh", name: "Shaghayegh", title: "Reviewer" };
const kaveh = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };

/** One finding a review round records. */
interface Finding { priority: FindingPriority; inline?: boolean; type?: string }
const P1: Finding = { priority: "P1" };
const P2: Finding = { priority: "P2" };
const P3: Finding = { priority: "P3" };
const inline = (finding: Finding): Finding => ({ ...finding, inline: true });

interface ListedFinding { id: string; state: string; priority?: string; blocking?: boolean; source: string }

const deps = (w: DeliveryWorld) => ({
  store: w.store, config: w.config, items: {} as never,
  repository: { id: "conveyor", address: "owner/conveyor", folder: `${w.root}/repos/conveyor`, baseBranch: "main" },
  issueId: "issue", sourceGuidance: "", git: cliGit, workspaces: {} as never, codeHost: w.host,
});

/** A tool call as an agent of `stage` makes it, through the real dispatcher; its output stays unknown until a caller checks the shape it needs. */
async function call(w: DeliveryWorld, name: string, input: unknown, stage: string, actor = stage === "review" ? reviewer : kaveh): Promise<unknown> {
  const run = w.store.listRunsForStage("issue", stage, "producer")[0];
  if (!run) throw new Error(`no ${stage} run`);
  return dispatchTool(
    { name, input, actor, grant: { runId: run.id, stageId: stage, issueScoped: true, actor, tasks: new Set([name]) } },
    { registry, deps: () => deps(w) as never, liveHeadSha: async () => (w.store.getCurrentPullRequest("issue") ? w.host.headSha : null), store: w.store },
  );
}

function objectOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} did not return an object: ${JSON.stringify(value)}`);
  return value as Record<string, unknown>;
}

/** change.comment: the id of the finding it recorded. */
async function comment(w: DeliveryWorld, input: unknown, stage: string): Promise<string> {
  const output = objectOf(await call(w, "change.comment", input, stage), "change.comment");
  if (typeof output.findingId !== "string") throw new Error(`change.comment recorded no finding: ${JSON.stringify(output)}`);
  return output.findingId;
}

/** change.listFindings: every finding with the fields the driver arranges later rounds from, each checked. */
async function listFindings(w: DeliveryWorld, stage: string): Promise<ListedFinding[]> {
  const output = objectOf(await call(w, "change.listFindings", {}, stage), "change.listFindings");
  if (!Array.isArray(output.findings)) throw new Error(`change.listFindings returned no findings: ${JSON.stringify(output)}`);
  return output.findings.map((entry) => {
    const finding = objectOf(entry, "a listed finding");
    if (typeof finding.id !== "string" || typeof finding.state !== "string" || typeof finding.source !== "string") throw new Error(`a listed finding has an unexpected shape: ${JSON.stringify(finding)}`);
    // A finding recorded outside review, imported or stored before priorities existed has none.
    if (finding.priority !== undefined && finding.priority !== null && typeof finding.priority !== "string") throw new Error(`a listed finding has a bad priority: ${JSON.stringify(finding)}`);
    if (finding.blocking !== undefined && typeof finding.blocking !== "boolean") throw new Error(`a listed finding has a bad blocking mark: ${JSON.stringify(finding)}`);
    return { id: finding.id, state: finding.state, source: finding.source, ...(typeof finding.priority === "string" ? { priority: finding.priority } : {}), ...(finding.blocking === undefined ? {} : { blocking: finding.blocking }) };
  });
}

interface Scenario {
  /** What each review round records, round by round; a round beyond the list records nothing. */
  rounds: Finding[][];
  settings?: Record<string, unknown>;
  /** Which open findings the implementer closes after a return. Default: the ones that blocked. */
  resolve?: (finding: ListedFinding) => boolean;
  reviewApproves?: boolean;
  onReview?: (event: HookEvent, recorded: string[]) => void | Promise<void>;
  onExecute?: (event: HookEvent) => void | Promise<void>;
  /** The finding lists the implementer read at the start of each of its runs after the first. */
  seen?: ListedFinding[][];
  failReviewAttempts?: number;
  /** Runs in an implementation run after a return, just before it lists the findings. */
  beforeList?: (event: HookEvent) => void | Promise<void>;
}

/** A line a re-review may anchor on: the file the latest implementation run pushed (a later review only covers what changed since the last one). */
const inlinePath = (w: DeliveryWorld): string => {
  const runs = w.agentRuns.filter((stage) => stage === "implementation").length;
  return runs >= 2 ? `fix-${runs}.txt` : "feature.txt";
};

const POLICY = (policy: { earlyRounds?: number; blockEarly?: string[]; blockLater?: string[] }) => ({ maxReturns: 10, reviewPriorities: policy });

async function start(scenario: Scenario): Promise<DeliveryWorld> {
  const recorded: string[] = [];
  let w!: DeliveryWorld;
  world = await deliveryWorld({
    pushOnReturn: true,
    ...(scenario.reviewApproves === undefined ? {} : { reviewApproves: scenario.reviewApproves }),
    settings: { maxReturns: 10, ...scenario.settings },
    onExecute: scenario.onExecute ? async (event) => scenario.onExecute!(event) : undefined as never,
    onAgent: async (event) => {
      if (event.stage === "review") {
        if ((scenario.failReviewAttempts ?? 0) >= event.count) throw new Error("runner crashed");
        for (const [index, finding] of (scenario.rounds[event.count - 1] ?? []).entries()) {
          recorded.push(await comment(w, {
            body: `Round ${event.count} finding ${index + 1}`, headSha: w.host.headSha, type: finding.type ?? "bug", priority: finding.priority,
            ...(finding.inline ? { path: inlinePath(w), line: 1 } : {}),
          }, "review"));
        }
        await scenario.onReview?.(event, recorded);
      }
      if (event.stage === "implementation" && event.count >= 2) {
        await scenario.beforeList?.(event);
        const listed = await listFindings(w, "implementation");
        scenario.seen?.push(listed);
        for (const finding of listed.filter((entry) => entry.state === "open")) {
          if (!(scenario.resolve ?? ((entry) => entry.blocking === true))(finding)) continue;
          await call(w, "change.resolveFinding", { findingId: finding.id, verdict: "fixed", comment: "Fixed" }, "implementation");
        }
      }
    },
  });
  w = world;
  return w;
}

/** The stage the item went to after each review, in order: `implementation` (returned) or `merge` (advanced). */
const outcomes = (w: DeliveryWorld): string[] => w.executed.flatMap((stage, index) => stage === "review" ? [w.executed[index + 1] ?? "pending"] : []);
const reviews = (w: DeliveryWorld) => w.executed.filter((stage) => stage === "review").length;
/** Drives until review `n` has an outcome (the stage after it has run once). */
const driveReviews = (w: DeliveryWorld, n: number) => w.drive(300, () => outcomes(w).filter((outcome) => outcome !== "pending").length >= n);
const findingsOf = (w: DeliveryWorld) => w.store.findings().list("issue");
const open = (w: DeliveryWorld) => findingsOf(w).filter((finding) => finding.state === "open");
const rounds = (count: number, finding: Finding = P1): Finding[][] => Array.from({ length: count }, () => [finding]);
const IMPLEMENT = "implementation";
const openOf = (listed: ListedFinding[]) => listed.filter((finding) => finding.state === "open");

const humanArtifact = (over: Partial<ReviewArtifact> = {}): ReviewArtifact => ({
  providerKey: "thread:T1", author: "maintainer", trusted: true, body: "Please rename", url: "https://example.test/thread/h1", path: "feature.txt", line: 1, resolved: false, ...over,
});
const humanThread = () => ({
  providerKey: "thread:H1", author: "maintainer", url: "https://example.test/thread/h1", counted: true, resolved: false,
  comments: [{ counted: true, own: false }],
});

describe("review rounds and the priority policy through a whole delivery", () => {
  test("AC-15.1: the first review that decides is round 1: with an early window of one round, a lone P2 blocks in it and not after it", async () => {
    const w = await start({ rounds: [[P2], [P2]], settings: POLICY({ earlyRounds: 1 }) });
    await driveReviews(w, 2);
    expect(outcomes(w)).toEqual([IMPLEMENT, "merge"]);
    expect(open(w).map((finding) => finding.priority)).toEqual(["P2"]);
  });

  test("AC-16.1: each decision advances the round by one: rounds 1-3 block a lone P2 and round 4 does not", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P2]] });
    await driveReviews(w, 4);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT, "merge"]);
    expect(w.agentRuns.filter((stage) => stage === "review" || stage === IMPLEMENT)).toEqual(
      ["implementation", "review", "implementation", "review", "implementation", "review", "implementation", "review"]);
    expect(open(w).map((finding) => finding.priority)).toEqual(["P2"]);
  });

  test("AC-16.2: a review that passed also counts as a round: the re-review after a later return is round 2", async () => {
    const w = await start({
      rounds: [[], [P2]], settings: POLICY({ earlyRounds: 1 }),
      onExecute: async (event) => {
        // The merge stage finds an unresolved counted thread by a person and returns; the person's thread is settled before the re-review.
        if (event.stage === "merge" && event.count === 1) event.host.extraThreads.push(humanThread());
        if (event.stage === IMPLEMENT && event.count >= 2) event.host.extraThreads.length = 0;
      },
    });
    await driveReviews(w, 2);
    expect(outcomes(w)).toEqual(["merge", "merge"]);
    // The merge returned the item to implementation between the two reviews.
    expect(w.executed.slice(w.executed.indexOf("review"), w.executed.lastIndexOf("review"))).toContain(IMPLEMENT);
    expect(w.host.merges).toHaveLength(1);
    expect(open(w).map((finding) => finding.priority)).toEqual(["P2"]);
  });

  test("AC-17.1: reviews interrupted before the finding gate decides do not consume a round", async () => {
    // The harness crashes in the first three review attempts; Conveyor's own infrastructure retry runs the review again each time.
    const w = await start({
      rounds: [[], [], [], [P2]], failReviewAttempts: 3,
      settings: { retries: { infrastructureAttempts: 5, usageLimitAttempts: 5, minBackoff: "1ms", maxBackoff: "2ms" } },
    });
    const warnings = new Set<string>();
    while (w.store.reviewRounds().decided("issue") < 1) {
      const state = w.store.getStageState("issue")!;
      if (state.status === "error") {
        // Conveyor's retry timer marks the stage ready again after its backoff; nothing here does.
        warnings.add(w.store.getIssue("issue")!.warning ?? "");
        await waitUntil(() => w.store.getStageState("issue")!.status !== "error");
        continue;
      }
      await w.drive(1).catch(() => {});
    }
    // Three interruptions were met and announced on the item; no review had decided before the fourth.
    expect([...warnings].filter((warning) => warning.includes("runner crashed"))).not.toHaveLength(0);
    expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(4);
    // The fourth attempt is the first decision, so it is round 1: the lone P2 blocks and the item goes back to implementation.
    expect(w.store.reviewRounds().decided("issue")).toBe(1);
    expect(w.store.reviewRounds().latest("issue")!.round).toBe(1);
    await w.drive(300, () => w.store.getStageState("issue")!.stageId === IMPLEMENT);
    expect(w.store.getStageState("issue")!.stageId).toBe(IMPLEMENT);
    expect(w.host.merges).toHaveLength(0);
    expect(findingsOf(w).map((finding) => finding.priority)).toEqual(["P2"]);
  });

  test("AC-17.2: a review that returns before the findings gate is not a decision either", async () => {
    const w = await start({
      // The agent only runs once the earlier actions pass: it first runs in the fourth review.
      rounds: [[P2]],
      onExecute: async (event) => { event.host.filesMissing = event.stage === "review" && event.count <= 3; },
    });
    await driveReviews(w, 4);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT, IMPLEMENT]);
    expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(1);
    expect(findingsOf(w).map((finding) => finding.priority)).toEqual(["P2"]);
  });

  test("AC-18.1: a service restart between rounds keeps the round number", async () => {
    const w = await start({ rounds: [[P1], [P1], [P2], [P2]] });
    await driveReviews(w, 2);
    await w.restart();
    await driveReviews(w, 3);
    expect(outcomes(w).slice(0, 3)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT]);
    await w.restart();
    await driveReviews(w, 4);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT, "merge"]);
    expect(w.store.reviewRounds().decided("issue")).toBe(4);
  });

  test("AC-19.1: an unresolved P1 alone returns the item in every round, rounds 4 and 5 included", async () => {
    const w = await start({ rounds: rounds(5) });
    await driveReviews(w, 5);
    expect(outcomes(w)).toEqual(rounds(5).map(() => IMPLEMENT));
    expect(w.host.merges).toHaveLength(0);
  });

  test("AC-20.1: a lone P2 blocks in round 1 and the gate's message names it", async () => {
    const w = await start({ rounds: [[P2]] });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual([IMPLEMENT]);
    const [finding] = findingsOf(w);
    expect(finding!.priority).toBe("P2");
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.map((entry) => entry.message).join("\n");
    expect(sent).toContain(finding!.id);
    expect(w.executed).not.toContain("merge");
  });

  test("AC-21.1: a lone P2 blocks in round 2", async () => {
    const w = await start({ rounds: [[P1], [P2]] });
    await driveReviews(w, 2);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT]);
  });

  test("AC-22.1: a lone P2 still blocks in round 3, the last early round", async () => {
    const w = await start({ rounds: [[P1], [P1], [P2]] });
    await driveReviews(w, 3);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT]);
  });

  test("AC-23.1: a lone P2 no longer blocks from round 4, and stays open", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P2]] });
    await driveReviews(w, 4);
    expect(outcomes(w).at(-1)).toBe("merge");
    expect(open(w).map((finding) => [finding.priority, finding.state])).toEqual([["P2", "open"]]);
  });

  test("AC-23.2: a lone P2 stays advisory in later rounds too", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P1], [P2]] });
    await driveReviews(w, 5);
    expect(outcomes(w).at(-1)).toBe("merge");
    expect(open(w)).toHaveLength(1);
  });

  test("AC-24.1: a lone P3 never blocks, even in round 1", async () => {
    const w = await start({ rounds: [[P3]] });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual(["merge"]);
    expect(open(w).map((finding) => finding.priority)).toEqual(["P3"]);
  });

  test("AC-24.2: a lone P3 does not block in a later round either", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P3]] });
    await driveReviews(w, 4);
    expect(outcomes(w).at(-1)).toBe("merge");
  });

  test("AC-25.1: a configured early window of one round narrows when P2 blocks", async () => {
    const w = await start({ rounds: [[P1], [P2]], settings: POLICY({ earlyRounds: 1 }) });
    await driveReviews(w, 2);
    expect(outcomes(w)).toEqual([IMPLEMENT, "merge"]);
    expect(open(w).map((finding) => finding.priority)).toEqual(["P2"]);
  });

  test("AC-25.2: the same configuration still blocks a lone P2 in round 1", async () => {
    const w = await start({ rounds: [[P2]], settings: POLICY({ earlyRounds: 1 }) });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual([IMPLEMENT]);
  });

  test("AC-26.1: adding P3 to the early blocking set makes a lone P3 block in an early round", async () => {
    const w = await start({ rounds: [[P3]], settings: POLICY({ blockEarly: ["P1", "P2", "P3"] }) });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual([IMPLEMENT]);
  });

  test("AC-26.2: the early-set change does not leak into later rounds", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P3]], settings: POLICY({ blockEarly: ["P1", "P2", "P3"] }) });
    await driveReviews(w, 4);
    expect(outcomes(w).at(-1)).toBe("merge");
  });

  test("AC-27.1: adding P2 to the later blocking set makes a lone P2 block after the early window", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P2]], settings: POLICY({ blockLater: ["P1", "P2"] }) });
    await driveReviews(w, 4);
    expect(outcomes(w).at(-1)).toBe(IMPLEMENT);
  });

  test("AC-27.2: P3 stays advisory under that configuration", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P3]], settings: POLICY({ blockLater: ["P1", "P2"] }) });
    await driveReviews(w, 4);
    expect(outcomes(w).at(-1)).toBe("merge");
  });

  test("AC-28.1: P1 blocks even when a custom policy lists no P1, inside and after the early window", async () => {
    const w = await start({ rounds: rounds(3), settings: POLICY({ earlyRounds: 2, blockEarly: ["P2"], blockLater: ["P3"] }) });
    await driveReviews(w, 3);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT]);
  });

  test("AC-28.2: P1 blocks under empty blocking sets and a zero-round window, where P2 and P3 do not", async () => {
    const policy = POLICY({ earlyRounds: 0, blockEarly: [], blockLater: [] });
    const p1 = await start({ rounds: [[P1]], settings: policy });
    await driveReviews(p1, 1);
    expect(outcomes(p1)).toEqual([IMPLEMENT]);
    await p1.close();
    for (const advisory of [P2, P3]) {
      const w = await start({ rounds: [[advisory]], settings: policy });
      await driveReviews(w, 1);
      expect(outcomes(w)).toEqual(["merge"]);
      await w.close();
    }
  });

  test("AC-32.2: an open finding without a priority blocks in every round and under the empty policy", async () => {
    const stored = (w: DeliveryWorld) => w.store.findings().create({ issueId: "issue", runId: null, author: "reviewer", headSha: "old", body: "Stored before priorities" });
    const w = await start({
      rounds: [], resolve: () => false,
      onExecute: async (event) => { if (event.stage === "review" && event.count === 1) stored(w); },
    });
    await driveReviews(w, 4);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT, IMPLEMENT]);
    await w.close();
    const empty = await start({
      rounds: [], resolve: () => false, settings: POLICY({ earlyRounds: 0, blockEarly: [], blockLater: [] }),
      onExecute: async (event) => { if (event.stage === "review" && event.count === 1) stored(empty); },
    });
    await driveReviews(empty, 1);
    expect(outcomes(empty)).toEqual([IMPLEMENT]);
  });

  test("AC-33.1: an open finding imported from a trusted person blocks regardless of round", async () => {
    const w = await start({
      rounds: [[P1], [P1], [P1]], resolve: (finding) => finding.source === "agent" && finding.blocking === true,
      onExecute: async (event) => { if (event.stage === "review" && event.count === 4) event.host.artifacts = [humanArtifact()]; },
    });
    await driveReviews(w, 4);
    expect(outcomes(w)).toEqual([IMPLEMENT, IMPLEMENT, IMPLEMENT, IMPLEMENT]);
    expect(open(w).map((finding) => [finding.source, finding.priority])).toEqual([["human", null]]);
  });

  test("AC-33.2: the policy settings do not change that", async () => {
    const w = await start({
      rounds: [], settings: POLICY({ earlyRounds: 0, blockEarly: [], blockLater: [] }),
      onExecute: async (event) => { if (event.stage === "review") event.host.artifacts = [humanArtifact()]; },
    });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual([IMPLEMENT]);
  });

  test("AC-34.1: a counted review-bot finding blocks regardless of round and policy", async () => {
    const bot = humanArtifact({ providerKey: "thread:B1", author: "chatgpt-codex-connector", body: "Bot says rename" });
    const late = await start({
      rounds: [[P1], [P1], [P1]],
      onExecute: async (event) => { if (event.stage === "review" && event.count === 4) event.host.artifacts = [bot]; },
    });
    await driveReviews(late, 4);
    expect(outcomes(late).at(-1)).toBe(IMPLEMENT);
    expect(open(late).map((finding) => finding.author)).toContain("chatgpt-codex-connector");
    await late.close();
    const early = await start({
      rounds: [], settings: POLICY({ earlyRounds: 0, blockEarly: [], blockLater: [] }),
      onExecute: async (event) => { if (event.stage === "review") event.host.artifacts = [bot]; },
    });
    await driveReviews(early, 1);
    expect(outcomes(early)).toEqual([IMPLEMENT]);
  });

  test("AC-34.2: a bot artifact the existing trust rules skip still does not block", async () => {
    const w = await start({
      rounds: [],
      onExecute: async (event) => { if (event.stage === "review") event.host.artifacts = [humanArtifact({ providerKey: "thread:B1", author: "chatgpt-codex-connector", trusted: false })]; },
    });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual(["merge"]);
    expect(findingsOf(w)).toHaveLength(0);
  });

  test("AC-47.1: an unapproved non-manual criterion still stops review when every open finding is advisory", async () => {
    const w = await start({ rounds: [[P3]], reviewApproves: false });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual([IMPLEMENT]);
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.map((entry) => entry.message).join("\n");
    expect(sent).toContain("works");
    expect(open(w).map((finding) => finding.priority)).toEqual(["P3"]);
  });

  test("AC-47.2: with the criterion approved the same advisory-only review advances", async () => {
    const w = await start({ rounds: [[P3]] });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual(["merge"]);
  });
});

describe("advisory findings and the review thread gate", () => {
  test("AC-35.1: an advisory Conveyor finding as the only unresolved inline thread does not stop review", async () => {
    const w = await start({ rounds: [[inline(P3)]] });
    await w.drive(300, () => w.host.projected.length > 0 && w.executed.includes("merge"));
    expect(outcomes(w)).toEqual(["merge"]);
    expect(open(w)).toHaveLength(1);
  });

  test("AC-35.2: the thread gate still blocks on a Conveyor finding's thread that is not an open advisory finding's, and on a human thread", async () => {
    // The finding is closed in Conveyor but its thread was left open on the host: only the thread gate can stop the review.
    const blocking = await start({
      rounds: [[inline(P1)]], resolve: () => false,
      onReview: async (_event, recorded) => { blocking.store.findings().resolve("issue", recorded[0]!, "reviewer"); },
    });
    await driveReviews(blocking, 1);
    expect(outcomes(blocking)).toEqual([IMPLEMENT]);
    expect(blocking.store.reviewRounds().latest("issue")!.blockers).toEqual([]);
    const stopped = dashboardViews(blocking.service).issueConversation("issue")!.messages.map((entry) => entry.message).join("\n");
    expect(stopped).toContain("review thread");
    expect(stopped).toContain("https://example.test/thread/1");
    await blocking.close();
    const human = await start({
      rounds: [[inline(P3)]], resolve: () => false,
      onExecute: async (event) => { if (event.stage === "review") event.host.extraThreads = [humanThread()]; },
    });
    await driveReviews(human, 1);
    expect(outcomes(human)).toEqual([IMPLEMENT]);
    const sent = dashboardViews(human.service).issueConversation("issue")!.messages.map((entry) => entry.message).join("\n");
    expect(sent).toContain("https://example.test/thread/h1");
    expect(sent).toContain("maintainer");
  });

  test("AC-36.1: the merge-stage thread recheck passes with only an advisory Conveyor thread unresolved", async () => {
    const w = await start({ rounds: [[inline(P3)]] });
    // The host fails every projection, so the advisory thread is still unresolved at the merge-stage recheck.
    w.host.advisoryFailures = 1000;
    await w.drive(300, () => w.host.merges.length > 0);
    expect(w.host.merges).toHaveLength(1);
    expect(w.host.findingThreads.get(open(w)[0]!.id)!.resolved).toBe(false);
    expect(outcomes(w)).toEqual(["merge"]);
  });

  test("AC-36.2: the same recheck at merge still fails for an unresolved human thread", async () => {
    const w = await start({
      rounds: [[inline(P3)]],
      onExecute: async (event) => { if (event.stage === "merge" && event.count === 1) event.host.extraThreads = [humanThread()]; },
    });
    w.host.advisoryFailures = 1000;
    await w.drive(300, () => w.executed.includes("merge") && w.executed.at(-1) === IMPLEMENT);
    expect(w.host.merges).toHaveLength(0);
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.map((entry) => entry.message).join("\n");
    expect(sent).toContain("https://example.test/thread/h1");
  });

  test("AC-37.1: a new unanswered counted comment on an advisory finding's resolved thread blocks again", async () => {
    const w = await start({ rounds: [[inline(P3)]] });
    // A maintainer replies on the thread right after Conveyor resolved it.
    const advance = w.host.projectAdvisoryFinding.bind(w.host);
    w.host.projectAdvisoryFinding = async (input) => { await advance(input); w.host.commentOnFindingThread(input.findingId, { counted: true, own: false }); };
    await w.drive(300, () => w.executed.includes("merge") && w.executed.at(-1) === IMPLEMENT);
    expect(w.host.merges).toHaveLength(0);
    expect(open(w).map((finding) => finding.priority)).toEqual(["P3"]);
  });

  test("AC-37.2: the same reply on a still-unresolved advisory thread blocks the review gate", async () => {
    const w = await start({
      rounds: [[inline(P3)]], resolve: () => false,
      onReview: async (_event, recorded) => { w.host.commentOnFindingThread(recorded[0]!, { counted: true, own: false }); },
    });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual([IMPLEMENT]);
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.map((entry) => entry.message).join("\n");
    expect(sent).toContain("https://example.test/thread/1");
  });

  test("AC-37.3: an uncounted reply, or Conveyor's own answer, does not reopen it", async () => {
    for (const comment of [{ counted: false, own: false }, { counted: true, own: true }]) {
      const w = await start({ rounds: [[inline(P3)]] });
      const advance = w.host.projectAdvisoryFinding.bind(w.host);
      w.host.projectAdvisoryFinding = async (input) => { await advance(input); w.host.commentOnFindingThread(input.findingId, comment); };
      await w.drive(300, () => w.host.merges.length > 0);
      expect(w.host.merges).toHaveLength(1);
      await w.close();
    }
  });

  test("AC-45.3: on advance Conveyor shows each open advisory finding as not fixed exactly once, and none for a resolved one", async () => {
    const w = await start({ rounds: [[inline(P1)], [inline(P3), inline(P2)]], settings: POLICY({ earlyRounds: 1 }) });
    await w.drive(300, () => w.host.merges.length > 0);
    const advisory = open(w);
    expect(advisory.map((finding) => finding.priority).sort()).toEqual(["P2", "P3"]);
    expect(w.host.advisory.map((entry) => entry.findingId).sort()).toEqual(advisory.map((finding) => finding.id).sort());
    // A second run of the same act, as a replay of the exit would be, repeats nothing.
    await runTask(registry.require("change.projectAdvisoryFindings"), {
      config: {}, deps: deps(w) as never, issueId: "issue", context: {}, instance: { id: "advisoryFindings", stage: "merge", idempotencyKey: "k", resumed: true },
    } as never);
    expect(w.host.advisory).toHaveLength(2);
    for (const finding of advisory) expect(w.store.getSourceMutationByKey(`finding-advisory:${finding.id}`)).toMatchObject({ status: "succeeded" });
  });

  test("AC-45.4: a failing advisory projection does not strand the item and is retried until it succeeds", async () => {
    const w = await start({ rounds: [[inline(P3)]] });
    // Two transient failures: the review exit's attempt and the merge stage's retry both meet the outage.
    w.host.advisoryFailures = 2;
    await w.drive(300, () => w.host.advisoryAttempts >= 1);
    const finding = open(w)[0]!;
    expect(w.store.getSourceMutationByKey(`finding-advisory:${finding.id}`)).toMatchObject({ status: "failed" });
    expect(w.host.advisory).toHaveLength(0);
    await w.drive(300, () => w.host.merges.length > 0);
    expect(w.host.advisoryAttempts).toBe(3);
    expect(w.host.advisoryFailures).toBe(0);
    expect(w.host.advisory).toHaveLength(1);
    expect(w.store.getSourceMutationByKey(`finding-advisory:${finding.id}`)).toMatchObject({ status: "succeeded" });
    expect(outcomes(w)).toEqual(["merge"]);
  });

  test("AC-45.5: a finding whose code host comment was never created gets it, and is then shown as not fixed", async () => {
    const w = await start({ rounds: [[inline(P3)]] });
    w.host.createFailures = 1;
    await w.drive(300, () => w.host.merges.length > 0);
    const [finding] = open(w);
    expect(w.host.projected.map((entry) => entry.findingId)).toEqual([finding!.id]);
    expect(w.host.advisory.map((entry) => entry.findingId)).toEqual([finding!.id]);
    expect(w.store.getSourceMutationByKey(`finding-advisory:${finding!.id}`)).toMatchObject({ status: "succeeded" });
  });

  test("AC-45.6: the advisory findings are shown as not fixed as soon as review advances, before the merge stage runs", async () => {
    const w = await start({ rounds: [[inline(P3)]] });
    await w.drive(300, () => w.host.advisory.length > 0);
    expect(w.host.advisory).toHaveLength(1);
    expect(w.executed).not.toContain("merge");
    expect(w.store.getStageState("issue")!.stageId).toBe("merge");
  });

  test("AC-37.4: a counted reply that arrives before the projection is not answered or settled by it, and still blocks the merge", async () => {
    const w = await start({
      rounds: [[inline(P3)]],
      // The review exit's projection meets an outage; a maintainer replies before the merge stage retries it.
      onExecute: async (event) => { if (event.stage === "merge" && event.count === 1) event.host.commentOnFindingThread(open(w)[0]!.id, { counted: true, own: false }); },
    });
    w.host.advisoryFailures = 1;
    await w.drive(300, () => w.executed.includes("merge") && w.executed.at(-1) === IMPLEMENT);
    expect(w.host.merges).toHaveLength(0);
    expect(w.host.advisory).toHaveLength(0);
    expect(w.host.findingThreads.get(open(w)[0]!.id)!.resolved).toBe(false);
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.map((entry) => entry.message).join("\n");
    expect(sent).toContain("https://example.test/thread/1");
  });

  test("AC-36.3: the merge recheck judges the thread by the round that decided, not the next round, when the projection is down", async () => {
    // P3 is advisory in round 1 and would block from round 2 on.
    const w = await start({ rounds: [[inline(P3)]], settings: POLICY({ earlyRounds: 1, blockLater: ["P1", "P3"] }) });
    w.host.advisoryFailures = 1000;
    await w.drive(300, () => w.host.merges.length > 0);
    expect(w.host.merges).toHaveLength(1);
    expect(w.host.findingThreads.get(open(w)[0]!.id)!.resolved).toBe(false);
    expect(outcomes(w)).toEqual(["merge"]);
  });

  test("AC-46.3: on advance the thread is resolved on the host while the finding stays open", async () => {
    const w = await start({ rounds: [[inline(P3)]] });
    await w.drive(300, () => w.host.merges.length > 0);
    const [finding] = open(w);
    expect(w.host.resolvedThreads).toEqual([finding!.id]);
    expect(finding!.state).toBe("open");
    expect(w.store.findings().events(finding!.id).map((event) => event.kind)).not.toContain("resolved");
  });
});

describe("what the dashboard shows after review advanced", () => {
  test("AC-42.1: an advisory finding is still listed on the Journey, open and marked advisory, and the finding that blocked is resolved", async () => {
    const w = await start({ rounds: [[P1], [P3]] });
    await driveReviews(w, 2);
    expect(outcomes(w)).toEqual([IMPLEMENT, "merge"]);
    const entries = dashboardViews(w.service).issueJourney("issue")!.findings;
    expect(entries.map((entry) => [entry.priority, entry.state, entry.advisory])).toEqual([["P1", "resolved", undefined], ["P3", "open", true]]);
  });
});

describe("what the implementer sees after a return", () => {
  test("AC-38.2: the implementation run reads each finding's priority", async () => {
    const seen: ListedFinding[][] = [];
    const w = await start({ rounds: [[P1, P3]], seen });
    await driveReviews(w, 1);
    expect(openOf(seen.at(-1)!).map((finding) => finding.priority).sort()).toEqual(["P1", "P3"]);
  });

  test("AC-39.1: after a return only the findings that blocked that round are marked, in round 4 only the P1", async () => {
    const seen: ListedFinding[][] = [];
    const w = await start({ rounds: [[P1], [P1], [P1], [P1, P2, P3]], seen });
    await driveReviews(w, 4);
    expect(openOf(seen.at(-1)!).map((finding) => [finding.priority, finding.blocking])).toEqual([["P1", true], ["P2", false], ["P3", false]]);
  });

  test("AC-39.2: in an early round the P2 is marked too, so the mark follows the policy and the round", async () => {
    const seen: ListedFinding[][] = [];
    const w = await start({ rounds: [[P2, P3]], seen, resolve: () => false });
    await driveReviews(w, 1);
    expect(openOf(seen.at(-1)!).map((finding) => [finding.priority, finding.blocking])).toEqual([["P2", true], ["P3", false]]);
  });

  test("AC-39.3: an imported finding without a priority is marked as blocking", async () => {
    const seen: ListedFinding[][] = [];
    const w = await start({
      rounds: [], seen, resolve: () => false,
      onExecute: async (event) => { if (event.stage === "review") event.host.artifacts = [humanArtifact()]; },
    });
    await driveReviews(w, 1);
    expect(openOf(seen.at(-1)!).map((finding) => [finding.source, finding.blocking])).toEqual([["human", true]]);
  });

  test("AC-39.4: a finding that blocked the decision, or that the policy makes block in that round (no priority, raised to P1), is marked as blocking", async () => {
    const seen: ListedFinding[][] = [];
    const w = await start({
      rounds: [[P1], [P1], [P1], [P1, P3]], seen,
      beforeList: async (event) => {
        if (event.count !== 5) return;
        // After the return of round 4: the P3 is reclassified as security (so P1) and a new finding without a priority arrives.
        const p3 = open(w).find((finding) => finding.priority === "P3")!;
        w.store.findings().reclassify("issue", p3.id, "security", "human:operator");
        w.store.findings().create({ issueId: "issue", runId: null, author: "reviewer", headSha: "old", body: "Arrived after the decision" });
      },
    });
    await driveReviews(w, 4);
    const listed = openOf(seen.at(-1)!);
    expect(listed.map((finding) => [finding.priority ?? "none", finding.blocking])).toEqual([["P1", true], ["P1", true], ["none", true]]);
  });
});
