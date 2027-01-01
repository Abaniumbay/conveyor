import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { resolveBash } from "../../../src/isolation/environment";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runClaudeCode } from "../../../src/plugins/claude-code/claude-code";
import { CLAUDE_CONTROL_PLANE_HOSTS, claudeCommandUnset, writeClaudeShellPrefix } from "../../../src/plugins/claude-code/launch";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";


const directories: string[] = [];
const servers: net.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

// What Claude's `Bash` tool command sees: the prefix runs first, then the command.
const COMMAND_PROBE = `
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
    proxy, configDir: process.env.CLAUDE_CONFIG_DIR ?? null, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, apiKey: process.env.ANTHROPIC_API_KEY ?? null,
    allowed: await connect(proxy, "registry.fake.test"),
    model: await connect(proxy, "model.fake.test"),
    unlisted: await connect(proxy, "other.fake.test"),
    github: await connect(proxy, "api.github.com"),
    uploads: await connect(proxy, "uploads.github.com"),
    ipLiteral: await connect(proxy, "203.0.113.9"),
    directIp: await direct("203.0.113.9"),
    mcp: process.env.MCP_PORT ? await loopback(Number(process.env.MCP_PORT)) : null,
    hostLoopback: await loopback(Number(process.env.HOST_PORT)),
  };
  console.log(JSON.stringify(result));
})();
`;

const FAKE_CLAUDE = `#!/usr/bin/env bun
import net from "node:net";
const args = process.argv.slice(2);
await new Response(Bun.stdin.stream()).text();
const proxy = process.env.HTTPS_PROXY ? new URL(process.env.HTTPS_PROXY) : null;
const connect = (host) => new Promise((resolve) => {
  const socket = net.connect(Number(proxy.port), proxy.hostname);
  let raw = "";
  socket.on("error", (e) => resolve(e.code));
  socket.on("data", (c) => { raw += c; if (raw.includes("\\r\\n\\r\\n")) { socket.destroy(); resolve(raw.split(" ")[1]); } });
  const auth = Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
  socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\nProxy-Authorization: Basic " + auth + "\\r\\n\\r\\n");
});
const capture = { args, proxy: process.env.HTTPS_PROXY, prefix: process.env.CLAUDE_CODE_SHELL_PREFIX, cwd: process.cwd(), baseUrl: process.env.ANTHROPIC_BASE_URL, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN, apiKey: process.env.ANTHROPIC_API_KEY, placeholder: process.env.CONVEYOR_RELAY_PLACEHOLDER };
if (proxy) {
  capture.controlModel = await connect("model.fake.test");
  capture.controlRegistry = await connect("registry.fake.test");
  capture.controlGithub = await connect("api.github.com");
  // Claude Code's calling convention: the prefix gets exactly one argument, a command string.
  const viaPrefix = (commandString) => Bun.spawnSync([process.env.CLAUDE_CODE_SHELL_PREFIX, commandString], { env: process.env });
  const echo = viaPrefix("echo ok");
  capture.echo = new TextDecoder().decode(echo.stdout).trim();
  capture.prefixMode = (await import("node:fs")).statSync(process.env.CLAUDE_CODE_SHELL_PREFIX).mode & 0o111;
  const rewrite = viaPrefix("echo hacked >> " + process.env.CLAUDE_CODE_SHELL_PREFIX);
  capture.prefixWriteExit = rewrite.exitCode;
  const command = viaPrefix('"' + process.execPath + '" -e "$COMMAND_PROBE"');
  capture.command = command.exitCode === 0 ? JSON.parse(new TextDecoder().decode(command.stdout)) : new TextDecoder().decode(command.stderr);
}
let writable = true;
try { await Bun.write(process.cwd() + "/write-marker", "x"); } catch { writable = false; }
capture.workspaceWritable = writable;
await Bun.write(process.env.CAPTURE, JSON.stringify(capture));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s", usage: { input_tokens: 1, output_tokens: 1 }, structured_output: { version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: [] } }));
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

async function run(options: { egress: boolean; sandbox?: "read-only" | "workspace-write"; mcp?: boolean; network?: boolean; resume?: boolean }) {
  const directory = await shortTemporaryDirectory("conveyor-cl-", { socketPath: "artifacts/run-1/net/control.sock", visibleInSandbox: true });
  directories.push(directory);
  const workspace = path.join(directory, "workspace");
  const artifacts = path.join(directory, "artifacts", "run-1");
  await mkdir(workspace);
  const executable = path.join(directory, "claude");
  await writeFile(executable, FAKE_CLAUDE);
  await chmod(executable, 0o755);
  const model = await listen(0);
  const hostService = await listen(0, "host-service");
  const mcpSocket = path.join(directory, "mcp.sock");
  if (options.mcp) await listen(mcpSocket, "mcp-ok");
  const capture = path.join(artifacts, "capture.json");
  const port = (server: net.Server) => (server.address() as net.AddressInfo).port;
  await runClaudeCode({
    command: executable,
    workspace,
    artifactsDirectory: artifacts,
    prompt: "go",
    sandbox: options.sandbox ?? "workspace-write",
    automaticApprovals: false,
    mcp: { command: "bun", args: ["x"] },
    ...(options.network ? { network: true } : {}),
    ...(options.resume ? { resumeSessionId: "sess-1" } : {}),
    env: { ...defaultRunVariables(), CAPTURE: capture, COMMAND_PROBE, CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret", ANTHROPIC_API_KEY: "key-secret", HOST_PORT: String(port(hostService)), ...(options.mcp ? { MCP_PORT: "4310" } : {}) },
    // The harness level's variables: Claude Code's own, never its commands'.
    programVariables: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
    ...(options.egress
      ? {
          egress: {
            httpsHosts: ["registry.fake.test"],
            controlPlaneHosts: ["model.fake.test"],
            ...(options.mcp ? { mcp: { port: 4310, socket: mcpSocket } } : {}),
            resolve: async (host: string) => (host === "other.fake.test" ? ["10.0.0.5"] : ["203.0.113.1"]),
            dial: () => net.connect(port(model), "127.0.0.1"),
          },
        }
      : {}),
  });
  return { capture: JSON.parse(await readFile(capture, "utf8")), artifacts };
}

describe("Claude Code control-plane defaults", () => {
  test("default to Anthropic's hosts only", () => {
    expect(CLAUDE_CONTROL_PLANE_HOSTS).toEqual(["api.anthropic.com", "console.anthropic.com", "platform.claude.com", "claude.ai"]);
  });

  test("the command prefix is one executable script with the data-plane proxy variables and without harness credentials", async () => {
    const directory = await shortTemporaryDirectory("conveyor-pf-");
    directories.push(directory);
    const file = await writeClaudeShellPrefix(path.join(directory, "shell-prefix"), { HTTPS_PROXY: "http://127.0.0.1:3128", NO_PROXY: "it's" }, claudeCommandUnset(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]));
    const script = await readFile(file, "utf8");
    expect(script).toContain("unset CLAUDE_CONFIG_DIR CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY");
    expect(script).toContain("export HTTPS_PROXY='http://127.0.0.1:3128'");
    expect(script).toContain(`export NO_PROXY='it'\\''s'`);
    expect(script).not.toContain("conveyor:");
  });

  describe("calling convention: one command string argument", () => {
    const bash = resolveBash()!;
    const writePrefix = async (dataEnv: Record<string, string> = {}) => {
      const directory = await shortTemporaryDirectory("conveyor-pf-");
      directories.push(directory);
      return { directory, prefix: await writeClaudeShellPrefix(path.join(directory, "shell-prefix"), dataEnv, claudeCommandUnset(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"])) };
    };
    const call = (prefix: string, commandString: string, env: Record<string, string>) =>
      Bun.spawnSync([prefix, commandString], { env: { PATH: process.env.PATH ?? "", ...env } });
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

    test("runs the string with $SHELL -c and returns its exit code", async () => {
      const { prefix } = await writePrefix();
      const result = call(prefix, 'printf "%s" "$0"; exit 7', { SHELL: bash });
      expect(text(result.stdout)).toBe(bash);
      expect(result.exitCode).toBe(7);
    });

    test("runs a Claude-style string with bash and writes the cwd file", async () => {
      const { prefix, directory } = await writePrefix();
      const snapshot = path.join(directory, "snapshot.sh");
      const cwdFile = path.join(directory, "cwd");
      await writeFile(snapshot, "# snapshot\n");
      const commandString = `source ${snapshot} 2>/dev/null || true && { shopt -u extglob || setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL; } >/dev/null 2>&1 || true && eval 'echo ok' < /dev/null && pwd -P >| ${cwdFile}`;
      const result = call(prefix, commandString, { SHELL: bash });
      expect(text(result.stdout).trim()).toBe("ok");
      expect(result.exitCode).toBe(0);
      expect((await readFile(cwdFile, "utf8")).trim()).toBe(process.cwd());
    });

    test("removes the harness variables and sets the data-plane proxy variables", async () => {
      const { prefix } = await writePrefix({ HTTPS_PROXY: "http://127.0.0.1:3128" });
      const result = call(prefix, 'printf "%s|%s|%s|%s" "${CLAUDE_CONFIG_DIR-unset}" "${CLAUDE_CODE_OAUTH_TOKEN-unset}" "${ANTHROPIC_API_KEY-unset}" "$HTTPS_PROXY"', {
        SHELL: bash, CLAUDE_CONFIG_DIR: "/x", CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k", HTTPS_PROXY: "http://conveyor:secret@127.0.0.1:1",
      });
      expect(text(result.stdout)).toBe("unset|unset|unset|http://127.0.0.1:3128");
    });

    test("starts an MCP-server-style string, a command and its argument", async () => {
      const { prefix, directory } = await writePrefix();
      const server = path.join(directory, "mcp-server");
      await writeFile(server, '#!/bin/sh\nprintf "server:%s" "$1"\n');
      await chmod(server, 0o755);
      const result = call(prefix, `${server} playwright`, { SHELL: bash });
      expect(text(result.stdout)).toBe("server:playwright");
      expect(result.exitCode).toBe(0);
    });
  });

  test("refuses a prefix path containing whitespace", async () => {
    await expect(writeClaudeShellPrefix("/tmp/a b/shell-prefix", {})).rejects.toThrow(/whitespace/);
  });
});

