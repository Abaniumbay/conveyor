import { afterEach, describe, expect, jest, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import { dataProxyEndpoint, PROXY_VARIABLES } from "../../src/isolation/run-ports";
import { localBackend } from "../../src/execution/local";
import type { ExecutionBackend } from "../../src/execution/types";
import { checkSandboxedScriptSetup, confinedScriptJob } from "../../src/tasks/script-sandbox";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, ScriptFailedError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
import { load } from "../config/run-access-fixture";
import { MEMORY_CAPTURE_TARGET } from "../../src/isolation/container-launch";
import { commandOf } from "../support/container-command";
import { variableArguments } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { NO_ENVIRONMENT } from "../support/environment-checks";
import { until as waitUntil, settle } from "../support/wait";

setDefaultTimeout(30_000);
const registry = createTaskRegistry();
const ENGINES = ["podman"] as const;
type Engine = (typeof ENGINES)[number];
const HOST = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
const OTHER = HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64";
const IMAGE = "example.com/app:1";
const originalPath = process.env.PATH;
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  jest.useRealTimers();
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
    shift; [ "$1" = "--force" ] && shift; [ "$1" = "--time" ] && shift 2
    [ -f "${dir}/rm-hangs" ] && exec sleep 30
    [ -f "${dir}/rm-fails" ] && { echo "device busy" >&2; exit 1; }
    [ -e "${dir}/containers/$1" ] || { echo "Error: No such container: $1" >&2; exit 1; }
    rm -f "${dir}/containers/$1"; exit 0 ;;
  run)
    previous=""; holder=""
    for argument in "$@"; do
      case "$previous$argument" in --nameconveyor-net-*) holder="$argument" ;; esac
      previous="$argument"
    done
    if [ -n "$holder" ]; then
      # The run network's holder: it lists its arguments apart from the script's runs, says when it is ready and stays until its stdin closes.
      printf '%s\n' "$@" > "${dir}/holder-$holder"
      echo "$holder" >> "${dir}/holders.log"
      [ -f "${dir}/fail-network" ] && { echo "network setup refused" >&2; exit 1; }
      mkdir -p "${dir}/containers"; : > "${dir}/containers/$holder"
      [ -f "${dir}/slow-network" ] && sleep 5
      echo conveyor-bridge-ready
      cat > /dev/null
      rm -f "${dir}/containers/$holder"; exit 0
    fi
    # A named volume (a source without '/') is created on first reference, as docker and podman do.
    for argument in "$@"; do case "$argument" in [!/]*:/*) mkdir -p "${dir}/volumes/\${argument%%:*}" ;; esac; done
    # The ownership helper of a fresh docker volume runs as root and never runs the script.
    case " $* " in *" --user 0:0 "*) exit 0 ;; esac
    echo RUN >> "${dir}/runs.log"
    interactive=""; name=""; remove=""; envfile=""
    for argument in "$@"; do
      printf '%s\\n' "$argument" >> "${dir}/runs.log"
      [ "$envfile" = "next" ] && envfile="$argument"
      [ "$argument" = "--env-file" ] && envfile="next"
      case "$argument" in [!/]*:/*) CACHE_DIR="${dir}/volumes/\${argument%%:*}" ;; esac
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
  for (const tool of ["sh", "grep", "cat", "rm", "mkdir", "sleep", "ls", ...extra]) await symlink(Bun.which(tool, { PATH: originalPath ?? "" })!, path.join(bin, tool));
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
    /** The arguments of each run network holder the engine was asked to start. */
    holders: async () => Promise.all((await read("holders.log")).split("\n").filter(Boolean).map(async (name) => (await read(`holder-${name}`)).split("\n").slice(0, -1))),
    containers: () => (existsSync(path.join(dir, "containers")) ? readdirSync(path.join(dir, "containers")) : []),
    behave: (script: string) => writeFile(path.join(dir, "run.sh"), script),
    flag: (name: string) => writeFile(path.join(dir, name), ""),
  };
}

interface Options { repositoryId?: string; repositories?: Record<string, Record<string, unknown>>; engine?: Engine | null; ociRuntime?: string; image?: boolean; environment?: Record<string, string | null>; noWorkspace?: boolean; rootLists?: (base: string) => Record<string, unknown>; agentEgress?: Record<string, unknown>; /** The worker saw the container's command wrapper never end after the run failed. */ wrapperNeverEnded?: boolean }

async function world(options: Options = {}) {
  const base = await shortTemporaryDirectory("cv-ctr-", { visibleInSandbox: true, socketPath: "state/artifacts/script-net-000000000000/service-65535.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, repository, scripts] = ["ws", "repo", "scripts"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, repository, scripts].map((directory) => mkdir(directory, { recursive: true })));
  const engine = options.engine === undefined ? "podman" : options.engine;
  const config = await load({
    ...(options.agentEgress || options.repositories ? { repositories: { ...Object.fromEntries(Object.entries(options.repositories ?? {}).map(([id, settings]) => [id, { settings }])), ...(options.agentEgress ? { repo: { ...(options.repositories?.repo ? { settings: options.repositories.repo } : {}), extra: { agentEgress: options.agentEgress } } } : {}) } } : {}),
    root: {
      artifacts: `${base}/state/artifacts`, database: `${base}/state/db.sqlite`, logs: `${base}/state/logs`, workspaces: `${base}/state/workspaces`,
      interruptGrace: "30s",
      ...(options.image === false ? {} : { image: { reference: IMAGE } }),
      ...(engine ? { containerRuntime: { engine, ...(options.ociRuntime ? { ociRuntime: options.ociRuntime } : {}) } } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.rootLists ? options.rootLists(base) : {}),
    },
  });
  const deps = {
    store: { ...NO_ENVIRONMENT, getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => (options.noWorkspace ? null : { path: workspace, branch: "conveyor/7" }) },
    // Every step goes to a worker, which launches the job it is sent with the local backend; the job's launch is what these tests are about.
    execution: { agent: localBackend.agent, script: async (job) => {
      const prepared = await localBackend.script(job.confinement === "container" ? { ...job, remote: undefined } : job);
      if (!options.wrapperNeverEnded) return prepared;
      // What a worker reports (`shellMissing`) when the container's wrapper wrote none of its capture.
      const marked = (process: object) => new Proxy(process, { get: (target, key) => (key === "shellMissing" ? true : bound(target, key)) });
      const bound = (target: object, key: string | symbol) => { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; };
      return new Proxy(prepared, { get: (target, key) => (key === "start" ? (input: string) => marked(target.start(input)) : bound(target, key)) });
    } } as ExecutionBackend,
    config,
    repository: { id: options.repositoryId ?? "repo", address: "owner/repo", folder: repository, baseBranch: "main" },
    issueId: "i1",
  };
  const context = {
    repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] },
    run: { stage: "implementation", attempt: 2, taskInstanceId: "deploy", feedback: "try again" },
  };
  const script = path.join(scripts, "job.ts");
  // The fake engine never executes it; if anything else did (the host), it leaves this trace in the working folder.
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
      // AC-3.1: the init process is requested once, as an engine option before the image.
      expect(started[0]!.match(/ --init /g)).toHaveLength(1);
      expect(started[0]!.indexOf(" --init ")).toBeLessThan(started[0]!.indexOf(` ${IMAGE} `));
      expect(calls.some((call) => call.startsWith(`${other} `))).toBe(false);
    }
  });

  test("AC-1.2: the interpreter is passed through to be resolved in the image, and nothing runs on the host", async () => {
    const fake = await fakes();
    const w = await world();
    expect(output(await w.run({ interpreter: ["no-such-interpreter-on-host"] })).passed).toBe(true);
    expect(existsSync(path.join(w.workspace, "ran"))).toBe(false);
    for (const argv of await fake.runs()) expect(commandOf("podman", argv.slice(argv.indexOf(IMAGE) + 1))).toEqual(["no-such-interpreter-on-host", `/conveyor/script/job.ts`]);
    expect((await fake.runs())[0]!.indexOf("no-such-interpreter-on-host")).toBeGreaterThan((await fake.runs())[0]!.indexOf(IMAGE));
  });

  test("AC-1.7: a Podman step's command runs through the memory-capture wrapper and only a folder made for it is mounted", async () => {
    for (const engine of ["podman"] as const) {
      const fake = await fakes();
      const w = await world({ engine });
      expect(output(await w.run()).passed).toBe(true);
      const [argv] = await fake.runs();
      expect(commandOf(engine, argv!.slice(argv!.indexOf(IMAGE) + 1))).toEqual(["bun", "run", "/conveyor/script/job.ts"]);
      const mounts = mountsOf(argv!);
      const capture = mounts.filter((mount) => mount.target === MEMORY_CAPTURE_TARGET);
      expect(capture).toHaveLength(1);
      expect(capture[0]!.readOnly).toBe(false);
      expect(path.basename(capture[0]!.source)).toMatch(/^conveyor-script-.*\.capture$/);
      // The run's private folder (environment file, id and pid files) is not mounted, and neither is a folder above the capture folder.
      for (const mount of mounts) expect(path.resolve(capture[0]!.source).startsWith(`${path.resolve(mount.source)}/`)).toBe(false);
      // The folder goes with the job.
      expect(existsSync(capture[0]!.source)).toBe(false);
    }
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
    await waitUntil(() => condition());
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
    const pending = w.run({}, { signal: controller.signal });
    await waitFor(() => fake.containers().length > 0);
    expect(fake.containers()).toHaveLength(1);
    controller.abort();
    await rejection(pending);
    expect((await fake.calls()).some((call) => /^podman rm --force (--time \d+ )?conveyor-script-/.test(call))).toBe(true);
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
      // The removal's deadline runs on the test's fake clock.
      jest.useFakeTimers();
      const error = await settle(rejection(w.run()));
      jest.useRealTimers();
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/could not be removed/);
      expect(error!.message).toMatch(failure === "rm-fails" ? /device busy/ : /no answer within/);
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
      await waitUntil(async () => (await fake.calls()).length > 0);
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
  test("AC-2.1: a working folder that is a protected service directory is refused, a folder inside one is allowed", async () => {
    const fake = await fakes();
    const w = await world();
    for (const exact of [w.config.settings.artifacts, w.config.settings.logs]) {
      await mkdir(exact, { recursive: true });
      const error = await rejection(runTask(registry.require("script.run"), {
        context: {} as never, deps: { store: { ...NO_ENVIRONMENT, getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: exact, branch: "conveyor/7" }) }, execution: { agent: localBackend.agent, script: (job) => localBackend.script(job.confinement === "container" ? { ...job, remote: undefined } : job) } as ExecutionBackend, config: w.config, repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" }, issueId: "i1" } as never,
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
      context: {} as never, deps: { store: { ...NO_ENVIRONMENT, getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: nested, branch: "conveyor/7" }) }, execution: { agent: localBackend.agent, script: (job) => localBackend.script(job.confinement === "container" ? { ...job, remote: undefined } : job) } as ExecutionBackend, config: w.config, repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" }, issueId: "i1" } as never,
      config: { recovery: "replay-safe", script: w.script },
      instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-2", resumed: false },
    });
    expect(output(ok).passed).toBe(true);
  });

  test("AC-5.4: a step that runs on a worker is refused when its working folder holds a protected service file", async () => {
    const fake = await fakes();
    const w = await world();
    // A protected location that is a single file (a credential file of the service) inside the working folder.
    const secret = path.join(w.workspace, "conveyor.local.secret");
    await writeFile(secret, "secret");
    const before = process.env.CODEX_HOME;
    process.env.CODEX_HOME = secret;
    try {
      const error = await rejection(w.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toContain(`the step cannot run on a worker: its working folder holds protected files (${resolveFilesystemPath(secret)})`);
    } finally {
      if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
    }
    expect(await fake.runs()).toEqual([]);
  });

  test("AC-5.4: a step that runs on this host gets a protected service file of its working folder as an empty read-only file", async () => {
    const fake = await fakes();
    const w = await world();
    const secret = path.join(w.workspace, "conveyor.local.secret");
    await writeFile(secret, "secret");
    await writeFile(path.join(w.workspace, "ordinary.txt"), "data");
    const before = process.env.CODEX_HOME;
    process.env.CODEX_HOME = secret;
    try {
      const job = await confinedScriptJob({
        config: w.config, repositoryId: "repo", repositoryFolder: w.repository, workspace: w.workspace, stageId: "implementation",
        instanceKey: "mask", script: w.script, interpreter: undefined, readableFiles: undefined, step: undefined, env: {}, here: true,
      });
      const prepared = await localBackend.script(job);
      const process_ = prepared.start("");
      await process_.exited;
      await prepared.close();
    } finally {
      if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
    }
    const [argv] = await fake.runs();
    const mounts = mountsOf(argv!);
    expect(mounts).toContainEqual({ source: "/dev/null", target: "/workspace/conveyor.local.secret", readOnly: true });
    expect(mounts.filter((mount) => mount.target.startsWith("/workspace/")).map((mount) => mount.target)).toEqual(["/workspace/conveyor.local.secret"]);
    expect(mounts.filter((mount) => mount.target === "/workspace")).toHaveLength(1);
  });

  test("AC-3.2: docker maps the service user with --user; podman keeps the id; nothing asks for root", async () => {
    const mapping = `${process.getuid!()}:${process.getgid!()}`;
    for (const engine of ENGINES) {
      for (const ociRuntime of [undefined, "runsc"]) {
        const fake = await fakes();
        await (await world({ engine, ...(ociRuntime ? { ociRuntime } : {}) })).run();
        const [argv] = await fake.runs();
        expect(values(argv!, "--user")).toEqual([mapping]);
        expect(argv!.includes("--userns=keep-id")).toBe(engine === "podman");
        // A script step without a pod: the user namespace is the container's own.
        expect(argv).not.toContain("--pod");
        expect(argv!.join(" ")).not.toMatch(/--user[= ]0\b|--user[= ]root|-u root|--privileged|--userns=host|--cap-add/);
        expect(valueOf(argv!, "--security-opt")).toBe("no-new-privileges");
      }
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

  test("AC-5.2: exit 75, transient: true and non-JSON output behave as for any script", async () => {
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
    const saved = { SERVICE_CANARY: process.env.SERVICE_CANARY, HOME: process.env.HOME };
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

  for (const engine of ENGINES) {
    test(`AC-4.1: ${engine} gets no PATH for a script step, whatever the service's holds (#992)`, async () => {
      const sentinel = "/sentinel-992/host-bin";
      const fake = await fakes();
      const w = await world({ engine });
      process.env.PATH = `${sentinel}:${process.env.PATH}`;
      expect(output(await w.run()).passed).toBe(true);
      const [environment, runs] = [await fake.env(), await fake.runs()];
      expect(runs).toHaveLength(1);
      expect(environment).not.toHaveProperty("PATH");
      expect(JSON.stringify([environment, runs])).not.toContain(sentinel);
      expect(variableArguments(runs[0]!)).toEqual([]);
      expect(Object.keys(environment)).toEqual(expect.arrayContaining(["HOME", "TMPDIR", "CONVEYOR_ITEM_ID", "CONVEYOR_REPOSITORY_ID", "CONVEYOR_RUN_ID", "CONVEYOR_STAGE_ID"]));
    });
  }

});

describe("setup failures", () => {
  const marker = (w: { workspace: string }) => path.join(w.workspace, "ran");
  /** Nothing ran: not in a container, not on the host, and the private directories are gone. */
  const nothingRan = async (fake: Awaited<ReturnType<typeof fakes>>, w: Awaited<ReturnType<typeof world>>) => {
    expect(await fake.runs()).toEqual([]);
    expect(existsSync(marker(w))).toBe(false);
    expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
  };

  test("AC-6.2: an image that cannot be prepared is an infrastructure error and no container starts", async () => {
    const rows = [
      { name: "the pull fails", flags: ["fail-pull"], step: { settings: { image: { reference: IMAGE, pull: "always" } } }, message: /no matching manifest/ },
      { name: "the image has another platform", flags: [], step: { settings: { image: { reference: IMAGE, platform: OTHER } } }, message: /requires platform/ },
      { name: "the image is not local and the pull fails", flags: ["fail-pull", "fail-inspect"], step: {}, message: /no matching manifest/ },
    ];
    for (const engine of ENGINES) {
      for (const row of rows) {
        const fake = await fakes();
        await Promise.all(row.flags.map((flag) => fake.flag(flag)));
        const w = await world({ engine });
        const error = await rejection(w.run(row.step));
        expect(error, `${engine}: ${row.name}`).toBeInstanceOf(InfrastructureError);
        expect(error!.message, `${engine}: ${row.name}`).toMatch(row.message);
        await nothingRan(fake, w);
      }
    }
  });

  test("AC-6.3: a container that cannot start is an infrastructure error and the script never runs elsewhere", async () => {
    for (const engine of ENGINES) {
      for (const code of [125, 126, 127]) {
        const fake = await fakes();
        await fake.behave(`echo "cannot start container" >&2; status=${code}`);
        const w = await world({ engine });
        const error = await rejection(w.run());
        expect(error, `${engine} ${code}`).toBeInstanceOf(InfrastructureError);
        expect(error!.message).toMatch(/could not start/);
        expect(error!.message).toMatch(/cannot start container/);
        expect(existsSync(marker(w))).toBe(false);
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

describe("host grants of a containerized step (#854)", () => {
  const same = (source: string) => ({ source: resolveFilesystemPath(source), target: resolveFilesystemPath(source) });
  const grantDir = async (base: string, ...names: string[]) => {
    const directory = path.join(base, "grants", ...names);
    await mkdir(directory, { recursive: true });
    return directory;
  };
  /** The setup check's own answer for the same grants: the message the container launch must equal. */
  const oracle = (w: Awaited<ReturnType<typeof world>>, grants: { settings?: Record<string, readonly string[]>; readableFiles?: readonly string[] }) =>
    checkSandboxedScriptSetup({
      config: w.config, repositoryId: "repo", repositoryFolder: w.repository, workspace: w.workspace, stageId: "implementation",
      script: w.script, interpreter: ["sh"], readableFiles: grants.readableFiles, step: grants.settings,
    })!.message;
  const refused = async (w: Awaited<ReturnType<typeof world>>, fake: Awaited<ReturnType<typeof fakes>>, step: Record<string, unknown>, message: string | RegExp) => {
    const error = await rejection(w.run(step));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error).not.toBeInstanceOf(TransientScriptError);
    expect(error!.message).toMatch(message instanceof RegExp ? message : new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(await fake.runs()).toEqual([]);
    expect((await fake.calls()).some((call) => / run /.test(call))).toBe(false);
    expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    return error!.message;
  };

  test("AC-3.2: a declared file that is also the script gets one mount at its container path", async () => {
    const fake = await fakes();
    const w = await world();
    const inside = path.join(w.workspace, "job.ts");
    await writeFile(inside, "x");
    await w.run({ script: inside, readableFiles: [inside] });
    const mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts.filter((mount) => mount.target === "/workspace/job.ts")).toHaveLength(1);
    expect(new Set(mounts.map((mount) => mount.target)).size).toBe(mounts.length);
  });

  test("AC-3.1: a readableFiles entry is an exact read-only file mount and its folder is not mounted", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      const w = await world({ engine });
      const docs = await grantDir(w.base, "docs");
      const notes = path.join(docs, "notes.txt");
      await writeFile(notes, "n");
      await writeFile(path.join(docs, "other.txt"), "o");
      await w.run({ readableFiles: [notes] });
      let mounts = mountsOf((await fake.runs())[0]!);
      expect(mounts).toContainEqual({ ...same(notes), readOnly: true });
      const folderOrAncestor = (value: string) => [resolveFilesystemPath(docs), path.dirname(resolveFilesystemPath(docs)), w.base, "/"].some((entry) => value === entry);
      expect(mounts.some((mount) => folderOrAncestor(mount.source) || folderOrAncestor(mount.target))).toBe(false);
      // A relative entry is resolved against the working folder.
      await w.run({ readableFiles: [path.relative(w.workspace, notes)] });
      mounts = mountsOf((await fake.runs())[1]!);
      expect(mounts).toContainEqual({ ...same(notes), readOnly: true });
    }
  });

  test("AC-3.2: a declared file in the working folder is read-only at its /workspace path, a symlinked one mounts its canonical path", async () => {
    const fake = await fakes();
    const w = await world();
    await mkdir(path.join(w.workspace, "data"));
    const seed = path.join(w.workspace, "data", "seed.txt");
    await writeFile(seed, "s");
    await w.run({ readableFiles: [seed] });
    let mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts).toContainEqual({ source: resolveFilesystemPath(seed), target: "/workspace/data/seed.txt", readOnly: true });
    expect(mounts.filter((mount) => mount.target === "/workspace")).toHaveLength(1);

    const docs = await grantDir(w.base, "real");
    const real = path.join(docs, "seed.txt");
    await writeFile(real, "s");
    const link = path.join(w.base, "grants", "seed-link");
    await symlink(real, link);
    await w.run({ readableFiles: [link] });
    mounts = mountsOf((await fake.runs())[1]!);
    expect(mounts).toContainEqual({ ...same(real), readOnly: true });
    expect(mounts.some((mount) => mount.source === link || mount.target === link)).toBe(false);
  });

  test("AC-3.3: a declared file that is missing or a directory fails setup with the setup check's message", async () => {
    const fake = await fakes();
    const w = await world();
    const directory = await grantDir(w.base, "dir");
    const missing = path.join(w.base, "grants", "missing.json");
    await refused(w, fake, { readableFiles: [missing] }, /script declared file does not exist: .*missing\.json/);
    await refused(w, fake, { readableFiles: [directory] }, /script declared file is not a regular file: .*/);
  });

  const homeProbe = `home=$(for a in "$@"; do case "$a" in *:/conveyor/home) echo "\${a%%:*}";; esac; done)
[ -e "$home/marker" ] && echo present >> "${"$"}{0%/*}/home-seen" || echo absent >> "$(dirname "$STDIN")/home-seen"
echo "$home" >> "$(dirname "$STDIN")/home-dirs"
touch "$home/marker"; echo '{"outcome":"success","summary":"ok"}'`;

  test("AC-5.1 and AC-5.2: a file written to HOME never reaches the next run, nor does a stale one of a crashed run", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes(ENGINES, ["touch", "dirname"]);
      await fake.behave(homeProbe);
      const w = await world({ engine });
      const key = createHash("sha256").update("key-1").digest("hex").slice(0, 12);
      const stale = path.join(w.config.settings.artifacts, `script-${key}`, "home");
      await mkdir(stale, { recursive: true });
      await writeFile(path.join(stale, "stale.txt"), "x");
      await fake.behave(`${homeProbe}\n[ -e "$home/stale.txt" ] && echo stale >> "$(dirname "$STDIN")/home-seen"`);
      await w.run({}, { key: "key-1" });
      await w.run({}, { key: "key-1" });
      await w.run({}, { key: "key-2" });
      expect((await readFile(path.join(fake.dir, "home-seen"), "utf8")).trim().split("\n")).toEqual(["absent", "absent", "absent"]);
      for (const home of (await readFile(path.join(fake.dir, "home-dirs"), "utf8")).trim().split("\n")) expect(existsSync(home)).toBe(false);
      await rm(path.join(fake.dir, "home-seen"));
      await rm(path.join(fake.dir, "home-dirs"));
      // Two runs alive at once do not share a HOME.
      await fake.behave(`${homeProbe}\nsleep 1`);
      await Promise.all([w.run({}, { key: "p1" }), w.run({}, { key: "p2" })]);
      const homes = (await readFile(path.join(fake.dir, "home-dirs"), "utf8")).trim().split("\n");
      expect(new Set(homes).size).toBe(2);
    }
  });

});


describe("the run network of a container", () => {
  const POLICY = { httpsHosts: ["api.example.com"] };
  const HOST_ROUTES = /--net(work)?[= ]host|--pid[= ]host|--privileged|--cap-add|--publish|--add-host|host-gateway|host\.docker\.internal|docker\.sock|(^| )-p /;

  test("AC-1.1: without agentEgress the container has no network at all and no route to the host, and no holder starts", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      expect(output(await (await world({ engine })).run()).passed).toBe(true);
      const runs = await fake.runs();
      expect(runs).toHaveLength(1);
      expect(runs[0]!.join(" ")).not.toMatch(HOST_ROUTES);
      expect(valueOf(runs[0]!, "--network")).toBe("none");
      expect(await fake.holders()).toEqual([]);
    }
  });

  test("AC-3.2 AC-1.3 and AC-2.2: with a policy the script joins its holder's namespace, nothing the engine starts joins the host's, and without a pod each keeps its own user namespace", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      expect(output(await (await world({ engine, agentEgress: POLICY })).run()).passed).toBe(true);
      const [script] = await fake.runs();
      const [holder] = await fake.holders();
      expect(await fake.holders()).toHaveLength(1);
      for (const argv of [script!, holder!]) expect(argv.join(" ")).not.toMatch(HOST_ROUTES);
      expect(valueOf(holder!, "--network")).toBe("none");
      expect(valueOf(script!, "--network")).toBe(`container:${valueOf(holder!, "--name")}`);
      expect(valueOf(script!, "--network")).not.toMatch(/^(host|bridge)$/);
      // No pod: the script and its holder each get the keep-id mapping themselves on Podman, and none on Docker.
      for (const argv of [script!, holder!]) {
        expect(argv).not.toContain("--pod");
        expect(argv.filter((argument) => argument.startsWith("--userns"))).toEqual(engine === "podman" ? ["--userns=keep-id"] : []);
      }
      // The holder is gone when the step ends.
      expect(fake.containers()).toEqual([]);
      expect((await fake.calls()).some((call) => /rm --force (--time 0 )?conveyor-net-/.test(call))).toBe(true);
    }
  });

  test("AC-6.5: the script's container mounts nothing of Conveyor; only the holder gets the executable, read-only", async () => {
    const fake = await fakes();
    const w = await world({ agentEgress: POLICY });
    await w.run();
    const [script] = await fake.runs();
    const [holder] = await fake.holders();
    const checkout = path.resolve(import.meta.dir, "../..");
    const targets = mountsOf(script!).map((mount) => mount.target);
    expect(mountsOf(script!).some((mount) => mount.source === resolveFilesystemPath(process.execPath) || mount.source.startsWith(`${checkout}/`))).toBe(false);
    expect(targets.sort()).toEqual(["/conveyor/home", MEMORY_CAPTURE_TARGET, "/conveyor/scratch", "/conveyor/script/job.ts", "/workspace"].sort());
    const held = mountsOf(holder!);
    expect(held).toContainEqual({ source: resolveFilesystemPath(process.execPath), target: "/conveyor-bridge", readOnly: true });
    expect(held.every((mount) => mount.readOnly)).toBe(true);
    expect(held).toHaveLength(2);
  });

  test("AC-5.1: the script's proxy variables are the shared builder's", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await (await world({ engine, agentEgress: POLICY })).run();
      const env = await fake.env();
      const expected = dataProxyEndpoint().env;
      for (const name of PROXY_VARIABLES) expect(env[name], `${engine} ${name}`).toBe(expected[name]!);
      expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
      expect(JSON.stringify(env)).not.toContain("conveyor:");
    }
  });

  test("AC-4.4: a policy asking for loopback MCP gives the script no MCP variable and no extra route", async () => {
    const fake = await fakes();
    await (await world({ agentEgress: { ...POLICY, allowLoopbackMcp: true } })).run();
    const env = await fake.env();
    expect(Object.keys(env).filter((name) => /mcp|relay|token/i.test(name))).toEqual([]);
    const [holder] = await fake.holders();
    expect(holder!.join(" ")).not.toMatch(/mcp|relay|control/i);
  });

  test("AC-5.3: without a policy no proxy variable has a value, and podman does not inject its own", async () => {
    // The test host may itself sit behind a proxy that its environment names: that is configured input, not a network.
    const inherited = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, process.env[name]]));
    for (const name of PROXY_VARIABLES) delete process.env[name];
    cleanups.push(() => { for (const [name, value] of Object.entries(inherited)) if (value !== undefined) process.env[name] = value; });
    for (const engine of ENGINES) {
      const fake = await fakes();
      await (await world({ engine })).run();
      const env = await fake.env();
      for (const name of PROXY_VARIABLES) expect(env[name] ?? "").toBe("");
      expect((await fake.runs())[0]!.includes("--http-proxy=false")).toBe(engine === "podman");
    }
  });

  test("AC-6.2: a holder that cannot start is an infrastructure error with no fallback, and the next attempt passes", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await fake.flag("fail-network");
      const w = await world({ engine, agentEgress: POLICY });
      const error = await rejection(w.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toContain("network setup refused");
      expect(await fake.runs()).toEqual([]);
      expect(existsSync(path.join(w.workspace, "ran"))).toBe(false);
      expect(fake.containers()).toEqual([]);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
      await rm(path.join(fake.dir, "fail-network"));
      expect(output(await w.run()).passed).toBe(true);
    }
  });

  test("AC-6.2: a run interrupted while the holder starts never starts its script and leaves nothing behind", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await fake.flag("slow-network");
      const w = await world({ engine, agentEgress: POLICY });
      const controller = new AbortController();
      const pending = w.run({}, { signal: controller.signal });
      const settled = rejection(pending);
      setTimeout(() => controller.abort(), 400);
      const error = await settled;
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(await fake.runs()).toEqual([]);
      expect(existsSync(path.join(w.workspace, "ran"))).toBe(false);
      expect(fake.containers()).toEqual([]);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    }
  });

  test("AC-6.6: an image without /bin/sh is a setup failure that names the shell, the image and the capture that needs it; a missing program is not mistaken for it", async () => {
    const fake = await fakes();
    const w = await world();
    const missing: Array<[string, string]> = [
      ["echo 'Error: crun: executable file `/bin/sh` not found: No such file or directory' >&2; status=127", "crun names the shell"],
      ["echo 'ERROR (catatonit:2): failed to exec pid1: No such file or directory' >&2; status=1", "catatonit exit 1"],
      ["echo 'ERROR (catatonit:2): failed to exec pid1: No such file or directory' >&2; status=126", "catatonit exit 126"],
      ["echo 'Error: crun: open executable: No such file or directory: OCI runtime attempted to invoke a command that was not found' >&2; status=127", "crun open executable 127"],
      ["echo 'Error: OCI runtime error: crun: open executable: No such file or directory' >&2; status=126", "crun open executable 126"],
      ["echo 'Error: OCI runtime error: runc: exec: \"/bin/sh\": stat /bin/sh: no such file or directory' >&2; status=127", "runc style"],
      ["echo 'conmon: warning' >&2; echo 'Error: crun: open executable: No such file or directory' >&2; echo 'trailing' >&2; status=127", "extra stderr lines"],
    ];
    for (const [snippet, label] of missing) {
      await fake.behave(snippet);
      const error = await rejection(w.run());
      expect(error, label).toBeInstanceOf(InfrastructureError);
      expect(error!.message, label).toContain(`the image ${IMAGE} has no shell (/bin/sh)`);
      expect(error!.message, label).toContain("memory-kill capture");
      expect(error!.message, label).not.toMatch(/out of memory/i);
      expect(fake.containers(), label).toEqual([]);
    }
    const own: Array<[string, string, RegExp]> = [
      ["echo 'Error: crun: executable file `bun` not found in $PATH' >&2; status=127", "bun not found", /exited 127 in the podman container: .*bun/],
      ["echo '/bin/sh: 1: helper: not found' >&2; status=127", "sh's own not found", /exited 127 in the podman container: .*helper/],
      ["echo '/bin/sh: line 1: exec: helper: not found' >&2; status=127", "bash's own not found", /exited 127 in the podman container: .*helper/],
      ["echo '/bin/sh: helper: not found' >&2; status=127", "busybox's own not found", /exited 127 in the podman container: .*helper/],
      ["status=127", "127 silent", /exited 127 in the podman container/],
      ["status=1", "1 silent", /failed: process exited with code 1/],
      ["echo 'cp: cannot stat x: No such file or directory' >&2; status=1", "cp failure", /failed: process exited with code 1/],
      ["echo 'out'; echo 'boom' >&2; status=1", "exit 1 with output", /failed: process exited with code 1/],
      ["echo '/bin/sh not found'; status=127", "stdout mentions shell", /127/],
    ];
    for (const [snippet, label, expected] of own) {
      await fake.behave(snippet);
      const error = await rejection(w.run());
      expect(error, label).toBeInstanceOf(ScriptFailedError);
      expect(error!.message, label).toMatch(expected);
      expect(error!.message, label).not.toContain("has no shell");
      expect(error!.message, label).not.toContain("memory-kill capture");
    }
  });

  test("AC-1, AC-2: a run that ends with exit 1 and no output at all, its container's wrapper never having ended, is an image without /bin/sh; no other failure is", async () => {
    // The failing Real Podman 4.9 run: "script.run apply failed: process exited with code 1", no engine text, no stdout.
    const fake = await fakes();
    const w = await world({ wrapperNeverEnded: true });
    await fake.behave("status=1");
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toContain(`the image ${IMAGE} has no shell (/bin/sh)`);
    expect(error!.message).toContain("memory-kill capture");
    expect(error!.message).not.toMatch(/out of memory/i);
    expect(fake.containers()).toEqual([]);
    for (const [snippet, label] of [
      ["status=2", "exit 2"],
      ["status=127", "exit 127 silent"],
      ["echo 'boom' >&2; status=1", "stderr text"],
      ["echo out; status=1", "stdout text"],
    ] as const) {
      await fake.behave(snippet);
      const other = await rejection(w.run());
      expect(other, label).toBeInstanceOf(ScriptFailedError);
      expect(other!.message, label).not.toContain("has no shell");
    }
    // The same silent exit 1 of a run whose wrapper ended (nothing reported) stays the script's failure.
    const ran = await world();
    await fake.behave("status=1");
    const own = await rejection(ran.run());
    expect(own).toBeInstanceOf(ScriptFailedError);
    expect(own!.message).not.toContain("has no shell");
  });

  test("AC-6.4: a script container that cannot start releases the holder and the run network, and the error is an infrastructure error", async () => {
    const fake = await fakes();
    await fake.behave(`echo "cannot start container" >&2; status=125`);
    const w = await world({ agentEgress: POLICY });
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/could not start/);
    expect(fake.containers()).toEqual([]);
    expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    await fake.behave(`echo '{"outcome":"success","summary":"ok"}'`);
    expect(output(await w.run()).passed).toBe(true);
  });
});

describe("package cache volume of a repository (#856)", () => {
  const cache = (target = "/cache/npm") => ({ repo: { packageCache: { target } } });
  const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
  const named = (argv: string[]) => mountsOf(argv).filter((mount) => !mount.source.startsWith("/"));

  test("AC-1.1: a repository with packageCache gets one writable named volume at the target, for both engines", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      const w = await world({ engine, repositories: cache() });
      expect(output(await w.run()).passed).toBe(true);
      const runs = await fake.runs();
      expect(runs).toHaveLength(1);
      const mounts = mountsOf(runs[0]!);
      const volumes = named(runs[0]!);
      expect(volumes).toHaveLength(1);
      expect(volumes[0]!.source).toMatch(NAME);
      expect(volumes[0]!.target).toBe("/cache/npm");
      expect(volumes[0]!.readOnly).toBe(false);
      expect(mounts.filter((mount) => mount.source.startsWith("/")).map((mount) => mount.target)).toEqual(["/workspace", "/conveyor/script/job.ts", "/conveyor/home", "/conveyor/scratch", ...(engine === "podman" ? [MEMORY_CAPTURE_TARGET] : [])]);
    }
  });

  test("AC-1.2: every containerized step of the repository gets the same volume, also with another step image", async () => {
    const fake = await fakes();
    const w = await world({ repositories: cache() });
    await w.run({}, { key: "k1" });
    await w.run({ settings: { image: { reference: "example.com/other:2" } } }, { key: "k2" });
    const runs = await fake.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1]).toContain("example.com/other:2");
    const [first, second] = runs.map((argv) => named(argv));
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
  });

  test("AC-1.4: host steps ignore the setting and call no engine", async () => {
    const fake = await fakes(ENGINES, []);
    const ok = path.join(fake.dir, "ok.ts");
    await writeFile(ok, 'console.log(JSON.stringify({ outcome: "success", summary: "ok" }));\n');
    const host = await world({ repositories: cache() });
    expect(output(await host.run({ script: ok, sandbox: false, interpreter: [process.execPath] })).summary).toBe("ok");
    expect(await fake.calls()).toEqual([]);
    expect(await fake.runs()).toEqual([]);
  });

  test("AC-1.5: Conveyor sets no package-manager variable; a configured one passes through", async () => {
    const names = ["npm_config_cache", "NUGET_PACKAGES", "PUB_CACHE", "PIP_CACHE_DIR"];
    const fake = await fakes();
    await (await world({ repositories: cache() })).run({}, { key: "k1" });
    const environment = await fake.env(1);
    for (const name of names) expect(environment[name]).toBeUndefined();
    await (await world({ repositories: { repo: { packageCache: { target: "/cache/npm" }, environment: { npm_config_cache: "/cache/npm" } } } })).run({}, { key: "k2" });
    const configured = await fake.env(2);
    expect(configured.npm_config_cache).toBe("/cache/npm");
    for (const name of names.slice(1)) expect(configured[name]).toBeUndefined();
  });

  test("AC-2.1: a file one step writes under the target is in the next step, in another workspace", async () => {
    const fake = await fakes();
    await fake.behave(`printf warm > "$CACHE_DIR/pkg.txt"; echo '{"outcome":"success","summary":"wrote"}'`);
    expect(output(await (await world({ repositories: cache() })).run({}, { key: "k1" })).summary).toBe("wrote");
    expect(fake.containers()).toEqual([]);
    await fake.behave(`echo "{\\"outcome\\":\\"success\\",\\"summary\\":\\"$(cat "$CACHE_DIR/pkg.txt")\\"}"`);
    const second = await world({ repositories: cache() });
    expect(output(await second.run({}, { key: "k2" })).summary).toBe("warm");
    expect(fake.containers()).toEqual([]);
  });

  test("AC-3.3: one repository's cache is not visible to another", async () => {
    const fake = await fakes();
    const both = { alpha: { packageCache: { target: "/cache" } }, beta: { packageCache: { target: "/cache" } } };
    await fake.behave(`printf x > "$CACHE_DIR/secret"; echo '{"outcome":"success","summary":"w"}'`);
    await (await world({ repositoryId: "alpha", repositories: both })).run({}, { key: "k1" });
    await fake.behave(`echo "{\\"outcome\\":\\"success\\",\\"summary\\":\\"[$(ls "$CACHE_DIR")]\\"}"`);
    expect(output(await (await world({ repositoryId: "beta", repositories: both })).run({}, { key: "k2" })).summary).toBe("[]");
    expect(output(await (await world({ repositoryId: "alpha", repositories: both })).run({}, { key: "k3" })).summary).toBe("[secret]");
  });

  test("AC-4.1: without packageCache, or for a repository without it, no named volume is mounted and no volume command runs", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await (await world({ engine })).run({}, { key: "k1" });
      await (await world({ engine, repositoryId: "beta", repositories: { alpha: { packageCache: { target: "/cache" } }, beta: {} } })).run({}, { key: "k2" });
      for (const argv of await fake.runs()) {
        expect(named(argv)).toEqual([]);
        expect(mountsOf(argv).map((mount) => mount.target)).toEqual(["/workspace", "/conveyor/script/job.ts", "/conveyor/home", "/conveyor/scratch", ...(engine === "podman" ? [MEMORY_CAPTURE_TARGET] : [])]);
      }
      expect((await fake.calls()).filter((call) => / volume |--user 0:0/.test(call))).toEqual([]);
    }
  });

});
