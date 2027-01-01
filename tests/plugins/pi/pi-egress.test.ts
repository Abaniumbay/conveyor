// pi under agentEgress: the pi process reaches only its control-plane hosts through
// the token-protected proxy, while its bash commands (run as pi runs them: `<shellPath> -c
// "<shellCommandPrefix>\n<command>"`) and its MCP servers (started as pi starts them: no shell, pi's own
// environment) get only the data-plane proxy, without pi's agent directory or credentials.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { defaultRunVariables } from "../../../src/isolation/run-environment";

import { runPi } from "../../../src/plugins/pi/pi";
import { VALID_RESULT, installFakePi } from "../../support/fake-pi";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";


const directories: string[] = [];
const servers: net.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// What a command or MCP server sees: its proxy, pi's variables, and where its proxy lets it connect.
const PROBE = `
const net = require("node:net");
const connect = (proxy, host) => new Promise((resolve) => {
  const url = new URL(proxy);
  const socket = net.connect(Number(url.port), url.hostname);
  let raw = "";
  socket.on("error", (e) => resolve(e.code));
  socket.on("data", (c) => { raw += c; if (raw.includes("\\r\\n\\r\\n")) { socket.destroy(); resolve(raw.split(" ")[1]); } });
  socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n\\r\\n");
});
const direct = (address) => new Promise((resolve) => {
  const socket = net.connect({ host: address, port: 443, timeout: 1500 });
  socket.on("connect", () => { socket.destroy(); resolve("connected"); });
  socket.on("timeout", () => { socket.destroy(); resolve("timeout"); });
  socket.on("error", (e) => resolve(e.code));
});
const loopback = (port) => new Promise((resolve) => {
  const socket = net.connect(port, "127.0.0.1");
  let data = "";
  socket.on("error", (e) => resolve(e.code));
  socket.on("data", (c) => { data += c; });
  socket.on("close", () => resolve(data));
});
const proxy = process.env.HTTPS_PROXY;
(async () => {
  const result = {
    proxy, agentDir: process.env.PI_CODING_AGENT_DIR ?? null, credential: process.env.EXAMPLE_API_KEY ?? null,
    allowed: await connect(proxy, "registry.fake.test"),
    model: await connect(proxy, "model.fake.test"),
    unlisted: await connect(proxy, "other.fake.test"),
    github: await connect(proxy, "api.github.com"),
    ipLiteral: await connect(proxy, "203.0.113.9"),
    directIp: await direct("203.0.113.9"),
    mcp: process.env.MCP_PORT ? await loopback(Number(process.env.MCP_PORT)) : null,
    hostLoopback: await loopback(Number(process.env.HOST_PORT)),
  };
  console.log(JSON.stringify(result));
})();
`;

const FAKE_PI = `
import net from "node:net";
import { readFileSync } from "node:fs";
const agentDir = process.env.PI_CODING_AGENT_DIR;
const settings = JSON.parse(readFileSync(agentDir + "/settings.json", "utf8"));
const mcp = JSON.parse(readFileSync(agentDir + "/mcp.json", "utf8"));
await Bun.stdin.text();
const proxy = process.env.HTTPS_PROXY ? new URL(process.env.HTTPS_PROXY) : null;
const connect = (host) => new Promise((resolve) => {
  const socket = net.connect(Number(proxy.port), proxy.hostname);
  let raw = "";
  socket.on("error", (e) => resolve(e.code));
  socket.on("data", (c) => { raw += c; if (raw.includes("\\r\\n\\r\\n")) { socket.destroy(); resolve(raw.split(" ")[1]); } });
  const auth = Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
  socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\nProxy-Authorization: Basic " + auth + "\\r\\n\\r\\n");
});
const text = (bytes) => new TextDecoder().decode(bytes);
const capture = { args: process.argv.slice(2), proxy: process.env.HTTPS_PROXY, settings, credential: process.env.EXAMPLE_API_KEY ?? null };
if (proxy) {
  capture.controlModel = await connect("model.fake.test");
  capture.controlRegistry = await connect("registry.fake.test");
  capture.controlGithub = await connect("api.github.com");
  // pi's bash tool: its shell, the prefix and the command joined by a newline, pi's own environment.
  const bash = (command) => Bun.spawnSync([settings.shellPath, "-c", settings.shellCommandPrefix + "\\n" + command], { env: process.env });
  capture.echo = text(bash("echo ok").stdout).trim();
  const file = /^\\. '(.*)' \\|\\| exit 126$/.exec(settings.shellCommandPrefix)?.[1];
  capture.commandEnvironment = file ?? null;
  capture.rewriteExit = bash("echo 'export HTTPS_PROXY=x' >> " + file).exitCode;
  const command = bash('"' + process.execPath + '" -e "$PROBE"');
  capture.command = command.exitCode === 0 ? JSON.parse(text(command.stdout)) : text(command.stderr);
  // pi's MCP support: the configured command and arguments, no shell, pi's environment plus the server's env.
  const server = mcp.mcpServers.conveyor;
  const started = Bun.spawnSync([server.command, ...server.args], { env: { ...process.env, ...(server.env ?? {}) } });
  capture.mcpServer = started.exitCode === 0 ? JSON.parse(text(started.stdout)) : text(started.stderr);
}
let writable = true;
try { await Bun.write(process.cwd() + "/write-marker", "x"); } catch { writable = false; }
capture.workspaceWritable = writable;
await Bun.write(process.env.CAPTURE, JSON.stringify(capture));
console.log(JSON.stringify({ type: "session", version: 3, id: "egress-1", timestamp: "2026-11-13T10:00:00.000Z", cwd: process.cwd() }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(${JSON.stringify(VALID_RESULT)}) }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }));
`;

async function listen(socketPathOrPort: string | number, reply?: string): Promise<net.Server> {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    if (reply) socket.end(reply);
  });
  await new Promise<void>((resolve) => (typeof socketPathOrPort === "string" ? server.listen(socketPathOrPort, resolve) : server.listen(socketPathOrPort, "127.0.0.1", resolve)));
  servers.push(server);
  return server;
}

async function run(options: { sandbox?: "read-only" | "workspace-write"; mcp?: boolean } = {}) {
  const directory = await shortTemporaryDirectory("conveyor-pe-", { socketPath: "artifacts/run-1/net/control.sock", visibleInSandbox: true });
  directories.push(directory);
  const { command } = await installFakePi(path.join(directory, "install"), FAKE_PI);
  const workspace = path.join(directory, "workspace");
  const service = path.join(directory, "service-pi");
  const artifacts = path.join(directory, "artifacts", "run-1");
  await Promise.all([mkdir(workspace), mkdir(service)]);
  const model = await listen(0);
  const hostService = await listen(0, "host-service");
  const mcpSocket = path.join(directory, "mcp.sock");
  if (options.mcp) await listen(mcpSocket, "mcp-ok");
  const capture = path.join(artifacts, "capture.json");
  const port = (server: net.Server) => (server.address() as net.AddressInfo).port;
  const envelope = await runPi({
    command,
    workspace,
    artifactsDirectory: artifacts,
    prompt: "go",
    sandbox: options.sandbox ?? "workspace-write",
    automaticApprovals: false,
    // The run-scoped MCP server stands in for Conveyor's: it reports what it was started with.
    mcp: { command: process.execPath, args: ["-e", PROBE] },
    runner: { type: "pi", command, credentialVariables: [] } as never,
    programVariables: ["EXAMPLE_API_KEY"],
    env: {
      ...defaultRunVariables(),
      CAPTURE: capture, PROBE, PI_CODING_AGENT_DIR: service, EXAMPLE_API_KEY: "key-secret",
      HOST_PORT: String(port(hostService)), ...(options.mcp ? { MCP_PORT: "4310" } : {}),
    },
    egress: {
      httpsHosts: ["registry.fake.test"],
      controlPlaneHosts: ["model.fake.test"],
      ...(options.mcp ? { mcp: { port: 4310, socket: mcpSocket } } : {}),
      resolve: async (host: string) => (host === "other.fake.test" ? ["10.0.0.5"] : ["203.0.113.1"]),
      dial: () => net.connect(port(model), "127.0.0.1"),
    },
  });
  return { envelope, capture: JSON.parse(await readFile(capture, "utf8")), artifacts };
}

