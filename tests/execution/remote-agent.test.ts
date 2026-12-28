import { afterEach, describe, expect, jest, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { localBackend } from "../../src/execution/local";
import { log, type LogRecord } from "../../src/log/logger";
import { jobPodKey, MEMORY_CAPTURE_TARGET, podName } from "../../src/isolation/container-launch";
import { remoteJobId } from "../../src/tasks/agent-placement";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { InfrastructureError } from "../../src/tasks/contract";
import { buildReport } from "../../src/app/reports";
import { joinCoordinator } from "../../src/worker/client";
import { commandOf } from "../support/container-command";
import { forwardsOf, mountsOf, variableArguments } from "../support/fake-container-engine";
import { BRANCH, git, NOTHING, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";
import { agentWorld, SECRET, type AgentWorldOptions } from "../support/remote-agent-world";
import { agentSpecSchema, PREPARE_AGENT } from "../../src/worker/job-protocol";
import { parse } from "yaml";
import { until } from "../support/worker-world";
import { advance, onControlledClock, settle, until as waitUntil } from "../support/wait";

setDefaultTimeout(60_000);
const registry = createTaskRegistry();
const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
  setSystemTime();
});

const result = (changes: Record<string, unknown> = {}) => JSON.stringify({ version: 1, outcome: "success", status: "done", summary: "done there", reason: null, metrics: {}, artifacts: [], ...changes });
const print = (event: unknown) => `printf '%s\\n' '${JSON.stringify(event)}'`;
const claudeResult = (session = "s1", changes?: Record<string, unknown>) => print({ type: "result", session_id: session, structured_output: JSON.parse(result(changes)), usage: {} });
/** Ends a Codex run: the result goes to the file its `-o` names. */
const CODEX_RESULT = `while [ "$1" != "-o" ]; do shift; done; printf '%s' '${result()}' > "$2"; ${print({ type: "thread.started", thread_id: "c1" })}`;
const commit = (file: string, text: string) => `echo ${text} > ${file}; git add ${file}; git -c user.name=Test -c user.email=test@example.com commit -qm "${text}"`;

/** Every file below a directory with its content. */
async function contents(directory: string): Promise<Record<string, string>> {
  const entries = existsSync(directory) ? await readdir(directory, { recursive: true, withFileTypes: true }) : [];
  return Object.fromEntries(await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(directory, file), await readFile(file, "utf8")] as const;
  })));
}

type Options = AgentWorldOptions;
const world = (options?: Options) => agentWorld(cleanups, options);

/** A bare origin that has the base branch, known to the item's worktree. */
async function withOrigin(w: Awaited<ReturnType<typeof world>>) {
  const origin = w.dir("origin.git");
  git(w.base, "init", "-q", "--bare", "-b", "main", origin);
  git(w.repository, "remote", "add", "origin", origin);
  git(w.repository, "push", "-q", "origin", "main");
  git(w.repository, "fetch", "-q", "origin");
  return origin;
}

interface Streamed {
  label: string;
  bytes: Promise<Buffer>;
}

/** What the configuration allows on a worker. */
const MACHINE = { publicRepositories: false };

/** The job spec line the worker received for an agent run, as it was sent. */
const receivedLine = async (streams: Streamed[]) => {
  const prepare = (await Promise.all(streams.map(async ({ label, bytes }) => ({ label, text: (await bytes).toString("latin1") })))).find(({ label }) => label === PREPARE_AGENT);
  expect(prepare).toBeDefined();
  return prepare!.text.split("\n")[0]!;
};

/** A lease short enough to wait for. Three missed heartbeats still take over a second, so a busy machine does not look like a lost worker. */
const SHORT_LEASE = { heartbeatMs: 400, leaseMs: 3_000 };

const flag = (call: readonly string[], name: string) => call[call.indexOf(name) + 1];
const podCalls = async (w: Awaited<ReturnType<typeof world>>, action: string) => (await w.podman.calls()).filter((call) => call[0] === "pod" && call[1] === action);
const harnessRun = async (w: Awaited<ReturnType<typeof world>>) => (await w.podman.calls()).find((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")))!;

const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);

describe("an agent run on a worker", () => {
  const assistant = (id: string, input: number, creation: number, read: number, output: number) =>
    print({ type: "assistant", message: { id, content: [{ type: "text", text: "x" }], usage: { input_tokens: input, cache_creation_input_tokens: creation, cache_read_input_tokens: read, output_tokens: output } } });
  const resultWith = (usage: Record<string, number>) => print({ type: "result", session_id: "s1", structured_output: JSON.parse(result()), usage });

  test("the usage it persists is the total of its messages, each counted once", async () => {
    const w = await world();
    const outcome = await w.run(["cat > /dev/null", assistant("m1", 10, 100, 1000, 5), assistant("m2", 20, 200, 2000, 6), assistant("m2", 20, 200, 2000, 6), assistant("m3", 30, 300, 3000, 7), resultWith({ input_tokens: 1, output_tokens: 1 })].join("\n"));
    expect(outcome.status).toBe("pass");
    expect(w.store.costSummary({ issueId: "i1" })).toMatchObject({ runs: 1, inputTokens: 6660, cachedTokens: 6000, outputTokens: 18 });
    expect(await w.starts()).toBe(1);
  });

  test("a stream with only the final result's usage persists that", async () => {
    const w = await world();
    const outcome = await w.run(`cat > /dev/null\n${resultWith({ input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 900, output_tokens: 5 })}`);
    expect(outcome.status).toBe("pass");
    expect(w.store.costSummary({ issueId: "i1" })).toMatchObject({ inputTokens: 1000, cachedTokens: 900, outputTokens: 5 });
  });

  test("its commits, uncommitted files, session and visible files come back, and nothing of it stays there", async () => {
    const w = await world();
    const outcome = await w.run([
      "cat > /dev/null", commit("new.txt", "committed"), "echo loose > loose.txt",
      'mkdir -p "$CLAUDE_CONFIG_DIR/projects/-workspace" "$HOME/.cache"', 'echo turn > "$CLAUDE_CONFIG_DIR/projects/-workspace/s1.jsonl"',
      'echo report > "$HOME/report.txt"; echo cached > "$HOME/.cache/big"; ln -s /etc/hostname "$HOME/link.txt"',
      claudeResult("s1", { artifacts: [{ name: "loose", path: "loose.txt" }] }),
    ].join("\n"));

    expect(outcome).toMatchObject({ status: "pass", output: { agentId: "kaveh", summary: "done there", sessionId: "s1" } });
    expect(git(w.workspace, "log", "-1", "--format=%s")).toBe("committed");
    expect(git(w.workspace, "status", "--porcelain")).toBe("?? loose.txt");
    expect(await contents(path.join(w.claudeConfig, "projects"))).toEqual({ "-workspace/s1.jsonl": "turn\n" });
    expect(w.runsOf().map(({ status }) => status)).toEqual(["succeeded"]);
    expect(await w.starts()).toBe(1);
    expect(await w.leftovers()).toEqual(NOTHING);
    // The run's pod was removed, and not before its code and session had come back (they are in place above).
    expect(await podCalls(w, "rm")).toHaveLength(1);
    expect(w.executions()).toEqual([{
      id: expect.any(String), itemId: "i1", stageId: "implementation", stepId: "implement", kind: "agent", runId: w.runsOf()[0]!.id,
      machine: { kind: "worker", workerId: w.identity.workerId, name: "pi" }, startedAt: expect.any(String), finishedAt: expect.any(String), outcome: "done", reusedFrom: null,
    }]);
    const [recorded] = w.executions();
    expect(Date.parse(recorded!.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(recorded!.startedAt));
  });

  test("no login of this host reaches the worker, its container or its output", async () => {
    const w = await world();
    for (const [agent, end] of [["kaveh", claudeResult()], ["codex", CODEX_RESULT]] as const) {
      // The job's whole folder on the worker, its environment and its arguments.
      const outcome = await w.run(`cat > /dev/null; { env; echo "$@"; cat $(find "$HOME/.." -type f); } > ${w.seen}/${agent}-all; ${end}`, { agents: [agent] });
      expect(outcome.status).toBe("pass");
      const all = await w.note(`${agent}-all`);
      expect(all).toContain("mcp-context.json");
      expect(all).not.toContain(SECRET);
    }
    expect(JSON.stringify(await w.podman.calls())).not.toContain(SECRET);
    expect(await readFile(path.join(w.codexHome, "auth.json"), "utf8")).toContain(SECRET);
  });

  test("its model requests and tool calls are answered by the coordinator, and only while it runs", async () => {
    const w = await world();
    const ask = `${process.execPath} -e '
      const net = process.env.HOME + "/../net/";
      const tools = await fetch("http://localhost/mcp", { unix: net + "mcp.sock", method: "POST", body: "call" });
      const model = await fetch("http://localhost/v1/messages", { unix: net + "model.sock", method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" });
      await Bun.write("${w.seen}/answers", (await tools.text()) + " " + model.status);'`;
    expect((await w.run(`cat > /dev/null; ${ask}; ${claudeResult()}`)).status).toBe("pass");
    expect(w.toolCalls).toEqual(["call"]);
    // The relay answered, and refuses everything but the run's own placeholder.
    expect(await w.note("answers")).toBe("answered 401");
    expect(flag(await harnessRun(w), "--pod")).toStartWith("conveyor-pod-");
    expect((await w.leftovers()).folders).toEqual([]);
  });

  test("a resumed session goes with the run, no other one does, and no other one can be replaced", async () => {
    const w = await world();
    const projects = path.join(w.claudeConfig, "projects/-workspace");
    await mkdir(projects, { recursive: true });
    await writeFile(path.join(projects, "s1.jsonl"), '{"turn":1}\n');
    await writeFile(path.join(projects, "other.jsonl"), "private\n");
    const records = "$CLAUDE_CONFIG_DIR/projects/-workspace";
    // The first result is invalid, so the same session is asked to correct it.
    const invalid = print({ type: "result", session_id: "s1", structured_output: { bad: true }, usage: {} });
    const outcome = await w.run([
      "cat > /dev/null", `if [ ! -e ${w.seen}/corrected ]; then touch ${w.seen}/corrected; ${invalid}; exit 0; fi`,
      `ls ${records} > ${w.seen}/sessions; echo "$@" > ${w.seen}/arguments`,
      `echo '{"turn":2}' >> ${records}/s1.jsonl; echo forged > ${records}/other.jsonl`, claudeResult(),
    ].join("\n"));
    expect(outcome.status).toBe("pass");
    expect(await w.note("sessions")).toBe("s1.jsonl\n");
    expect(await w.note("arguments")).toContain("--resume s1");
    expect(await contents(projects)).toEqual({ "s1.jsonl": '{"turn":1}\n{"turn":2}\n', "other.jsonl": "private\n" });
  });

  test("Codex finds its schema, writes its result and returns its session", async () => {
    const w = await world();
    const outcome = await w.run([
      "cat > /dev/null", commit("codex.txt", "codex"), 'mkdir -p "$CODEX_HOME/sessions/2026"; echo turn > "$CODEX_HOME/sessions/2026/rollout-c1.jsonl"; echo \'{"stolen":1}\' > "$CODEX_HOME/auth.json"',
      `previous=; for value in "$@"; do [ "$previous" != --output-schema ] || cat "$value" > ${w.seen}/schema; previous="$value"; done`, CODEX_RESULT,
    ].join("\n"), { agents: ["codex"] });
    expect(outcome).toMatchObject({ status: "pass", output: { agentId: "codex", sessionId: "c1" } });
    expect(await w.note("schema")).toContain("outcome");
    expect(git(w.workspace, "log", "-1", "--format=%s")).toBe("codex");
    expect(await contents(path.join(w.codexHome, "sessions"))).toEqual({ "2026/rollout-c1.jsonl": "turn\n" });
    expect(await readFile(path.join(w.codexHome, "auth.json"), "utf8")).toContain(SECRET);
  });

  test("a read-only agent gets a read-only working folder, and what it does there changes nothing here", async () => {
    const w = await world();
    const outcome = await w.run(`cat > /dev/null; ${commit("new.txt", "unwanted")}; ${claudeResult()}`, { agents: ["reviewer"] });
    expect(outcome.status).toBe("pass");
    const [argv] = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    expect(argv!.find((argument) => argument.includes(":/workspace:"))).toEndWith(":/workspace:ro");
    expect(git(w.workspace, "log", "-1", "--format=%s")).toBe("initial");
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });

  test("the work of a run that failed or was interrupted is kept, as on this host", async () => {
    const w = await world();
    const failed = await failure(w.run(`cat > /dev/null; ${commit("one.txt", "one")}; exit 3`));
    expect(failed.message).toContain("exited with code 3");
    expect(git(w.workspace, "log", "-1", "--format=%s")).toBe("one");
    expect(await w.leftovers()).toEqual(NOTHING);

    const stop = new AbortController();
    const interrupted = failure(w.run(`cat > /dev/null; ${commit("two.txt", "two")}; touch ${w.seen}/ready; exec sleep 100`, { signal: stop.signal }));
    await w.noted("ready");
    expect(await w.podman.pods()).toHaveLength(1);
    stop.abort();
    expect((await interrupted).message).toContain("interrupted");
    expect(git(w.workspace, "log", "-1", "--format=%s")).toBe("two");
    expect(await w.leftovers()).toEqual(NOTHING);
    // The record says how each run ended, on the worker that had it (the newest first).
    expect(w.executions().map(({ outcome, machine, finishedAt }) => ({ outcome, machine, ended: finishedAt !== null }))).toEqual([
      { outcome: "interrupted", machine: { kind: "worker", workerId: w.identity.workerId, name: "pi" }, ended: true },
      { outcome: "failed", machine: { kind: "worker", workerId: w.identity.workerId, name: "pi" }, ended: true },
    ]);
  });
});

describe("the pod of an agent run on a worker", () => {
  const held = (w: Awaited<ReturnType<typeof world>>) => `cat > /dev/null; touch ${w.seen}/ready; ${w.wait("go")}; ${claudeResult()}`;

  test("AC-5.1: the harness runs in a pod named after the run, created before it and its holder, and removed with them", async () => {
    const w = await world();
    const running = w.run(held(w));
    await w.noted("ready");
    const [pod] = await w.podman.pods();
    expect(await w.podman.pods()).toHaveLength(1);
    expect(pod).toStartWith(podName(jobPodKey(remoteJobId("repo", "i1", "implementation", "implement")), ""));
    const calls = await w.podman.calls();
    const creates = calls.filter((call) => call[0] === "pod" && call[1] === "create");
    expect(creates).toEqual([["pod", "create", "--name", pod!, "--userns=keep-id", "--infra=true", "--label", `conveyor.owner=${w.identity.workerId}`, "--share", "none"]]);
    const run = await harnessRun(w);
    // The pod exists before any container is made: the holder and the harness.
    const created = calls.findIndex((call) => call[0] === "pod" && call[1] === "create");
    expect(created).toBeLessThan(calls.findIndex((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-net-"))));
    expect(created).toBeLessThan(calls.findIndex((call) => call[0] === "run" && call.includes(flag(run, "--name")!)));
    expect(created).toBeLessThan(calls.findIndex((call) => call[0] === "run" || call[0] === "create"));
    expect(flag(run, "--pod")).toBe(pod!);
    const holderName = flag(run, "--network")!.slice("container:".length);
    expect((await w.podman.members(pod!)).sort()).toEqual([flag(run, "--name")!, holderName].sort());
    // Both members of the pod (the holder and the harness) name exactly this pod and no user namespace of their own: the pod's keep-id applies.
    const holderRun = calls.find((call) => call[0] === "run" && call.includes(holderName))!;
    for (const member of [holderRun, run]) {
      expect(flag(member, "--pod")).toBe(pod!);
      expect(member.some((argument) => argument.startsWith("--userns"))).toBe(false);
    }
    expect(flag(holderRun, "--network")).toBe("none");
    expect(flag(run, "--network")).toBe(`container:${holderName}`);
    await w.tell("go");
    expect((await running).status).toBe("pass");
    expect(await podCalls(w, "rm")).toEqual([["pod", "rm", "--force", "--time", "0", pod!]]);
  });

  test("AC-1.1 AC-1.2 AC-1.3: every agent container starts with the init process, as an engine option, and nothing else of the launch changes", async () => {
    const w = await world();
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    const runs = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      expect(run.filter((argument) => argument === "--init")).toHaveLength(1);
      for (const kept of ["--rm", "--interactive", "--http-proxy=false", "--env-file"]) expect(run).toContain(kept);
      expect(run.some((argument) => argument.startsWith("--userns"))).toBe(false);
      expect(flag(run, "--user")).toBe(`${process.getuid!()}:${process.getgid!()}`);
      expect(flag(run, "--name")).toStartWith("conveyor-agent-");
      expect(run.indexOf("--init")).toBeLessThan(run.indexOf("--env-file"));
    }
    expect(flag(runs[0]!, "--network")).toStartWith("container:conveyor-net-");
    // AC-1.2 AC-2.2: the run's holder is a member of the pod too (Podman 4.9 lets a member only join the network of one of its own pod): no user namespace of its own, the service account's user.
    const [holder] = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-net-")));
    expect(holder!.some((argument) => argument.startsWith("--userns"))).toBe(false);
    expect(flag(holder!, "--pod")).toStartWith("conveyor-pod-");
    expect(flag(holder!, "--network")).toBe("none");
    expect(flag(holder!, "--user")).toBe(`${process.getuid!()}:${process.getgid!()}`);
    expect(holder).toContain("--http-proxy=false");
    // The holder keeps the other options of every launch too.
    expect(holder!.filter((argument) => argument === "--init")).toHaveLength(1);
    for (const kept of ["--rm", "--interactive", "--env-file"]) expect(holder).toContain(kept);
    expect(JSON.stringify(await w.podman.calls())).not.toContain(SECRET);
    // AC-1.3: the environment file is the only way variables reach the container.
    for (const run of runs) expect(variableArguments(run)).toEqual([]);
  });

  test("the pod brings no network: the harness joins the holder, which forwards the relay and the MCP port", async () => {
    const w = await world();
    expect((await w.run(`cat > /dev/null; printf %s "$CONVEYOR_RELAY_URL" > ${w.seen}/relay-url; ${claudeResult()}`)).status).toBe("pass");
    const run = await harnessRun(w);
    expect(flag(run, "--network")).toStartWith("container:conveyor-net-");
    expect(run.join(" ")).not.toMatch(/--network[= ]host|--net=host|--publish/);
    const holder = (await w.podman.calls()).find((call) => call[0] === "run" && call.includes(flag(run, "--network")!.slice("container:".length)))!;
    // The harness reaches the model at the placeholder base URL; the holder forwards exactly that port to the relay socket.
    const relayUrl = await readFile(path.join(w.seen, "relay-url"), "utf8");
    const relayPort = Number(/^http:\/\/127\.0\.0\.1:(\d+)/.exec(relayUrl)?.[1]);
    expect(relayPort).toBeGreaterThan(0);
    const forwards = forwardsOf(holder);
    expect(forwards.filter((forward) => forward.socket.endsWith("/model.sock")).map((forward) => forward.port)).toEqual([relayPort]);
    expect(forwards.filter((forward) => forward.socket.endsWith("/mcp.sock"))).toHaveLength(1);
  });

  test("two runs have two pods, and every pod removed is the run's own", async () => {
    const w = await world();
    for (let round = 0; round < 2; round++) expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    const names = (await podCalls(w, "create")).map((call) => flag(call, "--name"));
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name).toStartWith(podName(jobPodKey(remoteJobId("repo", "i1", "implementation", "implement")), ""));
    expect((await podCalls(w, "rm")).map((call) => call.at(-1))).toEqual(names);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("Codex returns its session although its pod is removed", async () => {
    const w = await world();
    expect((await w.run(`cat > /dev/null; mkdir -p "$CODEX_HOME/sessions/2026"; echo turn > "$CODEX_HOME/sessions/2026/rollout-c1.jsonl"; ${CODEX_RESULT}`, { agents: ["codex"] })).status).toBe("pass");
    expect(await readFile(path.join(w.codexHome, "sessions/2026/rollout-c1.jsonl"), "utf8")).toBe("turn\n");
    expect(await podCalls(w, "rm")).toHaveLength(1);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-5.3: a pod or a holder the engine refuses ends the run as a setup failure and leaves nothing", async () => {
    for (const command of ["pod create", "run holder"]) {
      const w = await world();
      await w.podman.failing(command, { code: 125, message: "the engine refused" });
      const error = await failure(w.run(claudeResult()));
      expect(error.message).toContain("the engine refused");
      expect(await w.starts()).toBe(0);
      expect(await w.leftovers()).toEqual(NOTHING);
      const calls = await w.podman.calls();
      const verbs = (...verb: string[]) => calls.filter((call) => verb.every((word, at) => call[at] === word));
      const holderRuns = calls.filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-net-")));
      if (command === "pod create") {
        // No container resource is attempted once the pod is refused.
        expect(holderRuns).toEqual([]);
        expect(calls.filter((call) => call[0] === "run" || call[0] === "create")).toEqual([]);
      } else {
        // The holder was attempted after the pod existed, and only the pod is removed: the holder goes with it, never removed on its own first.
        const [create] = verbs("pod", "create");
        const rm = verbs("pod", "rm");
        expect(rm).toHaveLength(1);
        expect(calls.indexOf(create!)).toBeLessThan(calls.indexOf(holderRuns[0]!));
        expect(calls.indexOf(holderRuns[0]!)).toBeLessThan(calls.indexOf(rm[0]!));
        // The refused start may clear its own (never created) container; nothing else is removed on its own, and the pod goes last.
        for (const removal of calls.filter((call) => call[0] === "rm")) expect(removal.at(-1)).toBe(flag(holderRuns[0]!, "--name")!);
        expect(rm[0]!.at(-1)).toBe(flag(create!, "--name")!);
      }
    }
  });

  test("AC-5.3: a run that passes removes its pod first and leaves no pod and no container, the holder included", async () => {
    const w = await world();
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    const calls = await w.podman.calls();
    const pods = calls.filter((call) => call[0] === "pod" && call[1] === "rm");
    expect(pods).toHaveLength(1);
    // The holder is a member of the pod and is not removed on its own before the pod; removing the pod takes it, and closing it afterwards fails nothing.
    const holderRemoval = calls.findIndex((call) => call[0] === "rm" && call.some((argument) => argument.startsWith("conveyor-net-")));
    if (holderRemoval !== -1) expect(holderRemoval).toBeGreaterThan(calls.indexOf(pods[0]!));
    expect(await w.podman.pods()).toEqual([]);
    expect(await w.podman.containers()).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a setup failure whose pod cannot be removed names the pod and the engine's reason", async () => {
    const w = await world();
    await w.podman.failing("run holder", { code: 125, message: "the engine refused" });
    await w.podman.failing("pod rm", { code: 2, message: "device busy" });
    const error = await failure(w.run(claudeResult()));
    expect(error.message).toContain("the engine refused");
    expect(error.message).toContain("device busy");
    expect(error.message).toContain("could not be removed");
    await w.podman.healthy();
  });

  test("a harness the engine refuses to start leaves no pod", async () => {
    const w = await world();
    await w.podman.failing("run --pod", { code: 125, message: "image not known" });
    await failure(w.run(claudeResult()));
    expect(await w.starts()).toBe(0);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a pod the engine cannot remove is reported with its reason, and the lease stays until it is gone", async () => {
    const w = await world();
    await w.podman.failing("pod rm", { code: 2, message: "device busy" });
    const records: LogRecord[] = [];
    const detach = log.attach({ write: (record) => records.push(record) });
    const error = await failure(w.run(claudeResult())).finally(detach);
    // The worker keeps the reason where an operator can read it: the pod and what the engine said.
    const [pod] = await w.podman.pods();
    expect(records.some((record) => record.level === "warn" && String(record.error).includes(`pod ${pod} could not be removed`) && String(record.error).includes("device busy"))).toBe(true);
    // The run is not reported as ended cleanly: the worker did not confirm that its job is gone.
    expect(error.message).toContain("did not confirm that the job ended");
    expect((await w.leftovers()).pods).toHaveLength(1);
    expect((await w.leftovers()).leases).toBe(1);
    await w.podman.healthy();
    // The job's own stop tries again, and now the pod goes.
    await waitUntil(async () => (await w.leftovers()).leases <= 0);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a run that times out leaves no pod", async () => {
    const w = await world({ timeoutMs: 300 });
    const error = await failure(w.run(`cat > /dev/null; touch ${w.seen}/ready; exec sleep 100`));
    expect(error.message).toContain("timed out after 300ms");
    expect(await w.starts()).toBe(1);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a harness that ignores the stop request is killed and leaves no pod", async () => {
    const w = await world();
    const stop = new AbortController();
    const stubborn = failure(w.run(`trap '' TERM; cat > /dev/null; touch ${w.seen}/stuck; while :; do sleep 1; done`, { signal: stop.signal }));
    await w.noted("stuck");
    expect(await w.podman.pods()).toHaveLength(1);
    stop.abort();
    expect((await stubborn).message).toContain("interrupted");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a lost worker removes the pod when its lease ends", async () => {
    const w = await world({ connection: SHORT_LEASE });
    const running = failure(w.run(`cat > /dev/null; touch ${w.seen}/ready; exec sleep 100`));
    await w.noted("ready");
    expect(await w.podman.pods()).toHaveLength(1);
    w.cut();
    expect((await running).message).toContain("was lost");
    w.restore();
    await waitUntil(async () => JSON.stringify(await w.leftovers()) === JSON.stringify(NOTHING));
    expect(await w.leftovers()).toEqual(NOTHING);
  });
});

describe("git tools while an agent runs on a worker", () => {
  test("a push sends the commits the agent has made so far, and the agent then sees them on origin", async () => {
    const w = await world();
    const origin = await withOrigin(w);
    const running = w.run([
      "cat > /dev/null", commit("a.txt", "first"), `touch ${w.seen}/first`, w.wait("pushed"),
      `git rev-parse HEAD origin/${BRANCH} > ${w.seen}/heads`, commit("b.txt", "second"), claudeResult(),
    ].join("\n"));
    await w.noted("first");
    expect((await w.tool("workspace.push", {})).status).toBe("pass");
    // The push ran in the harness's container, which is in the run's pod.
    const exec = (await w.podman.calls()).find((call) => call[0] === "exec")!;
    const [pod] = await w.podman.pods();
    const harness = flag(await harnessRun(w), "--name")!;
    expect(exec).toContain(harness);
    expect(await w.podman.members(pod!)).toContain(harness);
    expect(git(origin, "log", "-1", "--format=%s", BRANCH)).toBe("first");
    await w.tell("pushed");
    expect((await running).status).toBe("pass");
    const [head, published] = (await w.note("heads")).trim().split("\n");
    expect(published).toBe(head!);
    expect(git(w.workspace, "log", "-2", "--format=%s")).toBe("second\nfirst");
  });

  test("a fetch gives the agent the new base, and a rebase onto it can be pushed with a lease", async () => {
    const w = await world();
    const origin = await withOrigin(w);
    const running = w.run([
      "cat > /dev/null", commit("a.txt", "mine"), `touch ${w.seen}/first`, w.wait("fetched"),
      `git -c user.name=Test -c user.email=test@example.com rebase -q origin/main; touch ${w.seen}/rebased`, w.wait("pushed"), claudeResult(),
    ].join("\n"));
    await w.noted("first");
    await w.tool("workspace.push", {});
    const published = git(origin, "rev-parse", BRANCH);
    await writeFile(path.join(w.repository, "base.txt"), "new\n");
    git(w.repository, "add", "-A");
    git(w.repository, "commit", "-qm", "new base");
    git(w.repository, "push", "-q", "origin", "main");
    expect((await w.tool("workspace.fetch", {})).status).toBe("pass");
    await w.tell("fetched");
    await w.noted("rebased");
    expect((await w.tool("workspace.push", { forceWithLease: true, headSha: published })).status).toBe("pass");
    await w.tell("pushed");
    expect((await running).status).toBe("pass");
    expect(git(origin, "log", "-3", "--format=%s", BRANCH)).toBe("mine\nnew base\ninitial");
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", BRANCH));
  });
});

describe("a worker that is away, lost or missing", () => {
  test("a short connection loss neither fails the run nor starts it again", async () => {
    const w = await world();
    const running = w.run(`cat > /dev/null; ${print({ type: "system", session_id: "s1" })}; touch ${w.seen}/ready; ${w.wait("back")}; ${claudeResult()}`);
    await w.noted("ready");
    w.cut();
    await until(() => w.presence(w.identity.workerId) !== "connected");
    w.restore();
    await w.tell("back");
    expect((await running).status).toBe("pass");
    expect(await w.starts()).toBe(1);
  });

  test("a lost worker is an infrastructure failure, and no other agent takes over", async () => {
    const w = await world({ connection: SHORT_LEASE });
    const running = failure(w.run(`cat > /dev/null; touch ${w.seen}/ready; exec sleep 100`, { agents: ["kaveh", "codex"] }));
    await w.noted("ready");
    w.cut();
    const error = await running;
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("was lost");
    expect(await w.starts()).toBe(1);
    expect(w.executions()).toMatchObject([{ kind: "agent", machine: { kind: "worker", name: "pi" }, outcome: "lost", finishedAt: expect.any(String) }]);
  });

  test("a worker without the harness is not chosen: the item waits and no run is recorded", async () => {
    const w = await world({ harnesses: { codex: "0.50.0" } });
    expect(await w.run(claudeResult())).toMatchObject({ status: "pending", message: "Waiting for a worker: no worker has the harness claude-code" });
    expect(w.runsOf()).toEqual([]);
    expect(w.onWorkers()).toEqual([]);
  });

  test("an agent that finds no worker leaves no step, and its wait counts from the first attempt once a worker takes it", async () => {
    const start = Date.parse("2026-10-20T10:00:00.000Z");
    const w = await world({ noWorker: true });
    const machines = () => buildReport({ store: w.store, config: w.config, period: "7d", repository: null, now: new Date() }).byMachine;
    setSystemTime(new Date(start));
    expect(await w.run(claudeResult())).toMatchObject({ status: "pending" });
    setSystemTime(new Date(start + 60_000));
    expect(await w.run(claudeResult())).toMatchObject({ status: "pending" });
    expect(w.executions()).toEqual([]);
    expect(machines()).toEqual([]);

    setSystemTime();
    await w.startWorker(await joinCoordinator(w.url, w.enroll()));
    setSystemTime(new Date(start + 5 * 60_000));
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    expect(w.executions()).toHaveLength(1);
    expect(machines()).toMatchObject([{ kind: "worker", name: "pi", steps: 1, avgWaitMs: 300_000 }]);
  });

  test("AC-6.3: with no worker connected an agent step waits, twice, and runs on the worker that joins; nothing starts here", async () => {
    const start = Date.now();
    const w = await world({ noWorker: true });
    for (const minutes of [0, 1]) {
      setSystemTime(new Date(start + minutes * 60_000));
      expect(await w.run(`cat > /dev/null; ${claudeResult()}`)).toMatchObject({ status: "pending", message: expect.stringContaining("Waiting for a worker") });
    }
    setSystemTime();
    expect(w.executions()).toEqual([]);
    expect(w.startedHere).toEqual([]);
    await w.startWorker(await joinCoordinator(w.url, w.enroll()));
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    expect(w.executions()).toHaveLength(1);
    expect(w.onWorkers()).toHaveLength(1);
    expect(w.startedHere).toEqual([]);
  });
});

describe("every agent run goes to a worker", () => {
  test("AC-6.1: an agent run goes to the connected worker, with no placement setting, and nothing starts on the coordinator", async () => {
    const w = await world();
    expect("placement" in w.config.settings).toBe(false);
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    expect(w.onWorkers()).toMatchObject([{ kind: "agent" }]);
    expect(await w.starts()).toBe(1);
    expect(w.startedHere).toEqual([]);
    expect(await harnessRun(w)).toBeDefined();
  });

  test("AC-6.2: a run that no worker has room for waits and does not start here, and runs once one has", async () => {
    const big = await world({ stage: { resources: { memory: "64GiB" } } });
    expect(await big.run(claudeResult())).toMatchObject({ status: "pending", message: expect.stringContaining("Waiting for a worker"), unlimited: true });
    expect(big.startedHere).toEqual([]);
    expect(await big.starts()).toBe(0);
    expect(big.runsOf()).toEqual([]);
    expect(big.executions()).toEqual([]);
    const small = await world({ stage: { resources: { memory: "1GiB" } } });
    expect((await small.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    expect(small.startedHere).toEqual([]);
  });

  test("AC-6.2: while the only worker is busy with an agent run, a second one waits, starts nothing here and runs once the first ends", async () => {
    const w = await world({ stage: { resources: { memory: "6GiB" } } });
    const first = w.run(`cat > /dev/null; ${w.wait("go")}; ${claudeResult()}`);
    await w.noted("starts");
    const second = `cat > /dev/null; ${claudeResult()}`;
    expect(await w.run(second, { key: "key-2" })).toMatchObject({ status: "pending", message: expect.stringContaining("Waiting for a worker"), unlimited: true });
    expect(w.startedHere).toEqual([]);
    expect(await w.starts()).toBe(1);
    expect(w.executions()).toHaveLength(1);
    expect(w.runsOf()).toHaveLength(1);
    await w.tell("go");
    expect((await first).status).toBe("pass");
    await until(() => w.store.workers().activeLeases().length === 0);
    expect((await w.run(second, { key: "key-2" })).status).toBe("pass");
    expect(w.startedHere).toEqual([]);
    expect(w.onWorkers()).toHaveLength(2);
    const [machine] = buildReport({ store: w.store, config: w.config, period: "7d", repository: null, now: new Date() }).byMachine;
    expect(machine).toMatchObject({ kind: "worker", name: "pi", steps: 2 });
    expect(machine!.avgWaitMs).toBeGreaterThan(0);
  });

  test("AC-21.3: the item's promotion in the store decides which waiting agent run gets the freed worker slot", async () => {
    let store: { promotionOf(issueId: string): number | null } | null = null;
    const w = await world({ connection: { machines: { pi: { publicRepositories: false, slots: 1 } }, promotion: (item) => store?.promotionOf(item) ?? null } });
    store = w.store;
    for (const [id, number] of [["i2", 8], ["i3", 9]] as const) {
      w.store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: "Fix it", body: "Body", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      w.store.recordWorkspace({ id: `w-${id}`, enrollmentId: w.store.activateEnrollment(id).id, path: w.workspace, branch: BRANCH, status: "active" });
    }
    const first = w.run(`cat > /dev/null; ${w.wait("go")}; ${claudeResult()}`);
    await w.noted("starts");
    const body = `cat > /dev/null; ${claudeResult()}`;
    const waiting = { message: "Waiting for a worker: every worker that fits is busy" };
    // E asks before P; both find the slot busy.
    expect(await w.run(body, { issueId: "i2", key: "key-e" })).toMatchObject({ status: "pending", ...waiting });
    expect(await w.run(body, { issueId: "i3", key: "key-p" })).toMatchObject({ status: "pending", ...waiting });
    w.store.promoteIssue("i3");
    await w.tell("go");
    expect((await first).status).toBe("pass");
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(await w.run(body, { issueId: "i2", key: "key-e" })).toMatchObject({ status: "pending", ...waiting });
    expect((await w.run(body, { issueId: "i3", key: "key-p" })).status).toBe("pass");
    expect(w.startedHere).toEqual([]);
  });

  test("AC-6.4: Codex takes the same route as Claude Code", async () => {
    const w = await world();
    expect((await w.run(`cat > /dev/null; ${CODEX_RESULT}`, { agents: ["codex"] })).status).toBe("pass");
    expect(w.onWorkers()).toMatchObject([{ kind: "agent" }]);
    expect(w.startedHere).toEqual([]);
  });

  test("AC-4.4: a run with no effective image fails before it starts, and starts nothing anywhere", async () => {
    const w = await world({ root: { image: undefined } });
    const error = await failure(w.run(claudeResult()));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("kaveh");
    expect(error.message).toContain("settings.image");
    expect(w.startedHere).toEqual([]);
    expect(await w.starts()).toBe(0);
    expect(w.runsOf()).toEqual([]);
    expect(w.onWorkers()).toEqual([]);
    expect(w.executions()).toEqual([]);
    expect(w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted")).toEqual([]);
  });
});

describe("the MCP servers of an agent on a worker", () => {
  const server = (command: string) => ({ docs: { command, args: ["--root", "{workspace}"] } });

  test("a command is the worker's own, else the image's, under a name both machines know", async () => {
    const w = await world({ mcpServers: server("docs-server") });
    const read = `cat > /dev/null; cat "$CLAUDE_CONFIG_DIR/mcp-config.json" > ${w.seen}/servers; cat "$HOME/../bin/docs" > ${w.seen}/docs; ${claudeResult()}`;
    await w.podman.imageHas("docs-server");
    expect((await w.run(read)).status).toBe("pass");
    expect(JSON.parse(await w.note("servers")).mcpServers).toMatchObject({
      conveyor: { command: "/conveyor/bin/conveyor", args: ["__mcp", "--context", expect.stringContaining("mcp-context.json")] },
      docs: { command: "/conveyor/bin/docs", args: ["--root", "/workspace"] },
    });
    expect(await w.note("docs")).toContain("exec 'docs-server'");

    const own = w.dir("harness-bin/docs-server");
    await writeFile(own, "#!/bin/sh\n");
    await chmod(own, 0o755);
    expect((await w.run(read)).status).toBe("pass");
    expect(await w.note("docs")).toContain(`exec '${own}'`);
  });

  test("a command that neither has makes the worker unfit, with the reason, until it connects again", async () => {
    const w = await world({ mcpServers: server("docs-server") });
    const reason = "no worker has the command docs-server, and neither has the image example.com/app:1";
    expect(await w.run(claudeResult())).toMatchObject({ status: "pending", message: expect.stringContaining("do not have the command docs-server") });
    expect(await w.run(claudeResult())).toMatchObject({ status: "pending", message: `Waiting for a worker: ${reason}` });
    // The job never got as far as being prepared, so the run does not name the worker.
    expect(w.onWorkers()).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(await w.podman.pods()).toEqual([]);
    expect(await w.starts()).toBe(0);

    await w.podman.imageHas("docs-server");
    w.cut();
    await until(() => w.presence(w.identity.workerId) !== "connected");
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
  });
});

test("the agent's cache folders are there under the same paths, empty and its own", async () => {
  const w = await world({ root: { writableRoots: ["{dir}/cache"], environment: { npm_config_cache: "{dir}/cache" } } });
  const cache = w.config.settings.writableRoots![0]!;
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, "here"), "");
  const touch = `cat > /dev/null; ls "$npm_config_cache" >> ${w.seen}/cached; touch "$npm_config_cache/there"; ${claudeResult()}`;
  expect((await w.run(touch)).status).toBe("pass");
  expect((await w.run(touch)).status).toBe("pass");
  expect(await w.note("cached")).toBe("");
  expect(await readdir(cache)).toEqual(["here"]);
  const runs = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
  expect(runs.every((call) => call.some((argument) => argument.endsWith(`:${cache}`)))).toBe(true);
});

test("an agent that cannot leave this host says why and starts nowhere", async () => {
  for (const [options, reason] of [
    [{ root: { toolchainPaths: ["/opt/sdk"] } }, "settings.toolchainPaths names paths of this host (/opt/sdk)"],
    [{ mcpServers: { docs: { command: "docs", args: [], toolchainPaths: ["/opt/docs"] } } }, "the toolchainPaths of the MCP server docs name paths of this host (/opt/docs)"],
  ] as const) {
    const w = await world(options as never);
    const error = await failure(w.run(claudeResult()));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toBe(`the agent kaveh cannot run on a worker: ${reason}`);
    expect(await w.starts()).toBe(0);
    expect(w.onWorkers()).toEqual([]);
  }
});

describe("the writable folders of an MCP server on a worker", () => {
  const docs = (folders: string[] = [".serena/cache"]) => ({ docs: { command: "docs-server", args: [], readOnlyTools: ["find"], writableFolders: folders } });
  const agentRun = async (w: Awaited<ReturnType<typeof world>>) => (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
  const volumes = (argv: readonly string[]) => mountsOf(argv);
  // The fake engine does not nest mounts: the job's folder behind /workspace/.serena/cache is found beside the run's home.
  // The script fails when the write does, and keeps a copy of the file to show it existed while the job ran.
  const write = (w: { seen: string }) => `cat > /dev/null; echo x > "$HOME/../writable-0/index" || exit 3; cp "$HOME/../writable-0/index" ${w.seen}/written || exit 3; cat .git/info/exclude > ${w.seen}/exclude`;
  /** Every file the worker holds whose path runs through a folder of the setting, or is named like the job's backing folder. */
  const folderFiles = async (w: Awaited<ReturnType<typeof world>>) => Object.keys(await contents(path.join(w.base, "worker"))).filter((file) => file.includes("writable-") || file.includes(".serena/cache"));

  test("AC-7.1 / AC-7.2 / AC-8.1: a read-only run mounts the folder read-write over its read-only working folder, backed by the job, and nothing else", async () => {
    const w = await world({ mcpServers: docs() });
    await w.podman.imageHas("docs-server");
    const outcome = await w.run(`${write(w)}; ${claudeResult()}`, { agents: ["reviewer"] });
    expect(outcome.status).toBe("pass");
    expect(await w.note("written")).toBe("x\n");
    const [argv] = await agentRun(w);
    const mounts = volumes(argv!);
    expect(mounts.find((mount) => mount.target === "/workspace")!.readOnly).toBe(true);
    const inside = mounts.filter((mount) => mount.target.startsWith("/workspace/") && !mount.readOnly);
    expect(inside.map((mount) => [mount.target, mount.readOnly])).toEqual([["/workspace/.serena/cache", false]]);
    expect(inside[0]!.source).toContain("writable-0");
    expect(inside[0]!.source.startsWith(w.workspace)).toBe(false);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
    expect(git(w.workspace, "log", "-1", "--format=%s")).toBe("initial");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  /** The job spec line the worker received for an agent run. */
  const received = async (streams: Streamed[]) => JSON.parse(await receivedLine(streams)) as Record<string, unknown>;

  test("AC-7.2: the job spec names the folders only when the run has some, and a spec without them still parses", async () => {
    const streams: Streamed[] = [];
    const none = await world({ onStream: (label, bytes) => streams.push({ label, bytes }) });
    expect((await none.run(claudeResult())).status).toBe("pass");
    const without = await received(streams);
    expect("writableFolders" in without).toBe(false);
    expect(agentSpecSchema.parse(without).writableFolders).toEqual([]);

    const sent: Streamed[] = [];
    const some = await world({ mcpServers: docs(), onStream: (label, bytes) => sent.push({ label, bytes }) });
    await some.podman.imageHas("docs-server");
    expect((await some.run(`${write(some)}; ${claudeResult()}`)).status).toBe("pass");
    expect((await received(sent)).writableFolders).toEqual([".serena/cache"]);
  });

  test("AC-7.2: a workspace-write run gets the folder too", async () => {
    const w = await world({ mcpServers: docs() });
    await w.podman.imageHas("docs-server");
    expect((await w.run(`${write(w)}; ${claudeResult()}`)).status).toBe("pass");
    const [argv] = await agentRun(w);
    expect(volumes(argv!).find((mount) => mount.target === "/workspace/.serena/cache")).toMatchObject({ readOnly: false });
    expect(volumes(argv!).find((mount) => mount.target === "/workspace")!.readOnly).toBe(false);
  });

  test("AC-17.1: the commit the agent makes with git add -A holds none of the folder's files, and nothing of it comes back", async () => {
    const w = await world({ mcpServers: docs() });
    await w.podman.imageHas("docs-server");
    const script = `${write(w)}; echo code > src.txt; git add -A; git -c user.name=Test -c user.email=test@example.com commit -qm work; ${claudeResult()}`;
    expect((await w.run(script)).status).toBe("pass");
    expect(await w.note("exclude")).toContain("/.serena/cache/\n");
    expect(git(w.workspace, "show", "--stat", "--format=", "HEAD")).toContain("src.txt");
    expect(git(w.workspace, "show", "--stat", "--format=", "HEAD")).not.toContain("index");
    expect(git(w.workspace, "ls-files")).not.toContain(".serena");
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
    expect(existsSync(path.join(w.workspace, ".serena", "cache", "index"))).toBe(false);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-17.2: an uncommitted file comes back and the folder's files do not", async () => {
    const w = await world({ mcpServers: docs() });
    await w.podman.imageHas("docs-server");
    expect((await w.run(`${write(w)}; echo todo > todo.txt; ${claudeResult()}`)).status).toBe("pass");
    expect(existsSync(path.join(w.workspace, "todo.txt"))).toBe(true);
    expect(existsSync(path.join(w.workspace, ".serena", "cache", "index"))).toBe(false);
    expect(git(w.workspace, "status", "--porcelain")).toBe("?? todo.txt");
  });

  test("AC-18.2: a failed run leaves nothing of the folder on the worker either", async () => {
    const w = await world({ mcpServers: docs() });
    await w.podman.imageHas("docs-server");
    const error = await failure(w.run(`${write(w)}; exit 1`));
    expect(error.message).toContain("exited with code 1");
    expect(await w.note("written")).toBe("x\n");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(await folderFiles(w)).toEqual([]);
    expect(existsSync(path.join(w.workspace, ".serena", "cache", "index"))).toBe(false);
  });

  test("AC-18.1: nothing of the folder is left on the worker after a read-only or a workspace-write run", async () => {
    const w = await world({ mcpServers: docs() });
    await w.podman.imageHas("docs-server");
    expect((await w.run(`${write(w)}; ${claudeResult()}`, { agents: ["reviewer"] })).status).toBe("pass");
    expect(await w.note("written")).toBe("x\n");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(await folderFiles(w)).toEqual([]);
    expect((await w.run(`${write(w)}; ${claudeResult()}`)).status).toBe("pass");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(await folderFiles(w)).toEqual([]);
    expect(existsSync(path.join(w.workspace, ".serena", "cache", "index"))).toBe(false);
  });

  test("AC-18.2: a run whose worker connection is cut leaves nothing of the folder on the worker", async () => {
    const w = await world({ mcpServers: docs(), connection: SHORT_LEASE });
    await w.podman.imageHas("docs-server");
    const running = failure(w.run(`${write(w)}; touch ${w.seen}/ready; exec sleep 100`));
    await w.noted("ready");
    expect(await w.note("written")).toBe("x\n");
    w.cut();
    const error = await running;
    expect(error).toBeInstanceOf(InfrastructureError);
    w.restore();
    await waitUntil(async () => (await w.leftovers()).folders.length === 0);
    expect(await folderFiles(w)).toEqual([]);
    expect(existsSync(path.join(w.workspace, ".serena", "cache", "index"))).toBe(false);
  });
});

describe("a session that goes on elsewhere", () => {
  const RECORDS = { kaveh: '"$CLAUDE_CONFIG_DIR/projects/-workspace', codex: '"$CODEX_HOME/sessions/2026' } as const;
  const FILES = { kaveh: "s1.jsonl", codex: "rollout-s1.jsonl" } as const;
  const codexEnd = (changes?: Record<string, unknown>) => `while [ "$1" != "-o" ]; do shift; done; printf '%s' '${result(changes)}' > "$2"; ${print({ type: "thread.started", thread_id: "s1" })}`;
  const end = { kaveh: (changes?: Record<string, unknown>) => claudeResult("s1", changes), codex: codexEnd };
  const stored = (w: Awaited<ReturnType<typeof world>>, agent: "kaveh" | "codex") => (agent === "kaveh" ? path.join(w.claudeConfig, "projects/-workspace") : path.join(w.codexHome, "sessions/2026"));

  /** A run that leaves a commit and a loose file, asks a question and gets its answer. */
  async function asked(w: Awaited<ReturnType<typeof world>>, agent: "kaveh" | "codex") {
    const record = RECORDS[agent];
    const running = w.run([
      "cat > /dev/null", commit("done.txt", "half"), "echo loose > loose.txt", `mkdir -p ${record}"; echo '{"turn":1}' > ${record}/${FILES[agent]}"`,
      `touch ${w.seen}/asking; ${w.wait("asked")}`, end[agent]({ outcome: "failure", status: "needs-input", summary: "Asked", reason: "Which?" }),
    ].join("\n"), { agents: [agent] });
    await w.noted("asking");
    const question = w.store.openQuestion({ issueId: "i1", runId: w.runsOf().at(-1)!.id, prompt: "Which?", reason: "need it", options: [] });
    await w.tell("asked");
    expect((await running).status).toBe("pending");
    w.store.answerQuestion(question.id, "web", { answer: "That one" });
  }
  /** The run after it: what it finds of the first one, and that it adds its own turn. */
  const goesOn = (w: Awaited<ReturnType<typeof world>>, agent: "kaveh" | "codex") => [
    `cat > ${w.seen}/prompt; echo "$@" > ${w.seen}/arguments; cat loose.txt done.txt ${RECORDS[agent]}/${FILES[agent]}" > ${w.seen}/found`,
    `echo '{"turn":2}' >> ${RECORDS[agent]}/${FILES[agent]}"`, end[agent](),
  ].join("\n");

  for (const agent of ["kaveh", "codex"] as const) {
    for (const place of ["another worker"] as const) {
      test(`${agent === "kaveh" ? "Claude Code" : "Codex"}: a question asked on one worker is answered on ${place}, with the session and the uncommitted files`, async () => {
        const w = await world({ connection: { machines: { pi: MACHINE, other: MACHINE } } });
        await asked(w, agent);
        await w.replaceWorker();
        expect(await w.run(goesOn(w, agent), { agents: [agent], resumed: true })).toMatchObject({ status: "pass" });
        expect(await w.note("found")).toBe('loose\nhalf\n{"turn":1}\n');
        expect(await w.note("arguments")).toContain(agent === "kaveh" ? "--resume s1" : "resume");
        expect(await w.note("arguments")).toContain("s1");
        expect(await w.note("prompt")).toContain("That one");
        expect(await contents(stored(w, agent))).toEqual({ [FILES[agent]]: '{"turn":1}\n{"turn":2}\n' });
        expect(w.onWorkers().map(({ machine }) => (machine?.kind === "worker" ? machine.name : "")).sort()).toEqual(place === "another worker" ? ["other", "pi"] : ["pi"]);
      });
    }

    test(`${agent === "kaveh" ? "Claude Code" : "Codex"}: a damaged session starts a new one with the answer, and the run says so`, async () => {
      const w = await world();
      await asked(w, agent);
      await writeFile(path.join(stored(w, agent), FILES[agent]), '{"turn":');
      expect((await w.run(`cat > ${w.seen}/prompt; echo "$@" > ${w.seen}/arguments; ${end[agent]()}`, { agents: [agent], resumed: true })).status).toBe("pass");
      expect(await w.note("arguments")).not.toContain("resume");
      expect(await w.note("prompt")).toContain("Do it.");
      expect(await w.note("prompt")).toContain("That one");
      expect(w.store.listRunEvents(w.runsOf()[0]!.id).filter(({ type }) => type === "session").map(({ payload }) => payload)).toEqual([{ sessionId: "s1", resumed: false, reason: "its record is damaged" }]);
      expect(w.store.listConversationMessages("i1").some(({ message }) => message.includes("cannot be resumed (its record is damaged)"))).toBe(true);
    });
  }

  test("a rejected result whose session is damaged is corrected in a new session that is told why", async () => {
    const w = await world();
    const invalid = print({ type: "result", session_id: "s1", structured_output: { bad: true }, usage: {} });
    const first = `touch ${w.seen}/corrected; mkdir -p ${RECORDS.kaveh}"; echo cut > ${RECORDS.kaveh}/s1.jsonl"; ${invalid}; exit 0`;
    const outcome = await w.run(`cat > ${w.seen}/prompt; if [ ! -e ${w.seen}/corrected ]; then ${first}; fi; echo "$@" > ${w.seen}/arguments; ${claudeResult()}`);
    expect(outcome.status).toBe("pass");
    expect(await w.note("arguments")).not.toContain("--resume");
    const prompt = await w.note("prompt");
    expect(prompt).toContain("Do it.");
    expect(prompt).toContain("An earlier result of this run was rejected: ");
    expect(prompt).toContain("outcome");
  });

  test("a run whose code cannot come back leaves the stored session as it was, and the next one goes on from there", async () => {
    const w = await world();
    await asked(w, "kaveh");
    const before = git(w.workspace, "rev-parse", "HEAD");
    const record = RECORDS.kaveh;
    // Its repository is broken when it ends, so there is no code to send.
    const error = await failure(w.run(`cat > /dev/null; echo '{"turn":"lost"}' >> ${record}/s1.jsonl"; rm -rf .git/objects; ${claudeResult()}`, { resumed: true }));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(before);
    expect(await contents(stored(w, "kaveh"))).toEqual({ "s1.jsonl": '{"turn":1}\n' });
    expect((await w.run(goesOn(w, "kaveh"), { resumed: true })).status).toBe("pass");
    expect(await w.note("found")).toBe('loose\nhalf\n{"turn":1}\n');
  });
});

describe("the PATH of an agent run on a worker (#992)", () => {
  const SENTINEL = "/sentinel-992/host-bin";
  const EXPLICIT = "/opt/image/bin:/opt/extra";

  /** A world whose coordinator and worker (one process here) both have a folder on PATH that no image has. */
  async function sentinelWorld(options: Options = {}) {
    const streams: Streamed[] = [];
    const w = await world({ ...options, onStream: (label, bytes) => streams.push({ label, bytes }) });
    process.env.PATH = `${SENTINEL}:${process.env.PATH}`;
    /** The engine's arguments and the variables of the one container a harness ran in. */
    const container = async () => {
      const runs = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
      expect(runs).toHaveLength(1);
      const [argv] = runs as [string[]];
      const environment = (await w.podman.environments())[argv[argv.indexOf("--name") + 1]!]!;
      expect(variableArguments(argv)).toEqual([]);
      expect(JSON.stringify([argv, environment])).not.toContain(SENTINEL);
      return environment;
    };
    const spec = async () => {
      const line = await receivedLine(streams);
      expect(line).not.toContain(SENTINEL);
      return agentSpecSchema.parse(JSON.parse(line));
    };
    return { ...w, container, spec };
  }

  test("AC-2.1: a Claude Code job names no PATH, and keeps its other variables", async () => {
    const w = await sentinelWorld();
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    const { environment } = await w.spec();
    expect(environment).not.toHaveProperty("PATH");
    expect(environment).toMatchObject({ HOME: expect.any(String), SHELL: expect.any(String), CONVEYOR_RUN_ID: w.runsOf()[0]!.id });
  });

  test("AC-2.2: a Codex job names no PATH", async () => {
    const w = await sentinelWorld();
    expect((await w.run(CODEX_RESULT, { agents: ["codex"] })).status).toBe("pass");
    const spec = await w.spec();
    expect(spec.environment).not.toHaveProperty("PATH");
    expect(spec.environment).toMatchObject({ HOME: expect.any(String), CONVEYOR_RUN_ID: w.runsOf()[0]!.id });
    expect(spec.arguments.length).toBeGreaterThan(0);
  });

  test("AC-3.1: the worker gives the run's container no PATH", async () => {
    const w = await sentinelWorld();
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    const environment = await w.container();
    expect(environment).not.toHaveProperty("PATH");
    expect(environment).toMatchObject({ HOME: expect.any(String), CLAUDE_CONFIG_DIR: expect.any(String), CONVEYOR_RUN_ID: w.runsOf()[0]!.id });
  });

  test("AC-3.1: the worker adds no PATH of its own to a job without one", async () => {
    const w = await sentinelWorld();
    await writeFile(w.dir("scenario.sh"), "cat > /dev/null; echo ran\n");
    const [artifacts, home, scratch] = ["job", "job/home", "job-scratch"].map(w.dir) as [string, string, string];
    await Promise.all([home, scratch].map((directory) => mkdir(directory, { recursive: true })));
    const prepared = await w.execution.agent({
      filesystem: { command: "claude", env: {}, workspace: w.workspace, artifacts, home, scratch },
      directory: path.join(artifacts, "net"),
      network: { httpsHosts: [], controlPlaneHosts: [] },
      container: {
        engine: "podman", image: { reference: "example.com/app:1", pull: "missing" }, graceMs: 2_000, stateLocations: [],
        remote: { job: "a".repeat(32), repositoryId: "repo", itemId: "i1", stageId: "implementation", stepId: "implement", branch: BRANCH, baseBranch: "main", harness: "claude-code", emptyFolders: [], programs: {} },
      },
      launch: ({ command }) => ({ argv: [command], environment: { HOME: home, MARK: "from the job" } }),
    });
    const child = prepared.start("");
    expect(await new Response(child.stdout).text()).toBe("ran\n");
    expect(await child.exited).toBe(0);
    await prepared.close();
    const environment = await w.container();
    expect(environment.MARK).toBe("from the job");
    expect(environment).not.toHaveProperty("PATH");
  });

  test("AC-6.2: a PATH set to a value goes with the job and reaches the container as written", async () => {
    const w = await sentinelWorld({ root: { environment: { PATH: EXPLICIT } } });
    // The container's PATH holds nothing here, so the scenario only uses what its shell has built in.
    expect((await w.run(`while read -r _; do :; done; ${claudeResult()}`)).status).toBe("pass");
    expect((await w.spec()).environment.PATH).toBe(EXPLICIT);
    expect((await w.container()).PATH).toBe(EXPLICIT);
  });
});

describe("services of an agent run on a worker", () => {
  type World = Awaited<ReturnType<typeof world>>;
  const service = (extra: Record<string, unknown> = {}) => ({
    image: { reference: "example.com/db:1" }, ports: [5432], environment: {}, readiness: { command: ["true"], interval: "1s", timeout: "5s" }, values: {}, ...extra,
  });
  const ask = (port: number) => `bash -c "exec 3<>/dev/tcp/127.0.0.1/${port}; cat <&3"`;
  /** What the agent's shell command at port 5432 gets, as the harness runs a command: through the shell prefix. */
  const command = (text: string) => `"$CLAUDE_CODE_SHELL_PREFIX" '${text}'`;
  const using = { services: { postgres: service() }, stage: { services: ["postgres"] } };
  const served = async (w: World) => w.podman.serves("example.com/db:1", { ports: [5432], reply: "pong" });
  const runsOf = async (w: World, prefix: string) => (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith(prefix)));
  const filesOf = async (w: World, pod: string) => {
    const found: string[] = [];
    for (const entry of await readdir(w.config.settings.artifacts, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isFile() && (await readFile(file, "utf8")).includes(pod)) found.push(file);
    }
    return found;
  };

  test("AC-2.1 the agent's shell commands reach a listed service on 127.0.0.1, in the run's pod", async () => {
    const w = await world(using);
    await served(w);
    const running = w.run(`cat > /dev/null\n${command(ask(5432))} > ${w.seen}/reach\n${w.wait("go")}\n${claudeResult()}`);
    await w.noted("reach");
    const [pod] = await w.podman.pods();
    // The harness, its service and the run network's holder, which is a member of the pod.
    expect(await w.podman.members(pod!)).toHaveLength(3);
    expect(await runsOf(w, "conveyor-service-")).toHaveLength(1);
    await w.tell("go");
    expect((await running).status).toBe("pass");
    expect(await w.note("reach")).toBe("pong");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-2.2 an agent run uses its stage's list, and a stage that lists none starts no service", async () => {
    const w = await world({ services: { postgres: service() } });
    await served(w);
    const running = w.run(`cat > /dev/null\n${command(ask(5432))} > ${w.seen}/reach 2>/dev/null || true\n${w.wait("go")}\n${claudeResult()}`);
    await w.noted("reach");
    const [pod] = await w.podman.pods();
    expect(await w.podman.members(pod!)).toHaveLength(2);
    await w.tell("go");
    expect((await running).status).toBe("pass");
    expect(await w.note("reach")).toBe("");
    const calls = await w.podman.calls();
    expect(await runsOf(w, "conveyor-service-")).toEqual([]);
    expect(calls.filter((call) => call[0] === "exec")).toEqual([]);
  });

  test("AC-2.3 an agent job's services are validated as a script job's", () => {
    const base = { job: "a", image: { reference: "example.com/app:1", pull: "missing" }, harness: "claude-code", releaseManifest: null, arguments: [], environment: {}, writable: false, home: "/h", scratch: "/s", result: null, emptyFolders: [], files: [], programs: {}, httpsHosts: [], controlPlaneHosts: [], mcpPort: null, relay: null, resources: {}, graceMs: 1 };
    const valid = { name: "postgres", image: { reference: "example.com/db:1", pull: "missing" }, ports: [5432], environment: { A: "b" }, readiness: { command: ["pg_isready"], intervalMs: 1000, timeoutMs: 60000 }, resources: { memory: 1073741824, cpus: 1 }, values: { DATABASE_URL: "x" } };
    expect(agentSpecSchema.safeParse({ ...base, services: [valid] }).success).toBe(true);
    const without = agentSpecSchema.safeParse(base);
    expect(without.success && without.data.services).toEqual([]);
    const accepted = (services: unknown[]) => agentSpecSchema.safeParse({ ...base, services }).success;
    for (const bad of [
      { extra: 1 }, { ports: [0] }, { ports: [65536] }, { ports: [1.5] }, { ports: [80, 80] }, { name: "" }, { name: "../x" }, { name: "a b" },
      { image: { reference: "--privileged", pull: "missing" } }, { image: { reference: "a b", pull: "missing" } },
      { readiness: { ...valid.readiness, command: [] } }, { readiness: { ...valid.readiness, command: [""] } }, { readiness: { ...valid.readiness, intervalMs: 0 } }, { readiness: { ...valid.readiness, timeoutMs: -1 } },
      { resources: { memory: -1 } }, { environment: { "": "x" } }, { environment: { "A=B": "x" } }, { environment: { A: 1 } }, { values: { "": "x" } }, { values: { "A=B": "x" } }, { values: { A: 1 } },
    ]) expect([bad, accepted([{ ...valid, ...bad }])]).toEqual([bad, false]);
    expect(accepted([valid, { ...valid, name: "other" }])).toBe(false);
    expect(accepted([valid, { ...valid, ports: [1] }])).toBe(false);
  });

  test("AC-3.3 the harness starts only after every service is ready", async () => {
    const w = await world({ services: ({ seen }) => ({ postgres: service({ readiness: { command: ["sh", "-c", `test -e ${seen}/ready`], interval: "100ms", timeout: "20s" } }) }), stage: { services: ["postgres"] } });
    // The readiness limits and pauses are the test's clock; it moves only once the service is ready.
    setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    jest.useFakeTimers();
    // The pause between two checks is the one timer of exactly the interval; it is counted when it is set.
    let pauses = 0;
    const timers = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 100) pauses += 1;
      return timers(handler, ms, ...args);
    }) as typeof setTimeout;
    try {
      const running = w.run(`cat > /dev/null\n${claudeResult()}`);
      const checks = async () => (await w.podman.calls()).filter((call) => call[0] === "exec").length;
      // The first check fails (the file is not there) and the scheduler waits for the clock; no harness has started.
      await waitUntil(async () => (await checks()) === 1);
      expect(await runsOf(w, "conveyor-service-")).toHaveLength(1);
      expect(await w.starts()).toBe(0);
      expect(await runsOf(w, "conveyor-agent-")).toEqual([]);
      // The clock reaches the interval once the pause is set: the service is checked again, still not ready, and still no harness.
      await waitUntil(() => pauses >= 1);
      await advance(100);
      await waitUntil(async () => (await checks()) === 2);
      expect(await w.starts()).toBe(0);
      expect(await runsOf(w, "conveyor-agent-")).toEqual([]);
      await w.tell("ready");
      expect((await settle(running, 100)).status).toBe("pass");
    } finally {
      globalThis.setTimeout = timers;
      jest.useRealTimers();
      setSystemTime();
    }
    expect(await w.starts()).toBe(1);
  });

  test("AC-4.5 a service that is never ready ends the run as a setup failure that names it, before the harness starts", async () => {
    const w = await world({ services: { postgres: service({ readiness: { command: ["false"], interval: "200ms", timeout: "2s" } }) }, stage: { services: ["postgres"] } });
    // The service's own limit is on the test's clock, which moves until the run ended.
    const error = await onControlledClock(() => failure(w.run(claudeResult())), 100);
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("postgres");
    expect(await w.starts()).toBe(0);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  const withValues = { services: { postgres: service({ values: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres" } }) }, stage: { services: ["postgres"] } };

  test("AC-5.3 the harness and the commands it runs both see the connection values", async () => {
    const w = await world(withValues);
    const outcome = await w.run(`cat > /dev/null\nprintenv DATABASE_URL > ${w.seen}/harness\n${command("printenv DATABASE_URL")} > ${w.seen}/command\n${claudeResult()}`);
    expect(outcome.status).toBe("pass");
    expect(await w.note("harness")).toBe("postgres://postgres:test@127.0.0.1:5432/postgres\n");
    expect(await w.note("command")).toBe("postgres://postgres:test@127.0.0.1:5432/postgres\n");
  });

  test("AC-5.4 Codex's commands get them through its environment policy", async () => {
    const w = await world(withValues);
    const outcome = await w.run(`cat > /dev/null\nprintf '%s\\n' "$@" > ${w.seen}/args\ncat "$CODEX_HOME/config.toml" > ${w.seen}/configuration\n${CODEX_RESULT}`, { agents: ["codex"] });
    expect(outcome.status).toBe("pass");
    // The value is in the run's private Codex home, never in the arguments of Codex or of the engine.
    const value = "postgres://postgres:test@127.0.0.1:5432/postgres";
    expect(await w.note("args")).not.toContain(value);
    expect(JSON.stringify(await w.podman.calls())).not.toContain(value);
    expect(await w.note("configuration")).toContain(`"DATABASE_URL"="${value}"`);
  });

  test("AC-6.3 the file of an agent run holds the pod, its container and the service, and no value or credential", async () => {
    const w = await world({ services: { postgres: service({ environment: { POSTGRES_PASSWORD: "pw-s3cret-1" }, values: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres" } }) }, stage: { services: ["postgres"] } });
    expect((await w.run(`cat > /dev/null\nprintenv CLAUDE_CODE_OAUTH_TOKEN > ${w.seen}/placeholder\n${claudeResult()}`)).status).toBe("pass");
    const [create] = await podCalls(w, "create");
    const files = await filesOf(w, flag(create!, "--name")!);
    expect(files).toHaveLength(1);
    const text = await readFile(files[0]!, "utf8");
    const document = parse(text) as { name: string; services: Record<string, { image: string; ports?: string[]; environment?: string[] }> };
    expect(document.name).toBe(flag(create!, "--name")!);
    expect(document.services.postgres).toMatchObject({ image: "example.com/db:1", ports: ["5432"], environment: ["POSTGRES_PASSWORD"] });
    expect(Object.values(document.services).map(({ image }) => image).sort()).toEqual(["example.com/app:1", "example.com/db:1"]);
    const placeholder = (await w.note("placeholder")).trim();
    expect(placeholder).not.toBe("");
    for (const value of ["pw-s3cret-1", "postgres://", SECRET, placeholder]) expect(text).not.toContain(value);
  });

  test("AC-7.6 the services' memory counts toward the run's: a run that does not fit waits, and one that does runs", async () => {
    const big = await world({ services: { postgres: service({ resources: { memory: "4GiB" } }) }, stage: { services: ["postgres"], resources: { memory: "5GiB" } } });
    expect(await big.run(claudeResult())).toMatchObject({ status: "pending", message: "Waiting for a worker: no worker gives a job 9216 MiB of memory" });
    expect(await big.starts()).toBe(0);
    expect((await big.podman.calls()).filter((call) => call[0] === "pod" && call[1] === "create")).toEqual([]);
    const small = await world({ services: { postgres: service({ resources: { memory: "2GiB" } }) }, stage: { services: ["postgres"], resources: { memory: "5GiB" } } });
    expect((await small.run(`cat > /dev/null\n${claudeResult()}`)).status).toBe("pass");
  });
});

describe("an agent run whose container reached its process limit", () => {
  const CRASH = "cat > /dev/null; echo crashed >&2; exit 133";
  const LIMIT = /process limit/i;
  const harnesses = [["Claude Code", "kaveh"], ["Codex", "codex"]] as const;

  test("AC-1.1 AC-2.1: a harness that then exits non-zero fails with an error that says so and names the limit, and nothing is left", async () => {
    for (const [name, agent] of harnesses) {
      const w = await world();
      await w.podman.reachesProcessLimit({ limit: 512 });
      const error = await failure(w.run(CRASH, { agents: [agent] }));
      expect(error.message).toMatch(LIMIT);
      expect(error.message).toContain("512");
      expect(error.message).toContain(`${name} exited with code 133`);
      expect(error.message).not.toBe(`${name} exited with code 133: crashed`);
      expect(error.message).not.toMatch(/interrupted|timed out/);
      expect(w.runsOf().map(({ status }) => status)).toEqual(["failed"]);
      expect(await w.leftovers()).toEqual(NOTHING);
    }
  });

  test("AC-1.2: the limit named is the one the container had", async () => {
    const messages: string[] = [];
    for (const limit of [2048, 4096]) {
      const w = await world();
      await w.podman.reachesProcessLimit({ limit });
      messages.push((await failure(w.run("cat > /dev/null; exit 139"))).message);
    }
    expect(messages[0]).toMatch(LIMIT);
    expect(messages[0]).toContain("2048");
    expect(messages[0]).not.toContain("4096");
    expect(messages[1]).toMatch(LIMIT);
    expect(messages[1]).toContain("4096");
    expect(messages[1]).not.toContain("2048");
  });

  test("AC-1.3: a crash with no output at all is still named", async () => {
    const w = await world();
    await w.podman.reachesProcessLimit({ limit: 512 });
    const error = await failure(w.run("exit 139"));
    expect(error.message).toMatch(LIMIT);
    expect(error.message).toContain("512");
    expect(error.message).not.toMatch(/exited with code 139$/);
  });

  test("AC-5.1: a harness that exits non-zero on a container that never reached it keeps today's error", async () => {
    for (const [name, agent] of harnesses) {
      const w = await world();
      const error = await failure(w.run(CRASH, { agents: [agent] }));
      expect(error.message).toBe(`${name} exited with code 133: crashed`);
      expect(error.message).not.toMatch(/process limit|pids/i);
    }
  });

  test("AC-5.2: a zero count is no limit, and a limit reached by an earlier run does not reach a later one", async () => {
    const w = await world();
    await w.podman.reachesProcessLimit({ limit: 512, count: 0 });
    const zero = await failure(w.run(CRASH));
    await w.podman.reachesProcessLimit({ limit: 512 });
    const reached = await failure(w.run(CRASH));
    await w.podman.staysUnderProcessLimit();
    const later = await failure(w.run(CRASH));
    expect(zero.message).toBe("Claude Code exited with code 133: crashed");
    expect(reached.message).toMatch(LIMIT);
    expect(reached.message).toContain("512");
    expect(later.message).toBe("Claude Code exited with code 133: crashed");
  });

  test("AC-5.3: an interrupted run keeps its interrupted error", async () => {
    const w = await world();
    const stop = new AbortController();
    const interrupted = failure(w.run(`cat > /dev/null; touch ${w.seen}/ready; exec sleep 100`, { signal: stop.signal }));
    await w.noted("ready");
    stop.abort();
    const error = await interrupted;
    expect(error.message).toContain("interrupted");
    expect(error.message).not.toMatch(/process limit|pids/i);
  });

  test("AC-6.1: a harness that still finishes successfully is a success", async () => {
    for (const [scenario, agent] of [[`cat > /dev/null; ${claudeResult()}`, "kaveh"], [CODEX_RESULT, "codex"]] as const) {
      const w = await world();
      await w.podman.reachesProcessLimit({ limit: 512 });
      const outcome = await w.run(scenario, { agents: [agent] });
      expect(outcome.status).toBe("pass");
      expect(JSON.stringify(outcome)).not.toMatch(/process limit/i);
      expect(w.runsOf().map(({ status }) => status)).toEqual(["succeeded"]);
      expect(await w.leftovers()).toEqual(NOTHING);
    }
  });

  test("AC-6.2: a harness that reports its own failure while exiting 0 keeps that failure", async () => {
    const w = await world();
    await w.podman.reachesProcessLimit({ limit: 512 });
    const bad = print({ type: "result", session_id: "s1", structured_output: { version: 1, outcome: "nonsense" }, usage: {} });
    const error = await failure(w.run(`cat > /dev/null; ${bad}`));
    expect(error.message).toContain("Claude Code structured output failed validation");
    expect(error.message).not.toMatch(/process limit/i);
  });
});

describe("an agent run whose container had a process killed for memory", () => {
  const CODEX = CODEX_RESULT;
  const scenarios = [["kaveh", `cat > /dev/null; ${claudeResult()}`], ["codex", CODEX]] as const;
  const warnings = (w: Awaited<ReturnType<typeof world>>) => w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "step.memoryKilled");
  const FEEDBACK = { from: { stage: "implementation", taskInstanceId: "pushed" }, message: "Workspace has uncommitted changes" };
  /** Records the prompt the harness reads on its stdin. */
  const recording = (name: string, rest: string) => `cat > ${"$SEEN"}/${name}; ${rest}`;

  /** The job's limit, which the warning carries. */
  const limited = () => world({ root: { resources: { memory: "64MiB" } } });

  const successfulRun = async (agent: string, scenario: string) => {
    const w = await limited();
    await w.podman.killsForMemory({ count: 2 });
    const outcome = await w.run(scenario, { agents: [agent] });
    expect(outcome.status).toBe("pass");
    expect(JSON.stringify(outcome)).not.toMatch(/memory/i);
    const runs = w.runsOf();
    expect(runs.map(({ status }) => status)).toEqual(["succeeded"]);
    expect(warnings(w).map(({ payload }) => payload)).toEqual([{ executionId: expect.any(String), kind: "agent", runId: runs[0]!.id, stage: "implementation", memory: 64 * 1024 ** 2, peak: 60 * 1024 ** 2 }]);
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(existsSync(path.join(w.workspace, "oom"))).toBe(false);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  };

  test("AC-4.3: the harness runs through the memory-capture wrapper with a capture folder of its own, and a kill seen only there is still reported", async () => {
    const w = await world();
    // No cgroup is made: only the record the container wrote itself tells of the kill.
    await w.podman.killsForMemory();
    const outcome = await w.run(`cat > /dev/null; ${claudeResult()}`);
    expect(outcome.status).toBe("pass");
    expect(warnings(w).map(({ payload }) => payload)).toMatchObject([{ kind: "agent", runId: w.runsOf()[0]!.id }]);
    const [run] = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    const tail = run!.slice(run!.indexOf("example.com/app:1") + 1);
    expect(commandOf("podman", tail)).toContain("--output-format");
    const sources = run!.flatMap((argument, index) => (run![index - 1] === "--volume" ? [argument.split(":")[0]!] : []));
    const capture = run!.find((argument) => argument.endsWith(`:${MEMORY_CAPTURE_TARGET}`))!.split(":")[0]!;
    // Only a folder made for the capture is mounted: neither the run's private folder (it holds the environment file) nor a parent of it.
    expect(path.basename(capture)).toMatch(/^conveyor-agent-.*\.capture$/);
    for (const source of sources) {
      if (source !== capture) expect(path.resolve(capture).startsWith(`${path.resolve(source)}/`)).toBe(false);
    }
    expect(existsSync(capture)).toBe(false);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-4.4, AC-5.3: the record of an agent run is still there after the exit cleanup has run to its end, for a run that exits 0 and for one that exits 3, and the watch removes it once read", async () => {
    for (const exit of [0, 3]) {
      const w = await world();
      await w.podman.killsForMemory();
      await writeFile(w.dir("scenario.sh"), `cat > /dev/null; echo ran; exit ${exit}\n`);
      const [artifacts, home, scratch] = ["job", "job/home", "job-scratch"].map(w.dir) as [string, string, string];
      await Promise.all([home, scratch].map((directory) => mkdir(directory, { recursive: true })));
      const prepared = await localBackend.agent({
        filesystem: { command: "claude", env: {}, workspace: w.workspace, artifacts, home, scratch },
        directory: path.join(artifacts, "net"),
        network: { httpsHosts: [], controlPlaneHosts: [] },
        container: { engine: "podman", image: { reference: "example.com/app:1", pull: "missing" }, graceMs: 2_000, stateLocations: [] },
        launch: ({ command }) => ({ argv: [command], environment: { HOME: home } }),
      });
      const watch = prepared.container!.watchProcessLimit!();
      const child = prepared.start("");
      expect(await new Response(child.stdout).text()).toBe("ran\n");
      expect(await child.exited).toBe(exit);
      // The close the process's exit already started, awaited to its end: nothing of the run is left but the record.
      await prepared.close();
      await watch.finish();
      expect({ exit, killed: watch.killedForMemory, peak: watch.memoryPeak }).toEqual({ exit, killed: true, peak: 62914560 });
      expect((await readdir(path.join(artifacts, "net")).catch(() => [])).filter((name) => name.endsWith(".capture"))).toEqual([]);
    }
  });

  test("AC-10.1: a successful run passes the agent step for Claude Code and for Codex", async () => {
    await successfulRun("kaveh", scenarios[0][1]);
    await successfulRun("codex", scenarios[1][1]);
  });

  test("AC-11.2: a successful run of either harness leaves exactly one warning naming its run, and a run without a kill none", async () => {
    await successfulRun("codex", scenarios[1][1]);
    await successfulRun("kaveh", scenarios[0][1]);
    const w = await world();
    await w.run(`cat > /dev/null; ${claudeResult()}`);
    expect(warnings(w)).toEqual([]);
  });

  test("AC-15.2: a successful kaveh run leaves nothing of the engine in the worktree", () => successfulRun("kaveh", scenarios[0][1]));

  test("AC-15.2: a successful codex run leaves nothing of the engine in the worktree", () => successfulRun("codex", scenarios[1][1]));

  test("AC-12.1, AC-15.2: a crash after a kill fails with its exit code and leaves one warning", async () => {
    for (const agent of ["kaveh", "codex"]) {
      const w = await limited();
      await w.podman.killsForMemory();
      const error = await failure(w.run("cat > /dev/null; echo crashed >&2; exit 133", { agents: [agent] }));
      expect(error.message).toContain("exited with code 133");
      expect(error.message).toContain("a process in its container was killed because memory ran out");
      expect(error.message).not.toMatch(/container ran out of memory/i);
      const runs = w.runsOf();
      expect(runs.map(({ status }) => status)).toEqual(["failed"]);
      // The run's stored failure says it too, beside the exit it came from.
      expect(JSON.stringify(runs[0])).toMatch(/exited with code 133[^"]*a process in its container was killed because memory ran out/i);
      expect(warnings(w).map(({ payload }) => payload)).toMatchObject([{ kind: "agent", runId: runs[0]!.id, memory: 64 * 1024 ** 2, peak: 60 * 1024 ** 2 }]);
      expect(git(w.workspace, "status", "--porcelain")).toBe("");
    }
  });

  test("AC-5.1: a crash with exit 3 after a kill names the exit and the kill, and leaves one warning with the limit and the peak", async () => {
    const w = await limited();
    await w.podman.killsForMemory({ record: "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\n", peak: "62914560\n" });
    const error = await failure(w.run("cat > /dev/null; exit 3"));
    expect(error.message).toContain("exited with code 3");
    expect(error.message).toContain("a process in its container was killed because memory ran out");
    expect(error.message).not.toMatch(/container ran out of memory/i);
    const runs = w.runsOf();
    expect(runs.map(({ status }) => status)).toEqual(["failed"]);
    expect(warnings(w).map(({ payload }) => payload)).toEqual([{ executionId: expect.any(String), kind: "agent", runId: runs[0]!.id, stage: "implementation", memory: 64 * 1024 ** 2, peak: 60 * 1024 ** 2 }]);
    expect(existsSync(path.join(w.workspace, "oom"))).toBe(false);
    expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  test("AC-12.1: a blocked result after a kill keeps its outcome and leaves one warning", async () => {
    const w = await world();
    await w.podman.killsForMemory();
    const outcome = await w.run(`cat > /dev/null; ${claudeResult("s1", { status: "blocked", outcome: "failure", reason: "needs a decision" })}`);
    expect(outcome.status).toBe("fail");
    expect(warnings(w)).toHaveLength(1);
  });

  test("AC-13.1, AC-13.2: the next run is told about the kill once, and only for the run right after it", async () => {
    const w = await world();
    const prompts = async (name: string) => (await w.note(name)).toString();
    await w.podman.killsForMemory();
    await w.run(recording("prompt-1", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-1" });
    await w.podman.staysWithinMemory();
    await w.run(recording("prompt-2", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-2", attempt: 2, feedback: FEEDBACK });
    const second = await prompts("prompt-2");
    expect(second).toContain(FEEDBACK.message);
    expect(second).toContain("was killed because memory ran out");
    expect(second).not.toMatch(/memory limit/i);
    expect(second).toMatch(/previous run/i);
    await w.run(recording("prompt-3", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-3", attempt: 3, feedback: FEEDBACK });
    expect(await prompts("prompt-3")).not.toMatch(/memory ran out|memory limit|killed/i);
    expect(warnings(w)).toHaveLength(1);
  });

  test("AC-13.1: a previous run that crashed after a kill gives the same note", async () => {
    const w = await world();
    await w.podman.killsForMemory();
    await failure(w.run("cat > /dev/null; exit 133", { key: "key-1" }));
    await w.podman.staysWithinMemory();
    await w.run(recording("prompt-2", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-2", attempt: 2, feedback: FEEDBACK });
    expect(await w.note("prompt-2")).toMatch(/previous run[\s\S]*memory ran out|memory ran out[\s\S]*previous run/i);
  });

  test("AC-13.1: a retry after a crash that left no feedback of its own is told about the kill", async () => {
    const w = await world();
    await w.podman.killsForMemory();
    await failure(w.run("cat > /dev/null; exit 133", { key: "key-1" }));
    await w.podman.staysWithinMemory();
    await w.run(recording("prompt-2", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-2", attempt: 2 });
    expect(await w.note("prompt-2")).toMatch(/previous run[\s\S]*memory ran out|memory ran out[\s\S]*previous run/i);
    await w.run(recording("prompt-3", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-3", attempt: 3 });
    expect(await w.note("prompt-3")).not.toMatch(/memory ran out|memory limit|killed/i);
  });

  test("AC-13.2: the prompt of a run after a kill-free run is the one a world without any kill builds", async () => {
    const promptAfter = async (killedBefore: boolean) => {
      const w = await world();
      if (killedBefore) await w.podman.killsForMemory();
      await w.run(claudeResult(), { key: "key-1" });
      await w.podman.staysWithinMemory();
      await w.run(recording("prompt-2", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-2", attempt: 2, feedback: FEEDBACK });
      await w.run(recording("prompt-3", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-3", attempt: 3, feedback: FEEDBACK });
      return { second: await w.note("prompt-2"), third: await w.note("prompt-3") };
    };
    const clean = await promptAfter(false);
    const after = await promptAfter(true);
    // The kill-free run in between ends the note: the prompt that follows is the one a world without any kill builds (but for its own folders and times).
    const same = (text: string) => text.replace(/cv-rem-\w+/g, "world").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "time").replace(/[0-9a-f]{40}/g, "sha").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "id").replace(/\s+/g, " ");
    expect(clean.second).not.toMatch(/memory ran out/i);
    // The feedback block as the code before this change built it (taken from the prompt of that code), byte for byte.
    const BASELINE_FEEDBACK = `  "attempt": 2,\n  "feedback": {\n    "from": {\n      "stage": "implementation",\n      "taskInstanceId": "pushed"\n    },\n    "message": "Workspace has uncommitted changes"\n  },\n  "handover": {`;
    expect(clean.second).toContain(BASELINE_FEEDBACK);
    expect(clean.third).toContain(BASELINE_FEEDBACK.replace('"attempt": 2', '"attempt": 3'));
    expect(after.third).toContain(BASELINE_FEEDBACK.replace('"attempt": 2', '"attempt": 3'));
    expect(same(after.third)).toBe(same(clean.third));
  });

  test("AC-13.2: without any kill the prompt has no note", async () => {
    const w = await world();
    await w.run(recording("prompt-1", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-1" });
    await w.run(recording("prompt-2", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-2", attempt: 2, feedback: FEEDBACK });
    const prompt = await w.note("prompt-2");
    expect(prompt).toContain(FEEDBACK.message);
    expect(prompt).not.toMatch(/memory ran out|memory limit|killed/i);
  });

  test("AC-16.2, AC-17.2, AC-25.1: a repository's oom file keeps its content and its place", async () => {
    const w = await world();
    await w.podman.killsForMemory();
    await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
    await w.run(`cat > /dev/null; ${claudeResult()}`);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
    expect(git(w.workspace, "status", "--porcelain")).toBe("?? oom");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    await w.run(`cat > /dev/null; ${claudeResult()}`, { key: "key-2" });
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("precious contents\n");
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });

  test("AC-26.1: a tracked oom file of the repository, with no kill, is no diagnosis for a success or a crash", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "tracked original\n");
    git(w.workspace, "add", "oom");
    git(w.workspace, "commit", "-qm", "oom");
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    expect((await failure(w.run("cat > /dev/null; exit 133", { key: "key-2" }))).message).not.toMatch(/memory/i);
    await w.run(recording("prompt-3", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-3", attempt: 2, feedback: FEEDBACK });
    expect(await w.note("prompt-3")).not.toMatch(/memory ran out|memory limit|killed/i);
    expect(warnings(w)).toEqual([]);
    expect(await readFile(path.join(w.workspace, "oom"), "utf8")).toBe("tracked original\n");
  });

  test("AC-20.1, AC-26.1: a SIGKILL or an oom file without a kill is no diagnosis", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "oom"), "precious contents\n");
    const error = await failure(w.run("cat > /dev/null; kill -9 $$"));
    expect(error.message).not.toMatch(/memory/i);
    await failure(w.run("cat > /dev/null; exit 133", { key: "key-2" }));
    await w.run(recording("prompt-3", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-3", attempt: 2, feedback: FEEDBACK });
    expect(await w.note("prompt-3")).not.toMatch(/memory ran out|memory limit|killed/i);
    expect(warnings(w)).toEqual([]);
  });

  test("AC-21.2: of two runs in their containers at the same time only the one whose container was killed has a warning", async () => {
    const w = await world();
    // Both harnesses are in their containers at the same time; the engine's stand-in kills only the container whose command line holds "codex".
    const both = `cat > /dev/null; touch ${w.seen}/in-$$; while [ "$(ls ${w.seen} | grep -c '^in-')" -lt 2 ]; do sleep 0.02; done; case "$0" in *codex*) ${CODEX};; *) ${claudeResult()};; esac`;
    await w.podman.killsForMemory({ only: ["codex"] });
    // Two items: one item's runs take turns on its working folder.
    w.store.upsertIssue({ id: "i2", repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://example.com/8", title: "Other", body: "Body", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    w.store.recordWorkspace({ id: "w2", enrollmentId: w.store.activateEnrollment("i2").id, path: w.workspace, branch: BRANCH, status: "active" });
    const [killedRun, otherRun] = await Promise.all([
      w.run(both, { agents: ["codex"], key: "key-a" }),
      w.run(both, { agents: ["kaveh"], key: "key-b", issueId: "i2" }),
    ]);
    expect(killedRun.status).toBe("pass");
    expect(otherRun.status).toBe("pass");
    const runOf = (issue: string, key: string) => w.store.listRunsForExecution(issue, "implementation", "producer", key)[0]!.id;
    expect(warnings(w).map(({ payload }) => (payload as { runId: string }).runId)).toEqual([runOf("i1", "key-a")]);
    expect(w.store.events().read({ issueId: "i2" }).filter((event) => event.type === "step.memoryKilled")).toEqual([]);
    expect(runOf("i2", "key-b")).not.toBe(runOf("i1", "key-a"));
    // The other item is told nothing of a memory kill in its next run.
    await w.podman.staysWithinMemory();
    await w.run(recording("prompt-i2", claudeResult()).replaceAll("$SEEN", w.seen), { key: "key-c", attempt: 2, issueId: "i2", feedback: FEEDBACK });
    expect(await w.note("prompt-i2")).not.toMatch(/memory ran out|memory limit|killed/i);
  });

  test("AC-21.2: an agent run and a script step in their containers at the same time: only the killed one is diagnosed", async () => {
    const meet = `touch ${"${SEEN}"}/in-$$; while [ "$(ls ${"${SEEN}"}/ | grep -c '^in-')" -lt 2 ]; do sleep 0.02; done`;
    for (const killed of ["script", "agent"] as const) {
      const w = await world();
      await w.podman.killsForMemory({ only: [killed === "script" ? "conveyor-script" : "codex"] });
      const [run, scripted] = await Promise.all([
        w.run(`cat > /dev/null; ${meet.replaceAll("${SEEN}", w.seen)}; ${CODEX}`, { agents: ["codex"], key: "key-a" }),
        w.script(`cat > /dev/null; ${meet.replaceAll("${SEEN}", w.seen)}; exit 3`, { key: "step" }).then((outcome) => outcome as unknown, (error: Error) => error),
      ]) as [{ status: string }, unknown];
      expect(run.status).toBe("pass");
      const warned = warnings(w).map(({ payload }) => payload as { kind: string });
      if (killed === "script") {
        // The script step stopped for memory; the agent run beside it has no warning.
        expect(warned.map(({ kind }) => kind)).toEqual(["script"]);
        expect(scripted).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
      } else {
        expect(warned.map(({ kind }) => kind)).toEqual(["agent"]);
        expect((scripted as Error).message).toContain("process exited with code 3");
        expect((scripted as Error).message).not.toMatch(/memory/i);
      }
    }
  });

  test("AC-21.2, AC-22.1: of two runs only the one whose container was killed has a warning, and the run after it none", async () => {
    // Runs of one item share its working folder and take turns on it; the engine kills only the container of the Codex run.
    const w = await world();
    await w.podman.killsForMemory({ only: ["codex"] });
    await w.run(CODEX, { agents: ["codex"], key: "key-codex" });
    const codexRun = w.runsOf()[0]!.id;
    await w.run(`cat > /dev/null; ${claudeResult()}`, { agents: ["kaveh"], key: "key-claude" });
    expect(w.runsOf()).toHaveLength(2);
    expect(warnings(w).map(({ payload }) => (payload as { runId: string }).runId)).toEqual([codexRun]);
    await w.podman.staysWithinMemory();
    await w.run(`cat > /dev/null; ${claudeResult()}`, { key: "key-3" });
    expect(warnings(w)).toHaveLength(1);
  });
});
