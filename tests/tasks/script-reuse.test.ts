// A `script.run` step that opted in with `reuse: unchanged-inputs` takes its last success again while nothing it depends
// on changed. Real Git worktrees, a real store on a SQLite file and real script processes; only the clock of the changes is
// the test's own.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { chmodSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TaskConfigError, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";

export const REUSE = "unchanged-inputs";
const registry = createTaskRegistry();
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A script that logs each launch outside the worktree, then answers by the flag file `flag`: failure, exit 3, a sleep, or success. */
const countingScript = (log: string, flag: string, extra = "") => `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "run\\n");
await Bun.stdin.text();
const mode = existsSync(${JSON.stringify(flag)}) ? readFileSync(${JSON.stringify(flag)}, "utf8").trim() : "";
if (mode === "fail") { console.log(JSON.stringify({ outcome: "failure", summary: "bad", reason: "two tests failed" })); process.exit(0); }
if (mode === "exit") process.exit(3);
if (mode === "sleep") { setInterval(() => {}, 1000); await new Promise(() => {}); }
${extra}
console.log(JSON.stringify({ outcome: "success", summary: "checked" }));
`;

type Config = Record<string, unknown>;

async function world(options: { reuse?: boolean; settings?: Config; levels?: Config; issues?: string[]; origin?: boolean; baseBranch?: string } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-reuse-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const outside = path.join(root, "outside");
  await mkdir(outside);
  const log = path.join(outside, "log");
  const flag = path.join(outside, "flag");
  const script = path.join(outside, "check.ts");
  await writeFile(script, countingScript(log, flag));
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  cleanups.push(() => store.close());
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: path.join(root, "repo-folder"), configHash: "h" });

  const worktree = async (name: string, issue: string, from?: string) => {
    const folder = path.join(root, name);
    if (from) cpSync(from, folder, { recursive: true });
    else {
      await mkdir(folder);
      git(folder, "init", "-q", "-b", "main");
      await writeFile(path.join(folder, "README.md"), "aaaa");
      await writeFile(path.join(folder, "tools.txt"), "tools");
      await writeFile(path.join(folder, ".gitignore"), "cache/\n");
      git(folder, "add", "-A");
      git(folder, "commit", "-q", "-m", "first");
    }
    store.upsertIssue({ id: issue, repositoryId: "repo", sourceNumber: Number(issue.slice(1)), sourceUrl: `https://x/${issue}`, title: "t", body: "b", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    const enrollment = store.activateEnrollment(issue);
    store.recordWorkspace({ id: `w-${issue}`, enrollmentId: enrollment.id, path: folder, branch: `conveyor/${issue}`, status: "active" });
    return folder;
  };
  const repo = await worktree("worktree", "i1");
  const other = options.issues?.includes("i2") ? await worktree("worktree-2", "i2", repo) : null;
  let attempts = 0;
  let current = { script, settings: options.settings, levels: options.levels };
  const deps = (issueId: string, signal?: AbortSignal) => ({
    store,
    config: { settings: { interruptGraceMs: 100 }, ...current.levels },
    repository: { id: "repo", address: "o/r", folder: path.join(root, "repo-folder"), baseBranch: options.baseBranch ?? "main" },
    issueId, ...(signal ? { signal } : {}),
  }) as unknown as TaskDeps;
  const run = (extra: { id?: string; issue?: string; signal?: AbortSignal; config?: Config; key?: string; resumed?: boolean; epoch?: number } = {}) => {
    attempts += 1;
    const id = extra.id ?? "check";
    return runTask(registry.require("script.run"), {
      context: { run: { stage: "implementation", attempt: attempts, taskInstanceId: id, feedback: null, ...(extra.epoch === undefined ? {} : { stageEpoch: extra.epoch }) } } as never,
      deps: deps(extra.issue ?? "i1", extra.signal),
      config: { script: current.script, recovery: "replay-safe", sandbox: false, ...(options.reuse === false ? {} : { reuse: REUSE }), ...(current.settings ? { settings: current.settings } : {}), ...extra.config },
      instance: { id, stage: "implementation", idempotencyKey: extra.key ?? `key-${attempts}`, resumed: extra.resumed ?? false },
    });
  };
  return {
    run, repo, other, root, database: path.join(root, "db.sqlite"), store, outside, flag, script, git: (...args: string[]) => git(repo, ...args),
    launches: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0),
    write: (name: string, text: string) => writeFileSync(path.join(repo, name), text),
    events: (type: string, issueId = "i1") => store.events().read({ issueId, limit: 1_000 }).filter((event) => event.type === type),
    relevel: (levels: Config, settings?: Config) => { current = { ...current, levels, settings }; },
    rewrite: (text: string) => writeFileSync(script, text),
    log,
  };
}
type Pass = Extract<TaskResult, { status: "pass" }>;
const output = (result: TaskResult) => (result as Pass).output as ScriptContext["results"][string];

describe("script.run reuse: what is reused", () => {
  test("a step with unchanged inputs is not launched again, and its result is the original one [AC-1.1]", async () => {
    const w = await world();
    const first = await w.run();
    const second = await w.run();
    expect(w.launches()).toBe(1);
    expect(first.status).toBe("pass");
    expect(second.status).toBe("pass");
    expect(output(second).passed).toBe(true);
    expect(output(second).summary).toBe(output(first).summary);
  });

  test("a reused result is a full result that script.succeeded accepts [AC-2.2]", async () => {
    const w = await world();
    const first = output(await w.run());
    const reused = output(await w.run());
    expect(w.launches()).toBe(1);
    expect(reused).toEqual(first);
    expect(reused).toMatchObject({ passed: true, summary: "checked" });
    expect(reused.outputTail).toContain("checked");
    const gate = await runTask(registry.require("script.succeeded"), {
      context: { script: { results: { check: reused } } } as never, deps: undefined as never, config: { run: "check" },
      instance: { id: "gate", stage: "implementation", idempotencyKey: "g", resumed: false },
    });
    expect(gate.status).toBe("pass");
  });

  test("a step without the reuse setting runs on every attempt [AC-21.1]", async () => {
    const w = await world({ reuse: false });
    await w.run();
    await w.run();
    await w.run();
    expect(w.launches()).toBe(3);
  });

  test("a step without the reuse setting leaves no reuse trace [AC-22.2]", async () => {
    const w = await world({ reuse: false });
    await w.run();
    await w.run();
    expect(w.events("step.reused")).toEqual([]);
    expect(w.store.stepExecutions().ofItem("i1").filter((execution) => execution.reusedFrom !== null)).toEqual([]);
  });
});

describe("script.run reuse: the code inputs", () => {
  test("a different HEAD commit with the same tree runs the step again [AC-3.1]", async () => {
    const w = await world();
    await w.run();
    w.git("commit", "--allow-empty", "-q", "-m", "next");
    expect((await w.run()).status).toBe("pass");
    expect(w.launches()).toBe(2);
  });

  test("moving HEAD to another existing commit runs the step again [AC-3.2]", async () => {
    const w = await world();
    const first = w.git("rev-parse", "HEAD");
    w.write("README.md", "bbbb");
    w.git("commit", "-q", "-am", "second");
    await w.run();
    w.git("checkout", "-q", "--detach", first);
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("an unstaged change of the same size runs the step again [AC-4.1]", async () => {
    const w = await world();
    await w.run();
    w.write("README.md", "bbbb");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("a dirty worktree is reused until its contents change again [AC-4.2]", async () => {
    const w = await world();
    w.write("README.md", "bbbb");
    await w.run();
    await w.run();
    expect(w.launches()).toBe(1);
    w.write("README.md", "cccc");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("a staged change runs the step again [AC-5.1]", async () => {
    const w = await world();
    await w.run();
    w.write("README.md", "staged");
    w.git("add", "README.md");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("staged contents alone count when the worktree file is back to HEAD's [AC-5.2]", async () => {
    const w = await world();
    await w.run();
    w.write("README.md", "staged");
    w.git("add", "README.md");
    w.write("README.md", "aaaa");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("a deleted tracked file runs the step again [AC-6.1]", async () => {
    const w = await world();
    await w.run();
    rmSync(path.join(w.repo, "tools.txt"));
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("a staged deletion runs the step again [AC-6.2]", async () => {
    const w = await world();
    await w.run();
    w.git("rm", "-q", "tools.txt");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("a new untracked file runs the step again [AC-7.1]", async () => {
    const w = await world();
    await w.run();
    w.write("new.txt", "new");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("changed contents of an untracked file of the same size run the step again [AC-8.1]", async () => {
    const w = await world();
    w.write("scratch.txt", "one");
    await w.run();
    w.write("scratch.txt", "two");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("an untracked file that did not change is reused [AC-8.2]", async () => {
    const w = await world();
    w.write("scratch.txt", "one");
    await w.run();
    await w.run();
    await w.run();
    expect(w.launches()).toBe(1);
  });

  test("removing an untracked file runs the step again [AC-9.1]", async () => {
    const w = await world();
    w.write("scratch.txt", "one");
    await w.run();
    rmSync(path.join(w.repo, "scratch.txt"));
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("changes only to ignored files keep the success [AC-10.1]", async () => {
    const w = await world();
    await mkdir(path.join(w.repo, "cache"));
    w.write("cache/a.bin", "1");
    expect(w.git("status", "--porcelain")).toBe("");
    const first = output(await w.run());
    w.write("cache/a.bin", "2");
    w.write("cache/b.bin", "3");
    const second = output(await w.run());
    expect(w.launches()).toBe(1);
    expect(second).toEqual(first);
  });

  test("the script's own content counts, at the same path outside the worktree [AC-12.1]", async () => {
    const w = await world();
    await w.run();
    w.rewrite(`${readFileSync(w.script, "utf8")}\n// changed\n`);
    await w.run();
    expect(w.launches()).toBe(2);
  });
});

describe("script.run reuse: the merge base", () => {
  /** origin main at A; the item branch has B and C on top; the clone knows origin/main at A. */
  async function based() {
    const w = await world();
    const bare = path.join(w.root, "origin.git");
    git(w.root, "init", "-q", "--bare", "-b", "main", bare);
    git(w.repo, "branch", "-m", "conveyor/i1");
    git(w.repo, "remote", "add", "origin", bare);
    git(w.repo, "push", "-q", "origin", "HEAD:refs/heads/main");
    git(w.repo, "fetch", "-q", "origin");
    for (const name of ["b", "c"]) { w.write(`${name}.txt`, name); git(w.repo, "add", "-A"); git(w.repo, "commit", "-q", "-m", name); }
    const other = path.join(w.root, "other");
    git(w.root, "clone", "-q", bare, other);
    return { w, bare, other };
  }

  test("a new merge base with the base branch runs the step again though HEAD is the same [AC-11.1]", async () => {
    const { w, other } = await based();
    await w.run();
    const head = w.git("rev-parse", "HEAD");
    // The item's first commit reaches origin main: the merge base moves from A to B.
    git(w.repo, "push", "-q", "origin", `${head}~1:refs/heads/main`);
    git(w.repo, "fetch", "-q", "origin");
    expect(w.git("rev-parse", "HEAD")).toBe(head);
    expect(w.git("status", "--porcelain")).toBe("");
    await w.run();
    expect(w.launches()).toBe(2);
    expect(other).toBeString();
  });

  test("base branch movement that leaves the merge base alone keeps the success [AC-11.2]", async () => {
    const { w, other } = await based();
    await w.run();
    writeFileSync(path.join(other, "d.txt"), "d");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "d");
    git(other, "push", "-q", "origin", "main");
    git(w.repo, "fetch", "-q", "origin");
    await w.run();
    expect(w.launches()).toBe(1);
  });
});

describe("script.run reuse: the step's configuration", () => {
  test("a changed step environment value runs the step again [AC-15.1]", async () => {
    const w = await world({ settings: { environment: { MODE: "fast" } } });
    await w.run();
    w.relevel({}, { environment: { MODE: "slow" } });
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("a changed interpreter runs the step again [AC-15.2]", async () => {
    const w = await world();
    await w.run({ config: { interpreter: ["bun", "run"] } });
    await w.run({ config: { interpreter: ["bun", "--silent", "run"] } });
    expect(w.launches()).toBe(2);
  });

  test.each([
    ["the root", (value: string) => ({ settings: { interruptGraceMs: 100, environment: { PATH: null, TOKEN_MODE: value } } })],
    ["the repository", (value: string) => ({ repositories: { repo: { settings: { environment: { TOKEN_MODE: value } } } } })],
    ["the stage", (value: string) => ({
      repositories: { repo: { pipeline: "p" } },
      pipelines: { p: { stages: [{ id: "implementation", actions: [], settings: { environment: { TOKEN_MODE: value } } }] } },
    })],
  ])("a changed inherited environment value of %s runs the step again [AC-16.1]", async (_level, levels) => {
    const w = await world({ levels: levels("a") });
    await w.run();
    w.relevel(levels("a"));
    await w.run();
    expect(w.launches()).toBe(1);
    w.relevel(levels("b"));
    await w.run();
    expect(w.launches()).toBe(2);
  });
});

describe("script.run reuse: what is never reused", () => {
  test("a script-level failure is not reused [AC-17.1]", async () => {
    const w = await world();
    writeFileSync(w.flag, "fail");
    expect(output(await w.run()).passed).toBe(false);
    rmSync(w.flag);
    expect(output(await w.run()).passed).toBe(true);
    expect(w.launches()).toBe(2);
  });

  test("a nonzero exit is not reused [AC-18.1]", async () => {
    const w = await world();
    writeFileSync(w.flag, "exit");
    await expect(w.run()).rejects.toBeInstanceOf(InfrastructureError);
    rmSync(w.flag);
    expect((await w.run()).status).toBe("pass");
    expect(w.launches()).toBe(2);
  });

  test("an interrupted run is not reused [AC-19.1]", async () => {
    const w = await world();
    writeFileSync(w.flag, "sleep");
    const stop = new AbortController();
    const running = w.run({ signal: stop.signal });
    while (w.launches() === 0) await Bun.sleep(20);
    stop.abort();
    await running.catch(() => undefined);
    expect(w.store.stepExecutions().ofItem("i1")[0]?.outcome).toBe("interrupted");
    rmSync(w.flag);
    expect(output(await w.run()).passed).toBe(true);
    expect(w.launches()).toBe(2);
  });

  test("an opted-in step left unfinished by a restart is not a success to reuse [AC-19.2]", async () => {
    const w = await world();
    // The service stopped while the step ran: its execution is left unfinished and no success was kept.
    w.store.stepExecutions().start({ itemId: "i1", stageId: "implementation", stepId: "check", attemptKey: "key-1", kind: "script", machine: { kind: "coordinator" } });
    w.store.close();
    const reopened = await ConveyorStore.open(w.database);
    cleanups.push(() => reopened.close());
    // The service's own start-up recovery of what a stop left running.
    reopened.recoverInterruptedExecutions("h");
    const result = await runTask(registry.require("script.run"), {
      context: { run: { stage: "implementation", attempt: 2, taskInstanceId: "check", feedback: null } } as never,
      deps: { store: reopened, config: { settings: { interruptGraceMs: 100 } }, repository: { id: "repo", address: "o/r", folder: path.join(w.root, "repo-folder"), baseBranch: "main" }, issueId: "i1" } as unknown as TaskDeps,
      config: { script: w.script, recovery: "replay-safe", sandbox: false, reuse: REUSE },
      instance: { id: "check", stage: "implementation", idempotencyKey: "key-2", resumed: false },
    });
    expect(output(result).passed).toBe(true);
    expect(w.launches()).toBe(1);
    expect(reopened.stepExecutions().ofItem("i1").map((execution) => execution.outcome).sort()).toEqual(["done", "interrupted"]);
    expect(reopened.events().read({ issueId: "i1", limit: 100 }).filter((event) => event.type === "step.reused")).toEqual([]);
  });

  test("a success of another item with identical inputs is not reused [AC-23.1]", async () => {
    const w = await world({ issues: ["i1", "i2"] });
    await w.run();
    await w.run({ issue: "i2" });
    expect(w.launches()).toBe(2);
    await w.run({ issue: "i2" });
    expect(w.launches()).toBe(2);
  });

  test("a success of another step instance of the item is not reused [AC-24.1]", async () => {
    const w = await world();
    await w.run({ id: "check" });
    await w.run({ id: "verify" });
    expect(w.launches()).toBe(2);
    await w.run({ id: "verify" });
    expect(w.launches()).toBe(2);
  });
});

describe("script.run reuse: what the check can read and what it was run by", () => {
  const attributes = async (w: Awaited<ReturnType<typeof world>>) => {
    w.write(".gitattributes", "*.txt text\n");
    w.write("lines.txt", "a\nb\n");
    w.git("add", "-A");
    w.git("commit", "-q", "-m", "attributes");
  };

  test("changing only the line endings of a tracked file runs the step again", async () => {
    const w = await world();
    await attributes(w);
    await w.run();
    w.write("lines.txt", "a\r\nb\r\n");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("changing only the line endings of an untracked file runs the step again", async () => {
    const w = await world();
    await attributes(w);
    w.write("scratch.txt", "a\nb\n");
    await w.run();
    w.write("scratch.txt", "a\r\nb\r\n");
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("fingerprinting writes nothing into the repository's object database", async () => {
    const w = await world();
    w.write("secret.env", "TOKEN=hunter2-not-for-the-database\n");
    const objects = () => w.git("cat-file", "--batch-all-objects", "--batch-check");
    const before = objects();
    await w.run();
    await w.run();
    expect(w.launches()).toBe(1);
    expect(w.events("step.reused")).toHaveLength(1);
    expect(objects()).toBe(before);
  });

  test("a file whose name is not valid UTF-8 cannot be proved unchanged: the step runs every time", async () => {
    const w = await world();
    const odd = Buffer.concat([Buffer.from(`${w.repo}/`), Buffer.from([0x66, 0xff])]);
    writeFileSync(odd, "one");
    await w.run();
    writeFileSync(odd, "two");
    await w.run();
    expect(w.launches()).toBe(2);
    expect(w.events("step.reused")).toEqual([]);
  });

  test("a submodule is not part of the state: the step runs every time", async () => {
    const w = await world();
    const nested = path.join(w.root, "nested");
    await mkdir(nested);
    git(nested, "init", "-q", "-b", "main");
    await writeFile(path.join(nested, "lib.txt"), "one");
    git(nested, "add", "-A");
    git(nested, "commit", "-q", "-m", "lib");
    w.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", nested, "sub");
    w.git("commit", "-q", "-m", "submodule");
    await w.run();
    writeFileSync(path.join(w.repo, "sub", "lib.txt"), "two");
    await w.run();
    expect(w.launches()).toBe(2);
    expect(w.events("step.reused")).toEqual([]);
  });

  test("an untracked nested repository is not part of the state: the step runs every time", async () => {
    const w = await world();
    const nested = path.join(w.repo, "vendored");
    await mkdir(nested);
    git(nested, "init", "-q", "-b", "main");
    await writeFile(path.join(nested, "f"), "one");
    await w.run();
    writeFileSync(path.join(nested, "f"), "two");
    await w.run();
    expect(w.launches()).toBe(2);
    expect(w.events("step.reused")).toEqual([]);
  });

  test("a readable file that is not a regular file is not opened: the step runs", async () => {
    const w = await world();
    const pipe = path.join(w.outside, "pipe");
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    await w.run({ config: { readableFiles: [pipe] } });
    await w.run({ config: { readableFiles: [pipe] } });
    expect(w.launches()).toBe(2);
  });

  test("a reuse for a stage that was fenced meanwhile is not recorded", async () => {
    const w = await world();
    const epoch = w.store.executions().stageEpoch("i1");
    await w.run({ epoch });
    await expect(w.run({ epoch: epoch + 1 })).rejects.toMatchObject({ name: "StaleEpochError" });
    expect(w.launches()).toBe(1);
    expect(w.events("step.reused")).toEqual([]);
    expect(w.store.stepExecutions().ofItem("i1").filter((execution) => execution.reusedFrom !== null)).toEqual([]);
    expect(output(await w.run({ epoch })).passed).toBe(true);
    expect(w.events("step.reused")).toHaveLength(1);
  });

  test("a base branch that does not resolve is an unknown comparison: the step runs every time", async () => {
    const w = await world({ baseBranch: "no-such-branch" });
    await w.run();
    await w.run();
    expect(w.launches()).toBe(2);
    expect(w.events("step.reused")).toEqual([]);
  });

  test("a changed permission of the script runs the step again", async () => {
    const w = await world();
    chmodSync(w.script, 0o644);
    await w.run();
    chmodSync(w.script, 0o755);
    await w.run();
    expect(w.launches()).toBe(2);
  });

  test("a step changed from replay-safe to reconcile does not take the replay-safe success", async () => {
    const w = await world();
    await w.run();
    await w.run({ config: { recovery: "reconcile" } });
    expect(w.launches()).toBe(2);
  });

  test("a reconcile step that resumes observes first and does not take its success", async () => {
    const w = await world();
    await w.run({ config: { recovery: "reconcile" } });
    // The counting script does not answer the observe phase with an observation: it was asked, and nothing was reused.
    await expect(w.run({ config: { recovery: "reconcile" }, resumed: true })).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.launches()).toBe(2);
    expect(w.events("step.reused")).toEqual([]);
  });

  test("a replay of the same attempt records its reuse once", async () => {
    const w = await world();
    await w.run({ key: "first" });
    await w.run({ key: "again" });
    await w.run({ key: "again" });
    expect(w.launches()).toBe(1);
    expect(w.events("step.reused")).toHaveLength(1);
    expect(w.store.stepExecutions().ofItem("i1").filter((execution) => execution.reusedFrom !== null)).toHaveLength(1);
  });

  test("an interrupted attempt records no reuse", async () => {
    const w = await world();
    await w.run();
    const stop = new AbortController();
    stop.abort();
    await w.run({ signal: stop.signal }).catch(() => undefined);
    expect(w.events("step.reused")).toEqual([]);
  });
});

describe("script.run reuse: the record of a reuse", () => {
  test("every reuse, and only a reuse, is an event of the item [AC-25.1]", async () => {
    const w = await world();
    await w.run();
    expect(w.events("step.reused")).toEqual([]);
    await w.run();
    expect(w.events("step.reused")).toHaveLength(1);
    await w.run();
    expect(w.events("step.reused")).toHaveLength(2);
    expect(w.events("step.reused").every((event) => event.issueId === "i1")).toBe(true);
  });

  test("the reuse names the original successful execution [AC-26.1]", async () => {
    const w = await world();
    await w.run();
    await w.run();
    const executions = w.store.stepExecutions().ofItem("i1");
    const original = executions.find((execution) => execution.reusedFrom === null)!;
    expect(original).toMatchObject({ stepId: "check", outcome: "done" });
    const [reuse] = w.events("step.reused");
    expect(reuse!.payload).toEqual({ executionId: original.id, stage: "implementation" });
    expect(executions.find((execution) => execution.reusedFrom !== null)).toMatchObject({ reusedFrom: original.id, stepId: "check", kind: "script", outcome: "done" });
  });

  test("a reuse of a reused result still names the original execution [AC-26.2]", async () => {
    const w = await world();
    await w.run();
    await w.run();
    await w.run();
    const original = w.store.stepExecutions().ofItem("i1").find((execution) => execution.reusedFrom === null)!;
    expect(w.events("step.reused").map((event) => event.payload)).toEqual([
      { executionId: original.id, stage: "implementation" }, { executionId: original.id, stage: "implementation" },
    ]);
  });

  test("the success survives a fresh store on the same file [AC-29.2]", async () => {
    const w = await world();
    await w.run();
    w.store.close();
    const reopened = await ConveyorStore.open(path.join(w.root, "db.sqlite"));
    cleanups.push(() => reopened.close());
    const result = await runTask(registry.require("script.run"), {
      context: { run: { stage: "implementation", attempt: 2, taskInstanceId: "check", feedback: null } } as never,
      deps: { store: reopened, config: { settings: { interruptGraceMs: 100 } }, repository: { id: "repo", address: "o/r", folder: path.join(w.root, "repo-folder"), baseBranch: "main" }, issueId: "i1" } as unknown as TaskDeps,
      config: { script: w.script, recovery: "replay-safe", sandbox: false, reuse: REUSE },
      instance: { id: "check", stage: "implementation", idempotencyKey: "key-2", resumed: false },
    });
    expect(result.status).toBe("pass");
    expect(w.launches()).toBe(1);
  });
});

describe("script.run reuse: the setting", () => {
  test.each([["sometimes"], [""], [true], [1]])("rejects the value %p [AC-30.3]", async (value) => {
    const go = () => runTask(registry.require("script.run"), {
      context: {}, deps: undefined as never, config: { script: "x.ts", recovery: "replay-safe", reuse: value },
      instance: { id: "x", stage: "s", idempotencyKey: "k", resumed: false },
    });
    await expect(go()).rejects.toThrow(TaskConfigError);
    await expect(go()).rejects.toThrow(/reuse/);
  });
});

