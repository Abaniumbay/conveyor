import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";

import { probeMcpServer, probeMcpServers } from "../../src/isolation/mcp-probe";
import { bwrapUnavailableReason } from "../support/bwrap";
import { advance, until } from "../support/wait";

const directories: string[] = [];
afterEach(() => { jest.useRealTimers(); });
afterAll(async () => { await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

async function script(source: string): Promise<{ command: string; args: string[]; env: Record<string, string> }> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-"));
  directories.push(directory);
  const file = path.join(directory, "server.js");
  await writeFile(file, source);
  return { command: process.execPath, args: [file], env: {} };
}

const answering = `
process.stdin.on("data", (chunk) => {
  for (const line of String(chunk).split("\\n").filter(Boolean)) {
    const { id, method } = JSON.parse(line);
    if (method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }) + "\\n");
  }
});
`;

describe("probeMcpServer", () => {
  test("a server that exits at once is reported with its exit status and stderr tail", async () => {
    const server = await script(`console.error("boom: cannot open project"); process.exit(3);`);
    const result = await probeMcpServer(server, { cwd: tmpdir() });
    expect(result).toMatchObject({ ok: false, reason: "exited" });
    expect(result.ok ? "" : result.detail).toContain("status 3");
    expect(result.ok ? "" : result.detail).toContain("boom: cannot open project");
  });

  test("a server that never answers initialize is reported as not answering within its startup timeout", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-"));
    directories.push(directory);
    const ready = path.join(directory, "ready");
    // The server says it runs and then holds: it never answers and never ends before the probe stops it.
    const server = await script(`require("fs").writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1000);`);
    jest.useFakeTimers();
    const probing = probeMcpServer({ ...server, startupTimeoutSec: 0.3 }, { cwd: tmpdir() });
    let result: Awaited<typeof probing> | undefined;
    void probing.then((found) => { result = found; });
    // Running and held: the startup timeout has not been reached on the test's clock, so there is no result yet.
    await until(() => existsSync(ready));
    await advance(299);
    expect(result).toBeUndefined();
    await advance(1);
    expect(await probing).toEqual({ ok: false, reason: "timeout", detail: "did not answer initialize within 0.3s" });
  });

  test("a server that answers initialize passes", async () => {
    expect(await probeMcpServer(await script(answering), { cwd: tmpdir() })).toEqual({ ok: true });
  });

  test("a command that cannot be started is reported", async () => {
    const result = await probeMcpServer({ command: "/nonexistent/mcp-server", args: [], env: {} }, { cwd: tmpdir() });
    expect(result).toMatchObject({ ok: false, reason: "spawn" });
  });

  test("probeMcpServers returns only the failed servers, by name", async () => {
    const failures = await probeMcpServers(
      { good: await script(answering), bad: await script(`console.error("nope"); process.exit(1);`) },
      { cwd: tmpdir() },
    );
    expect(failures.map((f) => f.server)).toEqual(["bad"]);
    expect(failures[0]!.detail).toContain("nope");
  });
});

describe("probeMcpServer deadline", () => {
  test("a server that closes its output but keeps running is reported at the startup timeout", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-"));
    directories.push(directory);
    const [ready, release] = [path.join(directory, "ready"), path.join(directory, "release")];
    // It closes its output, says so, and keeps running until the test lets it go (or the probe stops it).
    const held = `exec 1>&-; : > ${ready}; while [ ! -e ${release} ]; do sleep 0.05; done`;
    jest.useFakeTimers();
    const probing = probeMcpServer({ command: "/bin/sh", args: ["-c", held], env: {}, startupTimeoutSec: 0.3 }, { cwd: tmpdir() });
    let result: Awaited<typeof probing> | undefined;
    void probing.then((found) => { result = found; });
    try {
      await until(() => existsSync(ready));
      await advance(299);
      expect(result).toBeUndefined();
      await advance(1);
      expect(await probing).toMatchObject({ ok: false, reason: "timeout" });
    } finally {
      await writeFile(release, "");
    }
  });
});

const unavailable = bwrapUnavailableReason();
describe.skipIf(unavailable !== null)("probeAgentMcpServers in the agent sandbox", () => {
  test("a server runs inside the sandbox and is told apart from one that fails", async () => {
    const { probeAgentMcpServers } = await import("../../src/isolation/mcp-probe");
    const workspace = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-ws-"));
    directories.push(workspace);
    const inline = (code: string) => ({ command: process.execPath, args: ["-e", code], env: {} });
    const failures = await probeAgentMcpServers(
      { good: inline(answering), bad: inline(`console.error("sandboxed boom"); process.exit(2);`) },
      { workspace },
    );
    expect(failures.map((f) => f.server)).toEqual(["bad"]);
    expect(failures[0]!.detail).toContain("sandboxed boom");
  });
  test("a server under a toolchain directory answers only when that directory is mounted", async () => {
    const { probeAgentMcpServers } = await import("../../src/isolation/mcp-probe");
    const workspace = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-ws-"));
    const tools = await mkdtemp(path.join(os.homedir(), ".conveyor-mcp-tools-"));
    directories.push(workspace, tools);
    await writeFile(path.join(tools, "server.js"), answering);
    const server = { command: process.execPath, args: [path.join(tools, "server.js")], env: {}, startupTimeoutSec: 5 };
    expect(await probeAgentMcpServers({ s: server }, { workspace })).toHaveLength(1);
    expect(await probeAgentMcpServers({ s: server }, { workspace, toolchainPaths: [tools] })).toEqual([]);
  });

  test("a read-only run cannot write to the workspace, a writable one can", async () => {
    const { probeAgentMcpServers } = await import("../../src/isolation/mcp-probe");
    const workspace = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-ws-"));
    directories.push(workspace);
    const writer = { command: process.execPath, args: ["-e", `require("fs").writeFileSync(process.argv[1], "x"); ` + answering.replace(/\n/g, " ").trim(), path.join(workspace, "out")], env: {}, startupTimeoutSec: 5 };
    expect(await probeAgentMcpServers({ s: writer }, { workspace, readOnly: true })).toHaveLength(1);
    expect(await probeAgentMcpServers({ s: writer }, { workspace })).toEqual([]);
  });

  test("a writable root is writable, and the agent's env reaches the server", async () => {
    const { probeAgentMcpServers } = await import("../../src/isolation/mcp-probe");
    const workspace = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-ws-"));
    const cache = await mkdtemp(path.join(os.homedir(), ".conveyor-mcp-cache-"));
    directories.push(workspace, cache);
    const code = `require("fs").writeFileSync(process.argv[1] + "/" + process.env.PROBE_MARK, "x"); ` + answering.replace(/\n/g, " ").trim();
    const server = { command: process.execPath, args: ["-e", code, cache], env: {}, startupTimeoutSec: 5 };
    expect(await probeAgentMcpServers({ s: server }, { workspace })).toHaveLength(1);
    expect(await probeAgentMcpServers({ s: server }, { workspace, writableRoots: [cache], env: { PROBE_MARK: "seen" } })).toEqual([]);
    expect(await Bun.file(path.join(cache, "seen")).exists()).toBe(true);
  });
});
