// The criterion tools through the real service, GitHub adapter and read cache over the GitHub
// simulator: requests are counted where they reach the transport, and the pull request body is read
// back from the simulator. A fake harness makes the tool calls a review agent would make.

import { afterEach, expect, jest, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ensureRuntimeDirectories } from "../../src/app/runtime";
import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { criterionTextHash } from "../../src/db/review-records";
import { ConveyorStore } from "../../src/db/store";
import { ConsoleSink, log } from "../../src/log/logger";
import { GitHubAdapter, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { MeteredGitHubTransport, githubRoute } from "../../src/plugins/github/shared/call-meter";
import { GitHubReadCache } from "../../src/plugins/github/shared/read-cache";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { codexProfile } from "../../src/plugins/codex/profile";
import { EMPTY_USAGE, UNAVAILABLE_COST } from "../../src/runner/result";
import { CallMeter } from "../../src/source/calls";
import { formatAcceptanceCriteria, parseManagedSections, upsertManagedSection } from "../../src/source/managed-sections";
import { GitHubSimulator } from "../support/github-simulator";
import { githubPlugins } from "../support/plugins";

const ADDRESS = "owner/my-app";
const START = new Date("2026-10-17T10:00:00.000Z");
const SHA_1 = "1".repeat(40);
const SHA_2 = "2".repeat(40);
const ITEM = `github:${ADDRESS}#50`;
const CRITERIA = [{ id: "works", text: "It works" }, { id: "fast", text: "It is fast" }, { id: "extra", text: "Extra" }];
const ISSUE_BODY = ["<!-- conveyor:acceptance-criteria:start -->", ...CRITERIA.map(({ id, text }) => `- [ ] ${text} <!-- conveyor:criterion:${id} -->`), "<!-- conveyor:acceptance-criteria:end -->"].join("\n");
const INTRO = "Human intro\n\n";
const FOOTER = "\n\nFooter: keep me\n";

const directories: string[] = [];
afterEach(async () => {
  jest.useRealTimers();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@example.com", GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@example.com" } });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

/** Records every request that reaches the transport; `hold` can keep one request until released. */
class Tap implements GitHubTransport {
  readonly calls: string[] = [];
  hold: ((call: string) => Promise<void> | null) | null = null;
  constructor(private readonly inner: GitHubTransport) {}
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    const call = `${request.method} ${githubRoute(request.path)}`;
    this.calls.push(call);
    await this.hold?.(call);
    return this.inner.request<T>(request);
  }
  count(call: string, from = 0): number { return this.calls.slice(from).filter((entry) => entry === call).length; }
}

const GET_PULL = "GET repos/:repo/pulls/:n";
const PATCH_PULL = "PATCH repos/:repo/pulls/:n";

const checklist = (checked: readonly string[], all = CRITERIA) => formatAcceptanceCriteria(all.map(({ id, text }) => ({ id, text, completed: checked.includes(id), detail: "no tests linked" })));
const prBody = (checked: readonly string[] = [], intro = INTRO, footer = "") => {
  const body = `${intro}<!-- conveyor:description:start -->\nDescribed.\n<!-- conveyor:description:end -->\n\n`;
  return upsertManagedSection(body, "acceptance-criteria", checklist(checked), parseManagedSections(body).revision) + footer;
};
const sectionOf = (body: string) => parseManagedSections(body).sections["acceptance-criteria"]!;
// The checklist, and the closed details block Conveyor puts around it when it writes the body.
const withoutSection = (body: string) => body
  .replace(/<!-- conveyor:acceptance-criteria:start -->[\s\S]*<!-- conveyor:acceptance-criteria:end -->/, "")
  .replace(/<details>\n<summary>Acceptance criteria<\/summary>\n\n\n\n<\/details>\n?/, "")
  .replace(/\n{3,}/g, "\n\n");
const checkedIn = (body: string) => Object.fromEntries(CRITERIA.map(({ id }) => [id, new RegExp(`- \\[x\\] .*conveyor:criterion:${id} -->`).test(sectionOf(body))]));

interface Setup { tasks?: string[]; pullBody?: string; approved?: string[]; headSha?: string }
interface Calls { settle: () => Promise<void>; call: (tool: string, input: Record<string, unknown>) => Promise<{ ok: true; value: unknown } | { ok: false; error: string }>; tap: Tap; simulator: GitHubSimulator; store: () => ConveyorStore }

/** The service configuration of one review stage whose reviewer holds `tasks`. */
function configText(root: string, repositoryPath: string, tasks: string[]): string {
  return `
settings: { database: ${root}/db.sqlite, logs: ${root}/logs, workspaces: ${root}/workspaces, artifacts: ${root}/artifacts, image: { reference: example.com/app:1 } }
web: { publicUrl: "https://conveyor.example.com" }
sources: { github: { type: github, webhookSecret: secret, autoConfigureWebhook: true } }
runners: { codex: { type: codex } }
agents:
  worker: { runner: codex, instructions: ./instructions.md }
  reviewer: { runner: codex, instructions: ./instructions.md, tasks: [${tasks.join(", ")}] }
checks: {}
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    successStatuses: [done]
    failureStatuses: [blocked]
    stages:
      - id: review
        concurrency: 1
        actions:
          - { id: review, task: agent.run, with: { agent: reviewer } }
        exit-gate:
          - { id: reviewed, task: item.dependenciesMet }
      - id: merge
        concurrency: 1
        actions: []
        exit-gate:
          - { id: mergeable, task: change.mergeable, wait: { timeout: 30m, poll: 1m } }
repositories:
  app: { source: github, address: ${ADDRESS}, folder: ${repositoryPath}, pipeline: default }
`;
}

/** Runs `script` as the review agent of one item and returns when it has finished. */
async function review(setup: Setup, script: (calls: Calls) => Promise<void>): Promise<{ tap: Tap; simulator: GitHubSimulator; rows: unknown[]; events: number }> {
  log.configure(process.env.BENCHMARK_LOG ? { level: "debug", sinks: [new ConsoleSink()] } : { sinks: [] });
  jest.useFakeTimers();
  jest.setSystemTime(START);
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-criterion-batch-"));
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  const origin = path.join(root, "origin.git");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, repositoryPath);
  await writeFile(path.join(repositoryPath, "README.md"), "app\n");
  git(repositoryPath, "add", "README.md");
  git(repositoryPath, "commit", "--quiet", "-m", "Start");
  git(repositoryPath, "push", "--quiet", "origin", "main");
  await writeFile(path.join(root, "instructions.md"), "Work.");
  const tasks = setup.tasks ?? ["change.get", "change.checkCriterion", "change.uncheckCriterion"];
  await writeFile(path.join(root, "config.yml"), configText(root, repositoryPath, tasks));
  const config = await loadConfig(path.join(root, "config.yml"));
  const simulator = new GitHubSimulator();
  const tap = new Tap(simulator);
  const meter = new CallMeter();
  const github = new GitHubAdapter(new GitHubReadCache(new MeteredGitHubTransport(tap, meter)), "conveyor");
  simulator.addIssue(ADDRESS, { number: 50, labels: ["conveyor", "conveyor:review"], body: ISSUE_BODY });
  simulator.addPullRequest(ADDRESS, { number: 150, headSha: setup.headSha ?? SHA_1, headRef: "conveyor/50-work", body: setup.pullBody ?? prBody() });
  simulator.setCheckRuns(ADDRESS, setup.headSha ?? SHA_1, [{ name: "build", status: "completed", conclusion: "success", startedAt: START.toISOString(), completedAt: START.toISOString() }]);
  const seeded = await ConveyorStore.open(config.settings.database);
  seeded.upsertRepository({ id: "app", configName: "app", source: "github", address: ADDRESS, folder: config.repositories.app!.folder, configHash: config.hash });
  seeded.upsertIssue({ id: ITEM, repositoryId: "app", sourceNumber: 50, sourceUrl: `https://github.com/${ADDRESS}/issues/50`, title: "Issue 50", body: ISSUE_BODY, sourceState: "open", labels: ["conveyor", "conveyor:review"], sourceUpdatedAt: START.toISOString() });
  seeded.setIssueProjection(ITEM, { stage: "review", state: "active", warning: null });
  seeded.setStageState({ issueId: ITEM, stageId: "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
  seeded.activateEnrollment(ITEM);
  seeded.upsertPullRequest({ issueId: ITEM, id: `github:${ADDRESS}#pr-150`, number: 150, url: `https://github.com/${ADDRESS}/pull/150`, state: "open" });
  for (const id of setup.approved ?? []) seeded.criterionApprovals().approve({ issueId: ITEM, criterionId: id, reviewer: "seed", headSha: SHA_1, checkedAt: "2026-01-01T00:00:00.000Z", textHash: criterionTextHash(CRITERIA.find((c) => c.id === id)!.text) });
  seeded.close();

  // Real work (git, SQLite, files) runs between the fake clock's steps. Each flush also waits for a real child process, so a loaded machine gets real time to finish it; the test's own timeout ends a run that never does.
  const flush = async () => { for (let round = 0; round < 40; round += 1) await new Promise((resolve) => setImmediate(resolve)); await Bun.spawn(["true"]).exited; await readFile(import.meta.path); };
  // Lets the status comment's delayed refresh of the item (a read of the change after the call) happen before the next count.
  const settle = async () => { jest.advanceTimersByTime(60_000); await flush(); };
  let finished = false;
  let failure: unknown = null;
  let service: ConveyorService;
  await ensureRuntimeDirectories(config);
  const store = await ConveyorStore.open(config.settings.database);
  const harness = {
    id: "fake-reviewer",
    capabilities: { sessionResume: false },
    profile: codexProfile,
    async run(input: { artifactsDirectory: string }) {
      const context = JSON.parse(await readFile(path.join(input.artifactsDirectory, "mcp-context.json"), "utf8")) as { control: { token: string } };
      const call: Calls["call"] = (tool, toolInput) =>
        service.handleMcp({ tool, input: toolInput }, context.control.token).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
      try { await script({ settle, call, tap, simulator, store: () => store }); } catch (error) { failure = error; }
      finished = true;
      return { stageResult: { outcome: "success", status: "done", summary: "Reviewed", reason: null, metrics: {} }, sessionId: null, usage: { ...EMPTY_USAGE }, cost: { ...UNAVAILABLE_COST }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "" };
    },
  };
  service = new ConveyorService(config, store, github, { plugins: githubPlugins(config, github, meter), githubCalls: meter, harnesses: { codex: { ...harness, profile: codexProfile }, "claude-code": { ...harness, profile: claudeCodeProfile } } } as never);
  await service.onboardRepositories();
  await service.reconcileAll();
  service.start();
  await flush();
  while (!finished) { jest.advanceTimersByTime(5_000); await flush(); }
  jest.useRealTimers();
  const final = { rows: rowsOf(store), events: eventCount(store) };
  await service.webhooksSettled();
  await service.close();
  if (failure) throw failure;
  return { tap, simulator, ...final };
}

const pullBodyOf = (simulator: GitHubSimulator) => simulator.repository(ADDRESS).pulls.get(150)!.body;
const reads = (tap: Tap, from: number) => tap.count(GET_PULL, from);
const updates = (tap: Tap, from: number) => tap.count(PATCH_PULL, from);
const rowsOf = (store: ConveyorStore) => store.sqlite().query("SELECT * FROM criterion_approvals ORDER BY criterion_id").all();
const eventCount = (store: ConveyorStore) => (store.sqlite().query("SELECT COUNT(*) AS n FROM events WHERE type = 'criterion.approvalChanged'").get() as { n: number }).n;

test("AC-9.1 AC-13.1 AC-14.1 AC-16.1 an approval batch ticks every requested box with one read and one update, leaving other text alone", async () => {
  const original = prBody([], INTRO, FOOTER);
  let sizes: number[] = [];
  let bodies: string[] = [];
  const { simulator } = await review({ pullBody: original }, async ({ settle, call, tap, simulator }) => {
    await settle(); const from = tap.calls.length;
    expect(await call("change.checkCriterion", { criterionIds: ["works", "fast", "extra"], headSha: SHA_1 })).toEqual({ ok: true, value: { criterionIds: ["works", "fast", "extra"], headSha: SHA_1 } });
    sizes = [reads(tap, from), updates(tap, from)];
    bodies.push(pullBodyOf(simulator));
    const second = tap.calls.length;
    await settle();
    expect((await call("change.uncheckCriterion", { criterionIds: ["works", "fast"], headSha: SHA_1 })).ok).toBe(true);
    sizes.push(reads(tap, second), updates(tap, second));
    bodies.push(pullBodyOf(simulator));
  });
  expect(sizes).toEqual([1, 1, 1, 1]);
  expect(checkedIn(bodies[0]!)).toEqual({ works: true, fast: true, extra: true });
  expect(checkedIn(bodies[1]!)).toEqual({ works: false, fast: false, extra: true });
  for (const body of bodies) expect(withoutSection(body)).toBe(withoutSection(original));
  expect(pullBodyOf(simulator)).toBe(bodies[1]!);
});

test("AC-9.1 AC-10.1 a batch leaves the other criteria's boxes as they were", async () => {
  const bodies: string[] = [];
  await review({ pullBody: prBody(["extra"]), approved: ["extra"] }, async ({ call, simulator }) => {
    await call("change.checkCriterion", { criterionIds: ["works", "fast"], headSha: SHA_1 });
    bodies.push(pullBodyOf(simulator));
    await call("change.uncheckCriterion", { criterionIds: ["works", "fast"], headSha: SHA_1 });
    bodies.push(pullBodyOf(simulator));
  });
  expect(checkedIn(bodies[0]!)).toEqual({ works: true, fast: true, extra: true });
  expect(checkedIn(bodies[1]!)).toEqual({ works: false, fast: false, extra: true });
});

test("AC-13.2 AC-15.1 withdrawal and legacy calls read once, and a matching checklist is not updated", async () => {
  const counts: number[][] = [];
  await review({ pullBody: prBody(["works", "fast"]), approved: ["works", "fast"] }, async ({ settle, call, tap }) => {
    const measure = async (tool: string, input: Record<string, unknown>) => {
      await settle(); const from = tap.calls.length;
      expect((await call(tool, input)).ok).toBe(true);
      counts.push([reads(tap, from), updates(tap, from)]);
    };
    await measure("change.checkCriterion", { criterionIds: ["works", "fast"], headSha: SHA_1 }); // already approved, matches
    await measure("change.uncheckCriterion", { criterionIds: ["extra"], headSha: SHA_1 });       // no approval, unchecked line
    await measure("change.checkCriterion", { criterionId: "extra", headSha: SHA_1 });             // legacy, publishes
    await measure("change.uncheckCriterion", { criterionIds: ["works", "fast"], headSha: SHA_1 }); // publishes
  });
  expect(counts).toEqual([[1, 0], [1, 0], [1, 1], [1, 1]]);
});

test("AC-3.1 the legacy single-id call returns its old response through the service", async () => {
  await review({}, async ({ call, store }) => {
    expect(await call("change.checkCriterion", { criterionId: "works", headSha: SHA_1 })).toEqual({ ok: true, value: { criterionId: "works", headSha: SHA_1 } });
    expect(await call("change.uncheckCriterion", { criterionId: "works", headSha: SHA_1 })).toEqual({ ok: true, value: { criterionId: "works", headSha: SHA_1 } });
    expect(rowsOf(store())).toEqual([]);
  });
});

test("AC-13.3 AC-19.1 AC-24.1 a stale head is refused after one read, naming every id and both heads, with no update", async () => {
  const outcomes: Array<{ tool: string; error: string; reads: number; updates: number }> = [];
  let before: { rows: unknown[]; events: number } | null = null;
  const { rows, events } = await review({ approved: ["works"] }, async ({ settle, call, tap, store }) => {
    before = { rows: rowsOf(store()), events: eventCount(store()) };
    for (const tool of ["change.checkCriterion", "change.uncheckCriterion"]) {
      await settle(); const from = tap.calls.length;
      const result = await call(tool, { criterionIds: ["works", "fast"], headSha: SHA_2 });
      outcomes.push({ tool, error: result.ok ? "accepted" : result.error, reads: reads(tap, from), updates: updates(tap, from) });
    }
  });
  for (const outcome of outcomes) {
    expect(outcome).toMatchObject({ reads: 1, updates: 0 });
    for (const text of ["works", "fast", SHA_2, SHA_1, "not the current change head"]) expect(outcome.error).toContain(text);
  }
  expect(rows).toEqual(before!.rows);
  expect(events).toBe(before!.events);
});

test("AC-18.1 AC-24.1 unknown ids and malformed markers refuse through the service without any update", async () => {
  const broken = `${INTRO}<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:works -->\n`;
  const unknown: string[] = [];
  const marker: string[] = [];
  let patches = 0;
  await review({ pullBody: broken }, async ({ settle, call, tap }) => {
    await settle(); const from = tap.calls.length;
    for (const tool of ["change.checkCriterion", "change.uncheckCriterion"]) {
      const a = await call(tool, { criterionIds: ["works", "ghost"], headSha: SHA_1 });
      unknown.push(a.ok ? "accepted" : a.error);
      const b = await call(tool, { criterionIds: ["works", "fast"], headSha: SHA_1 });
      marker.push(b.ok ? "accepted" : b.error);
    }
    patches = updates(tap, from);
  });
  for (const message of unknown) { expect(message).toContain("works"); expect(message).toContain("Unknown criteria: ghost."); }
  for (const message of marker) { expect(message).toContain("malformed"); expect(message).toContain("works, fast"); }
  expect(patches).toBe(0);
});

test("AC-5.1 a grant without the requested tool refuses the batch and changes nothing", async () => {
  for (const [granted, refusedTool, input] of [
    [["change.get", "change.uncheckCriterion"], "change.checkCriterion", { criterionIds: ["works", "fast"], headSha: SHA_1 }],
    [["change.get", "change.checkCriterion"], "change.uncheckCriterion", { criterionIds: ["works"], headSha: SHA_1 }],
  ] as const) {
    let outcome = "";
    let from = 0;
    const seen: { before?: { rows: unknown[]; events: number }; after?: { rows: unknown[]; events: number; pulls: number } } = {};
    await review({ tasks: [...granted], approved: ["works"] }, async ({ settle, call, tap, store }) => {
      seen.before = { rows: rowsOf(store()), events: eventCount(store()) };
      await settle();
      from = tap.calls.length;
      const result = await call(refusedTool, { ...input });
      outcome = result.ok ? "accepted" : result.error;
      seen.after = { rows: rowsOf(store()), events: eventCount(store()), pulls: tap.calls.slice(from).filter((entry) => entry.includes("pulls/:n")).length };
    });
    expect(outcome).toBe(`MCP tool is not granted: ${refusedTool}`);
    expect(seen.after).toEqual({ ...seen.before!, pulls: 0 });
  }
});

test("AC-17.1 a withdrawal submitted while the approval's publication is in flight ends unchecked", async () => {
  let held: (() => void) | null = null;
  let pending: Promise<unknown> | null = null;
  let heldNow = false;
  const outcomes: boolean[] = [];
  const { simulator, rows } = await review({}, async ({ settle, call, tap, store }) => {
    const gate = new Promise<void>((resolve) => { held = resolve; });
    let firstPatch = true;
    tap.hold = (entry) => {
      if (entry !== PATCH_PULL || !firstPatch) return null;
      firstPatch = false;
      heldNow = true;
      return gate;
    };
    const approval = call("change.checkCriterion", { criterionIds: ["works", "fast"], headSha: SHA_1 });
    while (!heldNow) await new Promise((resolve) => setImmediate(resolve));
    const withdrawal = call("change.uncheckCriterion", { criterionIds: ["works"], headSha: SHA_1 });
    pending = withdrawal;
    // The withdrawal's own head read reaches the transport before the held update is released.
    for (let round = 0; round < 20; round += 1) await new Promise((resolve) => setImmediate(resolve));
    held!();
    outcomes.push((await approval).ok, (await withdrawal).ok);
    expect(rowsOf(store()).map((row) => (row as { criterion_id: string }).criterion_id)).toEqual(["fast"]);
  });
  expect(pending).not.toBeNull();
  expect(outcomes).toEqual([true, true]);
  expect(checkedIn(pullBodyOf(simulator))).toEqual({ works: false, fast: true, extra: false });
  expect(rows.map((row) => (row as { criterion_id: string }).criterion_id)).toEqual(["fast"]);
});
