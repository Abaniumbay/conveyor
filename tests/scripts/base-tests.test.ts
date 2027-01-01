import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConveyorStore, type CriterionTestEvidence } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { junitCases, matchJunitCase, type JunitCase } from "../../src/tasks/change-criteria";
import type { BaseTestsRecord } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { load } from "../config/run-access-fixture";
import { hostContainerBackend } from "../support/host-container-backend";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(120_000);

const SCRIPT = path.join(import.meta.dir, "../../scripts/base-tests.ts");
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function folder(files: Record<string, string>) {
  const dir = await shortTemporaryDirectory("cv-sbt-", { visibleInSandbox: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await put(dir, files);
  return dir;
}
async function put(dir: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
}
function git(cwd: string, ...args: string[]): string {
  const out = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stderr: "pipe" });
  if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr.toString()}`);
  return out.stdout.toString().trim();
}
async function runScript(cwd: string, tests: Array<{ file: string; name: string }>, report = "reports/junit.xml") {
  const child = Bun.spawn(["bun", "run", SCRIPT], { cwd, stdin: new Blob([JSON.stringify({ tests, report })]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code, report: path.join(cwd, report) };
}
async function cases(file: string): Promise<JunitCase[]> {
  const parsed = junitCases(await readFile(file, "utf8"), file);
  if (!Array.isArray(parsed)) throw new Error(parsed.error);
  return parsed;
}
const NO_DEPENDENCIES = { "package.json": JSON.stringify({ name: "fixture" }) };
const marking = (names: string[]) =>
  `import { test, describe } from "bun:test";\nimport { appendFileSync } from "node:fs";\nconst mark = (name: string) => appendFileSync("marker.txt", name + "\\n");\n${names.join("\n")}\n`;

describe("scripts/base-tests.ts", () => {
  test("AC-1.1: the script runs exactly the given tests and writes one uniquely matching case per given test", async () => {
    const dir = await folder({
      ...NO_DEPENDENCIES,
      "tests/a.test.ts": marking([
        'test("adds (x)", () => mark("adds (x)"));',
        'test("adds (x) more", () => mark("adds (x) more"));',
        'test("adds", () => mark("adds"));',
        'test("aXb", () => mark("aXb"));',
        'test("a.b", () => mark("a.b"));',
        'describe("outer", () => { describe("inner", () => { test("deep [a].b+c*d$", () => mark("deep")); }); });',
        'test("not deep [a].b+c*d$", () => mark("not deep"));',
        'test("other", () => mark("other"));',
      ]),
      "tests/b.test.ts": marking(['test("untouched", () => mark("untouched"));']),
    });
    const names = ["adds (x)", "a.b", "deep [a].b+c*d$", "adds"];
    const result = await runScript(dir, names.map((name) => ({ file: "tests/a.test.ts", name })));
    expect(result.code).toBe(0);
    expect((await readFile(path.join(dir, "marker.txt"), "utf8")).split("\n").filter(Boolean).sort()).toEqual(["a.b", "adds", "adds (x)", "deep"]);
    const reported = await cases(result.report);
    expect(reported).toHaveLength(4);
    for (const name of names) {
      const matched = matchJunitCase(name, reported);
      expect(matched).toHaveLength(1);
      expect(matched[0]!.outcome).toBe("passed");
    }
  });

  test("AC-2.1: passed, failed, unloadable file and missing test each have a case and the report covers all given tests", async () => {
    const dir = await folder({
      ...NO_DEPENDENCIES,
      "tests/ok.test.ts": 'import { test } from "bun:test";\ntest("passes", () => {});\ntest("fails", () => { throw new Error("no"); });\n',
      "tests/broken.test.ts": 'import "./no-such-module";\nimport { test } from "bun:test";\ntest("needs module", () => {});\n',
    });
    const result = await runScript(dir, [
      { file: "tests/ok.test.ts", name: "passes" }, { file: "tests/ok.test.ts", name: "fails" },
      { file: "tests/broken.test.ts", name: "needs module" }, { file: "tests/ok.test.ts", name: "ghost" },
    ]);
    expect(result.code).toBe(0);
    const reported = await cases(result.report);
    expect(reported).toHaveLength(4);
    const outcome = (name: string) => { const matched = matchJunitCase(name, reported); expect(matched).toHaveLength(1); return matched[0]!.outcome; };
    expect(outcome("passes")).toBe("passed");
    expect(outcome("fails")).toBe("failed");
    expect(outcome("needs module")).toBe("failed");
    expect(outcome("ghost")).toBe("failed");
  });

  test("AC-3.1: a folder without node_modules gets its dependencies installed before the tests run", async () => {
    const root = await folder({
      "dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js" }),
      "dep/index.js": "module.exports = 42;\n",
      "app/package.json": JSON.stringify({ name: "app", dependencies: { dep: "file:../dep" } }),
      "app/tests/dep.test.ts": 'import { expect, test } from "bun:test";\nimport dep from "dep";\ntest("uses the dependency", () => { expect(dep).toBe(42); });\n',
    });
    const app = path.join(root, "app");
    const setup = Bun.spawnSync(["bun", "install"], { cwd: app, stderr: "pipe" });
    expect(setup.exitCode).toBe(0);
    await rm(path.join(app, "node_modules"), { recursive: true, force: true });
    const result = await runScript(app, [{ file: "tests/dep.test.ts", name: "uses the dependency" }]);
    expect(result.code).toBe(0);
    expect(existsSync(path.join(app, "node_modules/dep"))).toBe(true);
    const reported = await cases(result.report);
    expect(matchJunitCase("uses the dependency", reported).map((found) => found.outcome)).toEqual(["passed"]);
  });

  test("AC-3.2: a failed dependency install exits non-zero, says so, runs no test and writes no report", async () => {
    const dir = await folder({
      "package.json": JSON.stringify({ name: "fixture", dependencies: { dep: "file:../missing-dir" } }),
      "bun.lock": "",
      "tests/a.test.ts": marking(['test("writes", () => mark("writes"));']),
    });
    const result = await runScript(dir, [{ file: "tests/a.test.ts", name: "writes" }]);
    expect(result.code).not.toBe(0);
    expect(result.stderr + result.stdout).toMatch(/dependency install failed/i);
    expect(existsSync(path.join(dir, "marker.txt"))).toBe(false);
    expect(existsSync(result.report)).toBe(false);
  });
});

describe("scripts/base-tests.ts through the base-test tasks", () => {
  test("AC-4: linked tests through the real base-test tasks", async () => {
    const registry = createTaskRegistry();
    const dir = await shortTemporaryDirectory("cv-sbt-", { visibleInSandbox: true });
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const at = (...parts: string[]) => path.join(dir, ...parts);
    const origin = at("origin.git");
    const seed = at("seed");
    const worktree = at("state/workspaces/wt");
    git(dir, "init", "-q", "--bare", "-b", "main", origin);
    await put(seed, { ...NO_DEPENDENCIES, "src/math.ts": "export const one = 1;\nexport const double = (n: number) => n + n;\n" });
    git(seed, "init", "-q", "-b", "main");
    git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "base");
    git(seed, "remote", "add", "origin", origin); git(seed, "push", "-q", "origin", "main");
    await mkdir(path.dirname(worktree), { recursive: true });
    git(dir, "clone", "-q", origin, worktree);
    git(worktree, "checkout", "-q", "-b", "feature");
    await put(worktree, {
      "src/math.ts": "export const one = 1;\nexport const double = (n: number) => n + n;\nexport const triple = (n: number) => 3 * n;\n",
      "tests/math.test.ts": 'import { expect, test } from "bun:test";\nimport * as math from "../src/math";\n'
        + 'test("adds one to one", () => { expect(math.one + 1).toBe(2); });\n'
        + 'test("triples", () => { expect(math.triple(2)).toBe(6); });\n',
    });
    git(worktree, "add", "-A"); git(worktree, "commit", "-q", "-m", "change"); git(worktree, "push", "-q", "origin", "feature");
    const head = git(worktree, "rev-parse", "HEAD");

    // The settings block of the docs, with the command made absolute.
    const docs = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const section = docs.slice(docs.indexOf("### Base-test run"));
    const block = /```yaml\n([\s\S]*?)```/.exec(section)![1]!;
    const baseTests = (Bun.YAML.parse(block) as { repositories: { "my-app": { settings: { baseTests: Record<string, unknown> } } } }).repositories["my-app"].settings.baseTests;
    expect(baseTests.command).toBe("./scripts/base-tests.ts");
    const config = await load({
      root: { artifacts: at("state/artifacts"), database: at("state/db.sqlite"), logs: at("state/logs"), workspaces: at("state/workspaces"), interruptGrace: "30s", containerRuntime: { engine: "podman" } },
      repositories: { repo: { settings: { image: { reference: "example.com/app:1" }, baseTests: { ...baseTests, command: SCRIPT } } } },
    });
    const store = await ConveyorStore.open(at("state/db.sqlite"));
    cleanups.push(() => store.close());
    const item = "github:owner/repo#7";
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: seed, configHash: "h" });
    store.upsertIssue({ id: item, repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title: "T", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-22T00:00:00Z" });
    store.setIssueProjection(item, { stage: "implementation", state: "active", warning: null });
    const enrollment = store.activateEnrollment(item);
    store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: worktree, branch: "feature", status: "active" });
    const link = (criterionId: string, name: string): CriterionTestEvidence => ({
      criterionId, manual: false, tests: [{ file: "tests/math.test.ts", name }], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-12-22T00:00:00Z",
    });
    const deps = { store, config, repository: { id: "repo", address: "owner/repo", folder: seed, baseBranch: "main" }, issueId: item, execution: hostContainerBackend, codeHost: { async getChange() { return { headSha: head }; } } } as unknown as TaskDeps;
    const repositoryContext = { id: "repo", address: "owner/repo", folder: seed, baseBranch: "main", ciMode: "disabled", systemLabels: [] };
    const act = () => runTask(registry.require("change.baseTestsRun"), {
      context: { repository: repositoryContext, run: { stage: "implementation", attempt: 1, taskInstanceId: "base-tests" } } as never,
      deps, config: {}, instance: { id: "base-tests", stage: "implementation", idempotencyKey: `key-${crypto.randomUUID()}`, resumed: false },
    });
    const check = async (acted: TaskResult) => runTask(registry.require("change.baseTestsFailed"), {
      context: { change: { ref: { provider: "github", id: "github:owner/repo#pr-5", number: 5 }, headSha: head }, baseTests: (acted as Extract<TaskResult, { status: "pass" }>).output as BaseTestsRecord } as never,
      deps, config: {}, instance: { id: "baseTestsFailed", stage: "implementation", idempotencyKey: "k", resumed: false },
    });

    // AC-4.1: a test that passes on the base fails the check, alone.
    store.replaceCriterionTestEvidence(item, [link("AC-1", "adds one to one"), link("AC-2", "triples")]);
    const first = await act();
    expect(first.status).toBe("pass");
    const failed = await check(first);
    expect(failed.status).toBe("fail");
    const text = (failed as Extract<TaskResult, { status: "fail" }>).message;
    expect(text).toContain("AC-1");
    expect(text).toContain("adds one to one");
    expect(text).toContain("tests/math.test.ts");
    expect(text).not.toContain("AC-2");
    expect(text).not.toContain("triples");

    // AC-4.2: when every linked test needs the change, the check passes.
    store.replaceCriterionTestEvidence(item, [{ ...link("AC-1", "adds one to one"), manual: true, tests: [] }]);
    const second = await act();
    const passed = await check(second);
    expect(passed.status, JSON.stringify(passed)).toBe("pass");
    expect((passed as Extract<TaskResult, { status: "pass" }>).output).toMatchObject({ baseRun: "recorded" });
    const record = (second as Extract<TaskResult, { status: "pass" }>).output as Extract<BaseTestsRecord, { status: "ran" }>;
    expect(record.cases.filter((found) => found.name === "triples").map((found) => found.outcome)).toEqual(["failed"]);
  });
});
