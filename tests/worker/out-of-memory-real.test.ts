// Real-Podman checks of a job whose container has a process killed for memory, through a real worker (WorkerJobs over the
// local backend) and the real task. Skipped, with the reason, unless a rootless Podman and the test image are usable here
// (see tests/support/container-engine.ts); in the Real Podman 4.9 job (CONVEYOR_REQUIRE_REAL_ENGINE=podman) an engine that
// cannot run them fails the file. The limit is small and the script allocates until the kernel kills it, then exits at
// once: the container is gone (`--rm`) the moment it ends, so the kill is seen while it lives or never.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";

import type { TaskResult } from "../../src/tasks/contract";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { agentWorld } from "../support/remote-agent-world";
import { BRANCH, git, NOTHING, OK, remoteWorld } from "../support/remote-world";
import { setup as serviceWorld } from "../support/service-script-world";

setDefaultTimeout(120_000);
const cleanups: (() => unknown)[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Doubles a string until the kernel kills the process; `timeout` only guards a host whose engine does not enforce the limit. */
const ALLOCATE = `timeout 60 awk 'BEGIN { s = "xxxxxxxxxxxxxxxx"; while (1) s = s s }'`;
/** The engine really enforced the limit: the process died by SIGKILL. Anything else fails the step in a way that is no out-of-memory stop. */
const KILLED = `[ "$?" -eq 137 ] || exit 4`;
const WORLD = { realEngine: true, root: { image: { reference: TEST_IMAGE }, resources: { memory: "64MiB" } } };

const result = JSON.stringify({ version: 1, outcome: "success", status: "done", summary: "done there", reason: null, metrics: {}, artifacts: [], });
const CLAUDE_RESULT = `printf '%s\\n' '${JSON.stringify({ type: "result", session_id: "s1", structured_output: JSON.parse(result), usage: {} })}'`;

/** The script looks into its own copy of the worktree right after the kill: an `oom` that is not the repository's is a file of the engine. */
const NO_OOM = `[ ! -e oom ] || exit 5`;
const KEEPS = (content: string) => `[ "$(cat oom)" = "${content}" ] || exit 5`;

const STOPPED = { status: "fail", route: { stop: "needs-intervention" } };
const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);

/** A real separate workload on this host (a busy loop per processor, at least four), killed after the test: a watcher that only works on a quiet machine fails under it. */
const load = (): void => {
  for (let index = 0; index < Math.max(4, availableParallelism()); index += 1) {
    const child = Bun.spawn(["sh", "-c", "while :; do :; done"], { stdout: "ignore", stderr: "ignore" });
    cleanups.push(() => child.kill("SIGKILL"));
  }
};
const FAILURE_READING = `printf '{"outcome":"failure","summary":"nothing done"}'`;

const reason = unusableReason(REAL_ENGINES[0]);
(reason ? describe.skip : describe)("a script step in a real podman container that has a process killed for memory", () => {
  const world = (options: Parameters<typeof remoteWorld>[1] = {}) => remoteWorld(cleanups, { ...WORLD, ...options });
  const warnings = (w: Awaited<ReturnType<typeof world>>) => w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "step.memoryKilled");
  /** Files named `oom` anywhere in the world: the worktrees of the coordinator and the worker's folders alike (those of a failed step are gone by now, those of a success are returned). */
  const stray = (w: Awaited<ReturnType<typeof world>>, expected: string[] = []) => Bun.spawnSync(["find", w.base, "-name", "oom", "-type", "f"]).stdout.toString().split("\n").filter(Boolean).filter((file) => !expected.includes(file));
  const files = (directory: string) => (existsSync(directory) ? Bun.spawnSync(["find", directory, "-path", `${directory}/.git`, "-prune", "-o", "-type", "f", "-print"]).stdout.toString() : "");

  test("AC-1.3: in a real stage the item stops for intervention each time, with exactly one container started per attempt", async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { w, service, store, delays, execute, started } = await serviceWorld(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; exit 3`, true, "alone", { cleanups, directories, world: WORLD, image: TEST_IMAGE });
      try {
        await execute();
        expect(store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
        const reason = store.listConversationMessages("issue").map((message) => message.message).join("\n");
        expect(reason).toMatch(/out of memory/i);
        expect(reason).toContain("settings.resources.memory");
        expect(delays).toEqual([]);
        expect(await started()).toBe(1);
        expect(w.startedHere).toEqual([]);
      } finally {
        await service.close();
      }
    }
  });

  test("AC-1.3, AC-3.1, AC-6.1, AC-14.1: a failed step stops for intervention each time, and leaves no file of the engine in the worktree", async () => {
    const w = await world();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const outcome = await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; exit 3`, { key: `step-${attempt}` }) as { message: string };
      expect(outcome).toMatchObject(STOPPED);
      expect(outcome.message).toMatch(/out of memory/i);
      expect(outcome.message).toContain("64MiB");
      expect(outcome.message).toContain("settings.resources.memory");
      expect(warnings(w)).toHaveLength(attempt);
      expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
      expect(files(w.workspace)).not.toMatch(/\/oom$/m);
      expect(stray(w)).toEqual([]);
    }
    expect(w.startedHere).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-8.1, AC-14.1: a step that reports success after the kill passes, with a warning, and its returned worktree is clean", async () => {
    const w = await world();
    const outcome = await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; ${OK}`);
    expect(outcome).toMatchObject({ status: "pass", output: { passed: true } });
    expect(warnings(w)).toHaveLength(1);
    expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(existsSync(path.join(w.workspace, "oom"))).toBe(false);
    expect(stray(w)).toEqual([]);
  });

  test("AC-16.1: a tracked oom file keeps its content", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "tracked original\n");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    for (const [key, ending] of [["exit-3", "exit 3"], ["ok", OK]] as const) {
      expect(await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${KEEPS("tracked original")}; ${ending}`, { key })).toMatchObject({ status: expect.stringMatching(/pass|fail/) });
      expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("tracked original\n");
      expect(git(w.workspace, "status", "--porcelain")).toBe("");
      expect(git(w.workspace, "diff", "--stat")).toBe("");
    }
    expect(warnings(w)).toHaveLength(2);
  });

  test("AC-17.1, AC-25.1: an untracked oom file stays untracked, with its content", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
    for (const [key, ending] of [["exit-3", "exit 3"], ["ok", OK]] as const) {
      await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${KEEPS("precious contents")}; ${ending}`, { key });
      expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
      expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("?? oom");
      expect(git(w.workspace, "ls-files", "--others", "--exclude-standard")).toContain("oom");
    }
    expect(warnings(w)).toHaveLength(2);
  });

  test("AC-26.1: a tracked oom file of the repository, with no kill, is no diagnosis for an ordinary failure or a success", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "tracked original\n");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    const failed = await failure(w.run("cat > /dev/null; echo broken >&2; exit 3", { key: "failed" }));
    expect(failed.message).toContain("process exited with code 3");
    expect(failed.message).not.toMatch(/memory/i);
    expect(await w.run(`cat > /dev/null; ${OK}`, { key: "ok" })).toMatchObject({ status: "pass", output: { passed: true } });
    expect(warnings(w)).toEqual([]);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("tracked original\n");
  });

  test("AC-20.1, AC-22.1, AC-26.1: a SIGKILL without a memory kill, a step after a killed one, and an oom file of the repository are no diagnosis", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
    const killed = await failure(w.run("cat > /dev/null; kill -9 $$", { key: "sigkill" }));
    expect(killed.message).toContain("process exited with code 137");
    expect(killed.message).not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
    expect(await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; exit 3`, { key: "killed" })).toMatchObject(STOPPED);
    const after = await failure(w.run("cat > /dev/null; echo broken >&2; exit 3", { key: "after" }));
    expect(after.message).toContain("process exited with code 3");
    expect(after.message).not.toMatch(/memory/i);
    expect(await w.run(`cat > /dev/null; ${OK}`, { key: "ok" })).toMatchObject({ status: "pass", output: { passed: true } });
    expect(warnings(w)).toHaveLength(1);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
  });

  // The container ends the instant the kill is seen (`--rm` removes its cgroup with it): none of the repeated cases below may lose a kill, and none may retry.
  test("AC-1.1: a step that reports success right after the kill leaves exactly one warning each time, over 20 steps", async () => {
    const w = await world();
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      expect(await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; ${OK}`, { key: `step-${attempt}` })).toMatchObject({ status: "pass", output: { passed: true } });
      expect(warnings(w)).toHaveLength(attempt);
      expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
      expect(stray(w)).toEqual([]);
    }
  });

  test("AC-1.2: the warning is recorded once per step while another workload keeps the machine busy", async () => {
    const w = await world();
    load();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect(await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; ${OK}`, { key: `step-${attempt}` })).toMatchObject({ status: "pass", output: { passed: true } });
      expect(warnings(w)).toHaveLength(attempt);
    }
  });

  test("AC-1.3: in a real stage a step that succeeds after the kill passes, with exactly one warning of the script kind", async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { service, store, execute } = await serviceWorld(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${OK}`, true, "alone", { cleanups, directories, world: WORLD, image: TEST_IMAGE });
      try {
        await execute();
        // The stage's gate passed on the step: the item is done, not stopped, in error or still active.
        expect(store.getIssue("issue")).toMatchObject({ projectedState: "done", projectedStage: "implementation" });
        const events = store.events().read({ issueId: "issue" }).filter((event) => event.type === "step.memoryKilled");
        expect(events.map(({ payload }) => payload)).toMatchObject([{ kind: "script", memory: 64 * 1024 ** 2 }]);
      } finally {
        await service.close();
      }
    }
  });

  test("AC-2.1: a nonzero exit right after the kill stops for intervention and names the kill, over 20 steps, half of them under load", async () => {
    const w = await world();
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      if (attempt === 11) load();
      const outcome = await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; exit 3`, { key: `step-${attempt}` }) as { message: string };
      expect(outcome).toMatchObject(STOPPED);
      expect(outcome.message).toMatch(/out of memory/i);
      expect(outcome.message).toContain("64MiB");
      expect(outcome.message).toContain("settings.resources.memory");
      expect(warnings(w)).toHaveLength(attempt);
    }
  });

  test("AC-2.1: in a real stage the reason names the kill on each of three attempts", async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { service, store, delays, execute, started } = await serviceWorld(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; exit 3`, true, "alone", { cleanups, directories, world: WORLD, image: TEST_IMAGE });
      try {
        await execute();
        expect(store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
        const reason = store.listConversationMessages("issue").map((message) => message.message).join("\n");
        expect(reason).toMatch(/out of memory/i);
        expect(reason).toContain("settings.resources.memory");
        expect(delays).toEqual([]);
        expect(await started()).toBe(1);
      } finally {
        await service.close();
      }
    }
  });

  test("AC-2.2: the exit 137 of the killed process itself is identified as the memory kill, ten times", async () => {
    const w = await world();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const outcome = await w.run(`cat > /dev/null; ${ALLOCATE}`, { key: `step-${attempt}` }) as { message: string };
      expect(outcome).toMatchObject(STOPPED);
      expect(outcome.message).toMatch(/out of memory/i);
      expect(warnings(w)).toHaveLength(attempt);
    }
  });

  test("AC-3.1: a failure reading with a zero exit right after the kill stops for intervention and names the kill, ten times", async () => {
    const w = await world();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const outcome = await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; ${FAILURE_READING}`, { key: `step-${attempt}` }) as { message: string };
      expect(outcome).toMatchObject(STOPPED);
      expect(outcome.message).toMatch(/out of memory/i);
      expect(outcome.message).toContain("settings.resources.memory");
      expect(warnings(w)).toHaveLength(attempt);
    }
  });

  test("AC-3.1: in a real stage the recorded reason of a failure reading after the kill names it", async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { service, store, execute } = await serviceWorld(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${FAILURE_READING}`, true, "alone", { cleanups, directories, world: WORLD, image: TEST_IMAGE });
      try {
        await execute();
        expect(store.getIssue("issue")?.projectedState).toBe("needs-intervention");
        expect(store.listConversationMessages("issue").map((message) => message.message).join("\n")).toMatch(/out of memory/i);
      } finally {
        await service.close();
      }
    }
  });

  test("AC-3.2: a failure reading with a zero exit and no kill is given no memory reason, also after a killed step", async () => {
    const w = await world();
    const reading = `cat > /dev/null; ${FAILURE_READING}`;
    const first = await w.run(reading, { key: "plain-1" }) as { message?: string };
    expect(first).toMatchObject({ status: "pass", output: { passed: false, summary: "nothing done" } });
    expect(first.message ?? "").not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
    expect(await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; exit 3`, { key: "killed" })).toMatchObject(STOPPED);
    const second = await w.run(reading, { key: "plain-2" }) as { message?: string };
    expect(second).toMatchObject({ status: "pass", output: { passed: false, summary: "nothing done" } });
    expect(second.message ?? "").not.toMatch(/memory/i);
    expect(warnings(w)).toHaveLength(1);
  });

  test("AC-6.1: a SIGKILL unrelated to the memory limit is never reported, over 20 steps, half of them under load", async () => {
    const w = await world();
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      if (attempt === 11) load();
      const killed = await failure(w.run("cat > /dev/null; kill -9 $$", { key: `sigkill-${attempt}` }));
      expect(killed.message).toContain("process exited with code 137");
      expect(killed.message).not.toMatch(/memory/i);
    }
    expect(warnings(w)).toEqual([]);
  });

  test("AC-6.2: a SIGKILL step after a memory kill leaves only the earlier warning, five times in turn", async () => {
    const w = await world();
    for (let round = 1; round <= 5; round += 1) {
      expect(await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; exit 3`, { key: `memory-${round}` })).toMatchObject(STOPPED);
      expect(warnings(w)).toHaveLength(round);
      const killed = await failure(w.run("cat > /dev/null; kill -9 $$", { key: `sigkill-${round}` }));
      expect(killed.message).toContain("process exited with code 137");
      expect(killed.message).not.toMatch(/memory/i);
      expect(warnings(w)).toHaveLength(round);
    }
  });

  test("AC-6.3: a step interrupted through the world's stop signal is not reported as a memory kill", async () => {
    const w = await world();
    const stop = new AbortController();
    const containers = () => new Set(Bun.spawnSync(["podman", "ps", "--format", "{{.Names}}"]).stdout.toString().split("\n").filter(Boolean));
    const before = containers();
    const running = w.run("cat > /dev/null; sleep 30", { key: "outside", signal: stop.signal }).then((value) => value as { message?: string }, (error: Error) => error);
    // Stopped only once this step's own container runs: the one that is new on this host.
    let name: string | undefined;
    for (let waited = 0; name === undefined && waited < 60_000; waited += 100) {
      name = [...containers()].find((entry) => !before.has(entry) && entry.startsWith("conveyor-script-"));
      if (name === undefined) await Bun.sleep(100);
    }
    expect(name).toBeDefined();
    stop.abort();
    const outcome = await running;
    expect(outcome.message ?? "").toMatch(/interrupt/i);
    expect(outcome.message ?? "").not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
  });
});

(reason ? describe.skip : describe)("an agent run in a real podman container that has a process killed for memory", () => {
  const world = async (options: Parameters<typeof agentWorld>[1] = {}) => agentWorld(cleanups, { ...WORLD, ...options });
  /** The harness stand-in: a self-contained script, since nothing but the executable itself is visible in the container. */
  const harness = async (w: Awaited<ReturnType<typeof world>>, body: string) => {
    const file = path.join(w.dir("harness-bin"), "claude");
    await writeFile(file, `#!/bin/sh\ncat > /dev/null\n${body}\n`);
    await chmod(file, 0o755);
  };
  const warnings = (w: Awaited<ReturnType<typeof world>>) => w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "step.memoryKilled");
  const survives = `(${ALLOCATE}; true); ${CLAUDE_RESULT}`;

  test("AC-11.1, AC-15.1: a run that survives the kill of a child passes, with one warning of its run, and leaves no engine file in any worktree", async () => {
    const w = await world();
    await harness(w, survives);
    const outcome = await w.run("", { key: "key-1" }) as TaskResult & { status: string };
    expect(outcome.status).toBe("pass");
    const [run] = w.runsOf();
    expect(run?.status).toBe("succeeded");
    expect(warnings(w).map(({ payload }) => payload)).toMatchObject([{ kind: "agent", runId: run!.id, memory: 64 * 1024 ** 2 }]);
    expect(existsSync(path.join(w.workspace, "oom"))).toBe(false);
    expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  test("AC-15.1: a run that then exits 133 fails and leaves no engine file either", async () => {
    const w = await world();
    await harness(w, `(${ALLOCATE}; true); exit 133`);
    expect((await failure(w.run("", { key: "key-1" }))).message).toContain("exited with code 133");
    expect(warnings(w)).toHaveLength(1);
    expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(Bun.spawnSync(["find", w.base, "-name", "oom", "-type", "f"]).stdout.toString()).toBe("");
  });

  test("AC-26.1: an oom file of the repository, with no kill, is no diagnosis for a successful or a crashed run", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
    await harness(w, CLAUDE_RESULT);
    expect((await w.run("", { key: "key-1" }) as { status: string }).status).toBe("pass");
    await harness(w, "exit 133");
    expect((await failure(w.run("", { key: "key-2" }))).message).not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
  });

  test("AC-26.1: a tracked oom file of the repository, with no kill, is no diagnosis for a successful or a crashed run", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "tracked original\n");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    await harness(w, CLAUDE_RESULT);
    expect((await w.run("", { key: "key-1" }) as { status: string }).status).toBe("pass");
    await harness(w, "exit 133");
    expect((await failure(w.run("", { key: "key-2" }))).message).not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("tracked original\n");
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });

  test("AC-16.1, AC-17.1, AC-25.1: a tracked and an untracked oom file keep their place and content", async () => {
    const w = await world();
    await harness(w, survives);
    await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
    await w.run("", { key: "key-1" });
    expect(warnings(w)).toHaveLength(1);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
    expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("?? oom");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    await w.run("", { key: "key-2" });
    // Each run saw its own kill.
    expect(warnings(w).map(({ payload }) => (payload as { runId: string }).runId).sort()).toEqual(w.runsOf().map(({ id }) => id).sort());
    expect(w.runsOf()).toHaveLength(2);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
    expect(git(w.workspace, "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
  });

  const warned = (w: Awaited<ReturnType<typeof world>>) => warnings(w).map(({ payload }) => payload as { kind: string; runId: string; memory: number });

  /** Runs once and returns the one run of the store that this attempt created, found by its id and not by its place in a list. */
  const attempt = async (w: Awaited<ReturnType<typeof world>>, key: string) => {
    const before = new Set(w.runsOf().map(({ id }) => id));
    const outcome = (await w.run("", { key })) as { status: string };
    const created = w.runsOf().filter(({ id }) => !before.has(id));
    expect(created).toHaveLength(1);
    return { outcome, run: created[0]! };
  };

  test("AC-4.1: a run that survives the kill of a child passes with exactly one warning of its own run, over 15 runs, then 8 more under load", async () => {
    const w = await world();
    await harness(w, survives);
    for (let count = 1; count <= 23; count += 1) {
      if (count === 16) load();
      const { outcome, run } = await attempt(w, `key-${count}`);
      expect(outcome.status).toBe("pass");
      expect(run.status).toBe("succeeded");
      expect(warned(w)).toHaveLength(count);
      expect(warned(w).filter((payload) => payload.runId === run.id)).toMatchObject([{ kind: "agent", runId: run.id, memory: 64 * 1024 ** 2 }]);
      expect(existsSync(path.join(w.workspace, "oom"))).toBe(false);
      expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
    }
  });

  test("AC-4.2: a run that prints its result right after the kill is not missed, ten times", async () => {
    const w = await world();
    await harness(w, `(${ALLOCATE}) || true; ${CLAUDE_RESULT}`);
    for (let count = 1; count <= 10; count += 1) {
      const { outcome, run } = await attempt(w, `key-${count}`);
      expect(outcome.status).toBe("pass");
      expect(warned(w)).toHaveLength(count);
      expect(warned(w).filter((payload) => payload.runId === run.id)).toHaveLength(1);
    }
  });

  test("AC-5.1: a failed run whose container ends right after the kill names it and leaves one warning, over 15 runs, 8 of them under load", async () => {
    const w = await world();
    await harness(w, `(${ALLOCATE}; true); exit 133`);
    for (let attempt = 1; attempt <= 15; attempt += 1) {
      if (attempt === 8) load();
      const error = await failure(w.run("", { key: `key-${attempt}` }));
      expect(error.message).toContain("exited with code 133");
      expect(error.message).toMatch(/out of memory/i);
      expect(warned(w)).toHaveLength(attempt);
      expect(warned(w).at(-1)?.kind).toBe("agent");
      expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
      expect(Bun.spawnSync(["find", w.base, "-name", "oom", "-type", "f"]).stdout.toString()).toBe("");
    }
  });
});
