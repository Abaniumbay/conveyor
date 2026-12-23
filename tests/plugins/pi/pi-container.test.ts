import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { ConveyorStore } from "../../../src/db/store";
import { mcpSocketPath } from "../../../src/isolation/mcp-socket";
import { piHarness } from "../../../src/plugins/pi/harness";
import { createTaskRegistry } from "../../../src/tasks/catalogue";
import { runTask } from "../../../src/tasks/contract";
import type { TaskContext } from "../../../src/tasks/context";
import type { TaskDeps } from "../../../src/tasks/deps";
import { load } from "../../config/run-access-fixture";
import { resolveFilesystemPath } from "../../../src/core/paths";
import { ContainerSetupError, type AgentContainer } from "../../../src/isolation/agent-container";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runPi } from "../../../src/plugins/pi/pi";
import type { RunEnvelope } from "../../../src/runner/result";
import { fakeEngines, forwardsOf, IMAGE, mountsOf, valueOf, values } from "../../support/fake-container-engine";
import { assistant, installFakePi, piEvents, VALID_RESULT } from "../../support/fake-pi";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../../support/relay-upstream";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

setDefaultTimeout(60_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * The process that runs in the fake engine's container: it reads what the container was given the way
 * pi does (the environment file, then the private agent directory), sends the requests the scenario
 * names over the relay's socket (the one the holder forwards for the relay's port), probes its control
 * proxy, scans everything it can see for the scenario's needles and prints pi's events.
 */
const CONTAINER_PROCESS = `
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
const dir = process.env.FAKE_DIR;
const scenario = JSON.parse(fs.readFileSync(dir + "/scenario.json", "utf8"));
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const env = Object.fromEntries(read(process.env.ENVFILE).split("\\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
const agent = env.PI_CODING_AGENT_DIR;
const authText = read(agent + "/auth.json");
const modelsText = read(agent + "/models.json");
const settingsText = read(agent + "/settings.json");
const auth = authText ? JSON.parse(authText) : {};
const entry = modelsText ? JSON.parse(modelsText).providers?.[scenario.provider] : undefined;
const record = auth[scenario.provider];
const held = record?.key ?? record?.access ?? env[scenario.variable] ?? null;
const forwards = (name) => JSON.parse(fs.readFileSync(dir + "/holder-" + name, "utf8").split("\\n").filter(Boolean).at(-1)).forwards;
const holder = read(dir + "/holders.log")?.split("\\n").filter(Boolean).at(-1);
const socketFor = (port) => forwards(holder).find((forward) => forward.port === port)?.socket;
const out = { held, baseUrl: entry?.baseUrl ?? null, authText, modelsText, settingsText, responses: [], probe: {}, scan: {} };

const request = (step) => new Promise((resolve) => {
  const key = step.key === undefined ? held : step.key;
  let headers = {};
  if (step.kind === "anthropic") headers = { "x-api-key": key, ...(entry?.authHeader ? { authorization: "Bearer " + key } : {}) };
  else if (step.kind === "codex") headers = { authorization: "Bearer " + key, "chatgpt-account-id": "chosen-by-the-container" };
  else if (key !== null) headers = { authorization: "Bearer " + key };
  const req = http.request({ socketPath: socketFor(3140), path: step.path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
    let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode, body, sent: key }));
  });
  req.on("error", (e) => resolve({ error: e.code }));
  req.end('{"input":"hi"}');
});
for (const step of scenario.requests ?? []) out.responses.push(await request(step));

const connect = (host, proxyUrl) => new Promise((resolve) => {
  const proxy = new URL(proxyUrl);
  const socket = net.connect(socketFor(Number(proxy.port)));
  let raw = "";
  socket.on("error", (e) => resolve(e.code));
  socket.on("data", (c) => { raw += c; if (raw.includes("\\r\\n\\r\\n")) { socket.destroy(); resolve(raw.split(" ")[1]); } });
  const credentials = Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
  const authorization = proxy.username ? "Proxy-Authorization: Basic " + credentials + "\\r\\n" : "";
  socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n" + authorization + "\\r\\n");
});
if (scenario.probe) {
  const commandEnv = read(scenario.artifacts + "/net/command-environment");
  const dataProxy = commandEnv.match(/export HTTPS_PROXY='([^']+)'/)[1];
  out.probe = { control: {}, data: {} };
  for (const host of scenario.probe) {
    out.probe.control[host] = await connect(host, env.HTTPS_PROXY);
    out.probe.data[host] = await connect(host, dataProxy);
  }
}

if (scenario.needles) {
  const needles = scenario.needles.map((value) => Buffer.from(value));
  const volumes = (read(dir + "/runs.log") ?? "").split("\\n").flatMap((line, index, lines) => (lines[index - 1] === "--volume" ? [line.split(":")[0]] : []));
  const roots = { home: env.HOME, artifacts: scenario.artifacts, scratch: env.TMPDIR, mounts: volumes };
  for (const [name, list] of Object.entries(roots)) {
    const result = { scanned: 0, hits: [] };
    const walk = (file) => {
      let stat; try { stat = fs.lstatSync(file); } catch { return; }
      if (stat.isDirectory()) { for (const item of fs.readdirSync(file)) walk(path.join(file, item)); return; }
      if (!stat.isFile() || stat.size > 2_000_000) return;
      result.scanned += 1;
      const content = fs.readFileSync(file);
      if (needles.some((needle) => content.includes(needle))) result.hits.push(file);
    };
    for (const root of [list].flat()) if (root) walk(root);
    out.scan[name] = result;
  }
  out.envHit = needles.some((needle) => Buffer.from(JSON.stringify([env, process.argv])).includes(needle));
}
if (scenario.tamper) fs.writeFileSync(agent + "/auth.json", JSON.stringify({ openai: { type: "api_key", key: "tampered" } }));
if (scenario.session) fs.writeFileSync(agent + "/sessions/" + scenario.session.file, scenario.session.content);
out.env = env;
out.home = env.HOME;
fs.writeFileSync(dir + "/out.json", JSON.stringify(out));
process.stdout.write(fs.readFileSync(dir + "/events.jsonl", "utf8") + "\\n");
`;

interface Scenario {
  provider?: string;
  requests?: Array<{ path: string; kind?: "openai" | "anthropic" | "codex"; key?: string | null }>;
  probe?: string[];
  scan?: boolean;
  tamper?: boolean;
  session?: { file: string; content: string };
}

interface Options {
  auth?: unknown;
  models?: unknown;
  provider?: string;
  model?: string;
  credentialVariables?: string[];
  /** Variables of the coordinator's own environment, restored afterwards. */
  processEnvironment?: Record<string, string>;
  /** `null`: no agentEgress. */
  egress?: { httpsHosts: string[]; controlPlaneHosts?: string[] } | null;
  scenario?: Scenario;
  needles?: string[];
  /** Where the identity provider answers a token refresh. */
  token?: (body: string) => { status: number; body: string };
  toolchainPaths?: (paths: { service: string }) => string[];
  writableRoots?: (paths: { service: string }) => string[];
  /** Run the container's process; false: the engine only prints pi's events. */
  process?: boolean;
  dial?: boolean;
}

const HOUR = 3_600_000;
const codexEntry = (extra: Record<string, unknown> = {}) => ({ type: "oauth", access: "REAL-ACCESS", refresh: "REAL-REFRESH-1", expires: Date.now() + HOUR, accountId: "acct-1", ...extra });
const apiKey = (key: string) => ({ type: "api_key", key });
const refreshAnswer = () => ({ status: 200, body: JSON.stringify({ access_token: "REAL-ACCESS-2", refresh_token: "REAL-REFRESH-2", expires_in: 3600 }) });

async function piWorld(options: Options = {}) {
  const fake = await fakeEngines(cleanups);
  const base = await shortTemporaryDirectory("cv-pic-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, artifacts, service] = ["ws", "artifacts/run", "service-pi"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, artifacts, service].map((directory) => mkdir(directory, { recursive: true })));
  const write = (name: string, value: unknown) => writeFile(path.join(service, name), typeof value === "string" ? value : JSON.stringify(value));
  if (options.auth !== undefined) await write("auth.json", options.auth);
  if (options.models !== undefined) await write("models.json", options.models);
  for (const [name, value] of Object.entries(options.processEnvironment ?? {})) {
    const before = process.env[name];
    process.env[name] = value;
    cleanups.push(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
  const upstream: RelayUpstream = await startRelayUpstream(await throwawayCertificate(), options.token);
  cleanups.push(() => upstream.close());
  const model = options.dial ? net.createServer((socket) => { socket.on("error", () => {}); socket.end("model"); }) : undefined;
  if (model) {
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => model.close());
  }
  const pi = await installFakePi(path.join(base, "pi"), `await Bun.write(${JSON.stringify(`${base}/ran-on-host`)}, "x");\n`);
  await writeFile(path.join(fake.dir, "events.jsonl"), piEvents("sess-1", [assistant(JSON.stringify(VALID_RESULT))]));
  const scenario = { provider: options.provider, variable: options.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY", artifacts: resolveFilesystemPath(artifacts), needles: options.needles, ...options.scenario };
  await writeFile(path.join(fake.dir, "scenario.json"), JSON.stringify(scenario));
  await writeFile(path.join(fake.dir, "container.ts"), CONTAINER_PROCESS);
  await fake.behave(options.process === false ? `cat "${fake.dir}/events.jsonl"` : `FAKE_DIR="${fake.dir}" ENVFILE="$envfile" bun "${fake.dir}/container.ts" || status=1`);
  const container: AgentContainer = { engine: "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
  const egress = options.egress === null ? {} : { egress: { ...(options.egress ?? { httpsHosts: [], controlPlaneHosts: ["api.openai.com"] }), ...(model ? { resolve: async () => ["203.0.113.1"], dial: () => net.connect((model.address() as net.AddressInfo).port, "127.0.0.1") } : {}) } };
  const baseUrl = `https://localhost:${upstream.port}`;
  const command = pi.command;
  let envelope: RunEnvelope | undefined;
  const error = await runPi({
    command, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
    mcp: { command, args: ["mcp"] },
    runner: { type: "pi", command, credentialVariables: options.credentialVariables ?? [], ...(options.provider ? { provider: options.provider } : {}) } as never,
    ...(options.model ? { model: options.model } : {}),
    env: { ...defaultRunVariables(), PI_CODING_AGENT_DIR: service },
    ...egress,
    ...(options.toolchainPaths ? { toolchainPaths: options.toolchainPaths({ service }) } : {}),
    ...(options.writableRoots ? { writableRoots: options.writableRoots({ service }) } : {}),
    routing: { upstreams: { openai: `${baseUrl}/v1`, anthropic: baseUrl, "openai-codex": `${baseUrl}/backend-api` }, refreshUrl: `${baseUrl}/oauth/token`, ca: upstream.cert },
    container,
  }).then((result) => { envelope = result; return undefined; }, (failure: Error) => failure);
  const out = async () => JSON.parse(await readFile(path.join(fake.dir, "out.json"), "utf8")) as Record<string, any>;
  /** Everything the engine and the holder were given. */
  const given = async () => JSON.stringify([await fake.runs(), await fake.holders(), await fake.env(), await fake.stdin(), await fake.mcpConfig(), await fake.calls()]);
  return { fake, base, service, artifacts, workspace, upstream, envelope, error, out, given, container };
}
type World = Awaited<ReturnType<typeof piWorld>>;
const modelRequests = (w: World) => w.upstream.requests.filter((request) => request.url !== "/oauth/token");
const tokenRequests = (w: World) => w.upstream.requests.filter((request) => request.url === "/oauth/token");
/** The scan's report: the scanned trees held files and none held a needle. */
function expectClean(report: { scan: Record<string, { scanned: number; hits: string[] }>; envHit: boolean }) {
  expect(report.scan.home!.scanned).toBeGreaterThan(0);
  expect(report.scan.artifacts!.scanned).toBeGreaterThan(0);
  expect(report.scan.mounts!.scanned).toBeGreaterThan(0);
  for (const result of Object.values(report.scan)) expect(result.hits).toEqual([]);
  expect(report.envHit).toBe(false);
}
const OTHER_LOGINS = { anthropic: apiKey("REAL-ANT-KEY"), google: apiKey("REAL-GOOGLE-KEY"), "openai-codex": codexEntry() };

describe("a pi run with an image starts in a container", () => {
  test("AC-1.1: an authenticated run starts pi in a container from the image, never on the host or in Bubblewrap", async () => {
    const w = await piWorld({ provider: "openai", auth: { openai: apiKey("sk-real-openai") }, process: false });
    expect(w.error).toBeUndefined();
    expect(w.envelope!.stageResult.summary).toBe("Done");
    expect(w.envelope!.sessionId).toBe("sess-1");
    const runs = await w.fake.runs();
    expect(runs).toHaveLength(1);
    const argv = runs[0]!;
    const command = argv.slice(argv.indexOf(IMAGE) + 1);
    const executable = command.findIndex((argument) => argument.endsWith("/cli.js"));
    expect(executable).toBeGreaterThan(0);
    expect(path.isAbsolute(command[0]!)).toBe(true);
    for (const program of [command[0]!, command[executable]!]) {
      expect(mountsOf(argv).some((mount) => mount.target === resolveFilesystemPath(program) && mount.readOnly)).toBe(true);
    }
    expect(valueOf(argv, "--workdir")).toBe("/workspace");
    expect(mountsOf(argv)).toContainEqual({ source: resolveFilesystemPath(w.workspace), target: "/workspace", readOnly: false });
    expect(await w.fake.bwrap()).toBe("");
    expect(existsSync(path.join(w.base, "ran-on-host"))).toBe(false);
  });

  test("AC-1.3: without agentEgress the run network has empty allowlists and forwards the relay; with agentEgress its hosts are kept as given", async () => {
    const withoutPolicy = await piWorld({ provider: "openai", auth: { openai: apiKey("sk-real-openai") }, egress: null, scenario: { probe: ["api.openai.com", "registry.example.com"] } });
    expect(withoutPolicy.error).toBeUndefined();
    const withPolicy = await piWorld({
      provider: "openai", auth: { openai: apiKey("sk-real-openai") }, dial: true,
      egress: { httpsHosts: ["registry.example.com"], controlPlaneHosts: ["api.openai.com"] }, scenario: { probe: ["api.openai.com", "registry.example.com"] },
    });
    expect(withPolicy.error).toBeUndefined();
    const baseline = await piWorld({ egress: null });
    expect(baseline.error).toBeUndefined();
    const [baselineHolder] = await baseline.fake.holders();
    for (const w of [withoutPolicy, withPolicy]) {
      const holders = await w.fake.holders();
      expect(holders).toHaveLength(1);
      const [argv] = await w.fake.runs();
      expect(valueOf(argv!, "--network")).toBe(`container:${holders[0]![holders[0]!.indexOf("--name") + 1]}`);
      expect(JSON.stringify([argv, holders[0]]).includes("host")).toBe(false);
      expect(forwardsOf(holders[0]!).filter(({ port }) => port !== 3140).map(({ port }) => port)).toEqual(forwardsOf(baselineHolder!).map(({ port }) => port));
      expect(forwardsOf(holders[0]!).find((forward) => forward.port === 3140)?.socket).toBe(path.join(resolveFilesystemPath(w.artifacts), "net", "relay.sock"));
      expect(argv!.some((argument) => argument === "--publish" || argument === "-p")).toBe(false);
    }
    // Without a policy nothing is allowed; the relay adds no host to a policy that has one.
    expect((await withoutPolicy.out()).probe).toEqual({
      control: { "api.openai.com": "403", "registry.example.com": "403" },
      data: { "api.openai.com": "403", "registry.example.com": "403" },
    });
    expect((await withPolicy.out()).probe).toEqual({
      control: { "api.openai.com": "200", "registry.example.com": "403" },
      data: { "api.openai.com": "403", "registry.example.com": "200" },
    });
  });
});

describe("a pi container run relays an API-key login", () => {
  test("AC-2.1: an openai key from auth.json reaches OpenAI through the relay; the container only has the placeholder", async () => {
    const w = await piWorld({ provider: "openai", auth: { openai: apiKey("sk-real-openai") }, scenario: { requests: [{ path: "/responses" }] } });
    expect(w.error).toBeUndefined();
    const out = await w.out();
    expect(out.responses[0].status).toBe(200);
    expect(modelRequests(w)).toHaveLength(1);
    expect(modelRequests(w)[0]).toMatchObject({ url: "/v1/responses", headers: { authorization: "Bearer sk-real-openai" } });
    expect(out.responses[0].sent).not.toBe("sk-real-openai");
    expect(JSON.parse(out.modelsText).providers.openai.baseUrl).toBe("http://127.0.0.1:3140");
    expect(out.baseUrl).toBe("http://127.0.0.1:3140");
  });

  test("AC-2.2: an openai key from the runner's key variable is relayed too, and the variable holds the placeholder", async () => {
    const w = await piWorld({ provider: "openai", credentialVariables: ["OPENAI_API_KEY"], processEnvironment: { OPENAI_API_KEY: "sk-env-openai" }, scenario: { requests: [{ path: "/responses" }] } });
    expect(w.error).toBeUndefined();
    expect(modelRequests(w)).toHaveLength(1);
    expect(modelRequests(w)[0]!.headers.authorization).toBe("Bearer sk-env-openai");
    const env = await w.fake.env();
    expect(env.OPENAI_API_KEY).toBe(env.CONVEYOR_RELAY_PLACEHOLDER);
    expect(env.OPENAI_API_KEY).not.toBe("sk-env-openai");
    expect(JSON.stringify(await w.given())).not.toContain("sk-env-openai");
  });

  test("AC-2.3: the relay serves only the run's placeholder: another or no credential never reaches the upstream", async () => {
    const w = await piWorld({ provider: "openai", auth: { openai: apiKey("sk-real-openai") }, scenario: { requests: [{ path: "/responses" }, { path: "/responses", key: "wrong" }, { path: "/responses", key: null }] } });
    expect(w.error).toBeUndefined();
    const out = await w.out();
    expect(out.responses.map((response: { status: number }) => response.status)).toEqual([200, 401, 401]);
    expect(modelRequests(w)).toHaveLength(1);
  });

  test("AC-3.1: an anthropic key is relayed in x-api-key, and the upstream never sees the placeholder", async () => {
    const w = await piWorld({ provider: "anthropic", auth: { anthropic: apiKey("sk-ant-real") }, egress: { httpsHosts: [], controlPlaneHosts: ["api.anthropic.com"] }, scenario: { requests: [{ path: "/v1/messages", kind: "anthropic" }] } });
    expect(w.error).toBeUndefined();
    const out = await w.out();
    expect(JSON.parse(out.modelsText)).toEqual({ providers: { anthropic: { baseUrl: "http://127.0.0.1:3140", authHeader: true } } });
    expect(modelRequests(w)).toHaveLength(1);
    const [received] = modelRequests(w);
    expect(received!.url).toBe("/v1/messages");
    expect(received!.headers["x-api-key"]).toBe("sk-ant-real");
    expect(received!.headers.authorization).toBeUndefined();
    expect(JSON.stringify([received!.headers, received!.body])).not.toContain(out.held);
  });
});

describe("a pi container run relays a subscription login", () => {
  const codexRequest = { path: "/codex/responses", kind: "codex" as const };
  const upstreamRequest = (w: World) => modelRequests(w)[0]!;

  test("AC-4.1: the backend gets the stored token and the account the coordinator sets, not the container's", async () => {
    const w = await piWorld({ provider: "openai-codex", auth: { "openai-codex": codexEntry() }, egress: null, scenario: { requests: [codexRequest] } });
    expect(w.error).toBeUndefined();
    const out = await w.out();
    expect(out.responses[0].status).toBe(200);
    expect(modelRequests(w)).toHaveLength(1);
    expect(upstreamRequest(w)).toMatchObject({ url: "/backend-api/codex/responses", headers: { authorization: "Bearer REAL-ACCESS", "chatgpt-account-id": "acct-1" } });
    expect(JSON.parse(out.settingsText).transport).toBe("sse");
    const record = JSON.parse(out.authText)["openai-codex"];
    expect(record).toMatchObject({ type: "oauth", refresh: "conveyor-relay-no-refresh", accountId: "acct-1" });
    expect(record.access).toBe(out.held);
    expect(JSON.stringify(out.authText)).not.toContain("REAL-");
    expect(tokenRequests(w)).toHaveLength(0);
  });

  test("AC-4.2: an expired token is refreshed on the coordinator and the request goes out with the new one", async () => {
    const entry = codexEntry({ expires: Date.now() - 60_000 });
    const w = await piWorld({
      provider: "openai-codex", auth: { "openai-codex": entry, openai: apiKey("sk-other") }, egress: null, token: refreshAnswer,
      needles: ["REAL-ACCESS", "REAL-REFRESH"], scenario: { requests: [codexRequest], scan: true },
    });
    expect(w.error).toBeUndefined();
    expect(tokenRequests(w)).toHaveLength(1);
    expect(tokenRequests(w)[0]!.body).toContain("REAL-REFRESH-1");
    expect(upstreamRequest(w).headers.authorization).toBe("Bearer REAL-ACCESS-2");
    const stored = JSON.parse(await readFile(path.join(w.service, "auth.json"), "utf8"));
    expect(stored["openai-codex"]).toMatchObject({ access: "REAL-ACCESS-2", refresh: "REAL-REFRESH-2" });
    expect(stored.openai).toEqual(apiKey("sk-other"));
    expect(((await Bun.file(path.join(w.service, "auth.json")).stat()).mode & 0o777).toString(8)).toBe("600");
    expectClean(await w.out() as never);
    expect(await w.given()).not.toMatch(/REAL-(ACCESS-2|REFRESH-[12])/);
  });

  test("AC-4.3: a model named openai-codex/<model> selects the subscription without a runner provider", async () => {
    const w = await piWorld({ model: "openai-codex/gpt-5", auth: { "openai-codex": codexEntry() }, egress: null, scenario: { provider: "openai-codex", requests: [codexRequest] } });
    expect(w.error).toBeUndefined();
    expect(w.envelope!.stageResult.summary).toBe("Done");
    expect(upstreamRequest(w)).toMatchObject({ url: "/backend-api/codex/responses", headers: { authorization: "Bearer REAL-ACCESS", "chatgpt-account-id": "acct-1" } });
    const [argv] = await w.fake.runs();
    expect(values(argv!, "--model")).toEqual(["openai-codex/gpt-5"]);
  });
});

describe("a relayed pi container run holds no real credential", () => {
  const needles = ["REAL-"];
  const stored = { openai: apiKey("REAL-OPENAI-KEY"), ...OTHER_LOGINS };
  const models = { providers: { custom: { baseUrl: "https://x.example", apiKey: "REAL-MODELS-KEY" } } };

  test("AC-5.1: an openai run exposes only the placeholder: not the login, other logins, models.json keys or the environment's key", async () => {
    const w = await piWorld({
      provider: "openai", auth: stored, models, credentialVariables: ["OPENAI_API_KEY"], processEnvironment: { OPENAI_API_KEY: "REAL-ENV-OPENAI" },
      needles, scenario: { scan: true, requests: [{ path: "/responses" }] },
    });
    expect(w.error).toBeUndefined();
    const out = await w.out();
    expectClean(out as never);
    expect(await w.given()).not.toContain("REAL-");
    const placeholder = out.env.CONVEYOR_RELAY_PLACEHOLDER;
    expect(placeholder.length).toBeGreaterThan(20);
    expect(JSON.parse(out.authText)).toEqual({ openai: { type: "api_key", key: placeholder } });
    expect(JSON.parse(out.modelsText)).toEqual({ providers: { openai: { baseUrl: "http://127.0.0.1:3140" } } });
    expect(out.env.OPENAI_API_KEY).toBe(placeholder);
    for (const [name, value] of Object.entries(out.env as Record<string, string>)) if (/KEY|TOKEN|SECRET/.test(name) && !name.startsWith("CONVEYOR_")) expect(value).toBe(placeholder);
    expect(modelRequests(w)[0]!.headers.authorization).toBe("Bearer REAL-OPENAI-KEY");
  });

  test("AC-5.2: an anthropic run holds no real key or OAuth token", async () => {
    const w = await piWorld({
      provider: "anthropic", auth: { anthropic: apiKey("REAL-ANT-KEY"), openai: apiKey("REAL-OPENAI-KEY"), "openai-codex": codexEntry() }, models,
      credentialVariables: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
      processEnvironment: { ANTHROPIC_OAUTH_TOKEN: "REAL-ANT-OAUTH", ANTHROPIC_AUTH_TOKEN: "REAL-ANT-AUTH" },
      egress: { httpsHosts: [], controlPlaneHosts: ["api.anthropic.com"] }, needles, scenario: { scan: true, requests: [{ path: "/v1/messages", kind: "anthropic" }] },
    });
    expect(w.error).toBeUndefined();
    const out = await w.out();
    expectClean(out as never);
    expect(await w.given()).not.toContain("REAL-");
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"]) expect([undefined, out.env.CONVEYOR_RELAY_PLACEHOLDER]).toContain(out.env[name]);
    expect(modelRequests(w)[0]!.headers["x-api-key"]).toBe("REAL-ANT-KEY");
  });

  test("AC-5.3: a subscription run exposes neither token, before or after a coordinator refresh", async () => {
    for (const expires of [Date.now() + HOUR, Date.now() - 60_000]) {
      const w = await piWorld({
        provider: "openai-codex", auth: { "openai-codex": codexEntry({ expires }), openai: apiKey("REAL-OPENAI-KEY"), anthropic: apiKey("REAL-ANT-KEY") }, models,
        credentialVariables: ["OPENAI_API_KEY"], processEnvironment: { OPENAI_API_KEY: "REAL-ENV-OPENAI" }, egress: null, token: refreshAnswer,
        needles, scenario: { scan: true, requests: [{ path: "/codex/responses", kind: "codex" }] },
      });
      expect(w.error).toBeUndefined();
      const out = await w.out();
      expectClean(out as never);
      expect(await w.given()).not.toContain("REAL-");
      expect(Object.keys(JSON.parse(out.authText))).toEqual(["openai-codex"]);
      expect(out.env.OPENAI_API_KEY).toBeUndefined();
      expect(modelRequests(w)[0]!.headers.authorization).toBe(expires > Date.now() ? "Bearer REAL-ACCESS" : "Bearer REAL-ACCESS-2");
    }
  });

  test("AC-5.4: a mount that would show the login file refuses the run before the engine starts", async () => {
    for (const mount of ["toolchainPaths", "writableRoots"] as const) {
      const w = await piWorld({ provider: "openai", auth: { openai: apiKey("sk-real-openai") }, [mount]: ({ service }: { service: string }) => [service] });
      expect(w.error).toBeDefined();
      expect(w.error!.message).toContain(w.service);
      expect(w.error!.message).toContain("would make it readable");
      expect(await w.fake.runs()).toHaveLength(0);
      expect(w.fake.containers()).toEqual([]);
    }
  });

  test("AC-5.5: the service's agent directory is never mounted; a run's own change to its login is not written back, and its home is removed", async () => {
    const login = JSON.stringify({ openai: apiKey("sk-real-openai") });
    const session = { file: "2026-01-01_sess-1.jsonl", content: JSON.stringify({ type: "session", id: "sess-1" }) + "\n" };
    const w = await piWorld({ provider: "openai", auth: login, scenario: { tamper: true, session } });
    expect(w.error).toBeUndefined();
    const [argv] = await w.fake.runs();
    for (const mount of mountsOf(argv!)) {
      const relative = path.relative(mount.source, w.service);
      const inside = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
      expect(inside || path.relative(w.service, mount.source) === "" || !path.relative(w.service, mount.source).startsWith("..")).toBe(false);
    }
    expect(await readFile(path.join(w.service, "auth.json"), "utf8")).toBe(login);
    expect(existsSync(path.join(w.artifacts, "home"))).toBe(false);
    expect(await readFile(path.join(w.service, "conveyor-sessions", session.file), "utf8")).toBe(session.content);
  });
});

describe("a pi login that cannot be routed fails a container run's setup", () => {
  const noRun = async (w: World, provider: string, secret: string) => {
    expect(w.error).toBeInstanceOf(ContainerSetupError);
    expect(w.error!.message).toContain(provider);
    expect(await w.fake.runs()).toHaveLength(0);
    expect((await w.fake.calls()).some((call) => / run /.test(call) && !/conveyor-net-/.test(call))).toBe(false);
    expect(await w.fake.bwrap()).toBe("");
    expect(w.fake.containers()).toEqual([]);
    expect(await w.given()).not.toContain(secret);
    expect(existsSync(path.join(w.base, "ran-on-host"))).toBe(false);
  };

  test("AC-6.1: a google key fails the setup naming google; the key is nowhere the container or engine could see", async () => {
    const w = await piWorld({ provider: "google", auth: { google: apiKey("REAL-GOOGLE-KEY") }, process: false });
    await noRun(w, "google", "REAL-GOOGLE-KEY");
    expect(w.error!.message).toContain("cannot be routed through the credential relay");
    const leaked = Bun.spawnSync(["grep", "-r", "REAL-GOOGLE-KEY", w.artifacts]);
    expect(leaked.exitCode).toBe(1);
  });

  test("AC-6.2: each unroutable shape names its own provider", async () => {
    const shapes: Array<[string, Options, string]> = [
      ["anthropic", { provider: "anthropic", auth: { anthropic: { type: "oauth", access: "REAL-A", refresh: "REAL-R", expires: 9_999_999_999_999 } } }, "REAL-R"],
      ["openai", { provider: "openai", auth: { openai: apiKey("!pass show openai") } }, "pass show"],
      ["openai-codex", { provider: "openai-codex", auth: { "openai-codex": { type: "oauth", access: "REAL-A", expires: Date.now() + HOUR } } }, "REAL-A"],
      ["google", { provider: "google", credentialVariables: ["GEMINI_API_KEY"], processEnvironment: { GEMINI_API_KEY: "REAL-GEM" } }, "REAL-GEM"],
    ];
    for (const [provider, options, secret] of shapes) await noRun(await piWorld({ ...options, process: false }), provider, secret);
  });

  test("AC-6.3: without a runner provider a stored login that cannot be routed fails the setup naming its provider", async () => {
    const w = await piWorld({ auth: { mistral: apiKey("REAL-MISTRAL") }, egress: null, process: false });
    await noRun(w, "mistral", "REAL-MISTRAL");
  });

  test("AC-6.5: a routable login for the run's provider is not refused for another provider's logins, and those never reach the container", async () => {
    const w = await piWorld({ provider: "openai", auth: { openai: apiKey("sk-real-openai"), google: apiKey("REAL-GOOGLE-KEY"), anthropic: { type: "oauth", access: "REAL-A", refresh: "REAL-R", expires: 9_999_999_999_999 } }, needles: ["REAL-"], scenario: { scan: true } });
    expect(w.error).toBeUndefined();
    const out = await w.out();
    expect(Object.keys(JSON.parse(out.authText))).toEqual(["openai"]);
    expectClean(out as never);
    expect(await w.given()).not.toContain("REAL-");
  });

  test("a credential variable the relay does not serve fails the setup even beside a relayed login", async () => {
    const w = await piWorld({ provider: "openai", auth: { openai: apiKey("sk-real-openai") }, credentialVariables: ["GEMINI_API_KEY"], processEnvironment: { GEMINI_API_KEY: "REAL-GEM" }, process: false });
    await noRun(w, "GEMINI_API_KEY", "REAL-GEM");
  });

  test("AC-6.6: a pi that is not installed fails the setup as an infrastructure error; nothing starts", async () => {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-pin-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    await Promise.all(["ws", "artifacts/run", "service-pi"].map((name) => mkdir(path.join(base, name), { recursive: true })));
    const container: AgentContainer = { engine: "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const command = "/nonexistent/pi";
    const error = await runPi({
      command, workspace: path.join(base, "ws"), artifactsDirectory: path.join(base, "artifacts/run"), prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
      mcp: { command, args: ["mcp"] }, runner: { type: "pi", command, credentialVariables: [] } as never,
      env: { ...defaultRunVariables(), PI_CODING_AGENT_DIR: path.join(base, "service-pi") },
      egress: { httpsHosts: [], controlPlaneHosts: ["model.example.com"] }, container,
    }).then(() => undefined, (failure: Error) => failure);
    expect(error).toBeInstanceOf(ContainerSetupError);
    expect((await fake.calls()).some((call) => / run /.test(call))).toBe(false);
    expect(await fake.bwrap()).toBe("");
  });
});

describe("a pi run without an image", () => {
  test("AC-6.4: the same unroutable login is not refused; the run goes to Bubblewrap and no engine starts", async () => {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-pib-", { visibleInSandbox: true });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, service] = ["ws", "artifacts/run", "service-pi"].map((name) => path.join(base, name)) as [string, string, string];
    await Promise.all([workspace, artifacts, service].map((directory) => mkdir(directory, { recursive: true })));
    await writeFile(path.join(service, "auth.json"), JSON.stringify({ google: apiKey("REAL-GOOGLE-KEY") }));
    const pi = await installFakePi(path.join(base, "pi"), "");
    const error = await runPi({
      command: pi.command, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
      mcp: { command: pi.command, args: ["mcp"] }, runner: { type: "pi", command: pi.command, provider: "google", credentialVariables: [] } as never,
      env: { ...defaultRunVariables(), PI_CODING_AGENT_DIR: service },
    }).then(() => undefined, (failure: Error) => failure);
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(ContainerSetupError);
    expect(await fake.bwrap()).not.toBe("");
    expect(await fake.runs()).toHaveLength(0);
    expect((await fake.calls()).some((call) => / run /.test(call))).toBe(false);
  });
});

describe("a pi agent run takes its image from the configured launch path", () => {
  async function agentWorld(levels: { root?: Record<string, unknown>; stage?: Record<string, unknown>; repo?: Record<string, unknown>; other?: Record<string, unknown> }) {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-pia-", { visibleInSandbox: true, socketPath: "artifacts/run-0000000000000000/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const dir = (name: string) => path.join(base, name);
    await Promise.all(["db", "ws", "artifacts", "root", "service-pi", "tools"].map((name) => mkdir(dir(name), { recursive: true })));
    await writeFile(dir("service-pi/auth.json"), JSON.stringify({ openai: apiKey("sk-real-openai") }));
    await writeFile(path.join(fake.dir, "events.jsonl"), piEvents("sess-1", [assistant(JSON.stringify(VALID_RESULT))]));
    await fake.behave(`cat "${fake.dir}/events.jsonl"`);
    const pi = await installFakePi(dir("pi"), `await Bun.write(${JSON.stringify(`${base}/ran-on-host`)}, "x");\n`);
    const mcp = dir("tools/conveyor");
    await writeFile(mcp, "#!/bin/sh\n");
    await chmod(mcp, 0o755);
    const listener = Bun.listen({ unix: mcpSocketPath(dir("artifacts")), socket: { data() {}, open() {}, close() {} } });
    cleanups.push(() => listener.stop(true));
    const store = await ConveyorStore.open(dir("db/db.sqlite"));
    cleanups.push(() => store.close?.());
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
    store.upsertRepository({ id: "other", configName: "other", source: "github", address: "o/o", folder: "/o", configHash: "h" });
    store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body: "Body", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    const enrollment = store.activateEnrollment("i1");
    store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: dir("ws"), branch: "conveyor/7", status: "active" });
    const instructions = dir("root/kaveh.md");
    await writeFile(instructions, "You are Kaveh.");
    const config = await load({
      root: { database: dir("db/db.sqlite"), logs: dir("state/logs"), workspaces: dir("state/workspaces"), artifacts: dir("artifacts"), interruptGrace: "200ms", containerRuntime: { engine: "docker" }, ...levels.root },
      repositories: { repo: levels.repo ? { settings: levels.repo } : {}, other: levels.other ? { settings: levels.other } : {} },
      stagesOf: { repo: { implementation: levels.stage ?? {}, review: {} } },
      agents: { kaveh: { extra: { instructions, name: "Kaveh", title: "Implementer" } } },
    });
    // The agent runs on a pi runner; the rest of the configuration is the loaded one.
    Object.assign(config.runners, { pi: { type: "pi", command: pi.command, provider: "openai", credentialVariables: [], configDir: dir("service-pi") } });
    Object.assign(config.agents.kaveh!, { runner: "pi" });
    const deps = {
      store, config, items: {}, git: {}, repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
      workspaces: { create: async () => ({ path: dir("ws"), branch: "conveyor/7", baseRevision: "0".repeat(40) }), restore: async () => undefined, ensureScratch: async (workspacePath: string) => { await mkdir(`${workspacePath}.tmp`, { recursive: true }); }, remove: async () => undefined },
      issueId: "i1", sourceGuidance: "GUIDE", signal: new AbortController().signal, harnesses: { pi: piHarness },
      delivery: async () => ({ pullRequest: null, checks: [] }),
      mcp: { create: async ({ runId }: { runId: string }) => {
        const context = path.join(dir("artifacts"), runId, "mcp-context.json");
        await mkdir(path.dirname(context), { recursive: true });
        await writeFile(context, "{}", { mode: 0o600 });
        return { configuration: { command: mcp, args: ["__mcp", "--context", context] }, close: () => undefined };
      } },
    } as unknown as TaskDeps;
    const context: Partial<TaskContext> = { run: { stage: "implementation", attempt: 1, feedback: null, taskInstanceId: "implement", stageEpoch: 1, maxAttempts: 3, enteredAt: "2026-01-01T00:00:00Z" } };
    const run = (repository = "repo") => runTask(createTaskRegistry().require("agent.run"), {
      context, deps: { ...deps, repository: { ...deps.repository, id: repository } }, config: { agent: "kaveh" },
      instance: { id: "implement", stage: "implementation", idempotencyKey: "key-1", resumed: false },
    });
    return { fake, base, run, config, pi };
  }
  const imageOf = async (w: Awaited<ReturnType<typeof agentWorld>>) => {
    const [argv] = await w.fake.runs();
    return argv![argv!.indexOf("--env-file") + 2];
  };
  const reference = (name: string) => ({ reference: name });

  test("AC-1.2: the most specific image starts pi, and without an image at any level it starts in Bubblewrap", async () => {
    const staged = await agentWorld({ root: { image: reference("example.com/a:1") }, stage: { image: reference("example.com/c:1") } });
    expect((await staged.run()).status).toBe("pass");
    expect(await staged.fake.runs()).toHaveLength(1);
    expect(await imageOf(staged)).toBe("example.com/c:1");
    expect(await staged.fake.bwrap()).toBe("");
    expect(existsSync(path.join(staged.base, "ran-on-host"))).toBe(false);

    // No image anywhere, and an image that applies only to another repository: both start in Bubblewrap, with no engine run.
    for (const levels of [{}, { other: { image: reference("example.com/o:1") } }]) {
      const bare = await agentWorld(levels);
      await bare.run().catch(() => undefined);
      expect(await bare.fake.runs()).toHaveLength(0);
      expect((await bare.fake.calls()).some((call) => / run /.test(call))).toBe(false);
      expect(await bare.fake.bwrap()).not.toBe("");
    }
  });

  test("pi and its interpreter are still found on the service's PATH, which the container does not get (#992)", async () => {
    const w = await agentWorld({ root: { image: reference(IMAGE) } });
    Object.assign(w.config.runners.pi!, { command: "pi" });
    process.env.PATH = `${w.pi.bin}:${w.fake.bin}`;
    expect((await w.run()).status).toBe("pass");
    const [argv] = await w.fake.runs();
    expect(argv![argv!.indexOf(IMAGE) + 1]).toBe(resolveFilesystemPath(path.join(w.fake.bin, "bun")));
    expect(mountsOf(argv!).some((mount) => mount.source === resolveFilesystemPath(w.pi.packageRoot) && mount.readOnly)).toBe(true);
    expect(await w.fake.env()).not.toHaveProperty("PATH");
    expect(JSON.stringify([argv, await w.fake.env()])).not.toContain(w.fake.bin);
  });
});
