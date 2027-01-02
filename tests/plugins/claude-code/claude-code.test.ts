import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { hostAgentBackend } from "../../support/host-agent-backend";
import type { ExecutionBackend } from "../../../src/execution/types";
import { ClaudeCodeRunnerError, claudeArguments, claudeSchema, clearClaudeCodeHome, runClaudeCode as realRunClaudeCode, type ClaudeCodeRunInput } from "../../../src/plugins/claude-code/claude-code";
import { onHost } from "../../support/host-agent-backend";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";
import { until as waitUntil } from "../../support/wait";

const runClaudeCode = onHost(realRunClaudeCode);
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const base = {
  command: "claude", workspace: "/w", artifactsDirectory: "/a", prompt: "p",
  sandbox: "read-only" as const, automaticApprovals: false, mcp: { command: "bun", args: ["mcp"] },
};

async function runnable(script: string) {
  const root = await shortTemporaryDirectory("conveyor-cc-", { socketPath: "artifacts/run-1/net/control.sock" });
  directories.push(root);
  const workspace = path.join(root, "workspace");
  const artifactsDirectory = path.join(root, "artifacts", "run-1");
  const bin = path.join(root, "bin");
  const command = path.join(bin, "claude");
  await mkdir(workspace, { recursive: true });
  await mkdir(bin);
  await writeFile(command, script);
  await chmod(command, 0o755);
  return {
    root, workspace, artifactsDirectory, command,
    run: (env: Record<string, string> = {}, options: Partial<ClaudeCodeRunInput> = {}) => runClaudeCode({
      ...base, ...options, command, workspace, artifactsDirectory,
      env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: path.join(root, "config"), PATH: `${bin}:${process.env.PATH}`, ...env },
    }),
  };
}

/**
 * How long a stopped run may take before it is killed: the fake Claude runs directly on the host here, and a stop that
 * came too early would leave it running with the output open, and the run waiting for it.
 */
const STOP_GRACE_MS = 10_000;

const successfulResult = '{"type":"result","subtype":"success","is_error":false,"session_id":"s","usage":{"input_tokens":1,"output_tokens":1},"structured_output":{"version":1,"outcome":"success","status":"done","summary":"Done","reason":null,"metrics":{},"artifacts":[]}}';

describe("claude code runner", () => {
  test("runs isolated from personal settings, with read tools, Bash and the Conveyor MCP only", () => {
    const args = claudeArguments({ ...base, model: "claude-opus-5-5", effort: "ultra", resumeSessionId: "s1" }, "{}");
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value("--setting-sources")).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(JSON.parse(value("--mcp-config")!)).toEqual({ mcpServers: { conveyor: { command: "bun", args: ["mcp"] } } });
    expect(value("--tools")).toBe("Read,Grep,Glob,Bash");
    expect(value("--allowedTools")).toBe("Read,Grep,Glob,Bash,mcp__conveyor");
    expect(value("--permission-mode")).toBe("dontAsk");
    expect(value("--model")).toBe("claude-opus-5-5");
    expect(value("--effort")).toBe("max");
    expect(value("--resume")).toBe("s1");
  });

  test("subagents: Agent is the only change to the launch arguments", () => {
    const mcpServers = { plain: { command: "idx", args: [], env: {} } };
    const variants: Record<string, Partial<ClaudeCodeRunInput>> = {
      readOnly: {}, writeNetwork: { sandbox: "workspace-write", network: true }, noShell: { shell: false },
      network: { network: true }, mcp: { mcpServers, model: "claude-opus-5-5", effort: "high" },
    };
    const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1]!;
    const tools = { readOnly: "Read,Grep,Glob,Bash", writeNetwork: "Read,Grep,Glob,Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch" };
    for (const [name, variant] of Object.entries(variants)) {
      for (const resumeSessionId of [undefined, "s1"]) {
        const input = { ...base, ...variant, ...(resumeSessionId ? { resumeSessionId } : {}) };
        const absent = claudeArguments(input, "{}");
        expect(claudeArguments({ ...input, config: { subagents: false } }, "{}")).toEqual(absent);
        expect(absent.join(" ")).not.toContain("Agent");
        // Only the boolean true turns it on.
        expect(claudeArguments({ ...input, config: { subagents: "true" } } as never, "{}")).toEqual(absent);
        const on = claudeArguments({ ...input, config: { subagents: true } }, "{}");
        expect(on).not.toContain("--agents");
        expect(value(on, "--setting-sources")).toBe("");
        expect(on).toContain("--strict-mcp-config");
        for (const flag of ["--tools", "--allowedTools"]) {
          const entries = value(on, flag).split(",");
          expect(entries.filter((entry) => entry === "Agent")).toEqual(["Agent"]);
          expect(value(absent, flag).split(",")).toEqual(entries.filter((entry) => entry !== "Agent"));
        }
        const stripped = on.map((argument, index) => (on[index - 1] === "--tools" || on[index - 1] === "--allowedTools" ? argument.split(",").filter((entry) => entry !== "Agent").join(",") : argument));
        expect(stripped).toEqual(absent);
      }
    }
    const readOnly = claudeArguments({ ...base, config: { subagents: true } }, "{}");
    expect(value(readOnly, "--tools")).toBe("Read,Grep,Glob,Bash,Agent");
    expect(value(readOnly, "--allowedTools")).toBe("Read,Grep,Glob,Bash,Agent,mcp__conveyor");
    expect(value(readOnly, "--permission-mode")).toBe("dontAsk");
    expect(value(claudeArguments({ ...base, sandbox: "workspace-write", config: { subagents: true } }, "{}"), "--permission-mode")).toBe("acceptEdits");
    expect(value(claudeArguments(base, "{}"), "--tools")).toBe(tools.readOnly);
    expect(value(claudeArguments({ ...base, sandbox: "workspace-write", network: true }, "{}"), "--tools")).toContain("Edit");
  });

  test("subagents: the prepared job is the same on as off; the setting reaches the launch arguments", async () => {
    for (const variant of [{ network: false }, { sandbox: "workspace-write" as const, network: true }]) {
      const jobs: Parameters<ExecutionBackend["agent"]>[0][] = [];
      const recording: ExecutionBackend = { ...hostAgentBackend, agent: (job) => { jobs.push(job); return hostAgentBackend.agent(job); } };
      const run = await runnable(`#!/bin/sh\ncat > /dev/null\necho "$@" > "$0.args.$$"\n${successfulResult.replace(/'/g, "'\\''").replace(/^/, "echo '")}'\n`);
      const argumentsOf = async () => (await Promise.all((await (await import("node:fs/promises")).readdir(path.dirname(run.command))).filter((file) => file.includes(".args.")).map((file) => readFile(path.join(path.dirname(run.command), file), "utf8")))).sort();
      await run.run({}, { ...variant, execution: recording });
      const [offArguments] = await argumentsOf();
      await rm(path.join(path.dirname(run.command), (await (await import("node:fs/promises")).readdir(path.dirname(run.command))).find((file) => file.includes(".args."))!));
      await run.run({}, { ...variant, execution: recording, config: { subagents: true } });
      const [onArguments] = await argumentsOf();
      expect(offArguments).not.toContain("Agent");
      expect(onArguments).toContain("Agent");
      const [off, on] = jobs;
      const stable = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(/conveyor-run-\w+/g, "conveyor-run-X"));
      expect(stable(on!.filesystem)).toEqual(stable(off!.filesystem));
      expect(stable(on!.network)).toEqual(stable(off!.network));
      expect(on!.directory).toBe(off!.directory);
      expect(on!.container).toEqual(off!.container);
      expect(on!.stopDescendants).toBe(off!.stopDescendants);
    }
  });

  test("shell: false drops Bash from --tools and --allowedTools and keeps the rest", () => {
    const mcpServers = { plain: { command: "idx", args: [], env: {} } };
    const readOnly = claudeArguments({ ...base, shell: false, mcpServers }, "{}");
    const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
    expect(value(readOnly, "--tools")).toBe("Read,Grep,Glob");
    expect(value(readOnly, "--allowedTools")).toBe("Read,Grep,Glob,mcp__conveyor,mcp__plain");
    const writer = claudeArguments({ ...base, sandbox: "workspace-write", network: true, shell: false }, "{}");
    expect(value(writer, "--tools")).toBe("Read,Grep,Glob,Edit,Write,WebFetch,WebSearch");
    expect(value(writer, "--allowedTools")).not.toContain("Bash");
    expect(value(writer, "--permission-mode")).toBe("acceptEdits");
  });

  test("passes the result schema without the $schema reference Claude Code rejects", async () => {
    const raw = await readFile(path.join(import.meta.dir, "../../../src/runner/schemas/producer-result.json"), "utf8");
    expect(raw).toContain("$schema");
    const schema = JSON.parse(claudeSchema(raw));
    expect(schema.$schema).toBeUndefined();
    expect(schema.required).toContain("outcome");
  });

  test("refuses full access", async () => {
    await expect(runClaudeCode({ ...base, sandbox: "danger-full-access" })).rejects.toThrow("never with full access");
  });

  test("a workspace-write agent gets Edit and Write in acceptEdits mode, never pre-allowed; network adds web tools; MCP servers are listed", () => {
    const args = claudeArguments({
      ...base, sandbox: "workspace-write", network: true,
      mcpServers: {
        serena: { command: "serena", args: ["start-mcp-server"], env: { SERENA_HOME: "/s" }, enabledTools: ["find_symbol", "get_symbols_overview"] },
        plain: { command: "idx", args: [], env: {} },
      },
    }, "{}");
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value("--tools")).toBe("Read,Grep,Glob,Bash,Edit,Write,WebFetch,WebSearch");
    expect(value("--allowedTools")).toBe("Read,Grep,Glob,Bash,WebFetch,WebSearch,mcp__conveyor,mcp__serena__find_symbol,mcp__serena__get_symbols_overview,mcp__plain");
    expect(value("--allowedTools")).not.toMatch(/\b(Edit|Write)\b/);
    expect(value("--permission-mode")).toBe("acceptEdits");
    expect(JSON.parse(value("--mcp-config")!)).toEqual({ mcpServers: {
      conveyor: { command: "bun", args: ["mcp"] },
      serena: { command: "serena", args: ["start-mcp-server"], env: { SERENA_HOME: "/s" } },
      plain: { command: "idx", args: [] },
    } });
    const readOnly = claudeArguments({ ...base, network: true }, "{}");
    expect(readOnly[readOnly.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash,WebFetch,WebSearch");
  });

  test("clears the private home after a successful run without removing recorded artifacts", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo cache > "$HOME/tool-state"
echo artifact > "$DECLARED_ARTIFACT"
echo '${successfulResult}'
`);
    const artifact = path.join(run.artifactsDirectory, "result.txt");

    await run.run({ DECLARED_ARTIFACT: artifact });

    expect(existsSync(path.join(run.artifactsDirectory, "home"))).toBe(false);
    expect(await readFile(artifact, "utf8")).toBe("artifact\n");
  });

  test("preserves a declared artifact created in private home", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
printf 'private artifact\\n' > "$HOME/result.txt"
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"session","usage":{"input_tokens":1,"output_tokens":1},"structured_output":{"version":1,"outcome":"success","status":"done","summary":"Done","reason":null,"metrics":{},"artifacts":[{"name":"result","path":"'"$HOME"'/result.txt"}]}}'
`);

    const result = await run.run();
    const artifact = result.artifacts[0];

    expect(artifact).toBeDefined();
    expect(artifact?.path).not.toStartWith(path.join(run.artifactsDirectory, "home"));
    await expect(readFile(artifact!.path, "utf8")).resolves.toBe("private artifact\n");
    expect(existsSync(path.join(run.artifactsDirectory, "home"))).toBe(false);
  });

  test("clears the private home when Claude setup fails before the process starts", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo '${successfulResult}'
`);
    const configFile = path.join(run.root, "not-a-directory");
    await writeFile(configFile, "config");

    await expect(run.run({ CLAUDE_CONFIG_DIR: configFile })).rejects.toThrow();

    expect(existsSync(path.join(run.artifactsDirectory, "home"))).toBe(false);
  });

  test("accepts an already-removed private home after a successful run", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
rm "$HOME/.gitconfig"
rmdir "$HOME"
echo '${successfulResult}'
`);

    await expect(run.run()).resolves.toMatchObject({ stageResult: { status: "done" } });
    expect(existsSync(path.join(run.artifactsDirectory, "home"))).toBe(false);
  });

  test("a structured result that fails validation is an invalid-result error carrying the session id", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-invalid"}'
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"sess-invalid","usage":{"input_tokens":1,"output_tokens":1},"structured_output":{"version":1,"outcome":"failure","status":"blocked","summary":"x","reason":null,"metrics":{},"artifacts":[]}}'
`);

    await expect(run.run()).rejects.toMatchObject({
      kind: "invalid-result",
      sessionId: "sess-invalid",
      message: expect.stringContaining("structured output failed validation"),
    });
  });

  test("a failed run is a login failure only for Claude Code's login wording; usage limits and other errors keep their kind", async () => {
    const failing = (text: string) => `#!/bin/sh
cat > /dev/null
echo '{"type":"result","subtype":"error","is_error":true,"session_id":"s","result":"${text}"}'
exit 1
`;
    const kindOf = async (text: string) => (await (await runnable(failing(text))).run().catch((caught) => caught));
    const login = await kindOf("OAuth session expired and could not be refreshed");
    expect(login).toMatchObject({ kind: "login" });
    expect(login.message).toContain("Claude Code login");
    expect(await kindOf("Something else broke")).toMatchObject({ kind: "process" });
    expect(await kindOf("You have hit your usage limit")).toMatchObject({ kind: "usage-limit" });
  });

  test("AC-14.4: the run envelope carries the stop explanation", async () => {
    const explanation = { cause: "The database migration needs a decision.", options: [
  { label: "Use the old table", description: "Keeps the old schema.", recommended: true, recommendedReason: "Smallest change." },
  { label: "Rename it", description: "Renames the table.", recommended: false, recommendedReason: null },
  { label: "Split it", description: "Two tables.", recommended: false, recommendedReason: null },
] };
    const structured = JSON.stringify({ version: 1, outcome: "failure", status: "blocked", summary: "s", reason: "r", metrics: {}, artifacts: [], stopExplanation: explanation });
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"s","usage":{"input_tokens":1,"output_tokens":1},"structured_output":${structured}}'
`);
    expect((await run.run()).stageResult.stopExplanation).toEqual(explanation);
  });

  const bashRun = (output: string) => `#!/bin/sh
cat > /dev/null
cat <<'EVENTS'
{"type":"assistant","session_id":"s","message":{"content":[{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"ls"}}]}}
{"type":"user","session_id":"s","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","is_error":true,"content":${JSON.stringify(output)}}]}}
${successfulResult}
EVENTS
`;

  test("a Bash tool result with a sandbox setup error is a sandbox error naming it", async () => {
    for (const error of ["bwrap: No permissions to create a new namespace", "bwrap: Can't mount proc on /newroot/proc: Operation not permitted", "error building bubblewrap command: x"]) {
      const run = await runnable(bashRun(`Exit code 1\n${error}`));
      await expect(run.run()).rejects.toMatchObject({ kind: "sandbox", message: expect.stringContaining(error) });
    }
  });

  test("an ordinary failing Bash command still returns the agent's result", async () => {
    const run = await runnable(bashRun("Exit code 2\nls: cannot access 'x': No such file or directory"));
    await expect(run.run()).resolves.toMatchObject({ stageResult: { status: "done" } });
  });

  test("a malformed JSONL stream stays a protocol error", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo 'this is not json'
echo '${successfulResult}'
`);

    await expect(run.run()).rejects.toMatchObject({ kind: "protocol" });
  });

  test("clears the private home after a failed run without touching other run homes or shared caches", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo cache > "$HOME/tool-state"
echo failure > "$DECLARED_ARTIFACT"
exit 3
`);
    const otherHome = path.join(run.root, "artifacts", "run-2", "home");
    const sharedCache = path.join(run.root, "shared-cache");
    const artifact = path.join(run.artifactsDirectory, "failure.txt");
    await Promise.all([mkdir(otherHome, { recursive: true }), mkdir(sharedCache, { recursive: true })]);
    await Promise.all([writeFile(path.join(otherHome, "keep"), "other"), writeFile(path.join(sharedCache, "keep"), "shared")]);

    await expect(run.run({ DECLARED_ARTIFACT: artifact })).rejects.toThrow("exited with code 3");

    expect(existsSync(path.join(run.artifactsDirectory, "home"))).toBe(false);
    expect(await readFile(artifact, "utf8")).toBe("failure\n");
    expect(await readFile(path.join(otherHome, "keep"), "utf8")).toBe("other");
    expect(await readFile(path.join(sharedCache, "keep"), "utf8")).toBe("shared");
  });

  test("keeps an active private home and clears it after interruption", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo cache > "$HOME/tool-state"
echo ready > "$READY"
exec tail -f /dev/null
`);
    const controller = new AbortController();
    const ready = path.join(run.root, "ready");
    const execution = run.run({ READY: ready }, { signal: controller.signal, interruptGraceMs: STOP_GRACE_MS });
    await waitUntil(() => existsSync(ready));
    expect(existsSync(path.join(run.artifactsDirectory, "home", "tool-state"))).toBe(true);

    controller.abort();
    await expect(execution).rejects.toThrow("was interrupted");
    expect(existsSync(path.join(run.artifactsDirectory, "home"))).toBe(false);
  });

  test("clears the private home after a timeout", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
echo cache > "$HOME/tool-state"
exec tail -f /dev/null
`);

    await expect(run.run({}, { timeoutMs: 20, interruptGraceMs: STOP_GRACE_MS })).rejects.toThrow("timed out");

    expect(existsSync(path.join(run.artifactsDirectory, "home"))).toBe(false);
  });

  test("clears only the resolved run home through symbolic links and refuses an escaped home", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-claude-cleanup-paths-"));
    directories.push(root);
    const target = path.join(root, "target");
    const artifactsLink = path.join(root, "artifacts");
    const artifacts = path.join(target, "runs", "run-1");
    const privateHome = path.join(artifacts, "private-home");
    const homeLink = path.join(artifacts, "home");
    await mkdir(privateHome, { recursive: true });
    await writeFile(path.join(privateHome, "cache"), "private");
    await writeFile(path.join(artifacts, "result.json"), "result");
    await symlink(path.join(target, "runs"), artifactsLink);
    await symlink(privateHome, homeLink);

    await clearClaudeCodeHome(path.join(artifactsLink, "run-1"), path.join(artifactsLink, "run-1", "home"));

    expect(existsSync(privateHome)).toBe(false);
    expect(await readFile(path.join(artifacts, "result.json"), "utf8")).toBe("result");

    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep"), "outside");
    await rm(homeLink, { force: true });
    await symlink(outside, homeLink);

    await expect(clearClaudeCodeHome(artifacts, homeLink)).rejects.toThrow("outside run artifacts");
    expect(await readFile(path.join(outside, "keep"), "utf8")).toBe("outside");
    expect(await readFile(path.join(artifacts, "result.json"), "utf8")).toBe("result");
  });

  test("returns a successful result while reporting a failed cleanup without deleting a home symlink target outside the run", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
      rm "$HOME/.gitconfig"
      rmdir "$HOME"
ln -s "$OUTSIDE" "$HOME"
echo '${successfulResult}'
`);
    const outside = path.join(run.root, "outside");
    const artifact = path.join(run.artifactsDirectory, "result.json");
    await Promise.all([mkdir(outside), mkdir(run.artifactsDirectory, { recursive: true })]);
    await Promise.all([writeFile(path.join(outside, "keep"), "outside"), writeFile(artifact, "result")]);

    await expect(run.run({ OUTSIDE: outside })).resolves.toMatchObject({
      stageResult: { status: "done" },
      cleanupError: expect.stringContaining("could not clear Claude Code private home"),
    });

    expect(await readFile(path.join(outside, "keep"), "utf8")).toBe("outside");
    expect(await readFile(artifact, "utf8")).toBe("result");
  });

  test("preserves an interruption error when private-home cleanup fails", async () => {
    const run = await runnable(`#!/bin/sh
cat > /dev/null
rm "$HOME/.gitconfig"
rmdir "$HOME"
ln -s "$OUTSIDE" "$HOME"
echo ready > "$READY"
exec tail -f /dev/null
`);
    const outside = path.join(run.root, "outside");
    const ready = path.join(run.root, "ready");
    const controller = new AbortController();
    await mkdir(outside);

    const execution = run.run({ OUTSIDE: outside, READY: ready }, { signal: controller.signal, interruptGraceMs: STOP_GRACE_MS });
    await waitUntil(() => existsSync(ready));
    controller.abort();

    await expect(execution).rejects.toMatchObject({
      kind: "interrupted",
      cleanupError: expect.stringContaining("could not clear Claude Code private home"),
    });
  });



  test("gives a read-only agent writable private scratch", async () => {
    const root = await mkdtemp(path.join(process.env.HOME ?? tmpdir(), ".conveyor-claude-test-"));
    directories.push(root);
    const workspace = path.join(root, "ws");
    const scratch = path.join(root, "scratch");
    const fake = path.join(root, "claude");
    await mkdir(workspace, { recursive: true });
    await writeFile(fake, `#!/bin/sh
set -e
cat > /dev/null
echo temporary > "$TMPDIR/from-agent"
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"s","usage":{"input_tokens":1,"output_tokens":1},"structured_output":{"version":1,"outcome":"success","status":"done","summary":"Done","reason":null,"metrics":{},"artifacts":[]}}'
`);
    await chmod(fake, 0o755);

    const result = await runClaudeCode({
      ...base, command: fake, workspace, artifactsDirectory: path.join(root, "artifacts", "run-1"), temporaryDirectory: scratch,
      env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: path.join(root, "config") },
    });

    expect(result.stageResult).toMatchObject({ outcome: "success", status: "done" });
    expect(await readFile(path.join(scratch, "from-agent"), "utf8")).toBe("temporary\n");
  });

  test("writes its resolved private home during a symlinked run and cleans it afterwards", async () => {
    const root = await mkdtemp(path.join(process.env.HOME ?? tmpdir(), ".conveyor-claude-paths-"));
    directories.push(root);
    const target = path.join(root, "target");
    const link = path.join(root, "link");
    await mkdir(path.join(target, "workspace"), { recursive: true });
    await symlink(target, link);
    const fake = path.join(root, "claude");
    await writeFile(fake, `#!/bin/sh
set -e
cat > /dev/null
echo home > "$HOME/from-agent"
[ -s "$HOME/from-agent" ]
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"s","usage":{"input_tokens":1,"output_tokens":1},"structured_output":{"version":1,"outcome":"success","status":"done","summary":"Done","reason":null,"metrics":{},"artifacts":[]}}'
`);
    await chmod(fake, 0o755);

    const result = await runClaudeCode({
      ...base,
      command: fake,
      workspace: path.join(link, "workspace"),
      artifactsDirectory: path.join(link, "artifacts", "run-1"),
      temporaryDirectory: path.join(link, "scratch"),
      env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: path.join(link, "config") },
    });

    expect(result.stageResult).toMatchObject({ outcome: "success", status: "done" });
    expect(existsSync(path.join(target, "artifacts", "run-1", "home"))).toBe(false);
  });

  describe("token usage", () => {
    const out = (value: unknown) => `echo '${JSON.stringify(value)}'`;
    const msg = (id: string, usage?: Record<string, number>, content: unknown[] = [{ type: "text", text: "x" }]) =>
      out({ type: "assistant", message: { id, content, ...(usage ? { usage } : {}) } });
    const finalResult = (usage?: Record<string, number>) => out({
      type: "result", subtype: "success", is_error: false, session_id: "s", ...(usage ? { usage } : {}),
      structured_output: { version: 1, outcome: "success", status: "done", summary: "Done", reason: null, metrics: {}, artifacts: [] },
    });
    const stream = (...lines: string[]) => `#!/bin/sh\ncat > /dev/null\n${lines.join("\n")}\n`;
    const u = (input: number, creation: number, read: number, output: number) =>
      ({ input_tokens: input, cache_creation_input_tokens: creation, cache_read_input_tokens: read, output_tokens: output });
    const three = [msg("m1", u(10, 100, 1000, 5)), msg("m2", u(20, 200, 2000, 6)), msg("m3", u(30, 300, 3000, 7)), finalResult(u(1, 3, 30, 2))];
    const usageOf = async (script: string) => (await (await runnable(script)).run()).usage;

    test("input is summed over the messages, not taken from the smaller final result", async () => {
      expect((await usageOf(stream(...three))).inputTokens).toBe(6660);
    });
    test("a missing usage field counts as 0 and a message without usage adds nothing", async () => {
      const usage = await usageOf(stream(msg("m1", { input_tokens: 7, output_tokens: 3 }), msg("m2"), msg("m3", { input_tokens: 5, cache_read_input_tokens: 50, output_tokens: 1 }), finalResult({ input_tokens: 1, output_tokens: 1 })));
      expect(usage).toMatchObject({ inputTokens: 62, cachedTokens: 50, outputTokens: 1 });
    });
    test("cached is the sum of cache reads", async () => {
      expect((await usageOf(stream(...three))).cachedTokens).toBe(6000);
    });
    test("a final result's output count and cost are recorded", async () => {
      const lines = [...three.slice(0, 3), out({ type: "result", subtype: "success", is_error: false, session_id: "s", usage: u(1, 3, 30, 40), total_cost_usd: 1.2345,
        structured_output: { version: 1, outcome: "success", status: "done", summary: "Done", reason: null, metrics: {}, artifacts: [] } })];
      const envelope = await (await runnable(stream(...lines))).run();
      expect(envelope.usage).toMatchObject({ outputTokens: 40, inputTokens: 6660, cachedTokens: 6000, outputExact: true });
      expect(envelope.cost).toEqual({ amount: 1.2345, currency: "USD", source: "reported" });
    });
    test("a run that fails after its final event still carries its output count and cost", async () => {
      const run = await runnable(stream(msg("m1", { output_tokens: 3 }), msg("m2", { output_tokens: 4 }),
        out({ type: "result", subtype: "error", is_error: true, result: "boom", usage: { input_tokens: 2, output_tokens: 50 }, total_cost_usd: 0.5 }), "exit 1"));
      const error = await run.run().catch((caught: unknown) => caught) as ClaudeCodeRunnerError;
      expect(error).toBeInstanceOf(ClaudeCodeRunnerError);
      expect(error.message).toContain("boom");
      expect(error.usage).toMatchObject({ outputTokens: 50, outputExact: true });
      expect(error.cost).toEqual({ amount: 0.5, currency: "USD", source: "reported" });
    });
    test("a run without a final event carries its summed usage as incomplete", async () => {
      const messages = [msg("m1", { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 5 }), msg("m2", { input_tokens: 20, cache_read_input_tokens: 2000, output_tokens: 6 })];
      const exited = await (await runnable(stream(...messages, "exit 1"))).run().catch((caught: unknown) => caught) as ClaudeCodeRunnerError;
      const timedOut = await (await runnable(stream(...messages, "sleep 30"))).run({}, { timeoutMs: 1_000, interruptGraceMs: STOP_GRACE_MS }).catch((caught: unknown) => caught) as ClaudeCodeRunnerError;
      expect([exited.kind, timedOut.kind]).toEqual(["process", "timeout"]);
      for (const error of [exited, timedOut]) {
        expect(error.usage).toEqual({ inputTokens: 3030, cachedTokens: 3000, outputTokens: 11, outputExact: false });
        expect(error.cost).toEqual({ amount: 0, currency: "USD", source: "unavailable" });
      }
    });
    test("a message repeated per content block, even non-adjacently, counts once", async () => {
      const first = u(10, 100, 1000, 5);
      const usage = await usageOf(stream(
        msg("m1", first), msg("m1", first, [{ type: "tool_use", id: "a", name: "Read", input: {} }]), msg("m1", first, [{ type: "tool_use", id: "b", name: "Read", input: {} }]),
        msg("m2", u(1, 2, 3, 4)), msg("m1", first), finalResult(u(1, 0, 0, 1)),
      ));
      expect(usage).toMatchObject({ inputTokens: 1116, cachedTokens: 1003, outputTokens: 1 });
    });
    test("different messages with identical usage are both counted", async () => {
      const same = { input_tokens: 10, output_tokens: 5 };
      expect(await usageOf(stream(msg("m1", same), msg("m2", same), finalResult({ input_tokens: 1, output_tokens: 1 })))).toMatchObject({ inputTokens: 20, outputTokens: 1 });
    });
    test("events other than assistant messages add no usage", async () => {
      const usage = await usageOf(stream(
        msg("m1", u(10, 0, 0, 5), [{ type: "tool_use", id: "t", name: "Bash", input: {} }]),
        out({ type: "user", usage: { input_tokens: 999, output_tokens: 999 }, message: { id: "u1", usage: { input_tokens: 999, output_tokens: 999 }, content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } }),
        msg("m2", u(20, 0, 0, 6)), finalResult(u(1, 0, 0, 1)),
      ));
      expect(usage).toMatchObject({ inputTokens: 30, outputTokens: 1 });
    });
    test("a resumed session counts only this invocation's messages", async () => {
      const run = await runnable(stream(`echo "$@" > "${"$0"}.args"`, out({ type: "system", subtype: "init", session_id: "s0" }), msg("n1", u(10, 20, 30, 4)), msg("n2", u(1, 2, 3, 5)), finalResult(u(1, 0, 0, 1))));
      const projects = path.join(run.root, "config", "projects", "-workspace");
      await mkdir(projects, { recursive: true });
      const earlier = (id: string) => JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: 100000, output_tokens: 5000 } } });
      await writeFile(path.join(projects, "s0.jsonl"), `${earlier("p1")}\n${earlier("p2")}\n`);
      const { usage } = await run.run({}, { resumeSessionId: "s0" });
      expect(usage).toMatchObject({ inputTokens: 66, cachedTokens: 33, outputTokens: 1 });
      expect(await readFile(`${run.command}.args`, "utf8")).toContain("--resume s0");
    });
    test("nothing is kept between runs: a replayed id counts once per run", async () => {
      const run = await runnable(stream(msg("m1", { input_tokens: 10, output_tokens: 5 }), msg("m1", { input_tokens: 10, output_tokens: 5 }), finalResult(u(1, 0, 0, 1))));
      expect((await run.run()).usage).toMatchObject({ inputTokens: 10, outputTokens: 1 });
      expect((await run.run({}, { resumeSessionId: "s0" })).usage).toMatchObject({ inputTokens: 10, outputTokens: 1 });
    });
    test("a stream without message usage records the final result", async () => {
      const envelope = await (await runnable(stream(out({ type: "system", subtype: "init", session_id: "s" }), msg("m1"), finalResult(u(10, 90, 900, 5))))).run();
      expect(envelope.usage).toMatchObject({ inputTokens: 1000, cachedTokens: 900, outputTokens: 5 });
      expect(envelope.cost).toEqual({ amount: 0, currency: "USD", source: "unavailable" });
    });
    const sub = (id: string, usage: Record<string, number>) =>
      out({ type: "assistant", parent_tool_use_id: "toolu_1", message: { id, content: [{ type: "text", text: "x" }], usage } });
    test("subagent messages count once in input, cached and output; the cost is the reported total", async () => {
      const s1 = u(20, 200, 2000, 7);
      const envelope = await (await runnable(stream(
        msg("m1", u(10, 100, 1000, 5)), sub("s1", s1), sub("s1", s1), msg("m2", u(30, 300, 3000, 9)), sub("s2", u(1, 2, 3, 4)),
        out({ type: "result", subtype: "success", is_error: false, session_id: "s", usage: u(1, 3, 30, 14), total_cost_usd: 0.75,
          structured_output: { version: 1, outcome: "success", status: "done", summary: "Done", reason: null, metrics: {}, artifacts: [] } }),
      ))).run();
      expect(envelope.usage).toEqual({ inputTokens: 6666, cachedTokens: 6003, outputTokens: 25, outputExact: true });
      expect(envelope.cost).toEqual({ amount: 0.75, currency: "USD", source: "reported" });
    });
    test("a run that fails after a subagent ran counts the subagent's output, with and without a final event", async () => {
      const messages = [msg("m1", u(10, 0, 0, 3)), sub("s1", u(20, 0, 0, 6))];
      const withFinal = await (await runnable(stream(...messages,
        out({ type: "result", subtype: "error", is_error: true, result: "boom", usage: { input_tokens: 2, output_tokens: 8 }, total_cost_usd: 0.5 }), "exit 1"))).run().catch((caught: unknown) => caught) as ClaudeCodeRunnerError;
      expect(withFinal.usage).toMatchObject({ inputTokens: 30, outputTokens: 14, outputExact: true });
      expect(withFinal.cost).toEqual({ amount: 0.5, currency: "USD", source: "reported" });
      const withoutFinal = await (await runnable(stream(...messages, "exit 1"))).run().catch((caught: unknown) => caught) as ClaudeCodeRunnerError;
      expect(withoutFinal.usage).toEqual({ inputTokens: 30, cachedTokens: 0, outputTokens: 9, outputExact: false });
      expect(withoutFinal.cost).toEqual({ amount: 0, currency: "USD", source: "unavailable" });
    });
    test("a result without usage records zeros", async () => {
      expect(await usageOf(stream(finalResult()))).toMatchObject({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 });
    });
  });
});
