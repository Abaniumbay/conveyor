// Starts an agent's MCP server once and asks it to `initialize`, the way the agent's harness would.
// Codex and Claude Code start these servers themselves and carry on without one that fails, so this
// probe is how Conveyor learns which server failed and why.

import { writableFoldersOption } from "./writable-folders";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolvePathEnvironment } from "../core/paths";
import { resolveContainerCommand, type AgentContainer } from "./agent-container";
import { startRunNetwork, type EgressInput } from "./run-network";

export interface McpServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  startupTimeoutSec?: number | undefined;
}

export type McpProbeResult =
  | { ok: true }
  | { ok: false; reason: "exited" | "timeout" | "spawn" | "protocol"; detail: string };

/** Codex's own default when a server declares no startup timeout. */
export const DEFAULT_MCP_STARTUP_TIMEOUT_SEC = 10;

const STDERR_TAIL_CHARS = 1_000;

/** Wraps the server command (for example in the run's container) before it is spawned. */
export type McpLaunchWrapper = (argv: string[], env: Record<string, string>) => { argv: string[]; env: Record<string, string> };

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > STDERR_TAIL_CHARS ? `…${trimmed.slice(-STDERR_TAIL_CHARS)}` : trimmed;
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "conveyor-probe", version: "1" } },
});

/** True when the line is the JSON-RPC response to our initialize request. */
function answersInitialize(line: string): boolean {
  try {
    const message = JSON.parse(line) as { id?: unknown; result?: unknown };
    return message.id === 1 && message.result !== undefined;
  } catch {
    return false;
  }
}

/** Spawns the server and starts reading its output; `answered` settles when it replies to initialize or closes. */
function startServer(argv: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(child.stderr as ReadableStream<Uint8Array>).text().catch(() => "");
  const answered = (async (): Promise<"answered" | "closed"> => {
    try {
      (child.stdin as import("bun").FileSink).write(`${INITIALIZE}\n`);
      await (child.stdin as import("bun").FileSink).flush();
    } catch {
      // The server already exited; its exit is reported below.
    }
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
      if (done) return "closed";
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (lines.some(answersInitialize)) return "answered";
    }
  })();
  return { child, stderr, answered };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function exitedResult(exited: number, text: string): McpProbeResult {
  const shown = tail(text);
  return { ok: false, reason: "exited", detail: `exited with status ${exited} before answering initialize${shown ? `: ${shown}` : ""}` };
}

function kill(run: ReturnType<typeof startServer>): void {
  try { run.child.kill("SIGKILL"); } catch { /* already gone */ }
}

type Attempt = { result: McpProbeResult } | { exited: number; text: string };

/** Waits for one started server to answer, time out, or exit; an exit hands back its status and stderr. */
async function awaitAttempt(run: ReturnType<typeof startServer>, timeout: Promise<"timeout">, timeoutSec: number): Promise<Attempt> {
  const outcome = await Promise.race([run.answered, timeout]);
  if (outcome === "answered") return { result: { ok: true } };
  if (outcome === "timeout") return { result: { ok: false, reason: "timeout", detail: `did not answer initialize within ${timeoutSec}s` } };
  // The server closed its output but may still be running: both waits stay inside the startup deadline.
  const exited = await Promise.race([run.child.exited, timeout]);
  if (exited === "timeout") {
    return { result: { ok: false, reason: "timeout", detail: `closed its output but did not exit or answer initialize within ${timeoutSec}s` } };
  }
  const text = await Promise.race([run.stderr, new Promise<string>((resolve) => setTimeout(() => resolve(""), 1_000))]);
  return { exited, text };
}

/** Starts the server, sends `initialize`, and reports whether it answered before its startup timeout. */
export async function probeMcpServer(
  server: McpServerSpec,
  options: { cwd: string; env?: Record<string, string>; wrap?: McpLaunchWrapper } = { cwd: "." },
): Promise<McpProbeResult> {
  const env = resolvePathEnvironment({ ...(options.env ?? {}), ...server.env });
  let launch: { argv: string[]; env: Record<string, string> };
  try {
    launch = options.wrap ? options.wrap([server.command, ...server.args], env) : { argv: [server.command, ...server.args], env };
  } catch (error) {
    return { ok: false, reason: "spawn", detail: messageOf(error) };
  }
  const timeoutSec = server.startupTimeoutSec ?? DEFAULT_MCP_STARTUP_TIMEOUT_SEC;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutSec * 1_000); });
  let run: ReturnType<typeof startServer> | undefined;
  try {
    try {
      run = startServer(launch.argv, options.cwd, launch.env);
    } catch (error) {
      return { ok: false, reason: "spawn", detail: messageOf(error) };
    }
    const attempt = await awaitAttempt(run, timeout, timeoutSec);
    return "result" in attempt ? attempt.result : exitedResult(attempt.exited, attempt.text);
  } finally {
    if (timer) clearTimeout(timer);
    if (run) {
      kill(run);
      await run.child.exited.catch(() => undefined);
    }
  }
}

export interface McpFailure {
  server: string;
  detail: string;
}

/** Probes every server once and returns the ones that failed, in configuration order. */
export async function probeMcpServers(
  servers: Record<string, McpServerSpec>,
  options: { cwd: string; env?: Record<string, string>; wrap?: McpLaunchWrapper },
): Promise<McpFailure[]> {
  const results = await Promise.all(Object.entries(servers).map(async ([server, spec]) => ({ server, result: await probeMcpServer(spec, options) })));
  return results.flatMap(({ server, result }) => (result.ok ? [] : [{ server, detail: result.detail }]));
}

/** What the agent's own run mounts and sets, so the probe starts a server in the same container. */
export interface AgentMcpProbeOptions {
  /** The run's worktree (doctor passes a scratch directory); `{workspace}` in server arguments is replaced by it. */
  workspace: string;
  /** The container the run starts in: its engine, OCI runtime, image and the service state no mount may expose. */
  container: AgentContainer;
  /** The agent's configured environment. */
  env?: Record<string, string> | undefined;
  /** The agent's writable roots (package caches, state directories). */
  writableRoots?: readonly string[] | undefined;
  /** The repository's read-only toolchain directories. */
  toolchainPaths?: readonly string[] | undefined;
  /** Folders of the worktree the servers may write although it is read-only. */
  writableFolders?: readonly string[] | undefined;
  /** The repository's egress policy; without it the run has no route out, as in a run without `agentEgress`. */
  egress?: EgressInput | undefined;
  /** Whether the agent may write to its workspace. */
  readOnly?: boolean | undefined;
}

/**
 * Probes an agent's servers in the container the agent itself runs in: each server in a container of the run's image,
 * in a run network of its own with the run's mounts and network policy. Nothing starts on the host; a server that cannot
 * be started there is a failure of that server.
 */
export async function probeAgentMcpServers(
  servers: Record<string, McpServerSpec>,
  options: AgentMcpProbeOptions,
): Promise<McpFailure[]> {
  if (Object.keys(servers).length === 0) return [];
  const scratchRoot = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-probe-"));
  try {
    const home = path.join(scratchRoot, "home");
    const scratch = path.join(scratchRoot, "scratch");
    await Promise.all([mkdir(home), mkdir(scratch)]);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: scratch, ...(options.env ?? {}) };
    async function probeInContainer(name: string, server: McpServerSpec, index: number): Promise<McpFailure | undefined> {
      const directory = path.join(scratchRoot, `net-${index}`);
      let network: Awaited<ReturnType<typeof startRunNetwork>> | undefined;
      try {
        await mkdir(directory);
        network = await startRunNetwork({
          directory,
          policy: { httpsHosts: [], ...options.egress, controlPlaneHosts: options.egress?.controlPlaneHosts ?? [] },
          container: options.container,
        });
        const running = network;
        const wrap: McpLaunchWrapper = (argv, serverEnv) => {
          const merged = { ...env, ...serverEnv };
          const filesystem = {
            command: argv[0]!,
            env: merged,
            workspace: options.workspace,
            artifacts: scratchRoot,
            home,
            scratch,
            writable: options.readOnly ? [] : [options.workspace, ...(options.writableRoots ?? [])],
            runtime: [argv[0]!],
            ...(options.toolchainPaths?.length ? { toolchain: options.toolchainPaths } : {}), ...writableFoldersOption(options.writableFolders),
          };
          const launch = running.wrap(merged, () => argv, filesystem);
          return { argv: launch.argv, env: launch.env };
        };
        const resolved: McpServerSpec = {
          ...server,
          command: resolveContainerCommand(server.command, `MCP server ${name}`, options.container.stateLocations),
          args: server.args.map((arg) => arg.replaceAll("{workspace}", options.workspace)),
        };
        const result = await probeMcpServer(resolved, { cwd: scratchRoot, wrap });
        return result.ok ? undefined : { server: name, detail: result.detail };
      } catch (error) {
        return { server: name, detail: messageOf(error) };
      } finally {
        await network?.close().catch(() => undefined);
      }
    }

    const failures: McpFailure[] = [];
    // One server at a time: each has its own run network, so the container the engine started is the one that is removed.
    for (const [index, [name, server]] of Object.entries(servers).entries()) {
      const failure = await probeInContainer(name, server, index);
      if (failure) failures.push(failure);
    }
    return failures;
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
}
