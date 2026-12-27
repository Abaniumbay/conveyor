// Real-Podman checks of the environment preflight, through a real worker (WorkerJobs over the local backend): the image the check
// uses, the commands and versions it observes and a host it may not reach. Skipped, with the reason, unless a rootless Podman and the
// test image are usable here (tests/support/container-engine.ts); the Real Podman CI job (CONVEYOR_REQUIRE_REAL_ENGINE) fails the file instead.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { EnvironmentChecker } from "../../src/environment/checker";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { agentWorld } from "../support/remote-agent-world";
import { remoteWorld } from "../support/remote-world";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(180_000);
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const IMAGE_B = "conveyor-test-b:local";

/** A local image made from the test image that adds programs to /usr/local/bin; built without a network. */
async function derived(tag: string, programs: Record<string, string>): Promise<string> {
  const context = await shortTemporaryDirectory("cv-pre-", { visibleInSandbox: true });
  cleanups.push(() => rm(context, { recursive: true, force: true }));
  await mkdir(path.join(context, "bin"));
  for (const [name, body] of Object.entries(programs)) {
    await writeFile(path.join(context, "bin", name), `#!/bin/sh\n${body}\n`);
    await chmod(path.join(context, "bin", name), 0o755);
  }
  await writeFile(path.join(context, "Containerfile"), `FROM ${TEST_IMAGE}\nCOPY bin/ /usr/local/bin/\n`);
  const built = Bun.spawnSync(["podman", "build", "--pull=never", "-t", tag, "-f", path.join(context, "Containerfile"), context], { stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`could not build ${tag}: ${built.stderr.toString()}`);
  cleanups.push(() => Bun.spawnSync(["podman", "rmi", "--force", tag]));
  return tag;
}

const idOf = (tag: string) => Bun.spawnSync(["podman", "image", "inspect", "--format", "{{.Id}}", tag]).stdout.toString().trim();

const reason = unusableReason(REAL_ENGINES[0]);
(reason ? describe.skip : describe)("the environment preflight in a real podman container", () => {
  /** `image` is the repository's: the image both of its environments resolve. */
  const check = async (options: { requires?: Record<string, unknown>; image?: string; root?: Record<string, unknown> }) => {
    const world = await remoteWorld(cleanups, {
      realEngine: true,
      root: { image: { reference: TEST_IMAGE }, ...options.root },
      extra: { ...(options.requires ? { requires: options.requires } : {}), ...(options.image ? { settings: { image: { reference: options.image } } } : {}) },
    });
    await new EnvironmentChecker({ config: () => world.config, checks: () => world.store.environmentChecks(), execution: world.execution }).pass();
    const latest = (environment: "script" | "agent") => world.store.environmentChecks().latest({ repositoryId: "repo", environment, workerId: world.identity.workerId });
    return {
      world, script: latest("script"), agent: latest("agent"),
      problems: world.store.environmentChecks().openProblems("repo").filter((problem) => !problem.prerequisite.startsWith("harness:") && !problem.prerequisite.startsWith("agent:")),
      /** The commands each environment's own check found missing. */
      missing: (environment: "script" | "agent") => (latest(environment)?.prerequisites ?? []).filter((one) => one.id.startsWith("command:") && one.status === "failed").map((one) => one.id),
    };
  };

  test("AC-15.1 AC-16.1 a command that the container lacks is named and one it has is not", async () => {
    const { problems, script, world } = await check({ requires: { commands: { "no-such-tool-xyz": "any", sh: "any" } } });
    expect(problems.map((problem) => problem.prerequisite)).toEqual(["command:no-such-tool-xyz"]);
    expect(script?.prerequisites.find((one) => one.id === "command:sh")?.status).toBe("passed");
    expect(world.startedHere).toEqual([]);
    expect(await world.leftovers()).toMatchObject({ containers: [], pods: [] });
  });

  test("AC-9.1 the agent environment checks the image the repository's settings select, recording its digest; another selection fails the same requirement", async () => {
    await derived(IMAGE_B, { "only-in-b": "echo only-in-b 1.0.0" });
    const selected = await check({ image: IMAGE_B, requires: { commands: { "only-in-b": "any" } } });
    expect(selected.agent?.imageId).toBe(idOf(IMAGE_B));
    expect(selected.missing("agent")).toEqual([]);
    // Control: a repository that selects the test image does not hold the program.
    const control = await check({ requires: { commands: { "only-in-b": "any" } } });
    expect(control.agent?.imageId).toBe(idOf(TEST_IMAGE));
    expect(control.missing("agent")).toEqual(["command:only-in-b"]);
  });

  test("AC-10.1 the script environment checks the image the repository's settings select, recording its digest; another selection fails the same requirement", async () => {
    await derived(IMAGE_B, { "only-in-b": "echo only-in-b 1.0.0" });
    const selected = await check({ image: IMAGE_B, requires: { commands: { "only-in-b": "any" } } });
    expect(selected.script?.imageId).toBe(idOf(IMAGE_B));
    expect(selected.missing("script")).toEqual([]);
    const control = await check({ requires: { commands: { "only-in-b": "any" } } });
    expect(control.script?.imageId).toBe(idOf(TEST_IMAGE));
    expect(control.missing("script")).toEqual(["command:only-in-b"]);
  });

  test("AC-9.2 the digest selected at check time is the one recorded, when a reference is retagged on the same worker", async () => {
    await derived(IMAGE_B, { "only-in-b": "echo only-in-b 1.0.0" });
    // One worker and one store throughout: a digest the worker had cached would show in the second record.
    const world = await remoteWorld(cleanups, { realEngine: true, root: { image: { reference: TEST_IMAGE } }, extra: { settings: { image: { reference: IMAGE_B } } } });
    const checker = new EnvironmentChecker({ config: () => world.config, checks: () => world.store.environmentChecks(), execution: world.execution, timeLimitMs: 60_000 });
    // As a job does: it waits for the environment to settle, which checks it at first and again when the worker selects another digest.
    const record = async (environment: "script" | "agent") => {
      await checker.settled("repo", environment);
      return world.store.environmentChecks().latest({ repositoryId: "repo", environment, workerId: world.identity.workerId });
    };
    const first = { script: await record("script"), agent: await record("agent") };
    expect(first.script?.imageId).toBe(idOf(IMAGE_B));
    expect(first.agent?.imageId).toBe(idOf(IMAGE_B));
    // The same name now selects the test image.
    expect(Bun.spawnSync(["podman", "tag", TEST_IMAGE, IMAGE_B]).exitCode).toBe(0);
    const second = { script: await record("script"), agent: await record("agent") };
    expect(second.script?.imageId).toBe(idOf(TEST_IMAGE));
    expect(second.script?.imageId).not.toBe(first.script?.imageId);
    expect(second.agent?.imageId).toBe(idOf(TEST_IMAGE));
  });

  test("AC-25.1 AC-27.2 a script image without Git does not open a Git problem: a script's Git is the worker host's", async () => {
    const { problems, script } = await check({});
    expect(script?.prerequisites.find((one) => one.id === "script:git")?.status).toBe("passed");
    expect(problems.map((problem) => problem.prerequisite)).not.toContain("script:git");
  });

  test("AC-17.1 AC-17.2 AC-18.1 versions are compared to their requirements and an unreadable one is not taken as satisfied", async () => {
    await derived(IMAGE_B, { versioned: 'echo "versioned 1.2.3"', silent: "true" });
    const outside = await check({ image: IMAGE_B, requires: { commands: { versioned: ">=2.0.0" } } });
    expect(outside.problems[0]?.detail).toContain("1.2.3");
    expect(outside.problems[0]?.detail).toContain(">=2.0.0");
    const unreadable = await check({ image: IMAGE_B, requires: { commands: { silent: ">=1.0.0" } } });
    expect(unreadable.problems[0]?.detail).toContain("could not be read");
    for (const range of [">=1.2.3", ">=1.0.0 <2.0.0", "^1.2", "any"]) expect((await check({ image: IMAGE_B, requires: { commands: { versioned: range } } })).problems).toEqual([]);
    expect((await check({ image: IMAGE_B, requires: { commands: { versioned: ">1.2.3" } } })).problems[0]?.detail).toContain("1.2.3");
  });

  test("AC-13.2 AC-19.1 a host is unreachable where the repository gives the check no network", async () => {
    const { problems } = await check({ requires: { hosts: ["example.com"] } });
    expect(problems.map((problem) => problem.prerequisite)).toEqual(["host:example.com"]);
  });
  test("AC-12.1 the script preflight container carries the restrictions of the script step's own container", async () => {
    const world = await remoteWorld(cleanups, { realEngine: true, root: { image: { reference: TEST_IMAGE } }, extra: { settings: { resources: { memory: "256MiB", cpus: 1 } } } });
    await new EnvironmentChecker({ config: () => world.config, checks: () => world.store.environmentChecks(), execution: world.execution }).pass();
    const result = await world.run(`cat > /dev/null; printf '{"outcome":"success","summary":"ok"}'`);
    expect(result).toMatchObject({ status: "pass" });
    // The flags that restrict a container: who it is, what it may do, what it may write, how much it may use.
    const restricting = /^--(user|cap-drop|cap-add|security-opt|read-only|memory|memory-swap|cpus|pids-limit|privileged|userns|network|ipc|pid)(=|$)/;
    const restrictions = (call: string[]) => call.flatMap((argument, at) => (restricting.test(argument) ? [argument.includes("=") ? argument : `${argument} ${call[at + 1] ?? ""}`] : [])).filter((entry) => !/^--(network|pid|ipc)/.test(entry));
    const probe = (await world.probes()).find((call) => call.some((argument) => argument.startsWith("conveyor-script-scriptcheck-")))!;
    const [step] = await world.runs();
    expect(restrictions(probe).length).toBeGreaterThan(0);
    expect(restrictions(probe).sort()).toEqual(restrictions(step!).sort());
    // The probe adds nothing the step lacks.
    expect(probe.some((argument) => argument === "--privileged" || argument.startsWith("--cap-add"))).toBe(false);
  });

  /** The flags that restrict a container: who it is, what it may do, what it may write, how much it may use (not where its network is). */
  const restricting = /^--(user|cap-drop|cap-add|security-opt|read-only|memory|memory-swap|cpus|pids-limit|privileged|userns|ipc)(=|$)/;
  const restrictions = (call: string[]) => call.flatMap((argument, at) => (restricting.test(argument) ? [argument.includes("=") ? argument : `${argument} ${call[at + 1] ?? ""}`] : []));
  const claudeResult = `printf '%s\\n' '${JSON.stringify({ type: "result", session_id: "s1", structured_output: { version: 1, outcome: "success", status: "done", summary: "done", reason: null, metrics: {}, artifacts: [] }, usage: {} })}'`;

  test("AC-11.1 the agent preflight container carries the restrictions of the agent run's own container, started through the agent's launch", async () => {
    // The agent preflight requires Git in the image (a script's Git is the worker host's), so the image of this run holds a Git.
    const gitImage = await derived("conveyor-test-git:local", { git: 'echo "git version 2.43.0"' });
    const w = await agentWorld(cleanups, { realEngine: true, root: { image: { reference: gitImage } }, extra: { settings: { resources: { memory: "256MiB", cpus: 1 } } } });
    await writeFile(path.join(w.dir("harness-bin"), "claude"), `#!/bin/sh\ncat > /dev/null\n${claudeResult}\n`, { mode: 0o755 });
    await new EnvironmentChecker({ config: () => w.config, checks: () => w.store.environmentChecks(), execution: w.execution }).pass();
    expect(await w.run("", { key: "key-1" })).toMatchObject({ status: "pass" });
    const calls = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    const inPod = (call: string[], pattern: RegExp) => pattern.test(call[call.indexOf("--pod") + 1] ?? "");
    const probe = calls.find((call) => inPod(call, /^conveyor-pod-agentcheck-/))!;
    const agent = calls.find((call) => !inPod(call, /^conveyor-pod-agentcheck-/))!;
    expect(restrictions(probe).length).toBeGreaterThan(0);
    expect(restrictions(probe).sort()).toEqual(restrictions(agent).sort());
    // Not the script step's launch: its container is named for a script, and the probe adds nothing the agent lacks.
    expect(probe.some((argument) => argument.startsWith("conveyor-script-agentcheck-"))).toBe(false);
    expect(probe.some((argument) => argument === "--privileged" || argument.startsWith("--cap-add"))).toBe(false);
    // Each run has its own home and scratch folders, so those mounts are compared by their role; any other target is compared as it is.
    const role = (target: string) => (target === "/workspace" ? "workspace" : /\/(?:agent-)?home$/.test(target) ? "home" : /(?:\.tmp|\/scratch)$/.test(target) ? "scratch" : target);
    const mounts = (call: string[]) => new Map(call.flatMap((argument, at) => (call[at - 1] === "--volume" ? [[role(argument.split(":")[1]!), argument.endsWith(":ro") ? "read-only" : "writable"] as const] : [])));
    // The probe has no writable mount that the agent run lacks, and a mount that both have has the same access.
    for (const [target, access] of mounts(probe)) {
      if (access === "writable") expect([target, mounts(agent).get(target)]).toEqual([target, "writable"]);
      if (mounts(agent).has(target)) expect([target, mounts(agent).get(target)]).toEqual([target, access]);
    }
    // Both private folders of the run are writable for the agent and for its probe alike.
    for (const target of ["home", "scratch"]) {
      expect(mounts(agent).get(target)).toBeDefined();
      expect(mounts(probe).get(target)).toBe(mounts(agent).get(target));
    }
    // Both run in a pod of their own network.
    expect(probe.includes("--pod")).toBe(agent.includes("--pod"));
    expect(probe.includes("--network")).toBe(agent.includes("--network"));
  });

  test("AC-11.1 agents of one harness with different workspace access each get a probe with the access of their own run", async () => {
    const gitImage = await derived("conveyor-test-git:local", { git: 'echo "git version 2.43.0"' });
    const w = await agentWorld(cleanups, { realEngine: true, root: { image: { reference: gitImage } } });
    // The stage names both agents: the writable implementer and the read-only reviewer share the harness.
    for (const stage of w.config.pipelines.repo!.stages as unknown as { actions?: { task: string }[] }[]) for (const action of stage.actions ?? []) if (action.task === "agent.run") Object.assign(action, { with: { agents: ["kaveh", "reviewer"] } });
    await writeFile(path.join(w.dir("harness-bin"), "claude"), `#!/bin/sh\ncat > /dev/null\n${claudeResult}\n`, { mode: 0o755 });
    await new EnvironmentChecker({ config: () => w.config, checks: () => w.store.environmentChecks(), execution: w.execution }).pass();
    expect(await w.run("", { key: "key-1", agents: ["kaveh"] })).toMatchObject({ status: "pass" });
    expect(await w.run("", { key: "key-2", agents: ["reviewer"] })).toMatchObject({ status: "pass" });
    const calls = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    const inProbe = (call: string[]) => /^conveyor-pod-agentcheck-/.test(call[call.indexOf("--pod") + 1] ?? "");
    const workspace = (call: string[]) => call.find((argument, at) => call[at - 1] === "--volume" && argument.split(":")[1] === "/workspace")?.endsWith(":ro") ? "read-only" : "writable";
    const probes = new Set(calls.filter(inProbe).map(workspace));
    const runs = new Set(calls.filter((call) => !inProbe(call)).map(workspace));
    expect([...runs].sort()).toEqual(["read-only", "writable"]);
    expect([...probes].sort()).toEqual([...runs].sort());
  });

  test("AC-11.2 the agent preflight meets the read-only root the agent run would meet, and does not work around it", async () => {
    // The probe prints version 2.0.0 when its write outside the scratch area is refused and 1.0.0 when it succeeds.
    await derived(IMAGE_B, { writer: 'if touch /usr/local/bin/written 2>/dev/null; then echo "writer 1.0.0"; else echo "writer 2.0.0"; fi' });
    const { world } = await check({ image: IMAGE_B, requires: { commands: { writer: ">=2.0.0" } } });
    const latest = (environment: "script" | "agent") => world.store.environmentChecks().latest({ repositoryId: "repo", environment, workerId: world.identity.workerId });
    expect(latest("agent")?.prerequisites.find((one) => one.id === "command:writer")).toMatchObject({ status: "passed", detail: "writer 2.0.0 satisfies >=2.0.0" });
  });
});
