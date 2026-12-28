// Real-runtime checks of a containerized script step. Each engine is checked on its own and skipped, with the reason
// printed, unless it is usable here: a rootless Podman or an identity-mapped Docker daemon, the service not running as
// root, and a small image for the host platform already present locally under the tag below. Nothing here pulls:
// to run it, load any small shell image (busybox) and tag it `conveyor-test-busybox:local` for the engine.
import { afterEach, describe, expect, jest, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readlinkSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { localBackend } from "../../src/execution/local";
import type { ExecutionBackend } from "../../src/execution/types";
import { removeContainer, renderContainerArgv } from "../../src/isolation/container-launch";
import { packageCacheVolumeName } from "../../src/isolation/package-cache";
import { hostPlatform } from "../../src/isolation/image-preparation";
import { ConveyorStore } from "../../src/db/store";
import { collectProcess, RunnerProcessError } from "../../src/runner/json-process";
import { scriptRunVariables } from "../../src/config/run-environment";
import { confinedScriptJob } from "../../src/tasks/script-sandbox";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import { load } from "../config/run-access-fixture";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { NO_ENVIRONMENT } from "../support/environment-checks";
import { advance, until as waitUntil } from "../support/wait";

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
  // Every cleanup runs, even when an earlier one fails; the first failure is reported afterwards.
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0)) await cleanup().catch((error: unknown) => { failures.push(error); });
  if (failures.length > 0) throw failures[0];
});

/** `grants` builds the step's extra configuration (access lists, declared files) from the run's base folder, where it may create its host paths. */
async function runIn(engine: string, body: string, grants?: (base: string) => Promise<Record<string, unknown>>, agentEgress?: Record<string, unknown>, repositoryId = "repo", { repositories, here = false }: { repositories?: Record<string, Record<string, unknown>>; here?: boolean } = {}) {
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
    store: { ...NO_ENVIRONMENT, getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: workspace, branch: "conveyor/7" }),
      // The record of a step: nothing here reads it.
      stepExecutions: () => ({ start: () => "execution-1", setMachine: () => undefined, discard: () => undefined, waitForWorker: () => undefined, finish: () => undefined }),
    },
    // Every step goes to a worker, which launches the job it is sent with the local backend; the real launch of the job is what these tests are about.
    execution: { agent: localBackend.agent, script: (job) => localBackend.script(job.confinement === "container" ? { ...job, remote: undefined } : job) } as ExecutionBackend,
    config, repository: { id: repositoryId, address: "owner/repo", folder: repository, baseBranch: "main" }, issueId: "i1",
  };
  const extra = grants ? await grants(base) : {};
  const script = path.join(scripts, "job.sh");
  await writeFile(script, `cat > /dev/null\n${body}\n`);
  if (here) {
    // Host paths (writable roots, toolchain paths, declared files) belong to a step that runs on this host, as the base tests of a change do:
    // a step placed on a worker refuses them. The real local container launch of the job is still what runs.
    const settings = extra.settings as { environment?: Record<string, string> } | undefined;
    const variables = scriptRunVariables(config, { runId: "run-1", repositoryId, itemId: "i1", stageId: "implementation", step: settings?.environment });
    const prepared = await localBackend.script(await confinedScriptJob({
      config, repositoryId, repositoryFolder: repository, workspace, stageId: "implementation", instanceKey: `deploy\0key-${process.pid}-${Date.now()}`,
      script, interpreter: ["sh"], readableFiles: extra.readableFiles as string[] | undefined, step: extra.settings as never, env: variables, here: true,
    }));
    try {
      const { stdout } = await collectProcess(prepared.start("{}"), { interruptGraceMs: 10_000 });
      return { workspace, base, summary: (JSON.parse(stdout) as { summary: string }).summary };
    } finally {
      await prepared.close();
    }
  }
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
      await runIn(engine, `mkdir -p /cache/x/sub && echo warm > /cache/x/sub/f\n${ok} done`, undefined, undefined, id, { repositories });
      expect(Bun.spawnSync([engine, "volume", "inspect", name], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
      const second = await runIn(engine, `${ok} "$(cat /cache/x/sub/f)"`, undefined, undefined, id, { repositories });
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
      }, undefined, "repo", { here: true });
      const made = path.join(base, "out", "made.txt");
      expect(await readFile(made, "utf8")).toBe("hi\n");
      expect(statSync(made).uid).toBe(process.getuid!());
    });

    test(`AC-2.3: a toolchain path can be read but not written`, async () => {
      const { base, summary } = await runIn(engine, `read=$(cat "$SDK/tool.txt")\nif (echo x > "$SDK/new.txt") 2>/dev/null; then wrote=yes; else wrote=no; fi\nprintf '{"outcome":"success","summary":"%s|%s"}' "$read" "$wrote"`, async (base) => {
        await mkdir(path.join(base, "sdk"), { recursive: true });
        await writeFile(path.join(base, "sdk", "tool.txt"), "tool");
        return { settings: { toolchainPaths: [path.join(base, "sdk")], environment: { SDK: path.join(base, "sdk") } } };
      }, undefined, "repo", { here: true });
      expect(summary).toBe("tool|no");
      expect(existsSync(path.join(base, "sdk", "new.txt"))).toBe(false);
    });

    test(`AC-3.4: only the declared file is mapped, read-only: its siblings and the host folder's contents are not visible`, async () => {
      const { summary } = await runIn(engine, `read=$(cat "$DOCS/notes.txt")\n(cat "$DOCS/other.txt") 2>/dev/null && other=yes || other=no\nlisting=$(ls "$DOCS" 2>/dev/null | tr '\\n' ',')\n(echo x > "$DOCS/notes.txt") 2>/dev/null && wrote=yes || wrote=no\nprintf '{"outcome":"success","summary":"%s|%s|%s|%s"}' "$read" "$other" "$listing" "$wrote"`, async (base) => {
        await mkdir(path.join(base, "docs"), { recursive: true });
        await writeFile(path.join(base, "docs", "notes.txt"), "notes");
        await writeFile(path.join(base, "docs", "other.txt"), "other");
        return { readableFiles: [path.join(base, "docs", "notes.txt")], settings: { environment: { DOCS: path.join(base, "docs") } } };
      }, undefined, "repo", { here: true });
      // The destination folder exists in the container only to hold the one mapped file: the sibling is absent from it.
      expect(summary).toBe("notes|no|notes.txt,|no");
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
    /** Starts `script` in a container rendered for the engine, the client's output watched; `init` false passes `--init=false`, to show what the flag changes. */
    async function launch(script: string, { init = true } = {}) {
      const name = `conveyor-init-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
      const base = await shortTemporaryDirectory("cv-init-", { visibleInSandbox: true });
      cleanups.push(() => rm(base, { recursive: true, force: true }));
      await writeFile(path.join(base, "env"), "");
      const argv = renderContainerArgv({ engine, name, image: IMAGE, platform: hostPlatform(), workdir: "/", mounts: [], network: { mode: "none" }, environment: {}, environmentFile: path.join(base, "env"), user: { uid: process.getuid!(), gid: process.getgid!() }, command: ["sh", "-c", script] })
        // The control disables the init process explicitly: an engine configured to start one by default would otherwise keep it.
        .map((argument) => (!init && argument === "--init" ? "--init=false" : argument));
      cleanups.push(() => removeContainer(engine, engine, name, environment, 30_000).catch(() => undefined));
      const child = Bun.spawn([engine, ...argv], { env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      cleanups.push(async () => { child.kill("SIGKILL"); });
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let output = "";
      /** Waits until the command printed `marker`: it is running then. No time budget: the hang guard of the test bounds it. */
      const printed = async (marker: string) => {
        while (!output.includes(marker)) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error(`the container ended before it printed "${marker}": ${output}${await new Response(child.stderr).text()}`);
          output += decoder.decode(chunk.value);
        }
      };
      /** Everything the command printed, once the container has ended. */
      const drained = async () => {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) output += decoder.decode(chunk.value);
        return output;
      };
      return { name, child, printed, drained, output: () => output };
    }
    /** The names of the container's engine that are left. */
    const left = (name: string) => {
      const found = Bun.spawnSync([engine, "ps", "--all", "--filter", `name=${name}`, "--format", "{{.Names}}"], { stdout: "pipe", stderr: "pipe" });
      expect(found.exitCode).toBe(0);
      return found.stdout.toString().trim();
    };

    /** Runs `cmd` in the running container; the output is all that is looked at. */
    const inside = (name: string, cmd: string) => Bun.spawnSync([engine, "exec", name, "sh", "-c", cmd], { stdout: "pipe", stderr: "pipe" });

    test("AC-5.1: no zombie is left by an orphaned command, and without the init process there are some", async () => {
      // The orphan waits at a barrier (/tmp/go) so that it does not end while PID 1 is still the launching shell, which would reap what it adopted.
      // Once PID 1 is a command that never waits (`sleep`) or an init process, the barrier opens: only an init process reaps what then ends.
      const script = `(sh -c 'while [ ! -e /tmp/go ]; do sleep 1; done; echo $$ >> /tmp/done' &); echo spawned; exec sleep 60`;
      const zombies = async (init: boolean) => {
        const run = await launch(script, { init });
        await run.printed("spawned");
        let pid1 = "";
        await waitUntil(() => {
          const found = inside(run.name, "cat /proc/1/comm");
          pid1 = found.exitCode === 0 ? found.stdout.toString().trim() : "";
          return pid1 !== "" && pid1 !== "sh";
        });
        // Without the init process, PID 1 is the command that never waits for children; with it, the engine's init.
        if (init) expect(pid1).toMatch(engine === "docker" ? /^(docker-init|tini)$/ : /^(catatonit|tini|podman-init|dumb-init|init)$/);
        else expect(pid1).toBe("sleep");
        expect(inside(run.name, "touch /tmp/go").exitCode).toBe(0);
        // The orphan records its id when it passes the barrier; the count is read once it has ended (is gone or a zombie).
        const count = `n=0; for s in /proc/[0-9]*/stat; do case "$(cat $s 2>/dev/null)" in *") Z "*) n=$((n+1));; esac; done; echo zombies=$n`;
        // One snapshot of the file gives both the distinct child ids and the states that are checked.
        const ended = `snap=$(sort -u /tmp/done 2>/dev/null); live=0; started=0; for p in $snap; do started=$((started+1)); st=$(cat /proc/$p/stat 2>/dev/null) || continue; case "$st" in *") Z "*) ;; *) live=$((live+1));; esac; done; echo started=$started live=$live`;
        let state: RegExpExecArray | null = null;
        await waitUntil(() => {
          const found = inside(run.name, ended);
          state = /started=\s*(\d+) live=(\d+)/.exec(found.stdout.toString());
          return state !== null && Number(state[1]) === 1 && Number(state[2]) === 0;
        });
        // With the init process the orphan is reaped as soon as it can be: look again until none is left.
        if (init) await waitUntil(() => /^zombies=0$/m.test(inside(run.name, count).stdout.toString()));
        const counted = inside(run.name, count);
        expect(counted.exitCode).toBe(0);
        const number = /^zombies=(\d+)$/m.exec(counted.stdout.toString());
        expect(number).not.toBeNull();
        await removeContainer(engine, engine, run.name, environment, 30_000);
        return Number(number![1]);
      };
      expect(await zombies(true)).toBe(0);
      expect(await zombies(false)).toBeGreaterThan(0);
    });

    test("AC-6.1: the exit code of the command is the container's exit code, with the engine's init process as PID 1", async () => {
      const run = await launch("c=$(cat /proc/1/comm) || exit 4; echo pid1=$c; exit 3");
      expect(await run.child.exited).toBe(3);
      const output = await run.drained();
      const pid1 = /^pid1=(\S+)$/m.exec(output)?.[1];
      // The command is `sh`: PID 1 is the engine's init process, docker-init (tini) or catatonit, or what init_path names.
      expect(pid1).toMatch(engine === "docker" ? /^(docker-init|tini)$/ : /^(catatonit|tini|podman-init|dumb-init|init)$/);
    });

    // The stop request is recorded in the command's working folder, a bind mount of a folder the test owns, under a name only this test uses.
    let markers = 0;
    for (const [what, commandOf, resists] of [["a command", (_marker: string) => `: > "\${TMPDIR:-/tmp}/armed"\nexec sleep 300`, false], ["a command that ignores the stop request", (marker: string) => `trap ': > "./${marker}"' TERM\n: > "\${TMPDIR:-/tmp}/armed"\nwhile :; do sleep 1; done`, true]] as const) {
      test(`AC-7.1: interrupting a step that runs ${what} on this host ends it within the grace and leaves no container`, async () => {
        // The path of the base tests of a change, through the public task: its production launch, supervision and cleanup.
        const base = await shortTemporaryDirectory("cv-stop-", { visibleInSandbox: true });
        cleanups.push(() => rm(base, { recursive: true, force: true }));
        const at = (...parts: string[]) => path.join(base, ...parts);
        const git = (cwd: string, ...args: string[]) => {
          const out = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
          if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr.toString()}`);
          return out.stdout.toString().trim();
        };
        const [origin, seed, worktree] = [at("origin.git"), at("seed"), at("state/workspaces/wt")];
        git(base, "init", "-q", "--bare", "-b", "main", origin);
        await mkdir(seed, { recursive: true });
        git(seed, "init", "-q", "-b", "main");
        await mkdir(path.join(seed, "tests"), { recursive: true });
        await writeFile(path.join(seed, "tests/a.test.ts"), "base");
        git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "base");
        git(seed, "remote", "add", "origin", origin); git(seed, "push", "-q", "origin", "main");
        await mkdir(path.dirname(worktree), { recursive: true });
        git(base, "clone", "-q", origin, worktree);
        git(worktree, "checkout", "-q", "-b", "feature");
        await writeFile(path.join(worktree, "tests/a.test.ts"), "head");
        git(worktree, "add", "-A"); git(worktree, "commit", "-q", "-m", "change"); git(worktree, "push", "-q", "origin", "feature");
        const scripts = at("scripts");
        await mkdir(scripts, { recursive: true });
        const script = path.join(scripts, "job.sh");
        markers += 1;
        const marker = `stop-requested-${process.pid}-${markers}`;
        await writeFile(script, `cat > /dev/null\n${commandOf(marker)}\n`);
        const config = await load({
          root: { artifacts: at("state/artifacts"), database: at("state/db.sqlite"), logs: at("state/logs"), workspaces: at("state/workspaces"), image: { reference: IMAGE }, containerRuntime: { engine }, interruptGrace: "2s" },
          repositories: { repo: { settings: { baseTests: { command: script, interpreter: ["sh"], report: "reports/junit.xml", testFiles: ["tests/**/*.test.ts"] } } } },
        });
        const store = await ConveyorStore.open(at("state/db.sqlite"));
        cleanups.push(async () => { store.close(); });
        const item = "github:owner/repo#7";
        store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: seed, configHash: "h" });
        store.upsertIssue({ id: item, repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title: "T", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-22T00:00:00Z" });
        store.setIssueProjection(item, { stage: "implementation", state: "active", warning: null });
        const enrollment = store.activateEnrollment(item);
        store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: worktree, branch: "feature", status: "active" });
        store.replaceCriterionTestEvidence(item, [{ criterionId: "AC-1", manual: false, tests: [{ file: "tests/a.test.ts", name: "t" }], baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-12-22T00:00:00Z" }]);

        const containers = () => {
          const found = Bun.spawnSync([engine, "ps", "--all", "--no-trunc", "--filter", "name=conveyor-script-", "--format", "{{.ID}}"], { stdout: "pipe", stderr: "pipe" });
          expect(found.exitCode).toBe(0);
          return found.stdout.toString().split("\n").filter(Boolean);
        };
        const before = new Set(containers());
        /** This fixture's container: the one whose configuration names the fixture's own folder. */
        const mine = (candidate: string) => {
          const found = Bun.spawnSync([engine, "inspect", candidate], { stdout: "pipe", stderr: "pipe" });
          return found.exitCode === 0 && found.stdout.toString().includes(base);
        };
        const stop = new AbortController();
        const repository = { id: "repo", address: "owner/repo", folder: seed, baseBranch: "main" };
        const task = runTask(registry.require("change.baseTestsRun"), {
          context: { repository: { ...repository, ciMode: "disabled", systemLabels: [] }, run: { stage: "implementation", attempt: 1, taskInstanceId: "base-tests" } } as never,
          deps: { store, config, repository, issueId: item, signal: stop.signal } as never, config: {},
          instance: { id: "base-tests", stage: "implementation", idempotencyKey: `stop-${process.pid}-${Date.now()}`, resumed: false },
        }).then(() => null, (error: unknown) => error);
        let id = "";
        // Runs first (before the store is closed and the fixture deleted), whatever failed earlier: remove every container of this fixture, captured or not, so a task stuck on its container is released, then wait for the task.
        cleanups.unshift(async () => {
          stop.abort();
          // The captured id is removed whether or not discovery works.
          const known = id ? [id] : [];
          let discovered: string[] = [];
          try { discovered = containers().filter((found) => !before.has(found) && mine(found)); } catch { /* discovery failed: the captured id is still removed below */ }
          for (const candidate of new Set([...known, ...discovered])) {
            await removeContainer(engine, engine, candidate, environment, 30_000).catch(() => undefined);
          }
          await task;
        });
        // Running: a new container exists, its PID 1 is the engine's init process and the workload has signalled that it is armed (past its trap).
        const armed = (candidate: string) => Bun.spawnSync([engine, "exec", candidate, "sh", "-c", `test -e "\${TMPDIR:-/tmp}/armed" && cat /proc/1/comm`], { stdout: "pipe", stderr: "pipe" });
        await waitUntil(() => {
          const fresh = containers().filter((candidate) => !before.has(candidate) && mine(candidate));
          if (fresh.length === 1) id = fresh[0]!;
          return id !== "" && armed(id).exitCode === 0;
        });
        expect(id).not.toBe("");
        const inside = armed(id);
        expect(inside.exitCode).toBe(0);
        expect(inside.stdout.toString().split("\n")[0]).toMatch(engine === "docker" ? /^(docker-init|tini)$/ : /^(catatonit|tini|podman-init|dumb-init|init)$/);
        let settled = false;
        void task.then(() => { settled = true; });
        const GRACE_MS = 2_000;
        if (resists) {
          // From here the production grace runs on the test's clock: its timer is armed in the same call that sends the stop request.
          jest.useFakeTimers();
        }
        try {
          stop.abort();
          if (resists) {
            // The stop request reached the workload (its marker is in the host folder) and the workload kept running: the task has not ended.
            await waitUntil(() => readdirSync(base, { recursive: true }).some((entry) => String(entry).endsWith(marker)));
            expect(settled).toBe(false);
            expect(containers()).toContain(id);
            await advance(GRACE_MS - 1);
            expect(settled).toBe(false);
            expect(containers()).toContain(id);
            // The grace ends with this one millisecond; the clock is never moved again, the real engine's forced stop and cleanup follow.
            jest.advanceTimersByTime(1);
          }
        } finally {
          jest.useRealTimers();
        }
        // From the abort to the end of the task, which includes its own cleanup of the container.
        const error = await task;
        // Checked before any fallback teardown: the production task itself left no container behind.
        expect(containers()).not.toContain(id);
        expect(error).toBeInstanceOf(RunnerProcessError);
        expect((error as RunnerProcessError).message).toContain("process was interrupted");
      });
    }
  });
}
