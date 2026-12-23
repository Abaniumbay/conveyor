// Real-runtime checks of a containerized script step. Each engine is checked on its own and skipped, with the reason
// printed, unless it is usable here: a rootless Podman or an identity-mapped Docker daemon, the service not running as
// root, and a small image for the host platform already present locally under the tag below. Nothing here pulls:
// to run it, load any small shell image (busybox) and tag it `conveyor-test-busybox:local` for the engine.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readlinkSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { superviseProcess } from "../../src/execution/supervise";
import type { ExecutionProcess } from "../../src/execution/types";
import { removeContainer, renderContainerArgv, runEngine } from "../../src/isolation/container-launch";
import { packageCacheVolumeName } from "../../src/isolation/package-cache";
import { hostPlatform } from "../../src/isolation/image-preparation";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import { load } from "../config/run-access-fixture";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(60_000);
const IMAGE = TEST_IMAGE;
const ENGINES = REAL_ENGINES;

/** A host listener that counts connections and answers each with `reply`. */
async function hostListener(host: string, reply = "") {
  let count = 0;
  const server = net.createServer((connection) => { count += 1; connection.on("error", () => undefined); connection.end(reply); });
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as net.AddressInfo).port, connections: () => count };
}

const registry = createTaskRegistry();
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** `grants` builds the step's extra configuration (access lists, declared files) from the run's base folder, where it may create its host paths. */
async function runIn(engine: string, body: string, grants?: (base: string) => Promise<Record<string, unknown>>, agentEgress?: Record<string, unknown>, repositoryId = "repo", repositories?: Record<string, Record<string, unknown>>) {
  const base = await shortTemporaryDirectory("cv-real-", { visibleInSandbox: true });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, repository, scripts] = ["ws", "repo", "scripts"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, repository, scripts].map((directory) => mkdir(directory, { recursive: true })));
  await writeFile(path.join(workspace, "seen.txt"), "seen");
  const config = await load({
    ...(agentEgress || repositories ? { repositories: { ...Object.fromEntries(Object.entries(repositories ?? {}).map(([id, settings]) => [id, { settings }])), ...(agentEgress ? { repo: { ...(repositories?.repo ? { settings: repositories.repo } : {}), extra: { agentEgress } } } : {}) } } : {}),
    root: { artifacts: `${base}/state/artifacts`, database: `${base}/state/db.sqlite`, logs: `${base}/state/logs`, workspaces: `${base}/state/workspaces`, image: { reference: IMAGE }, containerRuntime: { engine } },
  });
  const deps = {
    store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: workspace }) },
    config, repository: { id: repositoryId, address: "owner/repo", folder: repository, baseBranch: "main" }, issueId: "i1",
  };
  const extra = grants ? await grants(base) : {};
  const script = path.join(scripts, "job.sh");
  await writeFile(script, `cat > /dev/null\n${body}\n`);
  const result: TaskResult = await runTask(registry.require("script.run"), {
    context: { repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] }, run: { stage: "implementation", attempt: 1, taskInstanceId: "deploy", feedback: null } } as never,
    deps: deps as never, config: { recovery: "replay-safe", script, interpreter: ["sh"], ...extra },
    instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-1", resumed: false },
  });
  return { workspace, base, summary: ((result as Extract<TaskResult, { status: "pass" }>).output as ScriptContext["results"][string]).summary };
}

for (const engine of ENGINES) {
  const reason = unusableReason(engine);
  if (reason) console.warn(`SKIPPED real-runtime container tests for ${engine}: ${reason}`);
  (reason ? describe.skip : describe)(`script.run in a real ${engine} container`, () => {
    test(`AC-2.2 (cache): a named volume is created on first use, writable by the service user, and persists across containers`, async () => {
      const id = `volume-${process.pid}-${Date.now()}`;
      const name = packageCacheVolumeName(id);
      cleanups.push(async () => { Bun.spawnSync([engine, "volume", "rm", "--force", name], { stdout: "ignore", stderr: "ignore" }); });
      expect(Bun.spawnSync([engine, "volume", "inspect", name], { stdout: "ignore", stderr: "ignore" }).exitCode).not.toBe(0);
      const repositories = { [id]: { packageCache: { target: "/cache/x" } } };
      const ok = `printf '{"outcome":"success","summary":"%s"}'`;
      await runIn(engine, `mkdir -p /cache/x/sub && echo warm > /cache/x/sub/f\n${ok} done`, undefined, undefined, id, repositories);
      expect(Bun.spawnSync([engine, "volume", "inspect", name], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
      const second = await runIn(engine, `${ok} "$(cat /cache/x/sub/f)"`, undefined, undefined, id, repositories);
      expect(second.summary).toBe("warm");
    });

    test(`AC-2.2: the working directory is /workspace and it is the bind-mounted working folder`, async () => {
      const { summary } = await runIn(engine, `printf '{"outcome":"success","summary":"%s|%s"}' "$(pwd)" "$(ls /workspace | tr '\\n' ' ')"`);
      const [cwd, listing] = summary.split("|");
      expect(cwd).toBe("/workspace");
      expect(listing).toContain("seen.txt");
    });

    test(`AC-3.1: a file written to /workspace is in the host working folder, owned by the service user`, async () => {
      const { workspace } = await runIn(engine, `echo hi > /workspace/made.txt\nprintf '{"outcome":"success","summary":"done"}'`);
      expect(await readFile(path.join(workspace, "made.txt"), "utf8")).toBe("hi\n");
      const stat = statSync(path.join(workspace, "made.txt"));
      expect([stat.uid, stat.gid]).toEqual([process.getuid!(), process.getgid!()]);
    });

    test(`AC-1.2: without agentEgress the step runs in another network namespace with only a loopback, and reaches no host listener`, async () => {
      const listener = await hostListener("127.0.0.1");
      const lan = Object.values(os.networkInterfaces()).flat().find((address) => address && !address.internal && address.family === "IPv4")?.address ?? "127.0.0.1";
      const { summary } = await runIn(engine, `host='${readlinkSync("/proc/self/ns/net")}'\nmine=$(readlink /proc/self/ns/net)\nnic=$(ls /sys/class/net | tr '\\n' ' ')\nnc -w 2 127.0.0.1 ${listener.port} < /dev/null; a=$?\nnc -w 2 ${lan} ${listener.port} < /dev/null; b=$?\nprintf '{"outcome":"success","summary":"%s|%s|%s"}' "$([ "$host" = "$mine" ] && echo same || echo other)" "$nic" "$a$b"`);
      const [namespace, interfaces, exits] = summary.split("|");
      expect(namespace).toBe("other");
      expect(interfaces!.trim()).toBe("lo");
      expect(exits).not.toMatch(/0/);
      expect(listener.connections()).toBe(0);
    });

    test(`AC-4.1: the process runs with the service user's ids, not root`, async () => {
      const { summary } = await runIn(engine, `printf '{"outcome":"success","summary":"%s|%s"}' "$(id -u)" "$(id -g)"`);
      const [uid, gid] = summary.split("|").map(Number);
      expect([uid, gid]).toEqual([process.getuid!(), process.getgid!()]);
      expect(uid).not.toBe(0);
    });

    test(`AC-1.3: a script writes through a writable root and the file lands on the host`, async () => {
      const { base } = await runIn(engine, `echo hi > "$OUT/made.txt"\nprintf '{"outcome":"success","summary":"done"}'`, async (base) => {
        await mkdir(path.join(base, "out"), { recursive: true });
        return { settings: { writableRoots: [path.join(base, "out")], environment: { OUT: path.join(base, "out") } } };
      });
      const made = path.join(base, "out", "made.txt");
      expect(await readFile(made, "utf8")).toBe("hi\n");
      expect(statSync(made).uid).toBe(process.getuid!());
    });

    test(`AC-2.3: a toolchain path can be read but not written`, async () => {
      const { base, summary } = await runIn(engine, `read=$(cat "$SDK/tool.txt")\nif (echo x > "$SDK/new.txt") 2>/dev/null; then wrote=yes; else wrote=no; fi\nprintf '{"outcome":"success","summary":"%s|%s"}' "$read" "$wrote"`, async (base) => {
        await mkdir(path.join(base, "sdk"), { recursive: true });
        await writeFile(path.join(base, "sdk", "tool.txt"), "tool");
        return { settings: { toolchainPaths: [path.join(base, "sdk")], environment: { SDK: path.join(base, "sdk") } } };
      });
      expect(summary).toBe("tool|no");
      expect(existsSync(path.join(base, "sdk", "new.txt"))).toBe(false);
    });

    test(`AC-3.4: a declared file is read but its siblings and folder are not visible`, async () => {
      const { summary } = await runIn(engine, `read=$(cat "$DOCS/notes.txt")\n(cat "$DOCS/other.txt") 2>/dev/null && other=yes || other=no\n(ls "$DOCS") >/dev/null 2>&1 && listed=yes || listed=no\n(echo x > "$DOCS/notes.txt") 2>/dev/null && wrote=yes || wrote=no\nprintf '{"outcome":"success","summary":"%s|%s|%s|%s"}' "$read" "$other" "$listed" "$wrote"`, async (base) => {
        await mkdir(path.join(base, "docs"), { recursive: true });
        await writeFile(path.join(base, "docs", "notes.txt"), "notes");
        await writeFile(path.join(base, "docs", "other.txt"), "other");
        return { readableFiles: [path.join(base, "docs", "notes.txt")], settings: { environment: { DOCS: path.join(base, "docs") } } };
      });
      expect(summary).toBe("notes|no|no|no");
    });

    test(`AC-5.3: two runs do not share HOME`, async () => {
      const body = `[ -e "$HOME/marker" ] && state=present || state=absent\ntouch "$HOME/marker"\nprintf '{"outcome":"success","summary":"%s"}' "$state"`;
      expect((await runIn(engine, body)).summary).toBe("absent");
      expect((await runIn(engine, body)).summary).toBe("absent");
    });
  });
}

for (const engine of ENGINES) {
  const reason = unusableReason(engine);
  (reason ? describe.skip : describe)(`the init process of a real ${engine} container`, () => {
    const environment = { ...(process.env as Record<string, string>) };
    /** Starts `script` in a container rendered for the engine, the client's output watched; `init` false removes the flag, to show what the flag changes. */
    async function launch(script: string, { init = true } = {}) {
      const name = `conveyor-init-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      const base = await shortTemporaryDirectory("cv-init-", { visibleInSandbox: true });
      cleanups.push(() => rm(base, { recursive: true, force: true }));
      await writeFile(path.join(base, "env"), "");
      const argv = renderContainerArgv({ engine, name, image: IMAGE, platform: hostPlatform(), workdir: "/", mounts: [], network: { mode: "none" }, environment: {}, environmentFile: path.join(base, "env"), user: { uid: process.getuid!(), gid: process.getgid!() }, command: ["sh", "-c", script] })
        .filter((argument) => init || argument !== "--init");
      cleanups.push(() => removeContainer(engine, engine, name, environment, 30_000).catch(() => undefined));
      const child = Bun.spawn([engine, ...argv], { env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      cleanups.push(async () => { child.kill("SIGKILL"); });
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let output = "";
      /** Waits until the command printed `marker`: it is running then. */
      const printed = async (marker: string, waitMs = 30_000) => {
        const end = Date.now() + waitMs;
        while (!output.includes(marker)) {
          const chunk = await Promise.race([reader.read(), Bun.sleep(Math.max(end - Date.now(), 1)).then(() => null)]);
          if (chunk === null) throw new Error(`the command did not print "${marker}" within ${waitMs}ms: ${output}`);
          if (chunk.done) throw new Error(`the container ended before it printed "${marker}": ${output}${await new Response(child.stderr).text()}`);
          output += decoder.decode(chunk.value);
        }
      };
      return { name, child, printed, output: () => output };
    }
    /** The names of the container's engine that are left. */
    const left = (name: string) => {
      const found = Bun.spawnSync([engine, "ps", "--all", "--filter", `name=${name}`, "--format", "{{.Names}}"], { stdout: "pipe", stderr: "pipe" });
      expect(found.exitCode).toBe(0);
      return found.stdout.toString().trim();
    };

    test("AC-5.1: no zombie is left by 200 orphaned commands, and without the init process there are some", async () => {
      // Each orphan outlives its parent, which exits at once; PID 1 then never waits for anything (it becomes `sleep`), so only an init process reaps them. A separate process counts the zombies.
      const script = `i=0; while [ $i -lt 200 ]; do (sh -c 'sleep 1' &) ; i=$((i+1)); done; echo spawned; exec sleep 30`;
      const zombies = async (init: boolean) => {
        const run = await launch(script, { init });
        await run.printed("spawned");
        await Bun.sleep(3_000);
        const counted = Bun.spawnSync([engine, "exec", run.name, "sh", "-c", `n=0; for s in /proc/[0-9]*/stat; do case "$(cat $s 2>/dev/null)" in *") Z "*) n=$((n+1));; esac; done; echo zombies=$n`], { stdout: "pipe", stderr: "pipe" });
        expect(counted.exitCode).toBe(0);
        await removeContainer(engine, engine, run.name, environment, 30_000);
        return Number(counted.stdout.toString().trim().replace("zombies=", ""));
      };
      expect(await zombies(true)).toBe(0);
      expect(await zombies(false)).toBeGreaterThan(0);
    });

    test("AC-6.1: the exit code of the command is the container's exit code, with the init process as PID 1", async () => {
      const run = await launch("echo pid1=$(cat /proc/1/comm); exit 3");
      expect(await run.child.exited).toBe(3);
      await run.printed("pid1=");
      // The command is `sh`: another PID 1 is the init process.
      expect(run.output()).not.toContain("pid1=sh");
    });

    for (const [what, command] of [["a command", "exec sleep 300"], ["a command that ignores the stop request", "trap '' TERM; while :; do sleep 1; done"]] as const) {
      test(`AC-7.1: the shared stop path ends ${what} within the grace and leaves no container`, async () => {
        const run = await launch(`echo ready; ${command}`);
        await run.printed("ready");
        const process: ExecutionProcess = { stdout: run.child.stdout, stderr: run.child.stderr, exited: run.child.exited, terminate: () => run.child.kill("SIGTERM"), kill: () => run.child.kill("SIGKILL") };
        const stop = new AbortController();
        const supervised = superviseProcess(process, { signal: stop.signal, interruptGraceMs: 2_000 });
        const started = Date.now();
        stop.abort();
        const outcome = await supervised;
        // What a run's close() does next.
        await removeContainer(engine, engine, run.name, environment, 30_000);
        expect(outcome.interrupted).toBe(true);
        expect(outcome.timedOut).toBe(false);
        expect(Date.now() - started).toBeLessThan(2_000 + 5_000);
        expect(left(run.name)).toBe("");
      });
    }
  });
}
