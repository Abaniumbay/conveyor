// pi under Bubblewrap with the credential relay: the real bwrap network namespace, the real relay and a
// local TLS upstream standing in for the provider. The fake pi reads its provider's endpoint and key
// from its private agent directory the way pi does (auth.json before the environment, the provider's
// `baseUrl` from models.json, `authHeader` for a client that sends its key in `x-api-key`).

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { localBackend } from "../../../src/execution/local";
import type { ExecutionBackend } from "../../../src/execution/types";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { PiRunnerError, runPi } from "../../../src/plugins/pi/pi";
import { bwrapUnavailableReason } from "../../support/bwrap";
import { VALID_RESULT, installFakePi } from "../../support/fake-pi";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../../support/relay-upstream";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED pi relay tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);
const describeSandbox = unavailable ? describe.skip : describe;
// Scanning tests walk the run's writable and handed-over trees; the limit is above the 5s default but fails fast.
const SCAN_TIMEOUT_MS = 60_000;

const directories: string[] = [];
const upstreams: RelayUpstream[] = [];
const servers: net.Server[] = [];
const restore: Array<() => void> = [];
afterEach(async () => {
  for (const undo of restore.splice(0)) undo();
  for (const server of servers.splice(0)) server.close();
  await Promise.all(upstreams.splice(0).map((upstream) => upstream.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// What a command sees, as pi's bash tool starts it: its proxy, where the proxy lets it connect, its environment.
const probeScript = (providerHost: string) => `
const net = require("node:net");
const connect = (proxy, host) => new Promise((resolve) => {
  const url = new URL(proxy);
  const socket = net.connect(Number(url.port), url.hostname);
  let raw = "";
  socket.on("error", (e) => resolve(e.code));
  socket.on("data", (c) => { raw += c; if (raw.includes("\\r\\n\\r\\n")) { socket.destroy(); resolve(raw.split(" ")[1]); } });
  socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n\\r\\n");
});
(async () => {
  const proxy = process.env.HTTPS_PROXY;
  console.log(JSON.stringify({
    registry: proxy ? await connect(proxy, "registry.fake.test") : null,
    provider: proxy ? await connect(proxy, "${providerHost}") : null,
    envNames: Object.keys(process.env), envText: JSON.stringify(process.env),
  }));
})();
`;

const FAKE_PI = `
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
const args = process.argv.slice(2);
await Bun.stdin.text();
const scenario = JSON.parse(process.env.SCENARIO);
const needles = (scenario.needles ?? []).map((value) => Buffer.from(value, "base64"));
const hit = (buffer) => needles.some((needle) => buffer.includes(needle));
const read = (file) => { try { return fs.readFileSync(file); } catch (error) { return error; } };
const text = (value) => (Buffer.isBuffer(value) ? value.toString("utf8") : null);
const directory = process.env.PI_CODING_AGENT_DIR;
const authText = text(read(directory + "/auth.json"));
const modelsText = text(read(directory + "/models.json"));
const settings = JSON.parse(text(read(directory + "/settings.json")));
const auth = authText ? JSON.parse(authText) : {};
const entry = modelsText ? JSON.parse(modelsText).providers?.[scenario.provider] : undefined;
// pi's order: a stored auth.json credential, then the provider's environment variable.
const held = auth[scenario.provider]?.key ?? auth[scenario.provider]?.access ?? process.env[scenario.variable] ?? null;
const out = { authText, modelsText, held, baseUrl: entry?.baseUrl ?? null, env: { ...process.env }, responses: [], direct: {}, started: [], transport: settings.transport ?? null };

const request = (step) => new Promise((resolve) => {
  const base = new URL(entry.baseUrl);
  const key = step.key === undefined ? held : step.key;
  out.started.push(Date.now());
  // pi's clients: OpenAI's sends the key as a Bearer token, Anthropic's in x-api-key (and as a Bearer token when authHeader is set).
  let headers;
  if (auth[scenario.provider]?.type === "oauth") {
    // pi's openai-codex client reads the account header from the claims of the access token it holds, and refuses a token without them.
    let account;
    try { account = JSON.parse(Buffer.from(String(held).split(".")[1] ?? "", "base64url").toString())["https://api.openai.com/auth"].chatgpt_account_id; } catch {}
    if (!account) return resolve({ error: "no-account-in-token" });
    headers = { ...(key === null ? {} : { authorization: "Bearer " + key }), "chatgpt-account-id": step.account ?? account };
  } else {
    headers = scenario.provider === "anthropic"
      ? { "x-api-key": key, ...(entry.authHeader ? { authorization: "Bearer " + key } : {}) }
      : { authorization: "Bearer " + key };
  }
  const req = http.request({ host: base.hostname, port: base.port, path: step.path, method: step.method ?? "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
    let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode, body }));
  });
  req.on("error", (e) => resolve({ error: e.code }));
  req.end(step.body ?? '{"input":"hi"}');
});
if (entry?.baseUrl) for (const step of scenario.requests ?? []) out.responses.push(await request(step));

const direct = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 1500 });
  socket.on("connect", () => { socket.destroy(); resolve("connected"); });
  socket.on("timeout", () => { socket.destroy(); resolve("timeout"); });
  socket.on("error", (e) => resolve(e.code));
});
if (scenario.direct) {
  out.direct.upstream = await direct("127.0.0.1", scenario.upstreamPort);
  out.direct.external = await direct("203.0.113.9", 443);
}

const bash = (command) => Bun.spawnSync([settings.shellPath, "-c", settings.shellCommandPrefix + "\\n" + command], { env: process.env });
if (scenario.egress) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  const connect = (host) => new Promise((resolve) => {
    const socket = net.connect(Number(proxy.port), proxy.hostname);
    let raw = "";
    socket.on("error", (e) => resolve(e.code));
    socket.on("data", (c) => { raw += c; if (raw.includes("\\r\\n\\r\\n")) { socket.destroy(); resolve(raw.split(" ")[1]); } });
    const credentials = Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
    socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\nProxy-Authorization: Basic " + credentials + "\\r\\n\\r\\n");
  });
  out.control = { provider: await connect(scenario.controlHost ?? "api.anthropic.com"), registry: await connect("registry.fake.test"), other: await connect("other.fake.test"), ...(scenario.refreshHost ? { refresh: await connect(scenario.refreshHost) } : {}) };
}
if (scenario.command) {
  const run = bash('"' + process.execPath + '" -e "$PROBE"');
  const probe = run.exitCode === 0 ? JSON.parse(new TextDecoder().decode(run.stdout)) : { failed: new TextDecoder().decode(run.stderr) };
  out.command = { registry: probe.registry, provider: probe.provider, envNames: probe.envNames, holdsKey: held ? probe.envText?.includes(held) : null, hit: probe.envText ? hit(Buffer.from(probe.envText)) : null };
}

if (scenario.scan) {
  out.servicePath = (() => { const r = read(scenario.servicePath + "/auth.json"); return Buffer.isBuffer(r) ? "READ" : r.code; })();
  out.envHit = hit(Buffer.from(JSON.stringify(process.env))) || hit(Buffer.from(JSON.stringify(args)));
  out.hits = []; out.procHits = []; out.scanned = 0; out.walked = [];
  const skipped = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/opt", "/snap"];
  const mustWalk = [process.env.HOME, scenario.artifacts, scenario.workspace];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of entries) {
      const file = dir === "/" ? "/" + item.name : dir + "/" + item.name;
      if (["/proc", "/dev", "/sys", ...skipped].includes(file) || item.name === "node_modules") continue;
      if (item.isDirectory()) { if (mustWalk.includes(file)) out.walked.push(file); walk(file); }
      else if (item.isFile()) {
        out.scanned += 1;
        let size = 0; try { size = fs.statSync(file).size; } catch { continue; }
        if (size > 4_000_000) continue;
        const content = read(file);
        if (Buffer.isBuffer(content) && hit(content)) out.hits.push(file);
      }
    }
  };
  walk("/");
  for (const pid of fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name))) {
    for (const item of ["environ", "cmdline"]) {
      const content = read("/proc/" + pid + "/" + item);
      if (Buffer.isBuffer(content) && hit(content)) out.procHits.push(pid + "/" + item);
    }
  }
}

if (scenario.rewrite === "json") fs.writeFileSync(directory + "/auth.json", JSON.stringify({ [scenario.provider]: { type: "api_key", key: held } }));
if (scenario.rewrite === "delete") fs.rmSync(directory + "/auth.json");
if (scenario.rewrite === "symlink") { fs.rmSync(directory + "/auth.json"); fs.symlinkSync(directory + "/models.json", directory + "/auth.json"); }
if (scenario.rewrite === "refresh") fs.writeFileSync(directory + "/auth.json", scenario.refreshed);
await Bun.write(process.env.CAPTURE, JSON.stringify(out));
console.log(JSON.stringify({ type: "session", version: 3, id: "relay-1", timestamp: "2026-11-13T10:00:00.000Z", cwd: process.cwd() }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(${JSON.stringify(VALID_RESULT)}) }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }));
process.exit(scenario.exit ?? 0);
`;

interface Scenario {
  requests?: Array<{ path: string; key?: string | null; method?: string; /** The account id the run claims in its request header. */ account?: string }>;
  direct?: boolean;
  egress?: boolean;
  command?: boolean;
  scan?: boolean;
  needles?: string[];
  controlHost?: string;
  refreshHost?: string;
  rewrite?: "json" | "delete" | "symlink" | "refresh";
  refreshed?: string;
  exit?: number;
}

async function listen(): Promise<net.Server> {
  const server = net.createServer((socket) => { socket.on("error", () => {}); socket.end("model"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return server;
}

async function fixture(shared?: { upstream: RelayUpstream; service?: string }) {
  const directory = await shortTemporaryDirectory("conveyor-pr-", { socketPath: "artifacts/run-1/net/relay.sock", visibleInSandbox: true });
  directories.push(directory);
  const upstream = shared?.upstream ?? (await startRelayUpstream(await throwawayCertificate()));
  if (!shared) upstreams.push(upstream);
  const { command } = await installFakePi(path.join(directory, "install"), FAKE_PI);
  const workspace = path.join(directory, "workspace");
  const service = shared?.service ?? path.join(directory, "service-pi");
  await Promise.all([mkdir(workspace), mkdir(service, { recursive: true })]);
  const artifacts = path.join(directory, "artifacts", "run-1");
  return { directory, upstream, command, workspace, service, artifacts, capture: path.join(artifacts, "capture.json") };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function run(f: Fixture, options: {
  provider: string;
  variable?: string;
  scenario?: Scenario;
  env?: Record<string, string>;
  programVariables?: string[];
  credentialVariables?: string[];
  egress?: boolean;
  execution?: ExecutionBackend;
  /** Called when the relay of this run resolves a subscription credential. */
  onCredential?: () => void;
}) {
  const model = options.egress ? await listen() : undefined;
  const base = `https://localhost:${f.upstream.port}`;
  const input = {
    command: f.command,
    workspace: f.workspace,
    artifactsDirectory: f.artifacts,
    prompt: "go",
    sandbox: "workspace-write" as const,
    automaticApprovals: false,
    mcp: { command: process.execPath, args: ["-e", ""] },
    runner: { type: "pi", command: f.command, provider: options.provider, credentialVariables: options.credentialVariables ?? [] } as never,
    programVariables: options.programVariables ?? [],
    env: {
      ...defaultRunVariables(),
      CAPTURE: f.capture, PROBE: probeScript(options.scenario?.controlHost ?? "api.anthropic.com"), PI_CODING_AGENT_DIR: f.service,
      SCENARIO: JSON.stringify({
        provider: options.provider, variable: options.variable, upstreamPort: f.upstream.port, servicePath: f.service,
        artifacts: f.artifacts, workspace: f.workspace, egress: options.egress,
        ...options.scenario, needles: (options.scenario?.needles ?? []).map((value) => Buffer.from(value).toString("base64")),
      }),
      ...options.env,
    },
    ...(options.execution ? { execution: options.execution } : {}),
    routing: { upstreams: { openai: `${base}/v1`, anthropic: base, "openai-codex": `${base}/backend-api` }, refreshUrl: `${base}/oauth/token`, ca: f.upstream.cert, ...(options.onCredential ? { onCredential: options.onCredential } : {}) },
    ...(options.egress ? { egress: {
      httpsHosts: ["registry.fake.test"],
      resolve: async (host: string) => (host === "other.fake.test" ? ["10.0.0.5"] : ["203.0.113.1"]),
      dial: () => net.connect((model!.address() as net.AddressInfo).port, "127.0.0.1"),
    } } : {}),
  };
  const envelope = await runPi(input);
  return { envelope, capture: JSON.parse(await readFile(f.capture, "utf8")) };
}

const auth = (provider: string, key: string) => JSON.stringify({ [provider]: { type: "api_key", key } });
const withEnvironment = (name: string, value: string) => {
  const before = process.env[name];
  process.env[name] = value;
  restore.push(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
};
const apiRequests = (f: Fixture) => f.upstream.requests;

describeSandbox("pi relays an API-key login from Bubblewrap", () => {
  test("AC-1.1: without agentEgress an openai key from auth.json reaches OpenAI through the relay; the run holds only the placeholder", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), auth("openai", "sk-real-openai"));
    const { envelope, capture } = await run(f, { provider: "openai", variable: "OPENAI_API_KEY", scenario: { requests: [{ path: "/responses" }] } });
    expect(envelope).toMatchObject({ sessionId: "relay-1", stageResult: { status: "done" } });
    expect(capture.responses).toEqual([{ status: 200, body: "upstream-ok" }]);
    expect(apiRequests(f)).toHaveLength(1);
    expect(apiRequests(f)[0]).toMatchObject({ url: "/v1/responses", headers: { authorization: "Bearer sk-real-openai" } });
    expect(capture.held).toBeTruthy();
    expect(capture.held).not.toBe("sk-real-openai");
    expect(capture.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  }, SCAN_TIMEOUT_MS);

  test("AC-1.1: an explicitly supplied local backend, as the service always passes, still relays the key", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), auth("openai", "sk-real-openai"));
    const { envelope, capture } = await run(f, { provider: "openai", variable: "OPENAI_API_KEY", execution: localBackend, scenario: { requests: [{ path: "/responses" }] } });
    expect(envelope).toMatchObject({ sessionId: "relay-1", stageResult: { status: "done" } });
    expect(apiRequests(f)[0]).toMatchObject({ headers: { authorization: "Bearer sk-real-openai" } });
    expect(capture.held).not.toBe("sk-real-openai");
  }, SCAN_TIMEOUT_MS);

  test("AC-1.2: without agentEgress the sandbox reaches the upstream only through the relay", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), auth("openai", "sk-real-openai"));
    const { capture } = await run(f, { provider: "openai", scenario: { requests: [{ path: "/responses" }], direct: true } });
    for (const outcome of [capture.direct.upstream, capture.direct.external]) expect(["ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "timeout"]).toContain(outcome);
    expect(capture.responses[0].status).toBe(200);
  }, SCAN_TIMEOUT_MS);

  test("AC-2.1: under agentEgress an anthropic key from auth.json is relayed in x-api-key, and the upstream never sees the placeholder", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), auth("anthropic", "sk-ant-real"));
    const { envelope, capture } = await run(f, { provider: "anthropic", egress: true, scenario: { requests: [{ path: "/v1/messages" }] } });
    expect(envelope.stageResult.status).toBe("done");
    expect(JSON.parse(capture.modelsText)).toEqual({ providers: { anthropic: { baseUrl: capture.baseUrl, authHeader: true } } });
    expect(apiRequests(f)).toHaveLength(1);
    const [received] = apiRequests(f);
    expect(received!.url).toBe("/v1/messages");
    expect(received!.headers["x-api-key"]).toBe("sk-ant-real");
    expect(received!.headers.authorization).toBeUndefined();
    expect(JSON.stringify([received!.headers, received!.body])).not.toContain(capture.held);
  }, SCAN_TIMEOUT_MS);

  test("AC-2.2: relay use keeps agentEgress's controls: the control proxy reaches only the provider host and the commands' proxy only httpsHosts", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), auth("anthropic", "sk-ant-real"));
    const { capture } = await run(f, { provider: "anthropic", egress: true, scenario: { egress: true, command: true, requests: [{ path: "/v1/messages" }] } });
    expect(capture.control).toEqual({ provider: "200", registry: "403", other: "403" });
    expect(capture.command).toMatchObject({ registry: "200", provider: "403", holdsKey: false, hit: false });
    expect(capture.command.envNames).not.toContain("CONVEYOR_RELAY_PLACEHOLDER");
    expect(capture.command.envNames).not.toContain("PI_CODING_AGENT_DIR");
    expect(capture.responses[0].status).toBe(200);
  }, SCAN_TIMEOUT_MS);

  test("AC-3.1: a key from the runner's credentialVariables is relayed: the process holds the placeholder, the upstream the real key", async () => {
    const f = await fixture();
    withEnvironment("OPENAI_API_KEY", "sk-env-cred");
    const { capture } = await run(f, { provider: "openai", variable: "OPENAI_API_KEY", credentialVariables: ["OPENAI_API_KEY"], scenario: { requests: [{ path: "/responses" }] } });
    expect(apiRequests(f)[0]!.headers.authorization).toBe("Bearer sk-env-cred");
    expect(capture.env.OPENAI_API_KEY).toBeTruthy();
    expect(capture.env.OPENAI_API_KEY).not.toBe("sk-env-cred");
    expect(JSON.stringify(capture.env)).not.toContain("sk-env-cred");
  }, SCAN_TIMEOUT_MS);

  test("AC-4.1: a key from the harness entry's environment is relayed; pi's commands see neither variable", async () => {
    const f = await fixture();
    const { capture } = await run(f, {
      provider: "anthropic", variable: "ANTHROPIC_API_KEY", programVariables: ["ANTHROPIC_API_KEY"], egress: true,
      env: { ANTHROPIC_API_KEY: "sk-ant-env" }, scenario: { command: true, requests: [{ path: "/v1/messages" }] },
    });
    expect(apiRequests(f)[0]!.headers["x-api-key"]).toBe("sk-ant-env");
    expect(capture.env.ANTHROPIC_API_KEY).toBeTruthy();
    expect(capture.env.ANTHROPIC_API_KEY).not.toBe("sk-ant-env");
    expect(capture.command.envNames).not.toContain("ANTHROPIC_API_KEY");
    expect(capture.command.holdsKey).toBe(false);
  }, SCAN_TIMEOUT_MS);

  test("AC-4.2: with a key in auth.json and in the environment, the one pi would use is relayed and the other is nowhere in the run", async () => {
    // pi's documentation (models.md): a stored auth.json credential comes before the provider's environment variable.
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), auth("openai", "sk-file-openai"));
    const { capture } = await run(f, { provider: "openai", variable: "OPENAI_API_KEY", env: { OPENAI_API_KEY: "sk-env-openai" }, scenario: { requests: [{ path: "/responses" }] } });
    expect(apiRequests(f)[0]!.headers.authorization).toBe("Bearer sk-file-openai");
    expect(JSON.stringify(capture)).not.toContain("sk-env-openai");
    expect(JSON.stringify(capture)).not.toContain("sk-file-openai");
  }, SCAN_TIMEOUT_MS);

  test("AC-5.1: nothing the run can read holds a real key; only the placeholder is accepted by the relay", async () => {
    const f = await fixture();
    const real = ["sk-real", "openai"].join("-");
    const other = ["sk-ant", "other", "login"].join("-");
    const oauth = ["oauth", "access", "secret"].join("-");
    const refresh = ["oauth", "refresh", "secret"].join("-");
    const modelsKey = ["models", "json", "secret"].join("-");
    const custom = ["models", "custom", "secret"].join("-");
    const envKey = ["sk-env", "openai"].join("-");
    const serviceKey = ["sk-service", "env"].join("-");
    await writeFile(path.join(f.service, "auth.json"), JSON.stringify({
      openai: { type: "api_key", key: real }, anthropic: { type: "api_key", key: other },
      "openai-codex": { type: "oauth", access: oauth, refresh, expires: 4102444800000 },
    }));
    await writeFile(path.join(f.service, "models.json"), JSON.stringify({ providers: {
      openai: { apiKey: modelsKey }, custom: { baseUrl: "http://localhost:1/v1", api: "openai-completions", headers: { Authorization: `Bearer ${custom}` }, models: [{ id: "m" }] },
    } }));
    // The service's own variable for the same provider, handed to the run through credentialVariables.
    withEnvironment("OPENAI_API_KEY", serviceKey);
    const { capture } = await run(f, {
      provider: "openai", variable: "OPENAI_API_KEY", env: { OPENAI_API_KEY: envKey }, credentialVariables: ["OPENAI_API_KEY"], egress: true,
      scenario: { scan: true, command: true, needles: [real, other, oauth, refresh, modelsKey, custom, envKey, serviceKey], requests: [
        { path: "/responses" }, { path: "/responses", key: "not-the-placeholder" }, { path: "/responses", key: null },
      ] },
    });
    // The scan must prove it ran over what a run can write, so the exclusions cannot hide a gap.
    expect(capture.scanned).toBeGreaterThan(0);
    expect(capture.walked).toContain(f.artifacts);
    expect(capture.walked).toContain(f.workspace);
    expect(capture.hits).toEqual([]);
    expect(capture.procHits).toEqual([]);
    expect(capture.envHit).toBe(false);
    expect(capture.command).toMatchObject({ hit: false });
    expect(capture.servicePath).not.toBe("READ");
    expect(JSON.parse(capture.authText)).toEqual({ openai: { type: "api_key", key: capture.held } });
    expect(capture.modelsText).not.toContain(modelsKey);
    expect(capture.modelsText).not.toContain(custom);
    expect(capture.responses.map((response: { status: number }) => response.status)).toEqual([200, 401, 401]);
    expect(apiRequests(f)).toHaveLength(1);
  }, SCAN_TIMEOUT_MS);

  test("AC-6.1: the private models.json only overrides the provider's endpoint, so pi keeps its built-in models", async () => {
    for (const provider of ["openai", "anthropic"]) {
      const f = await fixture();
      await writeFile(path.join(f.service, "auth.json"), auth(provider, "sk-real"));
      const { capture } = await run(f, { provider });
      const entry = JSON.parse(capture.modelsText).providers;
      expect(Object.keys(entry)).toEqual([provider]);
      expect(entry[provider].baseUrl).toBe(capture.baseUrl);
      expect(entry[provider].models).toBeUndefined();
      expect(entry[provider].apiKey).toBeUndefined();
    }
  }, SCAN_TIMEOUT_MS);

  test("AC-7.1: a provider the relay cannot serve keeps the byte-identical private copy of its login, with and without agentEgress", async () => {
    const login = auth("google", "google-key");
    const models = JSON.stringify({ providers: { local: { baseUrl: "http://localhost:1234/v1", apiKey: "local-key", models: [{ id: "m" }] } } });
    for (const egress of [false, true]) {
      const f = await fixture();
      await writeFile(path.join(f.service, "auth.json"), login);
      await writeFile(path.join(f.service, "models.json"), models);
      const { envelope, capture } = await run(f, { provider: "google", variable: "GEMINI_API_KEY", egress });
      expect(envelope.stageResult.status).toBe("done");
      expect(capture.authText).toBe(login);
      expect(capture.modelsText).toBe(models);
      expect(capture.env.CONVEYOR_RELAY_URL).toBeUndefined();
      expect(capture.env.CONVEYOR_RELAY_PLACEHOLDER).toBeUndefined();
      // Without agentEgress the run is not placed in a network namespace at all: no proxy is set.
      expect(capture.env.HTTPS_PROXY === undefined).toBe(!egress);
    }
  }, SCAN_TIMEOUT_MS);

  test("AC-7.2: an anthropic subscription (OAuth) login is not routed and keeps the existing path, including syncing a refreshed login back", async () => {
    for (const provider of ["anthropic"]) {
      const f = await fixture();
      const login = JSON.stringify({ [provider]: { type: "oauth", access: "a", refresh: "r", expires: 4102444800000 } });
      const refreshed = JSON.stringify({ [provider]: { type: "oauth", access: "a2", refresh: "r2", expires: 4102444900000 } });
      await writeFile(path.join(f.service, "auth.json"), login);
      const { capture } = await run(f, { provider, scenario: { rewrite: "refresh", refreshed } });
      expect(capture.authText).toBe(login);
      expect(capture.baseUrl).toBeNull();
      expect(capture.modelsText).toBeNull();
      expect(capture.env.CONVEYOR_RELAY_URL).toBeUndefined();
      expect(await readFile(path.join(f.service, "auth.json"), "utf8")).toBe(refreshed);
    }
  }, SCAN_TIMEOUT_MS);

  test("AC-8.1: a completed relayed run leaves the stored login and models unchanged, whatever the run did to its private copy", async () => {
    for (const rewrite of ["json", "delete", "symlink"] as const) {
      const f = await fixture();
      const login = JSON.stringify({ openai: { type: "api_key", key: "sk-real-openai" }, anthropic: { type: "api_key", key: "sk-ant-other" } });
      const models = JSON.stringify({ providers: { openai: { models: [{ id: "custom-gpt" }] } } });
      await writeFile(path.join(f.service, "auth.json"), login);
      await writeFile(path.join(f.service, "models.json"), models);
      const before = await stat(path.join(f.service, "auth.json"));
      await run(f, { provider: "openai", scenario: { rewrite } });
      expect(await readFile(path.join(f.service, "auth.json"), "utf8")).toBe(login);
      expect((await stat(path.join(f.service, "auth.json"))).mtimeMs).toBe(before.mtimeMs);
      expect(await readFile(path.join(f.service, "models.json"), "utf8")).toBe(models);
    }
  }, 60_000);

  test("AC-8.2: a failed relayed run raises its error and leaves the stored login unchanged", async () => {
    const f = await fixture();
    const login = auth("openai", "sk-real-openai");
    await writeFile(path.join(f.service, "auth.json"), login);
    await expect(run(f, { provider: "openai", scenario: { rewrite: "json", exit: 1 } })).rejects.toBeInstanceOf(PiRunnerError);
    expect(await readFile(path.join(f.service, "auth.json"), "utf8")).toBe(login);
  }, SCAN_TIMEOUT_MS);
});


const HOUR = 3_600_000;
const codexLogin = (expires: number, extra: Record<string, unknown> = {}) => ({ type: "oauth", access: "real-access-1", refresh: "real-refresh-1", expires, ...extra });
const expiredLogin = (extra: Record<string, unknown> = {}) => codexLogin(Date.now() - 60_000, { access: "old-access", ...extra });
const tokenIssue = () => JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
const codexRequest = { path: "/codex/responses" };
const modelRequests = (f: Fixture) => f.upstream.requests.filter((request) => request.url !== "/oauth/token");
const tokenRequests = (f: Fixture) => f.upstream.requests.filter((request) => request.url === "/oauth/token");
/** pi's public client id for the ChatGPT subscription, as published by pi (not taken from the implementation). */
const PI_CODEX_CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const REFUSALS = [
  { status: 400, body: '{"error":"marker-400"}' }, { status: 401, body: '{"detail":"marker-401"}' }, { status: 500, body: "marker-500" },
  { status: 200, body: '{"marker":"marker-200-no-access"}' }, { status: 200, body: "marker-200-not-json" },
  { status: 200, body: JSON.stringify({ access_token: "marker-bad token", refresh_token: "marker-r", expires_in: 3600 }) },
  { status: 200, body: JSON.stringify({ access_token: "marker-ok", refresh_token: "marker-r2", expires_in: 1e305 }) },
];

/** A fixture whose upstream answers the token endpoint as `answer` says. */
async function subscription(login: unknown, answer: (body: string, count: number) => { status: number; body: string; delayMs?: number; gate?: Promise<unknown> } = () => ({ status: 200, body: tokenIssue() })) {
  let count = 0;
  const upstream = await startRelayUpstream(await throwawayCertificate(), (body) => answer(body, ++count));
  upstreams.push(upstream);
  const f = await fixture({ upstream });
  await writeFile(path.join(f.service, "auth.json"), typeof login === "string" ? login : JSON.stringify(login));
  return f;
}
/** Releases a held token answer once every named run has reached the relay's credential boundary: no timer decides it. */
function credentialBarrier(runs: number) {
  const entered = new Set<number>();
  let open!: () => void;
  const released = new Promise<void>((resolve) => { open = resolve; });
  return {
    released,
    entered: () => entered.size,
    hook: (run: number) => () => { entered.add(run); if (entered.size === runs) open(); },
  };
}
const servicePath = (f: Fixture) => path.join(f.service, "auth.json");

describeSandbox("pi relays a subscription login from Bubblewrap", () => {
  test("AC-1.1/AC-1.3: a current login reaches the backend through the relay with the real token and the account header pi derives; no refresh, no direct route", async () => {
    const login = JSON.stringify({ "openai-codex": codexLogin(Date.now() + HOUR, { accountId: "acct-1" }) });
    const f = await subscription(login);
    const before = await stat(servicePath(f));
    const { envelope, capture } = await run(f, { provider: "openai-codex", scenario: { requests: [codexRequest], direct: true } });
    expect(envelope.stageResult.status).toBe("done");
    expect(capture.responses).toEqual([{ status: 200, body: "upstream-ok" }]);
    expect(f.upstream.requests).toHaveLength(1);
    expect(f.upstream.requests[0]).toMatchObject({ url: "/backend-api/codex/responses", headers: { authorization: "Bearer real-access-1", "chatgpt-account-id": "acct-1" } });
    expect(tokenRequests(f)).toHaveLength(0);
    expect(capture.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(capture.transport).toBe("sse");
    for (const outcome of [capture.direct.upstream, capture.direct.external]) expect(["ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "timeout"]).toContain(outcome);
    expect(await readFile(servicePath(f), "utf8")).toBe(login);
    expect((await stat(servicePath(f))).mtimeMs).toBe(before.mtimeMs);
  }, 60_000);

  test("AC-1.2: under agentEgress the subscription is relayed; commands reach the registry but not the backend, and the control proxy allows the backend and not the refresh host", async () => {
    const f = await subscription({ "openai-codex": codexLogin(Date.now() + HOUR, { accountId: "acct-1" }) });
    const { capture } = await run(f, { provider: "openai-codex", egress: true, scenario: { egress: true, command: true, controlHost: "chatgpt.com", refreshHost: "auth.openai.com", requests: [codexRequest] } });
    expect(capture.responses[0].status).toBe(200);
    expect(modelRequests(f)[0]!.headers.authorization).toBe("Bearer real-access-1");
    expect(capture.command).toMatchObject({ registry: "200", provider: "403" });
    expect(capture.control).toEqual({ provider: "200", registry: "403", other: "403", refresh: "403" });
  }, 60_000);

  test("AC-1.8: a service pi directory inside a mount of the run is refused before pi starts", async () => {
    const f = await subscription({ "openai-codex": codexLogin(Date.now() + HOUR, { accountId: "acct-1" }) });
    const inside = path.join(f.workspace, "pi-agent");
    await mkdir(inside);
    await writeFile(path.join(inside, "auth.json"), await readFile(servicePath(f)));
    await expect(run(f, { provider: "openai-codex", env: { PI_CODING_AGENT_DIR: inside }, scenario: { requests: [codexRequest] } })).rejects.toBeInstanceOf(PiRunnerError);
    expect(f.upstream.requests).toEqual([]);
  }, 60_000);

  test("AC-2.1/AC-3.1/AC-5.1/AC-6.1: an expired token is refreshed once by the coordinator with pi's form request, every request after it carries the new token, and the stored login keeps its other fields and entries", async () => {
    const before = {
      openai: { type: "api_key", key: "sk-openai-other" },
      anthropic: { type: "oauth", access: "a", refresh: "r", expires: 4102444800000 },
      "openai-codex": expiredLogin({ accountId: "acct-1", x: 1 }),
      google: { type: "api_key", key: "g" },
      unknown: { whatever: [1, { two: 2 }] },
    };
    const f = await subscription(before);
    const started = Date.now();
    const { envelope, capture } = await run(f, { provider: "openai-codex", scenario: { requests: [codexRequest, codexRequest], direct: true } });
    const finished = Date.now();
    expect(envelope.stageResult.status).toBe("done");
    expect(f.upstream.requests.map((request) => request.url)).toEqual(["/oauth/token", "/backend-api/codex/responses", "/backend-api/codex/responses"]);
    const [token] = tokenRequests(f);
    expect(token).toMatchObject({ method: "POST", headers: { "content-type": expect.stringContaining("application/x-www-form-urlencoded") } });
    expect(Object.fromEntries(new URLSearchParams(token!.body))).toEqual({ grant_type: "refresh_token", refresh_token: "real-refresh-1", client_id: PI_CODEX_CLIENT });
    for (const request of modelRequests(f)) expect(request.headers.authorization).toBe("Bearer new-access");
    expect(capture.responses).toEqual([{ status: 200, body: "upstream-ok" }, { status: 200, body: "upstream-ok" }]);
    // The run never reached the endpoint itself and never held the refresh token.
    for (const outcome of [capture.direct.upstream, capture.direct.external]) expect(["ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "timeout"]).toContain(outcome);
    expect(JSON.stringify(capture)).not.toContain("real-refresh-1");

    const after = JSON.parse(await readFile(servicePath(f), "utf8"));
    const { "openai-codex": refreshed, ...others } = after;
    const { "openai-codex": _old, ...othersBefore } = before;
    expect(others).toEqual(othersBefore);
    // Key order inside every other record, nested ones included, is kept too.
    expect(JSON.stringify(others)).toBe(JSON.stringify(othersBefore));
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(Object.keys(refreshed).sort()).toEqual(["access", "accountId", "expires", "refresh", "type", "x"]);
    expect(refreshed).toMatchObject({ type: "oauth", access: "new-access", refresh: "new-refresh", accountId: "acct-1", x: 1 });
    expect(typeof refreshed.expires).toBe("number");
    expect(refreshed.expires).toBeGreaterThanOrEqual(started + HOUR);
    expect(refreshed.expires).toBeLessThanOrEqual(finished + HOUR);
    expect((await stat(servicePath(f))).mode & 0o777).toBe(0o600);
    expect(await readdir(f.service)).toEqual(["auth.json"]);
  }, 60_000);

  test("AC-4.1: parallel runs meeting the same expired record, each seen at the relay's credential boundary before the token reply, cause exactly one refresh and a later run adds none", async () => {
    const barrier = credentialBarrier(3);
    const first = await subscription({ "openai-codex": expiredLogin() }, (_, count) => (count > 1 ? { status: 400, body: '{"error":"invalid_grant"}' } : { status: 200, body: tokenIssue(), gate: barrier.released }));
    const shared = { upstream: first.upstream, service: first.service };
    const fixtures = [first, await fixture(shared), await fixture(shared)];
    const results = await Promise.all(fixtures.map((f, index) => run(f, { provider: "openai-codex", onCredential: barrier.hook(index), scenario: { requests: [codexRequest] } })));
    expect(barrier.entered()).toBe(3);
    for (const { envelope, capture } of results) {
      expect(envelope.stageResult.status).toBe("done");
      expect(capture.responses).toEqual([{ status: 200, body: "upstream-ok" }]);
    }
    expect(tokenRequests(first)).toHaveLength(1);
    expect(modelRequests(first)).toHaveLength(3);
    for (const request of modelRequests(first)) expect(request.headers.authorization).toBe("Bearer new-access");
    const later = await fixture(shared);
    const afterwards = await run(later, { provider: "openai-codex", scenario: { requests: [codexRequest] } });
    expect(afterwards.capture.responses).toEqual([{ status: 200, body: "upstream-ok" }]);
    expect(tokenRequests(first)).toHaveLength(1);
    expect(modelRequests(first)).toHaveLength(4);
    expect(modelRequests(first)[3]!.headers.authorization).toBe("Bearer new-access");
  }, 60_000);

  test("AC-5.2: whatever the run does to its private auth.json, or however it ends, the placeholder never replaces the coordinator's refreshed login", async () => {
    const complete = { "openai-codex": { type: "oauth", access: "new-access", refresh: "new-refresh", expires: expect.any(Number), accountId: "acct-1" } };
    // The host-refreshed lifetime is the issued one (an hour from the refresh), whatever the run did afterwards.
    const lifetimeKept = async (f: Awaited<ReturnType<typeof subscription>>, started: number) => {
      const record = JSON.parse(await readFile(servicePath(f), "utf8"));
      expect(record).toEqual(complete);
      expect(record["openai-codex"].expires).toBeGreaterThanOrEqual(started + HOUR);
      expect(record["openai-codex"].expires).toBeLessThanOrEqual(Date.now() + HOUR);
    };
    for (const rewrite of ["json", "delete", "symlink", "refresh"] as const) {
      const f = await subscription({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
      const refreshed = JSON.stringify({ "openai-codex": { type: "oauth", access: "attacker-access", refresh: "attacker-refresh", expires: 4102444800000 } });
      const started = Date.now();
      await run(f, { provider: "openai-codex", scenario: { requests: [codexRequest], rewrite, refreshed } });
      await lifetimeKept(f, started);
    }
    const failing = await subscription({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
    const failingStarted = Date.now();
    await expect(run(failing, { provider: "openai-codex", scenario: { requests: [codexRequest], rewrite: "json", exit: 1 } })).rejects.toBeInstanceOf(PiRunnerError);
    await lifetimeKept(failing, failingStarted);
  }, 60_000);

  test("AC-7.1: nothing the run can read holds a real subscription token or the service's model key; only the placeholder is accepted", async () => {
    const f = await subscription({ "openai-codex": expiredLogin({ accountId: "acct-1" }), openai: { type: "api_key", key: ["sk-other", "openai"].join("-") }, anthropic: { type: "api_key", key: ["sk-other", "ant"].join("-") } });
    const serviceKey = ["sk-service", "env"].join("-");
    withEnvironment("OPENAI_API_KEY", serviceKey);
    const needles = ["old-access", "real-refresh-1", "new-access", "new-refresh", ["sk-other", "openai"].join("-"), ["sk-other", "ant"].join("-"), serviceKey];
    const { capture } = await run(f, {
      provider: "openai-codex", egress: true, credentialVariables: ["OPENAI_API_KEY"],
      scenario: { scan: true, command: true, needles, requests: [codexRequest, { ...codexRequest, key: "not-the-placeholder" }, { ...codexRequest, key: null }] },
    });
    expect(capture.scanned).toBeGreaterThan(0);
    expect(capture.walked).toContain(f.artifacts);
    expect(capture.walked).toContain(f.workspace);
    expect(capture.hits).toEqual([]);
    expect(capture.procHits).toEqual([]);
    expect(capture.envHit).toBe(false);
    expect(capture.command).toMatchObject({ hit: false });
    expect(capture.servicePath).not.toBe("READ");
    // What the run itself held: the placeholder, the fixed inert refresh value and a far-future expiry, nothing from the service or the endpoint.
    expect(JSON.parse(capture.authText)).toEqual({ "openai-codex": { type: "oauth", access: capture.held, refresh: "conveyor-relay-no-refresh", expires: 4102444800000, accountId: "acct-1" } });
    expect(needles).not.toContain(capture.held);
    expect(capture.held).not.toBe("conveyor-relay-no-refresh");
    expect(capture.held.split(".")).toHaveLength(3);
    expect(capture.responses.map((response: { status: number }) => response.status)).toEqual([200, 401, 401]);
    expect(modelRequests(f)).toHaveLength(1);
  }, SCAN_TIMEOUT_MS);

  test("AC-7.2: a request without the placeholder, wrong or absent, triggers neither a refresh nor an upstream call, even on an expired record", async () => {
    const login = JSON.stringify({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
    const f = await subscription(login);
    const { capture } = await run(f, { provider: "openai-codex", scenario: { requests: [{ ...codexRequest, key: "not-the-placeholder" }, { ...codexRequest, key: null }] } });
    expect(capture.responses.map((response: { status: number }) => response.status)).toEqual([401, 401]);
    expect(f.upstream.requests).toEqual([]);
    expect(await readFile(servicePath(f), "utf8")).toBe(login);
  }, 60_000);

  test("AC-6.2/AC-8.1: a refused or malformed refresh fails the request with 502 and no upstream model call, leaks nothing and leaves the whole stored file byte-identical", async () => {
    for (const answer of REFUSALS) {
      const login = JSON.stringify({
        openai: { type: "api_key", key: "sk-openai-other" },
        anthropic: { type: "oauth", access: "a", refresh: "r", expires: 4102444800000 },
        "openai-codex": expiredLogin({ accountId: "acct-1", x: 1 }),
        google: { type: "api_key", key: "g" },
        unknown: { whatever: [1, { two: 2 }] },
      });
      const f = await subscription(login, () => answer);
      const before = await stat(servicePath(f));
      const { envelope, capture } = await run(f, { provider: "openai-codex", scenario: { requests: [codexRequest] } });
      expect(envelope.stageResult.status).toBe("done");
      expect(capture.responses).toHaveLength(1);
      expect(capture.responses[0].status).toBe(502);
      expect(modelRequests(f)).toHaveLength(0);
      expect(tokenRequests(f)).toHaveLength(1);
      const everything = JSON.stringify(capture);
      for (const secret of ["real-refresh-1", "old-access", "real-access-1", "marker-", "invalid_grant"]) expect(everything).not.toContain(secret);
      expect(await readFile(servicePath(f), "utf8")).toBe(login);
      expect((await stat(servicePath(f))).mtimeMs).toBe(before.mtimeMs);
    }
  }, 60_000);

  test("AC-8.3: parallel runs on a refused record, each seen at the relay's credential boundary before the refusal, are failed with 502 without any model request upstream", async () => {
    const login = JSON.stringify({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
    const barrier = credentialBarrier(2);
    const first = await subscription(login, () => ({ status: 400, body: '{"error":"invalid_grant"}', gate: barrier.released }));
    const shared = { upstream: first.upstream, service: first.service };
    const results = await Promise.all([first, await fixture(shared)].map((f, index) => run(f, { provider: "openai-codex", onCredential: barrier.hook(index), scenario: { requests: [codexRequest] } })));
    expect(barrier.entered()).toBe(2);
    for (const { capture } of results) {
      expect(capture.responses).toHaveLength(1);
      expect(capture.responses[0].status).toBe(502);
    }
    expect(tokenRequests(first).length).toBeGreaterThanOrEqual(1);
    expect(modelRequests(first)).toHaveLength(0);
    expect(await readFile(servicePath(first), "utf8")).toBe(login);
  }, 60_000);

  test("AC-1.7: a run holding the placeholder can use the relayed subscription only for the model request: other requests are 403 and neither refresh nor reach the backend", async () => {
    const f = await subscription({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
    const { capture } = await run(f, { provider: "openai-codex", scenario: { requests: [
      { path: "/codex/responses", method: "GET" }, { path: "/me" }, { path: "/accounts/check" }, { path: "/codex/responses", method: "DELETE" }, codexRequest,
    ] } });
    expect(capture.responses.map((response: { status: number }) => response.status)).toEqual([403, 403, 403, 403, 200]);
    expect(f.upstream.requests.map((request) => `${request.method} ${request.url}`)).toEqual(["POST /oauth/token", "POST /backend-api/codex/responses"]);
    expect(modelRequests(f)[0]!.headers.authorization).toBe("Bearer new-access");

    const login = JSON.stringify({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
    const only = await subscription(login);
    const refused = await run(only, { provider: "openai-codex", scenario: { requests: [{ path: "/me" }, { path: "/codex/responses", method: "GET" }] } });
    expect(refused.capture.responses.map((response: { status: number }) => response.status)).toEqual([403, 403]);
    expect(only.upstream.requests).toEqual([]);
    expect(await readFile(servicePath(only), "utf8")).toBe(login);
  }, 60_000);

  test("AC-1.9: the backend sees the login's account, never the one the run claims, also after a refresh", async () => {
    const current = await subscription({ "openai-codex": codexLogin(Date.now() + HOUR, { accountId: "acct-1" }) });
    await run(current, { provider: "openai-codex", scenario: { requests: [{ ...codexRequest, account: "attacker" }] } });
    expect(modelRequests(current)).toHaveLength(1);
    expect(modelRequests(current)[0]!.headers["chatgpt-account-id"]).toBe("acct-1");

    const expired = await subscription({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
    await run(expired, { provider: "openai-codex", scenario: { requests: [{ ...codexRequest, account: "attacker" }] } });
    expect(modelRequests(expired)[0]!.headers).toMatchObject({ authorization: "Bearer new-access", "chatgpt-account-id": "acct-1" });
    expect(JSON.stringify(expired.upstream.requests)).not.toContain("attacker");

    // A refresh that issues another account's token is refused (502) and nothing is written.
    const other = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-2" } })).toString("base64url");
    const login = JSON.stringify({ "openai-codex": expiredLogin({ accountId: "acct-1" }) });
    const foreign = await subscription(login, () => ({ status: 200, body: JSON.stringify({ access_token: `h.${other}.s`, refresh_token: "r2", expires_in: 3600 }) }));
    const refused = await run(foreign, { provider: "openai-codex", scenario: { requests: [codexRequest] } });
    expect(refused.capture.responses[0].status).toBe(502);
    expect(modelRequests(foreign)).toHaveLength(0);
    expect(await readFile(servicePath(foreign), "utf8")).toBe(login);
  }, 60_000);
});

// The supported published pi client (1.10.0), not a fake. It is not a dependency of the repository and CI does not
// install it, so this runs only where CONVEYOR_TEST_PI names that client; the owner runs it before relying on a new pi.
const realPi = process.env.CONVEYOR_TEST_PI;
const describeRealPi = unavailable || !realPi ? describe.skip : describe;
if (!realPi) console.warn("SKIPPED real pi client test: CONVEYOR_TEST_PI does not name the supported pi client");

describeRealPi("the supported pi client relays a subscription login from Bubblewrap", () => {
  test("AC-7.5: pi accepts the placeholder login and sends its own model request through the relay, with the real token and the login's account", async () => {
    const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url");
    const access = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${claims}.real-signature`;
    const f = await subscription({ "openai-codex": codexLogin(Date.now() + HOUR, { access, accountId: "acct-1" }) });
    const pi = { ...f, command: realPi! };
    await run(pi, { provider: "openai-codex", scenario: {} }).catch(() => undefined);
    const [request] = modelRequests(f);
    expect(request).toBeDefined();
    expect(request!.method).toBe("POST");
    expect(request!.url).toMatch(/\/backend-api\/codex\/responses$/);
    expect(request!.headers).toMatchObject({ authorization: `Bearer ${access}`, "chatgpt-account-id": "acct-1" });
    expect(String(request!.headers["content-type"])).toContain("application/json");
    expect(request!.headers.upgrade).toBeUndefined();
    expect(tokenRequests(f)).toHaveLength(0);
  }, SCAN_TIMEOUT_MS);
});
