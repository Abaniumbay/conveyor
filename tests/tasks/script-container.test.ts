import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { load } from "../config/run-access-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(30_000);
const registry = createTaskRegistry();
const ENGINES = ["docker", "podman"] as const;
type Engine = (typeof ENGINES)[number];
const HOST = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
const OTHER = HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64";
const IMAGE = "example.com/app:1";
const originalPath = process.env.PATH;
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  process.env.PATH = originalPath;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Pass = Extract<TaskResult, { status: "pass" }>;
const output = (result: TaskResult) => (result as Pass).output as ScriptContext["results"][string];

/**
 * A fake docker and podman on a PATH that holds only them and a few tools. Every call is logged; `run` records its argv
 * (one argument per line) and stdin (only when `-i`/`--interactive` is given, as the real engines do), registers its
 * container by name and answers like `run.sh` says (default: a success result); `--rm` removes the container when it exits.
 */
const FAKE = (dir: string, engine: string) => `#!/bin/sh
echo "${engine} $*" >> "${dir}/calls.log"
[ "$1" = "--runtime" ] && shift 2
case "$1" in
  image) [ -f "${dir}/fail-inspect" ] && { echo "no such image" >&2; exit 1; }; echo "${HOST}"; exit 0 ;;
  pull)
    [ -f "${dir}/fail-pull-once" ] && { rm "${dir}/fail-pull-once"; echo "no matching manifest" >&2; exit 1; }
    [ -f "${dir}/fail-pull" ] && { echo "no matching manifest" >&2; exit 1; }
    exit 0 ;;
  rm) shift; [ "$1" = "--force" ] && shift; rm -f "${dir}/containers/$1"; exit 0 ;;
  run)
    echo RUN >> "${dir}/runs.log"
    interactive=""; name=""; remove=""
    for argument in "$@"; do
      printf '%s\\n' "$argument" >> "${dir}/runs.log"
      [ "$name" = "next" ] && name="$argument"
      [ "$argument" = "--name" ] && name="next"
      [ "$argument" = "-i" ] || [ "$argument" = "--interactive" ] && interactive="yes"
      [ "$argument" = "--rm" ] && remove="yes"
    done
    count=$(grep -c '^RUN$' "${dir}/runs.log")
    STDIN="${dir}/stdin-$count"
    if [ -n "$interactive" ]; then cat > "$STDIN"; else : > "$STDIN"; fi
    mkdir -p "${dir}/containers"; : > "${dir}/containers/$name"
    status=0
    if [ -f "${dir}/run.sh" ]; then . "${dir}/run.sh"; else echo '{"outcome":"success","summary":"ok"}'; fi
    [ -n "$remove" ] && rm -f "${dir}/containers/$name"
    exit $status ;;
esac
exit 2
`;

async function fakes(engines: readonly Engine[] = ENGINES, extra: readonly string[] = []) {
  const dir = await shortTemporaryDirectory("cv-eng-", { visibleInSandbox: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  for (const engine of engines) {
    await writeFile(path.join(bin, engine), FAKE(dir, engine));
    await chmod(path.join(bin, engine), 0o755);
  }
  for (const tool of ["sh", "grep", "cat", "rm", "mkdir", "sleep", ...extra]) await symlink(Bun.which(tool, { PATH: originalPath ?? "" })!, path.join(bin, tool));
  process.env.PATH = bin;
  const read = async (name: string) => ((await Bun.file(path.join(dir, name)).exists()) ? readFile(path.join(dir, name), "utf8") : "");
  return {
    dir, bin,
    calls: async () => (await read("calls.log")).split("\n").filter(Boolean),
    /** The argv of each `run`, without the leading `run` word's global flags. */
    runs: async () => (await read("runs.log")).split("RUN\n").filter(Boolean).map((block) => block.split("\n").filter(Boolean)),
    stdin: async (n = 1) => read(`stdin-${n}`),
    containers: () => (existsSync(path.join(dir, "containers")) ? readdirSync(path.join(dir, "containers")) : []),
    behave: (script: string) => writeFile(path.join(dir, "run.sh"), script),
    flag: (name: string) => writeFile(path.join(dir, name), ""),
  };
}

interface Options { engine?: Engine | null; ociRuntime?: string; image?: boolean; environment?: Record<string, string | null>; noWorkspace?: boolean }

async function world(options: Options = {}) {
  const base = await shortTemporaryDirectory("cv-ctr-", { visibleInSandbox: true });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, repository, scripts] = ["ws", "repo", "scripts"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, repository, scripts].map((directory) => mkdir(directory, { recursive: true })));
  const engine = options.engine === undefined ? "docker" : options.engine;
  const config = await load({
    root: {
      artifacts: `${base}/state/artifacts`, database: `${base}/state/db.sqlite`, logs: `${base}/state/logs`, workspaces: `${base}/state/workspaces`,
      interruptGrace: "100ms",
      ...(options.image === false ? {} : { image: { reference: IMAGE } }),
      ...(engine ? { containerRuntime: { engine, ...(options.ociRuntime ? { ociRuntime: options.ociRuntime } : {}) } } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
    },
  });
  const deps = {
    store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => (options.noWorkspace ? null : { path: workspace }) },
    config,
    repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" },
    issueId: "i1",
  } as unknown as TaskDeps;
  const context = {
    repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] },
    run: { stage: "implementation", attempt: 2, taskInstanceId: "deploy", feedback: "try again" },
  } as unknown as Partial<TaskContext>;
  const script = path.join(scripts, "job.ts");
  await writeFile(script, "// the fake engine never executes it\n");
  return {
    base, workspace, repository, script, config,
    run: (stepConfig: Record<string, unknown> = {}, run: { resumed?: boolean; key?: string; signal?: AbortSignal; recovery?: string } = {}) =>
      runTask(registry.require("script.run"), {
        context, deps: { ...deps, ...(run.signal ? { signal: run.signal } : {}) },
        config: { recovery: run.recovery ?? "replay-safe", script, ...stepConfig },
        instance: { id: "deploy", stage: "implementation", idempotencyKey: run.key ?? "key-1", resumed: run.resumed ?? false },
      }),
  };
}

/** The value after a flag, in either `--flag value` or `--flag=value` form. */
function valueOf(argv: string[], flag: string): string | undefined {
  const index = argv.findIndex((argument) => argument === flag || argument.startsWith(`${flag}=`));
  if (index < 0) return undefined;
  return argv[index]!.includes("=") ? argv[index]!.slice(flag.length + 1) : argv[index + 1];
}
const values = (argv: string[], flag: string) => argv.flatMap((argument, index) => (argument === flag ? [argv[index + 1]!] : []));
const mountsOf = (argv: string[]) => values(argv, "--volume").map((value) => { const [source, target, mode] = value.split(":"); return { source: source!, target: target!, readOnly: mode === "ro" }; });
const envOf = (argv: string[]) => Object.fromEntries(values(argv, "--env").map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
const rejection = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: Error) => error);

describe("a step with an effective image runs in a container", () => {
  test("AC-1.1: it is started through the configured engine from the image, for both engines", async () => {
    for (const engine of ENGINES) {
      const other = ENGINES.find((candidate) => candidate !== engine)!;
      const fake = await fakes();
      const w = await world({ engine });
      const result = await w.run();
      expect(output(result).passed).toBe(true);
      expect(output(result).summary).toBe("ok");
      const calls = await fake.calls();
      const started = calls.filter((call) => new RegExp(`^${engine}( --runtime \\S+)? run `).test(call));
      expect(started).toHaveLength(1);
      expect(started[0]).toContain(` ${IMAGE} `);
      expect(calls.some((call) => call.startsWith(`${other} `))).toBe(false);
    }
  });

  test("AC-1.2: Bubblewrap is not involved and the interpreter is passed through to be resolved in the image", async () => {
    const fake = await fakes();
    const marker = path.join(fake.dir, "bwrap-ran");
    await writeFile(path.join(fake.bin, "bwrap"), `#!/bin/sh\n: > "${marker}"\n`);
    await chmod(path.join(fake.bin, "bwrap"), 0o755);
    const w = await world();
    for (const withBwrap of [true, false]) {
      if (!withBwrap) await rm(path.join(fake.bin, "bwrap"));
      expect(output(await w.run({ interpreter: ["no-such-interpreter-on-host"] })).passed).toBe(true);
    }
    expect(existsSync(marker)).toBe(false);
    for (const argv of await fake.runs()) expect(argv.slice(-2)).toEqual(["no-such-interpreter-on-host", `/conveyor/script/job.ts`]);
    expect((await fake.runs())[0]!.indexOf("no-such-interpreter-on-host")).toBeGreaterThan((await fake.runs())[0]!.indexOf(IMAGE));
  });

  test("AC-1.4: the container never joins the host network, has no extra privileges, and is gone when the step ends", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await (await world({ engine })).run();
      const [argv] = await fake.runs();
      const text = argv!.join(" ");
      expect(text).not.toMatch(/--net(work)?[= ]host/);
      expect(text).not.toMatch(/--privileged|--pid[= ]host|--cap-add/);
      expect(valueOf(argv!, "--network")).toBe("none");
      expect(argv).toContain("--rm");
      expect(valueOf(argv!, "--name")).toMatch(/^conveyor-script-/);
      expect(fake.containers()).toEqual([]);
    }
  });

  test("AC-1.5: an interrupted step stops and removes the container, not only the engine client", async () => {
    const fake = await fakes(ENGINES, ["touch"]);
    await fake.behave(`sleep 29.7`);
    const w = await world();
    const controller = new AbortController();
    const started = Date.now();
    const pending = w.run({}, { signal: controller.signal });
    for (const deadline = Date.now() + 5000; fake.containers().length === 0 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fake.containers()).toHaveLength(1);
    controller.abort();
    await rejection(pending);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await fake.calls()).some((call) => /^docker rm --force conveyor-script-/.test(call))).toBe(true);
    expect(fake.containers()).toEqual([]);
    const lingering = () => readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).filter((entry) => {
      try { return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes("29.7"); } catch { return false; }
    });
    for (const deadline = Date.now() + 3000; lingering().length > 0 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(lingering()).toEqual([]);
  });
});

describe("working folder, script and user", () => {
  test("AC-2.1 and AC-2.2: the working folder is mounted read-write at /workspace, the script read-only as a file", async () => {
    for (const engine of ENGINES) {
      for (const noWorkspace of [false, true]) {
        const fake = await fakes();
        const w = await world({ engine, noWorkspace });
        await w.run();
        const [argv] = await fake.runs();
        const mounts = mountsOf(argv!);
        expect(mounts).toContainEqual({ source: resolveFilesystemPath(noWorkspace ? w.repository : w.workspace), target: "/workspace", readOnly: false });
        expect(valueOf(argv!, "--workdir")).toBe("/workspace");
        const target = argv![argv!.length - 1]!;
        expect(argv!.slice(-3, -1)).toEqual(["bun", "run"]);
        expect(mounts).toContainEqual({ source: resolveFilesystemPath(w.script), target, readOnly: true });
        expect(target).not.toStartWith("/workspace");
      }
    }
  });

  test("AC-3.2 and AC-4.2: docker maps the service user with --user; podman keeps the id; nothing asks for root", async () => {
    const mapping = `${process.getuid!()}:${process.getgid!()}`;
    for (const engine of ENGINES) {
      for (const ociRuntime of [undefined, "runsc"]) {
        const fake = await fakes();
        await (await world({ engine, ...(ociRuntime ? { ociRuntime } : {}) })).run();
        const [argv] = await fake.runs();
        expect(values(argv!, "--user")).toEqual([mapping]);
        expect(argv!.includes("--userns=keep-id")).toBe(engine === "podman");
        expect(argv!.join(" ")).not.toMatch(/--user[= ]0\b|--user[= ]root|-u root|--privileged|--userns=host|--cap-add/);
      }
    }
  });

  test("AC-7.1 and AC-7.2: the configured OCI runtime is passed to the engine, and none is invented", async () => {
    for (const engine of ENGINES) {
      const withRuntime = await fakes();
      await (await world({ engine, ociRuntime: "runsc" })).run();
      const call = (await withRuntime.calls()).find((line) => / run /.test(line))!;
      expect(call).toMatch(/--runtime runsc/);
      expect(call.indexOf("--runtime runsc")).toBeLessThan(call.indexOf(IMAGE));
      const without = await fakes();
      await (await world({ engine })).run();
      expect((await without.calls()).find((line) => / run /.test(line))).not.toMatch(/--runtime/);
    }
  });
});

describe("the run contract", () => {
  test("AC-5.1: the protocol reaches the script on stdin and the result is recorded, with a bounded output tail", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      const w = await world({ engine });
      const result = await w.run({}, { key: "key-1" });
      const [argv] = await fake.runs();
      expect(argv!.some((argument) => argument === "-i" || argument === "--interactive")).toBe(true);
      const request = JSON.parse(await fake.stdin());
      expect(request).toMatchObject({ phase: "apply", idempotencyKey: "key-1", taskInstanceId: "deploy", runId: "key-1", stageId: "implementation", attempt: 2, feedback: "try again" });
      expect(output(result)).toMatchObject({ passed: true, recovery: "replay-safe", summary: "ok" });
      await fake.behave(`printf '{"outcome":"success","summary":"big","externalOperationId":"op-1","artifactUrl":"https://example.com/a"}'; printf '%*s' 5000 ''`);
      const big = await w.run({}, { key: "key-2" });
      expect(output(big)).toMatchObject({ summary: "big", externalOperationId: "op-1", artifactUrl: "https://example.com/a" });
      expect(Buffer.byteLength(output(big).outputTail)).toBeLessThanOrEqual(4096);
    }
  });

  test("AC-5.2: exit 75, transient: true and non-JSON output behave as for Bubblewrap", async () => {
    const fake = await fakes();
    const w = await world();
    await fake.behave(`echo "try later" >&2; status=75`);
    expect(await rejection(w.run())).toBeInstanceOf(TransientScriptError);
    await fake.behave(`echo '{"outcome":"success","summary":"x","transient":true}'`);
    expect(await rejection(w.run())).toBeInstanceOf(TransientScriptError);
    await fake.behave(`echo 'not json'`);
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/output is not JSON/);
  });

  test("AC-5.3: reconcile observes first on a resumed step and applies only when not applied", async () => {
    const answer = (state: string) => `if grep -q '"phase":"observe"' "$STDIN"; then echo '${state}'; else echo '{"outcome":"success","summary":"applied"}'; fi`;
    const applied = { state: "already-applied", operationId: "op-9", result: { outcome: "success", summary: "was applied" } };
    const phases = async (fake: Awaited<ReturnType<typeof fakes>>) => Promise.all((await fake.runs()).map(async (_, index) => JSON.parse(await fake.stdin(index + 1)) as { phase: string; idempotencyKey: string }));

    let fake = await fakes();
    let w = await world();
    await fake.behave(answer(JSON.stringify(applied)));
    let result = await w.run({}, { resumed: true, recovery: "reconcile", key: "k" });
    expect((await phases(fake)).map((p) => p.phase)).toEqual(["observe"]);
    expect(output(result)).toMatchObject({ summary: "was applied", externalOperationId: "op-9", recovery: "reconcile" });

    fake = await fakes();
    w = await world();
    await fake.behave(answer(`{"state":"not-applied"}`));
    result = await w.run({}, { resumed: true, recovery: "reconcile", key: "k" });
    const seen = await phases(fake);
    expect(seen.map((p) => p.phase)).toEqual(["observe", "apply"]);
    expect(seen.map((p) => p.idempotencyKey)).toEqual(["k", "k"]);
    expect(output(result).summary).toBe("applied");

    fake = await fakes();
    w = await world();
    await fake.behave(answer(`{"state":"indeterminate","reason":"cannot tell"}`));
    result = await w.run({}, { resumed: true, recovery: "reconcile" });
    expect(result).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
    expect((await phases(fake)).map((p) => p.phase)).toEqual(["observe"]);

    fake = await fakes();
    w = await world();
    await w.run({}, { resumed: false, recovery: "reconcile" });
    expect((await phases(fake)).map((p) => p.phase)).toEqual(["apply"]);
  });

  test("AC-5.4: configured variables pass, HOME and TMPDIR are private mounted directories, nothing else leaks", async () => {
    const fake = await fakes();
    const w = await world({ environment: { CANARY: "1" } });
    await fake.behave(`echo '{"outcome":"success","summary":"ok"}'`);
    const result = await w.run();
    expect(output(result).passed).toBe(true);
    const [argv] = await fake.runs();
    const env = envOf(argv!);
    expect(Object.keys(env).sort()).toEqual(["CANARY", "CONVEYOR_ITEM_ID", "CONVEYOR_REPOSITORY_ID", "CONVEYOR_RUN_ID", "CONVEYOR_STAGE_ID", "HOME", "TMPDIR"]);
    expect(env.CANARY).toBe("1");
    expect(env.HOME).not.toBe(process.env.HOME);
    expect(env.TMPDIR).not.toBe("/tmp");
    const mounts = mountsOf(argv!);
    const home = mounts.find((mount) => mount.target === env.HOME)!;
    const scratch = mounts.find((mount) => mount.target === env.TMPDIR)!;
    expect(home.readOnly || scratch.readOnly).toBe(false);
    expect(home.source.startsWith(`${resolveFilesystemPath(w.config.settings.artifacts)}/script-`)).toBe(true);
    expect(home.source).toEndWith("/home");
    expect(scratch.source).toEndWith("/scratch");
    expect(existsSync(home.source)).toBe(false);
    expect(existsSync(scratch.source)).toBe(false);
  });

  test("AC-5.5: the request names /workspace for the working folder; every other field matches a host step", async () => {
    const fake = await fakes();
    const w = await world();
    const probe = path.join(fake.dir, "probe.ts");
    await writeFile(probe, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.SAVE ?? "${fake.dir}/host-request", await new Response(Bun.stdin.stream()).text());\nconsole.log(JSON.stringify({ outcome: "success", summary: "ok" }));\n`);
    await w.run({ script: probe });
    await w.run({ script: probe, sandbox: false, interpreter: [process.execPath] });
    const container = JSON.parse(await fake.stdin());
    const host = JSON.parse(await readFile(path.join(fake.dir, "host-request"), "utf8"));
    expect(container.workspace).toBe("/workspace");
    expect(host.workspace).toBe(resolveFilesystemPath(w.workspace));
    expect(JSON.stringify(container)).not.toContain(resolveFilesystemPath(w.workspace));
    const { workspace: _a, ...containerRest } = container;
    const { workspace: _b, ...hostRest } = host;
    expect(containerRest).toEqual(hostRest);
    const only = await fakes();
    const noWorkspace = await world({ noWorkspace: true });
    await noWorkspace.run();
    const request = JSON.parse(await only.stdin());
    expect(request.workspace).toBeNull();
    expect(request.repository.folder).toBe("/workspace");
    expect(request.context.repository.folder).toBe("/workspace");
  });
});

describe("setup failures", () => {
  const marker = (w: { workspace: string }) => path.join(w.workspace, "ran");

  test("AC-6.1: a missing engine or a missing containerRuntime is an infrastructure error and nothing runs", async () => {
    await fakes([]);
    const missing = await world({ engine: "podman" });
    let error = await rejection(missing.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/podman is not installed/);
    expect(existsSync(marker(missing))).toBe(false);

    const unset = await world({ engine: null });
    error = await rejection(unset.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/containerRuntime/);
    expect(existsSync(marker(unset))).toBe(false);
  });

  test("AC-6.2: an image that cannot be prepared is an infrastructure error and no container starts", async () => {
    for (const engine of ENGINES) {
      for (const failure of ["pull", "platform"]) {
        const fake = await fakes();
        // The image is absent locally and the pull fails.
        if (failure === "pull") await Promise.all([fake.flag("fail-pull"), fake.flag("fail-inspect")]);
        const w = await world({ engine });
        const stepImage = failure === "platform" ? { settings: { image: { reference: IMAGE, platform: OTHER } } } : {};
        const error = await rejection(w.run(stepImage));
        expect(error).toBeInstanceOf(InfrastructureError);
        expect(error!.message).toMatch(failure === "platform" ? /requires platform/ : /no matching manifest/);
        expect(await fake.runs()).toEqual([]);
        expect(existsSync(marker(w))).toBe(false);
        expect(existsSync(path.join(w.config.settings.artifacts, readdirSync(w.config.settings.artifacts).find((entry) => entry.startsWith("script-")) ?? "none"))).toBe(false);
      }
    }
  });

  test("AC-6.3: a container that cannot start is an infrastructure error and the script never runs elsewhere", async () => {
    for (const code of [125, 126, 127]) {
      const fake = await fakes();
      await fake.behave(`echo "cannot start container" >&2; status=${code}`);
      const bwrap = path.join(fake.dir, "bwrap-ran");
      await writeFile(path.join(fake.bin, "bwrap"), `#!/bin/sh\n: > "${bwrap}"\n`);
      await chmod(path.join(fake.bin, "bwrap"), 0o755);
      const w = await world();
      const error = await rejection(w.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/could not start/);
      expect(error!.message).toMatch(/cannot start container/);
      expect(existsSync(marker(w))).toBe(false);
      expect(existsSync(bwrap)).toBe(false);
    }
  });

  test("AC-6.4: a failed setup is an infrastructure error, not a script failure, and the next attempt can pass", async () => {
    const fake = await fakes();
    await fake.flag("fail-pull-once");
    await fake.flag("fail-inspect");
    const w = await world();
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error).not.toBeInstanceOf(TransientScriptError);
    expect(output(await w.run()).passed).toBe(true);
  });

  test("AC-6.5: a script's own failure is not a setup failure", async () => {
    const fake = await fakes();
    const w = await world();
    await fake.behave(`echo '{"outcome":"failure","summary":"nope"}'`);
    expect(output(await w.run())).toMatchObject({ passed: false, summary: "nope" });
    await fake.behave(`echo "boom" >&2; status=1`);
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/script\.run apply failed/);
  });
});
