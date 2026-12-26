import { afterEach, describe, expect, test } from "bun:test";

import { EnvironmentChecker } from "../../src/environment/checker";
import { remoteWorld } from "../support/remote-world";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const checkerOf = (world: Awaited<ReturnType<typeof remoteWorld>>, extra: { timeLimitMs?: number; now?: () => number } = {}) =>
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

  test("AC-21.1 a worker with less memory than the declared minimum reports the unmet minimum", async () => {
    const world = await remoteWorld(cleanups, { extra: { requires: { memory: "16GiB" } } });
    await checkerOf(world).pass();
    const found = problems(world).find((problem) => problem.prerequisite === "memory");
    expect(found?.detail).toContain("16 GiB");
    expect(found?.detail).toContain("8 GiB");
  });

  test("AC-22.1 AC-22.2 an agent whose harness cannot start names it; a script needs no harness", async () => {
    const world = await remoteWorld(cleanups, { harnesses: {} });
    await checkerOf(world).pass();
    expect(problems(world).map((problem) => problem.prerequisite)).toContain("harness:claude-code");
    expect(scriptCheck(world)?.prerequisites.some((one) => one.id.startsWith("harness:"))).toBe(false);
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
    const started = Date.now();
    await checkerOf(world, { timeLimitMs: 300 }).pass();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(scriptCheck(world)?.result).toBe("inconclusive");
    expect(problems(world)).toEqual([]);
    expect(await world.leftovers()).toEqual({ containers: [], pods: [], folders: [], leases: 0 });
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
