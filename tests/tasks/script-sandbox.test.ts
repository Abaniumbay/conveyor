import { NO_ENVIRONMENT } from "../support/environment-checks";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import { scriptRunVariables } from "../../src/config/run-environment";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { checkSandboxedScriptSetup, startSandboxedScript } from "../../src/tasks/script-sandbox";
import { load, type Levels } from "../config/run-access-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(30_000);

const registry = createTaskRegistry();
const RECOVERING = path.join(import.meta.dir, "../fixtures/scripts/recovering.ts");
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Pass = Extract<TaskResult, { status: "pass" }>;
const output = (result: TaskResult) => (result as Pass).output as ScriptContext["results"][string];
const summaryOf = (result: TaskResult) => JSON.parse(output(result).summary) as Record<string, any>;

/** What every probe script starts with: the request on stdin and a `done` that prints the JSON result. */
const PRELUDE = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
const input = JSON.parse(await new Response(Bun.stdin.stream()).text());
const pidns = () => readlinkSync("/proc/self/ns/pid");
const nspid = () => readFileSync("/proc/self/status", "utf8").split("\\n").find((line) => line.startsWith("NSpid:")).split(/\\s+/).slice(1);
const attempt = (action) => { try { action(); return true; } catch { return false; } };
const done = (summary, extra = {}) => console.log(JSON.stringify({ outcome: "success", summary: typeof summary === "string" ? summary : JSON.stringify(summary), ...extra }));
`;

interface World {
  base: string;
  workspace: string;
  repository: string;
  config: Awaited<ReturnType<typeof load>>;
  /** Writes a Bun script under the fixture directory and returns its path. */
  script(name: string, body: string): Promise<string>;
  /** Runs `script.run` for the stage `implementation` with the given step configuration. */
  run(config: Record<string, unknown>, options?: { resumed?: boolean; key?: string; signal?: AbortSignal; recovery?: string }): Promise<TaskResult>;
}

async function world(declared: Levels | ((base: string) => Levels) = {}, options: { image?: boolean } = {}): Promise<World> {
  const base = await shortTemporaryDirectory("cv-sbx-", { visibleInSandbox: true });
  const levels = typeof declared === "function" ? declared(base) : declared;
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, repository, scripts] = ["ws", "repo", "scripts"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, repository, scripts].map((directory) => mkdir(directory, { recursive: true })));
  const config = await load({
    ...levels,
    root: {
      artifacts: `${base}/state/artifacts`, database: `${base}/state/db.sqlite`, logs: `${base}/state/logs`, workspaces: `${base}/state/workspaces`,
      interruptGrace: "100ms", ...(options.image === false ? {} : { image: { reference: "example.com/app:1" } }), ...levels.root,
    },
  });
  const deps = {
    store: { ...NO_ENVIRONMENT, getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: workspace }) },
    config,
    repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" },
    issueId: "i1",
  } as unknown as TaskDeps;
  const context = {
    repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] },
    run: { stage: "implementation", attempt: 2, taskInstanceId: "deploy", feedback: "try again" },
  } as unknown as Partial<TaskContext>;
  return {
    base, workspace, repository, config,
    async script(name, body) {
      const file = path.join(scripts, name);
      await writeFile(file, `${PRELUDE}\n${body}\n`);
      return file;
    },
    run: (stepConfig, options = {}) =>
      runTask(registry.require("script.run"), {
        context, deps: { ...deps, ...(options.signal ? { signal: options.signal } : {}) },
        config: { recovery: options.recovery ?? "replay-safe", ...stepConfig },
        instance: { id: "deploy", stage: "implementation", idempotencyKey: options.key ?? "key-1", resumed: options.resumed ?? false },
      }),
  };
}

/** A host directory outside /tmp that a world's levels may name before the world exists. */
const grant = (base: string, name: string) => path.join(base, "grants", name);
async function directory(w: World, name: string): Promise<string> {
  await mkdir(grant(w.base, name), { recursive: true });
  return grant(w.base, name);
}

/** Host processes whose command line holds the token. */
function processesWith(token: string): string[] {
  return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid).filter((entry) => {
    try {
      return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(token);
    } catch {
      return false;
    }
  });
}

async function eventually(condition: () => boolean, ms = 3000): Promise<boolean> {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

const PROBE = `
const canary = process.env.CANARY;
done({
  nspid: nspid(), pidns: pidns(), cwd: process.cwd(), home: process.env.HOME, tmpdir: process.env.TMPDIR,
  canary: canary ? attempt(() => readFileSync(canary, "utf8")) : null,
  parents: (() => { const names = []; for (let pid = process.ppid; pid > 1; ) { try { const status = readFileSync("/proc/" + pid + "/status", "utf8"); names.push(status.match(/Name:\\s*(.*)/)[1]); pid = Number(status.match(/PPid:\\s*(\\d+)/)[1]); } catch { break; } } return names; })(),
});
`;

/** The setup check never starts a namespace, but needs Bubblewrap installed on the service's PATH. */
const describeSetup = Bun.which("bwrap") ? describe : describe.skip;
describeSetup("sandboxed script setup check", () => {
  type Step = { writableRoots?: string[]; toolchainPaths?: string[]; environment?: Record<string, string | null> };
  interface Case { script: string; interpreter?: string[]; readableFiles?: string[]; step?: Step; workspace?: string | null; skip?: boolean }
  const options = (w: World, c: Case) => ({
    config: w.config, repositoryId: "repo", repositoryFolder: w.repository, workspace: c.workspace === undefined ? w.workspace : c.workspace, stageId: "implementation",
    script: c.script, interpreter: c.interpreter ?? [process.execPath], readableFiles: c.readableFiles, step: c.step,
  });
  const check = async (w: World, c: Case) => checkSandboxedScriptSetup({ ...options(w, c), ...(c.skip ? { skipWorkingFolderChecks: true } : {}) });
  const file = async (target: string, content = "x") => { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, content); return target; };
  const valid = (w: World) => w.script("ok.ts", `done("ok");`);
  const LOCATION = /would expose the protected service location/;

  test("AC-1.1: a script in the logs directory fails", async () => {
    const w = await world();
    const script = await file(path.join(w.config.settings.logs, "job.ts"));
    const failure = await check(w, { script });
    expect(failure?.message).toMatch(/script file .*job\.ts.* would expose the protected service location/);
  });

  test("AC-1.2: a script in the configuration folder is no failure", async () => {
    const w = await world();
    const script = await file(path.join(w.config.root, "job.ts"));
    expect(await check(w, { script })).toBeUndefined();
  });

  test("AC-1.3: a symlink into the logs directory fails", async () => {
    const w = await world();
    const real = await file(path.join(w.config.settings.logs, "real.ts"));
    const link = path.join(w.base, "scripts", "link.ts");
    await symlink(real, link);
    const failure = await check(w, { script: link });
    expect(failure?.message).toContain("would expose the protected service location");
    expect(failure?.message).toContain(resolveFilesystemPath(path.dirname(w.config.settings.logs)));
  });

  test("AC-2.1: a readable file in the logs directory fails", async () => {
    const w = await world();
    const notes = await file(path.join(w.config.settings.logs, "notes.txt"));
    const failure = await check(w, { script: await valid(w), readableFiles: [notes] });
    expect(failure?.message).toMatch(/script declared file .*notes\.txt.* would expose the protected service location/);
  });

  test("AC-2.2: a relative readable file resolves against the working folder", async () => {
    const w = await world();
    await file(path.join(w.config.settings.logs, "rel.txt"));
    const failure = await check(w, { script: await valid(w), readableFiles: ["../state/logs/rel.txt"] });
    // The plan names the grant by its resolved path, relative text already resolved against the working folder.
    expect(failure?.message).toContain(path.join(w.config.settings.logs, "rel.txt"));
    expect(failure?.message).toContain("would expose the protected service location");
  });

  test("AC-3.1: a step writable root in the database directory fails", async () => {
    const w = await world();
    const database = path.dirname(w.config.settings.database);
    await mkdir(database, { recursive: true });
    const failure = await check(w, { script: await valid(w), step: { writableRoots: [database] } });
    expect(failure?.message).toMatch(/script writable root .* would expose the protected service location/);
  });

  test("AC-3.2: a root-level writable root fails too", async () => {
    const w = await world((base) => ({ root: { writableRoots: [`${base}/state/logs`] } }));
    await mkdir(w.config.settings.logs, { recursive: true });
    const failure = await check(w, { script: await valid(w) });
    expect(failure?.message).toMatch(/script writable root .* would expose the protected service location/);
  });

  test("AC-4.1: a toolchain path in the logs directory fails", async () => {
    const w = await world();
    await mkdir(w.config.settings.logs, { recursive: true });
    const failure = await check(w, { script: await valid(w), step: { toolchainPaths: [w.config.settings.logs] } });
    expect(failure?.message).toMatch(/script toolchain path .* would expose the protected service location/);
  });

  const validCase = async (w: World, extra: Partial<Case> = {}): Promise<Case> => ({
    script: await valid(w),
    readableFiles: [await file(path.join(await directory(w, "files"), "data.txt"))],
    step: { writableRoots: [await directory(w, "w")], toolchainPaths: [await directory(w, "t")] },
    ...extra,
  });
  const listing = (root: string): string[] =>
    !existsSync(root) ? [] : readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => `${entry.parentPath ?? root}/${entry.name}:${entry.isDirectory() ? "d" : statSync(path.join(entry.parentPath ?? root, entry.name)).size}`).sort();

  test("AC-7.1: a valid step has no failure and creates no artifacts directory", async () => {
    const w = await world();
    expect(await check(w, await validCase(w))).toBeUndefined();
    expect(existsSync(w.config.settings.artifacts)).toBe(false);
  });

  test("AC-7.2: nothing under an existing artifacts directory changes", async () => {
    const w = await world();
    await file(path.join(w.config.settings.artifacts, "keep.txt"));
    const before = listing(w.config.settings.artifacts);
    const c = await validCase(w);
    expect(await check(w, c)).toBeUndefined();
    expect(await check(w, c)).toBeUndefined();
    expect(listing(w.config.settings.artifacts)).toEqual(before);
  });

  test("AC-8.1: a missing working folder is no failure when its checks are skipped", async () => {
    const w = await world();
    expect(await check(w, await validCase(w, { workspace: path.join(w.base, "not-yet", "workspace"), skip: true }))).toBeUndefined();
  });

  test("AC-8.3: without a workspace the repository folder resolves relative paths", async () => {
    const w = await world();
    await file(path.join(w.repository, "data.json"));
    const script = await valid(w);
    expect(await check(w, { script, workspace: null, readableFiles: ["data.json"], skip: true })).toBeUndefined();
    const failure = await check(w, { script, workspace: null, readableFiles: ["absent.json"], skip: true });
    expect(failure?.message).toMatch(/declared file does not exist/);
    expect(failure?.message).toContain("absent.json");
  });

  test("AC-8.4: skipping keeps the protected-location checks", async () => {
    const w = await world();
    const script = await file(path.join(w.config.settings.logs, "job.ts"));
    expect((await check(w, { script, workspace: path.join(w.base, "not-yet", "workspace"), skip: true }))?.message).toMatch(LOCATION);
  });

  test("AC-8.5: skipping covers the working folder's overlap with the service's own folders", async () => {
    const w = await world();
    const c = { script: await valid(w), workspace: w.config.root };
    expect(await check(w, { ...c, skip: true })).toBeUndefined();
    const failure = await check(w, c);
    expect(failure?.message).toContain(`would expose the protected service location ${resolveFilesystemPath(w.config.root)}`);
  });
});

describe("script.run without an effective image", () => {
  /** A fake engine and a fake bwrap in front of the real PATH: each logs every call, and nothing is expected to reach them. */
  async function fakes(w: World): Promise<string[]> {
    const bin = path.join(w.base, "fake-bin");
    await mkdir(bin, { recursive: true });
    const logs = ["docker", "podman", "bwrap"].map((name) => path.join(w.base, `${name}.log`));
    for (const [index, name] of ["docker", "podman", "bwrap"].entries()) {
      await writeFile(path.join(bin, name), `#!/bin/sh\necho "$*" >> "${logs[index]}"\nexit 1\n`);
      await chmod(path.join(bin, name), 0o755);
    }
    const original = process.env.PATH;
    process.env.PATH = `${bin}:${original}`;
    cleanups.push(() => { process.env.PATH = original; });
    return logs;
  }
  const containerRuntime = { engine: "docker" };

  test("AC-1.3: a step with no image fails naming settings.image and starts neither Bubblewrap nor an engine; sandbox: false stays on the host", async () => {
    const none = await world({ root: { containerRuntime } }, { image: false });
    const logs = await fakes(none);
    const probe = PROBE.replace("pid > 1", "pid >= 1");
    const error = await none.run({ script: await none.script("probe.ts", probe) }).then(() => undefined, (caught: unknown) => caught);
    expect((error as Error | undefined)?.name).toBe("InfrastructureError");
    expect((error as Error).message).toContain("settings.image");
    expect(logs.map((log) => existsSync(log))).toEqual([false, false, false]);

    const host = summaryOf(await none.run({ script: await none.script("host.ts", probe), sandbox: false }));
    expect(host.pidns).toBe(readlinkSync("/proc/self/ns/pid"));
    expect(host.parents).not.toContain("bwrap");
    expect(logs.map((log) => existsSync(log))).toEqual([false, false, false]);
  });
});
