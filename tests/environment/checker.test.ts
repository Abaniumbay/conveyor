import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EnvironmentChecker } from "../../src/environment/checker";
import { CHECK_TIME_LIMIT_MS, RECHECK_HEALTHY_MS, RETRY_PROBLEM_MS } from "../../src/environment/schedule";
import { environmentTargets } from "../../src/environment/targets";
import type { EnvironmentProbe, ExecutionBackend } from "../../src/execution/types";
import { ConveyorStore } from "../../src/db/store";
import type { PreflightAnswer } from "../../src/worker/job-protocol";
import { load } from "../config/run-access-fixture";
import { localBackend } from "../../src/execution/local";
import { afterReactions, until as waitUntil } from "../support/wait";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const answer = (over: Partial<PreflightAnswer> = {}): PreflightAnswer => ({
  imageId: "sha256:aaa", image: { ok: true }, sandbox: { ok: true }, servicesFailed: [], git: true, commands: {}, hosts: {}, harness: null, ...over,
});

/** A backend whose workers and answers the test decides; every probe is counted. */
function backend(workers: string[], respond: (probe: EnvironmentProbe, worker: string) => Promise<PreflightAnswer> | PreflightAnswer) {
  const probed: Array<{ environment: string; worker: string; image: string }> = [];
  const execution: ExecutionBackend = {
    ...localBackend,
    probeWorkers: () => workers.map((id) => ({ id, name: id, memory: { total: 8 * 1024 ** 3 } })),
    probe: async (probe, worker) => { probed.push({ environment: probe.environment, worker, image: probe.spec.image.reference }); return respond(probe, worker); },
    markUnbuilt: () => undefined,
  };
  return { execution, probed };
}

async function world(extra: Record<string, unknown> = {}, tools: { image?: string } = {}) {
  const config = await load({ repositories: { repo: { extra } }, root: { image: { reference: tools.image ?? "example.com/app:1" }, containerRuntime: { engine: "podman" } } });
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-checker-"));
  directories.push(directory);
  const store = await ConveyorStore.open(path.join(directory, "db.sqlite"));
  return { config, store };
}

const checkerOf = (w: Awaited<ReturnType<typeof world>>, execution: ExecutionBackend, now: () => number, timeLimitMs?: number) =>
  new EnvironmentChecker({ config: () => w.config, checks: () => w.store.environmentChecks(), execution, now, timeLimitMs });
const scripts = (w: Awaited<ReturnType<typeof world>>, worker = "w1") => w.store.environmentChecks().history("repo").filter((check) => check.environment === "script" && check.workerId === worker);

describe("when environments are checked", () => {
  test("AC-1.1 AC-5.1 AC-5.2 a healthy environment is checked at once and again 24 hours after its last completed check", async () => {
    const w = await world();
    const { execution, probed } = backend(["w1"], () => answer());
    let now = Date.now();
    const checker = checkerOf(w, execution, () => now);
    await checker.pass();
    const first = scripts(w);
    expect(first).toHaveLength(1);
    expect(first[0]!.result).toBe("healthy");
    const done = Date.parse(first[0]!.completedAt);
    now = done + RECHECK_HEALTHY_MS - 60_000;
    await checker.pass();
    expect(scripts(w)).toHaveLength(1);
    now = done + RECHECK_HEALTHY_MS;
    await checker.pass();
    expect(scripts(w)).toHaveLength(2);
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(2);
  });

  test("AC-6.1 while a problem is open the failed check is retried at the retry interval, as one problem", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    const { execution } = backend(["w1"], () => answer({ commands: { dart: { found: false } } }));
    let now = Date.now();
    const checker = checkerOf(w, execution, () => now);
    await checker.pass();
    const done = Date.parse(scripts(w)[0]!.completedAt);
    now = done + RETRY_PROBLEM_MS - 1_000;
    await checker.pass();
    expect(scripts(w)).toHaveLength(1);
    now = done + RETRY_PROBLEM_MS;
    await checker.pass();
    expect(scripts(w)).toHaveLength(2);
    const problems = w.store.environmentChecks().openProblems("repo");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ prerequisite: "command:dart" });
    expect(problems[0]!.attempts).toBeGreaterThan(1);
  });

  test("AC-2.1 AC-2.2 a changed configuration is rechecked at once; an unchanged one is not", async () => {
    const w = await world();
    const { execution, probed } = backend(["w1"], () => answer());
    const now = () => Date.now();
    await checkerOf(w, execution, now).pass();
    await checkerOf(w, execution, now).pass();
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
    w.config.repositories.repo!.requires = { commands: { dart: ">=3.4" }, hosts: [], services: [], memory: undefined };
    await checkerOf(w, execution, now).pass();
    const records = scripts(w);
    expect(records).toHaveLength(2);
    expect(records[0]!.fingerprint).not.toBe(records[1]!.fingerprint);
  });

  test("AC-2.3 a changed repository image is checked in the environments that use it (both share the repository image), on the new image only", async () => {
    const w = await world();
    const { execution, probed } = backend(["w1"], () => answer());
    const now = () => Date.now();
    await checkerOf(w, execution, now).pass();
    const before = probed.length;
    w.config.repositories.repo!.settings = { ...w.config.repositories.repo!.settings, image: { reference: "example.com/tools:2", pull: "missing" } } as never;
    await checkerOf(w, execution, now).pass();
    expect(new Set(probed.slice(before).map((probe) => probe.image))).toEqual(new Set(["example.com/tools:2"]));
    expect(probed.slice(0, before).every((probe) => probe.image === "example.com/app:1")).toBe(true);
  });

  test("AC-4.1 a worker that connects later is checked and the others keep their records", async () => {
    const w = await world();
    const workers = ["w1"];
    const { execution } = backend(workers, () => answer());
    const checker = checkerOf(w, execution, () => Date.now());
    await checker.pass();
    workers.push("w2");
    await checker.pass();
    expect(scripts(w, "w1")).toHaveLength(1);
    expect(scripts(w, "w2")).toHaveLength(1);
  });

  test("AC-38.1 AC-38.2 a failure of one worker leaves the repository's environment free on the other", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    const { execution } = backend(["a", "b"], (_probe, worker) => answer(worker === "a" ? { commands: { dart: { found: false } } } : { commands: { dart: { found: true, version: "Dart 3.5.0" } } }));
    await checkerOf(w, execution, () => Date.now()).pass();
    const open = w.store.environmentChecks().openProblems("repo");
    expect(open.map((problem) => [problem.workerId, problem.prerequisite])).toEqual([["a", "command:dart"]]);
    const { blockingProblems } = await import("../../src/tasks/environment-wait");
    expect(blockingProblems(w.store, "repo", { environment: "script", services: [] })).toEqual([]);
  });

  test("AC-31.1 AC-32.1 AC-33.1 a check that never answers ends inconclusive, opens nothing and does not resolve an open problem", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    let hang = false;
    const { execution } = backend(["w1"], (_probe, _worker) => (hang ? new Promise<PreflightAnswer>(() => undefined) : answer({ commands: { dart: { found: false } } })));
    let now = Date.now();
    const checker = checkerOf(w, execution, () => now, 50);
    await checker.pass();
    expect(w.store.environmentChecks().openProblems("repo")).toHaveLength(1);
    hang = true;
    now = Date.now() + RETRY_PROBLEM_MS + 1_000;
    // The check's own time limit (plus its grace) is what ends it.
    const abortable: ExecutionBackend = { ...execution, probe: (probe, worker, signal) => new Promise((_, reject) => { signal?.addEventListener("abort", () => reject(new Error("interrupted"))); void probe; void worker; }) };
    await checkerOf(w, abortable, () => now, 50).pass();
    expect(scripts(w)[0]!.result).toBe("inconclusive");
    expect(w.store.environmentChecks().openProblems("repo")).toHaveLength(1);
    expect(w.store.events().read({ type: "environment.problemResolved" })).toHaveLength(0);
    expect(w.store.events().read({ type: "environment.problemReported" })).toHaveLength(1);
  });

  test("AC-33.2 a later conclusive pass resolves the problem", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    let installed = false;
    const { execution } = backend(["w1"], () => answer({ commands: { dart: installed ? { found: true, version: "Dart 3.5.0" } : { found: false } } }));
    let now = Date.now();
    const checker = checkerOf(w, execution, () => now);
    await checker.pass();
    expect(w.store.environmentChecks().openProblems("repo")).toHaveLength(1);
    installed = true;
    now = Date.now() + RETRY_PROBLEM_MS + 1_000;
    await checker.pass();
    expect(w.store.environmentChecks().openProblems("repo")).toEqual([]);
    expect(w.store.events().read({ type: "environment.problemResolved" })).toHaveLength(1);
  });

  test("AC-41.1 a late result of a replaced environment changes nothing of the replacement", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    let release!: (value: PreflightAnswer) => void;
    const held = new Promise<PreflightAnswer>((resolve) => { release = resolve; });
    let first = true;
    const { execution, probed } = backend(["w1"], () => { if (first) { first = false; return held; } return answer({ commands: { dart: { found: true, version: "Dart 3.5.0" }, sh: { found: true, version: "" } } }); });
    const checker = checkerOf(w, execution, () => Date.now());
    const slow = checker.pass();
    await waitUntil(() => probed.length > 0);
    // The configuration changes while the first check is held: the replacement is checked healthy.
    w.config.repositories.repo!.requires = { commands: { dart: "any", sh: "any" }, hosts: [], services: [], memory: undefined };
    const other = new EnvironmentChecker({ config: () => w.config, checks: () => w.store.environmentChecks(), execution });
    await other.pass();
    release(answer({ commands: { dart: { found: false } } }));
    await slow;
    expect(w.store.environmentChecks().openProblems("repo")).toEqual([]);
    expect(scripts(w).map((check) => check.result)).toEqual(expect.arrayContaining(["healthy"]));
  });

  test("AC-47.1 checks of the same prerequisite that run together report once", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    const { execution } = backend(["w1"], () => answer({ commands: { dart: { found: false } } }));
    const checker = checkerOf(w, execution, () => Date.now());
    const [target] = environmentTargets(w.config).filter((one) => one.environment === "script");
    await Promise.all([checker.check(target!, { id: "w1", name: "w1", memory: undefined }), checker.check(target!, { id: "w1", name: "w1", memory: undefined })]);
    expect(w.store.events().read({ type: "environment.problemReported" })).toHaveLength(1);
    expect(w.store.environmentChecks().openProblems("repo")).toHaveLength(1);
    expect(CHECK_TIME_LIMIT_MS).toBeGreaterThan(0);
  });

  test("AC-52.1 a service's connection value met in a probe's output is not in the stored result or the report", async () => {
    const secret = "hunter2-very-secret";
    const w = await world({
      services: { db: { image: { reference: "example.com/db:1" }, ports: [5432], readiness: { command: ["true"], interval: "1s", timeout: "5s" }, values: { PASSWORD: secret } } },
      requires: { services: ["db"], commands: { dart: ">=3.0" } },
    });
    const { execution } = backend(["w1"], () => answer({ commands: { dart: { found: true, version: `error: token=${secret} rejected` } } }));
    await checkerOf(w, execution, () => Date.now()).pass();
    const stored = JSON.stringify([w.store.environmentChecks().history("repo"), w.store.environmentChecks().openProblems("repo"), w.store.events().read({})]);
    expect(stored).not.toContain(secret);
    const open = w.store.environmentChecks().openProblems("repo").map((problem) => problem.prerequisite);
    expect(open).toContain("command:dart");
  });
});

describe("the engine's message of a failed image or sandbox", () => {
  test("AC-1.2 a sandbox failure's message is stored redacted with the configured secrets and known patterns, and a missing command has none", async () => {
    const secret = "hunter2-very-secret";
    const w = await world({
      services: { db: { image: { reference: "example.com/db:1" }, ports: [5432], readiness: { command: ["true"], interval: "1s", timeout: "5s" }, values: { PASSWORD: secret } } },
      requires: { services: ["db"] },
    });
    const { execution } = backend(["w1"], () => answer({ sandbox: { ok: false, message: `cannot start sandbox: password=topsecret1 for ${secret}; weird-failure` } }));
    await checkerOf(w, execution, () => Date.now()).pass();
    const problem = w.store.environmentChecks().openProblems("repo").find((open) => open.prerequisite === "script:sandbox")!;
    expect(problem.detail).toBe("the sandbox cannot start: the engine reported an error that is not listed here; see the worker's log");
    expect(problem.engineMessage).toBe("cannot start sandbox: password=[redacted] for [redacted]; weird-failure");
    const stored = JSON.stringify([w.store.environmentChecks().history("repo"), w.store.environmentChecks().openProblems("repo")]);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain("topsecret1");

    const missing = await world({ requires: { commands: { dart: "any" } } });
    await checkerOf(missing, backend(["w1"], () => answer({ commands: { dart: { found: false } } })).execution, () => Date.now()).pass();
    expect(missing.store.environmentChecks().openProblems("repo").find((open) => open.prerequisite === "command:dart")!.engineMessage).toBeNull();
  });
});

describe("a job that is first to use an environment", () => {
  test("AC-30.1 AC-30.2 jobs wait for the one bounded check of an unchecked environment and later ones do not wait", async () => {
    const w = await world();
    let release!: (value: PreflightAnswer) => void;
    const held = new Promise<PreflightAnswer>((resolve) => { release = resolve; });
    const { execution, probed } = backend(["w1"], () => held);
    const checker = checkerOf(w, execution, () => Date.now());
    let waited = 0;
    const jobs = [checker.settled("repo", "script"), checker.settled("repo", "script")].map((job) => job.then(() => { waited += 1; }));
    await afterReactions();
    expect(waited).toBe(0);
    release(answer());
    await Promise.all(jobs);
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
    await checker.settled("repo", "script");
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
  });
});

describe("the digest a worker selects", () => {
  const withDigest = (workers: string[], selected: { id: string | null }, respond: () => PreflightAnswer) => {
    const base = backend(workers, () => respond());
    return { ...base, execution: { ...base.execution, probeImage: async () => selected.id } as ExecutionBackend };
  };

  test("AC-3.1 a digest other than the checked one is checked before the job; the record of the replaced digest stays as history", async () => {
    const w = await world();
    const selected = { id: "sha256:aaa" as string | null };
    let served = "sha256:aaa";
    const { execution, probed } = withDigest(["w1"], selected, () => answer({ imageId: served }));
    const checker = checkerOf(w, execution, () => Date.now());
    await checker.settled("repo", "script");
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
    selected.id = "sha256:bbb";
    served = "sha256:bbb";
    await checker.settled("repo", "script");
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(2);
    expect(scripts(w).map((check) => check.imageId).sort()).toEqual(["sha256:aaa", "sha256:bbb"]);
  });

  test("AC-3.2 an unchanged digest, or one the worker cannot say, triggers no further check", async () => {
    const w = await world();
    const selected = { id: "sha256:aaa" as string | null };
    const { execution, probed } = withDigest(["w1"], selected, () => answer({ imageId: "sha256:aaa" }));
    const checker = checkerOf(w, execution, () => Date.now());
    await checker.settled("repo", "script");
    await checker.settled("repo", "script");
    selected.id = null;
    await checker.settled("repo", "script");
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
  });

  test("AC-41.1 a late result for the replaced digest does not touch the replacement", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    const selected = { id: "sha256:aaa" as string | null };
    let served = "sha256:aaa";
    let dart = true;
    const { execution } = withDigest(["w1"], selected, () => answer({ imageId: served, commands: { dart: dart ? { found: true, version: "3.4.0" } : { found: false } } }));
    const checker = checkerOf(w, execution, () => Date.now());
    await checker.settled("repo", "script");
    selected.id = "sha256:bbb";
    served = "sha256:bbb";
    await checker.settled("repo", "script");
    // A result for the replaced digest arrives late and is refused.
    const stale = w.store.environmentChecks().record({ repositoryId: "repo", environment: "script", workerId: "w1", fingerprint: environmentTargets(w.config).find((t) => t.environment === "script")!.fingerprint, imageId: "sha256:aaa", startedAt: new Date().toISOString(), result: "failed", prerequisites: [{ id: "command:dart", status: "failed", detail: "dart is missing" }] });
    expect(stale.recorded).toBe(false);
    expect(w.store.environmentChecks().openProblems("repo")).toEqual([]);
    void dart;
  });
});

describe("the window of a recheck and a late pass", () => {
  test("AC-5.2 the 24 hours count from the last completed check, not from its start or from a restart", async () => {
    const w = await world();
    const { execution, probed } = backend(["w1"], () => answer());
    const target = environmentTargets(w.config).find((one) => one.environment === "script")!;
    const checks = w.store.environmentChecks();
    checks.setCurrent({ repositoryId: "repo", environment: "script", workerId: "w1", fingerprint: target.fingerprint, imageId: "" });
    // Started ten minutes before it completed.
    checks.record({ repositoryId: "repo", environment: "script", workerId: "w1", fingerprint: target.fingerprint, imageId: "sha256:aaa", startedAt: new Date(Date.now() - 600_000).toISOString(), result: "healthy", prerequisites: [{ id: "script:git", status: "passed", detail: "ok" }] });
    const done = Date.parse(checks.latest({ repositoryId: "repo", environment: "script", workerId: "w1" })!.completedAt);
    // A service restarted twenty hours later: a new checker, nothing in memory.
    let now = done + 20 * 3_600_000;
    const restarted = checkerOf(w, execution, () => now);
    now = done + RECHECK_HEALTHY_MS - 60_000;
    await restarted.pass();
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(0);
    now = done + RECHECK_HEALTHY_MS;
    await restarted.pass();
    expect(probed.filter((probe) => probe.environment === "script")).toHaveLength(1);
  });

  test("AC-41.2 a late pass from the replaced environment does not clear the replacement's failure", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    const checks = w.store.environmentChecks();
    const target = environmentTargets(w.config).find((one) => one.environment === "script")!;
    const key = { repositoryId: "repo", environment: "script" as const, workerId: "w1" };
    checks.setCurrent({ ...key, fingerprint: "replacement", imageId: "" });
    const failed = checks.record({ ...key, fingerprint: "replacement", imageId: "", startedAt: new Date().toISOString(), result: "failed", prerequisites: [{ id: "command:dart", status: "failed", detail: "the command dart is missing" }] });
    expect(failed.recorded).toBe(true);
    const late = checks.record({ ...key, fingerprint: target.fingerprint, imageId: "", startedAt: new Date().toISOString(), result: "healthy", prerequisites: [{ id: "command:dart", status: "passed", detail: "ok" }] });
    expect(late.recorded).toBe(false);
    expect(checks.openProblems("repo").map((problem) => problem.prerequisite)).toEqual(["command:dart"]);
    expect(checks.history("repo")).toHaveLength(1);
  });
});

describe("a problem of a requirement the configuration replaced", () => {
  const dartMissing = (probe: EnvironmentProbe) => answer({ commands: Object.fromEntries(probe.spec.commands.map((name) => [name, { found: false as const }])) });

  test("AC-2.1 AC-39.1 a removed requirement's problem is retired by the first conclusive check of the replacement, and its waiters let go", async () => {
    const w = await world({ requires: { commands: { dart: "any" } } });
    const { execution } = backend(["w1"], dartMissing);
    let now = Date.now();
    await checkerOf(w, execution, () => now).pass();
    const [open] = w.store.environmentChecks().openProblems("repo");
    expect(open?.prerequisite).toBe("command:dart");
    w.store.environmentChecks().wait("issue-1", open!.id);
    // The operator removes the requirement and restarts.
    const replaced = await world({});
    w.config = replaced.config;
    now += 1_000;
    await checkerOf(w, execution, () => now).pass();
    expect(w.store.environmentChecks().openProblems("repo")).toEqual([]);
    expect(w.store.environmentChecks().waiters(open!.id)).toEqual([]);
    expect(w.store.events().read({ type: "environment.problemResolved" })).toHaveLength(1);
  });

  test("AC-33.1 AC-41.1 an inconclusive replacement keeps the problem open but no longer blocks a job: only a failure of the current configuration does", async () => {
    const { blockingProblems } = await import("../../src/tasks/environment-wait");
    const w = await world({ requires: { commands: { dart: "any" } } });
    let respond: (probe: EnvironmentProbe) => PreflightAnswer = dartMissing;
    const { execution } = backend(["w1"], (probe) => { if (respond === undefined) throw new Error("no answer"); return respond(probe); });
    let now = Date.now();
    await checkerOf(w, execution, () => now).pass();
    const needs = { environment: "script" as const, services: [] };
    expect(blockingProblems(w.store, "repo", needs).map((problem) => problem.prerequisite)).toEqual(["command:dart"]);
    // The same configuration rechecked and not answered: the confirmed failure stands.
    respond = () => { throw new Error("worker did not answer"); };
    now += RETRY_PROBLEM_MS + 5_000;
    await checkerOf(w, execution, () => now).pass();
    expect(scripts(w)[0]!.result).toBe("inconclusive");
    expect(blockingProblems(w.store, "repo", needs).map((problem) => problem.prerequisite)).toEqual(["command:dart"]);
    // Another configuration, not answered either: nothing is confirmed for it, so the earlier failure does not hold the job.
    w.config = (await world({ requires: { commands: { dart: "any", npm: "any" } } })).config;
    now += RETRY_PROBLEM_MS + 5_000;
    await checkerOf(w, execution, () => now).pass();
    expect(w.store.environmentChecks().openProblems("repo").map((problem) => problem.prerequisite)).toEqual(["command:dart"]);
    expect(blockingProblems(w.store, "repo", needs)).toEqual([]);
  });
});

describe("an agent environment of several harnesses", () => {
  test("AC-7.1 AC-22.1 AC-27.1 each harness the stage's `agents` can start gets its own probe and verdict, and a job meets only the verdicts of the harnesses it may start", async () => {
    const { blockingProblems } = await import("../../src/tasks/environment-wait");
    const config = await load({
      root: { image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" } },
      agents: { first: { harness: "claude" }, second: { harness: "codex" } },
      actions: [{ id: "work", task: "agent.run", with: { agents: ["first", "second"] } }],
    });
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-checker-"));
    directories.push(directory);
    const w = { config, store: await ConveyorStore.open(path.join(directory, "db.sqlite")) };
    const harnesses: string[] = [];
    const { execution } = backend(["w1"], (probe) => { harnesses.push(probe.harness ?? "-"); return answer({ harness: probe.harness === null ? null : { startable: probe.harness !== "codex" } }); });
    await checkerOf(w, execution, () => Date.now()).pass();
    expect(harnesses.filter((name) => name !== "-").sort()).toEqual(["claude-code", "codex"]);
    const open = w.store.environmentChecks().openProblems("repo").map((problem) => problem.prerequisite).sort();
    expect(open).toEqual(["harness:codex"]);
    const agent = (names: string[]) => blockingProblems(w.store, "repo", { environment: "agent", services: [], harnesses: names }).map((problem) => problem.prerequisite);
    expect(agent(["claude-code"])).toEqual([]);
    expect(agent(["codex"])).toEqual(["harness:codex"]);
    // The next agent takes over when the first one's harness cannot run: a usable one leaves the job eligible.
    expect(agent(["codex", "claude-code"])).toEqual([]);
  });

  test("AC-7.1 AC-22.1 each harness's probe runs on the workers that have that harness: a worker with only the second harness is checked and probed for it alone", async () => {
    const config = await load({
      root: { image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" } },
      agents: { first: { harness: "claude" }, second: { harness: "codex" } },
      actions: [{ id: "work", task: "agent.run", with: { agents: ["first", "second"] } }],
    });
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-checker-"));
    directories.push(directory);
    const w = { config, store: await ConveyorStore.open(path.join(directory, "db.sqlite")) };
    const has: Record<string, string[]> = { claudeOnly: ["claude-code"], codexOnly: ["codex"] };
    const probed: string[] = [];
    const execution: ExecutionBackend = {
      ...localBackend,
      probeWorkers: (probe) => Object.keys(has).filter((id) => probe.harness === null || has[id]!.includes(probe.harness)).map((id) => ({ id, name: id, memory: { total: 8 * 1024 ** 3 } })),
      probe: async (probe, worker) => { probed.push(`${worker}:${probe.harness ?? "-"}`); return answer({ harness: probe.harness === null ? null : { startable: true } }); },
      markUnbuilt: () => undefined,
    };
    await checkerOf(w, execution, () => Date.now()).pass();
    const agents = probed.filter((entry) => !entry.endsWith(":-")).sort();
    expect(agents).toEqual(["claudeOnly:claude-code", "codexOnly:codex"]);
    const checked = w.store.environmentChecks().history("repo").filter((check) => check.environment === "agent").map((check) => check.workerId).sort();
    expect(checked).toEqual(["claudeOnly", "codexOnly"]);
  });
});
