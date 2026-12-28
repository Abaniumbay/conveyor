import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, jest, test } from "bun:test";

import { EnvironmentChecker } from "../../src/environment/checker";
import { environmentTargets } from "../../src/environment/targets";
import { remoteWorld } from "../support/remote-world";
import { advanceUntil, onControlledClock, until } from "../support/wait";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { jest.useRealTimers(); while (cleanups.length) await cleanups.pop()!(); });

const checkerOf = (world: Awaited<ReturnType<typeof remoteWorld>>, extra: { timeLimitMs?: number; now?: () => number; login?: () => Promise<"valid" | "expired" | "unknown"> } = {}) =>
  new EnvironmentChecker({ config: () => world.config, checks: () => world.store.environmentChecks(), execution: world.execution, ...extra });

describe("the preflight on the selected worker", () => {
  test("AC-1.1 AC-7.1 a repository is checked on its worker with no item queued, never on the coordinator", async () => {
    const world = await remoteWorld(cleanups, { extra: { requires: { commands: { sh: "any" } } } });
    await checkerOf(world).pass();
    const check = world.store.environmentChecks().latest({ repositoryId: "repo", environment: "script", workerId: world.identity.workerId });
    expect(check?.result).toBe("healthy");
    expect(check?.completedAt).toBeTruthy();
    expect(check?.prerequisites.map((one) => one.id)).toContain("command:sh");
    expect(world.startedHere).toEqual([]);
    expect((await world.probes()).length).toBe(2);
    expect(await world.runs()).toEqual([]);
    expect(await world.leftovers()).toEqual({ containers: [], pods: [], folders: [], leases: 0 });
  });

  test("AC-15.2 several missing commands are each named, once, however often the check repeats", async () => {
    const world = await remoteWorld(cleanups, { extra: { requires: { commands: { sh: "any", dart: "any", flutter: "any", "no-such-npm-x": "any" } } } });
    const checker = checkerOf(world);
    await checker.pass();
    const first = world.store.environmentChecks().openProblems("repo").map((problem) => problem.prerequisite).filter((id) => !id.startsWith("harness:")).sort();
    expect(first).toEqual(["command:dart", "command:flutter", "command:no-such-npm-x"]);
    await checker.check((await import("../../src/environment/targets")).environmentTargets(world.config)[0]!, { id: world.identity.workerId, name: "w", memory: undefined });
    expect(world.store.environmentChecks().openProblems("repo").filter((problem) => problem.prerequisite.startsWith("command:"))).toHaveLength(3);
    expect(world.store.environmentChecks().occurrences("repo", "command:dart")).toHaveLength(1);
  });
});

const problems = (world: Awaited<ReturnType<typeof remoteWorld>>) => world.store.environmentChecks().openProblems("repo");
const scriptCheck = (world: Awaited<ReturnType<typeof remoteWorld>>) => world.store.environmentChecks().latest({ repositoryId: "repo", environment: "script", workerId: world.identity.workerId });

describe("what a worker can and cannot check", () => {
  test("AC-24.1 AC-24.2 a sandbox that cannot start gives its failure and hides no command as missing", async () => {
    const world = await remoteWorld(cleanups, { extra: { requires: { commands: { dart: "any" } } } });
    await world.podman.failing("run --pod", { code: 126, message: "cannot create user namespace" });
    await checkerOf(world).pass();
    const found = problems(world).filter((problem) => problem.prerequisite === "script:sandbox");
    expect(found).toHaveLength(1);
    expect(found[0]!.detail).toContain("cannot create user namespace");
    expect(problems(world).some((problem) => problem.prerequisite === "command:dart")).toBe(false);
    expect(world.startedHere).toEqual([]);
  });

  test("AC-26.1 a worker that cannot prepare the image names it and keeps the engine's message", async () => {
    const world = await remoteWorld(cleanups, { root: { image: { reference: "example.com/app:1", pull: "always" } } });
    await world.podman.failing("pull example.com/app:1", { code: 1, message: "manifest unknown" });
    await checkerOf(world).pass();
    const found = problems(world).find((problem) => problem.prerequisite === "script:image");
    expect(found?.detail).toContain("example.com/app:1");
    expect(found?.detail).toContain("manifest unknown");
  });

  test("AC-52.1 a credential in an image-pull or sandbox diagnostic reaches neither the recorded problem nor the event log", async () => {
    const secret = "s3cr3t-registry-credential-9f2";
    const world = await remoteWorld(cleanups, { root: { image: { reference: "example.com/app:1", pull: "always" } } });
    await world.podman.failing("pull example.com/app:1", { code: 1, message: `manifest unknown: https://robot:${secret}@example.com/v2/app/manifests/1 (X-Auth ${secret})` });
    await world.podman.failing("run --pod", { code: 126, message: `cannot create user namespace for https://deploy:${secret}@host/` });
    await checkerOf(world).pass();
    const found = problems(world);
    expect(found.some((problem) => problem.prerequisite === "script:image" && problem.detail.includes("manifest unknown"))).toBe(true);
    const everything = JSON.stringify([found, scriptCheck(world), world.store.environmentChecks().history("repo")]);
    expect(everything).not.toContain(secret);
    const reported = world.store.events().read({ type: "environment.problemReported" });
    expect(reported.length).toBeGreaterThan(0);
    expect(JSON.stringify(reported)).not.toContain(secret);
  });

  test("AC-52.1 a token placed after `for architecture` in the engine's message is not copied into the problem, the check record or the events", async () => {
    const secret = "tok-after-architecture-77c1";
    const world = await remoteWorld(cleanups, { root: { image: { reference: "example.com/app:1", pull: "always" } } });
    await world.podman.failing("pull example.com/app:1", { code: 1, message: `no image found in image index for architecture ${secret}, variant v8` });
    await checkerOf(world).pass();
    const found = problems(world).find((problem) => problem.prerequisite === "script:image");
    expect(found?.detail).toContain("architecture");
    const everything = JSON.stringify([problems(world), scriptCheck(world), world.store.environmentChecks().history("repo"), world.store.events().read({ type: "environment.problemReported" })]);
    expect(everything).not.toContain(secret);
  });

  test("AC-21.1 a worker with less memory than the declared minimum reports the unmet minimum", async () => {
    const world = await remoteWorld(cleanups, { extra: { requires: { memory: "16GiB" } } });
    await checkerOf(world).pass();
    const found = problems(world).find((problem) => problem.prerequisite === "memory");
    expect(found?.detail).toContain("16 GiB");
    expect(found?.detail).toContain("8 GiB");
  });

  test("AC-22.1 AC-22.2 an agent whose advertised harness has no executable on the worker names it; with one it passes, and a script needs none", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cv-harness-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const present = path.join(dir, "claude");
    await writeFile(present, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // The worker says it has the harness; only the executable it would start differs.
    const absent = await remoteWorld(cleanups, { executables: { "claude-code": path.join(dir, "no-such-claude") } });
    await checkerOf(absent).pass();
    const named = problems(absent).find((problem) => problem.prerequisite === "harness:claude-code");
    expect(named?.detail).toContain("claude-code");
    expect(scriptCheck(absent)?.prerequisites.some((one) => one.id.startsWith("harness:"))).toBe(false);
    const installed = await remoteWorld(cleanups, { executables: { "claude-code": present } });
    await checkerOf(installed).pass();
    expect(problems(installed).some((problem) => problem.prerequisite.startsWith("harness:"))).toBe(false);
    expect(installed.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: installed.identity.workerId })?.prerequisites.find((one) => one.id === "harness:claude-code")?.status).toBe("passed");
  });

  test("AC-22.1 a harness whose executable exists but fails to start in the agent's launch is named unavailable", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cv-harness-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    // Present and executable, but what it needs to run (an interpreter, a library) is not there: it exits at once.
    const broken = path.join(dir, "claude");
    await writeFile(broken, "#!/bin/sh\necho 'error while loading shared libraries' >&2\nexit 127\n", { mode: 0o755 });
    const world = await remoteWorld(cleanups, { executables: { "claude-code": broken } });
    await checkerOf(world).pass();
    const named = problems(world).find((problem) => problem.prerequisite === "harness:claude-code");
    expect(named?.detail).toContain("claude-code");
    expect(world.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: world.identity.workerId })?.result).toBe("failed");
    expect(await world.leftovers()).toEqual({ containers: [], pods: [], folders: [], leases: 0 });
  });

  test("AC-7.1 AC-4.2 a worker that has no such harness is not asked to check the agent environment, and no problem is opened for it", async () => {
    const world = await remoteWorld(cleanups, { harnesses: {} });
    await checkerOf(world).pass();
    const agent = world.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: world.identity.workerId });
    expect(agent).toBeNull();
    expect(problems(world).some((problem) => problem.prerequisite.startsWith("harness:"))).toBe(false);
    expect(scriptCheck(world)?.result).toBe("healthy");
  });

  test("AC-27.2 AC-28.1 a repository with no requires passes its built-ins in the script environment", async () => {
    const world = await remoteWorld(cleanups, {});
    await checkerOf(world).pass();
    expect(scriptCheck(world)?.prerequisites.map((one) => one.id).sort()).toEqual(["script:git", "script:image", "script:sandbox"]);
    expect(scriptCheck(world)?.result).toBe("healthy");
  });

  test("AC-32.2 a worker of an earlier release that resets the stream gives an inconclusive result and opens nothing", async () => {
    const world = await remoteWorld(cleanups, { unsupported: ["env.preflight"], extra: { requires: { commands: { dart: "any" } } } });
    await checkerOf(world).pass();
    expect(scriptCheck(world)?.result).toBe("inconclusive");
    expect(problems(world)).toEqual([]);
  });

  test("AC-31.1 a check that reaches its time limit ends inconclusive and leaves nothing behind", async () => {
    const world = await remoteWorld(cleanups, {});
    await world.podman.failing("run --pod", { hangs: true });
    // The check's time limit runs on the test's timers: it is reached when the test moves them.
    jest.useFakeTimers();
    const passing = checkerOf(world, { timeLimitMs: 300 }).pass();
    await until(async () => (await world.podman.calls()).some((call) => call[0] === "run" && call.includes("--pod")));
    // The limit is reached by moving the clock. What the abort sets afterwards (the engine's removal of the pod and its
    // container, whose time limit and retry pause are timers of the worker) is reached by moving it again, until the pass
    // has ended and nothing is left: a timer set after one move is never stranded by a clock that stopped.
    const gone = { containers: [], pods: [], folders: [], leases: 0 };
    let ended = false;
    void passing.finally(() => { ended = true; });
    await advanceUntil(async () => ended && JSON.stringify(await world.leftovers()) === JSON.stringify(gone), 100);
    jest.useRealTimers();
    await passing;
    expect(scriptCheck(world)?.result).toBe("inconclusive");
    expect(problems(world)).toEqual([]);
    expect(await world.leftovers()).toEqual(gone);
  });

  test("AC-7.2 AC-1.2 without a worker nothing is checked and nothing runs on the coordinator", async () => {
    const world = await remoteWorld(cleanups, { noWorker: true });
    await checkerOf(world).pass();
    expect(world.store.environmentChecks().history("repo")).toEqual([]);
    expect(world.startedHere).toEqual([]);
  });
});

describe("memory", () => {
  test("AC-21.3 an operator's limit on the machine lowers what counts as available", async () => {
    const world = await remoteWorld(cleanups, { extra: { requires: { memory: "6GiB" } }, connection: { machines: { pi: { publicRepositories: true, memory: 4 * 1024 ** 3 } } } });
    await checkerOf(world).pass();
    const found = problems(world).find((problem) => problem.prerequisite === "memory");
    expect(found?.detail).toContain("6 GiB");
    expect(found?.detail).toContain("4 GiB");
  });
});

const service = (extra: Record<string, unknown> = {}) => ({
  image: { reference: "example.com/db:1" }, ports: [5432], environment: {}, readiness: { command: ["true"], interval: "1s", timeout: "5s" }, values: {}, ...extra,
});

describe("more of what a worker checks", () => {
  test("AC-18.2 a satisfied command is passed and does not hide the absent one", async () => {
    const world = await remoteWorld(cleanups, { extra: { requires: { commands: { sh: "any", "no-such-tool-xyz": "any" } } } });
    await checkerOf(world).pass();
    expect(scriptCheck(world)?.prerequisites.find((one) => one.id === "command:sh")?.status).toBe("passed");
    expect(problems(world).filter((problem) => problem.prerequisite.startsWith("command:")).map((problem) => problem.prerequisite)).toEqual(["command:no-such-tool-xyz"]);
  });

  test("AC-27.1 an agent environment's built-ins are the image, the sandbox, Git, the harness and its login, none skipped", async () => {
    // A `claude` the worker can start.
    const bin = await mkdtemp(path.join(tmpdir(), "conveyor-claude-"));
    await writeFile(path.join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const original = process.env.PATH;
    process.env.PATH = `${bin}:${original}`;
    cleanups.push(() => { process.env.PATH = original; return rm(bin, { recursive: true, force: true }); });
    const world = await remoteWorld(cleanups, {});
    await checkerOf(world, { login: async () => "valid" }).pass();
    const agent = world.store.environmentChecks().latest({ repositoryId: "repo", environment: "agent", workerId: world.identity.workerId });
    expect(agent?.prerequisites.map((one) => one.id).sort()).toEqual(["agent:git", "agent:image", "agent:sandbox", "harness:claude-code", "login:claude-code"]);
    expect(agent?.prerequisites.every((one) => one.status === "passed")).toBe(true);
  });

  test("AC-26.2 an image with no build for the worker's architecture is named, and the worker is skipped for it afterwards", async () => {
    const world = await remoteWorld(cleanups, { root: { image: { reference: "example.com/app:1", pull: "always" } } });
    await world.podman.failing("pull example.com/app:1", { code: 1, message: "no image found in image index for architecture arm64" });
    await checkerOf(world).pass();
    const found = problems(world).find((problem) => problem.prerequisite === "script:image");
    expect(found?.detail).toContain("example.com/app:1");
    expect(found?.detail).toContain("architecture");
    const job = { id: "x", origin: { repositoryId: "repo", itemId: "repo:1", stageId: "s", stepId: "c" }, image: "example.com/app:1" };
    expect(world.coordinator.eligibleWorkers(job)).toEqual([]);
    expect(world.coordinator.eligibleWorkers({ ...job, image: "example.com/other:1" })).toHaveLength(1);
  });

  test("AC-20.1 a required service whose readiness fails in the job's pod is named, and nothing is left", async () => {
    const world = await remoteWorld(cleanups, { services: { postgres: service({ readiness: { command: ["false"], interval: "50ms", timeout: "300ms" } }) }, extra: { requires: { services: ["postgres"] } } });
    await world.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    await onControlledClock(() => checkerOf(world).pass());
    expect(problems(world).map((problem) => problem.prerequisite)).toContain("service:postgres");
    const calls = await world.podman.calls();
    // The readiness ran in the pod that was made for the check, and that pod is gone.
    const created = calls.filter((call) => call[0] === "pod" && call[1] === "create");
    expect(created.length).toBeGreaterThanOrEqual(1);
    const members = calls.filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-service-")));
    expect(members.length).toBeGreaterThanOrEqual(1);
    for (const member of members) expect(created.some((call) => call.includes(member[member.indexOf("--pod") + 1]!))).toBe(true);
    expect(await world.leftovers()).toEqual({ containers: [], pods: [], folders: [], leases: 0 });
  });

  test("AC-20.1 AC-37.1 only the service that was observed failing is a problem: a healthy service, the sandbox and the commands are still checked", async () => {
    const world = await remoteWorld(cleanups, {
      services: { postgres: service({ readiness: { command: ["false"], interval: "50ms", timeout: "300ms" } }), // The healthy service has a deadline the controlled clock cannot reach while the engine answers, however slowly.
      redis: service({ ports: [6379], readiness: { command: ["true"], interval: "50ms", timeout: "10m" } }) },
      extra: { requires: { services: ["postgres", "redis"], commands: { sh: "any", "no-such-dart": "any" } } },
    });
    await world.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    await onControlledClock(() => checkerOf(world).pass());
    const ids = problems(world).map((problem) => problem.prerequisite).filter((id) => !id.startsWith("harness:"));
    expect(ids).toContain("service:postgres");
    expect(ids).not.toContain("service:redis");
    // What does not use the services was checked on its own: the missing command is named, the present one passes, the sandbox started.
    expect(ids).toContain("command:no-such-dart");
    const record = scriptCheck(world)!;
    expect(record.prerequisites.find((one) => one.id === "command:sh")?.status).toBe("passed");
    expect(record.prerequisites.find((one) => one.id === "script:sandbox")?.status).toBe("passed");
    // The service after the failing one was still started and observed ready.
    expect(record.prerequisites.find((one) => one.id === "service:redis")?.status).toBe("passed");
  });

  test("AC-20.1 a later required service that also fails is a problem of its own", async () => {
    const world = await remoteWorld(cleanups, {
      services: { postgres: service({ readiness: { command: ["false"], interval: "50ms", timeout: "300ms" } }), redis: service({ ports: [6379], readiness: { command: ["false"], interval: "50ms", timeout: "300ms" } }) },
      extra: { requires: { services: ["postgres", "redis"] } },
    });
    await world.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    await onControlledClock(() => checkerOf(world).pass());
    const ids = problems(world).map((problem) => problem.prerequisite);
    expect(ids).toContain("service:postgres");
    expect(ids).toContain("service:redis");
  });

  test("AC-23.2 a service that is slow to answer in real time is not timed out while the test's clock stands still", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "conveyor-slow-ready-"));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    const release = path.join(folder, "release");
    // The limit (300 ms) is the test's: the clock is installed, never moved, and the engine's answer is held until the test lets it go.
    const world = await remoteWorld(cleanups, {
      services: { postgres: service({ readiness: { command: ["sh", "-c", `while [ ! -e ${release} ]; do sleep 0.02; done`], interval: "50ms", timeout: "300ms" } }) },
      extra: { requires: { services: ["postgres"] } },
    });
    await world.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    jest.useFakeTimers();
    const passing = checkerOf(world).pass();
    await until(async () => (await world.podman.calls()).some((call) => call[0] === "exec"));
    // Several real turns pass with the clock still: on the old step-per-turn driver this would have spent the limit.
    let turns = 0;
    await until(() => (turns += 1) > 20);
    await writeFile(release, "");
    await passing;
    jest.useRealTimers();
    expect(problems(world).filter((problem) => problem.prerequisite.startsWith("service:"))).toEqual([]);
    expect(scriptCheck(world)?.prerequisites.find((one) => one.id === "service:postgres")?.status).toBe("passed");
  });

  test("AC-23.2 a service that is ready from its first attempt ends the pass with the test's clock never moved", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "conveyor-ready-first-"));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    const release = path.join(folder, "release");
    await writeFile(release, "");
    const world = await remoteWorld(cleanups, {
      services: { postgres: service({ readiness: { command: ["sh", "-c", `while [ ! -e ${release} ]; do sleep 0.02; done`], interval: "50ms", timeout: "300ms" } }) },
      extra: { requires: { services: ["postgres"] } },
    });
    await world.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    jest.useFakeTimers();
    await checkerOf(world).pass();
    jest.useRealTimers();
    expect(problems(world).filter((problem) => problem.prerequisite.startsWith("service:"))).toEqual([]);
    expect(scriptCheck(world)?.prerequisites.find((one) => one.id === "service:postgres")?.status).toBe("passed");
    expect(await world.leftovers()).toEqual({ containers: [], pods: [], folders: [], leases: 0 });
  });

  test("AC-20.2 a service that becomes ready on the third attempt passes", async () => {
    const seen = path.join(await mkdtemp(path.join(tmpdir(), "conveyor-attempts-")), "attempts");
    cleanups.push(() => rm(path.dirname(seen), { recursive: true, force: true }));
    const counter = seen;
    const again = await remoteWorld(cleanups, {
      services: { postgres: service({ readiness: { command: ["sh", "-c", `echo x >> ${counter}; [ $(wc -l < ${counter}) -ge 3 ]`], interval: "50ms", timeout: "10m" } }) },
      extra: { requires: { services: ["postgres"] } },
    });
    await again.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    await onControlledClock(() => checkerOf(again, { timeLimitMs: 300_000 }).pass());
    expect(problems(again).filter((problem) => problem.prerequisite.startsWith("service:"))).toEqual([]);
  });
});

describe("Git", () => {
  /** A PATH without Git: the tools the fake engine and the probe need are linked into a directory of their own. */
  async function withoutGit() {
    const bin = await mkdtemp(path.join(tmpdir(), "conveyor-nogit-"));
    cleanups.push(() => rm(bin, { recursive: true, force: true }));
    const original = process.env.PATH;
    for (const name of ["sh", "head", "bun", "env", "cat", "sleep", "printf", "mkdir", "rm", "node", "dirname", "basename", "ls", "tr", "sed", "grep", "wc", "echo", "true", "false"]) {
      const found = Bun.which(name, { PATH: original ?? "" });
      if (found) await symlink(found, path.join(bin, name)).catch(() => undefined);
    }
    // The fake engine stays reachable: its directory is the one `podman` is found in, which holds no Git.
    const podman = Bun.which("podman", { PATH: original ?? "" });
    const dirs = podman ? [path.dirname(podman)] : [];
    return { apply: () => { process.env.PATH = [bin, ...dirs].join(":"); cleanups.push(() => { process.env.PATH = original; }); } };
  }

  test("AC-25.1 AC-25.2 Git unavailable where a job requires it is named; a host-only step is not held by it", async () => {
    const world = await remoteWorld(cleanups, {});
    const hidden = await withoutGit();
    hidden.apply();
    expect(Bun.which("git", { PATH: process.env.PATH ?? "" })).toBeNull();
    await checkerOf(world).pass();
    const found = problems(world).find((problem) => problem.prerequisite === "script:git");
    expect(found?.detail).toContain("git is unavailable");
    // The script step that needs no container is the host-only one: container problems do not hold it.
    const result = await world.run(`cat > /dev/null; ${"printf '{\"outcome\":\"success\",\"summary\":\"ok\"}'"}`, { step: { sandbox: false } });
    expect((result as { status: string }).status).toBe("pass");
  });
});

describe("two workers", () => {
  test("AC-8.1 AC-8.2 the check runs on the worker that fits the job's memory, never on the coordinator", async () => {
    const world = await remoteWorld(cleanups, {
      extra: { settings: { resources: { memory: "6GiB" } } },
      connection: { machines: { pi: { publicRepositories: true, memory: 4 * 1024 ** 3 }, large: { publicRepositories: true } } },
    });
    const { joinCoordinator } = await import("../../src/worker/client");
    const large = await joinCoordinator(world.url, world.enroll("large"));
    await world.startWorker(large, path.join(world.base, "second"));
    await checkerOf(world).pass();
    const owners = (await world.probes()).map((call) => call.find((argument) => argument.startsWith("conveyor.owner="))?.slice("conveyor.owner=".length));
    expect(owners.length).toBeGreaterThan(0);
    expect(new Set(owners)).toEqual(new Set([large.workerId]));
    expect(world.store.environmentChecks().checkedWorkers("repo", "script")).toEqual([large.workerId]);
    expect(world.startedHere).toEqual([]);
  });
});

describe("workers with different harnesses", () => {
  test("AC-7.1 AC-22.1 AC-27.1 each worker is checked for the harnesses it has: the agent probe of a harness runs on the worker that has it, and on no other", async () => {
    const world = await remoteWorld(cleanups, { harnesses: { "claude-code": "2.1.0" }, agents: { first: { harness: "claude" }, second: { harness: "codex" } }, connection: { machines: { pi: { publicRepositories: true }, other: { publicRepositories: true } } } });
    for (const stage of world.config.pipelines.repo!.stages as unknown as { actions?: { task: string }[] }[]) for (const action of stage.actions ?? []) if (action.task === "agent.run") Object.assign(action, { with: { agents: ["first", "second"] } });
    const { joinCoordinator } = await import("../../src/worker/client");
    const other = await joinCoordinator(world.url, world.enroll("other"));
    await world.startWorker(other, path.join(world.base, "second"), { codex: "0.50.0" });
    await checkerOf(world).pass();
    // Both workers hold an agent environment check, though the one that has only Codex sorts after the one that has only Claude Code.
    expect(world.store.environmentChecks().checkedWorkers("repo", "agent").sort()).toEqual([world.identity.workerId, other.workerId].sort());
    const owner = (call: string[]) => call.find((argument) => argument.startsWith("conveyor.owner="))?.slice("conveyor.owner=".length);
    const agentProbes = (await world.probes()).filter((call) => call.some((argument) => argument.startsWith("conveyor-agent-")));
    // One probe of the harness each worker has: not a probe of the harness it lacks.
    expect(agentProbes.map(owner).sort()).toEqual([world.identity.workerId, other.workerId].sort());
    expect(world.startedHere).toEqual([]);
  });
});

describe("placing a job away from a worker with the problem", () => {
  const success = `cat > /dev/null; printf '{"outcome":"success","summary":"ok"}'`;
  const ownersOf = async (world: Awaited<ReturnType<typeof remoteWorld>>) => (await world.runs()).map((call) => call.find((argument) => argument.startsWith("conveyor.owner="))?.slice("conveyor.owner=".length));

  test("AC-38.1 AC-38.2 with the production placement policy a job waits when every worker failed its check and goes to the one whose own check then passes", async () => {
    const { environmentAvoidance } = await import("../../src/tasks/environment-wait");
    const { environmentTargets } = await import("../../src/environment/targets");
    let store: Awaited<ReturnType<typeof remoteWorld>>["store"] | undefined;
    const world = await remoteWorld(cleanups, {
      extra: { requires: { commands: { "no-such-tool-xyz": "any" } } },
      connection: { machines: { pi: { publicRepositories: true }, large: { publicRepositories: true } }, avoids: (workerId, request) => environmentAvoidance(store!)(workerId, request) },
    });
    store = world.store;
    const { joinCoordinator } = await import("../../src/worker/client");
    const other = await joinCoordinator(world.url, world.enroll("large"));
    await world.startWorker(other, path.join(world.base, "second"));
    await checkerOf(world).pass();
    // Both workers were checked, and both lack the command: the problems are visible and the job does not start anywhere.
    expect(world.store.environmentChecks().checkedWorkers("repo", "script").sort()).toEqual([world.identity.workerId, other.workerId].sort());
    expect(problems(world).filter((problem) => problem.prerequisite === "command:no-such-tool-xyz").map((problem) => problem.workerId).sort()).toEqual([world.identity.workerId, other.workerId].sort());
    expect(await world.run(success)).toMatchObject({ status: "pending", message: expect.stringContaining("no-such-tool-xyz") });
    expect(await world.runs()).toEqual([]);
    // The command appears and the clear worker's own check observes it: the other's problem stays visible, and the job goes to the clear one.
    const bin = await mkdtemp(path.join(tmpdir(), "conveyor-tool-"));
    cleanups.push(() => rm(bin, { recursive: true, force: true }));
    await writeFile(path.join(bin, "no-such-tool-xyz"), "#!/bin/sh\necho 'no-such-tool-xyz 1.0.0'\n", { mode: 0o755 });
    const original = process.env.PATH;
    process.env.PATH = `${bin}:${original}`;
    cleanups.push(() => { process.env.PATH = original; });
    for (const target of environmentTargets(world.config)) await checkerOf(world).check(target, { id: other.workerId, name: "large", memory: undefined });
    process.env.PATH = original;
    expect(problems(world).filter((problem) => problem.prerequisite === "command:no-such-tool-xyz").map((problem) => problem.workerId)).toEqual([world.identity.workerId]);
    expect(await world.run(success)).toMatchObject({ status: "pass" });
    expect(await ownersOf(world)).toEqual([other.workerId]);
  });

  test("AC-34 AC-38 the placement never falls back to a worker with a problem the job needs, even when it is the only one that fits", async () => {
    const world = await remoteWorld(cleanups, { connection: { avoids: (_workerId, request) => !request.id.startsWith("environment-check:") } });
    const blocked = await world.run(success);
    expect(JSON.stringify(blocked)).toContain("open environment problem");
    expect(await world.runs()).toEqual([]);
    expect(world.startedHere).toEqual([]);
  });

  test("AC-34 AC-37 AC-38 a service whose readiness failed in the check turns away only the jobs that list it", async () => {
    const { environmentAvoidance } = await import("../../src/tasks/environment-wait");
    let store: Awaited<ReturnType<typeof remoteWorld>>["store"] | undefined;
    const world = await remoteWorld(cleanups, {
      services: { postgres: service({ readiness: { command: ["false"], interval: "50ms", timeout: "300ms" } }) }, extra: { requires: { services: ["postgres"] } },
      connection: { avoids: (workerId, request) => environmentAvoidance(store!)(workerId, request) },
    });
    store = world.store;
    await world.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
    await onControlledClock(() => checkerOf(world).pass());
    expect(problems(world).map((problem) => problem.prerequisite)).toContain("service:postgres");
    // The production request carries the step's services to the placement: the step that lists one waits, the one that lists none runs.
    expect(await world.run(success, { settings: { services: ["postgres"] } })).toMatchObject({ status: "pending", message: expect.stringContaining("postgres") });
    expect(await world.runs()).toEqual([]);
    expect(await world.run(success)).toMatchObject({ status: "pass" });
    expect((await world.runs()).length).toBe(1);
  });
});

describe("a repository that asks nothing more", () => {
  test("AC-28.1 once its built-ins pass, the next eligible step runs and never waits for its environment", async () => {
    const world = await remoteWorld(cleanups, {});
    await checkerOf(world).pass();
    // The agent environment needs a harness this machine may not have: only the script environment is the step's.
    expect(problems(world).filter((problem) => !problem.prerequisite.startsWith("harness:"))).toEqual([]);
    const result = await world.run(`cat > /dev/null; printf '{"outcome":"success","summary":"ok"}'`);
    expect(result).toMatchObject({ status: "pass" });
    expect(world.store.environmentChecks().waitsOf("i1")).toEqual([]);
    expect((await world.runs()).length).toBe(1);
  });
});


describe("a change that selects only one environment", () => {
  /** Two passes over a repository whose agent's network policy changes between them; no check can end on its time limit. */
  async function changeAgentPolicy() {
    const world = await remoteWorld(cleanups, { agentEgress: { httpsHosts: ["allowed.example.com"] } });
    // The checker keeps its production time limit (120 s), which is longer than any test may run, so no check ends inconclusive.
    const checker = checkerOf(world);
    await checker.pass();
    const history = (environment: "agent" | "script") => world.store.environmentChecks().history("repo").filter((check) => check.environment === environment);
    expect(history("agent")).toHaveLength(1);
    expect(history("script")).toHaveLength(1);
    const before = { agent: history("agent")[0]!, script: history("script")[0]! };
    const agent = Object.values(world.config.agents).find((one) => one.runner !== undefined)!;
    (agent as { httpsHosts?: string[] }).httpsHosts = ["agent-only.example.com"];
    await checker.pass();
    return { world, history, before };
  }

  test("a change of the agent's own network policy rechecks the agent environment with a new fingerprint", async () => {
    const { world, history, before } = await changeAgentPolicy();
    expect(history("agent")).toHaveLength(2);
    // The newest record is the new one, whatever order the two were stored in.
    const newest = history("agent").find((check) => check.fingerprint !== before.agent.fingerprint);
    expect(newest).toBeDefined();
    // The new record carries the fingerprint the public target selection gives the changed configuration.
    const target = environmentTargets(world.config).find((one) => one.environment === "agent");
    expect(newest!.fingerprint).toBe(target!.fingerprint);
    expect(new Set(history("agent").map((check) => check.fingerprint)).size).toBe(2);
    expect(history("agent").filter((check) => check.fingerprint === before.agent.fingerprint)).toEqual([before.agent]);
  });

  test("a change of the agent's own network policy leaves the script environment's record untouched", async () => {
    const { history, before } = await changeAgentPolicy();
    expect(history("script")).toHaveLength(1);
    expect(history("script")[0]).toEqual(before.script);
  });
});
