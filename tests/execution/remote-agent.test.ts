import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Harness } from "../../src/harness/types";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { runClaudeCode } from "../../src/plugins/claude-code/claude-code";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { claudeSessionProblem } from "../../src/plugins/claude-code/sessions";
import { piSessionProblem } from "../../src/plugins/pi/agent-directory";
import { piHarness } from "../../src/plugins/pi/harness";
import { runPi } from "../../src/plugins/pi/pi";
import { runCodex } from "../../src/plugins/codex/codex";
import { codexSessionProblem } from "../../src/plugins/codex/home";
import { codexProfile } from "../../src/plugins/codex/profile";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { InfrastructureError, runTask } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { cliGit } from "../../src/workspace/git";
import { assistant, installFakePi, installPassThroughBwrap, piEvents } from "../support/fake-pi";
import { BRANCH, git, NOTHING, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";
import { until } from "../support/worker-world";

setDefaultTimeout(60_000);
const registry = createTaskRegistry();
const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
});

const SECRET = "the-real-login";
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

interface Options extends RemoteWorldOptions {
  /** Gives the world a controlled pi (an agent `pi`), built by this function from the folder the test shares with it. */
  pi?: (seen: string) => string;
  placement?: unknown;
  mcpServers?: Record<string, unknown>;
}

/** The item's `agent.run` with the real runners, whose executables run a shell script each test gives. */
async function world({ placement = "remote", mcpServers, pi, ...options }: Options = {}) {
  const piRoot = pi ? await mkdtemp(path.join(tmpdir(), "cv-pi-")) : undefined;
  if (piRoot) cleanups.push(() => rm(piRoot, { recursive: true, force: true }));
  const piCommand = piRoot ? path.join(piRoot, "bin", "pi") : undefined;
  const w = await remoteWorld(cleanups, {
    harnesses: { "claude-code": "2.1.0", codex: "0.50.0", ...(pi ? { pi: "1.5.2" } : {}) },
    ...options,
    ...(piCommand ? { runners: { pi: { type: "pi", command: piCommand } }, workerHarnesses: { pi: piCommand } } : {}),
    agents: {
      kaveh: {}, reviewer: { extra: { workspaceAccess: "read-only" } }, codex: { harness: "codex" }, ...(pi ? { pi: { harness: "pi" } } : {}),
    },
    root: { placement, ...(mcpServers ? { mcpServers } : {}), ...options.root },
  });
  const dir = (name: string) => path.join(w.base, name);
  const [bin, claudeConfig, codexHome] = ["harness-bin", "claude-config", "codex-home"].map(dir) as [string, string, string];
  await Promise.all([bin, claudeConfig, codexHome, dir("state/artifacts")].map((directory) => mkdir(directory, { recursive: true })));
  for (const name of ["claude", "codex"]) {
    await writeFile(path.join(bin, name), `#!/bin/sh\nset -e\necho started >> ${w.seen}/starts\n. ${dir("scenario.sh")}\n`);
    await chmod(path.join(bin, name), 0o755);
  }
  // First, so that a harness installed on this machine is never started.
  process.env.PATH = `${bin}:${process.env.PATH}`;
  await writeFile(path.join(claudeConfig, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: Date.now() + 86_400_000 } }));
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: SECRET }));
  const conveyor = dir("conveyor");
  await writeFile(conveyor, "#!/bin/sh\n");
  await chmod(conveyor, 0o755);
  const piHome = dir("pi-home");
  if (pi) {
    await mkdir(piHome, { recursive: true });
    await installFakePi(piRoot!, pi(w.seen));
    await installPassThroughBwrap(bin);
  }
  const instructions = dir("instructions.md");
  await writeFile(instructions, "Do it.");
  for (const agent of Object.values(w.config.agents)) agent.instructions = instructions;

  const { store } = w;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: w.repository, configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title: "Fix it", body: "Body", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.recordWorkspace({ id: "w1", enrollmentId: store.activateEnrollment("i1").id, path: w.workspace, branch: BRANCH, status: "active" });

  // Conveyor's tools, at the socket the service serves them on.
  const toolCalls: string[] = [];
  const tools = Bun.serve({ unix: mcpSocketPath(w.config.settings.artifacts), fetch: async (request) => { toolCalls.push(await request.text()); return new Response("answered"); } });
  cleanups.push(() => tools.stop(true));

  const harnesses: Record<string, Harness> = {
    "claude-code": { id: "claude-code", capabilities: { sessionResume: true }, profile: claudeCodeProfile, sessionProblem: ({ sessionId }) => claudeSessionProblem({ sessionId, env: { CLAUDE_CONFIG_DIR: claudeConfig } }), run: (input) => runClaudeCode({ ...input, env: { ...input.env, CLAUDE_CONFIG_DIR: claudeConfig } }) },
    codex: { id: "codex", capabilities: { sessionResume: true }, profile: codexProfile, sessionProblem: ({ sessionId }) => codexSessionProblem({ sessionId, env: { CODEX_HOME: codexHome } }), run: (input) => runCodex({ ...input, env: { ...input.env, CODEX_HOME: codexHome } }) },
  };
  if (pi) harnesses.pi = { ...piHarness, sessionProblem: ({ sessionId }) => piSessionProblem({ sessionId, env: { PI_CODING_AGENT_DIR: piHome } }), run: ({ answeredQuestion: _answered, ...input }) => runPi({ ...input, env: { ...input.env, PI_CODING_AGENT_DIR: piHome } }) };
  const deps = {
    store, config: w.config, items: {}, git: cliGit, execution: w.execution, harnesses, issueId: "i1", sourceGuidance: "",
    workspaces: { create: async () => ({ path: w.workspace, branch: BRANCH, baseRevision: "0".repeat(40) }), restore: async () => undefined, ensureScratch: async (folder: string) => { await mkdir(`${folder}.tmp`, { recursive: true }); }, remove: async () => undefined },
    repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" },
    delivery: async () => ({ pullRequest: null, checks: [] }),
    mcp: { create: async ({ runId }: { runId: string }) => {
      const context = path.join(w.config.settings.artifacts, runId, "mcp-context.json");
      await mkdir(path.dirname(context), { recursive: true });
      await writeFile(context, JSON.stringify({ runId }), { mode: 0o600 });
      return { configuration: { command: conveyor, args: ["__mcp", "--context", context] }, close: () => undefined };
    } },
  } as unknown as TaskDeps;
  const run = async (scenario: string, { agents = ["kaveh"], signal, resumed = false }: { agents?: string[]; signal?: AbortSignal; resumed?: boolean } = {}) => {
    await writeFile(dir("scenario.sh"), `${scenario}\n`);
    return runTask(registry.require("agent.run"), {
      context: { run: { stage: "implementation", attempt: 1, feedback: null, taskInstanceId: "implement", stageEpoch: 1, maxAttempts: 3, enteredAt: "2026-01-01T00:00:00Z" } },
      deps: { ...deps, ...(signal ? { signal } : {}) }, config: { agents },
      instance: { id: "implement", stage: "implementation", idempotencyKey: "key-1", resumed },
    });
  };
  const tool = (name: string, input: unknown) => runTask(registry.require(name), {
    context: {}, deps, config: undefined, input, instance: { id: name, stage: "implementation", idempotencyKey: name, resumed: false },
  });
  const starts = async () => (await readFile(path.join(w.seen, "starts"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const note = (name: string) => readFile(path.join(w.seen, name), "utf8");
  const noted = (name: string) => until(() => existsSync(path.join(w.seen, name)));
  /** A step of a scenario that waits for `tell(name)`. */
  const wait = (name: string) => `while [ ! -e ${w.seen}/${name} ]; do sleep 0.02; done`;
  return { ...w, dir, claudeConfig, codexHome, piHome, toolCalls, run, tool, starts, note, noted, wait, tell: (name: string) => writeFile(path.join(w.seen, name), ""), runsOf: () => store.listRunsForStage("i1", "implementation", "producer") };
}

/** A bare origin that has the base branch, known to the item's worktree. */
async function withOrigin(w: Awaited<ReturnType<typeof world>>) {
  const origin = w.dir("origin.git");
  git(w.base, "init", "-q", "--bare", "-b", "main", origin);
  git(w.repository, "remote", "add", "origin", origin);
  git(w.repository, "push", "-q", "origin", "main");
  git(w.repository, "fetch", "-q", "origin");
  return origin;
}

/** What the configuration allows on a worker. */
const MACHINE = { repositories: ["repo"], publicRepositories: false, labels: [] };

const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);

describe("an agent run on a worker", () => {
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
    expect(w.executions()).toEqual([{
      id: expect.any(String), itemId: "i1", stageId: "implementation", stepId: "implement", kind: "agent", runId: w.runsOf()[0]!.id,
      machine: { kind: "worker", workerId: w.identity.workerId, name: "pi" }, startedAt: expect.any(String), finishedAt: expect.any(String), outcome: "done",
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

    const stop = new AbortController();
    const interrupted = failure(w.run(`cat > /dev/null; ${commit("two.txt", "two")}; touch ${w.seen}/ready; exec sleep 100`, { signal: stop.signal }));
    await w.noted("ready");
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
    const w = await world({ connection: { heartbeatMs: 25, leaseMs: 400 } });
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

  test("an agent that prefers a worker runs here when none fits", async () => {
    const w = await world({ placement: "prefer-remote", noWorker: true });
    expect((await w.run(`cat > /dev/null; ${claudeResult()}`)).status).toBe("pass");
    expect(w.onWorkers()).toEqual([]);
    // It ran on the coordinator, with no lease and no worker named.
    expect(w.executions()).toMatchObject([{ kind: "agent", machine: { kind: "coordinator" }, outcome: "done" }]);
    expect(w.store.workers().activeLeases()).toEqual([]);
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
    for (const place of ["another worker", "this host"] as const) {
      test(`${agent === "kaveh" ? "Claude Code" : "Codex"}: a question asked on one worker is answered on ${place}, with the session and the uncommitted files`, async () => {
        const w = await world({ connection: { machines: { pi: MACHINE, other: MACHINE } } });
        await asked(w, agent);
        await w.replaceWorker();
        if (place === "this host") w.config.settings.placement = "local";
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

describe("a pi session that goes on elsewhere", () => {
  const FIRST = "2026-11-13T10-00-00-000Z_s1.jsonl";
  const NONCE = "nonce-4f7a";
  const ASKED = JSON.stringify({ version: 1, outcome: "failure", status: "needs-input", summary: "Asked", reason: "Which?", metrics: {}, artifacts: [] });
  const DONE = result();

  /** A pi that records what it was given in `seen`, writes or appends its session record and ends as the test says through files in `seen`. */
  const controlledPi = (seen: string) => `
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
const seen = ${JSON.stringify(seen)};
const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const flagged = (name) => existsSync(seen + "/" + name);
const prompt = await Bun.stdin.text();
const session = value("--session");
const sessions = value("--session-dir");
writeFileSync(seen + "/arguments", args.join("\\n"));
writeFileSync(seen + "/prompt", prompt);
writeFileSync(seen + "/sessions", readdirSync(sessions).sort().map((name) => name + "\\n").join(""));
const home = process.env.HOME;
const leaks = [];
for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const text = readFileSync(entry.parentPath + "/" + entry.name, "utf8");
  for (const marker of ["private-other", "operator"]) if (text.includes(marker)) leaks.push(entry.name + ":" + marker);
}
writeFileSync(seen + "/leaks", leaks.join("\\n"));
if (session) {
  writeFileSync(seen + "/read", readFileSync(session, "utf8"));
  appendFileSync(session, '{"turn":2}\\n');
  if (flagged("mischief")) {
    writeFileSync(sessions + "/2026-11-13T10-00-00-000Z_other.jsonl", "forged");
    writeFileSync(sessions + "/2026-11-13T10-00-00-000Z_fresh.jsonl", "fresh");
  }
} else {
  const name = flagged("name") ? readFileSync(seen + "/name", "utf8") : "s1";
  appendFileSync(sessions + "/2026-11-13T10-00-00-000Z_" + name + ".jsonl", JSON.stringify({ turn: 1, nonce: ${JSON.stringify(NONCE)} }) + "\\n");
  if (!flagged("finish")) {
    writeFileSync(seen + "/asking", "");
    while (!flagged("asked")) await Bun.sleep(20);
  }
}
const answer = session || !flagged("finish") ? ${JSON.stringify(piEvents("s1", [assistant(ASKED)]))} : ${JSON.stringify(piEvents("s1", [assistant(DONE)]))};
process.stdout.write((session ? ${JSON.stringify(piEvents("s1", [assistant(DONE)]))} : answer) + "\\n");
`;

  type World = Awaited<ReturnType<typeof world>>;
  const piWorld = (options: Options = {}) => world({ pi: controlledPi, ...options });
  const stored = (w: World) => path.join(w.piHome, "conveyor-sessions");
  const runPiStep = (w: World, resumed = false) => w.run("", { agents: ["pi"], resumed });

  /** The first run: it leaves a record and a commit, a question is opened and answered, and the step waits. */
  async function asked(w: World, answer = "That one") {
    const running = runPiStep(w);
    await w.noted("asking");
    const question = w.store.openQuestion({ issueId: "i1", runId: w.runsOf().at(-1)!.id, prompt: "Which?", reason: "need it", options: [] });
    await w.tell("asked");
    expect((await running).status).toBe("pending");
    w.store.answerQuestion(question.id, "web", { answer });
  }
  const workers = (w: World) => w.onWorkers().map(({ machine }) => (machine?.kind === "worker" ? machine.name : "")).sort();
  /** What the resumed pi was given: the record it read, its prompt, and where `--session` pointed. */
  async function resumedWith(w: World) {
    const arguments_ = (await w.note("arguments")).split("\n");
    return { read: await w.note("read"), prompt: await w.note("prompt"), session: arguments_[arguments_.indexOf("--session") + 1]! };
  }
  const answered = async (w: World) => {
    const found = await resumedWith(w);
    expect(found.prompt).toContain("That one");
    expect(found.prompt).toContain("Which?");
    expect(found.prompt).toContain("Your question was answered");
    expect(found.prompt).not.toContain("Do it.");
    expect(found.session).toMatch(/\.pi\/agent\/sessions\/.*_s1\.jsonl$/);
    return found;
  };
  const notFresh = (w: World) => {
    expect(w.runsOf().flatMap(({ id }) => w.store.listRunEvents(id)).filter(({ type, payload }) => type === "session" && (payload as { resumed?: boolean }).resumed === false)).toEqual([]);
    expect(w.store.listConversationMessages("i1").some(({ message }) => message.includes("cannot be resumed"))).toBe(false);
  };
  const line = (turn: number) => `{"turn":${turn}${turn === 1 ? `,"nonce":"${NONCE}"` : ""}}\n`;

  test("a question asked on this host is answered on a worker that reads the record written before it, and what it adds comes back", async () => {
    const w = await piWorld({ placement: "local" });
    await asked(w);
    expect(w.onWorkers()).toEqual([]);
    w.config.settings.placement = "remote";
    expect(await runPiStep(w, true)).toMatchObject({ status: "pass" });
    expect(workers(w)).toEqual(["pi"]);
    const found = await answered(w);
    expect(found.read).toBe(line(1));
    notFresh(w);
    expect(await contents(stored(w))).toEqual({ [FIRST]: line(1) + line(2) });
    expect(await piSessionProblem({ sessionId: "s1", env: { PI_CODING_AGENT_DIR: w.piHome } })).toBeNull();
  });

  test("a question asked on a worker is answered on this host, which holds the record the worker wrote", async () => {
    const w = await piWorld();
    await asked(w);
    expect(workers(w)).toEqual(["pi"]);
    expect(await contents(stored(w))).toEqual({ [FIRST]: line(1) });
    expect(await piSessionProblem({ sessionId: "s1", env: { PI_CODING_AGENT_DIR: w.piHome } })).toBeNull();
    w.config.settings.placement = "local";
    expect(await runPiStep(w, true)).toMatchObject({ status: "pass" });
    expect(workers(w)).toEqual(["pi"]);
    expect((await answered(w)).read).toBe(line(1));
    notFresh(w);
    expect(await contents(stored(w))).toEqual({ [FIRST]: line(1) + line(2) });
  });

  test("a question asked on one worker is answered on another that never held anything of the first run", async () => {
    const w = await piWorld({ connection: { machines: { pi: MACHINE, other: MACHINE } } });
    await asked(w);
    await w.replaceWorker();
    expect(await runPiStep(w, true)).toMatchObject({ status: "pass" });
    expect(workers(w)).toEqual(["other", "pi"]);
    expect((await answered(w)).read).toBe(line(1));
    notFresh(w);
    expect(await contents(stored(w))).toEqual({ [FIRST]: line(1) + line(2) });
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("the worker gets the resumed session's record and nothing of another session or of the operator's own", async () => {
    const w = await piWorld({ placement: "local" });
    await asked(w);
    await mkdir(path.join(w.piHome, "sessions"), { recursive: true });
    await writeFile(path.join(stored(w), "2026-11-13T10-00-00-000Z_other.jsonl"), "private-other");
    await writeFile(path.join(w.piHome, "sessions", FIRST), "operator");
    await w.tell("mischief");
    w.config.settings.placement = "remote";
    expect(await runPiStep(w, true)).toMatchObject({ status: "pass" });
    expect(workers(w)).toEqual(["pi"]);
    expect(await w.note("sessions")).toBe(`${FIRST}\n`);
    expect((await resumedWith(w)).read).toBe(line(1));
    expect(await w.note("leaks")).toBe("");
    // What the pi wrote there: its own record is replaced, another's is not, and a new one is kept.
    expect(await contents(stored(w))).toEqual({
      [FIRST]: line(1) + line(2), "2026-11-13T10-00-00-000Z_other.jsonl": "private-other", "2026-11-13T10-00-00-000Z_fresh.jsonl": "fresh",
    });
    expect(await readFile(path.join(w.piHome, "sessions", FIRST), "utf8")).toBe("operator");
    expect(existsSync(path.join(w.piHome, "auth.json"))).toBe(false);
    expect(existsSync(path.join(w.piHome, "models.json"))).toBe(false);
  });

  test("a record whose session id merely ends with the resumed one is not taken for it, even when it is newer", async () => {
    const w = await piWorld({ placement: "local" });
    await asked(w);
    await writeFile(path.join(stored(w), "2027-01-01T00-00-00-000Z_x_s1.jsonl"), "other-session");
    w.config.settings.placement = "remote";
    expect(await runPiStep(w, true)).toMatchObject({ status: "pass" });
    expect(await w.note("sessions")).toBe(`${FIRST}\n`);
    expect((await resumedWith(w)).read).toBe(line(1));
    expect(await readFile(path.join(stored(w), "2027-01-01T00-00-00-000Z_x_s1.jsonl"), "utf8")).toBe("other-session");
  });

  test("a run on a worker that starts a new session gets no record, and what it creates comes back beside the others", async () => {
    const w = await piWorld({ placement: "remote" });
    await mkdir(stored(w), { recursive: true });
    await writeFile(path.join(stored(w), FIRST), "old-s1");
    await writeFile(path.join(stored(w), "2026-11-13T10-00-00-000Z_other.jsonl"), "old-other");
    await w.tell("finish");
    await w.tell("name");
    await writeFile(path.join(w.seen, "name"), "fresh");
    expect(await runPiStep(w)).toMatchObject({ status: "pass" });
    expect(workers(w)).toEqual(["pi"]);
    expect(await w.note("sessions")).toBe("");
    expect(await w.note("arguments")).not.toContain("--session\n");
    expect(await contents(stored(w))).toEqual({
      [FIRST]: "old-s1", "2026-11-13T10-00-00-000Z_other.jsonl": "old-other", "2026-11-13T10-00-00-000Z_fresh.jsonl": line(1),
    });
  });
});
