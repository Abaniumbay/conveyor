import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runClaudeCode as realRunClaudeCode } from "../../../src/plugins/claude-code/claude-code";
import { claudeLaunch } from "../../../src/plugins/claude-code/launch";
import { answerWith, startRefreshEndpoint, type RefreshAnswer, type RefreshCall, type RefreshEndpoint } from "../../support/refresh-endpoint";
import { ClaudeCodeRunnerError } from "../../../src/plugins/claude-code/claude-code";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../../support/relay-upstream";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";
import { until as waitUntil } from "../../support/wait";
import { onHost } from "../../support/host-agent-backend";

const runClaudeCode = onHost(realRunClaudeCode);


const SECRETS = ["real-oauth-secret", "real-key-secret", "fixture-file-token", "fixture-oauth-token", "fixture-api-key", "secret-expired-access", "secret-fresh-access", "secret-refresh-1", "secret-refresh-2"];

// The fake claude's secret patterns are built from parts, so neither its source, nor its command line, nor
// the environment variable that carries the scan program contains a secret literally.
const SCAN = `
const fs = require("node:fs");
const path = require("node:path");
const secrets = [["real","oauth","secret"], ["real","key","secret"], ["fixture","file","token"], ["fixture","oauth","token"], ["fixture","api","key"], ["secret","expired","access"], ["secret","fresh","access"], ["secret","refresh","1"], ["secret","refresh","2"]].map((parts) => parts.join("-"));
const leaks = (text) => secrets.filter((secret) => text.includes(secret));
const out = { environLeaks: [], cmdlineLeaks: [], pids: 0, users: [], nets: [], files: [], leakedFiles: [], harnessEnvironReadable: false, harnessHasPlaceholder: false };
const harness = process.env.HARNESS_PID;
for (const pid of fs.readdirSync("/proc").filter((entry) => /^[0-9]+$/.test(entry))) {
  out.pids += 1;
  try { const text = fs.readFileSync("/proc/" + pid + "/environ", "latin1"); if (leaks(text).length) out.environLeaks.push(pid);
    if (pid === harness) { out.harnessEnvironReadable = true; out.harnessHasPlaceholder = text.includes(process.env.PLACEHOLDER); } } catch {}
  try { const text = fs.readFileSync("/proc/" + pid + "/cmdline", "latin1"); if (leaks(text).length) out.cmdlineLeaks.push(pid); } catch {}
  try { out.users.push(fs.readlinkSync("/proc/" + pid + "/ns/user")); } catch {}
  try { out.nets.push(fs.readlinkSync("/proc/" + pid + "/ns/net")); } catch {}
}
const walk = (entry) => {
  let children;
  try { children = fs.readdirSync(entry, { withFileTypes: true }); } catch { children = undefined; }
  if (children) { for (const child of children) walk(path.join(entry, child.name)); return; }
  try { const text = fs.readFileSync(entry, "latin1"); out.files.push(entry); if (leaks(text).length) out.leakedFiles.push(entry); } catch {}
};
for (const root of JSON.parse(process.env.SCAN_ROOTS)) walk(root);
console.log(JSON.stringify(out));
`;

const PRELUDE = `#!/usr/bin/env bun
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
const args = process.argv.slice(2);
await new Response(Bun.stdin.stream()).text();
const text = (bytes) => new TextDecoder().decode(bytes);
const capture = { env: { ...process.env }, pid: process.pid };
const artifacts = path.dirname(process.env.CAPTURE);
const viaPrefix = (command) => Bun.spawnSync([process.env.CLAUDE_CODE_SHELL_PREFIX, command], { env: process.env });
const relay = (route, { method = "POST", headers = {}, body = "" } = {}) => new Promise((resolve) => {
  const url = new URL(process.env.ANTHROPIC_BASE_URL + route);
  const request = http.request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, agent: false, headers: { ...headers, "content-length": Buffer.byteLength(body) } }, (response) => {
    let data = "";
    response.on("data", (chunk) => { data += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, body: data }));
  });
  request.on("error", (error) => resolve({ error: error.code }));
  request.end(body);
});
const authorized = (extra = {}) => ({ authorization: "Bearer " + process.env.CLAUDE_CODE_OAUTH_TOKEN, "anthropic-version": "2023-06-01", ...extra });
const scan = () => {
  const roots = JSON.stringify([process.env.CLAUDE_CONFIG_DIR, process.env.HOME, artifacts, process.cwd(), process.env.TMPDIR]);
  const result = Bun.spawnSync([process.env.CLAUDE_CODE_SHELL_PREFIX, "HARNESS_PID=" + process.pid + " PLACEHOLDER=" + process.env.CONVEYOR_RELAY_PLACEHOLDER + " SCAN_ROOTS='" + roots + "' '" + process.execPath + "' -e \\"$SCAN\\""], { env: process.env });
  return JSON.parse(text(result.stdout));
};
const direct = () => new Promise((resolve) => {
  const socket = net.connect({ host: "203.0.113.9", port: 443, timeout: 1500 });
  socket.on("connect", () => { socket.destroy(); resolve("connected"); });
  socket.on("timeout", () => { socket.destroy(); resolve("timeout"); });
  socket.on("error", (error) => resolve(error.code));
});
`;
const FINISH = `
await Bun.write(process.env.CAPTURE, JSON.stringify(capture));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s", usage: { input_tokens: 1, output_tokens: 1 }, structured_output: { version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: [] } }));
`;

const LOGIN = (token: string) => JSON.stringify({ claudeAiOauth: { accessToken: token } });

const directories: string[] = [];
const servers: net.Server[] = [];
const refreshes: RefreshEndpoint[] = [];
const upstreams: RelayUpstream[] = [];
let certificate: Awaited<ReturnType<typeof throwawayCertificate>>;
beforeAll(async () => {
  certificate = await throwawayCertificate();
});
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await Promise.all(upstreams.splice(0).map((upstream) => upstream.close()));
  await Promise.all(refreshes.splice(0).map((refresh) => refresh.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface Scenario {
  /** The fake claude's behaviour, run after the prelude. */
  body: string;
  env?: Record<string, string>;
  /** Files of the service user's config directory (`.credentials.json` ...), relative to it. */
  config?: Record<string, string> | null;
  egress?: boolean;
  /** The OAuth endpoint the host refreshes a login at. */
  refresh?: string;
  /** The run is expected to reject; `run` then returns the error instead of an envelope. */
  fails?: boolean;
  resume?: boolean;
  onEvent?: (event: unknown) => void;
  /** Runs while the fake claude is still running, with the run's directories. */
  during?: (paths: { directory: string; artifacts: string; config: string }) => Promise<void>;
  /** The base path the runner's `apiUrl` names below the local upstream; absent: the runner names none and the test seam sets the upstream. */
  apiPath?: string;
}

async function listen(): Promise<net.Server> {
  const server = net.createServer((socket) => socket.on("error", () => {}));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return server;
}

async function run(scenario: Scenario) {
  const directory = await shortTemporaryDirectory("conveyor-rl-", { socketPath: "artifacts/run-1/net/control.sock", visibleInSandbox: true });
  directories.push(directory);
  const workspace = path.join(directory, "workspace");
  const artifacts = path.join(directory, "artifacts", "run-1");
  const config = path.join(directory, "svc-claude");
  await mkdir(workspace);
  await mkdir(config);
  for (const [name, content] of Object.entries(scenario.config ?? {})) {
    await mkdir(path.dirname(path.join(config, name)), { recursive: true });
    await writeFile(path.join(config, name), content);
  }
  const executable = path.join(directory, "claude");
  await writeFile(executable, PRELUDE + scenario.body + FINISH);
  await chmod(executable, 0o755);
  const upstream = await startRelayUpstream(certificate);
  upstreams.push(upstream);
  const model = await listen();
  const capturePath = path.join(artifacts, "capture.json");
  const events: unknown[] = [];
  const running = runClaudeCode({
    command: executable,
    workspace,
    artifactsDirectory: artifacts,
    prompt: "go",
    sandbox: "workspace-write",
    automaticApprovals: false,
    mcp: { command: "bun", args: ["x"] },
    ...(scenario.resume ? { resumeSessionId: "sess-1" } : {}),
    env: { ...defaultRunVariables(), CAPTURE: capturePath, SCAN, CLAUDE_CONFIG_DIR: config, ...scenario.env },
    programVariables: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
    onEvent: (event) => { events.push(event); scenario.onEvent?.(event); },
    ...(scenario.apiPath === undefined ? {} : { runner: { type: "claude-code", command: executable, apiUrl: `https://localhost:${upstream.port}${scenario.apiPath}` } }),
    ...(scenario.refresh ? { loginRefresh: { endpoint: scenario.refresh, ca: certificate.cert } } : {}),
    egress: {
      httpsHosts: scenario.egress ? ["registry.fake.test"] : [],
      ...(scenario.egress ? { controlPlaneHosts: ["model.fake.test"] } : {}),
      resolve: async () => ["203.0.113.1"],
      dial: () => net.connect((model.address() as net.AddressInfo).port, "127.0.0.1"),
      // The test seam: the real upstream is a local TLS server; the credential below is never used.
      relay: {
        upstream: `https://localhost:${upstream.port}`,
        ca: certificate.cert,
        credential: () => "unused",
      },
    },
  });
  const during = scenario.during?.({ directory, artifacts, config });
  let error: ClaudeCodeRunnerError | undefined;
  const settled = scenario.fails ? running.catch((failure: ClaudeCodeRunnerError) => { error = failure; return undefined; }) : running;
  const [envelope] = await Promise.all([settled, during]);
  return { directory, artifacts, config, upstream, envelope: envelope as Awaited<typeof running>, error: error as ClaudeCodeRunnerError, events, capture: JSON.parse(await readFile(capturePath, "utf8")) };
}

async function everyFile(directory: string): Promise<Array<{ file: string; content: string }>> {
  const found: Array<{ file: string; content: string }> = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await everyFile(file)));
    else if (entry.isFile()) found.push({ file, content: await readFile(file, "latin1") });
  }
  return found;
}

const refreshing = async (answer?: (call: RefreshCall, number: number) => RefreshAnswer | Promise<RefreshAnswer>): Promise<RefreshEndpoint> => {
  const endpoint = await startRefreshEndpoint(answer, certificate);
  refreshes.push(endpoint);
  return endpoint;
};
const loginOf = (accessToken: string, refreshToken: string | undefined, expiresAt = Date.now() - 60_000) =>
  JSON.stringify({ claudeAiOauth: { accessToken, ...(refreshToken === undefined ? {} : { refreshToken }), expiresAt, scopes: ["user:inference"], subscriptionType: "max" } });
// What real Claude Code does on an API error: the result event carries the relay's reply text and it exits 1.
const FAIL_LIKE_CLAUDE = `
await Bun.write(process.env.CAPTURE, JSON.stringify(capture));
console.log(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "API Error: " + capture.reply.status + " " + capture.reply.body, session_id: "s" }));
process.exit(1);
`;
const hasSecret = (value: string): string[] => SECRETS.filter((secret) => value.includes(secret));
const TOKEN_FILE = { ".credentials.json": LOGIN("fixture-file-token") };
const REQUEST = `capture.reply = await relay("/v1/messages?beta=true", { headers: authorized(), body: '{"m":1}' });`;

// The command goes through CLAUDE_CODE_SHELL_PREFIX exactly as Claude's Bash tool would.
const READ_CREDENTIAL_FILE = `
const file = process.env.CLAUDE_CONFIG_DIR + "/.credentials.json";
capture.configDir = process.env.CLAUDE_CONFIG_DIR;
capture.cat = text(viaPrefix("cat " + file + " 2>&1; echo exit=$?").stdout);
try { capture.fsRead = fs.readFileSync(file, "utf8"); } catch (error) { capture.fsError = error.code; }
`;

describe("Claude Code credentials through the relay", () => {
  describe("the service user's login file", () => {


  });

  describe("secrets in the sandbox", () => {
    const secretEnv = { CLAUDE_CODE_OAUTH_TOKEN: "real-oauth-secret", ANTHROPIC_API_KEY: "real-key-secret" };



  });

  describe("launch environment", () => {
    const secretEnv = { CLAUDE_CODE_OAUTH_TOKEN: "real-oauth-secret", ANTHROPIC_API_KEY: "real-key-secret" };



    test("AC-3.3: commands do not get the harness's credential variables or config directory", async () => {
      const { capture } = await run({
        env: secretEnv,
        body: `capture.command = text(viaPrefix('printf "%s|%s|%s" "$(printenv CLAUDE_CODE_OAUTH_TOKEN || echo unset)" "$(printenv ANTHROPIC_API_KEY || echo unset)" "$(printenv CLAUDE_CONFIG_DIR || echo unset)"').stdout);`,
      });
      expect(capture.command).toBe("unset|unset|unset");
    });
  });

  describe("authentication through the relay", () => {

    test("a runner's apiUrl is where model requests go, under its base path, with the real token", async () => {
      const { upstream } = await run({ env: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-token" }, apiPath: "/gateway", body: REQUEST });
      expect(upstream.requests.map((request) => [request.url, request.headers.authorization])).toEqual([["/gateway/v1/messages?beta=true", "Bearer fixture-oauth-token"]]);
    });


    test("AC-4.3: a token refreshed in the login file is used by the next request in the same run", async () => {
      const { upstream } = await run({
        config: { ".credentials.json": LOGIN("fixture-file-token-1") },
        body: `${REQUEST}
fs.writeFileSync(artifacts + "/ready", "1");
while (!fs.existsSync(artifacts + "/go")) await new Promise((resolve) => setTimeout(resolve, 5));
capture.second = await relay("/v1/messages", { headers: authorized(), body: "{}" });`,
        during: async ({ artifacts, config }) => {
          await waitUntil(async () => !!(await stat(path.join(artifacts, "ready")).catch(() => null)));
          await writeFile(path.join(config, ".credentials.json"), LOGIN("fixture-file-token-2"));
          await writeFile(path.join(artifacts, "go"), "1");
        },
      });
      expect(upstream.requests.map((request) => request.headers.authorization)).toEqual(["Bearer fixture-file-token-1", "Bearer fixture-file-token-2"]);
    });


    test("AC-4.5: a request without the run's placeholder is refused and never forwarded", async () => {
      const { capture, upstream } = await run({
        env: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-token" },
        body: `capture.guessed = await relay("/v1/messages", { headers: { authorization: "Bearer fixture-oauth-token" }, body: "{}" });
capture.bare = await relay("/v1/messages", { body: "{}" });`,
      });
      expect(capture.guessed.status).toBe(401);
      expect(capture.bare.status).toBe(401);
      expect(upstream.requests).toEqual([]);
    });
  });

  describe("a login that expires", () => {


    test("AC-5.2 and AC-8.1: a refused refresh fails the run asking for `claude login`, without a retry, a forwarded request or an echo of the answer", async () => {
      for (const status of [400, 401]) {
        const refresh = await refreshing(() => ({ status, body: JSON.stringify({ error: "invalid_grant", detail: "secret-refresh-1" }) }));
        const login = loginOf("secret-expired-access", "secret-refresh-1");
        const { error, capture, upstream, config, artifacts, events } = await run({
          refresh: refresh.url, fails: true, config: { ".credentials.json": login }, body: REQUEST + FAIL_LIKE_CLAUDE,
        });
        expect(error).toBeInstanceOf(ClaudeCodeRunnerError);
        expect(error.message).toContain("claude login");
        expect(error.message).toMatch(/must be renewed|renew it/);
        expect(["protocol", "invalid-result", "timeout", "sandbox"]).not.toContain(error.kind);
        expect(refresh.calls).toHaveLength(1);
        expect(upstream.requests).toEqual([]);
        expect(await readFile(path.join(config, ".credentials.json"), "utf8")).toBe(login);
        for (const text of [capture.reply.body, error.message, error.stderr, JSON.stringify(events)]) {
          expect(hasSecret(text)).toEqual([]);
          expect(text).not.toContain("invalid_grant");
        }
        for (const { file, content } of await everyFile(artifacts)) expect([file, hasSecret(content)]).toEqual([file, []]);
      }
    });

    test("AC-9.1: an expired token with no refresh token fails asking for `claude login` and calls no endpoint", async () => {
      for (const refreshToken of [undefined, ""]) {
        const refresh = await refreshing();
        const login = loginOf("expired-access", refreshToken);
        const { error, upstream, config } = await run({ refresh: refresh.url, fails: true, config: { ".credentials.json": login }, body: REQUEST + FAIL_LIKE_CLAUDE });
        expect(error.message).toContain("claude login");
        expect(["protocol", "invalid-result", "timeout", "sandbox"]).not.toContain(error.kind);
        expect(refresh.calls).toHaveLength(0);
        expect(upstream.requests).toEqual([]);
        expect(await readFile(path.join(config, ".credentials.json"), "utf8")).toBe(login);
      }
    });

    test("AC-10.1: an unreachable refresh endpoint fails the run as a transient failure that does not blame the login", async () => {
      const unreachable = await refreshing();
      await unreachable.close();
      const login = loginOf("expired-access", "refresh-1");
      const { error, upstream, config } = await run({ refresh: unreachable.url, fails: true, config: { ".credentials.json": login }, body: REQUEST + FAIL_LIKE_CLAUDE });
      expect(["protocol", "timeout", "sandbox", "invalid-result"]).toContain(error.kind);
      expect(error.message).not.toContain("claude login");
      expect(upstream.requests).toEqual([]);
      expect(await readFile(path.join(config, ".credentials.json"), "utf8")).toBe(login);
    });

    test("AC-11.1: with CLAUDE_CODE_OAUTH_TOKEN the relay forwards it and never refreshes", async () => {
      const refresh = await refreshing();
      const login = loginOf("expired-access", "refresh-1");
      const { upstream, config } = await run({
        refresh: refresh.url, env: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-token" }, config: { ".credentials.json": login }, body: `${REQUEST}\n${REQUEST}`,
      });
      expect(upstream.requests.map((request) => request.headers.authorization)).toEqual(["Bearer fixture-oauth-token", "Bearer fixture-oauth-token"]);
      expect(refresh.calls).toHaveLength(0);
      expect(await readFile(path.join(config, ".credentials.json"), "utf8")).toBe(login);
    });

    test("AC-12.1: with ANTHROPIC_API_KEY the relay forwards it as x-api-key and never refreshes", async () => {
      const refresh = await refreshing();
      const login = loginOf("expired-access", "refresh-1");
      const { upstream, config } = await run({ refresh: refresh.url, env: { ANTHROPIC_API_KEY: "fixture-api-key" }, config: { ".credentials.json": login }, body: REQUEST });
      expect(upstream.requests.map((request) => [request.headers["x-api-key"], request.headers.authorization])).toEqual([["fixture-api-key", undefined]]);
      expect(refresh.calls).toHaveLength(0);
      expect(await readFile(path.join(config, ".credentials.json"), "utf8")).toBe(login);
    });
  });

  describe("an API key instead of an OAuth token", () => {
    const keyEnv = { ANTHROPIC_API_KEY: "fixture-api-key" };



    test("AC-5.3: a client-supplied x-api-key never replaces the real key upstream", async () => {
      const { upstream } = await run({ env: keyEnv, body: `capture.reply = await relay("/v1/messages", { headers: authorized({ "x-api-key": "attacker-key" }), body: "{}" });` });
      expect(upstream.requests.map((request) => request.headers["x-api-key"])).toEqual(["fixture-api-key"]);
    });
  });
});
