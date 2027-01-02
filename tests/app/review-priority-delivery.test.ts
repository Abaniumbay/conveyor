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

  test("AC-23.1: a lone P2 no longer blocks from round 4, and is closed as won't fix", async () => {
    const w = await start({ rounds: [[P1], [P1], [P1], [P2]] });
    await driveReviews(w, 4);
    expect(outcomes(w).at(-1)).toBe("merge");
    expect(open(w)).toEqual([]);
    expect(findingsOf(w).filter((finding) => finding.priority === "P2").map((finding) => finding.state)).toEqual(["wontfix"]);
  });

  test("AC-24.1: a lone P3 never blocks, even in round 1", async () => {
    const w = await start({ rounds: [[P3]] });
    await driveReviews(w, 1);
    expect(outcomes(w)).toEqual(["merge"]);
    expect(open(w)).toEqual([]);
    expect(findingsOf(w).map((finding) => [finding.priority, finding.state])).toEqual([["P3", "wontfix"]]);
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
});

describe("advisory findings and the review thread gate", () => {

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

  test("AC-1.1: on advance Conveyor closes each advisory finding as won't fix exactly once, and leaves a fixed one as it is", async () => {
    const w = await start({ rounds: [[inline(P1)], [inline(P3), inline(P2)]], settings: POLICY({ earlyRounds: 1 }) });
    await w.drive(300, () => w.host.merges.length > 0);
    const advisory = findingsOf(w).filter((finding) => finding.state === "wontfix");
    expect(open(w)).toEqual([]);
    expect(advisory.map((finding) => [finding.priority, finding.state]).sort()).toEqual([["P2", "wontfix"], ["P3", "wontfix"]]);
    expect(findingsOf(w).filter((finding) => finding.priority === "P1").map((finding) => finding.state)).toEqual(["resolved"]);
    expect(w.host.advisory.map((entry) => entry.findingId).sort()).toEqual(advisory.map((finding) => finding.id).sort());
    // A second run of the same act, as a replay of the exit would be, repeats nothing.
    await runTask(registry.require("change.projectAdvisoryFindings"), {
      config: {}, deps: deps(w) as never, issueId: "issue", context: {}, instance: { id: "advisoryFindings", stage: "merge", idempotencyKey: "k", resumed: true },
    } as never);
    expect(w.host.advisory).toHaveLength(2);
    for (const finding of advisory) {
      expect(w.store.getSourceMutationByKey(`finding-advisory:${finding.id}`)).toMatchObject({ status: "succeeded" });
      expect(w.store.findings().events(finding.id).filter((event) => event.kind === "wontfix")).toHaveLength(1);
    }
  });
});

describe("what the implementer sees after a return", () => {

  test("AC-39.1: after a return only the findings that blocked that round are marked, in round 4 only the P1", async () => {
    const seen: ListedFinding[][] = [];
    const w = await start({ rounds: [[P1], [P1], [P1], [P1, P2, P3]], seen });
    await driveReviews(w, 4);
    expect(openOf(seen.at(-1)!).map((finding) => [finding.priority, finding.blocking])).toEqual([["P1", true], ["P2", false], ["P3", false]]);
  });
});
