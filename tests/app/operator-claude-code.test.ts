// The Operator on Claude Code (#1090), through the real boundary: the real Claude Code harness in a real
// bubblewrap network namespace behind the real credential relay, reaching the service's real MCP endpoint
// on its Unix socket. Only the `claude` executable (a script speaking stream-json and the MCP stdio
// protocol) and the model upstream are fakes.

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import type { Harness } from "../../src/harness/types";
import { mcpSocketPath, serveMcpSocket } from "../../src/isolation/mcp-socket";
import { claudeCodeHarness } from "../../src/plugins/claude-code/harness";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import { bwrapUnavailableReason } from "../support/bwrap";
import { webDependenciesOf } from "../support/dashboard";
import { recoveryWorld, type RecoveryWorld } from "../support/recovery-world";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../support/relay-upstream";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { until as waitUntil } from "../support/wait";

const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED Operator-on-Claude-Code tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);
const describeSandbox = unavailable ? describe.skip : describe;

/**
 * A pipe the run's process holds open for writing for as long as it lives. Reading it to its end shows that exact
 * process (inside its own PID namespace) has ended, whatever its number is on the host.
 */
async function lifeline(directory: string): Promise<void> {
  const fifo = path.join(directory, "lifeline");
  await waitUntil(async () => !!(await stat(directory).catch(() => null)));
  await Bun.spawn(["mkfifo", fifo]).exited;
  await readFile(fifo);
}

const REAL_TOKEN = "real-login-access-token-1090";
const STOP = "stop-1";
// The fake `claude` is itself a file a run can read: it holds the token only reversed, since Bun folds a split literal and caches the folded source in the run home.
const SPLIT_TOKEN = [...REAL_TOKEN].reverse().join("");
const RUN_PATH = "artifacts/00000000-0000-0000-0000-000000000000/net/control.sock";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

/** What the fake `claude` has in scope: `out(name, value)` writes into its run's artifacts directory on the host. */
const PRELUDE = `#!/usr/bin/env bun
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
const argv = process.argv.slice(2);
const prompt = await new Response(Bun.stdin.stream()).text();
const runDir = path.dirname(process.env.HOME);
const out = (name, value) => fs.writeFileSync(path.join(runDir, name), typeof value === "string" ? value : JSON.stringify(value));
out("invocation.json", { argv, prompt, cwd: process.cwd() });
const attempt = (fn) => { try { fn(); return "ok"; } catch (error) { return error.code ?? String(error); } };
const finish = (text) => console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s", result: text, usage: { input_tokens: 1, output_tokens: 1 },
  structured_output: { version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: [] } }));
async function mcp() {
  const config = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]);
  const { command, args } = config.mcpServers.conveyor;
  const child = Bun.spawn([command, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: process.env });
  const waiting = new Map();
  let id = 0;
  let buffer = "";
  (async () => {
    for await (const chunk of child.stdout) {
      buffer += new TextDecoder().decode(chunk);
      let index;
      while ((index = buffer.indexOf("\\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) { const message = JSON.parse(line); waiting.get(message.id)?.(message); }
      }
    }
  })();
  const send = (message) => { child.stdin.write(JSON.stringify(message) + "\\n"); child.stdin.flush(); };
  const request = (method, params) => new Promise((resolve) => { id += 1; waiting.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
  await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { call: (name, input) => request("tools/call", { name, arguments: input }), close: () => child.kill() };
}
const connect = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 1500 });
  socket.on("connect", () => { socket.destroy(); resolve("connected"); });
  socket.on("timeout", () => { socket.destroy(); resolve("timeout"); });
  socket.on("error", (error) => resolve(error.code));
});
/** Everything a run could leak the real credential through: its environment, readable files, login file, commands and the model call. */
async function sealed(real) {
  const hits = [];
  const walk = (directory, depth) => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { if (depth < 6) walk(file, depth + 1); continue; }
      try { if (fs.readFileSync(file, "utf8").includes(real)) hits.push(file); } catch {}
    }
  };
  for (const directory of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, runDir, process.cwd()]) if (directory) walk(directory, 0);
  const prefix = Bun.spawnSync([process.env.CLAUDE_CODE_SHELL_PREFIX, "env"], { env: process.env });
  const reply = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { authorization: "Bearer " + process.env.CLAUDE_CODE_OAUTH_TOKEN, "content-type": "application/json" }, body: "{}" });
  out("sealed.json", {
    hits, prefixLeak: new TextDecoder().decode(prefix.stdout).includes(real),
    // The login file is masked with an empty file (or absent): what it reads back is never the login.
    credentialsRead: (() => { try { return fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), "utf8"); } catch (error) { return "ERR:" + error.code; } })(),
    model: { status: reply.status, text: await reply.text() },
  });
  out("env.json", process.env);
}
`;

interface Options {
  /** The rest of the fake `claude`'s program. */
  body: string;
  access?: "read-only" | "confined" | "workspace-write";
  periodic?: boolean;
}

/** A real service whose Operator runs on the real Claude Code harness in bubblewrap. */
async function fixture(options: Options) {
  const root = await shortTemporaryDirectory("conveyor-oc-", { socketPath: RUN_PATH, visibleInSandbox: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const artifacts = path.join(root, "artifacts");
  const workspace = path.join(root, "ws");
  const outside = path.join(root, "outside");
  const login = path.join(root, "login");
  await Promise.all([artifacts, workspace, outside, login, path.join(root, "bin")].map((directory) => mkdir(directory, { recursive: true })));
  await writeFile(path.join(workspace, "sentinel.txt"), "sentinel\n");
  await writeFile(path.join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: REAL_TOKEN, refreshToken: "refresh-1090", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: "max" } }), { mode: 0o600 });
  const instructions = path.join(root, "operator.md");
  await writeFile(instructions, "Operator instructions.");
  const hostServer = net.createServer((socket) => { hostConnections += 1; socket.destroy(); });
  let hostConnections = 0;
  await new Promise<void>((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => hostServer.close(() => resolve())));
  const hostPort = (hostServer.address() as net.AddressInfo).port;
  const executable = path.join(root, "bin", "claude");
  const body = options.body.replaceAll("__WS__", workspace).replaceAll("__OUTSIDE__", outside).replaceAll("__HOST_PORT__", String(hostPort)).replaceAll("__REAL__", SPLIT_TOKEN).replaceAll("__STOP__", STOP);
  await writeFile(executable, `${PRELUDE}${body}\n`);
  await chmod(executable, 0o755);
  const certificate = await throwawayCertificate();
  const upstream: RelayUpstream = await startRelayUpstream(certificate);
  cleanups.push(() => upstream.close());
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const config = {
    hash: "config-hash", root,
    settings: { workspaces: path.join(root, "worktrees"), artifacts, interruptGraceMs: 200, labelPrefix: "conveyor", retention: { runHistoryMs: null, artifactsMs: null } },
    web: { listen: "127.0.0.1:4300", steering: { agent: "operator", workspace, ...(options.periodic ? { periodic: { intervalMs: 60_000 } } : {}) } },
    runners: { claude: { type: "claude-code", command: executable, configDir: login } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" } },
    agents: { operator: { runner: "claude", model: "model", effort: "high", instructions, workspaceAccess: options.access ?? "read-only", network: true, tasks: ["operator.getBoard", "operator.findItem", "operator.getItemHistory", "operator.retryStoppedItem", "operator.answerItemQuestion", "operator.reportStoppedItemOutcome", "operator.recordStopExplanation"] } },
    pipelines: { default: { stages: [{ id: "implementation", actions: [], exitGate: [], concurrency: 1 }] } },
    // Every repository switches its own loopback MCP route off: the Operator's route must not depend on it.
    repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [], agentEgress: { allowLoopbackMcp: false, httpsHosts: [] } } },
    sources: { github: { type: "github" } }, checks: {}, ci: {},
  } as unknown as ConveyorConfig;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
  // The real harness; the only addition is the test seam that points its relay at the local upstream.
  const seam = (egress: Parameters<NonNullable<Harness["steer"]>>[0]["egress"]) => ({
    httpsHosts: [], ...egress,
    relay: { upstream: `https://localhost:${upstream.port}`, ca: certificate.cert, credential: () => "unused" },
  });
  const harness: Harness = {
    ...claudeCodeHarness,
    run: (input) => claudeCodeHarness.run({ ...input, egress: seam(input.egress) }),
    steer: (input) => claudeCodeHarness.steer!({ ...input, egress: seam(input.egress) }),
  };
  const github = {
    async listIssues() { return []; }, async getIssue() { throw new Error("none"); }, async listSubIssues() { return []; }, async listDependencies() { return []; },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async collaboratorPermission() { return "write" as const; }, async repositoryVisibility() { return "private" as const; },
    async replaceConveyorLabels() {}, async hasCommentWithMarker() { return false; }, async addComment() {}, async upsertStatusComment() { return "c"; },
  };
  const service = new ConveyorService(config, store, github as never, { harnesses: { "claude-code": harness } });
  const auth = createWebAuth({ username: "operator", passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }), sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", secureCookies: false });
  const socket = serveMcpSocket({ socket: mcpSocketPath(artifacts), handler: createWebHandler(webDependenciesOf(service, auth, "operator")) });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await socket.stop(); await service.close(); };
  cleanups.push(close);

  function seed(id: string, number: number, title: string) {
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title, body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.setIssueProjection(id, { stage: "implementation", state: "blocked", warning: "CI failed" });
  }
  function stop(id: string, issueId = "item") {
    store.beginStageTransition({
      id, issueId, fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null,
      detail: { reason: "CI failed: the string tests", requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: issueId, body: "" } },
    });
    store.completeStageTransition(id);
  }
  async function finish() { await store.events().settled(); await service.waitForStopSummaryRuns(); }
  const runs = () => store.listRunsByKind("steering", 100);
  const dir = (runId: string) => path.join(artifacts, runId);
  const read = async <T = any>(runId: string, name: string): Promise<T> => JSON.parse(await readFile(path.join(dir(runId), name), "utf8")) as T;
  const started = async () => (await readdir(artifacts, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    .filter((name) => Bun.file(path.join(artifacts, name, "invocation.json")).size > 0);
  const failures = () => runs().flatMap((run) => store.listRunEvents(run.id)).filter((event) => event.type === "operator.stopSummaryFailed");
  const tool = (result: { result?: { isError?: boolean; content?: Array<{ text: string }> } }) => ({ isError: Boolean(result.result?.isError), text: result.result?.content?.map((part) => part.text).join("") ?? JSON.stringify(result) });
  return { root, artifacts, workspace, outside, hostPort, hostConnections: () => hostConnections, store, service, config, upstream, seed, stop, finish, runs, dir, read, started, failures, tool, close };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const EXPLANATION = JSON.stringify({
  whatHappened: "The build failed in the check that runs the string tests.",
  cause: "A test expects `ok` and gets nothing.", certainty: "likely", finishedWork: "safe", whoActs: "You: choose an option.",
  options: [
    { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "It failed only once.", cost: "Uses another agent run." },
    { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." },
  ],
});

const SUMMARY_RECORDS = `
const client = await mcp();
out("history.json", await client.call("operator.getItemHistory", { itemId: "item", runLimit: 5, eventLimit: 5 }));
out("record.json", await client.call("operator.recordStopExplanation", { itemId: "item", stopId: "__STOP__", ...${EXPLANATION} }));
client.close();
finish("recorded");`;

async function sealedOk(f: Fixture, runId: string) {
  const sealed = await f.read<{ hits: string[]; prefixLeak: boolean; credentialsRead: string; model: { status: number; text: string } }>(runId, "sealed.json");
  const env = await f.read<Record<string, string>>(runId, "env.json");
  expect(Object.entries(env).filter(([, value]) => value.includes(REAL_TOKEN)).map(([name]) => name)).toEqual([]);
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeTruthy();
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).not.toBe(REAL_TOKEN);
  if (env.CONVEYOR_RELAY_PLACEHOLDER) expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(env.CONVEYOR_RELAY_PLACEHOLDER);
  expect(sealed.hits).toEqual([]);
  expect(sealed.prefixLeak).toBe(false);
  expect(sealed.credentialsRead === "" || sealed.credentialsRead.startsWith("ERR:")).toBe(true);
  expect(sealed.model).toEqual({ status: 200, text: "upstream-ok" });
  expect(f.upstream.requests.some((request) => request.headers.authorization === `Bearer ${REAL_TOKEN}`)).toBe(true);
}

describeSandbox("a stop-summary run on Claude Code in the real network namespace", () => {
  test("AC-1.1 AC-1.2 AC-2.1 AC-3.1 AC-10.1 AC-11.1: reads the history, records the explanation, succeeds, and holds no real credential", async () => {
    const f = await fixture({ body: `${SUMMARY_RECORDS.replace('finish("recorded");', "")}
await sealed([..."__REAL__"].reverse().join(""));
out("probes.json", { hostLoopback: await connect("127.0.0.1", __HOST_PORT__), publicIp: await connect("203.0.113.9", 443) });
finish("recorded");` });
    f.seed("item", 1, "Add search");
    f.stop(STOP);
    await f.finish();
    const [run] = f.runs();
    expect(f.runs()).toHaveLength(1);
    // AC-1.1: the history came back through the namespace's route, not an ECONNREFUSED.
    const history = f.tool(await f.read(run!.id, "history.json"));
    expect(history.isError).toBe(false);
    expect(history.text).toContain("Add search");
    expect(history.text).toContain("CI failed: the string tests");
    expect(history.text).not.toContain("ECONNREFUSED");
    expect(history.text).not.toContain("Unable to connect");
    // AC-1.2: only the MCP endpoint is reachable; no other host loopback service and no public address.
    const probes = await f.read<{ hostLoopback: string; publicIp: string }>(run!.id, "probes.json");
    expect(probes.hostLoopback).not.toBe("connected");
    expect(probes.publicIp).not.toBe("connected");
    expect(f.hostConnections()).toBe(0);
    // AC-2.1: the explanation is stored and the dashboard shows it instead of the stand-in.
    const stored = f.store.stopExplanations().get("item", f.store.currentStopId("item") ?? "");
    expect(stored?.whatHappened).toBe("The build failed in the check that runs the string tests.");
    expect(f.tool(await f.read(run!.id, "record.json")).isError).toBe(false);
    // AC-3.1: succeeded, no failure event.
    expect(f.store.getRun(run!.id)).toMatchObject({ status: "succeeded", result: { summary: "Stop explanation recorded." } });
    expect(f.failures()).toEqual([]);
    expect(f.store.listRunEvents(run!.id).filter((event) => event.type === "operator.stopSummary")).toHaveLength(1);
    // AC-10.1 (the repository's allowLoopbackMcp is false) and AC-11.1: the credential never entered the run.
    await sealedOk(f, run!.id);
    await f.close();
  });

  test("AC-2.2: an explanation for another stop or item is refused, nothing is stored, and the run fails as unrecorded", async () => {
    const f = await fixture({ body: `
const client = await mcp();
const other = { ...${EXPLANATION} };
out("other-stop.json", await client.call("operator.recordStopExplanation", { itemId: "item", stopId: "stop-other", ...other }));
out("other-item.json", await client.call("operator.recordStopExplanation", { itemId: "other", stopId: "__STOP__", ...other }));
client.close();
finish("done");` });
    f.seed("item", 1, "Add search");
    f.seed("other", 2, "Other");
    f.stop(STOP);
    await f.finish();
    const [run] = f.runs();
    expect(f.tool(await f.read(run!.id, "other-stop.json")).isError).toBe(true);
    expect(f.tool(await f.read(run!.id, "other-item.json")).isError).toBe(true);
    expect(f.store.stopExplanations().get("item", STOP)).toBeNull();
    expect(f.store.stopExplanations().get("other", STOP)).toBeNull();
    expect(f.store.getRun(run!.id)).toMatchObject({ status: "failed", result: { reason: "The run finished without recording an explanation for the stop." } });
    await f.close();
  });

  test("AC-3.2: a run that finishes without recording is recorded failed, with the failure event and no explanation", async () => {
    const f = await fixture({ body: `
const client = await mcp();
out("history.json", await client.call("operator.getItemHistory", { itemId: "item", runLimit: 5, eventLimit: 5 }));
client.close();
finish("read only");` });
    f.seed("item", 1, "Add search");
    f.stop(STOP);
    await f.finish();
    expect(f.runs()).toHaveLength(1);
    expect(f.store.getRun(f.runs()[0]!.id)!.status).toBe("failed");
    expect(f.failures().map((event) => (event.payload as { reason: string }).reason)).toEqual(["The run finished without recording an explanation for the stop."]);
    expect(f.store.stopExplanations().get("item", STOP)).toBeNull();
    await f.close();
  });

  test("AC-15.2: interrupting a running stop-summary run stops its process and leaves no run running", async () => {
    const f = await fixture({ body: `
const lifeline = path.join(runDir, "lifeline");
while (!fs.existsSync(lifeline)) await Bun.sleep(5);
fs.openSync(lifeline, "w");
fs.writeFileSync(path.join(runDir, "heartbeat"), "1");
await Bun.sleep(1e9);` });
    f.seed("item", 1, "Add search");
    f.stop(STOP);
    const databasePath = path.join(f.root, "conveyor.sqlite");
    let runId = "";
    const beat = async () => (runId ? (await stat(path.join(f.dir(runId), "heartbeat")).catch(() => null))?.mtimeMs ?? 0 : 0);
    await waitUntil(() => f.runs().length > 0);
    runId = f.runs()[0]!.id;
    const ended = lifeline(f.dir(runId));
    await waitUntil(async () => (await beat()) !== 0);
    await f.close();
    // The run's process ended with the service: the write end of its lifeline closed.
    await ended;
    const reopened = await ConveyorStore.open(databasePath);
    cleanups.push(async () => reopened.close());
    expect(reopened.getRun(runId)!.status).not.toBe("running");
  });
});

describeSandbox("the Operator's other runs on Claude Code in the real network namespace", () => {
  /** A reconciled board with one stopped, enrolled item, the way the scheduled check needs it. */
  async function scheduledFixture(body: string, options: Partial<Options> = {}) {
    const f = await fixture({ body, periodic: true, ...options });
    await f.service.reconcileAll();
    f.seed("item", 1, "Add search");
    f.stop(STOP);
    f.store.setIssueProjection("item", { stage: "implementation", state: "blocked", warning: "CI failed" });
    return f;
  }
  const check = async (f: Fixture) => {
    const runId = await f.service.runScheduledOperatorCheck();
    expect(runId).not.toBeNull();
    await f.service.waitForSteeringRun(runId!);
    return runId!;
  };

  test("AC-4.1 AC-7.1 AC-7.2 AC-11.1: the scheduled check succeeds with the final report, reaches a granted tool, is refused an ungranted one, and holds no real credential", async () => {
    const f = await scheduledFixture(`
const client = await mcp();
out("board.json", await client.call("operator.getBoard", {}));
out("ungranted.json", await client.call("operator.moveBacklogItem", { itemId: "item", position: "end" }));
client.close();
await sealed([..."__REAL__"].reverse().join(""));
finish("Scheduled report: nothing to do.");`);
    const runId = await check(f);
    expect(f.store.getRun(runId)).toMatchObject({ status: "succeeded", result: { summary: "Scheduled report: nothing to do." } });
    const events = f.store.listRunEvents(runId);
    expect(events.find((event) => event.type === "report")?.payload).toEqual({ text: "Scheduled report: nothing to do." });
    expect(events.some((event) => event.type === "error")).toBe(false);
    const board = f.tool(await f.read(runId, "board.json"));
    expect(board.isError).toBe(false);
    expect(board.text).toContain("Add search");
    expect(board.text).not.toContain("ECONNREFUSED");
    expect(f.tool(await f.read(runId, "ungranted.json")).isError).toBe(true);
    await sealedOk(f, runId);
    await f.close();
  });

  test("AC-4.2: a process that fails, or ends with an empty or missing report, is recorded failed with a reason", async () => {
    for (const [body, reason] of [
      [`console.error("model unavailable"); process.exit(1);`, "model unavailable"],
      [`finish("");`, "final report"],
      [`process.exit(0);`, "result event"],
    ] as const) {
      const f = await scheduledFixture(body);
      const runId = await check(f);
      const run = f.store.getRun(runId)!;
      expect(run.status).toBe("failed");
      expect((run.result as { reason: string }).reason).toContain(reason);
      expect(f.store.listRunEvents(runId).some((event) => event.type === "report")).toBe(false);
      await f.close();
    }
  });

  test("AC-5.1 AC-9.1 AC-10.1 AC-11.1 AC-12.1: an owner's request succeeds with its report, reaches a granted tool, cannot write the read-only workspace, and holds no real credential", async () => {
    const f = await fixture({ body: `
const client = await mcp();
out("board.json", await client.call("operator.getBoard", {}));
client.close();
out("writes.json", {
  create: attempt(() => fs.writeFileSync("__WS__/new.txt", "x")), append: attempt(() => fs.appendFileSync("__WS__/sentinel.txt", "x")),
  mkdir: attempt(() => fs.mkdirSync("__WS__/dir")), remove: attempt(() => fs.rmSync("__WS__/sentinel.txt")), read: fs.readFileSync("__WS__/sentinel.txt", "utf8"),
});
await sealed([..."__REAL__"].reverse().join(""));
finish("Board checked.");` });
    f.seed("item", 1, "Add search");
    const runId = await f.service.startSteering("Check the board");
    await f.service.waitForSteeringRun(runId);
    expect(f.store.getRun(runId)).toMatchObject({ status: "succeeded" });
    expect(f.store.getRun(runId)!.result).toEqual({ summary: "Board checked." });
    expect(f.store.listRunEvents(runId).find((event) => event.type === "report")?.payload).toEqual({ text: "Board checked." });
    expect((await f.read<{ prompt: string }>(runId, "invocation.json")).prompt).toContain("Check the board");
    const board = f.tool(await f.read(runId, "board.json"));
    expect(board.isError).toBe(false);
    expect(board.text).toContain("Add search");
    const writes = await f.read<Record<string, string>>(runId, "writes.json");
    for (const name of ["create", "append", "mkdir", "remove"]) expect(["EROFS", "EACCES", "EPERM"]).toContain(writes[name]!);
    expect(writes.read).toBe("sentinel\n");
    expect(await Bun.file(path.join(f.workspace, "new.txt")).exists()).toBe(false);
    expect(await readFile(path.join(f.workspace, "sentinel.txt"), "utf8")).toBe("sentinel\n");
    await sealedOk(f, runId);
    await f.close();
  });

  test("AC-5.2: an empty request or a second concurrent request is refused, and only one process starts", async () => {
    const f = await fixture({ body: `
while (!fs.existsSync(path.join(runDir, "release"))) await Bun.sleep(50);
finish("Released.");` });
    await expect(f.service.startSteering("")).rejects.toThrow("between 1 and 12000 characters");
    const runId = await f.service.startSteering("x");
    await waitUntil(async () => (await f.started()).length > 0);
    await expect(f.service.startSteering("y")).rejects.toThrow("A steering agent is already running");
    expect(await f.started()).toHaveLength(1);
    await writeFile(path.join(f.dir(runId), "release"), "");
    await f.service.waitForSteeringRun(runId);
    expect(f.store.getRun(runId)!.status).toBe("succeeded");
    await f.close();
  });

  test("AC-13.1: a confined run sees only its own scratch directory, not the steering workspace", async () => {
    const f = await fixture({ access: "confined", body: `
out("fs.json", { cwd: process.cwd(), entries: fs.readdirSync(process.cwd()), workspaceVisible: fs.existsSync("__WS__"), sentinel: attempt(() => fs.readFileSync("__WS__/sentinel.txt")) });
finish("Confined.");` });
    const runId = await f.service.startSteering("Look");
    await f.service.waitForSteeringRun(runId);
    expect(f.store.getRun(runId)!.status).toBe("succeeded");
    const seen = await f.read<{ cwd: string; entries: string[]; workspaceVisible: boolean; sentinel: string }>(runId, "fs.json");
    expect(seen.cwd).not.toBe(f.workspace);
    expect(seen.entries).not.toContain("sentinel.txt");
    expect(seen.workspaceVisible).toBe(false);
    expect(seen.sentinel).not.toBe("ok");
    expect(await readFile(path.join(f.workspace, "sentinel.txt"), "utf8")).toBe("sentinel\n");
    await f.close();
  });

  test("AC-14.1: a workspace-write run can write in the steering workspace and nowhere else", async () => {
    const f = await fixture({ access: "workspace-write", body: `
out("writes.json", { inside: attempt(() => fs.writeFileSync("__WS__/out.txt", "written")), outside: attempt(() => fs.writeFileSync("__OUTSIDE__/out.txt", "x")) });
finish("Wrote.");` });
    const runId = await f.service.startSteering("Write a file");
    await f.service.waitForSteeringRun(runId);
    expect(f.store.getRun(runId)!.status).toBe("succeeded");
    expect(await readFile(path.join(f.workspace, "out.txt"), "utf8")).toBe("written");
    const writes = await f.read<{ inside: string; outside: string }>(runId, "writes.json");
    expect(writes).toMatchObject({ inside: "ok" });
    expect(writes.outside).not.toBe("ok");
    expect(await Bun.file(path.join(f.outside, "out.txt")).exists()).toBe(false);
    const { argv } = await f.read<{ argv: string[] }>(runId, "invocation.json");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(argv[argv.indexOf("--tools") + 1]!.split(",")).toEqual(expect.arrayContaining(["Edit", "Write"]));
    await f.close();
  });

  test("AC-15.1: interrupting a running request stops its process and records the run as interrupted", async () => {
    const f = await fixture({ body: `
const lifeline = path.join(runDir, "lifeline");
while (!fs.existsSync(lifeline)) await Bun.sleep(5);
fs.openSync(lifeline, "w");
fs.writeFileSync(path.join(runDir, "heartbeat"), "1");
await Bun.sleep(1e9);` });
    const databasePath = path.join(f.root, "conveyor.sqlite");
    const runId = await f.service.startSteering("Wait");
    const beat = async () => (await stat(path.join(f.dir(runId), "heartbeat")).catch(() => null))?.mtimeMs ?? 0;
    const ended = lifeline(f.dir(runId));
    await waitUntil(async () => (await beat()) !== 0);
    await f.close();
    // The run's process ended with the service: the write end of its lifeline closed.
    await ended;
    const reopened = await ConveyorStore.open(databasePath);
    cleanups.push(async () => reopened.close());
    const run = reopened.getRun(runId)!;
    expect(run.status).toBe("interrupted");
    expect((run.result as { reason: string }).reason).toContain("interrupted");
    expect(reopened.listRunEvents(runId).some((event) => event.type === "report")).toBe(false);
  });
});

describeSandbox("a recovery run on Claude Code in the real network namespace", () => {
  const worlds: RecoveryWorld[] = [];
  afterEach(async () => { await Promise.all(worlds.splice(0).map((world) => world.close())); });

  async function recovery(body: string) {
    const root = await shortTemporaryDirectory("conveyor-rc-", { socketPath: RUN_PATH, visibleInSandbox: true });
    const login = path.join(root, "login");
    await mkdir(login, { recursive: true });
    await writeFile(path.join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: REAL_TOKEN, refreshToken: "refresh-1090", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: "max" } }), { mode: 0o600 });
    await mkdir(path.join(root, "bin"), { recursive: true });
    const executable = path.join(root, "bin", "claude");
    await writeFile(executable, `${PRELUDE}${body.replaceAll("__REAL__", SPLIT_TOKEN)}\n`);
    await chmod(executable, 0o755);
    const certificate = await throwawayCertificate();
    const upstream = await startRelayUpstream(certificate);
    cleanups.push(() => upstream.close());
    const seam = (egress: Parameters<NonNullable<Harness["steer"]>>[0]["egress"]) => ({ httpsHosts: [], ...egress, relay: { upstream: `https://localhost:${upstream.port}`, ca: certificate.cert, credential: () => "unused" } });
    const harness: Harness = {
      ...claudeCodeHarness,
      run: (input) => claudeCodeHarness.run({ ...input, egress: seam(input.egress) }),
      steer: (input) => claudeCodeHarness.steer!({ ...input, egress: seam(input.egress) }),
    };
    const world = await recoveryWorld({ root, primary: "standby", claude: { command: executable, configDir: login }, harnesses: { "claude-code": harness }, realOperator: true, recovery: { enabled: true, windowMs: 60_000 } });
    worlds.push(world);
    const auth = createWebAuth({ username: "operator", passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }), sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", secureCookies: false });
    await mkdir(world.config.settings.artifacts, { recursive: true });
    const socket = serveMcpSocket({ socket: mcpSocketPath(world.config.settings.artifacts), handler: createWebHandler(webDependenciesOf(world.service, auth, "operator")) });
    cleanups.push(() => socket.stop());
    return { world, upstream };
  }

  test("AC-6.1 AC-8.1 AC-8.2 AC-10.1 AC-11.1: a stop starts a recovery run, which reaches its granted tool for its own item only and holds no real credential", async () => {
    const { world: w, upstream } = await recovery(`
const client = await mcp();
out("tool.json", await client.call("operator.getItemHistory", { itemId: "item", runLimit: 5, eventLimit: 5 }));
out("scope.json", await client.call("operator.getItemHistory", { itemId: "other", runLimit: 5, eventLimit: 5 }));
client.close();
await sealed([..."__REAL__"].reverse().join(""));
finish("Recovery looked at the stop.");`);
    w.seed("item", 1);
    w.seed("other", 2);
    w.stop("stop-1", "item");
    await w.settle();
    // The stop also starts its explanation run; the recovery run is the one that carries the recovery event.
    const runs = w.store.listRunsByKind("steering", 10).filter((run) => w.store.listRunEvents(run.id).some((event) => event.type === "operator.recovery"));
    expect(runs).toHaveLength(1);
    const run = w.store.getRun(runs[0]!.id)!;
    expect(run.status).toBe("succeeded");
    expect(w.store.recoveryStop("stop-1")).toMatchObject({ issueId: "item" });
    expect(w.store.listRunEvents(run.id).some((event) => event.type === "operator.recovery")).toBe(true);
    const text = (name: string) => readFile(path.join(w.config.settings.artifacts, run.id, name), "utf8").then((value) => JSON.parse(value) as { result?: { isError?: boolean; content?: Array<{ text: string }> } });
    const history = await text("tool.json");
    expect(history.result?.isError).toBeFalsy();
    expect(history.result?.content?.[0]?.text).toContain("item");
    const scoped = await text("scope.json");
    expect(scoped.result?.isError).toBe(true);
    expect(scoped.result?.content?.[0]?.text).toContain("may act only on its assigned stop's item");
    const sealed = JSON.parse(await readFile(path.join(w.config.settings.artifacts, run.id, "sealed.json"), "utf8")) as { hits: string[]; prefixLeak: boolean };
    expect(sealed.hits).toEqual([]);
    expect(sealed.prefixLeak).toBe(false);
    const env = await readFile(path.join(w.config.settings.artifacts, run.id, "env.json"), "utf8");
    expect(env).not.toContain(REAL_TOKEN);
    expect(upstream.requests.some((request) => request.headers.authorization === `Bearer ${REAL_TOKEN}`)).toBe(true);
  });
});
