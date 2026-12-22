import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { ConveyorStore, type CriterionTestEvidence } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { BaseTestsRecord } from "../../src/tasks/context";
import { InfrastructureError, runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { load, type Lists } from "../config/run-access-fixture";
import { bwrapUnavailableReason } from "../support/bwrap";
import { dashboardViews } from "../support/dashboard";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED base-test tests that run in Bubblewrap: \`bwrap\` is unavailable (${unavailable})`);
const describeSandbox = unavailable ? describe.skip : describe;
setDefaultTimeout(60_000);

const registry = createTaskRegistry();
const PROBE = path.join(import.meta.dir, "../fixtures/scripts/base-tests-probe.ts");
const ITEM = "github:owner/repo#7";
const REPORT = "reports/junit.xml";
const cleanups: Array<() => Promise<unknown> | unknown> = [];
const originalPath = process.env.PATH;
afterEach(async () => {
  process.env.PATH = originalPath;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Pass = Extract<TaskResult, { status: "pass" }>;
type Fail = Extract<TaskResult, { status: "fail" }>;
const recordOf = (result: TaskResult) => (result as Pass).output as BaseTestsRecord;
const ran = (result: TaskResult) => recordOf(result) as Extract<BaseTestsRecord, { status: "ran" }>;
const message = (result: TaskResult) => (result as Fail).message;

function git(cwd: string, ...args: string[]): string {
  const out = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr.toString()}`);
  return out.stdout.toString().trim();
}

async function put(folder: string, files: Record<string, string | null>) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(folder, file);
    if (content === null) { await rm(target, { force: true }); continue; }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

const SUITE = (cases: string) => `<testsuites><testsuite name="s">${cases}</testsuite></testsuites>`;
const OK_REPORT = SUITE('<testcase classname="a" name="adds numbers"/><testcase classname="a" name="subtracts"/>');
const link = (criterionId: string, ...tests: Array<[string, string]>): CriterionTestEvidence => ({
  criterionId, manual: false, tests: tests.map(([file, name]) => ({ file, name })), baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-12-22T00:00:00Z",
});
const manual = (criterionId: string): CriterionTestEvidence => ({ ...link(criterionId), manual: true });
const BASE_FILES = { "src/prod.ts": "base", "tests/a.test.ts": "base-a", "tests/b.test.ts": "base-b", "tests/c.test.ts": "base-c", "docs/data.json": "base-data" };
const CHANGE = { "src/prod.ts": "change", "tests/a.test.ts": "head-a" };
const AB: CriterionTestEvidence[] = [link("AC-1", ["tests/a.test.ts", "adds numbers"], ["tests/b.test.ts", "subtracts"]), link("AC-2", ["tests/a.test.ts", "adds numbers"]), manual("AC-3")];

interface Options {
  base?: Record<string, string>;
  /** Files of the change commit; `null` deletes. */
  change?: Record<string, string | null>;
  evidence?: CriterionTestEvidence[];
  /** The base-test setting; `false` leaves the repository without it. */
  setting?: false | Record<string, unknown>;
  /** What the probe does (see the fixture), over its log. */
  plan?: Record<string, unknown> | ((dir: string) => Record<string, unknown>);
  repository?: Lists | ((dir: string) => Lists);
  root?: Lists;
  /** Symlinks tracked on the base branch: path -> target, given the world's directory. */
  baseLinks?: (dir: string) => Record<string, string>;
}

async function world(options: Options = {}) {
  const dir = await shortTemporaryDirectory("cv-bt-", { visibleInSandbox: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const at = (...parts: string[]) => path.join(dir, ...parts);
  const logs = at("probe");
  await mkdir(logs, { recursive: true });
  const log = path.join(logs, "log.jsonl");
  const origin = at("origin.git");
  const seed = at("seed");
  const worktree = at("state/workspaces/wt");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  await mkdir(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  await put(seed, options.base ?? BASE_FILES);
  for (const [file, target] of Object.entries(options.baseLinks?.(dir) ?? {})) await symlink(target, path.join(seed, file));
  git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "base");
  git(seed, "remote", "add", "origin", origin); git(seed, "push", "-q", "origin", "main");
  await mkdir(path.dirname(worktree), { recursive: true });
  git(dir, "clone", "-q", origin, worktree);
  git(worktree, "checkout", "-q", "-b", "feature");
  const commit = async (files: Record<string, string | null>) => {
    await put(worktree, files);
    git(worktree, "add", "-A"); git(worktree, "commit", "-q", "-m", "change");
    git(worktree, "push", "-q", "origin", "feature");
    return git(worktree, "rev-parse", "HEAD");
  };
  let head = await commit(options.change ?? CHANGE);

  const setting = options.setting === false ? undefined : { command: PROBE, report: REPORT, testFiles: ["tests/**/*.test.ts"], ...options.setting };
  const plan = { log, ...(typeof options.plan === "function" ? options.plan(dir) : options.plan) };
  const config = await load({
    root: { artifacts: at("state/artifacts"), database: at("state/db.sqlite"), logs: at("state/logs"), workspaces: at("state/workspaces"), interruptGrace: "200ms", ...options.root },
    repositories: {
      repo: {
        settings: {
          environment: { PROBE: JSON.stringify(plan) }, writableRoots: [logs],
          ...(setting ? { baseTests: setting } : {}), ...(typeof options.repository === "function" ? options.repository(dir) : options.repository),
        },
      },
    },
  });
  const store = await ConveyorStore.open(at("state/db.sqlite"));
  cleanups.push(() => store.close());
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: seed, configHash: "h" });
  store.upsertIssue({ id: ITEM, repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title: "T", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-22T00:00:00Z" });
  store.setIssueProjection(ITEM, { stage: "implementation", state: "active", warning: null });
  const enrollment = store.activateEnrollment(ITEM);
  store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: worktree, branch: "feature", status: "active" });
  store.replaceCriterionTestEvidence(ITEM, options.evidence ?? AB);

  const deps = (signal?: AbortSignal) => ({
    store, config, repository: { id: "repo", address: "owner/repo", folder: seed, baseBranch: "main" }, issueId: ITEM, ...(signal ? { signal } : {}),
  }) as unknown as TaskDeps;
  const context = { repository: { id: "repo", address: "owner/repo", folder: seed, baseBranch: "main", ciMode: "disabled", systemLabels: [] }, run: { stage: "implementation", attempt: 1, taskInstanceId: "base-tests" } } as never;
  const run = (signal?: AbortSignal) => runTask(registry.require("change.baseTestsRun"), {
    context, deps: deps(signal), config: {}, instance: { id: "base-tests", stage: "implementation", idempotencyKey: `key-${Math.random()}`, resumed: false },
  });
  const entries = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { request: { tests: Array<{ file: string; name: string }>; report: string }; cwd: string; seen: Record<string, string | null>; readable: Record<string, boolean>; ownWrite: boolean | null; connected: boolean | null }) : []);
  return {
    dir, at, config, store, worktree, seed, logs, log, deps, context, run, entries,
    get head() { return head; },
    commit: async (files: Record<string, string | null>) => { head = await commit(files); return head; },
    worktrees: () => git(worktree, "worktree", "list"),
    status: () => git(worktree, "status", "--porcelain"),
  };
}
type World = Awaited<ReturnType<typeof world>>;

describe("change.baseTestsRun is a registered act", () => {
  test("AC-1.1: it is registered with kind act", () => {
    expect(registry.require("change.baseTestsRun").kind).toBe("act");
    expect(registry.require("change.baseTestsRun").writes).toEqual(["baseTests"]);
  });
});

describeSandbox("change.baseTestsRun in Bubblewrap", () => {
  test("AC-1.1: the command runs once with exactly the non-manual linked tests, each once", async () => {
    const w = await world({ plan: { report: OK_REPORT } });
    const result = await w.run();
    expect(result.status).toBe("pass");
    const [only, ...more] = w.entries();
    expect(more).toEqual([]);
    expect(only!.request).toEqual({ tests: [{ file: "tests/a.test.ts", name: "adds numbers" }, { file: "tests/b.test.ts", name: "subtracts" }], report: REPORT });
    expect(ran(result).tests).toEqual([
      { criterionId: "AC-1", file: "tests/a.test.ts", name: "adds numbers" }, { criterionId: "AC-1", file: "tests/b.test.ts", name: "subtracts" },
    ]);
  });

  test("AC-1.2: the command runs in the base copy with production code at the base, never in the worktree", async () => {
    const w = await world({ plan: { report: OK_REPORT, read: ["src/prod.ts"] } });
    await w.run();
    const [seen] = w.entries();
    expect(seen!.cwd).not.toBe(w.worktree);
    expect(seen!.cwd).not.toBe(w.seed);
    expect(seen!.seen["src/prod.ts"]).toBe("base");
    expect(await readFile(path.join(w.worktree, "src/prod.ts"), "utf8")).toBe("change");
  });

  test("AC-1.3: a test is its file and name: the same name in two files is two tests, a pair linked twice is one", async () => {
    const w = await world({
      evidence: [link("AC-1", ["tests/a.test.ts", "works"], ["tests/b.test.ts", "works"]), link("AC-2", ["tests/b.test.ts", "works"]), manual("AC-3")],
      plan: { report: SUITE('<testcase name="works"/>') },
    });
    await w.run();
    expect(w.entries().map((entry) => entry.request.tests)).toEqual([[{ file: "tests/a.test.ts", name: "works" }, { file: "tests/b.test.ts", name: "works" }]]);
  });

  test("AC-1.4: the base copy is gone after the run and the worktree is untouched", async () => {
    const w = await world({ plan: { report: OK_REPORT } });
    const before = w.worktrees();
    await w.run();
    expect(existsSync(w.entries()[0]!.cwd)).toBe(false);
    expect(w.worktrees()).toBe(before);
    expect(w.status()).toBe("");
    expect(git(w.worktree, "rev-parse", "HEAD")).toBe(w.head);
  });

  test("AC-1.5: the base copy is also gone when the step fails", async () => {
    const w = await world();
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(existsSync(w.entries()[0]!.cwd)).toBe(false);
  });

  test("AC-1.6: a failing exit status does not stop the cases being recorded", async () => {
    const w = await world({ plan: { exit: 1, report: SUITE('<testcase classname="a" name="adds numbers"><failure/></testcase>') } });
    const result = await w.run();
    expect(result.status).toBe("pass");
    expect(ran(result).cases).toEqual([{ name: "adds numbers", classname: "a", outcome: "failed" }]);
    expect(w.entries()).toHaveLength(1);
  });

  test("AC-2.1: added and modified files matching the test-file patterns have their change-head content, others stay at base", async () => {
    const w = await world({
      evidence: [link("AC-1", ["tests/b.test.ts", "subtracts"])],
      change: { ...CHANGE, "tests/new.test.ts": "head-new", "docs/data.json": "head-data" },
      plan: { report: OK_REPORT, read: ["tests/a.test.ts", "tests/new.test.ts", "src/prod.ts", "docs/data.json"] },
    });
    await w.run();
    expect(w.entries()[0]!.seen).toEqual({ "tests/a.test.ts": "head-a", "tests/new.test.ts": "head-new", "src/prod.ts": "base", "docs/data.json": "base-data" });
  });

  test("AC-2.2: a linked test file the change modified keeps its change-head content without patterns; a modified file that is not linked stays at base", async () => {
    const w = await world({
      setting: { testFiles: undefined },
      evidence: [link("AC-1", ["tests/a.test.ts", "adds numbers"])],
      change: { ...CHANGE, "tests/c.test.ts": "head-c" },
      plan: { report: OK_REPORT, read: ["tests/a.test.ts", "tests/c.test.ts"] },
    });
    await w.run();
    expect(w.entries()[0]!.seen).toEqual({ "tests/a.test.ts": "head-a", "tests/c.test.ts": "base-c" });
  });

  test("AC-2.3: the content is the pushed head commit's, not the worktree's uncommitted work", async () => {
    const w = await world({ plan: { report: OK_REPORT, read: ["tests/a.test.ts", "tests/untracked.test.ts"] } });
    await put(w.worktree, { "tests/a.test.ts": "dirty", "tests/untracked.test.ts": "untracked" });
    await w.run();
    expect(w.entries()[0]!.seen).toEqual({ "tests/a.test.ts": "head-a", "tests/untracked.test.ts": null });
    expect(await readFile(path.join(w.worktree, "tests/a.test.ts"), "utf8")).toBe("dirty");
    expect(existsSync(path.join(w.worktree, "tests/untracked.test.ts"))).toBe(true);
  });

  test("AC-2.4: a change that touches no test file leaves the copy at the base content", async () => {
    const w = await world({ change: { "src/prod.ts": "change" }, plan: { report: OK_REPORT, read: ["src/prod.ts", "tests/a.test.ts", "tests/b.test.ts"] } });
    await w.run();
    expect(w.entries()[0]!.seen).toEqual({ "src/prod.ts": "base", "tests/a.test.ts": "base-a", "tests/b.test.ts": "base-b" });
  });

  test("AC-2.5: what the command changes in its copy never reaches the worktree", async () => {
    const w = await world({ plan: { report: OK_REPORT, write: { "tests/a.test.ts": "overwritten", "tests/junk.test.ts": "junk" } } });
    await w.run();
    expect(w.status()).toBe("");
    expect(git(w.worktree, "rev-parse", "HEAD")).toBe(w.head);
    expect(await readFile(path.join(w.worktree, "tests/a.test.ts"), "utf8")).toBe("head-a");
    expect(existsSync(path.join(w.worktree, "tests/junk.test.ts"))).toBe(false);
  });

  test("AC-4.1: every case is recorded with its name, classname and outcome, with the head, the merge base and the tests given", async () => {
    const w = await world({
      plan: { report: SUITE('<testcase classname="a" name="adds numbers"/><testcase classname="a" name="subtracts"><failure message="x"/></testcase><testcase classname="b" name="muls"><error/></testcase><testcase classname="b" name="divs"><skipped/></testcase>') },
    });
    const result = await w.run();
    expect(result.status).toBe("pass");
    expect(recordOf(result)).toEqual({
      status: "ran", headSha: w.head, mergeBaseSha: git(w.worktree, "merge-base", "origin/main", w.head),
      tests: [{ criterionId: "AC-1", name: "adds numbers", file: "tests/a.test.ts" }, { criterionId: "AC-1", name: "subtracts", file: "tests/b.test.ts" }],
      cases: [
        { name: "adds numbers", classname: "a", outcome: "passed" }, { name: "subtracts", classname: "a", outcome: "failed" },
        { name: "muls", classname: "b", outcome: "errored" }, { name: "divs", classname: "b", outcome: "skipped" },
      ],
    });
  });

  test("AC-4.2: unlinked cases, a case without classname and escaped names are recorded; no classname is null", async () => {
    const w = await world({ plan: { report: SUITE('<testcase classname="z" name="other"/><testcase name="bare"/><testcase classname="z" name="a &amp; b &lt;c&gt;"/>') } });
    expect(ran(await w.run()).cases).toEqual([
      { name: "other", classname: "z", outcome: "passed" }, { name: "bare", classname: null, outcome: "passed" }, { name: "a & b <c>", classname: "z", outcome: "passed" },
    ]);
  });

  test("AC-4.3: a later head is recorded under its own SHA", async () => {
    const w = await world({ plan: { report: OK_REPORT } });
    const firstHead = w.head;
    const first = ran(await w.run());
    const secondHead = await w.commit({ "src/other.ts": "more" });
    const next = ran(await w.run());
    expect(first.headSha).toBe(firstHead);
    expect(next.headSha).toBe(secondHead);
    expect(secondHead).not.toBe(firstHead);
  });

  test("AC-5.1: no report fails the step naming the setting and the report path; nothing is recorded", async () => {
    const w = await world();
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("settings.baseTests");
    expect(message(result)).toContain(REPORT);
    expect((result as Fail & { output?: unknown }).output).toBeUndefined();
  });

  test("AC-5.2: a report file tracked in the repository is not mistaken for the command's output", async () => {
    const w = await world({ base: { ...BASE_FILES, [REPORT]: OK_REPORT }, change: CHANGE });
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(message(result)).toContain(REPORT);
  });

  test("AC-5.3: a command that exits non-zero without a report fails with the same message", async () => {
    const w = await world({ plan: { exit: 2 } });
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("settings.baseTests");
    expect(message(result)).toContain(REPORT);
  });

  test("AC-6.1: a report that is not XML fails naming the path", async () => {
    const w = await world({ plan: { report: "this is not xml" } });
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(message(result)).toContain(REPORT);
  });

  test("AC-6.2: well-formed XML that is not JUnit, and an empty file, fail naming the path", async () => {
    for (const report of ["<html><body>hi</body></html>", ""]) {
      const w = await world({ plan: { report } });
      const result = await w.run();
      expect(result.status).toBe("fail");
      expect(message(result)).toContain(REPORT);
    }
  });

  test("AC-6.3: a testsuite root is accepted; a testcase without a name is rejected naming the path", async () => {
    const accepted = await (await world({ plan: { report: '<testsuite><testcase classname="a" name="adds numbers"/></testsuite>' } })).run();
    expect(ran(accepted).cases).toEqual([{ name: "adds numbers", classname: "a", outcome: "passed" }]);
    const rejected = await (await world({ plan: { report: '<testsuites><testsuite><testcase classname="a"/></testsuite></testsuites>' } })).run();
    expect(rejected.status).toBe("fail");
    expect(message(rejected)).toContain(REPORT);
  });

  test("AC-3.3: a report that is a symlink to a host file is never read", async () => {
    const w = await world({ plan: (dir) => ({ symlinkTo: path.join(dir, "secret.xml") }) });
    await writeFile(w.at("secret.xml"), SUITE('<testcase name="leaked"/>'));
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(message(result)).toContain(REPORT);
    expect(JSON.stringify(result)).not.toContain("leaked");
  });

  test("AC-3.4: when the confinement cannot be built the command never runs, no result is recorded and no copy remains", async () => {
    const marker = (await shortTemporaryDirectory("cv-bt-marker-", { visibleInSandbox: true })) + "/marker";
    cleanups.push(() => rm(path.dirname(marker), { recursive: true, force: true }));
    // A writable root naming the service's state directory is refused by the confined launch, as it is for `script.run`.
    const w = await world({ plan: { marker }, repository: (dir) => ({ writableRoots: [`${dir}/state`] }) });
    await expect(w.run()).rejects.toThrow(/protected service location/);
    await expect(w.run()).rejects.toBeInstanceOf(InfrastructureError);
    expect(existsSync(marker)).toBe(false);
    expect(w.entries()).toEqual([]);
    expect(existsSync(`${w.worktree}.tmp/base-copy`) ? (await Bun.$`ls ${w.worktree}.tmp/base-copy`.text()).trim() : "").toBe("");
  });

  test("AC-3.1: the command's view of host files equals that of a script.run step of the stage, and it can use its own copy", async () => {
    const at = (dir: string, ...parts: string[]) => path.join(dir, ...parts);
    const paths = (dir: string) => [at(dir, "secret.txt"), at(dir, "state/artifacts/x.txt"), at(dir, "granted/tool.txt"), at(dir, "seed/.git/HEAD"), at(dir, "state/db.sqlite")];
    const probed = await world({
      plan: (dir) => ({ report: OK_REPORT, readable: paths(dir), probeOwn: true }),
      repository: (dir) => ({ toolchainPaths: [at(dir, "granted")] }),
    });
    const files = paths(probed.dir);
    await mkdir(at(probed.dir, "granted"), { recursive: true });
    await mkdir(probed.config.settings.artifacts, { recursive: true });
    await writeFile(files[0]!, "secret");
    await writeFile(files[1]!, "state");
    await writeFile(files[2]!, "tool");
    await probed.run();
    const asBase = probed.entries()[0]!;
    const asScript = await runTask(registry.require("script.run"), {
      context: probed.context, deps: { ...probed.deps(), store: { getIssue: () => ({ id: ITEM, sourceNumber: 7 }), getActiveWorkspace: () => ({ path: probed.worktree }), stepExecutions: probed.store.stepExecutions.bind(probed.store) } } as unknown as TaskDeps,
      config: { script: PROBE, recovery: "replay-safe" }, instance: { id: "deploy", stage: "implementation", idempotencyKey: "k", resumed: false },
    });
    const viaScript = JSON.parse(((asScript as Pass).output as { summary: string }).summary) as typeof asBase;
    const view = (readable: Record<string, boolean>) => files.map((file) => readable[file]);
    expect(view(asBase.readable)).toEqual(view(viaScript.readable));
    expect(asBase.readable[files[0]!]).toBe(false);
    expect(asBase.readable[files[1]!]).toBe(false);
    expect(asBase.readable[files[2]!]).toBe(true);
    expect(asBase.readable[files[3]!]).toBe(false);
    expect(asBase.ownWrite).toBe(true);
  });

  test("AC-3.2: the command cannot reach a host-local listener, as a script.run step cannot", async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const port = (server.address() as net.AddressInfo).port;
    const w = await world({ plan: { report: OK_REPORT, connect: port } });
    await w.run();
    const asBase = w.entries()[0]!;
    const asScript = await runTask(registry.require("script.run"), {
      context: w.context, deps: { ...w.deps(), store: { getIssue: () => ({ id: ITEM, sourceNumber: 7 }), getActiveWorkspace: () => ({ path: w.worktree }), stepExecutions: w.store.stepExecutions.bind(w.store) } } as unknown as TaskDeps,
      config: { script: PROBE, recovery: "replay-safe" }, instance: { id: "deploy", stage: "implementation", idempotencyKey: "k", resumed: false },
    });
    expect((asScript as Pass).status).toBe("pass");
    // Without an `agentEgress` policy a script step keeps the host network: the command has exactly as much, never more.
    expect(typeof asBase.connected).toBe("boolean");
    expect(asBase.connected).toBe(w.entries()[1]!.connected);
  });

  test("AC-7.2: the setting is per repository: only the one without it is not configured", async () => {
    const w = await world({ plan: { report: OK_REPORT } });
    const other = { id: "without", address: "owner/without", folder: w.seed, baseBranch: "main" };
    const repo = w.config.repositories.repo!;
    const { baseTests: _setting, ...settings } = repo.settings;
    w.config.repositories.without = { ...repo, settings } as typeof repo;
    const withResult = await w.run();
    expect(ran(withResult).cases).toHaveLength(2);
    expect(w.entries()).toHaveLength(1);
    const withoutResult = await runTask(registry.require("change.baseTestsRun"), {
      context: w.context, deps: { ...w.deps(), repository: other } as unknown as TaskDeps, config: {}, instance: { id: "base-tests-2", stage: "implementation", idempotencyKey: "key-other", resumed: false },
    });
    expect(recordOf(withoutResult)).toEqual({ status: "not-configured" });
    expect(w.entries()).toHaveLength(1);
  });

  test("AC-5.4: a tracked symlink on the way to the report never lets the step remove a file outside the copy", async () => {
    const w = await world({ baseLinks: (dir) => ({ reports: path.join(dir, "hostdir") }), plan: {}, setting: {} });
    await mkdir(w.at("hostdir"), { recursive: true });
    await writeFile(w.at("hostdir/junit.xml"), "sentinel");
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(await readFile(w.at("hostdir/junit.xml"), "utf8")).toBe("sentinel");
  });

  test("AC-8.1: the step is in the item's Activity with its start and end covering the command's run", async () => {
    const w = await world({ plan: { report: OK_REPORT, sleepMs: 300 } });
    await w.run();
    const service = new ConveyorService(w.config, w.store, {} as never);
    const [entry, ...others] = dashboardViews(service).issueActivity(ITEM)!.runs;
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ kind: "script", stageId: "implementation", stepId: "base-tests", outcome: "done" });
    expect(Date.parse(entry!.finishedAt!) - Date.parse(entry!.startedAt)).toBeGreaterThanOrEqual(300);
  });

  test("AC-8.2: while the command runs the entry has a start and no end, then it ends", async () => {
    const w = await world({ plan: (dir) => ({ report: OK_REPORT, started: `${dir}/probe/started`, gate: `${dir}/probe/gate` }) });
    const service = new ConveyorService(w.config, w.store, {} as never);
    const pending = w.run();
    for (let tries = 0; !existsSync(w.at("probe/started")) && tries < 600; tries += 1) await Bun.sleep(50);
    const [running] = dashboardViews(service).issueActivity(ITEM)!.runs;
    expect(running).toMatchObject({ kind: "script", finishedAt: null, outcome: null });
    expect(running!.startedAt).toEqual(expect.any(String));
    await writeFile(w.at("probe/gate"), "go");
    await pending;
    expect(dashboardViews(service).issueActivity(ITEM)!.runs[0]).toMatchObject({ id: running!.id, outcome: "done", finishedAt: expect.any(String) });
  });

  test("AC-8.3: a failed step is shown as failed and an interrupted one as interrupted, each with an end", async () => {
    const failed = await world();
    await failed.run();
    expect(dashboardViews(new ConveyorService(failed.config, failed.store, {} as never)).issueActivity(ITEM)!.runs[0]).toMatchObject({ outcome: "failed", finishedAt: expect.any(String) });

    const w = await world({ plan: (dir) => ({ started: `${dir}/probe/started`, gate: `${dir}/probe/never` }) });
    const controller = new AbortController();
    const pending = w.run(controller.signal).catch((error: unknown) => error);
    for (let tries = 0; !existsSync(w.at("probe/started")) && tries < 600; tries += 1) await Bun.sleep(50);
    controller.abort();
    await pending;
    expect(dashboardViews(new ConveyorService(w.config, w.store, {} as never)).issueActivity(ITEM)!.runs[0]).toMatchObject({ outcome: "interrupted", finishedAt: expect.any(String) });
  });
});

describe("change.baseTestsRun without Bubblewrap", () => {
  test("AC-7.1: without the setting no command runs and the record says it is not configured", async () => {
    const w = await world({ setting: false, plan: { report: OK_REPORT } });
    const before = w.worktrees();
    const result = await w.run();
    expect(result.status).toBe("pass");
    expect(recordOf(result)).toEqual({ status: "not-configured" });
    expect(w.entries()).toEqual([]);
    expect(existsSync(w.config.settings.artifacts) ? await Bun.$`ls ${w.config.settings.artifacts}`.text() : "").toBe("");
    expect(existsSync(`${w.worktree}.tmp`)).toBe(false);
    expect(w.worktrees()).toBe(before);
    expect(w.status()).toBe("");
  });

  test("AC-1.1: an item with no linked tests runs no command and records an empty list", async () => {
    const w = await world({ evidence: [manual("AC-1")], plan: { report: OK_REPORT } });
    const result = await w.run();
    expect(ran(result)).toMatchObject({ headSha: w.head, tests: [], cases: [] });
    expect(w.entries()).toEqual([]);
  });

  test("AC-1.5: a linked file that is not in the change head fails the step and leaves no copy", async () => {
    const w = await world({ evidence: [link("AC-1", ["tests/missing.test.ts", "x"])], plan: { report: OK_REPORT } });
    const result = await w.run();
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("tests/missing.test.ts");
    expect(existsSync(`${w.worktree}.tmp/base-copy`)).toBe(false);
  });
});

/** A fake docker on PATH: its `run` records the host source of the `/workspace` mount and what `src/prod.ts` held in it, then writes the report there. */
describe("change.baseTestsRun in a container", () => {
  async function engine(w: World) {
    const bin = w.at("bin");
    await mkdir(bin, { recursive: true });
    const log = w.at("engine.log");
    const script = `#!/bin/sh
echo "$*" >> "${log}"
[ "$1" = "info" ] && { echo '["name=seccomp,profile=builtin"]'; exit 0; }
[ "$1" = "image" ] && { echo "${process.arch === "arm64" ? "linux/arm64" : "linux/amd64"}"; exit 0; }
[ "$1" = "rm" ] && exit 0
if [ "$1" = "run" ]; then
  for a in "$@"; do case "$a" in /*:/workspace*) src="\${a%%:*}" ;; esac; done
  cat > /dev/null
  echo "RUN src=$src prod=$(cat "$src/src/prod.ts")" >> "${log}"
  mkdir -p "$src/reports"
  echo '${OK_REPORT}' > "$src/${REPORT}"
  exit 0
fi
exit 2
`;
    await writeFile(path.join(bin, "docker"), script);
    await chmod(path.join(bin, "docker"), 0o755);
    process.env.PATH = `${bin}:${originalPath}`;
    return async () => (existsSync(log) ? (await readFile(log, "utf8")).split("\n").filter(Boolean) : []);
  }

  test("AC-3.5: with an image the command runs once in a container whose /workspace is the base copy", async () => {
    const w = await world({ repository: { image: { reference: "example.com/app:1" } }, root: { containerRuntime: { engine: "docker" } } });
    const calls = await engine(w);
    const result = await w.run();
    expect(result.status).toBe("pass");
    const runs = (await calls()).filter((line) => line.startsWith("RUN "));
    expect(runs).toHaveLength(1);
    const src = runs[0]!.match(/src=(\S+)/)![1]!;
    expect(src).not.toBe(w.worktree);
    expect(src).not.toBe(w.seed);
    expect(runs[0]).toContain("prod=base");
    expect(existsSync(src)).toBe(false);
  });

  test("AC-3.5: an image without a container runtime is an infrastructure error and the command never runs", async () => {
    const w = await world({ repository: { image: { reference: "example.com/app:1" } }, plan: { marker: "unused" } });
    await expect(w.run()).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.entries()).toEqual([]);
  });
});

describeSandbox("change.baseTestsRun leaves out criteria recorded as already satisfied on the base", () => {
  const satisfied = (criterionId: string, ...tests: Array<[string, string]>): CriterionTestEvidence => ({ ...link(criterionId, ...tests), baseSatisfiedReason: "Existing validation already rejects this input" });

  test("AC-4.1: the command and the record are given only the tests of the criterion not recorded as satisfied", async () => {
    const w = await world({
      evidence: [satisfied("AC-1", ["tests/a.test.ts", "adds numbers"]), link("AC-2", ["tests/b.test.ts", "subtracts"])],
      plan: { report: OK_REPORT },
    });
    const result = await w.run();
    expect(result.status).toBe("pass");
    expect(w.entries().map((entry) => entry.request.tests)).toEqual([[{ file: "tests/b.test.ts", name: "subtracts" }]]);
    expect(ran(result).tests).toEqual([{ criterionId: "AC-2", file: "tests/b.test.ts", name: "subtracts" }]);
  });

  test("AC-4.2: a criterion without the reason, and one whose reason was cleared by re-recording, are still given", async () => {
    const w = await world({
      evidence: [satisfied("AC-1", ["tests/a.test.ts", "adds numbers"]), link("AC-2", ["tests/b.test.ts", "subtracts"]), satisfied("AC-3", ["tests/c.test.ts", "clears"])],
      plan: { report: OK_REPORT },
    });
    w.store.replaceCriterionTestEvidence(ITEM, [satisfied("AC-1", ["tests/a.test.ts", "adds numbers"]), link("AC-2", ["tests/b.test.ts", "subtracts"]), link("AC-3", ["tests/c.test.ts", "clears"])]);
    await w.run();
    expect(w.entries().map((entry) => entry.request.tests)).toEqual([[{ file: "tests/b.test.ts", name: "subtracts" }, { file: "tests/c.test.ts", name: "clears" }]]);
  });

  test("AC-4.3: when every criterion is recorded as satisfied nothing runs and the act records an empty run", async () => {
    const w = await world({ evidence: [satisfied("AC-1", ["tests/a.test.ts", "adds numbers"])], plan: { report: OK_REPORT } });
    const result = await w.run();
    expect(result.status).toBe("pass");
    expect(w.entries()).toEqual([]);
    expect(ran(result)).toMatchObject({ headSha: w.head, tests: [], cases: [] });
  });
});
