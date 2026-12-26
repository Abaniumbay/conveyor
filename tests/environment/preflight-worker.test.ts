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
    expect((await world.runs()).length).toBe(2);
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
