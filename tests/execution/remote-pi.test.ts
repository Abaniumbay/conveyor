// A pi agent placed on a worker: the real coordinator, worker connection, credential relay and pi harness, with a fake podman,
// a fake pi installed on the worker and a local TLS server standing in for the model provider.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Harness } from "../../src/harness/types";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { ContainerSetupError } from "../../src/isolation/agent-container";
import { piHarness } from "../../src/plugins/pi/harness";
import { piSessionProblem } from "../../src/plugins/pi/agent-directory";
import { runPi, type PiRunInput } from "../../src/plugins/pi/pi";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { InfrastructureError, runTask } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { cliGit } from "../../src/workspace/git";
import { assistant, installFakePi, piEvents, VALID_RESULT } from "../support/fake-pi";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../support/relay-upstream";
import { BRANCH, NOTHING, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";
import { agentSpecSchema, PREPARE_AGENT } from "../../src/worker/job-protocol";
import { remoteJobId } from "../../src/tasks/agent-placement";

setDefaultTimeout(60_000);
const registry = createTaskRegistry();
const originalPath = process.env.PATH;
const originalEnvironment = { ...process.env };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
  for (const name of Object.keys(process.env)) if (!(name in originalEnvironment)) delete process.env[name];
  Object.assign(process.env, originalEnvironment);
});

const FAR = Date.now() + 10 * 365 * 86_400_000;
const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);
const claim = (accountId: string) => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url")}.real-signature`;
const REAL_TOKEN = claim("acct-real");

/** What a request of the fake pi is: sent to the relay over the run's model socket as pi's client for the provider would. */
interface Step {
  path: string;
  method?: string;
  /** The credential sent: absent, what pi holds; `null`, none. */
  key?: string | null;
  body?: string;
  /** Run again, as a request of its own, after the scenario's others. */
  account?: string;
}
interface Scenario {
  provider: string;
  requests: Step[];
  /** Also rewrite the run's private auth.json, as pi does when it refreshes a login. */
  rewriteAuth?: string;
  /** Also call a tool of Conveyor over the run's tool socket. */
  tool?: boolean;
}

/** The program installed as pi on the worker: it does what the scenario file says and leaves a capture of what it held. */
const fakePi = (seen: string) => `
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
const seen = ${JSON.stringify(seen)};
appendFileSync(seen + "/starts", "started\\n");
const stdin = await Bun.stdin.text();
const args = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(seen + "/scenario.json", "utf8"));
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const directory = process.env.PI_CODING_AGENT_DIR;
const job = path.resolve(process.env.HOME, "..");
const auth = JSON.parse(read(directory + "/auth.json") ?? "{}");
const models = JSON.parse(read(directory + "/models.json") ?? "{}");
const settings = JSON.parse(read(directory + "/settings.json") ?? "{}");
const entry = models.providers?.[scenario.provider];
const held = auth[scenario.provider]?.key ?? auth[scenario.provider]?.access ?? process.env.ANTHROPIC_API_KEY ?? process.env.OPENAI_API_KEY ?? null;
const send = (step) => new Promise((resolve) => {
  const key = step.key === undefined ? held : step.key;
  let headers;
  if (auth[scenario.provider]?.type === "oauth") {
    let account;
    try { account = JSON.parse(Buffer.from(String(held).split(".")[1] ?? "", "base64url").toString())["https://api.openai.com/auth"].chatgpt_account_id; } catch {}
    headers = { ...(key === null ? {} : { authorization: "Bearer " + key }), "chatgpt-account-id": account ?? "none" };
  } else if (scenario.provider === "anthropic") {
    headers = { ...(key === null ? {} : { "x-api-key": key }), ...(entry?.authHeader && key !== null ? { authorization: "Bearer " + key } : {}) };
  } else {
    headers = key === null ? {} : { authorization: "Bearer " + key };
  }
  const request = http.request({ socketPath: job + "/net/model.sock", path: step.path, method: step.method ?? "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
    let body = ""; response.on("data", (chunk) => (body += chunk)); response.on("end", () => resolve({ status: response.statusCode, body }));
  });
  request.on("error", (error) => resolve({ error: error.code }));
  request.end((step.method ?? "POST") === "GET" ? undefined : step.body ?? '{"input":"hi"}');
});
const responses = [];
for (const step of scenario.requests) responses.push(await send(step));
let tool = null;
if (scenario.tool) tool = await (await fetch("http://localhost/mcp", { unix: job + "/net/mcp.sock", method: "POST", body: "call" })).text();
mkdirSync(args[args.indexOf("--session-dir") + 1], { recursive: true });
writeFileSync(args[args.indexOf("--session-dir") + 1] + "/2026-11-13T10-00-00-000Z_sess-1.jsonl", '{"type":"session"}\\n');
if (scenario.rewriteAuth) writeFileSync(directory + "/auth.json", scenario.rewriteAuth);
const tree = {};
const walk = (dir) => { for (const item of readdirSync(dir, { withFileTypes: true })) { const file = path.join(dir, item.name); if (item.isDirectory()) walk(file); else if (item.isFile()) tree[path.relative(job, file)] = readFileSync(file, "utf8"); } };
walk(job);
const prefixFile = /^\\. '(.*)' \\|\\| exit 126$/.exec(settings?.shellCommandPrefix ?? "")?.[1];
writeFileSync(seen + "/capture.json", JSON.stringify({ args, stdin, env: { ...process.env }, directory, held, auth, models, settings, commandEnvironment: read(prefixFile), mcp: JSON.parse(read(directory + "/mcp.json") ?? "null"), responses, tool, tree, job }));
process.stdout.write(${JSON.stringify(piEvents("sess-1", [assistant(JSON.stringify(VALID_RESULT))]))} + "\\n");
`;

interface Options extends RemoteWorldOptions {
  placement?: unknown;
  /** The runner's provider. */
  provider?: string;
  /** The service's `auth.json`; absent: none. */
  auth?: Record<string, unknown>;
  /** The harness entry's `settings.environment`. */
  environment?: Record<string, string>;
  credentialVariables?: string[];
  model?: string;
  /** The coordinator's own pi: it has none. */
  command?: string;
  upstream?: Partial<Record<string, string>>;
  refreshUrl?: boolean;
  noImage?: boolean;
  /** The item's title, which the prompt carries. */
  title?: string;
  tokenEndpoint?: (body: string) => { status: number; body: string };
  /** The program installed as pi, given the shared `seen` folder; absent: the scenario-driven `fakePi`. */
  script?: (seen: string) => string;
}

/** The item's `agent.run` with the real pi harness; the coordinator has no pi, the worker has a fake one. */
async function world({ placement = "remote", provider = "openai", auth, environment, credentialVariables = [], model, command = "/nonexistent/pi", title = "Fix it", script, ...options }: Options = {}) {
  const upstream: RelayUpstream = await startRelayUpstream(await throwawayCertificate(), options.tokenEndpoint ? (body) => options.tokenEndpoint!(body) : undefined);
  cleanups.push(() => upstream.close());
  const w = await remoteWorld(cleanups, {
    harnesses: { "claude-code": "2.1.0", pi: "1.5.2" },
    ...options,
    agents: { kaveh: {}, other: {} },
    root: { placement, ...(options.noImage ? { image: undefined } : {}), ...options.root },
  });
  const dir = (name: string) => path.join(w.base, name);
  const [configDir, installed, scratchHome] = ["pi-config", "pi-installed", "state/artifacts"].map(dir) as [string, string, string];
  await Promise.all([configDir, scratchHome].map((directory) => mkdir(directory, { recursive: true })));
  if (auth) await writeFile(path.join(configDir, "auth.json"), JSON.stringify(auth));
  const pi = await installFakePi(installed, script ? script(w.seen) : fakePi(w.seen));
  // First, so that the worker, which is this process, finds a pi.
  process.env.PATH = `${pi.bin}:${process.env.PATH}`;
  const instructions = dir("instructions.md");
  await writeFile(instructions, "Do it.");
  for (const agent of Object.values(w.config.agents)) agent.instructions = instructions;
  w.config.runners.pi = {
    type: "pi", command: command === "installed" ? pi.command : command, configDir, provider, credentialVariables,
    ...(environment ? { environment } : {}),
  } as never;
  w.config.agents.kaveh!.runner = "pi";
  if (model) w.config.agents.kaveh!.model = model;
  if (options.noImage) delete w.config.settings.image;

  const { store } = w;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: w.repository, configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title, body: "Body", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.recordWorkspace({ id: "w1", enrollmentId: store.activateEnrollment("i1").id, path: w.workspace, branch: BRANCH, status: "active" });
  const toolCalls: string[] = [];
  const tools = Bun.serve({ unix: mcpSocketPath(w.config.settings.artifacts), fetch: async (request) => { toolCalls.push(await request.text()); return new Response("answered"); } });
  cleanups.push(() => tools.stop(true));

  const credentialReads = { count: 0 };
  const routing: PiRunInput["routing"] = {
    upstreams: {
      openai: `https://localhost:${upstream.port}/v1`, anthropic: `https://localhost:${upstream.port}`, "openai-codex": `https://localhost:${upstream.port}/backend-api`, ...options.upstream,
    },
    ca: upstream.cert,
    ...(options.refreshUrl ? { refreshUrl: `https://localhost:${upstream.port}/oauth/token` } : {}),
    onCredential: () => { credentialReads.count += 1; },
  };
  const harnesses: Record<string, Harness> = {
    pi: { ...piHarness, run: (input) => runPi({ ...input, routing } as PiRunInput) },
  };
  const conveyor = dir("conveyor");
  await writeFile(conveyor, "#!/bin/sh\n", { mode: 0o755 });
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
  const run = async (scenario: Scenario, { resumed = false }: { resumed?: boolean } = {}) => {
    await writeFile(path.join(w.seen, "scenario.json"), JSON.stringify(scenario));
    return runTask(registry.require("agent.run"), {
      context: { run: { stage: "implementation", attempt: 1, feedback: null, taskInstanceId: "implement", stageEpoch: 1, maxAttempts: 3, enteredAt: "2026-01-01T00:00:00Z" } },
      deps, config: { agents: ["kaveh"] },
      instance: { id: "implement", stage: "implementation", idempotencyKey: "key-1", resumed },
    });
  };
  const starts = async () => (await readFile(path.join(w.seen, "starts"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const capture = async () => JSON.parse(await readFile(path.join(w.seen, "capture.json"), "utf8")) as {
    args: string[]; stdin: string; env: Record<string, string>; directory: string; held: string | null; auth: Record<string, Record<string, unknown>>; models: { providers: Record<string, Record<string, unknown>> };
    settings: Record<string, unknown>; commandEnvironment: string | null; mcp: { mcpServers: Record<string, { command: string; args: string[] }> }; responses: { status?: number; body?: string; error?: string }[]; tool: string | null; tree: Record<string, string>; job: string;
  };
  /** The calls of the fake podman that start the agent's container. */
  const agentRuns = async () => (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-agent-")));
  const servicePi = (name: string) => path.join(configDir, name);
  return { ...w, dir, configDir, servicePi, upstream, routing, deps, toolCalls, credentialReads, run, starts, capture, agentRuns, pi, runsOf: () => store.listRunsForStage("i1", "implementation", "producer") };
}

const result = { status: "pass" };
/** How many worker leases the coordinator has ever granted: a refusal must leave it unchanged. */
const grants = (w: Awaited<ReturnType<typeof world>>) => w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted").length;

describe("a pi agent on a worker with an unroutable login", () => {
  const google = { google: { type: "api_key", key: "g-real-key" } };

  test("AC-3.1 the placed entry point refuses it before pi starts or any worker is used, with no validation having run", async () => {
    const w = await world({ provider: "google", auth: google });
    const error = await failure(w.run({ provider: "google", requests: [] }));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("the agent kaveh cannot run on a worker");
    expect(error.message).toContain("the provider google cannot be routed");
    expect(error.message).not.toContain("g-real-key");
    expect(grants(w)).toBe(0);
    expect(await w.starts()).toBe(0);
    expect(w.onWorkers()).toEqual([]);
    expect(await w.agentRuns()).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-3.2 the harness fails closed when it is handed a worker placement for a login it cannot route", async () => {
    const w = await world({ provider: "openai", command: "installed" });
    const workspace = w.workspace;
    const artifactsDirectory = path.join(w.config.settings.artifacts, "direct");
    const remote = {
      job: remoteJobId("repo", "i1", "implementation", "implement"), repositoryId: "repo", itemId: "i1", stageId: "implementation", stepId: "implement", labels: [], branch: BRANCH, baseBranch: "main",
      harness: "pi", emptyFolders: [], programs: {},
    };
    const error = await failure(runPi({
      command: w.pi.command, runner: w.config.runners.pi as never, workspace, artifactsDirectory, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
      mcp: { command: "/conveyor/bin/conveyor", args: ["__mcp"] }, env: { PI_CODING_AGENT_DIR: w.configDir },
      container: { engine: "podman", image: { reference: "example.com/app:1", pull: "missing" }, graceMs: 1000, stateLocations: [], remote },
      execution: w.execution,
    } as never));
    expect(error).toBeInstanceOf(ContainerSetupError);
    expect(error.message).toContain("openai");
    expect(error.message).toMatch(/no (usable )?(API key|login)|has no/i);
    expect(grants(w)).toBe(0);
    expect(await w.starts()).toBe(0);
    expect(w.store.workers().activeLeases()).toEqual([]);
    expect(await w.agentRuns()).toEqual([]);
  });

  test("AC-3.3 a pi agent that prefers a worker falls back to the coordinator, whose container setup refuses the unroutable stored login", async () => {
    const w = await world({ placement: "prefer-remote", provider: "google", auth: google, command: "installed" });
    const error = await failure(w.run({ provider: "google", requests: [] }));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(ContainerSetupError);
    expect(error.message).toContain("google");
    expect(error.message).toContain("run pi without an image");
    expect(error.message).not.toContain("g-real-key");
    expect(w.executions()).toMatchObject([{ kind: "agent", machine: { kind: "coordinator" } }]);
    expect(w.onWorkers()).toEqual([]);
    expect(grants(w)).toBe(0);
    expect(await w.agentRuns()).toEqual([]);
    expect(await w.starts()).toBe(0);
    expect(w.store.workers().activeLeases()).toEqual([]);
  });
});

describe("a pi agent on a worker", () => {
  test("AC-5.2 a worker that does not advertise pi is not given the run: it waits and nothing starts", async () => {
    const w = await world({ auth: { openai: { type: "api_key", key: "sk-real-openai" } }, harnesses: { "claude-code": "2.1.0" } });
    expect(await w.run({ provider: "openai", requests: [] })).toMatchObject({ status: "pending", message: "Waiting for a worker: no worker has the harness pi" });
    expect(w.runsOf()).toEqual([]);
    expect(grants(w)).toBe(0);
    expect(await w.agentRuns()).toEqual([]);
    expect(await w.starts()).toBe(0);
  });

  test("AC-6.4 the image, repository and capacity checks still decide whether a placed run starts", async () => {
    const login = { auth: { openai: { type: "api_key", key: "sk-real-openai" } } };
    /** Runs the step and shows that it started nothing: no lease, no container of the agent, no pi, no run on any machine. */
    const waits = async (w: Awaited<ReturnType<typeof world>>, message: string) => {
      const before = grants(w);
      const outcome = await w.run({ provider: "openai", requests: [] });
      expect(outcome).toMatchObject({ status: "pending", message });
      expect(grants(w)).toBe(before);
      expect(await w.starts()).toBe(0);
      expect(await w.agentRuns()).toEqual([]);
      expect(w.executions()).toEqual([]);
    };
    // No image: a worker runs everything in containers, and a remote step never falls back to this host.
    const unimaged = await world({ ...login, noImage: true });
    const error = await failure(unimaged.run({ provider: "openai", requests: [] }));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("the agent kaveh cannot run on a worker: it has no settings.image, and a worker runs everything in containers");
    expect(grants(unimaged)).toBe(0);
    expect(await unimaged.starts()).toBe(0);
    expect(await unimaged.agentRuns()).toEqual([]);
    expect(unimaged.executions()).toEqual([]);
    // A machine that does not take public repositories.
    await waits(await world({ ...login, connection: { machines: { pi: { publicRepositories: false } }, visibility: () => "public" } }), "Waiting for a worker: no worker for the public repository repo: set publicRepositories on a worker that may run it");
    // More CPUs or memory than the worker can enforce.
    await waits(await world({ ...login, root: { resources: { cpus: 5 } } }), "Waiting for a worker: no worker gives a job 5 CPUs");
    await waits(await world({ ...login, root: { resources: { memory: "9GiB" } } }), "Waiting for a worker: no worker gives a job 9216 MiB of memory");
    // The only slot taken by another job.
    const busy = await world(login);
    for (const job of ["job-1", "job-2"]) busy.store.workers().grantLease(busy.identity.workerId, job, { repositoryId: "repo", itemId: `other:${job}`, stageId: "implementation", stepId: "check" });
    await waits(busy, "Waiting for a worker: every worker that fits is busy");
  });

  test("AC-9.3 a credentialVariables entry that is not withheld still fails the run closed, and a withheld one is not sent", async () => {
    process.env.EXTRA_SECRET = "real-extra";
    const w = await world({ auth: { openai: { type: "api_key", key: "sk-real-openai" } }, credentialVariables: ["EXTRA_SECRET"] });
    const error = await failure(w.run({ provider: "openai", requests: [] }));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("EXTRA_SECRET");
    expect(error.message).not.toContain("real-extra");
    expect(grants(w)).toBe(0);
    expect(await w.starts()).toBe(0);
    expect(await w.agentRuns()).toEqual([]);
    expect(JSON.stringify(await w.podman.calls())).not.toContain("real-extra");
    // The control: a model key the login withholds routes, and the worker holds only the placeholder in its place.
    process.env.OPENAI_API_KEY = "sk-secret-variable";
    const withheld = await world({ credentialVariables: ["OPENAI_API_KEY"] });
    expect((await withheld.run({ provider: "openai", requests: [{ path: "/responses" }] })).status).toBe("pass");
    const held = await withheld.capture();
    expect(withheld.upstream.requests).toHaveLength(1);
    expect(withheld.upstream.requests[0]).toMatchObject({ headers: { authorization: "Bearer sk-secret-variable" } });
    expect(JSON.stringify(held)).not.toContain("sk-secret-variable");
    expect(held.env.OPENAI_API_KEY).toBe(held.env.CONVEYOR_RELAY_PLACEHOLDER);
    expect(JSON.stringify(await withheld.podman.calls())).not.toContain("sk-secret-variable");
  });
});

/** The scenario of a relayed run: what the fake pi sends, as pi's client for the provider does. */
describe("a relayed pi login on a worker", () => {
  const GOAL = "Rotate the zebra-quartz keys";
  const OPENAI = { openai: { type: "api_key", key: "sk-real-openai" } };
  const ANTHROPIC = { anthropic: { type: "api_key", key: "sk-ant-real" } };
  const CODEX = { "openai-codex": { type: "oauth", access: REAL_TOKEN, refresh: "r-real", expires: FAR, accountId: "acct-real" } };
  const placeholderOf = (capture: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["capture"]>>) => capture.env.CONVEYOR_RELAY_PLACEHOLDER!;
  /** Everything the worker received or launched, as one text. */
  const everything = async (w: Awaited<ReturnType<typeof world>>) => JSON.stringify([await w.capture(), await w.podman.calls()]);

  test("AC-6.1 AC-6.3 AC-9.2 an openai API-key login: the request leaves the worker's container through the relay, which holds the key", async () => {
    const w = await world({ auth: OPENAI, title: GOAL });
    const before = await readFile(w.servicePi("auth.json"), "utf8");
    const outcome = await w.run({ provider: "openai", requests: [{ path: "/responses" }], tool: true, rewriteAuth: '{"openai":{"type":"api_key","key":"rewritten"}}' });
    expect(outcome).toMatchObject(result);
    const capture = await w.capture();
    // The model request reached the provider once, with the real key added by the relay.
    expect(w.upstream.requests).toHaveLength(1);
    expect(w.upstream.requests[0]).toMatchObject({ method: "POST", url: "/v1/responses", body: '{"input":"hi"}', headers: { authorization: "Bearer sk-real-openai" } });
    expect(capture.responses).toEqual([{ status: 200, body: "upstream-ok" }]);
    expect(capture.held).toBe(placeholderOf(capture));
    expect(capture.held).not.toBe("sk-real-openai");
    expect(w.onWorkers()).toHaveLength(1);
    expect(await w.starts()).toBe(1);

    // The launch: the worker's own pi, pi's own arguments, the private home, no path or login of the coordinator.
    expect(capture.args).toEqual(expect.arrayContaining(["--mode", "json", "--session-dir"]));
    expect(capture.args.join(" ")).not.toContain("/nonexistent/pi");
    expect(capture.stdin).toContain(GOAL);
    expect(capture.directory).toBe(path.join(capture.job, "home", ".pi", "agent"));
    expect(capture.env.HOME).toBe(path.join(capture.job, "home"));
    expect(capture.env.PI_SKIP_VERSION_CHECK).toBe("1");
    expect(capture.mcp.mcpServers.conveyor!.args).toEqual(expect.arrayContaining(["/conveyor/bin/conveyor", "__mcp"]));
    expect(capture.tool).toBe("answered");
    expect(w.toolCalls).toEqual(["call"]);
    const calls = await w.podman.calls();
    const [holder] = calls.filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-net-")));
    const [call] = await w.agentRuns();
    const mountsOf = (run: string[]) => run.flatMap((argument, index) => (run[index - 1] === "--volume" ? [argument] : []));
    const mounts = mountsOf(call!);
    // The worker's own pi, run by the worker's interpreter, both read-only, in the configured image.
    expect(call).toContain("example.com/app:1");
    expect(call!.slice(call!.indexOf("example.com/app:1") + 1, call!.indexOf("example.com/app:1") + 3)).toEqual([process.execPath, `${w.pi.packageRoot}/dist/bundle/cli.js`]);
    expect(mounts).toContain(`${process.execPath}:${process.execPath}:ro`);
    expect(mounts.some((mount) => mount.startsWith(`${w.pi.packageRoot}:`) && mount.endsWith(":ro"))).toBe(true);
    expect(mounts.some((mount) => mount.endsWith(":/conveyor/bin/conveyor:ro"))).toBe(true);
    expect(mounts.some((mount) => mount.startsWith(`${path.join(capture.job, "home")}:`))).toBe(true);
    expect(mounts.some((mount) => mount.startsWith(`${path.join(capture.job, "scratch")}:`))).toBe(true);
    expect(mounts.some((mount) => mount.endsWith(":/workspace"))).toBe(true);
    // The agent joins the holder's network, and the relay's port is one the holder forwards to the model socket.
    const holderName = holder![holder!.indexOf("--name") + 1];
    expect(call![call!.indexOf("--network") + 1]).toBe(`container:${holderName}`);
    const forwards = (JSON.parse(holder!.at(-1)!) as { forwards: { port: number; socket: string }[] }).forwards;
    expect(forwards.find(({ port }) => `http://127.0.0.1:${port}` === capture.env.CONVEYOR_RELAY_URL)?.socket).toBe(`${capture.job}/net/model.sock`);
    // No call of the engine, the holder's included, carries the coordinator's pi or its login directory.
    for (const text of calls.map((each) => JSON.stringify(each))) {
      expect(text).not.toContain(w.configDir);
      expect(text).not.toContain("/nonexistent/pi");
    }

    // What the run brought back never replaces the coordinator's login, and its session is kept.
    expect(await readFile(w.servicePi("auth.json"), "utf8")).toBe(before);
    expect(await readFile(w.servicePi("auth.json"), "utf8")).not.toContain(placeholderOf(capture));
    expect(existsSync(path.join(w.configDir, "conveyor-sessions", "2026-11-13T10-00-00-000Z_sess-1.jsonl"))).toBe(true);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-6.2 a request with anything but the run's placeholder is refused and never reaches the provider", async () => {
    const w = await world({ auth: OPENAI });
    await w.run({ provider: "openai", requests: [{ path: "/responses" }, { path: "/responses", key: "wrong" }, { path: "/responses", key: "sk-real-openai" }, { path: "/responses", key: null }] });
    const capture = await w.capture();
    expect(capture.responses.map((response) => response.status)).toEqual([200, 401, 401, 401]);
    expect(w.upstream.requests).toHaveLength(1);
  });

  test("AC-7.1 AC-9.1 an anthropic API-key login: the request is relayed and the worker holds only the placeholder", async () => {
    const w = await world({ provider: "anthropic", auth: ANTHROPIC });
    expect((await w.run({ provider: "anthropic", requests: [{ path: "/v1/messages" }] })).status).toBe("pass");
    const capture = await w.capture();
    expect(w.upstream.requests).toHaveLength(1);
    const [upstream] = w.upstream.requests;
    expect(upstream).toMatchObject({ url: "/v1/messages", headers: { "x-api-key": "sk-ant-real" } });
    expect(JSON.stringify(upstream)).not.toContain(placeholderOf(capture));
    expect(w.onWorkers()).toHaveLength(1);
    expect(await everything(w)).not.toContain("sk-ant-real");
    expect(capture.auth.anthropic).toEqual({ type: "api_key", key: placeholderOf(capture) });
    expect(capture.env.CONVEYOR_RELAY_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(capture.models.providers.anthropic).toMatchObject({ baseUrl: capture.env.CONVEYOR_RELAY_URL, authHeader: true });
  });

  test("AC-7.2 a key from the harness's environment is relayed too, and its competitors stay on the coordinator", async () => {
    process.env.ANTHROPIC_OAUTH_TOKEN = "oauth-competitor";
    process.env.ANTHROPIC_AUTH_TOKEN = "auth-competitor";
    const w = await world({ provider: "anthropic", environment: { ANTHROPIC_API_KEY: "sk-ant-from-env", ANTHROPIC_OAUTH_TOKEN: "oauth-competitor", ANTHROPIC_AUTH_TOKEN: "auth-competitor" } });
    expect((await w.run({ provider: "anthropic", requests: [{ path: "/v1/messages" }] })).status).toBe("pass");
    const capture = await w.capture();
    expect(capture.env.ANTHROPIC_API_KEY).toBe(placeholderOf(capture));
    expect(capture.env.ANTHROPIC_OAUTH_TOKEN).toBeUndefined();
    expect(capture.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(w.upstream.requests[0]!.headers["x-api-key"]).toBe("sk-ant-from-env");
    expect(await everything(w)).not.toContain("sk-ant-from-env");
    expect(await everything(w)).not.toContain("competitor");
  });

  test("AC-8.1 AC-8.2 AC-9.1 an openai-codex subscription: the relay adds the token and the account, and only the model request passes", async () => {
    const w = await world({ provider: "openai-codex", auth: CODEX, refreshUrl: true });
    const before = await readFile(w.servicePi("auth.json"), "utf8");
    expect((await w.run({ provider: "openai-codex", requests: [
      { path: "/codex/responses" }, { path: "/codex/responses", method: "GET" }, { path: "/codex/other" }, { path: "/codex/responses", key: "wrong" },
    ], rewriteAuth: '{"openai-codex":{"type":"oauth","access":"x.y.z","refresh":"r","expires":1}}' })).status).toBe("pass");
    const capture = await w.capture();
    expect(capture.responses.map((response) => response.status)).toEqual([200, 403, 403, 401]);
    expect(w.upstream.requests).toHaveLength(1);
    expect(w.upstream.requests[0]).toMatchObject({ method: "POST", url: "/backend-api/codex/responses", headers: { authorization: `Bearer ${REAL_TOKEN}`, "chatgpt-account-id": "acct-real" } });
    expect(w.credentialReads.count).toBe(1);
    expect(capture.settings.transport).toBe("sse");
    const text = await everything(w);
    for (const secret of [REAL_TOKEN, "r-real"]) expect(text).not.toContain(secret);
    expect(capture.auth["openai-codex"]).toMatchObject({ type: "oauth", access: placeholderOf(capture) });
    // The placeholder carries the account claim pi reads and nothing else of the login; the refresh token is a stand-in that refreshes nothing.
    const claims = JSON.parse(Buffer.from(placeholderOf(capture).split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    expect(claims).toEqual({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-real" } });
    const standIn = capture.auth["openai-codex"]!.refresh as string;
    expect(standIn).toEqual(expect.any(String));
    expect(standIn).not.toBe("r-real");
    expect(standIn.length).toBeGreaterThan(0);
    expect(w.upstream.requests.filter((request) => request.url === "/oauth/token")).toEqual([]);
    expect(w.onWorkers()).toHaveLength(1);
    expect(await readFile(w.servicePi("auth.json"), "utf8")).toBe(before);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-8.3 an expired subscription token is refreshed once on the coordinator, and the worker holds only a placeholder", async () => {
    const refreshed = claim("acct-real");
    const w = await world({
      provider: "openai-codex", refreshUrl: true,
      auth: { "openai-codex": { type: "oauth", access: "old.token.value", refresh: "r-old", expires: 1, accountId: "acct-real" } },
      tokenEndpoint: () => ({ status: 200, body: JSON.stringify({ access_token: refreshed, refresh_token: "r-new", expires_in: 3600 }) }),
    });
    expect((await w.run({ provider: "openai-codex", requests: [{ path: "/codex/responses" }, { path: "/codex/responses" }] })).status).toBe("pass");
    expect(w.onWorkers()).toHaveLength(1);
    const tokenCalls = w.upstream.requests.filter((request) => request.url === "/oauth/token");
    expect(tokenCalls).toHaveLength(1);
    const model = w.upstream.requests.filter((request) => request.url !== "/oauth/token");
    expect(tokenCalls[0]!.body).toContain("r-old");
    expect(model).toHaveLength(2);
    for (const request of model) expect(request.headers).toMatchObject({ authorization: `Bearer ${refreshed}`, "chatgpt-account-id": "acct-real" });
    const stored = JSON.parse(await readFile(w.servicePi("auth.json"), "utf8"))["openai-codex"] as { expires: number };
    expect(stored).toMatchObject({ access: refreshed, refresh: "r-new" });
    expect(stored.expires).toBeGreaterThan(Date.now());
    const text = await everything(w);
    for (const secret of ["old.token.value", "r-old", refreshed, "r-new"]) expect(text).not.toContain(secret);
  });

  /** Seeds that no run may hand to a worker: another stored login, a custom model's key and the competing variable of the provider. */
  const seeded = async (provider: string, auth: Record<string, unknown>, competing: Record<string, string>) => {
    const streams: { label: string; bytes: Promise<Buffer> }[] = [];
    const w = await world({
      provider, auth: { ...auth, google: { type: "api_key", key: "sentinel-google-login" } }, environment: competing,
      onStream: (label, bytes) => streams.push({ label, bytes }),
    });
    await writeFile(path.join(w.configDir, "models.json"), JSON.stringify({ providers: { custom: { baseUrl: "https://custom.example.com/v1", apiKey: "sentinel-custom-model-key", models: [{ id: "m" }] } } }));
    return { w, streams };
  };
  const scan = async (w: Awaited<ReturnType<typeof world>>, streams: { label: string; bytes: Promise<Buffer> }[], secrets: string[]) => {
    const received = await Promise.all(streams.map(async ({ label, bytes }) => ({ label, text: (await bytes).toString("latin1") })));
    const text = [...received.map(({ text }) => text), await everything(w)].join("\n");
    for (const secret of ["sentinel-google-login", "sentinel-custom-model-key", ...secrets]) expect(text).not.toContain(secret);
    const prepare = received.find(({ label }) => label === PREPARE_AGENT);
    expect(prepare).toBeDefined();
    const spec = agentSpecSchema.parse(JSON.parse(prepare!.text.split("\n")[0]!));
    return spec;
  };

  test("AC-9.1 an openai run: only the placeholder reaches the worker, whatever else the coordinator holds", async () => {
    const { w, streams } = await seeded("openai", OPENAI, { OPENAI_API_KEY: "sentinel-competing-openai" });
    expect((await w.run({ provider: "openai", requests: [{ path: "/responses" }] })).status).toBe("pass");
    const capture = await w.capture();
    const spec = await scan(w, streams, ["sk-real-openai", "sentinel-competing-openai"]);
    expect(w.upstream.requests).toHaveLength(1);
    expect(spec.relay?.placeholder).toBe(placeholderOf(capture));
    expect(capture.auth).toEqual({ openai: { type: "api_key", key: placeholderOf(capture) } });
    expect(capture.held).toBe(placeholderOf(capture));
    expect(capture.env.OPENAI_API_KEY ?? placeholderOf(capture)).toBe(placeholderOf(capture));
    expect(capture.models.providers.openai).toMatchObject({ baseUrl: capture.env.CONVEYOR_RELAY_URL });
    expect(JSON.stringify(capture.models)).not.toContain("custom");
    // A fresh run holds a placeholder of its own.
    const again = await world({ auth: OPENAI });
    await again.run({ provider: "openai", requests: [{ path: "/responses" }] });
    expect(placeholderOf(await again.capture())).not.toBe(placeholderOf(capture));
  });

  test("AC-9.1 an anthropic run: only the placeholder reaches the worker, whatever else the coordinator holds", async () => {
    const { w, streams } = await seeded("anthropic", ANTHROPIC, { ANTHROPIC_API_KEY: "sentinel-competing-anthropic" });
    expect((await w.run({ provider: "anthropic", requests: [{ path: "/v1/messages" }] })).status).toBe("pass");
    const capture = await w.capture();
    const spec = await scan(w, streams, ["sk-ant-real", "sentinel-competing-anthropic"]);
    expect(w.upstream.requests).toHaveLength(1);
    expect(spec.relay?.placeholder).toBe(placeholderOf(capture));
    expect(capture.env.ANTHROPIC_API_KEY ?? placeholderOf(capture)).toBe(placeholderOf(capture));
    expect(JSON.stringify(capture.auth)).not.toContain("sentinel");
    expect(capture.models.providers.anthropic).toMatchObject({ baseUrl: capture.env.CONVEYOR_RELAY_URL });
  });

  test("AC-9.1 an openai-codex run: only the placeholder reaches the worker, whatever else the coordinator holds", async () => {
    const { w, streams } = await seeded("openai-codex", CODEX, { OPENAI_API_KEY: "sentinel-competing-openai" });
    expect((await w.run({ provider: "openai-codex", requests: [{ path: "/codex/responses" }] })).status).toBe("pass");
    const capture = await w.capture();
    const spec = await scan(w, streams, [REAL_TOKEN, "r-real", "sentinel-competing-openai"]);
    expect(w.upstream.requests).toHaveLength(1);
    expect(spec.relay?.placeholder).toBe(placeholderOf(capture));
    expect(capture.auth["openai-codex"]).toMatchObject({ type: "oauth", access: placeholderOf(capture) });
    expect(Object.keys(capture.auth)).toEqual(["openai-codex"]);
  });
});

/** Every file below a directory with its content. */
async function contents(directory: string): Promise<Record<string, string>> {
  const entries = existsSync(directory) ? await readdir(directory, { recursive: true, withFileTypes: true }) : [];
  return Object.fromEntries(await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(directory, file), await readFile(file, "utf8")] as const;
  })));
}

const MACHINE = { publicRepositories: false };
const RECORD = "2026-11-13T10-00-00-000Z_s1.jsonl";
const OTHER = "2026-11-13T10-00-00-000Z_other.jsonl";
const ASKED = JSON.stringify({ version: 1, outcome: "failure", status: "needs-input", summary: "Asked", reason: "Which?" });

/** The pi of the session cases: it records what it was given and found in `seen`, and keeps its session record in `--session-dir`, as pi does. */
const sessionPi = (seen: string) => `
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const seen = ${JSON.stringify(seen)};
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const stdin = await Bun.stdin.text();
const mode = existsSync(seen + "/mode.json") ? JSON.parse(readFileSync(seen + "/mode.json", "utf8")) : {};
const directory = flag("--session-dir");
const resume = flag("--session");
mkdirSync(directory, { recursive: true });
writeFileSync(seen + "/arguments", args.join("\\n"));
writeFileSync(seen + "/prompt", stdin);
writeFileSync(seen + "/sessions", readdirSync(directory).sort().map((name) => name + "\\n").join(""));
if (resume) writeFileSync(seen + "/read", readFileSync(resume, "utf8"));
if (mode.walk) {
  const job = path.resolve(process.env.HOME, "..");
  const tree = {};
  const walk = (dir) => { for (const item of readdirSync(dir, { withFileTypes: true })) { const file = path.join(dir, item.name); if (item.isDirectory()) walk(file); else if (item.isFile()) tree[path.relative(job, file)] = readFileSync(file, "utf8"); } };
  walk(job);
  writeFileSync(seen + "/tree.json", JSON.stringify(tree));
}
if (mode.strays) {
  const agent = process.env.PI_CODING_AGENT_DIR;
  for (const name of ["auth.json", "settings.json", "models.json", "mcp.json"]) writeFileSync(agent + "/" + name, "worker-wrote");
  writeFileSync(process.env.HOME + "/stray.txt", "worker-wrote");
}
if (resume) {
  appendFileSync(resume, JSON.stringify({ turn: 2 }) + "\\n");
  if (mode.forge) {
    writeFileSync(directory + "/${OTHER}", "forged");
    writeFileSync(directory + "/2026-11-13T10-00-00-000Z_fresh.jsonl", "fresh");
  }
} else {
  if (!mode.done) {
    writeFileSync(seen + "/asking", "");
    while (!existsSync(seen + "/asked")) await Bun.sleep(20);
  }
  appendFileSync(directory + "/" + (mode.record ?? "${RECORD}"), JSON.stringify({ turn: 1, nonce: mode.nonce }) + "\\n");
}
process.stdout.write((resume || mode.done ? ${JSON.stringify(piEvents("s1", [assistant(JSON.stringify(VALID_RESULT))]))} : ${JSON.stringify(piEvents("s1", [assistant(ASKED)]))}) + "\\n");
`;

describe("a pi session that goes on elsewhere", () => {
  const LOGIN = { auth: { openai: { type: "api_key", key: "sk-real-openai" } }, command: "installed", script: sessionPi };
  const scenario: Scenario = { provider: "openai", requests: [] };
  const nonce = () => `nonce-${crypto.randomUUID()}`;
  type World = Awaited<ReturnType<typeof world>>;
  const stored = (w: World) => path.join(w.configDir, "conveyor-sessions");
  const mode = (w: World, value: Record<string, unknown>) => writeFile(path.join(w.seen, "mode.json"), JSON.stringify(value));
  const seen = (w: World, name: string) => readFile(path.join(w.seen, name), "utf8");
  const machines = (w: World) => w.onWorkers().map(({ machine }) => (machine?.kind === "worker" ? machine.name : "")).sort();

  /** The first run, on `place`: it writes the record, asks "Which?" and the owner answers. */
  async function asked(w: World, place: "local" | "remote", extra: Record<string, unknown> = {}) {
    const marker = nonce();
    await mode(w, { nonce: marker, ...extra });
    w.config.settings.placement = place;
    const running = w.run(scenario);
    while (!existsSync(path.join(w.seen, "asking"))) await Bun.sleep(20);
    const question = w.store.openQuestion({ issueId: "i1", runId: w.runsOf().at(-1)!.id, prompt: "Which?", reason: "need it", options: [] });
    await writeFile(path.join(w.seen, "asked"), "");
    expect((await running).status).toBe("pending");
    w.store.answerQuestion(question.id, "web", { answer: "That one" });
    return `{"turn":1,"nonce":"${marker}"}\n`;
  }
  const answered = async (w: World, place: "local" | "remote") => {
    w.config.settings.placement = place;
    return w.run(scenario, { resumed: true });
  };
  const notResumed = (w: World) => {
    const events = w.runsOf().flatMap((run) => w.store.listRunEvents(run.id).filter(({ type }) => type === "session").map(({ payload }) => payload));
    expect(events.filter((payload) => (payload as { resumed?: boolean }).resumed === false)).toEqual([]);
    expect(w.store.listConversationMessages("i1").some(({ message }) => message.includes("cannot be resumed"))).toBe(false);
  };
  /** The answer's prompt and arguments: the continuation, not a fresh start, and `--session` the file the process read. */
  const hearsAnswer = async (w: World) => {
    const prompt = await seen(w, "prompt");
    expect(prompt).toContain("That one");
    expect(prompt).toContain("Which?");
    expect(prompt).toContain("Your question was answered");
    expect(prompt).not.toContain("Do it.");
    const args = (await seen(w, "arguments")).split("\n");
    expect(args[args.indexOf("--session") + 1]).toMatch(/_s1\.jsonl$/);
  };

  test("AC-1.1 AC-4.1 a question asked here is answered on a worker, whose pi reads the record written before it and gets the answer", async () => {
    const w = await world(LOGIN);
    const first = await asked(w, "local");
    expect((await answered(w, "remote")).status).toBe("pass");
    expect(machines(w)).toEqual(["pi"]);
    expect(await seen(w, "read")).toBe(first);
    expect(first).toContain("nonce-");
    const args = (await seen(w, "arguments")).split("\n");
    expect(args[args.indexOf("--session") + 1]).toContain(path.join("home", ".pi", "agent", "sessions"));
    await hearsAnswer(w);
    notResumed(w);
  });

  test("AC-1.2 what the resumed pi appended comes back and replaces the record, in one file", async () => {
    const w = await world(LOGIN);
    const first = await asked(w, "local");
    expect((await answered(w, "remote")).status).toBe("pass");
    expect(await contents(stored(w))).toEqual({ [RECORD]: `${first}{"turn":2}\n` });
    expect(await piSessionProblem({ sessionId: "s1", env: { PI_CODING_AGENT_DIR: w.configDir } })).toBeNull();
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("AC-2.1 AC-4.2 a question asked on a worker is answered here, by a pi that reads the worker's record and gets the answer", async () => {
    const w = await world(LOGIN);
    const first = await asked(w, "remote");
    expect(machines(w)).toEqual(["pi"]);
    expect((await answered(w, "local")).status).toBe("pass");
    expect(await seen(w, "read")).toBe(first);
    await hearsAnswer(w);
    expect(machines(w)).toEqual(["pi"]);
  });

  test("AC-2.2 the coordinator holds the worker's session as a resumable record and treats it as one", async () => {
    const w = await world(LOGIN);
    const first = await asked(w, "remote");
    expect(await contents(stored(w))).toEqual({ [RECORD]: first });
    expect(await piSessionProblem({ sessionId: "s1", env: { PI_CODING_AGENT_DIR: w.configDir } })).toBeNull();
    expect((await answered(w, "local")).status).toBe("pass");
    notResumed(w);
  });

  test("AC-2.3 a worker run returns only pi's sessions folder: its login, settings, models, mcp and stray files stay there", async () => {
    const w = await world(LOGIN);
    await writeFile(w.servicePi("settings.json"), "{}");
    const before = await contents(w.configDir);
    const first = await asked(w, "remote", { strays: true });
    const after = await contents(w.configDir);
    const outside = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([name]) => !name.startsWith("conveyor-sessions")));
    expect(outside(after)).toEqual(outside(before));
    expect(Object.keys(after).filter((name) => name.startsWith("conveyor-sessions"))).toEqual([path.join("conveyor-sessions", RECORD)]);
    expect(after[path.join("conveyor-sessions", RECORD)]).toBe(first);
    expect(JSON.stringify(await contents(w.configDir))).not.toContain("worker-wrote");
    expect(JSON.stringify(await contents(w.workspace))).not.toContain("worker-wrote");
  });

  test("AC-3.1 AC-4.3 a question asked on one worker is answered on another, whose pi reads the first one's record and gets the answer", async () => {
    const w = await world({ ...LOGIN, connection: { machines: { pi: MACHINE, other: MACHINE } } });
    const first = await asked(w, "remote");
    await w.replaceWorker();
    expect((await answered(w, "remote")).status).toBe("pass");
    expect(machines(w)).toEqual(["other", "pi"]);
    expect(await seen(w, "read")).toBe(first);
    await hearsAnswer(w);
    expect(await contents(stored(w))).toEqual({ [RECORD]: `${first}{"turn":2}\n` });
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  /** Records of other sessions and the operator's own: what a resumed run must not be given. */
  async function seeded(w: World) {
    await mkdir(stored(w), { recursive: true });
    await mkdir(w.servicePi("sessions"), { recursive: true });
    await writeFile(path.join(stored(w), OTHER), "private-other");
    await writeFile(w.servicePi(path.join("sessions", RECORD)), "operator");
  }

  test("AC-5.1 a worker resuming a session is given only that session's record", async () => {
    const w = await world(LOGIN);
    const first = await asked(w, "local", { walk: true });
    await seeded(w);
    expect((await answered(w, "remote")).status).toBe("pass");
    expect(await seen(w, "sessions")).toBe(`${RECORD}\n`);
    expect(await seen(w, "read")).toBe(first);
    const tree = await seen(w, "tree.json");
    expect(tree).not.toContain("private-other");
    expect(tree).not.toContain("operator");
  });

  test("AC-5.2 a worker cannot replace another session's record, while the resumed one is updated", async () => {
    const w = await world(LOGIN);
    const first = await asked(w, "local", { forge: true });
    await seeded(w);
    const login = await readFile(w.servicePi("auth.json"), "utf8");
    expect((await answered(w, "remote")).status).toBe("pass");
    const files = await contents(stored(w));
    expect(files[OTHER]).toBe("private-other");
    expect(files[RECORD]).toBe(`${first}{"turn":2}\n`);
    expect(await readFile(w.servicePi(path.join("sessions", RECORD)), "utf8")).toBe("operator");
    expect(await readFile(w.servicePi("auth.json"), "utf8")).toBe(login);
  });

  test("AC-5.3 a newer record whose id merely ends with the resumed one is not taken for it", async () => {
    const w = await world(LOGIN);
    const first = await asked(w, "local");
    await writeFile(path.join(stored(w), "2027-01-01T00-00-00-000Z_x_s1.jsonl"), "other-session");
    expect((await answered(w, "remote")).status).toBe("pass");
    expect(await seen(w, "sessions")).toBe(`${RECORD}\n`);
    expect(await seen(w, "read")).toBe(first);
  });

  test("AC-5.5 a worker run that resumes nothing is given no session record, and the others stay as they were", async () => {
    const w = await world(LOGIN);
    await mkdir(stored(w), { recursive: true });
    const before = { [RECORD]: "turn-of-s1\n", [OTHER]: "private-other" };
    for (const [name, text] of Object.entries(before)) await writeFile(path.join(stored(w), name), text);
    const marker = nonce();
    await mode(w, { nonce: marker, record: "2026-11-13T10-00-00-000Z_fresh.jsonl", done: true });
    w.config.settings.placement = "remote";
    expect((await w.run(scenario)).status).toBe("pass");
    expect(await seen(w, "sessions")).toBe("");
    expect(await seen(w, "arguments")).not.toContain("--session\n");
    const after = await contents(stored(w));
    expect(after[OTHER]).toBe("private-other");
    expect(after[RECORD]).toBe("turn-of-s1\n");
    expect(after["2026-11-13T10-00-00-000Z_fresh.jsonl"]).toContain(marker);
  });
});

describe("services of a pi agent on a worker", () => {
  test("AC-5.5 the file its commands source exports the connection values and still unsets the harness's variables", async () => {
    const w = await world({
      auth: { openai: { type: "api_key", key: "sk-real-openai" } },
      services: { postgres: { image: { reference: "example.com/db:1" }, ports: [5432], environment: {}, readiness: { command: ["true"], interval: "100ms", timeout: "5s" }, values: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres" } } },
      stage: { services: ["postgres"] },
    });
    expect(await w.run({ provider: "openai", requests: [] })).toMatchObject(result);
    const { commandEnvironment, env } = await w.capture();
    expect(commandEnvironment).toContain("export DATABASE_URL='postgres://postgres:test@127.0.0.1:5432/postgres'");
    expect(commandEnvironment).toMatch(/^unset .*PI_CODING_AGENT_DIR/m);
    // The harness itself has them too.
    expect(env.DATABASE_URL).toBe("postgres://postgres:test@127.0.0.1:5432/postgres");
  });
});
