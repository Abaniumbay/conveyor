// Claude Code as an agent runner: `claude -p --output-format stream-json` with the scoped Conveyor
// MCP server, structured output validated against the producer result schema, and session resume.
//
// The process runs inside the shared empty-root filesystem mount plan. A workspace-write agent
// gets writable mounts for its worktree, Git metadata and configured roots; Claude's permission
// layer is a second lock: a read-only agent gets read tools, Bash and its MCP tools, while a
// workspace-write agent also gets Edit and Write in acceptEdits mode.

import { writableFoldersOption } from "../../isolation/writable-folders";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath, resolvePathEnvironment } from "../../core/paths";
import { localBackend } from "../../execution/local";
import { superviseProcess, type SupervisedExit } from "../../execution/supervise";
import { processLimitCause } from "../../execution/process-limit";
import type { PreparedExecution } from "../../execution/types";
import { assertContainerStarted } from "../../isolation/agent-container";
import { prepareAgentEnvironment } from "../../isolation/environment";
import { CLAUDE_CREDENTIAL_FILE, claudeCommandUnset, claudeCredentials, claudeJob } from "./launch";
import type { AgentFilesystemOptions } from "../../isolation/agent-filesystem";
import { acquireScratch, assertNoHostTmpWritableRoots } from "../../isolation/scratch";
import { log } from "../../log/logger";
import { EMPTY_USAGE, UNAVAILABLE_COST, producerResultSchema, type Artifact, type RunEnvelope, stopExplanationField } from "../../runner/result";
import type { HarnessRunInput } from "../../harness/types";
import { sandboxSetupError } from "../../runner/sandbox-failure";
import { OUTPUT_SCHEMAS } from "../../runner/output-schemas";
import { claudeCodeProfile } from "./profile";
import type { RefreshOptions } from "./login-refresh";
import { lendSession, returnSessions } from "../../harness/sessions";
import { claudeConfigDirectory, claudeSession } from "./sessions";

export interface ClaudeCodeRunInput extends HarnessRunInput {
  /** Continue this session with `--resume` instead of starting a new one. */
  resumeSessionId?: string;
  /** Test seam: where and with which trust anchor the `claude login` credential is refreshed (default Anthropic's). */
  loginRefresh?: RefreshOptions;
  /** An Operator run: its final message is the free-text report, not a producer result. */
  report?: boolean;
  /** An Operator run with only a fresh scratch filesystem in place of its workspace. */
  confined?: boolean;
}

export type ClaudeCodeErrorKind = "usage-limit" | "login" | "sandbox" | "process" | "protocol" | "invalid-result" | "timeout" | "interrupted";

export class ClaudeCodeRunnerError extends Error {
  override readonly name = "ClaudeCodeRunnerError";
  /** A non-fatal teardown failure that occurred after the Claude Code process stopped. */
  cleanupError?: string;
  /** The session that produced an invalid result, so the same session can be asked to correct it. */
  sessionId?: string;
  /** What the run used before it failed: the final event's counts, or the message sums with an incomplete output count. */
  usage?: RunEnvelope["usage"];
  /** The cost the final event reported, when the run had one. */
  cost?: RunEnvelope["cost"];

  constructor(
    message: string,
    readonly kind: ClaudeCodeErrorKind,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(message);
  }
}

/** Keeps the primary run failure intact while exposing a secondary teardown failure. */
function withCleanupError<T>(error: T, cleanupError: string | undefined): T {
  if (!cleanupError || !error || (typeof error !== "object" && typeof error !== "function")) return error;
  try {
    Object.assign(error as object, { cleanupError });
  } catch {
    // A frozen third-party error still has its cleanup failure recorded in the service log.
  }
  return error;
}

interface ClaudeEvent {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  message?: { id?: string; content?: unknown; usage?: ClaudeUsage };
  usage?: ClaudeUsage;
  /** Set on the messages of a subagent: the tool call of the parent that started it. */
  parent_tool_use_id?: string | null;
  total_cost_usd?: number;
}

interface ClaudeUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}

/** Sums usage over a run's `assistant` messages, each message id once. State lives in the instance, one per run. */
class MessageUsage {
  seen = false;
  private readonly counted = new Set<string>();
  private input = 0;
  private cached = 0;
  private output = 0;
  private subagent = 0;

  add(event: ClaudeEvent): void {
    const id = event.message?.id;
    const reported = event.message?.usage;
    if (event.type !== "assistant" || !id || !reported || this.counted.has(id)) return;
    this.counted.add(id);
    const cacheRead = reported.cache_read_input_tokens ?? 0;
    this.seen = true;
    this.cached += cacheRead;
    this.input += (reported.input_tokens ?? 0) + (reported.cache_creation_input_tokens ?? 0) + cacheRead;
    this.output += reported.output_tokens ?? 0;
    if (event.parent_tool_use_id) this.subagent += reported.output_tokens ?? 0;
  }

  /** Output of subagent messages: the final event's count covers the main thread only. */
  subagentOutput(): number {
    return this.subagent;
  }

  totals(): { inputTokens: number; cachedTokens: number; outputTokens: number } {
    return { inputTokens: this.input, cachedTokens: this.cached, outputTokens: this.output };
  }
}

/** Claude Code's own words when its login session ended and could not be renewed. */
const LOGIN_FAILURE_PATTERN = /OAuth session expired and could not be refreshed/i;
const USAGE_LIMIT_PATTERN = /usage limit|rate limit|limit reached|too many requests|\b429\b|quota|overloaded/i;
/** The built-in tools a read-only agent gets; edits and writes are not among them. */
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "Bash"];
/** File tools for a workspace-write agent. Never pre-allowed: acceptEdits scopes them to the worktree. */
const EDIT_TOOLS = ["Edit", "Write"];
const WEB_TOOLS = ["WebFetch", "WebSearch"];
/** Remembers Bash tool calls and returns the sandbox setup error of a failed Bash tool result, if any. */
function bashSandboxError(event: ClaudeEvent, bashToolUses: Set<string>): string | null {
  const content = event.message?.content;
  if (!Array.isArray(content)) return null;
  let found: string | null = null;
  for (const block of content as Array<Record<string, unknown>>) {
    if (event.type === "assistant" && block.type === "tool_use" && block.name === "Bash" && typeof block.id === "string") {
      bashToolUses.add(block.id);
    }
    if (event.type === "user" && block.type === "tool_result" && block.is_error === true && bashToolUses.has(String(block.tool_use_id))) {
      const body = Array.isArray(block.content)
        ? (block.content as Array<{ text?: unknown }>).map((part) => (typeof part.text === "string" ? part.text : "")).join("\n")
        : block.content;
      found ??= sandboxSetupError(body);
    }
  }
  return found;
}

async function consumeJsonLines(stream: ReadableStream<Uint8Array>, onEvent: (event: ClaudeEvent) => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let raw = "";
  let invalidLine: string | null = null;
  const consume = (line: string): void => {
    if (line.trim().length === 0) return;
    try {
      onEvent(JSON.parse(line) as ClaudeEvent);
    } catch {
      invalidLine ??= line;
    }
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    raw += chunk;
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) consume(line);
  }
  const tail = buffer + decoder.decode();
  raw += tail;
  consume(tail);
  return { raw, invalidLine };
}

/** The result schema as Claude Code accepts it: it rejects the `$schema` meta-schema reference. */
export function claudeSchema(raw: string): string {
  const { $schema: _metaSchema, ...schema } = JSON.parse(raw) as Record<string, unknown>;
  return JSON.stringify(schema);
}

/** The MCP servers of one run (the Conveyor server and the configured ones) and the tool names that allow them. */
function mcpServersOf(input: ClaudeCodeRunInput): { servers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>; serverTools: string[] } {
  const servers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> = {
    conveyor: { command: input.mcp.command, args: input.mcp.args },
  };
  const serverTools: string[] = [];
  for (const [name, server] of Object.entries(input.mcpServers ?? {})) {
    servers[name] = { command: server.command, args: server.args, ...(Object.keys(server.env).length > 0 ? { env: resolvePathEnvironment(server.env) } : {}) };
    serverTools.push(...(server.enabledTools ? server.enabledTools.map((tool) => `mcp__${name}__${tool}`) : [`mcp__${name}`]));
  }
  return { servers, serverTools };
}

/** The `--mcp-config` document of one run, which carries the servers' environment values. */
export function claudeMcpConfiguration(input: ClaudeCodeRunInput): string {
  return JSON.stringify({ mcpServers: mcpServersOf(input).servers });
}

/**
 * The private Claude Code configuration of a container run, inside its private home: a copy of the records
 * of the session it resumes, and of no other, and the MCP configuration, a private file because its server environment
 * values must not appear in the engine's arguments.
 */
async function privateContainerConfig(home: string, serviceConfigDir: string, input: ClaudeCodeRunInput): Promise<{ directory: string; sessions: string; mcpConfiguration: string; returnSessions(): Promise<void> }> {
  const directory = path.join(home, ".claude-run");
  const [stored, sessions] = [path.join(serviceConfigDir, "projects"), path.join(directory, "projects")];
  const belongs = claudeSession(input.resumeSessionId);
  await lendSession(stored, sessions, belongs);
  const mcpConfiguration = path.join(directory, "mcp-config.json");
  await writeFile(mcpConfiguration, claudeMcpConfiguration(input), { mode: 0o600 });
  return { directory, sessions, mcpConfiguration, returnSessions: () => returnSessions(home, path.relative(home, sessions), stored, belongs) };
}

/** The `claude` arguments for one run; `mcpConfigFile` names a file holding the `--mcp-config` document instead of passing it inline. */
export function claudeArguments(input: ClaudeCodeRunInput, schema: string, mcpConfigFile?: string): string[] {
  const writes = input.sandbox === "workspace-write";
  const web = input.network ? WEB_TOOLS : [];
  const fileTools = input.shell === false ? READ_ONLY_TOOLS.filter((tool) => tool !== "Bash") : READ_ONLY_TOOLS;
  const { servers, serverTools } = mcpServersOf(input);
  // Opt-in subagents get the run's own tools, sandbox and MCP servers: the Agent tool is the only addition.
  const subagents = input.config?.subagents === true ? ["Agent"] : [];
  const args = [
    "-p", "--output-format", "stream-json", "--verbose",
    // No user, project or local settings: no personal hooks, plugins or permission rules leak in.
    "--setting-sources", "",
    "--strict-mcp-config",
    "--mcp-config", mcpConfigFile ?? JSON.stringify({ mcpServers: servers }),
    "--tools", [...fileTools, ...(writes ? EDIT_TOOLS : []), ...web, ...subagents].join(","),
    "--allowedTools", [...fileTools, ...web, ...subagents, "mcp__conveyor", ...serverTools].join(","),
    // acceptEdits accepts edits inside the working directory only; anything else would need a prompt, so it is refused.
    "--permission-mode", writes ? "acceptEdits" : "dontAsk",
    ...(input.report ? [] : ["--json-schema", schema]),
  ];
  if (input.model) args.push("--model", input.model);
  // Claude Code has no "ultra"; the strongest it offers is "max".
  if (input.effort) args.push("--effort", input.effort === "ultra" ? "max" : input.effort);
  if (input.resumeSessionId) args.push("--resume", input.resumeSessionId);
  return args;
}

function isInside(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Moves declared files out of private home so teardown cannot leave dangling artifact references. */
export async function preserveClaudeCodeHomeArtifacts(artifactsDirectory: string, home: string, declared: Artifact[]): Promise<Artifact[]> {
  if (declared.length === 0) return declared;
  const artifacts = resolveFilesystemPath(artifactsDirectory);
  const privateHome = resolveFilesystemPath(home);
  if (!isInside(artifacts, privateHome)) {
    throw new Error(`private home ${privateHome} is outside run artifacts ${artifacts}`);
  }
  const moved = new Map<string, string>();
  const preserved: Artifact[] = [];
  for (const [index, artifact] of declared.entries()) {
    if (!existsSync(artifact.path)) {
      preserved.push(artifact);
      continue;
    }
    const source = resolveFilesystemPath(artifact.path);
    if (!isInside(privateHome, source)) {
      preserved.push(artifact);
      continue;
    }
    let destination = moved.get(source);
    if (!destination) {
      destination = path.join(artifacts, "declared", `${index}-${path.basename(source)}`);
      await mkdir(path.dirname(destination), { recursive: true });
      await rename(source, destination);
      moved.set(source, destination);
    }
    preserved.push({ ...artifact, path: destination });
  }
  return preserved;
}

/** Removes a finished run's resolved private home, never a sibling artifact or an escaped link target. */
export async function clearClaudeCodeHome(artifactsDirectory: string, home: string): Promise<void> {
  const artifacts = resolveFilesystemPath(artifactsDirectory);
  const privateHome = resolveFilesystemPath(home);
  if (!isInside(artifacts, privateHome)) {
    throw new Error(`private home ${privateHome} is outside run artifacts ${artifacts}`);
  }
  await rm(privateHome, { recursive: true, force: true });
}

/** The directory the run works in: its own scratch for a confined Operator run, else the given workspace. */
/** The relay's settings for a run: the run's own, with the runner's `apiUrl`, when it names one, as where model requests go. */
function relaySettings(input: ClaudeCodeRunInput) {
  const apiUrl = input.runner?.apiUrl;
  return { ...input.egress?.relay, ...(typeof apiUrl === "string" ? { upstream: apiUrl } : {}) };
}

function runWorkspace(input: ClaudeCodeRunInput, scratch: string): string {
  return input.confined ? scratch : resolveFilesystemPath(input.workspace);
}

function withCleanup(cleanupError: string | undefined): { cleanupError?: string } {
  return cleanupError ? { cleanupError } : {};
}

/**
 * The run's token usage: input counts everything sent, as Codex reports it; cached is the part served from the prompt cache.
 * Input and cached come from the message sums; output comes from the final event, whose count covers the whole run.
 * Without a final event the output is the message sum, marked incomplete.
 */
function runUsage(final: ClaudeEvent | null, messageUsage: MessageUsage): RunEnvelope["usage"] {
  const usage: RunEnvelope["usage"] = { ...EMPTY_USAGE, outputExact: final !== null };
  const reported = final?.usage ?? {};
  usage.cachedTokens = reported.cache_read_input_tokens ?? 0;
  usage.inputTokens = (reported.input_tokens ?? 0) + (reported.cache_creation_input_tokens ?? 0) + usage.cachedTokens;
  usage.outputTokens = (reported.output_tokens ?? 0) + (final === null ? 0 : messageUsage.subagentOutput());
  if (messageUsage.seen) {
    const { outputTokens, ...sums } = messageUsage.totals();
    Object.assign(usage, sums);
    if (final === null) usage.outputTokens = outputTokens;
  }
  return usage;
}

/** The cost Claude Code reported for the run; without one the price is unknown. */
function runCost(final: ClaudeEvent | null): RunEnvelope["cost"] {
  const amount = final?.total_cost_usd;
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0
    ? { amount, currency: "USD", source: "reported" }
    : { ...UNAVAILABLE_COST };
}

/** An Operator run's envelope: its final message is the report; a missing one is a protocol error. */
function reportEnvelope(
  final: ClaudeEvent, messageUsage: MessageUsage, run: Pick<RunEnvelope, "sessionId" | "durationMs" | "exitCode" | "stderr">,
): RunEnvelope {
  const summary = final.result?.trim();
  if (!summary) throw new ClaudeCodeRunnerError("Claude Code finished without a final report", "protocol", run.exitCode, run.stderr);
  return {
    stageResult: { outcome: "success", status: "done", summary, reason: null, metrics: {} },
    ...run, usage: runUsage(final, messageUsage), cost: runCost(final), artifacts: [],
  };
}

export async function runClaudeCode(input: ClaudeCodeRunInput): Promise<RunEnvelope> {
  if (input.sandbox === "danger-full-access") {
    throw new ClaudeCodeRunnerError("Claude Code agents run read-only or workspace-write, never with full access", "process", null, "");
  }
  await mkdir(input.artifactsDirectory, { recursive: true });
  const artifactsDirectory = resolveFilesystemPath(input.artifactsDirectory);
  assertNoHostTmpWritableRoots(input.writableRoots);
  const writableRoots = (input.writableRoots ?? []).filter(existsSync).map(resolveFilesystemPath);
  const scratch = await acquireScratch(input.temporaryDirectory);
  const workspace = runWorkspace(input, scratch.path);
  const startedAt = performance.now();
  let privateHome: string | undefined;
  let privateHomeClearAttempted = false;
  let prepared: PreparedExecution | null = null;
  let keepSessions = async (): Promise<void> => undefined;
  let finalEvent: ClaudeEvent | null = null;
  const messageUsage = new MessageUsage();
  const clearPrivateHome = async (): Promise<string | undefined> => {
    if (!privateHome || privateHomeClearAttempted) return undefined;
    privateHomeClearAttempted = true;
    try {
      await keepSessions();
      await clearClaudeCodeHome(artifactsDirectory, privateHome);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const cleanupError = `could not clear Claude Code private home after the process stopped: ${detail}`;
      log.error("Claude Code run cleanup failed", { artifactsDirectory, cleanupError });
      return cleanupError;
    }
    return undefined;
  };
  try {
    const environment = await prepareAgentEnvironment({ artifactsDirectory, workspace, variables: input.env });
    // prepareAgentEnvironment creates this home before config setup, so record it for early-failure teardown.
    const preparedHome = resolveFilesystemPath(environment.HOME!);
    privateHome = preparedHome;
    const serviceHome = process.env.HOME ? resolveFilesystemPath(process.env.HOME) : undefined;
    const configDir = claudeConfigDirectory(environment.CLAUDE_CONFIG_DIR === undefined ? undefined : { CLAUDE_CONFIG_DIR: environment.CLAUDE_CONFIG_DIR });
    if (!configDir) {
      throw new ClaudeCodeRunnerError("cannot locate the Claude Code config directory: set CLAUDE_CONFIG_DIR or HOME", "process", null, "");
    }
    await mkdir(configDir, { recursive: true });
    const resolvedConfigDir = resolveFilesystemPath(configDir);
    environment.CLAUDE_CONFIG_DIR = resolvedConfigDir;
    environment.TMPDIR = scratch.path;
    // The real credential stays on the host with the relay; the sandbox gets only a placeholder.
    const credentials = claudeCredentials(resolvePathEnvironment(environment), resolvedConfigDir, relaySettings(input), input.loginRefresh);
    // A container never sees the service's config directory (it holds the login): it gets a private one with only the records of the session it resumes.
    const containerConfig = input.container ? await privateContainerConfig(preparedHome, resolvedConfigDir, input) : undefined;
    if (containerConfig) keepSessions = containerConfig.returnSessions;
    const resolvedEnvironment = containerConfig ? { ...credentials.environment, CLAUDE_CONFIG_DIR: containerConfig.directory } : credentials.environment;
    const schema = claudeSchema(OUTPUT_SCHEMAS.producer);
    const filesystemOptions: AgentFilesystemOptions = {
      command: input.command,
      env: resolvedEnvironment,
      workspace,
      artifacts: artifactsDirectory,
      home: resolvedEnvironment.HOME!,
      scratch: scratch.path,
      writableGit: input.sandbox === "workspace-write",
      writable: [
        ...(containerConfig ? [] : [resolvedEnvironment.CLAUDE_CONFIG_DIR!]),
        ...(input.sandbox === "workspace-write" ? [workspace, ...writableRoots] : []),
      ],
      // Session data stays; the login file never reaches the sandbox.
      hidden: containerConfig ? [] : [path.join(resolvedConfigDir, CLAUDE_CREDENTIAL_FILE)],
      runtime: [input.mcp.command, ...Object.values(input.mcpServers ?? {}).map((server) => server.command)],
      ...(input.toolchainPaths?.length ? { toolchain: input.toolchainPaths } : {}), ...writableFoldersOption(input.writableFolders),
    };
    // Fails closed: without the namespace, its proxies and the relay Claude Code is never started.
    prepared = await (input.execution ?? localBackend).agent(claudeJob({
      command: input.command,
      environment: resolvedEnvironment,
      artifactsDirectory,
      egress: { httpsHosts: [], ...input.egress, relay: credentials.relay },
      unset: claudeCommandUnset(input.programVariables),
      filesystem: filesystemOptions,
      buildArguments: () => claudeArguments(input, schema, containerConfig?.mcpConfiguration),
      container: input.container,
      sessions: containerConfig?.sessions,
    }));
    // Interrupted while the network was being set up: the harness never starts.
    if (input.signal?.aborted) throw new ClaudeCodeRunnerError("Claude Code was interrupted before it started", "interrupted", null, "");
    const child = prepared.start(input.prompt);

    let sessionId: string | null = null;
    let sandboxError: string | null = null;
    const bashToolUses = new Set<string>();
    // Input and cached tokens are summed over the run's model messages (one message arrives as several events,
    // one per content block: each id counts once); the output count is the final event's.
    const stdoutPromise = consumeJsonLines(child.stdout, (event) => {
      input.onEvent?.(event);
      if (event.session_id) sessionId = event.session_id;
      if (event.type === "result") finalEvent = event;
      messageUsage.add(event);
      sandboxError ??= bashSandboxError(event, bashToolUses);
    });
    const stderrPromise = new Response(child.stderr).text();

    let exit: SupervisedExit;
    try {
      exit = await superviseProcess(child, input);
    } finally {
      try {
        await prepared.close();
      } finally {
        await scratch.cleanup();
      }
    }
    const { exitCode, timedOut, interrupted } = exit;
    const [{ raw, invalidLine }, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const final = finalEvent as ClaudeEvent | null;
    const detail = [stderr.trim(), final?.is_error ? final.result ?? "" : ""].filter(Boolean).join("\n");

    // A container that could not start is an infrastructure error, not a harness that ran and failed.
    assertContainerStarted(prepared.container, { exitCode, timedOut, interrupted, output: raw.trim(), stderr }, (error) => error);
    if (timedOut) throw new ClaudeCodeRunnerError(`Claude Code timed out after ${input.timeoutMs}ms${detail ? `: ${detail}` : ""}`, "timeout", exitCode, stderr);
    if (interrupted) throw new ClaudeCodeRunnerError(`Claude Code was interrupted${detail ? `: ${detail}` : ""}`, "interrupted", exitCode, stderr);
    if (sandboxError) throw new ClaudeCodeRunnerError(`Claude Code sandbox could not start commands: ${sandboxError}`, "sandbox", exitCode, stderr);
    if (exitCode !== 0 || final?.is_error) {
      // A login the host could not refresh is the failure's cause; the sandbox saw only a generic bad gateway.
      const loginFailure = credentials.loginFailure();
      if (loginFailure === "renew") throw new ClaudeCodeRunnerError("the Claude Code login has expired and cannot be refreshed: renew it with `claude login`", "login", exitCode, stderr);
      if (loginFailure === "unavailable") throw new ClaudeCodeRunnerError("Claude Code could not start: the login refresh endpoint was unreachable or failed; the run is retried", "protocol", exitCode, stderr);
      const output = `${detail}\n${raw.slice(-4_000)}`;
      if (!USAGE_LIMIT_PATTERN.test(output) && LOGIN_FAILURE_PATTERN.test(output)) {
        throw new ClaudeCodeRunnerError("the Claude Code login has expired or was refused: renew it with `claude login`", "login", exitCode, stderr);
      }
      const kind = USAGE_LIMIT_PATTERN.test(output) ? "usage-limit" : "process";
      throw new ClaudeCodeRunnerError(`Claude Code exited with code ${exitCode}${processLimitCause(child.processLimit)}${detail ? `: ${detail}` : ""}`, kind, exitCode, stderr);
    }
    if (invalidLine) throw new ClaudeCodeRunnerError(`Claude Code emitted invalid JSONL: ${invalidLine}`, "protocol", exitCode, stderr);
    if (!final) throw new ClaudeCodeRunnerError("Claude Code finished without a result event", "protocol", exitCode, stderr);

    if (input.report) {
      const reported = reportEnvelope(final, messageUsage, { sessionId, durationMs, exitCode, stderr });
      return { ...reported, ...withCleanup(await clearPrivateHome()) };
    }

    const parsed = producerResultSchema.safeParse(final.structured_output);
    if (!parsed.success) {
      throw Object.assign(new ClaudeCodeRunnerError(
        `Claude Code structured output failed validation: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "result"}: ${issue.message}`).join("; ")}`,
        "invalid-result", exitCode, stderr,
      ), { sessionId: sessionId ?? undefined });
    }
    const usage = runUsage(final, messageUsage);
    const value = parsed.data;
    const artifacts = await preserveClaudeCodeHomeArtifacts(artifactsDirectory, preparedHome, value.artifacts);
    const cleanupError = await clearPrivateHome();
    return {
      stageResult: { outcome: value.outcome, status: value.status, summary: value.summary, reason: value.reason, metrics: value.metrics, ...stopExplanationField(value) },
      sessionId,
      usage,
      cost: runCost(final),
      durationMs,
      exitCode,
      artifacts,
      stderr,
      ...withCleanup(cleanupError),
    };
  } catch (error) {
    // A failed removal of the container was already thrown; it must not hide the error that ended the run.
    await prepared?.close().catch(() => undefined);
    await scratch.cleanup();
    const cleanupError = await clearPrivateHome();
    if (error instanceof ClaudeCodeRunnerError) {
      const final = finalEvent as ClaudeEvent | null;
      error.usage ??= runUsage(final, messageUsage);
      error.cost ??= runCost(final);
    }
    throw withCleanupError(error, cleanupError);
  }
}
