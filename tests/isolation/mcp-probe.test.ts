import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { probeAgentMcpServers, probeMcpServer, probeMcpServers } from "../../src/isolation/mcp-probe";
import type { AgentContainer } from "../../src/isolation/agent-container";
import { resolveFilesystemPath } from "../../src/core/paths";
import { ENGINES, fakeEngines, forwardsOf, IMAGE, mountsOf, valueOf } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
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

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The fake engines, answering initialize for every server but the one whose arguments name `bad`. */
async function engines() {
  const fake = await fakeEngines(cleanups);
  // The probe's run network keeps its sockets under the temporary directory, whose path must be short.
  const before = process.env.TMPDIR;
  process.env.TMPDIR = "/tmp";
  cleanups.push(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
  await fake.flag("stdin-line");
  await fake.behave(`case "$*" in *bad-server*) echo "sandboxed boom" >&2; status=2 ;; *) echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;; esac`);
  return fake;
}

async function world() {
  const root = await shortTemporaryDirectory("cv-mcp-", { visibleInSandbox: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const [workspace, tools, cache] = [path.join(root, "ws"), path.join(root, "tools"), path.join(root, "cache")];
  await Promise.all([workspace, tools, cache].map((directory) => mkdir(directory)));
  return { workspace, tools, cache };
}

const server = (...args: string[]) => ({ command: process.execPath, args, env: {}, startupTimeoutSec: 5 });
const containerFor = (engine: "docker" | "podman"): AgentContainer => ({
  engine, ...(engine === "podman" ? { ociRuntime: "crun" } : {}), image: { reference: IMAGE, pull: "missing" }, graceMs: 30_000, readyTimeoutMs: 30_000, stateLocations: [],
});

describe.each(ENGINES)("probeAgentMcpServers in the run's container (%s)", (engine) => {
  test("AC-2.1: each server starts in a container of the run's image, and a failing one is told apart", async () => {
    const fake = await engines();
    const { workspace } = await world();
    const failures = await probeAgentMcpServers({ good: server("good-server"), bad: server("bad-server") }, { workspace, container: containerFor(engine) });
    expect(failures.map((failure) => failure.server)).toEqual(["bad"]);
    expect(failures[0]!.detail).toContain("sandboxed boom");
    const runs = await fake.runs();
    expect(runs).toHaveLength(2);
    for (const argv of runs) {
      expect(argv).toContain(IMAGE);
      expect(valueOf(argv, "--network")).toMatch(/^container:/);
    }
    const calls = await fake.calls();
    expect(await fake.holders()).toHaveLength(2);
    if (engine === "podman") expect(calls.some((call) => call.startsWith("podman --runtime crun "))).toBe(true);
    expect(fake.containers()).toEqual([]);
  });

  test("AC-2.1: the run's mounts reach the probe: a read-only workspace, toolchain directories and writable roots", async () => {
    const fake = await engines();
    const { workspace, tools, cache } = await world();
    await probeAgentMcpServers({ s: server("good-server", "{workspace}") }, { workspace, container: containerFor(engine), readOnly: true, toolchainPaths: [tools], writableRoots: [cache] });
    await probeAgentMcpServers({ s: server("good-server") }, { workspace, container: containerFor(engine), writableRoots: [cache] });
    const [readOnly, writable] = (await fake.runs()).map(mountsOf);
    const real = (target: string) => resolveFilesystemPath(target);
    expect(readOnly!.find((mount) => mount.source === real(workspace))?.readOnly).toBe(true);
    expect(readOnly!.find((mount) => mount.source === real(tools))?.readOnly).toBe(true);
    expect(writable!.find((mount) => mount.source === real(workspace))?.readOnly).toBe(false);
    expect(writable!.find((mount) => mount.source === real(cache))?.readOnly).toBe(false);
  });

  test("AC-2.1: the run's network policy decides the route out: each probe has its own run network, with the policy's forwards", async () => {
    const fake = await engines();
    const { workspace } = await world();
    await probeAgentMcpServers({ a: server("good-server"), b: server("good-server") }, { workspace, container: containerFor(engine), egress: { httpsHosts: ["example.com"], controlPlaneHosts: [] } });
    const holders = await fake.holders();
    expect(holders).toHaveLength(2);
    for (const holder of holders) expect(forwardsOf(holder).map((forward) => forward.port)).toContain(3128);
    const [first, second] = await fake.runs();
    expect(valueOf(first!, "--network")).not.toBe(valueOf(second!, "--network"));
  });

  test("AC-2.1: a command the container cannot be given is a failure of its server, and nothing starts", async () => {
    const fake = await engines();
    const { workspace } = await world();
    const failures = await probeAgentMcpServers({ gone: { command: "/nonexistent/mcp-server", args: [], env: {} } }, { workspace, container: containerFor(engine) });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.detail).toContain("cannot be made available in the container");
    expect(await fake.runs()).toEqual([]);
  });

  test.each([["fail-run-once", "cannot start"], ["fail-network", "network setup refused"]])("AC-2.2: a container that fails with %s is a failure of its server with the engine's message, and nothing is left", async (flag, message) => {
    const fake = await engines();
    await fake.flag(flag);
    const { workspace } = await world();
    const failures = await probeAgentMcpServers({ docs: server("good-server") }, { workspace, container: containerFor(engine) });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.server).toBe("docs");
    expect(failures[0]!.detail).toContain(message);
    expect(fake.containers()).toEqual([]);
  });
});
