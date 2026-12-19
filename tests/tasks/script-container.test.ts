import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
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
  info) if [ -f "${dir}/rootless-docker" ]; then echo '["name=seccomp,profile=builtin","name=rootless"]'; else echo '["name=seccomp,profile=builtin"]'; fi; exit 0 ;;
  image) [ -f "${dir}/slow-prepare" ] && sleep 1; [ -f "${dir}/fail-inspect" ] && { echo "no such image" >&2; exit 1; }; echo "${HOST}"; exit 0 ;;
  pull)
    [ -f "${dir}/fail-pull-once" ] && { rm "${dir}/fail-pull-once"; echo "no matching manifest" >&2; exit 1; }
    [ -f "${dir}/fail-pull" ] && { echo "no matching manifest" >&2; exit 1; }
    exit 0 ;;
  rm)
    shift; [ "$1" = "--force" ] && shift
    [ -f "${dir}/rm-hangs" ] && exec sleep 30
    [ -f "${dir}/rm-fails" ] && { echo "device busy" >&2; exit 1; }
    [ -e "${dir}/containers/$1" ] || { echo "Error: No such container: $1" >&2; exit 1; }
    rm -f "${dir}/containers/$1"; exit 0 ;;
  run)
    echo RUN >> "${dir}/runs.log"
    interactive=""; name=""; remove=""; envfile=""
    for argument in "$@"; do
      printf '%s\\n' "$argument" >> "${dir}/runs.log"
      [ "$envfile" = "next" ] && envfile="$argument"
      [ "$argument" = "--env-file" ] && envfile="next"
      case "$argument" in /*:/conveyor/*) [ -e "\${argument%%:*}" ] && echo "\${argument%%:*}" >> "${dir}/live-mounts" ;; esac
      [ "$name" = "next" ] && name="$argument"
      [ "$argument" = "--name" ] && name="next"
      [ "$argument" = "-i" ] || [ "$argument" = "--interactive" ] && interactive="yes"
      [ "$argument" = "--rm" ] && remove="yes"
    done
    count=$(grep -c '^RUN$' "${dir}/runs.log")
    pwd > "${dir}/cwd-$count"
    [ -n "$envfile" ] && cat "$envfile" > "${dir}/env-$count"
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
    runs: async () => (await read("runs.log")).split("RUN\n").filter(Boolean).map((block) => block.split("\n").slice(0, -1)),
    stdin: async (n = 1) => read(`stdin-${n}`),
    cwd: async (n = 1) => (await read(`cwd-${n}`)).trim(),
    /** The environment file the engine was given, as it was during the run. */
    env: async (n = 1) => Object.fromEntries((await read(`env-${n}`)).split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])),
    liveMounts: async () => (await read("live-mounts")).split("\n").filter(Boolean),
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
  };
  const context = {
    repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] },
    run: { stage: "implementation", attempt: 2, taskInstanceId: "deploy", feedback: "try again" },
  };
  const script = path.join(scripts, "job.ts");
  // The fake engine never executes it; if anything else did (the host, Bubblewrap), it leaves this trace in the working folder.
  await writeFile(script, 'await Bun.write(`${process.cwd()}/ran`, "1");\n');
  return {
    base, workspace, repository, script, config,
    run: (stepConfig: Record<string, unknown> = {}, run: { resumed?: boolean; key?: string; signal?: AbortSignal; recovery?: string } = {}) =>
      runTask(registry.require("script.run"), {
        context: context as never, deps: { ...deps, ...(run.signal ? { signal: run.signal } : {}) } as never,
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
      // Preparation is the only pull: the launch asks for the host-platform image that is already local, and runs the command, not an entrypoint.
      expect(valueOf(argv!, "--platform")).toBe(HOST);
      expect(valueOf(argv!, "--pull")).toBe("never");
      expect(valueOf(argv!, "--entrypoint")).toBe("");
      expect(argv!.indexOf("--entrypoint")).toBeLessThan(argv!.indexOf(IMAGE));
      expect(argv).toContain("--rm");
      expect(valueOf(argv!, "--name")).toMatch(/^conveyor-script-/);
      expect(fake.containers()).toEqual([]);
    }
  });

  const waitFor = async (condition: () => boolean) => {
    for (const deadline = Date.now() + 5000; !condition() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  const lingering = (token: string) => readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).filter((entry) => {
    try { return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(token); } catch { return false; }
  });

  test("AC-1.5: an interrupted step stops and removes the container, not only the engine client", async () => {
    const fake = await fakes(ENGINES, ["touch"]);
    // A duration no other process has, so that only this fake's own sleep is found.
    const token = `29.${process.pid}${Date.now()}`;
    await fake.behave(`sleep ${token}`);
    const w = await world();
    const controller = new AbortController();
    const started = Date.now();
    const pending = w.run({}, { signal: controller.signal });
    await waitFor(() => fake.containers().length > 0);
    expect(fake.containers()).toHaveLength(1);
    controller.abort();
    await rejection(pending);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await fake.calls()).some((call) => /^docker rm --force conveyor-script-/.test(call))).toBe(true);
    expect(fake.containers()).toEqual([]);
    await waitFor(() => lingering(token).length === 0);
    expect(lingering(token)).toEqual([]);
  });

  test("AC-1.5: a removal that fails or hangs is an infrastructure error, and one that finds the container gone is not", async () => {
    for (const failure of ["rm-fails", "rm-hangs"]) {
      const fake = await fakes();
      await fake.flag(failure);
      // A container that is still registered once the step ends: its removal is what fails.
      await fake.behave(`echo '{"outcome":"success","summary":"ok"}'; remove=""`);
      const w = await world();
      const started = Date.now();
      const error = await rejection(w.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/could not be removed/);
      expect(error!.message).toMatch(failure === "rm-fails" ? /device busy/ : /no answer within/);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    }
    // The container left by `--rm` is already gone: the default fake answers "No such container" and the step passes (AC-1.1).
  });

  test("AC-1.5: a run interrupted while the image is prepared never starts a container", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await fake.flag("slow-prepare");
      const w = await world({ engine });
      const controller = new AbortController();
      const pending = w.run({}, { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 300));
      controller.abort();
      const error = await rejection(pending);
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/interrupted/);
      expect(await fake.runs()).toEqual([]);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    }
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
        // The engine client itself runs in the working folder too.
        expect(await fake.cwd()).toBe(resolveFilesystemPath(noWorkspace ? w.repository : w.workspace));
        const target = argv![argv!.length - 1]!;
        expect(argv!.slice(-3, -1)).toEqual(["bun", "run"]);
        expect(mounts).toContainEqual({ source: resolveFilesystemPath(w.script), target, readOnly: true });
        expect(target).not.toStartWith("/workspace");
      }
    }
  });

  test("AC-2.2: a script inside the working folder is read-only at its /workspace path, for a workspace and for the repository folder", async () => {
    for (const noWorkspace of [false, true]) {
      const fake = await fakes();
      const w = await world({ noWorkspace });
      const folder = noWorkspace ? w.repository : w.workspace;
      await mkdir(path.join(folder, "tools"), { recursive: true });
      const inside = path.join(folder, "tools", "job.ts");
      await writeFile(inside, "// inside\n");
      await w.run({ script: inside });
      const [argv] = await fake.runs();
      expect(argv!.at(-1)).toBe("/workspace/tools/job.ts");
      expect(mountsOf(argv!)).toContainEqual({ source: resolveFilesystemPath(inside), target: "/workspace/tools/job.ts", readOnly: true });
      expect(mountsOf(argv!).filter((mount) => mount.target === "/workspace")).toEqual([{ source: resolveFilesystemPath(folder), target: "/workspace", readOnly: false }]);
    }
  });

  test("AC-2.1: a working folder that is a protected service directory is refused, a folder inside one is allowed", async () => {
    const fake = await fakes();
    const w = await world();
    for (const exact of [w.config.settings.artifacts, w.config.settings.logs]) {
      await mkdir(exact, { recursive: true });
      const error = await rejection(runTask(registry.require("script.run"), {
        context: {} as never, deps: { store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: exact }) }, config: w.config, repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" }, issueId: "i1" } as never,
        config: { recovery: "replay-safe", script: w.script },
        instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-1", resumed: false },
      }));
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/would expose the protected service location/);
    }
    expect(await fake.runs()).toEqual([]);
    // A workspace under the workspaces directory is the normal case and runs.
    const nested = path.join(w.config.settings.workspaces, "item-1");
    await mkdir(nested, { recursive: true });
    const ok = await runTask(registry.require("script.run"), {
      context: {} as never, deps: { store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: nested }) }, config: w.config, repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" }, issueId: "i1" } as never,
      config: { recovery: "replay-safe", script: w.script },
      instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-2", resumed: false },
    });
    expect(output(ok).passed).toBe(true);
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
        expect(valueOf(argv!, "--security-opt")).toBe("no-new-privileges");
      }
    }
  });

  test("AC-3.2: Docker with a rootless or remapped daemon, which would map the service user to another host id, is a setup failure", async () => {
    const fake = await fakes();
    await fake.flag("rootless-docker");
    const w = await world({ engine: "docker" });
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/rootless or with user-namespace remapping/);
    expect(await fake.runs()).toEqual([]);
    // Podman keeps the service ids through --userns=keep-id and is not affected.
    const podman = await world({ engine: "podman" });
    expect(output(await podman.run()).passed).toBe(true);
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
      // More than 4 KiB of non-whitespace inside the JSON itself: only the cap, not trimming, can bring it down.
      await fake.behave(`printf '{"outcome":"success","summary":"big","reason":"${"x".repeat(5000)}","externalOperationId":"op-1","artifactUrl":"https://example.com/a"}'`);
      const big = await w.run({}, { key: "key-2" });
      expect(output(big)).toMatchObject({ summary: "big", externalOperationId: "op-1", artifactUrl: "https://example.com/a" });
      expect(Buffer.byteLength(output(big).outputTail)).toBe(4096);
      expect(output(big).outputTail).toEndWith(`"}`);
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

  test("AC-5.4: configured variables pass through a private environment file, HOME and TMPDIR are private mounted directories, nothing else leaks", async () => {
    const saved = { HTTP_PROXY: process.env.HTTP_PROXY, SERVICE_CANARY: process.env.SERVICE_CANARY, HOME: process.env.HOME };
    process.env.HTTP_PROXY = "http://service-proxy.example:1";
    process.env.SERVICE_CANARY = "leaked";
    process.env.HOME = "/home/service-user";
    try {
      for (const engine of ENGINES) {
        const fake = await fakes();
        const w = await world({ engine, environment: { CANARY: "1", TOKEN: "secret-value-123", PATH: "/opt/tools/bin", HTTPS_PROXY: "http://proxy.example:3128", LANG: null } });
        const result = await w.run();
        expect(output(result).passed).toBe(true);
        const [argv] = await fake.runs();
        const env = await fake.env();
        expect(Object.keys(env)).toEqual(expect.arrayContaining(["CANARY", "TOKEN", "PATH", "HTTPS_PROXY", "CONVEYOR_ITEM_ID", "CONVEYOR_REPOSITORY_ID", "CONVEYOR_RUN_ID", "CONVEYOR_STAGE_ID", "HOME", "TMPDIR"]));
        expect(env).toMatchObject({ CANARY: "1", TOKEN: "secret-value-123", PATH: "/opt/tools/bin", HTTPS_PROXY: "http://proxy.example:3128" });
        // An unconfigured service variable never reaches the script, and the engine's own proxy inheritance is switched off.
        expect(env.SERVICE_CANARY).toBeUndefined();
        expect(env.HTTP_PROXY ?? "").toBe("");
        expect(argv!.includes("--http-proxy=false")).toBe(engine === "podman");
        // Values travel in a private file, not in the engine's arguments.
        expect(argv!.join("\n")).not.toContain("secret-value-123");
        expect(argv!.some((argument) => argument === "--env" || argument.startsWith("--env="))).toBe(false);
        expect(existsSync(valueOf(argv!, "--env-file")!)).toBe(false);
        expect(env.HOME).not.toBe(process.env.HOME);
        expect(env.TMPDIR).not.toBe("/tmp");
        const mounts = mountsOf(argv!);
        const home = mounts.find((mount) => mount.target === env.HOME)!;
        const scratch = mounts.find((mount) => mount.target === env.TMPDIR)!;
        expect(home.readOnly || scratch.readOnly).toBe(false);
        expect(home.source.startsWith(`${resolveFilesystemPath(w.config.settings.artifacts)}/script-`)).toBe(true);
        expect(home.source).toEndWith("/home");
        expect(scratch.source).toEndWith("/scratch");
        // Both directories exist while the container runs and are gone after the step.
        expect(await fake.liveMounts()).toEqual(expect.arrayContaining([home.source, scratch.source]));
        expect(existsSync(home.source)).toBe(false);
        expect(existsSync(scratch.source)).toBe(false);
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });

  test("AC-5.4: without a configured PATH the image's own applies", async () => {
    const fake = await fakes();
    await (await world()).run();
    expect((await fake.env()).PATH).toBeUndefined();
  });

  test("AC-5.5: the request names /workspace for the working folder; every other field matches a host step", async () => {
    const fake = await fakes();
    const w = await world();
    // A configured variable naming the working folder names it at /workspace in the container and at its host path on the host.
    const named = { settings: { environment: { WORKING_FOLDER: resolveFilesystemPath(w.workspace), WORKING_FILE: `${resolveFilesystemPath(w.workspace)}/out.json` } } };
    const probe = path.join(fake.dir, "probe.ts");
    await writeFile(probe, `import { writeFileSync } from "node:fs";\nwriteFileSync("${fake.dir}/host-request", await new Response(Bun.stdin.stream()).text());\nwriteFileSync("${fake.dir}/host-folder", process.env.WORKING_FOLDER ?? "");\nconsole.log(JSON.stringify({ outcome: "success", summary: "ok" }));\n`);
    await w.run({ script: probe, ...named });
    await w.run({ script: probe, sandbox: false, interpreter: [process.execPath], ...named });
    const container = JSON.parse(await fake.stdin());
    expect((await fake.env()).WORKING_FOLDER).toBe("/workspace");
    expect((await fake.env()).WORKING_FILE).toBe("/workspace/out.json");
    const host = JSON.parse(await readFile(path.join(fake.dir, "host-request"), "utf8"));
    expect(await readFile(path.join(fake.dir, "host-folder"), "utf8")).toBe(resolveFilesystemPath(w.workspace));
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
  /** A Bubblewrap that leaves a trace if anything starts it, in front of the step's PATH. */
  async function bwrapTrace(fake: { dir: string; bin: string }) {
    const trace = path.join(fake.dir, "bwrap-ran");
    await writeFile(path.join(fake.bin, "bwrap"), `#!/bin/sh\n: > "${trace}"\n`);
    await chmod(path.join(fake.bin, "bwrap"), 0o755);
    return trace;
  }
  /** Nothing ran: not in a container, not on the host, not in Bubblewrap, and the private directories are gone. */
  const nothingRan = async (fake: Awaited<ReturnType<typeof fakes>>, w: Awaited<ReturnType<typeof world>>, trace: string) => {
    expect(await fake.runs()).toEqual([]);
    expect(existsSync(marker(w))).toBe(false);
    expect(existsSync(trace)).toBe(false);
    expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
  };

  test("AC-6.1: a missing engine or a missing containerRuntime is an infrastructure error and nothing runs", async () => {
    const fake = await fakes([]);
    const trace = await bwrapTrace(fake);
    const missing = await world({ engine: "podman" });
    let error = await rejection(missing.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/podman is not installed/);
    await nothingRan(fake, missing, trace);

    const unset = await world({ engine: null });
    error = await rejection(unset.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/containerRuntime/);
    await nothingRan(fake, unset, trace);
  });

  test("AC-6.2: an image that cannot be prepared is an infrastructure error and no container starts", async () => {
    const rows = [
      { name: "the pull fails", flags: ["fail-pull"], step: { settings: { image: { reference: IMAGE, pull: "always" } } }, message: /no matching manifest/ },
      { name: "the image has another platform", flags: [], step: { settings: { image: { reference: IMAGE, platform: OTHER } } }, message: /requires platform/ },
      { name: "the image is not local and the pull fails", flags: ["fail-pull", "fail-inspect"], step: {}, message: /no matching manifest/ },
    ];
    for (const engine of ENGINES) {
      for (const row of rows) {
        const fake = await fakes();
        const trace = await bwrapTrace(fake);
        await Promise.all(row.flags.map((flag) => fake.flag(flag)));
        const w = await world({ engine });
        const error = await rejection(w.run(row.step));
        expect(error, `${engine}: ${row.name}`).toBeInstanceOf(InfrastructureError);
        expect(error!.message, `${engine}: ${row.name}`).toMatch(row.message);
        await nothingRan(fake, w, trace);
      }
    }
  });

  test("AC-6.3: a container that cannot start is an infrastructure error and the script never runs elsewhere", async () => {
    for (const engine of ENGINES) {
      for (const code of [125, 126, 127]) {
        const fake = await fakes();
        await fake.behave(`echo "cannot start container" >&2; status=${code}`);
        const trace = await bwrapTrace(fake);
        const w = await world({ engine });
        const error = await rejection(w.run());
        expect(error, `${engine} ${code}`).toBeInstanceOf(InfrastructureError);
        expect(error!.message).toMatch(/could not start/);
        expect(error!.message).toMatch(/cannot start container/);
        expect(existsSync(marker(w))).toBe(false);
        expect(existsSync(trace)).toBe(false);
      }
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

  test("AC-6.5: a script's own failure is not a setup failure, whatever status it exits with", async () => {
    const fake = await fakes();
    const w = await world();
    await fake.behave(`echo '{"outcome":"failure","summary":"nope"}'`);
    expect(output(await w.run())).toMatchObject({ passed: false, summary: "nope" });
    await fake.behave(`echo "boom" >&2; status=1`);
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/script\.run apply failed/);
    // A script that produced output and exited 125, 126 or 127 ran: that is its failure, not an engine that could not start it.
    for (const code of [125, 126, 127]) {
      await fake.behave(`echo '{"outcome":"success","summary":"partial"}'; echo "script died" >&2; status=${code}`);
      const overlap = await rejection(w.run());
      expect(overlap).toBeInstanceOf(InfrastructureError);
      expect(overlap!.message).toMatch(/script\.run apply failed/);
      expect(overlap!.message).not.toMatch(/could not start/);
    }
  });
});
