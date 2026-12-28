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
  test("AC-5.1 a success with output and changes ends on the worker and starts nothing on the coordinator", async () => {
    const body = `cat > request.json; echo "note $CONVEYOR_STAGE_ID $GREETING" >&2; echo new > added.txt; rm kept.txt; test -w "$HOME" && test -w "$TMPDIR" && ${OK}`;
    const w = await world({ root: { environment: { GREETING: "hi" } } });
    const end = await w.run(body).then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message.replaceAll(w.base, "") }));
    expect(end).toEqual(passed as typeof end);
    const leases = w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted").length;
    expect(leases).toBe(1);
    expect(w.onWorkers()).toHaveLength(1);
    expect(w.startedHere).toEqual([]);
    expect(git(w.workspace, "status", "--porcelain")).toBe("D kept.txt\n?? added.txt\n?? request.json");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  for (const [name, body, expected] of [
        ["a reported failure", `cat > /dev/null; printf '{"outcome":"failure","summary":"bad","reason":"two tests failed"}'`, { ...passed, passed: false, summary: "bad", reason: "two tests failed", outputTail: `{"outcome":"failure","summary":"bad","reason":"two tests failed"}` }],
    ["a temporary failure", "cat > /dev/null; echo later >&2; exit 75", { kind: "TransientScriptError", message: "script.run apply: /scripts/job.sh exited 75 (temporary failure): later" }],
    ["a crash", "cat > /dev/null; echo broken >&2; exit 3", { kind: "ScriptFailedError", message: "script.run apply failed: process exited with code 3: broken" }],
    ["output that is not a result", "cat > /dev/null; echo hello", { kind: "InfrastructureError", message: 'script.run apply output is not JSON: JSON Parse error: Unexpected identifier "hello"' }],
  ] as const) {
    test(`AC-5.1 ${name} ends on the worker and starts nothing on the coordinator`, async () => {
      const w = await world({ root: { environment: { GREETING: "hi" } } });
      const end = await w.run(body).then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message.replaceAll(w.base, "") }));
      expect(end).toEqual(expected as typeof end);
      const leases = w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted").length;
      expect(leases).toBe(1);
      expect(w.onWorkers()).toHaveLength(1);
      expect(w.startedHere).toEqual([]);
      expect(git(w.workspace, "status", "--porcelain")).toBe(body.includes("request.json") ? "D kept.txt\n?? added.txt\n?? request.json" : "");
      expect(await w.leftovers()).toEqual(NOTHING);
    });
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

  test("AC-2.1: a script step's container starts with the init process before the image, beside the pod and network options", async () => {
    const w = await world({});
    await w.run(`cat > /dev/null; ${OK}`);
    const [argv] = await w.runs();
    expect(argv!.filter((argument) => argument === "--init")).toHaveLength(1);
    for (const kept of ["--rm", "--pod", "--network"]) expect(argv).toContain(kept);
    expect(argv!.indexOf("--init")).toBeLessThan(argv!.indexOf("--env-file"));
    expect(argv!.indexOf("--init")).toBeLessThan(argv!.indexOf("--name"));
  });

  test("AC-6.2: a script step without services runs in a pod that has the user namespace, and its container names none", async () => {
    const w = await world({});
    expect(resultOf(await w.run(`cat > /dev/null; ${OK}`)).passed).toBe(true);
    const creates = (await w.podman.calls()).filter((call) => call[0] === "pod" && call[1] === "create");
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain("--userns=keep-id");
    const [argv] = await w.runs();
    expect(argv![argv!.indexOf("--pod") + 1]).toBe(creates[0]![creates[0]!.indexOf("--name") + 1]!);
    expect(argv![argv!.indexOf("--user") + 1]).toBe(`${process.getuid!()}:${process.getgid!()}`);
    expect(argv!.some((argument) => argument.startsWith("--userns"))).toBe(false);
  });

  test("AC-2.2: a crashed script step is still an InfrastructureError, its container started with the init process and nothing is left", async () => {
    const w = await world({});
    const end = await w.run("cat > /dev/null; echo broken >&2; exit 3").then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message.replaceAll(w.base, "") }));
    expect(end).toEqual({ kind: "ScriptFailedError", message: "script.run apply failed: process exited with code 3: broken" } as typeof end);
    const runs = await w.runs();
    expect(runs.length).toBeGreaterThan(0);
    for (const argv of runs) expect(argv.filter((argument) => argument === "--init")).toHaveLength(1);
    expect(await w.leftovers()).toEqual(NOTHING);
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

  test("AC-5.1: neither the coordinator's PATH nor the worker's reaches the container (#992)", async () => {
    const sentinel = "/sentinel-992/host-bin";
    const streams: { label: string; bytes: Promise<Buffer> }[] = [];
    const w = await world({ onStream: (label, bytes) => streams.push({ label, bytes }) });
    process.env.PATH = `${sentinel}:${process.env.PATH}`;
    expect(resultOf(await w.run(`cat > /dev/null; ${OK}`)).passed).toBe(true);
    const line = (await streams.find(({ label }) => label === PREPARE_JOB)!.bytes).toString("latin1").split("\n")[0]!;
    expect(line).not.toContain(sentinel);
    expect(scriptSpecSchema.parse(JSON.parse(line)).environment).not.toHaveProperty("PATH");
    const [argv] = await w.runs();
    const environment = (await w.podman.environments())[argv![argv!.indexOf("--name") + 1]!]!;
    expect(environment).toMatchObject({ CONVEYOR_ITEM_ID: "i1", HOME: expect.any(String) });
    expect(environment).not.toHaveProperty("PATH");
    expect(JSON.stringify([argv, environment])).not.toContain(sentinel);
    expect(variableArguments(argv!)).toEqual([]);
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

  test("an interrupted step leaves nothing on the worker, and its changes do not come back", async () => {
    const w = await world();
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { signal: stop.signal }));
    await started(w);
    expect(await w.podman.pods()).toHaveLength(1);
    stop.abort();
    const error = await step;
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("interrupted");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });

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

  test("a short connection loss neither fails the step nor repeats it, and no output is lost", async () => {
    const w = await world();
    const step = w.run(`cat > /dev/null; echo started >> ${w.seen}/starts; printf '{"outcome":"success",'; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; printf '"summary":"whole"}'; echo changed > changed.txt`);
    await started(w);
    for (let round = 0; round < 3; round += 1) {
      w.cut();
      await until(() => w.presence(w.identity.workerId) === "lost");
      // The script ends while nobody is connected.
      if (round === 2) await writeFile(`${w.seen}/go`, "");
      w.restore();
      await until(() => w.presence(w.identity.workerId) === "connected");
    }
    expect(resultOf(await step).summary).toBe("whole");
    expect(await starts(w)).toBe(1);
    expect(await readFile(path.join(w.workspace, "changed.txt"), "utf8")).toBe("changed\n");
    expect(await w.leftovers()).toEqual(NOTHING);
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

  test("a step that is not replay-safe is asked what happened before it runs again, and only after the first run ended", async () => {
    const w = await world();
    // The external change is the line in `starts`; `observe` reads it.
    const body = `if grep -q '"phase":"observe"'; then if [ -e ${w.seen}/starts ]; then printf '{"state":"already-applied","operationId":"op-1","result":{"outcome":"success","summary":"was applied"}}'; else printf '{"state":"not-applied"}'; fi; exit; fi; echo applied >> ${w.seen}/starts; sleep 60`;
    const stop = new AbortController();
    const step = failure(w.run(body, { recovery: "reconcile", signal: stop.signal }));
    await started(w);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    // Interrupted while the worker is away: its container may still run, so nothing else starts.
    stop.abort();
    expect(await step).toBeInstanceOf(InfrastructureError);
    expect(await w.run(body, { recovery: "reconcile", resumed: true })).toMatchObject({ status: "pending", message: "Waiting for a worker: an earlier attempt has not ended yet on worker pi" });
    w.restore();
    await until(() => w.store.workers().activeLeases().length === 0);
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect(resultOf(await w.run(body, { recovery: "reconcile", resumed: true }))).toMatchObject({ summary: "was applied", externalOperationId: "op-1" });
    expect(await starts(w)).toBe(1);
    expect(await w.leftovers()).toEqual(NOTHING);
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

  test("a coordinator that stops ends the step on the worker first", async () => {
    const w = await world();
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { signal: stop.signal }));
    await started(w);
    stop.abort();
    await step;
    await w.restartCoordinator();
    await until(() => w.presence(w.identity.workerId) === "connected");
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await w.run(waiting(w), { resumed: true })).passed).toBe(true);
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

  test("the container runs in a pod named after the run", async () => {
    const w = await world();
    const step = w.run(waiting(w));
    await until(() => existsSync(`${w.seen}/starts`));
    const [pod] = await w.podman.pods();
    expect(await w.podman.pods()).toHaveLength(1);
    const [run] = await w.runs();
    const container = flag(run!, "--name")!;
    expect(pod).toStartWith(`conveyor-pod-${keyOf(container)}-`);
    expect(
      (await podCalls(w, "create")).map((call) => flag(call, "--name")),
    ).toEqual([pod]);
    expect(flag(run!, "--pod")).toBe(pod);
    expect(await w.podman.members(pod!)).toEqual([container]);
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await step).passed).toBe(true);
  });

  test("each run has its own pod, labelled with the worker, and a retry of the same step collides with nothing", async () => {
    const w = await world();
    expect(resultOf(await w.run(`cat > /dev/null; ${OK}`)).passed).toBe(true);
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(
      resultOf(await w.run(`cat > /dev/null; ${OK}`, { resumed: true })).passed,
    ).toBe(true);
    expect(await w.leftovers()).toEqual(NOTHING);
    const created = await podCalls(w, "create");
    expect(created).toHaveLength(2);
    const names = created.map((call) => flag(call, "--name")!);
    expect(new Set(names).size).toBe(2);
    for (const call of created) {
      expect(call).toContain(`conveyor.owner=${w.identity.workerId}`);
      expect(flag(call, "--name")).toStartWith(
        `conveyor-pod-${keyOf(flag((await w.runs())[0]!, "--name")!)}-`,
      );
    }
  });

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

  test("a pod the engine refuses ends the step as a setup failure, without a plain container, and leaves nothing", async () => {
    const w = await world(EGRESS);
    await w.podman.failing("pod create", {
      code: 125,
      message: "cannot create the pod",
    });
    const error = await failure(w.run(`cat > /dev/null; ${OK}`));
    expect(error.message).toContain("pod conveyor-pod-");
    expect(await w.runs()).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("the pod brings no network of its own: the container has none, or the holder's", async () => {
    for (const options of [{}, EGRESS] as RemoteWorldOptions[]) {
      const w = await world(options);
      const step = w.run(
        `cat > /dev/null; echo "\${HTTPS_PROXY:-none}" > proxy.txt; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`,
      );
      await until(() => existsSync(`${w.seen}/starts`));
      const holders = (await w.podman.containers()).filter((name) =>
        name.startsWith("conveyor-net-"),
      );
      await writeFile(`${w.seen}/go`, "");
      await step;
      const calls = (await w.podman.calls()).filter(
        (call) =>
          call[0] === "run" || (call[0] === "pod" && call[1] === "create"),
      );
      for (const call of calls) {
        for (const value of call.flatMap((argument, index) =>
          ["--network", "--net"].includes(argument) ? [call[index + 1]!] : [],
        ))
          expect(value).toMatch(/^(none|container:conveyor-net-[0-9a-f]+)$/);
        for (const forbidden of [
          "--publish",
          "-p",
          "--add-host",
          "--dns",
          "host",
          "bridge",
          "slirp4netns",
          "pasta",
        ])
          expect(call).not.toContain(forbidden);
      }
      const holder = calls.find(
        (call) =>
          call.some((argument) => argument.startsWith("conveyor-net-")) &&
          !call.some((argument) => argument.startsWith("conveyor-script-")),
      );
      const [run] = await w.runs();
      if (options.agentEgress) {
        expect(flag(holder!, "--network")).toBe("none");
        expect(flag(run!, "--network")).toBe(`container:${holders[0]}`);
        expect(
          (await readFile(path.join(w.workspace, "proxy.txt"), "utf8")).trim(),
        ).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      } else {
        expect(holders).toEqual([]);
        expect(flag(run!, "--network")).toBe("none");
        expect(
          (await readFile(path.join(w.workspace, "proxy.txt"), "utf8")).trim(),
        ).toBe("none");
      }
    }
  });

  test("after the step exits 0 the pod is gone, and it was removed explicitly", async () => {
    const w = await world();
    const step = w.run(waiting(w));
    await until(() => existsSync(`${w.seen}/starts`));
    const [pod] = await w.podman.pods();
    expect(await w.podman.pods()).toHaveLength(1);
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await step).passed).toBe(true);
    expect(await w.leftovers()).toEqual({
      containers: [],
      pods: [],
      folders: [],
      leases: 0,
    });
    expect((await podCalls(w, "rm")).some((call) => call.at(-1) === pod)).toBe(
      true,
    );
  });

  test("the pod is removed before the holder, which the engine will not remove while a container uses it", async () => {
    const w = await world(EGRESS);
    expect(resultOf(await w.run(`cat > /dev/null; ${OK}`)).passed).toBe(true);
    expect(await w.leftovers()).toEqual(NOTHING);
    const calls = (await w.podman.calls()).map((call) => call.join(" "));
    const started = (await w.podman.calls()).find(
      (call) =>
        call[0] === "run" &&
        call.some((argument) => argument.startsWith("conveyor-net-")) &&
        !call.some((argument) => argument.startsWith("conveyor-script-")),
    )!;
    const holder = flag(started, "--name")!;
    const podRemoval = calls.findIndex((call) => call.startsWith("pod rm"));
    const holderRemoval = calls.findIndex(
      (call) => call.startsWith("rm ") && call.endsWith(holder),
    );
    expect(podRemoval).toBeGreaterThan(-1);
    expect(holderRemoval).toBeGreaterThan(podRemoval);
  });

  test("a pod that is already gone is not an error", async () => {
    const w = await world();
    expect(resultOf(await w.run(`cat > /dev/null; ${OK}`)).passed).toBe(true);
    expect(await w.leftovers()).toEqual(NOTHING);
    // The worker closes the prepared run after the exit and again when the job stops.
    expect((await podCalls(w, "rm")).length).toBeGreaterThanOrEqual(2);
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
    test("a reported failure leaves no pod", () =>
      leavesNoPod(
        `cat > /dev/null; printf '{"outcome":"failure","summary":"bad","reason":"two tests failed"}'`,
      ));
    test("a crash leaves no pod", () =>
      leavesNoPod("cat > /dev/null; echo broken >&2; exit 3"));
    test("a temporary failure leaves no pod", () =>
      leavesNoPod("cat > /dev/null; exit 75"));
    test("output that is not a result leaves no pod", () =>
      leavesNoPod("cat > /dev/null; echo hello"));
    test("more output than allowed leaves no pod", () =>
      leavesNoPod("cat > /dev/null; yes | head -c 70000000; sleep 60"));

    test("a container that cannot start leaves no pod, holder or folder", async () => {
      const missing = await world();
      await failure(
        missing.run(
          { path: path.join(missing.scripts, "missing.sh") },
          { step: { interpreter: [] } },
        ),
      );
      expect(missing.executions()).toMatchObject([{ outcome: "failed" }]);
      expect(await missing.leftovers()).toEqual(NOTHING);
      const refused = await world(EGRESS);
      await refused.podman.failing("run --pod", {
        code: 125,
        message: "image not known",
      });
      await failure(refused.run(`cat > /dev/null; ${OK}`));
      expect(refused.executions()).toMatchObject([{ outcome: "failed" }]);
      expect(await refused.leftovers()).toEqual(NOTHING);
    });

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

    test("a pod the engine cannot remove is not hidden", async () => {
      const w = await world(EGRESS);
      await w.podman.failing("pod rm", { code: 2, message: "pod is in use" });
      const error = await failure(w.run(`cat > /dev/null; ${OK}`));
      expect(error.message).toContain("pod conveyor-pod-");
      expect(error.message).toContain("could not be removed");
      const left = await w.leftovers();
      expect(left.pods).toHaveLength(1);
      // The holder and the lease stay while the pod remains: the worker does not report the run as clean.
      expect(left.containers.some((name) => name.startsWith("conveyor-net-"))).toBe(true);
      expect(left.leases).toBe(1);
      await w.podman.healthy();
    });
  });
});

describe("refusing", () => {
  test("a step that cannot leave this host says why and is never started, here or there", async () => {
    const host = process.env.HOME!;
    for (const [options, settings, step, reason] of [
      [{}, { writableRoots: [host] }, {}, "settings.writableRoots names paths of this host"],
      [{}, { toolchainPaths: ["/opt/tool"] }, {}, "settings.toolchainPaths names paths of this host (/opt/tool)"],
      [{ noWorkspace: true }, {}, {}, "the item has no worktree"],
    ] as const) {
      const w = await world(options as RemoteWorldOptions);
      const error = await failure(w.run(OK, { settings, step }));
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error.message).toContain("cannot run on a worker");
      expect(error.message).toContain(reason);
      expect(await w.runs()).toEqual([]);
      expect(w.startedHere).toEqual([]);
    }
  });

  test("AC-5.3 without a worker the step waits, although the coordinator has a container runtime, without a deadline, names what is missing and looks again when a worker comes", async () => {
    const w = await world({ noWorker: true });
    expect(await w.run(OK)).toEqual({ status: "pending", message: "Waiting for a worker: no worker is connected", unlimited: true, after: 60_000, waitFor: { topics: ["workers"], kind: "default" } });
    expect(await w.runs()).toEqual([]);
    expect(w.startedHere).toEqual([]);
  });

  test("AC-5.4 a private repository's run goes to a connected worker the configuration does not name", async () => {
    const w = await world({ connection: { machines: {} } });
    expect(resultOf(await w.run(OK)).passed).toBe(true);
    expect(w.onWorkers()).toHaveLength(1);
    expect(await w.cached()).toHaveLength(1);
  });

  test("AC-5.5 a worker without an entry keeps the caches of the configured repositories when it connects again", async () => {
    const w = await world({ connection: { machines: {} } });
    expect(resultOf(await w.run(OK)).passed).toBe(true);
    const cached = await w.cached();
    expect(cached).toHaveLength(1);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    // A run on the connection that came back is handled after anything the worker did when it connected.
    expect(resultOf(await w.run(OK)).passed).toBe(true);
    expect(await w.cached()).toEqual(cached);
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

  test("the step's container gets the memory and CPUs it asks for on a worker, and a worker that has less is not chosen", async () => {
    const w = await world();
    const settings = { resources: { memory: "2GiB", cpus: 1.5 } };
    expect(resultOf(await w.run(OK, { settings })).passed).toBe(true);
    const limits = (await w.runs()).map((call) => ["--memory", "--memory-swap", "--cpus"].map((flag) => call[call.indexOf(flag) + 1]));
    expect(limits).toEqual([["2147483648b", "2147483648b", "1.5"]]);
    expect(await w.run(OK, { settings: { resources: { memory: "9GiB" } } })).toMatchObject({ message: "Waiting for a worker: no worker gives a job 9216 MiB of memory" });
  });

  test("a file that is too large takes no place on the worker", async () => {
    const w = await world();
    const large = path.join(w.scripts, "large.bin");
    await writeFile(large, "");
    await truncate(large, 64 * 1024 * 1024 + 1);
    expect((await failure(w.run(OK, { step: { readableFiles: [large] } }))).message).toContain("large.bin is larger than");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(resultOf(await w.run(OK))).toMatchObject({ passed: true });
  });

  test("a script without an interpreter and a declared program stay executable, and another file does not become it", async () => {
    const w = await world();
    const [script, program, data] = ["run.sh", "program.sh", "data.txt"].map((name) => path.join(w.scripts, name)) as [string, string, string];
    await writeFile(script, `#!/bin/sh\ncat > /dev/null; test -x ${program} && ! test -x ${data} && ${OK}\n`);
    await Promise.all([writeFile(program, "#!/bin/sh\n"), writeFile(data, "data\n")]);
    await Promise.all([chmod(script, 0o755), chmod(program, 0o755)]);
    expect(resultOf(await w.run({ path: script }, { step: { interpreter: [], readableFiles: [program, data] } }))).toMatchObject({ passed: true, summary: "ok" });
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

  test("a step waits for the memory a running step holds, and runs once it is free", async () => {
    const { w, step } = await holding({ memory: "6GiB" });
    const asked = { key: "key-2", settings: { resources: { memory: "4GiB" } } };
    expect(await w.run(OK, asked)).toEqual({ status: "pending", message: expect.stringContaining("Waiting for a worker: no worker gives a job 4096 MiB of memory"), unlimited: true, after: 60_000, waitFor: { topics: ["workers"], kind: "default" } });
    expect(await w.runs()).toHaveLength(1);
    expect(w.startedHere).toEqual([]);
    expect(w.executions()).toHaveLength(1);
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await step).passed).toBe(true);
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(resultOf(await w.run(OK, asked)).passed).toBe(true);
  });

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

  test("the step waits, and the next one is not given to the worker, with no second pull", async () => {
    const w = await world();
    await w.podman.failing("pull", { message: missing });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await w.run(OK, { settings: app })).toMatchObject({ status: "pending", message: expect.stringMatching(/^Waiting for a worker: .*example\.com\/app:1/) });
    }
    expect(await pulls(w)).toHaveLength(1);
    expect(await w.runs()).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("it lasts until the worker connects again and covers only that image", async () => {
    const w = await world();
    await w.podman.failing("pull example.com/app:1", { message: missing });
    expect(await w.run(OK, { settings: app })).toMatchObject({ status: "pending" });
    expect(resultOf(await w.run(OK, { settings: { image: { reference: "example.com/other:1", pull: "always" } } })).passed).toBe(true);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect(await w.run(OK, { settings: app })).toMatchObject({ status: "pending" });
    expect(await pulls(w)).toHaveLength(2);
  });

  for (const message of ["initializing source docker://example.com/app:1: unauthorized: authentication required", "dial tcp: lookup example.com: no such host"]) {
    test(`a pull that failed with "${message}" does not mark the worker`, async () => {
      const w = await world();
      await w.podman.failing("pull", { message });
      const outcomes = [await w.run(OK, { settings: app }).catch((error: Error) => error), await w.run(OK, { settings: app }).catch((error: Error) => error)];
      for (const outcome of outcomes) expect(outcome instanceof Error ? outcome.message : JSON.stringify(outcome)).toContain(message);
      expect(outcomes[0]).not.toMatchObject({ status: "pending", message: expect.stringContaining("no build") });
      expect(await pulls(w)).toHaveLength(2);
    });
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

  test("a step that cannot start ends failed, and an interrupted one ends interrupted, both on the worker", async () => {
    const w = await world();
    await failure(w.run({ path: path.join(w.scripts, "missing.sh") }, { step: { interpreter: [] } }));
    const stop = new AbortController();
    const step = failure(w.run(`cat > /dev/null; echo started >> ${w.seen}/starts; sleep 60`, { signal: stop.signal }));
    await until(() => existsSync(`${w.seen}/starts`));
    stop.abort();
    await step;
    const [interrupted, failed] = w.executions();
    expect(interrupted).toMatchObject({ outcome: "interrupted", machine: pi(w), finishedAt: expect.any(String) });
    expect(failed).toMatchObject({ outcome: "failed", finishedAt: expect.any(String) });
    expect(w.executions().every(({ finishedAt }) => finishedAt !== null)).toBe(true);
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

  test("AC-5.3 the wait starts at the first attempt that finds no worker, is kept while it is tried again, and ends when the step starts on one", async () => {
    const start = Date.parse("2026-10-20T10:00:00.000Z");
    const w = await world({ noWorker: true });
    const machines = withItem(w);
    setSystemTime(new Date(start));
    expect(await w.run(OK)).toMatchObject({ status: "pending" });
    setSystemTime(new Date(start + 60_000));
    expect(await w.run(OK)).toMatchObject({ status: "pending" });
    expect(w.executions()).toEqual([]);
    expect(machines()).toEqual([]);

    setSystemTime();
    const identity = await joinCoordinator(w.url, w.enroll());
    await w.startWorker(identity);
    setSystemTime(new Date(start + 5 * 60_000));
    expect(resultOf(await w.run(OK)).passed).toBe(true);
    expect(machines()).toMatchObject([{ kind: "worker", name: "pi", steps: 1, avgWaitMs: 300_000 }]);
    expect(w.executions()).toHaveLength(1);
  });
});

describe("a step on a worker whose container reached its process limit", () => {
  const ended = (w: Awaited<ReturnType<typeof world>>, body: string) => w.run(body).then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message.replaceAll(w.base, "") }));

  test("AC-4.1: a command that then exits non-zero fails with an error that says so and names the limit", async () => {
    const w = await world({});
    await w.podman.reachesProcessLimit({ limit: 512 });
    const end = await ended(w, "cat > /dev/null; echo broken >&2; exit 3") as { message: string };
    expect(end.message).toMatch(/process limit/i);
    expect(end.message).toContain("512");
    expect(end.message).toContain("process exited with code 3");
    expect(w.startedHere).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-4.2: a command that still succeeds is not turned into a failure", async () => {
    const w = await world({});
    await w.podman.reachesProcessLimit({ limit: 512 });
    const end = await ended(w, `cat > /dev/null; ${OK}`);
    expect(end).toMatchObject({ passed: true });
    expect(JSON.stringify(end)).not.toMatch(/process limit/i);
  });

  test("AC-5.1: a command that exits non-zero on a container that never reached it keeps today's error", async () => {
    const w = await world({});
    expect(await ended(w, "cat > /dev/null; echo broken >&2; exit 3")).toEqual({ kind: "ScriptFailedError", message: "script.run apply failed: process exited with code 3: broken" } as never);
  });
});

describe("a step on a worker that reuses its result", () => {
  const REUSE = { reuse: "unchanged-inputs" };
  const image = (reference: string, pull?: "missing" | "always") => ({ image: { reference, ...(pull ? { pull } : {}) } });
  const grants = (w: Awaited<ReturnType<typeof world>>) => w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted").length;
  const OLD = { name: "example.com/app:1", Id: "sha256:aaa", Size: 1 };

  test("AC-13.1 a changed effective image reference runs the step again, from the new image", async () => {
    const w = await world({ root: { image: { reference: "example.com/app:1" } } });
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(1);
    expect(resultOf(await w.run(OK, { step: REUSE, settings: image("example.com/app:2") })).passed).toBe(true);
    const runs = await w.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1]).toContain("example.com/app:2");
    expect(runs[0]).not.toContain("example.com/app:2");
  });

  test("AC-13.1 the same holds for a change at the root", async () => {
    const w = await world();
    await w.run(OK, { step: REUSE });
    w.config.settings.image = { reference: "example.com/app:3", pull: "missing" };
    await w.run(OK, { step: REUSE });
    const runs = await w.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1]).toContain("example.com/app:3");
  });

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

  test("AC-14.1 a different image under the same reference on the worker runs the step again", async () => {
    const w = await world({ root: { image: { reference: "example.com/app:1", pull: "missing" } } });
    await w.podman.keeps({ image: [OLD], volume: [] });
    await w.run(OK, { step: REUSE });
    // Control: the engine still holds the same image, so the next attempt is reused.
    await w.run(OK, { step: REUSE });
    expect(await w.runs()).toHaveLength(1);
    await w.podman.keeps({ image: [{ ...OLD, Id: "sha256:bbb" }], volume: [] });
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
  });

  test("AC-14.2 with pull policy always the image the pull selects decides: the local image is unchanged until the pull replaces it", async () => {
    const w = await world({ root: { image: { reference: "example.com/app:1", pull: "always" } } });
    await w.podman.keeps({ image: [OLD], volume: [] });
    await w.podman.pullGives("example.com/app:1", "sha256:bbb");
    await w.run(OK, { step: REUSE });
    expect(await w.runs()).toHaveLength(1);
    const pulls = async () => (await w.podman.calls()).filter((call) => call[0] === "pull" && call.includes("example.com/app:1")).length;
    // The first attempt's pull moved the tag to bbb; the next pull selects bbb again, so the success stands.
    await w.run(OK, { step: REUSE });
    expect(await w.runs()).toHaveLength(1);
    expect(await pulls()).toBeGreaterThanOrEqual(2);
    // The registry moves the tag: the local image is still bbb, only the pull selects another.
    expect((await w.podman.kept()).includes("example.com/app:1")).toBe(true);
    await w.podman.pullGives("example.com/app:1", "sha256:ccc");
    const before = await pulls();
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
    expect(await pulls()).toBeGreaterThan(before);
  });

  test("a changed package cache mount runs the step again", async () => {
    const w = await world();
    await w.run(OK, { step: REUSE });
    await w.run(OK, { step: REUSE });
    expect(await w.runs()).toHaveLength(1);
    w.config.repositories.repo!.settings = { ...w.config.repositories.repo!.settings, packageCache: { target: "/cache/npm" } };
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
    expect((await w.runs())[1]!.join(" ")).toContain("/cache/npm");
  });

  test("turning on the repository's network policy runs the step again", async () => {
    const w = await world();
    await w.run(OK, { step: REUSE });
    w.config.repositories.repo!.agentEgress = { httpsHosts: [] } as never;
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
  });

  test("a success on a worker that is gone is not reused on the machine that takes its place", async () => {
    const w = await world();
    await w.run(OK, { step: REUSE });
    await w.replaceWorker();
    await until(() => w.store.workers().list().some(({ presence }) => presence === "connected"));
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
  });

  test("a worker that does not know the image question still runs the step, which is never reused", async () => {
    const w = await world({ unsupported: ["image.id"] });
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(resultOf(await w.run(OK, { step: REUSE, key: "check" })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
    expect(w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "step.reused")).toEqual([]);
  });

  test("a step without the setting is not asked about its image", async () => {
    const asked: string[] = [];
    const w = await world({ onStream: (label) => asked.push(label) });
    await w.run(OK);
    await w.run(OK);
    expect(await w.runs()).toHaveLength(2);
    expect(asked).not.toContain("image.id");
  });

  test("a tag that moves while the step runs is not a success of the image it started from", async () => {
    const w = await world({ root: { image: { reference: "example.com/app:1", pull: "always" } } });
    await w.podman.keeps({ image: [OLD], volume: [] });
    await w.podman.pullGives("example.com/app:1", "sha256:bbb");
    const waiting = `cat > /dev/null; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
    const step = w.run(waiting, { step: REUSE });
    await until(() => existsSync(`${w.seen}/starts`));
    // The registry's tag now selects another image than the one the step was prepared with.
    await w.podman.keeps({ image: [{ ...OLD, Id: "sha256:ccc" }], volume: [] });
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await step).passed).toBe(true);
    // Nothing is kept: the same inputs run again (the pull now gives ccc, and the next success is kept for it).
    await w.podman.pullGives("example.com/app:1", "sha256:ccc");
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
    await w.run(OK, { step: REUSE });
    expect(await w.runs()).toHaveLength(2);
  });

  test("a lowered default memory of the worker runs the step again, though it asked for none", async () => {
    const machines = { pi: { publicRepositories: false, memory: 2 * 1024 ** 3 } };
    const w = await world({ connection: { machines } });
    await w.run(OK, { step: REUSE });
    await w.run(OK, { step: REUSE });
    expect(await w.runs()).toHaveLength(1);
    machines.pi.memory = 1024 ** 3;
    expect(resultOf(await w.run(OK, { step: REUSE })).passed).toBe(true);
    expect(await w.runs()).toHaveLength(2);
  });

  test("AC-15.3 a changed resource limit runs the step again", async () => {
    const w = await world();
    await w.run(OK, { step: REUSE, settings: { resources: { memory: "512MiB" } } });
    await w.run(OK, { step: REUSE, settings: { resources: { memory: "512MiB" } } });
    expect(await w.runs()).toHaveLength(1);
    await w.run(OK, { step: REUSE, settings: { resources: { memory: "1GiB" } } });
    expect(await w.runs()).toHaveLength(2);
  });

  test("AC-15.4 a different set of readable files runs the step again", async () => {
    const w = await world();
    const [first, second] = [path.join(w.scripts, "a.txt"), path.join(w.scripts, "b.txt")];
    await writeFile(first, "a");
    await writeFile(second, "b");
    await w.run(OK, { step: { ...REUSE, readableFiles: [first] } });
    await w.run(OK, { step: { ...REUSE, readableFiles: [first, second] } });
    expect(await w.runs()).toHaveLength(2);
  });

  test("AC-20.1 a run lost with its worker is not reused", async () => {
    const w = await world({ connection: { heartbeatMs: 400, leaseMs: 3_000 } });
    const waiting = `cat > /dev/null; echo started >> ${w.seen}/starts; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
    const step = failure(w.run(waiting, { step: REUSE }));
    await until(() => existsSync(`${w.seen}/starts`));
    w.cut();
    expect(await step).toBeInstanceOf(InfrastructureError);
    expect(w.executions()).toMatchObject([{ outcome: "lost" }]);
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await w.run(waiting, { step: REUSE, resumed: true })).passed).toBe(true);
    expect((await readFile(`${w.seen}/starts`, "utf8")).split("\n").length - 1).toBe(2);
    expect(w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "step.reused")).toEqual([]);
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

  test("AC-1.1: a command that exits non-zero stops for intervention instead of an infrastructure error, with no second container", async () => {
    const w = await killed();
    const outcome = await w.run(CRASH);
    expect(outcome).toMatchObject(STOPPED);
    expect(await w.runs()).toHaveLength(1);
    expect(w.startedHere).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
    // The step's execution keeps what really happened to its process.
    expect(w.executions()).toMatchObject([{ outcome: "failed" }]);
  });

  test("AC-2.1: a resumed observation that reports a failure, or none that can be read, stops for intervention too", async () => {
    const observed = (reply: string) => `if grep -q '"phase":"observe"'; then printf '${reply}'; exit; fi; ${OK}`;
    for (const reply of [`{"state":"already-applied","operationId":"op-1","result":{"outcome":"failure","summary":"bad","reason":"two tests failed"}}`, "not json"]) {
      const w = await killed();
      expect(await w.run(observed(reply), { recovery: "reconcile", resumed: true })).toMatchObject(STOPPED);
    }
    // An observation that cannot tell stops too, and says what the kill was.
    const undecided = await (await killed()).run(observed(`{"state":"indeterminate","reason":"cannot tell"}`), { recovery: "reconcile", resumed: true }) as { message: string };
    expect(undecided).toMatchObject(STOPPED);
    expect(undecided.message).toContain("a process was killed because memory ran out");
    expect(undecided.message).toContain("settings.resources.memory");
    // Without a kill, and with a valid success, the observation keeps its ways.
    const clean = await world({});
    expect(resultOf(await clean.run(observed(`{"state":"already-applied","operationId":"op-1","result":{"outcome":"success","summary":"was applied"}}`), { recovery: "reconcile", resumed: true }))).toMatchObject({ summary: "was applied" });
    const withKill = await killed();
    expect(resultOf(await withKill.run(observed(`{"state":"already-applied","operationId":"op-1","result":{"outcome":"success","summary":"was applied"}}`), { recovery: "reconcile", resumed: true }))).toMatchObject({ passed: true });
  });

  test("AC-2.1: a reported failure stops for intervention instead of a failed result", async () => {
    const w = await killed();
    expect(await w.run(FAILED)).toMatchObject(STOPPED);
  });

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

  test("AC-4.1: the reason names the step", async () => {
    const w = await killed();
    expect(((await w.run(CRASH, { key: "build-check" })) as { message: string }).message).toContain("build-check");
    const other = ((await w.run(CRASH, { key: "other-step" })) as { message: string }).message;
    expect(other).toContain("other-step");
    expect(other).not.toContain("build-check");
  });

  test("AC-5.1: the reason names the most specific limit as a whole", async () => {
    const w = await killed({ root: { resources: { memory: "4GiB" } } });
    const own = ((await w.run(CRASH, { settings: { resources: { memory: "64MiB" } } })) as { message: string }).message;
    expect(own).toContain("64MiB");
    expect(own).not.toContain("4GiB");
    expect(((await w.run(CRASH, { key: "key-2" })) as { message: string }).message).toContain("4GiB");
  });

  test("AC-5.2: without a limit of the step, the reason names the limit the machine gave the container", async () => {
    const w = await killed({ connection: { machines: { pi: { publicRepositories: false, memory: 1024 ** 3 } } } });
    expect(((await w.run(CRASH)) as { message: string }).message).toContain("1GiB");
    const [run] = await w.runs();
    // The `--memory` argument itself is the figure the reason names (`--memory-swap` repeats it).
    expect(run![run!.indexOf("--memory") + 1]).toBe("1073741824b");
  });

  test("AC-2.6: a recorded kill whose peak was not recorded, or is garbled, says the peak is not known and the event holds null", async () => {
    for (const peak of [false, "garbled\n"] as const) {
      const w = await killed(undefined, { peak });
      const { message } = await w.run("cat > /dev/null; exit 3") as { message: string };
      expect(message).toContain("a process was killed because memory ran out");
      expect(message).toContain("limit 64MiB");
      expect(message).toContain("peak not known");
      expect(message).not.toMatch(/peak \d/);
      expect(warnings(w).map(({ payload }) => payload)).toMatchObject([{ memory: 64 * 1024 ** 2, peak: null }]);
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

  test("AC-14.2, AC-16.2: a kill leaves no file of the engine in the worktree and a tracked oom keeps its content", async () => {
    for (const body of [`cat > /dev/null; ${OK}`, CRASH]) {
      const w = await killed();
      await w.run(body);
      expect(existsSync(path.join(w.workspace, "oom"))).toBe(false);
      expect(git(w.workspace, "status", "--porcelain")).not.toContain("oom");
    }
    const w = await killed();
    await writeFile(path.join(w.workspace, "oom"), "tracked original\n");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    await w.run(`cat > /dev/null; ${OK}`);
    await w.run(CRASH, { key: "key-2" });
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("tracked original\n");
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });

  test("AC-17.2, AC-25.1: an untracked oom stays visible to Git with its content", async () => {
    for (const body of [`cat > /dev/null; ${OK}`, CRASH]) {
      const w = await killed();
      await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
      await w.run(body);
      expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
      expect(git(w.workspace, "status", "--porcelain")).toBe("?? oom");
    }
  });

  test("AC-19.1: ordinary exit code 1 without a kill keeps the infrastructure error", async () => {
    const w = await world({});
    expect(await ended(w, "cat > /dev/null; echo broken >&2; exit 1")).toEqual({ kind: "ScriptFailedError", message: "script.run apply failed: process exited with code 1: broken" } as never);
    expect(warnings(w)).toEqual([]);
  });

  test("AC-20.1: a SIGKILL without a kill for memory is not diagnosed", async () => {
    const w = await world({});
    const end = await ended(w, "cat > /dev/null; kill -9 $$") as { kind: string; message: string };
    expect(end.kind).toBe("InfrastructureError");
    expect(end.message).toContain("process exited with code 137");
    expect(end.message).not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
  });

  test("AC-26.1: a tracked oom file of the repository is never taken for a kill", async () => {
    const w = await world({});
    await writeFile(path.join(w.workspace, "oom"), "tracked original\n");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    expect(await ended(w, CRASH)).toEqual({ kind: "ScriptFailedError", message: "script.run apply failed: process exited with code 3: broken" } as never);
    expect(await ended(w, `cat > /dev/null; ${OK}`)).toMatchObject({ passed: true });
    expect(warnings(w)).toEqual([]);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("tracked original\n");
  });

  test("AC-26.1: an oom file of the repository is never taken for a kill", async () => {
    const w = await world({});
    await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
    expect(await ended(w, CRASH)).toEqual({ kind: "ScriptFailedError", message: "script.run apply failed: process exited with code 3: broken" } as never);
    expect(await ended(w, `cat > /dev/null; ${OK}`)).toMatchObject({ passed: true });
    expect(warnings(w)).toEqual([]);
  });

  test("AC-21.1: of two steps at the same time only the one whose container was killed is diagnosed", async () => {
    const w = await killed(undefined, { only: ["step-a.sh"] });
    const script = async (name: string) => {
      const file = path.join(w.scripts, `${name}.sh`);
      await writeFile(file, `cat > /dev/null; echo here > ${w.seen}/${name}; while [ ! -e ${w.seen}/step-a ] || [ ! -e ${w.seen}/step-b ]; do sleep 0.05; done; exit 3\n`);
      return { path: file };
    };
    const [a, b] = await Promise.all([script("step-a"), script("step-b")]);
    const [first, second] = await Promise.all([
      w.run(a, { key: "step-a" }),
      w.run(b, { key: "step-b" }).then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message })),
    ]);
    expect(first).toMatchObject(STOPPED);
    expect((first as { message: string }).message).toContain("step-a");
    expect(second).toMatchObject({ kind: "ScriptFailedError", message: expect.stringContaining("process exited with code 3") });
    expect((second as { message: string }).message).not.toMatch(/memory/i);
    expect(warnings(w)).toHaveLength(1);
  });

  test("AC-22.1: a step after a killed one on the same worker is not diagnosed", async () => {
    const w = await killed();
    expect(await w.run(CRASH)).toMatchObject(STOPPED);
    await w.podman.staysWithinMemory();
    const next = await ended(w, CRASH) as { kind: string; message: string };
    expect(next.kind).toBe("ScriptFailedError");
    expect(next.message).not.toMatch(/memory/i);
    expect(await ended(w, `cat > /dev/null; ${OK}`)).toMatchObject({ passed: true });
    expect(warnings(w)).toHaveLength(1);
  });

  test("AC-2.1: a nonzero exit, and the exit 137 of the killed process itself, with a recorded kill, stop for intervention with one container and one warning each", async () => {
    for (const script of ["cat > /dev/null; echo broken >&2; exit 3", "cat > /dev/null; kill -9 $$"]) {
      const w = await killed();
      const outcome = await w.run(script) as { message: string };
      expect(outcome).toMatchObject(STOPPED);
      expect(await w.runs()).toHaveLength(1);
      expect(outcome.message).toContain("a process was killed because memory ran out");
      expect(outcome.message).toContain("limit 64MiB");
      expect(outcome.message).toContain("peak 60MiB");
      expect(outcome.message).toContain("settings.resources.memory");
      expect(outcome.message).not.toMatch(/container ran out of memory/i);
      expect(warnings(w).map(({ payload }) => payload)).toMatchObject([{ memory: 64 * 1024 ** 2, peak: 60 * 1024 ** 2 }]);
    }
  });

  test("AC-12.1: a kill that only the container's cgroup shows is not reported, and the result stays as the script gave it", async () => {
    const w = await world({ root: { resources: { memory: "64MiB" } } });
    // The pids fixture holds the cgroup until the watch has asked for it (a limit that is never reached), so the events below were readable from outside.
    await w.podman.reachesProcessLimit({ limit: 100, count: 0 });
    await w.podman.killsForMemory({ record: "oom 0\noom_kill 0\n", peak: false, cgroup: "oom 1\noom_kill 1\n" });
    expect(await w.run(`cat > /dev/null; ${OK}`)).toMatchObject({ status: "pass", output: { passed: true } });
    expect(warnings(w)).toEqual([]);
  });

  test("AC-12.4: a container that hit its process limit still reports the limit, and a memory kill in its cgroup does not make it look like a memory failure", async () => {
    const w = await world({ root: { resources: { memory: "64MiB" } } });
    await w.podman.reachesProcessLimit({ limit: 512 });
    await w.podman.killsForMemory({ record: false, peak: false, cgroup: "oom 1\noom_kill 1\n" });
    const end = await ended(w, CRASH) as { message: string };
    expect(end.message).toMatch(/process limit/i);
    expect(end.message).toContain("512");
    expect(end.message).not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
  });

  test("AC-6.4: a step stopped from outside is not reported as a memory kill, whatever the record says of the container", async () => {
    const w = await killed(undefined, { count: 0 });
    const stop = new AbortController();
    const step = failure(w.run(`cat > /dev/null; echo started >> ${w.seen}/starts; sleep 60`, { signal: stop.signal }));
    await until(() => existsSync(`${w.seen}/starts`));
    stop.abort();
    const error = await step;
    expect(error.message).toMatch(/interrupt/i);
    expect(error.message).not.toMatch(/memory/i);
    expect(warnings(w)).toEqual([]);
  });
});
