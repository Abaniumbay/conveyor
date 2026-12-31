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

  test("a read-only agent gets a read-only working folder, and what it does there changes nothing here", async () => {
    const w = await world();
    const outcome = await w.run(`cat > /dev/null; ${commit("new.txt", "unwanted")}; ${claudeResult()}`, { agents: ["reviewer"] });
    expect(outcome.status).toBe("pass");
    const [argv] = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
    expect(argv!.find((argument) => argument.includes(":/workspace:"))).toEndWith(":/workspace:ro");
    expect(git(w.workspace, "log", "-1", "--format=%s")).toBe("initial");
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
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
});

describe("a worker that is away, lost or missing", () => {

  test("a worker without the harness is not chosen: the item waits and no run is recorded", async () => {
    const w = await world({ harnesses: { codex: "0.50.0" } });
    expect(await w.run(claudeResult())).toMatchObject({ status: "pending", message: "Waiting for a worker: no worker has the harness claude-code" });
    expect(w.runsOf()).toEqual([]);
    expect(w.onWorkers()).toEqual([]);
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

  /** The job spec line the worker received for an agent run. */
  const received = async (streams: Streamed[]) => JSON.parse(await receivedLine(streams)) as Record<string, unknown>;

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
  }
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

  const withValues = { services: { postgres: service({ values: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres" } }) }, stage: { services: ["postgres"] } };
});

describe("an agent run whose container reached its process limit", () => {
  const CRASH = "cat > /dev/null; echo crashed >&2; exit 133";
  const LIMIT = /process limit/i;
  const harnesses = [["Claude Code", "kaveh"], ["Codex", "codex"]] as const;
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

  test("AC-10.1: a successful run passes the agent step for Claude Code and for Codex", async () => {
    await successfulRun("kaveh", scenarios[0][1]);
    await successfulRun("codex", scenarios[1][1]);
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
});
