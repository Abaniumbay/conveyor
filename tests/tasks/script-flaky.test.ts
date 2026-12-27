// A replay-safe `script.run` step that fails in a named test is applied again within the repository's rerun budget, and what its
// executions show is recorded as flaky tests. Real Git worktrees, a real store on a SQLite file and real script processes.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { repositoryCiSchema } from "../../src/config/schema";
import { ConveyorStore } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";

const registry = createTaskRegistry();
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** Each launch logs itself outside the worktree and answers by its number: `pass`, or the text of a failure's reason. */
const SCRIPT = (log: string, modes: string, observed: string) => `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const request = JSON.parse(await Bun.stdin.text());
if (request.phase === "observe") { console.log(existsSync(${JSON.stringify(observed)}) ? readFileSync(${JSON.stringify(observed)}, "utf8") : JSON.stringify({ state: "not-applied" })); process.exit(0); }
appendFileSync(${JSON.stringify(log)}, "run\\n");
const launch = readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean).length;
const modes = JSON.parse(readFileSync(${JSON.stringify(modes)}, "utf8"));
const mode = modes[Math.min(launch, modes.length) - 1];
if (mode === "pass") console.log(JSON.stringify({ outcome: "success", summary: "checked" }));
else console.log(JSON.stringify({ outcome: "failure", summary: "failed", reason: mode }));
`;

const FAIL = "(fail) Cart > totals [3ms]";

async function world(options: { ci?: Record<string, unknown>; modes: string[] }) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-script-flaky-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  await mkdir(outside);
  const log = path.join(outside, "log");
  const modes = path.join(outside, "modes.json");
  const script = path.join(outside, "check.ts");
  writeFileSync(modes, JSON.stringify(options.modes));
  await writeFile(script, SCRIPT(log, modes, path.join(outside, "observed.json")));
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  cleanups.push(() => store.close());
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: path.join(root, "repo-folder"), configHash: "h" });
  const folder = path.join(root, "worktree");
  await mkdir(folder);
  git(folder, "init", "-q", "-b", "main");
  await writeFile(path.join(folder, "README.md"), "aaaa");
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "first");
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://x/1", title: "t", body: "b", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  const enrollment = store.activateEnrollment("i1");
  store.recordWorkspace({ id: "w-i1", enrollmentId: enrollment.id, path: folder, branch: "conveyor/i1", status: "active" });
  const filed: Array<readonly string[]> = [];
  const notes: Array<[string, string]> = [];
  const deps = {
    store,
    config: { settings: { interruptGraceMs: 100 }, repositories: { repo: { ci: repositoryCiSchema.parse({ mode: "required", ...options.ci, flaky: { maxReruns: 1, ...(options.ci?.flaky as object | undefined) } }) } } },
    repository: { id: "repo", address: "o/r", folder: path.join(root, "repo-folder"), baseBranch: "main" },
    issueId: "i1",
    notify: (message: string, stage: string) => { notes.push([stage, message]); },
    flakyTests: store.flakyTests(),
    flakyIssues: { file: async (_repository: string, keys: readonly string[]) => { filed.push(keys); } },
  } as unknown as TaskDeps;
  let attempts = 0;
  const run = (extra: { recovery?: "replay-safe" | "reconcile"; resumed?: boolean } = {}) => {
    attempts += 1;
    return runTask(registry.require("script.run"), {
      context: { run: { stage: "implementation", attempt: attempts, taskInstanceId: "check", feedback: null } } as never,
      deps,
      config: { script, recovery: extra.recovery ?? "replay-safe", sandbox: false },
      instance: { id: "check", stage: "implementation", idempotencyKey: `key-${attempts}`, resumed: extra.resumed ?? false },
    });
  };
  return {
    run, store, folder, filed, notes, git: (...args: string[]) => git(folder, ...args),
    launches: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0),
    detections: () => store.flakyTests().detections("repo"),
    seed: () => store.flakyTests().detect({ repositoryId: "repo", check: "check", test: { suite: null, file: null, name: "Cart > totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] }),
    observation: (text: string) => writeFileSync(path.join(outside, "observed.json"), text),
    write: (name: string, text: string) => writeFileSync(path.join(folder, name), text),
  };
}

type Pass = Extract<TaskResult, { status: "pass" }>;
const result = (outcome: TaskResult) => (outcome as Pass).output as ScriptContext["results"][string];

describe("script.run and flaky tests", () => {
  test("AC-17.1 AC-2.1: a replay-safe step failing in a named test runs again before it fails, and the two executions are a detection", async () => {
    const w = await world({ modes: [FAIL, "pass"] });
    const outcome = await w.run();
    expect(w.launches()).toBe(2);
    expect(result(outcome)).toMatchObject({ passed: true, summary: "checked" });
    const [found, ...rest] = w.detections();
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ check: "check", test: { name: "Cart > totals" }, failureCount: 1 });
    expect(found!.evidence.map((item) => item.role)).toEqual(["failing", "passing"]);
    expect(new Set(found!.evidence.map((item) => item.executionKey)).size).toBe(2);
    expect(w.filed).toEqual([[found!.key]]);
    expect(w.store.events().read({ issueId: "i1", limit: 100 }).filter((event) => event.type === "ci.flakyTest")).toHaveLength(1);
  });

  test("AC-2.1: two runs on unchanged inputs compare when the policy does not rerun", async () => {
    const w = await world({ ci: { flaky: { maxReruns: 0 } }, modes: [FAIL, "pass"] });
    expect(result(await w.run()).passed).toBe(false);
    expect(w.detections()).toEqual([]);
    expect(result(await w.run()).passed).toBe(true);
    expect(w.detections().map((entry) => entry.test?.name)).toEqual(["Cart > totals"]);
  });

  test("AC-60.1: a script check that fails without a named test and then passes on unchanged inputs says once in the history that the test is not known", async () => {
    const w = await world({ modes: ["boom", "pass"] });
    expect(result(await w.run()).passed).toBe(false);
    expect(w.notes).toEqual([]);
    expect(result(await w.run()).passed).toBe(true);
    expect(w.detections().map((entry) => [entry.check, entry.test])).toEqual([["check", null]]);
    expect(w.notes.filter(([, message]) => message.includes("check") && message.includes("the failing test is not known"))).toHaveLength(1);
    expect(w.notes).toHaveLength(1);
    // The same executions seen again are not told twice.
    expect(result(await w.run()).passed).toBe(true);
    expect(w.notes).toHaveLength(1);
    expect(w.filed).toEqual([]);
  });

  test("AC-2.2: executions on different code inputs are not comparable", async () => {
    const w = await world({ ci: { flaky: { maxReruns: 0 } }, modes: [FAIL, "pass"] });
    await w.run();
    w.write("README.md", "bbbb");
    w.git("commit", "-q", "-am", "second");
    await w.run();
    expect(w.detections()).toEqual([]);
  });

  test("AC-17.2: a failure that names no test is not run again", async () => {
    const w = await world({ modes: ["boom", "pass"] });
    const outcome = await w.run();
    expect(w.launches()).toBe(1);
    expect(result(outcome)).toMatchObject({ passed: false, reason: "boom" });
  });

  test("AC-19.1: a failure that is only known flaky tests is applied again while the budget lasts, and no more", async () => {
    const known = await world({ modes: [FAIL, "pass"] });
    known.seed();
    expect(result(await known.run()).passed).toBe(true);
    expect(known.launches()).toBe(2);
    const failing = await world({ modes: [FAIL, FAIL, "pass"] });
    failing.seed();
    expect(result(await failing.run()).passed).toBe(false);
    expect(failing.launches()).toBe(2);
  });

  test("AC-19.1: a known flaky test is applied again as often as the budget allows, an unconfirmed one only once", async () => {
    const known = await world({ ci: { flaky: { maxReruns: 3 } }, modes: [FAIL, FAIL, FAIL, "pass"] });
    known.seed();
    expect(result(await known.run()).passed).toBe(true);
    expect(known.launches()).toBe(4);
    const unconfirmed = await world({ ci: { flaky: { maxReruns: 3 } }, modes: [FAIL, FAIL, FAIL, "pass"] });
    expect(result(await unconfirmed.run()).passed).toBe(false);
    expect(unconfirmed.launches()).toBe(2);
  });

  test("AC-20.1: an indeterminate observation on resume stops for intervention without applying again", async () => {
    const w = await world({ modes: [FAIL, FAIL] });
    w.seed();
    await w.run({ recovery: "reconcile" });
    expect(w.launches()).toBe(1);
    w.observation(JSON.stringify({ state: "indeterminate", reason: "cannot tell whether it applied" }));
    const stopped = await w.run({ recovery: "reconcile", resumed: true });
    expect(stopped).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
    expect(w.launches()).toBe(1);
  });

  test("AC-20.1: a reconcile step is never applied again by the policy, even for a known flaky test", async () => {
    const w = await world({ modes: [FAIL, FAIL, FAIL, FAIL] });
    w.seed();
    expect(result(await w.run({ recovery: "reconcile" })).passed).toBe(false);
    expect(w.launches()).toBe(1);
    // After a restart the step observes first (the script says not applied) and applies once: nothing more.
    expect(result(await w.run({ recovery: "reconcile", resumed: true })).passed).toBe(false);
    expect(w.launches()).toBe(2);
  });
});
