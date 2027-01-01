import { afterEach, describe, expect, jest, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildReport } from "../../src/app/reports";
import { joinCoordinator } from "../../src/worker/client";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
import { PREPARE_JOB, scriptSpecSchema } from "../../src/worker/job-protocol";
import { load } from "../config/run-access-fixture";
import { variableArguments } from "../support/fake-container-engine";
import { fakePodman } from "../support/fake-podman";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { BRANCH, git, NOTHING, OK, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";
import { advance, until } from "../support/wait";

setDefaultTimeout(60_000);
const registry = createTaskRegistry();
const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
  setSystemTime();
});

const world = (options?: RemoteWorldOptions) => remoteWorld(cleanups, options);
const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);
const resultOf = (result: TaskResult) => {
  const { finishedAt: _at, ...output } = (result as Extract<TaskResult, { status: "pass" }>).output as ScriptContext["results"][string];
  return output;
};

describe("a step on a worker", () => {
  const passed = { passed: true, recovery: "replay-safe" as const, externalOperationId: null, summary: "ok", reason: null, artifactUrl: null, outputTail: `{"outcome":"success","summary":"ok"}` };

  for (const [name, body, expected] of [
        ["a reported failure", `cat > /dev/null; printf '{"outcome":"failure","summary":"bad","reason":"two tests failed"}'`, { ...passed, passed: false, summary: "bad", reason: "two tests failed", outputTail: `{"outcome":"failure","summary":"bad","reason":"two tests failed"}` }],
    ["a temporary failure", "cat > /dev/null; echo later >&2; exit 75", { kind: "TransientScriptError", message: "script.run apply: /scripts/job.sh exited 75 (temporary failure): later" }],
    ["a crash", "cat > /dev/null; echo broken >&2; exit 3", { kind: "ScriptFailedError", message: "script.run apply failed: process exited with code 3: broken" }],
    ["output that is not a result", "cat > /dev/null; echo hello", { kind: "InfrastructureError", message: 'script.run apply output is not JSON: JSON Parse error: Unexpected identifier "hello"' }],
  ] as const) {
  }

  test("a script of the repository, its changes and the declared files are the worker's own copies", async () => {
    const w = await world();
    await writeFile(path.join(w.scripts, "data.txt"), "declared\n");
    await writeFile(path.join(w.workspace, "uncommitted.txt"), "not committed\n");
    await writeFile(path.join(w.workspace, "tools/check.sh"), `cat > /dev/null; cat uncommitted.txt kept.txt > both.txt; ${OK}\n`);
    expect(resultOf(await w.run({ path: path.join(w.workspace, "tools/check.sh") }, { step: { readableFiles: [path.join(w.scripts, "data.txt"), path.join(w.workspace, "kept.txt")] } })).passed).toBe(true);
    expect(await readFile(path.join(w.workspace, "both.txt"), "utf8")).toBe("not committed\nkept\n");
    const [argv] = await w.runs();
    const mounts = argv!.flatMap((argument, index) => (argument === "--volume" ? [argv![index + 1]!.split(":")] : []));
    for (const [source] of mounts) expect(source).toStartWith(path.join(w.base, "worker"));
    expect(mounts.find(([, target]) => target === path.join(w.scripts, "data.txt"))?.[2]).toBe("ro");
    expect(mounts.find(([, target]) => target === "/workspace/kept.txt")?.[2]).toBe("ro");
    expect(mounts.find(([, target]) => target === "/workspace/tools/check.sh")?.[2]).toBe("ro");
  });

  test("AC-6.2: without a network policy the container has no network; with one it joins a holder of its pod on the worker", async () => {
    const networkOf = async (options: RemoteWorldOptions) => {
      const w = await world(options);
      await w.run(`cat > /dev/null; echo "\${HTTPS_PROXY:-none}" > proxy.txt; ${OK}`);
      const [argv] = await w.runs();
      const holders = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-net-")));
      for (const call of [argv!, ...holders]) expect(call).toContain(`conveyor.owner=${w.identity.workerId}`);
      // AC-6.2: the pod keeps the user namespace; the script and, with a policy, the holder are its members and name none themselves.
      const creates = (await w.podman.calls()).filter((call) => call[0] === "pod" && call[1] === "create");
      expect(creates).toHaveLength(1);
      const [create] = creates;
      expect(create).toContain("--userns=keep-id");
      expect(argv![argv!.indexOf("--user") + 1]).toBe(`${process.getuid!()}:${process.getgid!()}`);
      // The script joins exactly the holder this step started, when it has one.
      if (holders.length > 0) expect(argv![argv!.indexOf("--network") + 1]).toBe(`container:${holders[0]![holders[0]!.indexOf("--name") + 1]}`);
      const pod = create![create!.indexOf("--name") + 1]!;
      for (const call of [argv!, ...holders]) {
        expect(call[call.indexOf("--pod") + 1]).toBe(pod);
        expect(call.some((argument) => argument.startsWith("--userns"))).toBe(false);
      }
      for (const holder of holders) expect(holder[holder.indexOf("--network") + 1]).toBe("none");
      expect(await w.leftovers()).toEqual(NOTHING);
      return { network: argv![argv!.indexOf("--network") + 1], holders: holders.length, proxy: (await readFile(path.join(w.workspace, "proxy.txt"), "utf8")).trim() };
    };
    expect(await networkOf({})).toEqual({ network: "none", holders: 0, proxy: "none" });
    expect(await networkOf({ deepWorker: true, agentEgress: { httpsHosts: ["registry.example.com"] } })).toEqual({ network: expect.stringMatching(/^container:conveyor-net-/), holders: 1, proxy: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) });
  });

  test("AC-7.1 a step with sandbox: false and no image runs on the coordinator's host, with and without a worker", async () => {
    for (const noWorker of [false, true]) {
      const w = await world({ noWorker, root: { image: undefined } });
      expect(resultOf(await w.run(`cat > /dev/null; echo $$ > ${w.seen}/pid; ${OK}`, { step: { sandbox: false } })).passed).toBe(true);
      expect(Number(await readFile(`${w.seen}/pid`, "utf8"))).toBeGreaterThan(0);
      expect(w.onWorkers()).toEqual([]);
      expect(w.store.workers().activeLeases()).toEqual([]);
      expect(await w.runs()).toEqual([]);
      expect(w.executions()).toMatchObject([{ kind: "script", machine: { kind: "coordinator" }, outcome: "done" }]);
    }
  });

  test("AC-3.6 a sandboxed step without an image fails before anything starts anywhere", async () => {
    const w = await world({ root: { image: undefined } });
    const error = await failure(w.run(OK));
    expect(error.message).toContain("settings.image");
    expect(w.startedHere).toEqual([]);
    expect(w.onWorkers()).toEqual([]);
    expect(await w.runs()).toEqual([]);
    expect(w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted")).toEqual([]);
  });
});

describe("stopping", () => {
  const waiting = (w: Awaited<ReturnType<typeof world>>) => `cat > /dev/null; echo started >> ${w.seen}/starts; echo changed > changed.txt; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
  const started = (w: Awaited<ReturnType<typeof world>>) => until(() => existsSync(`${w.seen}/starts`));
  const starts = async (w: Awaited<ReturnType<typeof world>>) => (await readFile(`${w.seen}/starts`, "utf8")).split("\n").length - 1;

  const interruptedEarly = async (options: Parameters<typeof world>[0]) => {
    const w = await world(options);
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { signal: stop.signal }));
    await until(() => w.store.workers().activeLeases().length === 1);
    stop.abort();
    expect((await step).message).toContain("interrupted");
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(existsSync(`${w.seen}/starts`)).toBe(false);
    expect(await w.runs()).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  };
  test("a step interrupted before its container started never starts it", () =>
    interruptedEarly({}));
  test("a step interrupted before its container started never starts it, with a run network", () =>
    interruptedEarly({
      deepWorker: true,
      agentEgress: { httpsHosts: ["registry.example.com"] },
    }));

  test("a script that ignores the stop request is killed after the grace and its pod is still removed", async () => {
    const w = await world();
    const stop = new AbortController();
    // The trap is in place before the script says it started, and it records each stop request it receives.
    const step = failure(
      w.run(
        `trap 'echo term >> ${w.seen}/terms' TERM; cat > /dev/null; echo started >> ${w.seen}/starts; while true; do sleep 0.05; done`,
        { signal: stop.signal },
      ),
    );
    await started(w);
    // The grace the world configures is 2 s. From here the test's timers keep the time and only the test moves them.
    const GRACE_MS = 2_000;
    let ended = false;
    void step.then(() => { ended = true; });
    const forcedRemovals = async () =>
      (await w.podman.calls()).filter((call) => call[0] === "pod" && call[1] === "rm" && call.join(" ").includes("--force --time 0"));
    jest.useFakeTimers();
    try {
      stop.abort();
      // The stop request was delivered to the script, which ignored it: no forced removal exists and the step has not ended.
      await until(() => existsSync(`${w.seen}/terms`));
      await advance(GRACE_MS - 1);
      expect(ended).toBe(false);
      expect(await forcedRemovals()).toEqual([]);
      // The grace ends with this one millisecond. From here the clock is never moved again: the forced stop and its removal
      // must follow on their own, so a worker that waits twice the grace never gets there.
      jest.advanceTimersByTime(1);
    } finally {
      jest.useRealTimers();
    }
    await until(async () => (await forcedRemovals()).length > 0);
    await until(() => ended);
    expect((await step).message).toContain("interrupted");
    await until(async () => JSON.stringify(await w.leftovers()) === JSON.stringify(NOTHING));
    expect(await w.leftovers()).toEqual(NOTHING);
    // AC-2.2: the container that ignored the stop request was started with the init process.
    const initRuns = await w.runs();
    expect(initRuns.length).toBeGreaterThan(0);
    for (const argv of initRuns) expect(argv.filter((argument) => argument === "--init")).toHaveLength(1);
    const removals = (await w.podman.calls()).filter(
      (call) => call[0] === "pod" && call[1] === "rm",
    );
    expect(removals.length).toBeGreaterThan(0);
    for (const call of removals)
      expect(call.join(" ")).toContain("--force --time 0");
  });

  test("a connection lost for longer than the lease ends the container, then the step", async () => {
    const w = await world({ connection: { heartbeatMs: 400, leaseMs: 3_000 } });
    const step = failure(w.run(waiting(w)));
    await started(w);
    expect(await w.podman.pods()).toHaveLength(1);
    w.cut();
    const error = await step;
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("the run on worker pi was lost");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(w.executions()).toMatchObject([{ kind: "script", machine: { kind: "worker", name: "pi" }, outcome: "lost", finishedAt: expect.any(String) }]);
    // The retry runs it again from the same files.
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await w.run(waiting(w), { resumed: true })).passed).toBe(true);
    expect(await starts(w)).toBe(2);
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(
      (await w.podman.calls()).filter(
        (call) => call[0] === "pod" && call[1] === "create",
      ),
    ).toHaveLength(2);
  });

  test("AC-5.4 a step whose working folder holds a protected file fails and never runs here", async () => {
    const w = await world();
    const protectedFile = path.join(w.workspace, "service.log");
    await writeFile(protectedFile, "state");
    w.config.settings.logs = protectedFile;
    expect((await failure(w.run(OK))).message).toContain("its working folder holds protected files");
    expect((await failure(w.run(OK))).message).toContain("cannot run on a worker");
    expect(w.startedHere).toEqual([]);
    expect(w.onWorkers()).toEqual([]);
    const bare = await world({ noWorkspace: true });
    expect((await failure(bare.run(OK))).message).toContain("cannot run on a worker");
    expect(bare.startedHere).toEqual([]);
  });

  test("a step never starts here while an earlier attempt may still run on a worker", async () => {
    const w = await world();
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { signal: stop.signal }));
    await started(w);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    stop.abort();
    await step;
    expect(await w.run(OK, { resumed: true })).toMatchObject({ status: "pending", message: "Waiting for a worker: an earlier attempt has not ended yet on worker pi" });
    expect(await starts(w)).toBe(1);
  });

  test("a worker that crashed removes its container and folders when it starts again", async () => {
    const w = await world();
    const step = failure(w.run(waiting(w)));
    await started(w);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.worker.stop.abort();
    await w.worker.ended;
    // What a process that had no time to stop leaves behind, next to a container that is not this worker's.
    await writeFile(path.join(w.base, "podman/containers/conveyor-net-crashed"), JSON.stringify({ pid: null, owner: w.identity.workerId }));
    await writeFile(path.join(w.base, "podman/containers/conveyor-script-crashed"), JSON.stringify({ pid: null, owner: w.identity.workerId, network: "container:conveyor-net-crashed" }));
    await writeFile(path.join(w.base, "podman/containers/conveyor-script-other"), JSON.stringify({ pid: null, owner: "someone-else" }));
    await mkdir(path.join(w.base, "worker/runs/crashed"), { recursive: true });
    await w.podman.plantPod("conveyor-pod-crashed", w.identity.workerId, [
      "conveyor-script-crashed-member",
    ]);
    await w.podman.plantPod("conveyor-pod-empty", w.identity.workerId);
    await w.podman.plantPod("conveyor-pod-other", "someone-else");
    expect(await w.podman.pods()).toHaveLength(3);
    w.restore();
    await w.startWorker(w.identity);
    expect(await w.leftovers()).toEqual({ ...NOTHING, containers: ["conveyor-script-other"], pods: ["conveyor-pod-other"] });
    expect((await step).message).toContain("was lost");
  });

  test("a worker that crashed removes its leftover pods, containers and folders when it starts", async () => {
    const w = await world();
    w.worker.stop.abort();
    await w.worker.ended;
    // What an agent run leaves when its worker process dies: a pod with the harness and a holder, next to another worker's pod.
    await w.podman.plantPod("conveyor-pod-agent-crashed", w.identity.workerId, ["conveyor-agent-crashed", "conveyor-net-crashed"]);
    await w.podman.plantPod("conveyor-pod-agent-other", "someone-else", ["conveyor-agent-other"]);
    await mkdir(path.join(w.base, "worker/runs/crashed"), { recursive: true });
    expect(await w.podman.pods()).toHaveLength(2);
    await w.startWorker(w.identity);
    expect(await w.podman.pods()).toEqual(["conveyor-pod-agent-other"]);
    expect(await w.podman.containers()).toEqual(["conveyor-agent-other"]);
    expect(await w.leftovers()).toEqual({ ...NOTHING, containers: ["conveyor-agent-other"], pods: ["conveyor-pod-agent-other"] });
  });
});

describe("the pod of a script step on a worker", () => {
  type World = Awaited<ReturnType<typeof world>>;
  const EGRESS = {
    deepWorker: true,
    agentEgress: { httpsHosts: ["registry.example.com"] },
  } as const;
  const waiting = (w: World) =>
    `cat > /dev/null; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
  const flag = (call: string[], name: string) => call[call.indexOf(name) + 1];
  const podCalls = async (w: World, action: string) =>
    (await w.podman.calls()).filter(
      (call) => call[0] === "pod" && call[1] === action,
    );
  /** The step's key as the container's name carries it. */
  const keyOf = (container: string) =>
    container.slice("conveyor-script-".length, container.lastIndexOf("-"));

  test("a step with sandbox: false gets no pod", async () => {
    for (const options of [
      {},
      { agentEgress: { httpsHosts: ["registry.example.com"] } },
    ]) {
      const w = await world(options);
      const before = (await w.podman.calls()).length;
      expect(
        resultOf(await w.run(`cat > /dev/null; ${OK}`, { step: { sandbox: false } }))
          .passed,
      ).toBe(true);
      const calls = (await w.podman.calls()).slice(before);
      expect(
        calls.filter((call) => call[0] === "pod" || call.includes("--pod")),
      ).toEqual([]);
      expect(await w.runs()).toEqual([]);
    }
  });

  describe("after a failure", () => {
    const leavesNoPod = async (body: string) => {
      const w = await world();
      await w
        .run(`echo started >> ${w.seen}/starts; ${body}`)
        .catch(() => undefined);
      expect(await w.leftovers()).toEqual(NOTHING);
      const [created] = await podCalls(w, "create");
      expect(
        (await podCalls(w, "rm")).some(
          (call) => call.at(-1) === flag(created!, "--name"),
        ),
      ).toBe(true);
    };

    test("a pod the engine fails to remove once is removed on the second try", async () => {
      const w = await world();
      await w.podman.failing("pod rm", {
        code: 2,
        message: "pod is in use",
        times: 1,
      });
      expect(resultOf(await w.run(`cat > /dev/null; ${OK}`)).passed).toBe(true);
      expect(await w.leftovers()).toEqual(NOTHING);
      expect((await podCalls(w, "rm")).length).toBeGreaterThanOrEqual(2);
    });
  });
});

describe("refusing", () => {

  test("AC-5.3 without a worker the step waits, although the coordinator has a container runtime, without a deadline, names what is missing and looks again when a worker comes", async () => {
    const w = await world({ noWorker: true });
    expect(await w.run(OK)).toEqual({ status: "pending", message: "Waiting for a worker: no worker is connected", unlimited: true, after: 60_000, waitFor: { topics: ["workers"], kind: "default" } });
    expect(await w.runs()).toEqual([]);
    expect(w.startedHere).toEqual([]);
  });

  test("AC-6.3 a public repository waits for a worker with publicRepositories and reaches no other", async () => {
    const ordinary = await world({ connection: { machines: { pi: { publicRepositories: false } }, visibility: () => "public" } });
    expect(await ordinary.run(OK)).toMatchObject({ status: "pending", message: expect.stringContaining("Waiting for a worker: no worker for the public repository repo") });
    expect(ordinary.onWorkers()).toEqual([]);
    expect(await ordinary.cached()).toEqual([]);
    const allowed = await world({ connection: { machines: { pi: { publicRepositories: true } }, visibility: () => "public" } });
    expect(resultOf(await allowed.run(OK)).passed).toBe(true);
    expect(allowed.onWorkers()).toHaveLength(1);
  });

  test("a script Git ignores is named, as it never leaves this host", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "ignored.sh"), OK);
    expect((await failure(w.run({ path: path.join(w.workspace, "ignored.sh") }))).message).toContain("ignored.sh did not come with the code");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("more output than allowed ends the step", async () => {
    const w = await world();
    const error = await failure(w.run("cat > /dev/null; yes | head -c 70000000; sleep 60"));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error).not.toBeInstanceOf(TransientScriptError);
    expect(error.message).toContain("more than 67108864 bytes of output");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a description with a path outside the working folder, or an option for an image, is not accepted", () => {
    const spec = { job: "a", key: "a", image: { reference: "example.com/app:1", pull: "missing" }, interpreter: [], script: { inside: "check.sh" }, files: [], environment: {}, httpsHosts: null, cache: null, resources: {}, graceMs: 1 };
    expect(scriptSpecSchema.safeParse(spec).success).toBe(true);
    expect(scriptSpecSchema.safeParse({ ...spec, script: { name: "x", bytes: 1, executable: false }, files: [{ target: "/x", bytes: 1, executable: true }] }).success).toBe(true);
    for (const change of [
      { script: { inside: "../secret" } }, { script: { inside: "/etc/passwd" } }, { script: { inside: "a/../../b" } }, { script: { name: "../x", bytes: 1, executable: false } }, { script: { name: "..", bytes: 1, executable: false } },
      { image: { reference: "--privileged", pull: "missing" } }, { files: [{ target: "relative", bytes: 1, executable: false }] }, { cache: { volume: "/etc", target: "/cache" } }, { key: "a b" }, { mounts: ["/etc"] },
    ]) expect(scriptSpecSchema.safeParse({ ...spec, ...change }).success).toBe(false);
  });
});

describe("what the running steps hold of a worker", () => {
  const waiting = (w: Awaited<ReturnType<typeof world>>) => `cat > /dev/null; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
  const started = (w: Awaited<ReturnType<typeof world>>) => until(() => existsSync(`${w.seen}/starts`));
  const holding = async (resources: Record<string, unknown>) => {
    const w = await world();
    const step = w.run(waiting(w), { settings: { resources } });
    await started(w);
    return { w, step };
  };

  test("a step waits for the CPUs a running step holds", async () => {
    const { w, step } = await holding({ cpus: 3 });
    expect(await w.run(OK, { key: "key-2", settings: { resources: { cpus: 2 } } })).toMatchObject({ status: "pending", message: "Waiting for a worker: no worker gives a job 2 CPUs" });
    expect(await w.runs()).toHaveLength(1);
    await writeFile(`${w.seen}/go`, "");
    await step;
  });
});

describe("an image without a build for the worker's architecture", () => {
  const app = { image: { reference: "example.com/app:1", pull: "always" } };
  const pulls = async (w: Awaited<ReturnType<typeof world>>, reference = "example.com/app:1") => (await w.podman.calls()).filter((call) => call[0] === "pull" && call.at(-1) === reference);
  const missing = "choosing an image from manifest list docker://example.com/app:1: no image found in image index for architecture arm64, variant v8, OS linux";

  for (const message of ["initializing source docker://example.com/app:1: unauthorized: authentication required", "dial tcp: lookup example.com: no such host"]) {
  }
});

describe("where a step ran, as it is recorded", () => {
  const pi = (w: Awaited<ReturnType<typeof world>>) => ({ kind: "worker" as const, workerId: w.identity.workerId, name: "pi" });

  test("a step on a worker names its stage, step, worker, times and outcome, also when the script reports failure", async () => {
    const w = await world();
    expect(resultOf(await w.run(OK)).passed).toBe(true);
    expect(resultOf(await w.run(`cat > /dev/null; printf '{"outcome":"failure","summary":"bad"}'`)).passed).toBe(false);
    const [reported, ok] = w.executions();
    expect(ok).toEqual({
      id: expect.any(String), itemId: "i1", stageId: "implementation", stepId: "check", kind: "script", runId: null,
      machine: pi(w), startedAt: expect.any(String), finishedAt: expect.any(String), outcome: "done", reusedFrom: null,
    });
    expect(Date.parse(ok!.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(ok!.startedAt));
    expect(reported).toMatchObject({ outcome: "done", machine: pi(w) });
  });

  test("a step with sandbox: false is on the coordinator, with a worker connected and without one", async () => {
    for (const noWorker of [false, true]) {
      const w = await world({ noWorker });
      expect(resultOf(await w.run(OK, { step: { sandbox: false } })).passed).toBe(true);
      expect(w.executions()).toMatchObject([{ kind: "script", stageId: "implementation", stepId: "check", machine: { kind: "coordinator" }, outcome: "done" }]);
      expect(w.executions()[0]).not.toHaveProperty("machine.workerId");
    }
  });

  test("a step that waits for a worker leaves no record", async () => {
    const w = await world({ noWorker: true });
    expect(await w.run(OK)).toMatchObject({ status: "pending" });
    expect(w.executions()).toEqual([]);
  });
});

describe("what the Reports machines show of real steps", () => {
  /** The item of the world's steps, stored so the report counts its steps. */
  const withItem = (w: Awaited<ReturnType<typeof world>>) => {
    w.store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: "/f", configHash: "h" });
    w.store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title: "Item", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    return () => buildReport({ store: w.store, config: w.config, period: "7d", repository: null, now: new Date() }).byMachine;
  };

  test("AC-4.3 a step lost with its worker is a lost step of that worker, not a failed one", async () => {
    const w = await world({ connection: { heartbeatMs: 400, leaseMs: 3_000 } });
    const machines = withItem(w);
    const waitingStep = `cat > /dev/null; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
    const step = failure(w.run(waitingStep));
    await until(() => existsSync(`${w.seen}/starts`));
    w.cut();
    await step;
    expect(machines()).toMatchObject([{ kind: "worker", name: "pi", steps: 1, lostShare: 1, failedShare: 0 }]);
  });

  test("AC-5.5 a step that no worker could take is not a step that ran", async () => {
    const w = await world({ noWorker: true });
    const machines = withItem(w);
    expect(await w.run(OK)).toMatchObject({ status: "pending" });
    expect(machines()).toEqual([]);
  });
});

describe("a step on a worker whose container reached its process limit", () => {
  const ended = (w: Awaited<ReturnType<typeof world>>, body: string) => w.run(body).then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message.replaceAll(w.base, "") }));
});

describe("a step on a worker that reuses its result", () => {
  const REUSE = { reuse: "unchanged-inputs" };
  const image = (reference: string, pull?: "missing" | "always") => ({ image: { reference, ...(pull ? { pull } : {}) } });
  const grants = (w: Awaited<ReturnType<typeof world>>) => w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted").length;
  const OLD = { name: "example.com/app:1", Id: "sha256:aaa", Size: 1 };

  test("AC-13.2 the same image is reused: nothing is launched and no lease is taken", async () => {
    const w = await world();
    const first = resultOf(await w.run(OK, { step: REUSE }));
    expect(grants(w)).toBe(1);
    const second = resultOf(await w.run(OK, { step: REUSE }));
    expect(await w.runs()).toHaveLength(1);
    expect(grants(w)).toBe(1);
    expect(second).toEqual(first);
    expect(second.passed).toBe(true);
    expect(w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "step.reused")).toHaveLength(1);
  });

  test("AC-15.3 a changed resource limit runs the step again", async () => {
    const w = await world();
    await w.run(OK, { step: REUSE, settings: { resources: { memory: "512MiB" } } });
    await w.run(OK, { step: REUSE, settings: { resources: { memory: "512MiB" } } });
    expect(await w.runs()).toHaveLength(1);
    await w.run(OK, { step: REUSE, settings: { resources: { memory: "1GiB" } } });
    expect(await w.runs()).toHaveLength(2);
  });
});

describe("a step on a worker whose container's command wrapper never ended", () => {
  test("AC-1.1: a silent exit 1 is a missing /bin/sh and any other failure stays the script's own, through the worker's end message", async () => {
    const silent = await world();
    const missing = await silent.run("cat > /dev/null; exit 1").then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message }));
    expect(JSON.stringify(missing)).toContain("has no shell (/bin/sh)");
    const loud = await world();
    const own = await loud.run("cat > /dev/null; echo broken >&2; exit 1").then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message }));
    expect(JSON.stringify(own)).not.toContain("has no shell");
  });
});

describe("a step on a worker whose container was killed for memory", () => {
  const FAILED = `cat > /dev/null; printf '{"outcome":"failure","summary":"bad","reason":"two tests failed"}'`;
  const CRASH = "cat > /dev/null; echo broken >&2; exit 3";
  const STOPPED = { status: "fail", route: { stop: "needs-intervention" } };
  const killed = async (options: RemoteWorldOptions = { root: { resources: { memory: "64MiB" } } }, kills: Parameters<Awaited<ReturnType<typeof world>>["podman"]["killsForMemory"]>[0] = {}) => {
    const w = await world(options);
    await w.podman.killsForMemory(kills);
    return w;
  };
  const warnings = (w: Awaited<ReturnType<typeof world>>) => w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "step.memoryKilled");
  const ended = (w: Awaited<ReturnType<typeof world>>, body: string) => w.run(body).then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message.replaceAll(w.base, "") }));

  test("AC-2.1, AC-3.1: the reason says that a process was killed because memory ran out, gives the limit and the peak and says which setting to raise, for a crash and a reported failure", async () => {
    for (const body of [CRASH, FAILED]) {
      const w = await killed();
      const outcome = await w.run(body) as { message: string };
      expect(outcome).toMatchObject(STOPPED);
      const { message } = outcome;
      expect(message).toContain("a process was killed because memory ran out");
      expect(message).toContain("limit 64MiB");
      expect(message).toContain("peak 60MiB");
      expect(message).toContain("settings.resources.memory");
      expect(message).not.toMatch(/container ran out of memory/i);
      expect(warnings(w)).toHaveLength(1);
      expect(message).not.toMatch(/process exited with code 3/);
      expect(message).not.toMatch(/uncommitted changes/);
    }
  });

  test("AC-1.1, AC-8.1: a script that reports success still passes, with its result unchanged, and the gate passes", async () => {
    const w = await killed();
    const outcome = await w.run(`cat > /dev/null; ${OK}`);
    expect(JSON.stringify(outcome)).not.toMatch(/memory/i);
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(outcome).toMatchObject({ status: "pass", output: { passed: true, outputTail: `{"outcome":"success","summary":"ok"}` } });
    const gate = await runTask(registry.require("script.succeeded"), { config: { run: "check" }, context: { script: { results: { check: (outcome as { output: unknown }).output } } } as never, deps: {} as never, instance: { id: "gate", stage: "implementation", idempotencyKey: "k", resumed: false } });
    expect(gate).toMatchObject({ status: "pass" });
  });

  test("AC-1.1, AC-12.2: a success after one kill or after three leaves one warning of the step with the limit and the recorded peak, read after the container ended, and the execution stays done", async () => {
    const one = await killed();
    await one.run(`cat > /dev/null; ${OK}`);
    expect(warnings(one).map(({ payload }) => payload)).toMatchObject([{ kind: "script", memory: 64 * 1024 ** 2, peak: 60 * 1024 ** 2 }]);
    const w = await killed({ root: { resources: { memory: "64MiB" } } }, { count: 3 });
    await w.run(`cat > /dev/null; ${OK}`);
    const events = warnings(w);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ kind: "script", stage: "implementation", memory: 64 * 1024 ** 2, peak: 60 * 1024 ** 2 });
    const [execution] = w.executions();
    expect(events[0]?.payload).toMatchObject({ executionId: execution?.id });
    expect(execution?.outcome).toBe("done");
  });
});
