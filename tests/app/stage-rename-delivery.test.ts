// A delivery whose stages are named by the user: what a stage does follows from what it is configured with, never from its id.
// Real executor, store, service, dispatcher and git; only the code host, CI and the harness are fakes.
import { afterEach, describe, expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";

import { buildFindingReport } from "../../src/app/finding-report";
import { loadConfig } from "../../src/config/load";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { dispatchTool } from "../../src/tasks/dispatch";
import { cliGit } from "../../src/workspace/git";
import { deliveryWorld, git, renamedStages, type DeliveryWorld, type HookEvent, type ReviewPlan } from "../support/delivery-world";

// A whole delivery per case can take several seconds on a shared host: the limit is a hang guard.
const test = (name: string, body: () => Promise<void>) => bunTest(name, body, 120_000);
const testEach = <T>(cases: readonly T[]) => (name: string, body: (value: T) => Promise<void>) => cases.forEach((value) => bunTest(`${name} (${JSON.stringify(value)})`, () => body(value), 120_000));

export const ALL_RENAMED: Record<string, string> = {
  refinement: "intake", "refinement-review": "breakdown-check", "work-breakdown": "split", planning: "test-design", implementation: "build",
  quality: "gate", review: "inspect", merge: "land", deploy: "ship", verify: "smoke", cleanup: "tidy",
};
const PACKAGED = Object.keys(ALL_RENAMED);
type StageEntry = { id: string; "exit-gate"?: Array<{ task: string; with?: Record<string, unknown>; onFail?: Record<string, unknown> }> };

const worlds: DeliveryWorld[] = [];
const open = async (options: Parameters<typeof deliveryWorld>[0] = {}) => { const w = await deliveryWorld(options); worlds.push(w); return w; };
afterEach(async () => { await Promise.all(worlds.splice(0).map((w) => w.close())); });

const SENT_BACK: ReviewPlan = { approve: false };
const CHANGES: ReviewPlan = { status: "changes-requested", finding: { path: "feature.txt", line: 1 } };

/** What Conveyor itself tells a review about its scope: the statement in the handover, not the instructions file that follows it. */
const scopeStatement = (prompt: string): string => JSON.parse(/"statement": ("(?:[^"\\]|\\.)*")/.exec(prompt)![1]!) as string;
const statements = (w: DeliveryWorld, stage: string) => w.prompts.filter((entry) => entry.stage === stage).map((entry) => scopeStatement(entry.prompt));
const rangeOf = (statement: string) => /from commit ([0-9a-f]{40}) to commit ([0-9a-f]{40})/.exec(statement)?.slice(1, 3) ?? null;
const baseline = (w: DeliveryWorld) => w.store.reviewBaselines().get("issue");
const baselineEvents = (w: DeliveryWorld) => (w.store.sqlite().query("SELECT COUNT(*) AS n FROM events WHERE type = 'review.baselineRecorded'").get() as { n: number }).n;

/** A world whose first review sends the item back and that records the head each review of `reviewStage` started at. */
async function twoReviews(reviewStage: string, options: Parameters<typeof deliveryWorld>[0] = {}) {
  const starts: string[] = [];
  const w = await open({
    pushOnReturn: true,
    review: ({ count }) => count === 1 ? SENT_BACK : undefined,
    ...options,
    onAgent: async (event) => { if (event.stage === reviewStage) starts.push(event.host.headSha); await options.onAgent?.(event); },
  });
  return { w, starts };
}

const kaveh = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };
const reviewer = { id: "shaghayegh", name: "Shaghayegh", title: "Reviewer" };

/** A tool call as the agent of `stage` makes it through the real dispatcher: its output, or the reason it was refused. */
async function call(w: DeliveryWorld, name: string, input: unknown, stage: string, actor = reviewer): Promise<{ output?: Output; error?: string }> {
  const run = w.store.listRunsForStage("issue", stage, "producer").find((entry) => entry.status === "running") ?? w.store.listRunsForStage("issue", stage, "producer")[0];
  if (!run) throw new Error(`no ${stage} run`);
  try {
    const output = await dispatchTool(
      { name, input, actor, grant: { runId: run.id, stageId: stage, issueScoped: true, actor, tasks: new Set([name]) } },
      {
        registry: createTaskRegistry(),
        deps: () => ({
          store: w.store, config: w.config, items: {} as never,
          repository: { id: "conveyor", address: "owner/conveyor", folder: `${w.root}/repos/conveyor`, baseBranch: "main" },
          issueId: "issue", sourceGuidance: "", git: cliGit, workspaces: {} as never, codeHost: w.host,
          delivery: () => w.host.getChangeDelivery({ address: "owner/conveyor", id: "github:owner/conveyor#pr-5" }),
        }) as never,
        liveHeadSha: async () => w.host.headSha,
        store: w.store,
      },
    );
    return { output: output as Output };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
const finding = (w: DeliveryWorld, extra: Record<string, unknown>) => ({ body: "A problem.", headSha: w.host.headSha, type: "bug", ...extra });

const eventCount = (w: DeliveryWorld) => (w.store.sqlite().query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
/** What a refused change.comment must leave as it was: the findings and the event log, where a started source mutation would show. */
const recorded = (w: DeliveryWorld) => ({ findings: JSON.stringify(w.store.findings().list("issue")), events: eventCount(w) });

/** The tool output a test reads: a plain record, or nothing. */
type Output = Record<string, unknown>;
type Scope = { kind: string; crossesRebase?: boolean; changedLines: Array<{ path: string }> };

/** Runs a world to the end and reads the item's final position. */
const finish = async (w: DeliveryWorld) => {
  await w.drive();
  const state = w.store.getStageState("issue")!;
  return { stage: state.stageId, state: state.status };
};

describe("AC-1: renaming a stage with its references keeps the behaviour its tasks select", () => {
  testEach(PACKAGED)("AC-1.1: renaming one stage compiles to the packaged plan modulo the id", async (id) => {
    const packaged = await open();
    const renamed = await open({ renameStages: { [id]: `renamed-${id}` } });
    // Each world has its own folder for its scripts; the renamed id maps back to the packaged one.
    const normal = (w: DeliveryWorld, from: string) => JSON.parse(JSON.stringify(w.config.plans[0]!.stages).replaceAll(w.root, "<root>").replaceAll(`"${from}"`, JSON.stringify(id)));
    expect(normal(renamed, `renamed-${id}`)).toEqual(normal(packaged, id));
  });

  testEach([["review", "inspect"], ["planning", "test-design"], ["refinement", "intake"], ["deploy", "ship"]] as const)("AC-1.2: a single rename keeps the delivery's behaviour", async ([packaged, renamed]) => {
    const reviewStage = packaged === "review" ? renamed : "review";
    const { w, starts } = await twoReviews(reviewStage, { renameStages: { [packaged]: renamed }, review: ({ count }) => count === 1 ? CHANGES : undefined });
    expect(await finish(w)).toEqual({ stage: "cleanup", state: "done" });
    expect(starts).toHaveLength(2);
    expect(baseline(w)).toBe(starts[1]!);
    expect(rangeOf(statements(w, reviewStage)[1]!)).toEqual([starts[0]!, starts[1]!]);
    expect(buildFindingReport(w.store, { config: w.config }).reviewRounds).toBe(2);
    expect(w.scriptRuns).toEqual(["deploy", "verify"]);
  });
});

describe("AC-2: an all-renamed delivery behaves as the packaged one", () => {
  test("AC-2.1: same terminal state, steps, scripts, merge and agent runs, and the review baseline moves", async () => {
    // Both worlds' first review requests changes with an open finding; the implementation pushes a new head and the second review approves.
    const { w: packaged } = await twoReviews("review", { review: ({ count }) => count === 1 ? CHANGES : undefined });
    const { w: renamed, starts } = await twoReviews("inspect", { renameStages: ALL_RENAMED, review: ({ count }) => count === 1 ? CHANGES : undefined });
    expect(await finish(packaged)).toEqual({ stage: "cleanup", state: "done" });
    expect(await finish(renamed)).toEqual({ stage: "tidy", state: "done" });
    expect(renamed.executed).toEqual(packaged.executed.map((id) => ALL_RENAMED[id]!));
    expect(renamed.scriptRuns).toEqual(packaged.scriptRuns);
    expect(renamed.scriptRuns).toEqual(["deploy", "verify"]);
    expect(renamed.host.merges).toHaveLength(1);
    expect(packaged.host.merges).toHaveLength(1);
    expect(renamed.agentRuns).toEqual(packaged.agentRuns.map((id) => ALL_RENAMED[id]!));
    expect(baseline(renamed)).toBe(starts[1]!);
    for (const w of [packaged, renamed]) {
      expect(w.store.findings().list("issue")).toEqual([expect.objectContaining({ priority: "P1", path: "feature.txt", state: "resolved" })]);
    }
  });

  /** The loader's verdict on the all-renamed stage list after `break` has put one reference back on an old id. */
  async function loadBroken(breakReference: (stages: StageEntry[]) => void): Promise<unknown> {
    const root = await mkdtemp(path.join(tmpdir(), "stage-rename-config-"));
    try {
      const folder = path.join(root, "repo");
      await mkdir(folder, { recursive: true });
      const packaged = parse(await Bun.file(path.join(import.meta.dir, "../../examples/config/stages.yaml")).text()) as StageEntry[];
      const stages = renamedStages(packaged, ALL_RENAMED);
      breakReference(stages);
      const example = parse(await Bun.file(path.join(import.meta.dir, "../../examples/local/repositories.example.yaml")).text()) as { repositories: Record<string, { overrides?: { stages?: Record<string, unknown> } }> };
      // The repository's overrides follow the renamed ids, so the one dangling reference is the only error.
      const service = example.repositories.service!;
      service.overrides = { ...service.overrides, stages: Object.fromEntries(Object.entries(service.overrides?.stages ?? {}).map(([id, value]) => [ALL_RENAMED[id] ?? id, value])) };
      const entrypoint = path.join(root, "conveyor.yaml");
      await writeFile(entrypoint, [
        stringify({
          settings: { database: path.join(root, "db.sqlite"), logs: path.join(root, "logs"), workspaces: path.join(root, "wt"), artifacts: path.join(root, "art"), image: { reference: "example.com/app:1" } },
          repositories: { conveyor: { ...service, address: "owner/conveyor", folder } },
          stages,
        }),
        ...["providers", "harnesses", "agents"].map((section) => `${section}: !include builtin:${section}.yaml`), "",
      ].join("\n"));
      return await loadConfig(entrypoint, undefined, { home: root }).then(() => "loaded", (error: Error) => error.message);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test("AC-2.2: a dependencies gate left on an old id is rejected by the loader, naming it", async () => {
    // `merge` is now `land`.
    const message = await loadBroken((stages) => {
      const gate = stages.find((stage) => stage.id === "intake")!["exit-gate"]!.find((task) => task.task === "item.dependenciesMet")!;
      gate.with = { ...gate.with, after: "merge" };
    });
    expect(message).toContain("after names unknown stage");
    expect(message).toContain("merge");
  });

  test("AC-1.1: a failure route left on an old id is rejected by the loader, naming it", async () => {
    const message = await loadBroken((stages) => {
      const gate = stages.find((stage) => stage.id === "inspect")!["exit-gate"]!.find((task) => task.onFail !== undefined && "return" in task.onFail)!;
      gate.onFail = { return: "implementation" };
    });
    expect(message).toContain('onFail.return names unknown stage "implementation"');
  });
});

describe("AC-3 to AC-7: the review baseline and the review's scope under any stage id", () => {
  testEach([{ renameStages: { review: "inspect" } }, { renameStages: ALL_RENAMED }])("AC-3.1: the first review is handed the whole change", async (options) => {
    const w = await open(options);
    await w.drive();
    const [first] = statements(w, "inspect");
    expect(first).toContain("Review the entire item change relative to the base branch main");
    expect(first).not.toContain("from commit");
    expect(first).not.toMatch(/previous review head/);
  });

  test("AC-3.2: a stage named review that is not configured for review gets no review scope", async () => {
    const w = await open({ renameStages: { review: "inspect", implementation: "review" } });
    await w.drive();
    const named = w.prompts.filter((entry) => entry.stage === "review");
    expect(named.length).toBeGreaterThan(0);
    for (const entry of named) expect(entry.prompt).not.toContain("Review the entire item change");
    expect(statements(w, "inspect")[0]).toContain("Review the entire item change");
  });

  test("AC-4.1: a review that completes done records the head it started at", async () => {
    const seen: string[] = [];
    const w = await open({ renameStages: ALL_RENAMED, onAgent: (event) => { if (event.stage === "inspect") seen.push(event.host.headSha); } });
    await w.drive(40, () => w.store.getStageState("issue")?.stageId === "land");
    expect(baseline(w)).toBe(seen[0]!);
    expect(baselineEvents(w)).toBe(1);
  });

  test("AC-5.1: a review that requests changes with an open finding records its head", async () => {
    const { w, starts } = await twoReviews("inspect", { renameStages: ALL_RENAMED, review: ({ count }) => count === 1 ? CHANGES : undefined, pushOnReturn: false });
    await w.drive(40, () => w.store.getStageState("issue")?.stageId === "build" && w.executed.includes("inspect"));
    expect(w.store.findings().listVisible("issue").filter((entry) => entry.state === "open")).toHaveLength(1);
    expect(baseline(w)).toBe(starts[0]!);
  });

  test("AC-5.2: the baseline is the head the review was given, not one pushed while it ran", async () => {
    const { w, starts } = await twoReviews("inspect", {
      renameStages: ALL_RENAMED, review: ({ count }) => count === 1 ? CHANGES : undefined, pushOnReturn: false,
      onAgent: async (event) => { if (event.stage === "inspect" && event.count === 1) await event.pushCommit("during-review"); },
    });
    await w.drive(40, () => w.store.getStageState("issue")?.stageId === "build" && w.executed.includes("inspect"));
    expect(baseline(w)).toBe(starts[0]!);
    expect(w.host.headSha).not.toBe(starts[0]!);
  });

  test("AC-6.1: a blocked review leaves the baseline at the previous completed review", async () => {
    const { w, starts } = await twoReviews("inspect", {
      renameStages: ALL_RENAMED, review: ({ count }) => count === 1 ? CHANGES : count === 2 ? { blocked: "cannot run" } : undefined,
    });
    await w.drive(40, () => w.store.getStageState("issue")?.status === "blocked");
    expect(w.store.getStageState("issue")).toMatchObject({ status: "blocked", stageId: "inspect" });
    expect(starts).toHaveLength(2);
    expect(baseline(w)).toBe(starts[0]!);
  });

  test("AC-6.2: with no earlier completed review a blocked review records no baseline", async () => {
    const w = await open({ renameStages: ALL_RENAMED, review: () => ({ blocked: "cannot run" }) });
    await w.drive(40, () => w.store.getStageState("issue")?.status === "blocked");
    expect(w.store.getStageState("issue")).toMatchObject({ status: "blocked", stageId: "inspect" });
    expect(baseline(w)).toBeNull();
    expect(baselineEvents(w)).toBe(0);
  });

  test("AC-7.1: a re-review is told the range from the previous review's head to the live head", async () => {
    const { w, starts } = await twoReviews("inspect", { renameStages: ALL_RENAMED });
    await w.drive();
    expect(starts).toHaveLength(2);
    expect(starts[1]).not.toBe(starts[0]);
    const second = statements(w, "inspect")[1]!;
    expect(rangeOf(second)).toEqual([starts[0]!, starts[1]!]);
    expect([...second.matchAll(/from commit/g)]).toHaveLength(1);
    expect(second.match(/\b[0-9a-f]{40}\b/g)).toEqual([starts[0]!, starts[1]!]);
  });

  test("AC-7.2: the range ends at the head live when the re-review starts, after several pushes", async () => {
    const pushed: string[] = [];
    const { w, starts } = await twoReviews("inspect", {
      renameStages: ALL_RENAMED, pushOnReturn: false,
      onExecute: async (event: HookEvent) => {
        if (event.stage === "inspect" && event.count === 2) { pushed.push(await event.pushCommit("b1")); pushed.push(await event.pushCommit("b2")); }
      },
    });
    await w.drive();
    expect(rangeOf(statements(w, "inspect")[1]!)).toEqual([starts[0]!, pushed[1]!]);
  });
});

describe("AC-8 to AC-13: change.get and change.comment in a review stage with another id", () => {
  /** The item at its second review (the first requested changes; the implementation pushed fix.txt), with `body` run inside that review. */
  async function inSecondReview(body: (w: DeliveryWorld) => Promise<void>, options: Parameters<typeof deliveryWorld>[0] = {}) {
    let w!: DeliveryWorld;
    const { w: world } = await twoReviews("inspect", {
      renameStages: ALL_RENAMED, review: ({ count }) => count === 1 ? CHANGES : undefined, ...options,
      onAgent: async (event) => { if (event.stage === "inspect" && event.count === 2) await body(w); },
    });
    w = world;
    await w.drive();
    return w;
  }

  test("AC-8.1: change.get after a rebase scopes to the item's own changed lines", async () => {
    let scope: Scope | undefined;
    let statement = "";
    const w = await inSecondReview(async (w) => { const r = await call(w, "change.get", {}, "inspect"); scope = r.output?.reviewScope as Scope; }, {
      onExecute: async (event: HookEvent) => {
        if (event.stage !== "inspect" || event.count !== 2) return;
        const world = worlds[0]!;
        const other = path.join(world.root, "other");
        await git(world.root, "clone", path.join(world.root, "origin.git"), other);
        await writeFile(path.join(other, "base-only.txt"), "news\n");
        await git(other, "add", ".");
        await git(other, "commit", "-m", "main moves");
        await git(other, "push", "origin", "HEAD:main");
        const workspace = world.store.getActiveWorkspace("issue")!;
        await git(workspace.path, "fetch", "origin");
        await git(workspace.path, "rebase", "origin/main");
        await git(workspace.path, "push", "--force", "origin", workspace.branch);
        event.host.headSha = await git(workspace.path, "rev-parse", "HEAD");
      },
    });
    statement = statements(w, "inspect")[1]!;
    expect(scope).toMatchObject({ kind: "range", crossesRebase: true });
    expect(scope!.changedLines.map((entry) => entry.path)).toContain("fix-2.txt");
    expect(scope!.changedLines.map((entry) => entry.path)).not.toContain("base-only.txt");
    expect(statement).toContain("crosses a rebase");
  });

  test("AC-9.1 and AC-9.2: a finding in the review stage needs a priority", async () => {
    const results: Array<{ output?: Output; error?: string }> = [];
    const w = await open({ renameStages: ALL_RENAMED, onAgent: async (event) => {
      if (event.stage !== "inspect") return;
      const before = recorded(worlds[0]!);
      results.push(await call(worlds[0]!, "change.comment", finding(worlds[0]!, { path: "feature.txt", line: 1 }), "inspect"));
      // A refusal records nothing: no finding, and no event, which a started source mutation would have emitted.
      expect(recorded(worlds[0]!)).toEqual(before);
      results.push(await call(worlds[0]!, "change.comment", finding(worlds[0]!, { path: "feature.txt", line: 1, priority: "P2" }), "inspect"));
    } });
    await w.drive(40, () => results.length === 2);
    expect(results[0]!.error).toContain("A review finding needs a priority");
    expect(results[0]!.error).toContain("P1, P2 or P3");
    expect(results[1]!.error).toBeUndefined();
    expect(w.store.findings().list("issue").map((entry) => entry.priority)).toEqual(["P2"]);
  });

  test("AC-10: a new line finding outside a re-review's range is refused, one inside is recorded", async () => {
    const results: Array<{ output?: Output; error?: string }> = [];
    let before = 0;
    await inSecondReview(async (w) => {
      before = w.store.findings().list("issue").length;
      const unchanged = recorded(w);
      results.push(await call(w, "change.comment", finding(w, { path: "feature.txt", line: 1, priority: "P2" }), "inspect"));
      expect(w.store.findings().list("issue")).toHaveLength(before);
      expect(recorded(w)).toEqual(unchanged);
      results.push(await call(w, "change.comment", finding(w, { path: "fix-2.txt", line: 1, priority: "P2" }), "inspect"));
    });
    expect(results[0]!.error).toContain("is outside the re-review scope");
    expect(results[0]!.error).toContain("Nothing was recorded");
    expect(results[1]!.error).toBeUndefined();
  });

  test("AC-10.2, AC-11.1 and AC-12.1: inside the range, security anywhere, and a change-level finding are recorded", async () => {
    let w!: DeliveryWorld;
    const added: Array<{ path: string | null; line: number | null; type: string; priority: string | null }> = [];
    w = await inSecondReview(async (world) => {
      const before = world.store.findings().list("issue").map((entry) => entry.id);
      const inside = await call(world, "change.comment", finding(world, { path: "fix-2.txt", line: 1, priority: "P2" }), "inspect");
      const security = await call(world, "change.comment", finding(world, { path: "feature.txt", line: 1, type: "security", priority: "P1" }), "inspect");
      const level = await call(world, "change.comment", finding(world, { priority: "P2" }), "inspect");
      expect([inside.error, security.error, level.error]).toEqual([undefined, undefined, undefined]);
      for (const entry of world.store.findings().list("issue")) if (!before.includes(entry.id)) added.push({ path: entry.path, line: entry.line, type: entry.type, priority: entry.priority });
    });
    expect(w.store.findings().list("issue").length).toBeGreaterThan(0);
    expect(added).toEqual([
      { path: "fix-2.txt", line: 1, type: "bug", priority: "P2" },
      { path: "feature.txt", line: 1, type: "security", priority: "P1" },
      { path: null, line: null, type: "bug", priority: "P2" },
    ]);
  });

  test("AC-13: a stage merely named review has no priority requirement; the configured review stage keeps it", async () => {
    const w = await open({ renameStages: { review: "inspect", implementation: "review" } });
    await w.drive(40, () => w.executed.includes("inspect"));
    const accepted = await call(w, "change.comment", finding(w, { path: "feature.txt", line: 1 }), "review", kaveh);
    expect(accepted.error).toBeUndefined();
    expect(w.store.findings().list("issue").map((entry) => entry.priority)).toEqual([null]);
    // From the configured review stage the same call is refused.
    const refused = await call(w, "change.comment", finding(w, {}), "inspect");
    expect(refused.error).toContain("A review finding needs a priority");
    expect(w.store.findings().list("issue")).toHaveLength(1);
  });
});

describe("AC-14: the findings report follows the review stage's tasks", () => {
  test("AC-14.1: an initial review and a re-review of the all-renamed pipeline are two rounds", async () => {
    const { w } = await twoReviews("inspect", { renameStages: ALL_RENAMED, review: ({ count }) => count === 1 ? CHANGES : undefined });
    await w.drive();
    const report = buildFindingReport(w.store, { config: w.config });
    expect(report.reviewRounds).toBe(2);
    expect(report.total).toBe(1);
    expect(report.byType.general).toBe(1);
    // One of the two rounds, the first, holds the finding.
    expect(report.typeShares.find((share) => share.type === "general")).toMatchObject({ findings: 1, rounds: 1, share: 0.5 });
  });
});

describe("AC-18 to AC-20: returning to planning or refinement by what a stage is for", () => {
  const RETURN = (status: string, reason: string) => ({ outcome: "failure" as const, status, summary: "return", reason, metrics: {} });

  test("AC-18.1 and AC-19.1: return-to-planning routes to the renamed planning stage and carries the reason", async () => {
    const reason = "AC-4.2 cannot be tested through the public interface";
    const w = await open({ renameStages: ALL_RENAMED, agentResult: (event) => event.stage === "build" && event.count === 1 ? RETURN("return-to-planning", `  ${reason}  `) as never : undefined });
    expect(await finish(w)).toEqual({ stage: "tidy", state: "done" });
    const first = w.executed.indexOf("build");
    expect(w.executed.slice(first, first + 3)).toEqual(["build", "test-design", "build"]);
    const second = w.prompts.filter((entry) => entry.stage === "test-design")[1]!;
    expect(second.prompt).toContain(reason);
    const returned = w.store.listStageTransitions("issue").find((transition) => transition.kind === "correction" && transition.fromStage === "build");
    expect(returned).toMatchObject({ toStage: "test-design", reason });
  });

  test("AC-20.1: return-to-refinement routes to the stage with the refinement gates", async () => {
    const reason = "The criterion cannot be tested as written";
    const w = await open({ renameStages: { refinement: "intake" }, agentResult: (event) => event.stage === "planning" && event.count === 1 ? RETURN("return-to-refinement", reason) as never : undefined });
    expect(await finish(w)).toEqual({ stage: "cleanup", state: "done" });
    const first = w.executed.indexOf("planning");
    expect(w.executed.slice(first, first + 2)).toEqual(["planning", "intake"]);
    expect(w.prompts.filter((entry) => entry.stage === "intake")[1]!.prompt).toContain(reason);
    const returned = w.store.listStageTransitions("issue").find((transition) => transition.kind === "correction" && transition.fromStage === "planning");
    expect(returned).toMatchObject({ toStage: "intake", reason });
  });
});

describe("AC-25, AC-26 and AC-31: the cause of a stop follows the deploy step", () => {
  const FAIL = `await Bun.stdin.text();\nconsole.log(JSON.stringify({ outcome: "failure", summary: "boom" }));\n`;
  const EXIT = `await Bun.stdin.text();\nconsole.error("disk exploded");\nprocess.exit(1);\n`;
  const causes = (w: DeliveryWorld) => w.store.sqlite().query("SELECT from_stage AS stage_id, cause FROM stage_transitions WHERE kind = 'stopped' AND status = 'completed'").all();
  const stopped = (w: DeliveryWorld) => w.drive(40, () => w.store.getStageState("issue")?.status === "needs-intervention");

  test("AC-25.1: an unclassified stop in a renamed deployment stage is Other", async () => {
    const w = await open({ renameStages: { deploy: "ship" }, deployScript: FAIL });
    await stopped(w);
    expect(causes(w)).toEqual([{ stage_id: "ship", cause: "Other" }]);
  });

  test("AC-7.2: a deploy script that exits with an error stops as Other and keeps the script error", async () => {
    const w = await open({ deployScript: EXIT });
    await w.drive(40, () => w.store.getStageState("issue")?.status === "error");
    expect(causes(w)).toEqual([{ stage_id: "deploy", cause: "Other" }]);
    expect(JSON.stringify(w.store.listStageTransitions("issue"))).toContain("disk exploded");
  });

  test("AC-26.1: the same failure in a stage named deploy that runs the verify tasks is Other", async () => {
    const w = await open({ renameStages: { deploy: "ship", verify: "deploy" }, verifyScript: FAIL });
    await stopped(w);
    expect(causes(w)).toEqual([{ stage_id: "deploy", cause: "Other" }]);
  });

  test("AC-31.1: an unchanged deployment that has a script stage before it after the merge records Other, and so does the preflight", async () => {
    const failed = await open({ preflightBeforeDeploy: true, deployScript: FAIL });
    await stopped(failed);
    expect(causes(failed)).toEqual([{ stage_id: "deploy", cause: "Other" }]);
    const early = await open({ preflightBeforeDeploy: true, verifyScript: FAIL });
    await stopped(early);
    expect(causes(early)).toEqual([{ stage_id: "preflight", cause: "Other" }]);
  });

  test("AC-31.1: the packaged deploy stage with a repository override of its script records Other", async () => {
    const w = await open({ deployScript: FAIL });
    await stopped(w);
    expect(causes(w)).toEqual([{ stage_id: "deploy", cause: "Other" }]);
  });
});

describe("AC-30.2: the packaged legacy pipelines, loaded unchanged, keep the roles they had", () => {
  const FAIL = `await Bun.stdin.text();\nconsole.log(JSON.stringify({ outcome: "failure", summary: "boom" }));\n`;
  const RETURN = { outcome: "failure" as const, status: "return-to-planning", summary: "return", reason: "Wrong case", metrics: {} };

  test("a finding without a priority is refused in the review stage and one with a priority is recorded", async () => {
    const results: Array<{ output?: Output; error?: string }> = [];
    const w = await open({ legacyPipelines: true, onAgent: async (event) => {
      if (event.stage !== "review") return;
      results.push(await call(worlds[0]!, "change.comment", finding(worlds[0]!, { path: "feature.txt", line: 1 }), "review"));
      results.push(await call(worlds[0]!, "change.comment", finding(worlds[0]!, { path: "feature.txt", line: 1, priority: "P2" }), "review"));
    } });
    await w.drive(40, () => results.length === 2);
    expect(results[0]!.error).toContain("A review finding needs a priority");
    expect(results[1]!.error).toBeUndefined();
    expect(w.store.findings().list("issue").map((entry) => entry.priority)).toEqual(["P2"]);
  });

  test("a return to planning has no destination, since the pipeline has no planning stage", async () => {
    const w = await open({ legacyPipelines: true, agentResult: (event) => event.stage === "implementation" && event.count === 1 ? RETURN as never : undefined });
    await w.drive(40, () => w.store.getStageState("issue")?.status === "error");
    expect(w.store.listStageTransitions("issue").some((transition) => transition.kind === "correction")).toBe(false);
    expect(w.store.getStageState("issue")).toMatchObject({ stageId: "implementation", status: "error" });
  });

  test("a failing deployment stops with the cause Other", async () => {
    const w = await open({ legacyPipelines: true, deployScript: FAIL });
    await w.drive(40, () => w.store.getStageState("issue")?.status === "needs-intervention");
    expect(w.store.sqlite().query("SELECT from_stage AS stage_id, cause FROM stage_transitions WHERE kind = 'stopped' AND status = 'completed'").all()).toEqual([{ stage_id: "deploy", cause: "Other" }]);
  });
});
