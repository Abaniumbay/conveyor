// Real-runtime checks of a containerized agent run. Each engine is checked on its own and skipped, with the reason
// printed, unless it is usable here (see tests/support/container-engine.ts); nothing here pulls an image. The harness
// is a small `sh` script mounted from the host, standing in for Claude Code.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../../../src/core/paths";
import type { AgentContainer } from "../../../src/isolation/agent-container";
import { mcpSocketPath, serveMcpSocket } from "../../../src/isolation/mcp-socket";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runClaudeCode } from "../../../src/plugins/claude-code/claude-code";
import { CLAUDE_RESULT } from "../../support/fake-container-engine";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../../support/container-engine";
import { startRelayUpstream, throwawayCertificate } from "../../support/relay-upstream";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

setDefaultTimeout(60_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SECRET = "real-oauth-secret";

async function runIn(engine: (typeof REAL_ENGINES)[number], harness: string, options: { mcp?: boolean; relay?: { upstream: string; ca: string } } = {}) {
  const base = await shortTemporaryDirectory("cv-agr-", { visibleInSandbox: true, socketPath: "state/artifacts/run/net/relay.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, artifacts, tools, config] = ["ws", "state/artifacts/run", "tools", "claude-config"].map((name) => path.join(base, name)) as [string, string, string, string];
  await Promise.all([workspace, artifacts, tools, config].map((directory) => mkdir(directory, { recursive: true })));
  const claude = path.join(tools, "claude");
  await writeFile(claude, `#!/bin/sh\ncat > /dev/null\n${harness}\necho '${CLAUDE_RESULT}'\n`);
  await chmod(claude, 0o755);
  const mcpSocket = mcpSocketPath(path.join(base, "state"));
  const calls: string[] = [];
  if (options.mcp) {
    const server = serveMcpSocket({ socket: mcpSocket, handler: async (request) => { calls.push(await request.text()); return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "tool-answer" }] } }); } });
    cleanups.push(() => server.stop());
  }
  const container: AgentContainer = {
    engine, image: { reference: TEST_IMAGE, pull: "missing" }, graceMs: 5_000, stateLocations: [resolveFilesystemPath(path.join(base, "state"))],
  };
  await runClaudeCode({
    command: claude, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
    mcp: { command: claude, args: ["__mcp"] },
    env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_OAUTH_TOKEN: SECRET },
    egress: { httpsHosts: [], ...(options.mcp ? { mcp: { port: 4310, socket: mcpSocket } } : {}), ...(options.relay ? { relay: { ...options.relay, credential: () => SECRET } } : {}) },
    container,
  });
  return { workspace, calls, read: (name: string) => readFile(path.join(workspace, name), "utf8") };
}

for (const engine of REAL_ENGINES) {
  const reason = unusableReason(engine);
  if (reason) console.warn(`SKIPPED real-runtime agent container tests for ${engine}: ${reason}`);
  (reason ? describe.skip : describe)(`a Claude Code run in a real ${engine} container`, () => {
    test("AC-3.3: the harness starts in /workspace and writes the host working folder as the service user; the container is gone afterwards", async () => {
      const w = await runIn(engine, "pwd > /workspace/pwd.txt\necho written > /workspace/out.txt");
      expect((await w.read("pwd.txt")).trim()).toBe("/workspace");
      expect((await stat(path.join(w.workspace, "out.txt"))).uid).toBe(process.getuid!());
      const left = Bun.spawnSync([engine, "ps", "--all", "--filter", "name=conveyor-", "--format", "{{.Names}}"], { stdout: "pipe" });
      expect(left.stdout.toString().trim()).toBe("");
    });

    test("AC-4.3: the harness calls a tool through the forwarded MCP port, and no other loopback port is open", async () => {
      const w = await runIn(engine, `body='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"docs_search"}}'
printf 'POST /internal/mcp HTTP/1.0\\r\\nContent-Type: application/json\\r\\nContent-Length: %s\\r\\n\\r\\n%s' "\${#body}" "$body" | nc 127.0.0.1 4310 > /workspace/mcp-answer
nc -w 2 127.0.0.1 4999 < /dev/null > /dev/null 2>&1; echo $? > /workspace/other-exit`, { mcp: true });
      expect(w.calls.join("")).toContain("docs_search");
      expect(await w.read("mcp-answer")).toContain("tool-answer");
      expect((await w.read("other-exit")).trim()).not.toBe("0");
    });

    test("AC-5.2: the upstream gets the real credential only for the placeholder, and the container never holds it", async () => {
      const certificate = await throwawayCertificate();
      const upstream = await startRelayUpstream(certificate);
      cleanups.push(() => upstream.close());
      const w = await runIn(engine, `post() { printf 'POST /v1/messages HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n%sContent-Length: 2\\r\\n\\r\\n{}' "$1" | nc 127.0.0.1 3140 | head -1; }
post "Authorization: Bearer $CLAUDE_CODE_OAUTH_TOKEN
" > /workspace/good
post "Authorization: Bearer wrong
" > /workspace/wrong
post "" > /workspace/none
cat /proc/[0-9]*/environ /workspace/* 2>/dev/null | grep -c 'real-oauth-secre[t]' > /workspace/leaks || true
env | grep -c 'real-oauth-secre[t]' >> /workspace/leaks || true`, { relay: { upstream: `https://localhost:${upstream.port}`, ca: certificate.cert } });
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
      expect(await w.read("good")).toContain("200");
      expect(await w.read("wrong")).toContain("401");
      expect(await w.read("none")).toContain("401");
      expect((await w.read("leaks")).split("\n").filter(Boolean).every((line) => line.trim() === "0")).toBe(true);
    });
  });
}
