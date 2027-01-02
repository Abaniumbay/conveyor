import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveFilesystemPath } from "../../../src/core/paths";
import { CodexRunnerError, runCodex as realRunCodex } from "../../../src/plugins/codex/codex";
import { onHost } from "../../support/host-agent-backend";

const runCodex = onHost(realRunCodex);

const temporaryDirectories: string[] = [];

async function fixture(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-codex-"));
  temporaryDirectories.push(directory);
  const workspace = path.join(directory, "workspace");
  const artifacts = path.join(directory, "artifacts");
  const executable = path.join(directory, "fake-codex");
  const capture = path.join(artifacts, "capture.json");
  await mkdir(workspace);
  await mkdir(artifacts);
  await writeFile(executable, `#!/usr/bin/env bun\n${source}`);
  await chmod(executable, 0o755);
  return { directory, workspace, artifacts, executable, capture };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("runCodex", () => {
  test("builds a fail-closed non-interactive run and parses JSONL usage", async () => {
    const files = await fixture(`
      const args = process.argv.slice(2);
      const prompt = await new Response(Bun.stdin.stream()).text();
      await Bun.write(process.env.CAPTURE!, JSON.stringify({ args, prompt }));
      const schema = await Bun.file(args[args.indexOf("--output-schema") + 1]).json();
      const validateSchema = (node, location = "root") => {
        if (!node || typeof node !== "object") return;
        if (node.const !== undefined && node.type === undefined) {
          throw new Error(location + " uses const without an explicit type");
        }
        if (node.type === "object") {
          if (node.additionalProperties !== false) {
            throw new Error(location + " must forbid additional properties");
          }
          const properties = Object.keys(node.properties ?? {});
          const required = new Set(node.required ?? []);
          if (properties.some((property) => !required.has(property))) {
            throw new Error(location + " has an optional property");
          }
          for (const [name, property] of Object.entries(node.properties ?? {})) {
            validateSchema(property, location + "." + name);
          }
        }
        if (node.type === "array") validateSchema(node.items, location + "[]");
      };
      validateSchema(schema);
      const output = args[args.indexOf("-o") + 1];
      await Bun.write(output, JSON.stringify({
        version: 1,
        outcome: "success",
        status: "done",
        summary: "implemented",
        reason: null,
        metrics: { tests: 4 },
        artifacts: []
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-123" }));
      console.log(JSON.stringify({
        type: "item.completed",
        item: { id: "item-1", type: "command_execution", command: "bun test", status: "completed" }
      }));
      console.log(JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 25 }
      }));
    `);
    const events: unknown[] = [];

    const result = await runCodex({
      command: files.executable,
      workspace: files.workspace,
      artifactsDirectory: files.artifacts,
      prompt: "Implement the issue",
      model: "gpt-test",
      effort: "high",
      sandbox: "workspace-write",
      automaticApprovals: true,
      mcp: {
        command: "bun",
        args: ["run", "/opt/conveyor/mcp.ts", "--context", "/tmp/context.json"],
      },
      env: { ...defaultRunVariables(), CAPTURE: files.capture },
      onEvent: (event) => events.push(event),
    });

    expect(result.stageResult).toMatchObject({ status: "done", summary: "implemented" });
    expect(result.sessionId).toBe("thread-123");
    const launched = (JSON.parse(await readFile(files.capture, "utf8")) as { args: string[] }).args;
    expect(launched.filter((arg) => arg === 'approval_policy="never"')).toHaveLength(1);
    expect(launched.filter((arg) => arg.startsWith("approvals_reviewer="))).toEqual(['approvals_reviewer="auto_review"']);
    expect(launched).not.toContain("--full-auto");
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      cachedTokens: 60,
    });
    expect(result.cost.source).toBe("unavailable");
    expect(events).toHaveLength(3);
    const resultFile = (await readdir(files.artifacts)).find((entry) => entry.startsWith("codex-result-"));
    expect(resultFile).toBeDefined();
    expect(JSON.parse(await readFile(path.join(files.artifacts, resultFile!), "utf8"))).toMatchObject({ summary: "implemented" });

    const invocation = JSON.parse(await readFile(files.capture, "utf8")) as {
      args: string[];
      prompt: string;
    };
    expect(invocation.prompt).toBe("Implement the issue");
    expect(invocation.args).toContain("--json");
    expect(invocation.args).toContain("--output-schema");
    expect(invocation.args).not.toContain("--approve-for-me");
    expect(invocation.args[invocation.args.indexOf("--sandbox") + 1]).toBe("danger-full-access");
    expect(invocation.args).not.toContain("--full-auto");
    expect(invocation.args).toContain('mcp_servers.conveyor.required=true');
    expect(invocation.args).toContain(
      'mcp_servers.conveyor.default_tools_approval_mode="approve"',
    );
  });

  test("resumes a session with only the options exec resume accepts and persists by default only when asked", async () => {
    const files = await fixture(`
      const args = process.argv.slice(2);
      const prompt = await new Response(Bun.stdin.stream()).text();
      await Bun.write(process.env.CAPTURE!, JSON.stringify({ args, prompt }));
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "continued", reason: null, metrics: {}, artifacts: []
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-123" }));
    `);
    const base = {
      command: files.executable, workspace: files.workspace, artifactsDirectory: files.artifacts,
      prompt: "The answer is 42", model: "gpt-test", effort: "high" as const,
      sandbox: "workspace-write" as const, automaticApprovals: true,
      mcp: { command: "bun", args: ["mcp.ts"] }, env: { ...defaultRunVariables(), CAPTURE: files.capture },
    };
    const capture = async () => JSON.parse(await readFile(files.capture, "utf8")) as { args: string[]; prompt: string };

    await runCodex({ ...base, resumeSessionId: "sess-9", persistSession: true });
    const resumed = await capture();
    expect(resumed.prompt).toBe("The answer is 42");
    expect(resumed.args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(resumed.args.slice(-2)).toEqual(["sess-9", "-"]);
    for (const rejected of ["-C", "--color", "--sandbox", "--approve-for-me", "--ephemeral", "--skip-git-repo-check"]) {
      expect(resumed.args).not.toContain(rejected);
    }
    expect(resumed.args).toContain('sandbox_mode="danger-full-access"');
    expect(resumed.args).toContain("--output-schema");
    expect(resumed.args).toContain('mcp_servers.conveyor.required=true');

    await runCodex(base);
    expect((await capture()).args).toContain("--ephemeral");
    await runCodex({ ...base, persistSession: true });
    const persisted = await capture();
    expect(persisted.args).not.toContain("--ephemeral");
    expect(persisted.args[1]).not.toBe("resume");
  });

  const TRUST_CHECKING_FAKE = `
      const args = process.argv.slice(2);
      await Bun.write(process.env.CAPTURE!, JSON.stringify({ args }));
      if (!args.includes("--skip-git-repo-check")) {
        console.error("Not inside a trusted directory and --skip-git-repo-check was not specified.");
        process.exit(1);
      }
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: []
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-1" }));
    `;

  test("a fresh run outside a Git checkout skips the trusted-directory check", async () => {
    const files = await fixture(TRUST_CHECKING_FAKE);
    expect(await Bun.file(path.join(files.workspace, ".git")).exists()).toBe(false);
    const result = await runCodex({
      command: files.executable, workspace: files.workspace, artifactsDirectory: files.artifacts,
      prompt: "go", sandbox: "read-only", automaticApprovals: false, persistSession: false,
      mcp: { command: "bun", args: ["mcp.ts"] }, env: { ...defaultRunVariables(), CAPTURE: files.capture },
    });
    expect(result.stageResult.outcome).toBe("success");
    const { args } = JSON.parse(await readFile(files.capture, "utf8")) as { args: string[] };
    expect(args.filter((arg) => arg === "--skip-git-repo-check")).toHaveLength(1);
    expect(args.slice(0, 4)).toEqual(["exec", "--json", "--color", "never"]);
    expect(args[args.indexOf("-C") + 1]).toBe(files.workspace);
  });

  test("a fresh run inside a Git checkout still works with the flag", async () => {
    const files = await fixture(TRUST_CHECKING_FAKE);
    const init = Bun.spawnSync(["git", "init", "-q", files.workspace]);
    expect(init.exitCode).toBe(0);
    const result = await runCodex({
      command: files.executable, workspace: files.workspace, artifactsDirectory: files.artifacts,
      prompt: "go", sandbox: "read-only", automaticApprovals: false,
      mcp: { command: "bun", args: ["mcp.ts"] }, env: { ...defaultRunVariables(), CAPTURE: files.capture },
    });
    expect(result.stageResult.outcome).toBe("success");
    const { args } = JSON.parse(await readFile(files.capture, "utf8")) as { args: string[] };
    expect(args).toContain("--skip-git-repo-check");
  });

  test("network and writable roots become Codex sandbox overrides, on new and resumed runs alike", async () => {
    const files = await fixture(`
      const args = process.argv.slice(2);
      await Bun.write(process.env.CAPTURE!, JSON.stringify({ args }));
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: []
      }));
    `);
    const base = {
      command: files.executable, workspace: files.workspace, artifactsDirectory: files.artifacts, prompt: "p",
      sandbox: "workspace-write" as const, automaticApprovals: true,
      mcp: { command: "bun", args: ["mcp.ts"] }, env: { ...defaultRunVariables(), CAPTURE: files.capture },
    };
    const args = async () => (JSON.parse(await readFile(files.capture, "utf8")) as { args: string[] }).args;
    // CI puts disposable fixtures in /tmp, which is deliberately not a permitted extra root.
    // Use existing repository directories here so this exercises the authorized-root contract.
    const worktreeRoot = process.cwd();
    const cacheRoot = path.join(worktreeRoot, "src");
    const access = { network: true, writableRoots: [worktreeRoot, cacheRoot] };
    // The run's own home and temp directory follow the configured roots.
    const roots = async () => JSON.parse((await args()).find((arg) => arg.startsWith("sandbox_workspace_write.writable_roots="))!.split("=")[1]!) as string[];
    const expected = [
      'web_search="live"',
      "sandbox_workspace_write.network_access=true",
      "sandbox_workspace_write.exclude_slash_tmp=true",
    ];

    for (const input of [{ ...base, ...access }, { ...base, ...access, resumeSessionId: "sess-1" }]) {
      await runCodex(input);
      const got = await args();
      for (const override of expected) expect(got[got.indexOf(override) - 1]).toBe("-c");
      const [git, cache, home, tmp, ...rest] = await roots();
      expect([git, cache, home, tmp, rest]).toEqual([
        resolveFilesystemPath(worktreeRoot),
        resolveFilesystemPath(cacheRoot),
        resolveFilesystemPath(path.join(files.artifacts, "home")),
        resolveFilesystemPath(tmp!),
        [],
      ]);
      expect(path.basename(tmp!)).toStartWith("conveyor-run-");
    }

    await runCodex({ ...base, ...access, sandbox: "read-only", automaticApprovals: false });
    const readOnly = await args();
    expect(readOnly).toContain('web_search="live"');
    expect(readOnly.some((arg) => arg.startsWith("sandbox_workspace_write."))).toBe(false);

    await runCodex(base);
    const plain = await args();
    expect(plain.some((arg) => arg.startsWith("web_search") || arg.startsWith("sandbox_workspace_write.network_access"))).toBe(false);
    expect((await roots())[0]).toBe(resolveFilesystemPath(path.join(files.artifacts, "home")));
  });

  test("reuses an item scratch directory, rejects host temporary roots, and omits missing optional roots", async () => {
    const files = await fixture(`
      const args = process.argv.slice(2);
      await Bun.write(process.env.TMPDIR + "/from-agent", "available later");
      await Bun.write(process.env.CAPTURE!, JSON.stringify({ args, tmpdir: process.env.TMPDIR }));
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: []
      }));
    `);
    const scratch = path.join(files.directory, "workspace.tmp");
    await mkdir(scratch);
    const input = {
      command: files.executable, workspace: files.workspace, artifactsDirectory: files.artifacts,
      prompt: "p", sandbox: "workspace-write" as const, automaticApprovals: true,
      mcp: { command: "bun", args: ["mcp.ts"] }, env: { ...defaultRunVariables(), CAPTURE: files.capture },
      temporaryDirectory: scratch,
    };

    await runCodex(input);
    const captured = JSON.parse(await readFile(files.capture, "utf8")) as { args: string[]; tmpdir: string };
    expect(captured.tmpdir).toBe(scratch);
    expect(await readFile(path.join(scratch, "from-agent"), "utf8")).toBe("available later");
    const roots = JSON.parse(captured.args.find((arg) => arg.startsWith("sandbox_workspace_write.writable_roots="))!.split("=")[1]!) as string[];
    expect(roots).toContain(scratch);

    await expect(runCodex({ ...input, writableRoots: ["/tmp"] })).rejects.toThrow("host /tmp");

    const hostTmpAlias = path.join(files.directory, "host-tmp");
    await symlink("/tmp", hostTmpAlias);
    await expect(runCodex({ ...input, writableRoots: [hostTmpAlias] })).rejects.toThrow("host /tmp");
    await expect(runCodex({ ...input, writableRoots: [path.join(hostTmpAlias, "missing")] })).resolves.toBeDefined();
  });

  test("extra Codex settings and MCP servers become overrides on new and resumed runs; extra servers are optional", async () => {
    const files = await fixture(`
      const args = process.argv.slice(2);
      await Bun.write(process.env.CAPTURE!, JSON.stringify({ args }));
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: []
      }));
    `);
    const base = {
      command: files.executable, workspace: files.workspace, artifactsDirectory: files.artifacts, prompt: "p",
      sandbox: "workspace-write" as const, automaticApprovals: true,
      mcp: { command: "bun", args: ["mcp.ts"] }, env: { ...defaultRunVariables(), CAPTURE: files.capture },
    };
    const args = async () => (JSON.parse(await readFile(files.capture, "utf8")) as { args: string[] }).args;
    const extensions = {
      config: { model_auto_compact_token_limit: 80000, model_verbosity: "low", hide_agent_reasoning: true },
      mcpServers: {
        serena: { command: "serena", args: ["start-mcp-server", "--project-from-cwd"], env: { SERENA_HOME: "/home/u/.serena" }, startupTimeoutSec: 60, enabledTools: ["find_symbol", "get_symbols_overview"] },
        plain: { command: "idx", args: [], env: {} },
      },
    };
    const expected = [
      "model_auto_compact_token_limit=80000",
      'model_verbosity="low"',
      "hide_agent_reasoning=true",
      'mcp_servers.serena.command="serena"',
      'mcp_servers.serena.args=["start-mcp-server","--project-from-cwd"]',
      'mcp_servers.serena.env={SERENA_HOME="/home/u/.serena"}',
      "mcp_servers.serena.startup_timeout_sec=60",
      'mcp_servers.serena.enabled_tools=["find_symbol","get_symbols_overview"]',
      'mcp_servers.serena.default_tools_approval_mode="approve"',
      'mcp_servers.plain.command="idx"',
      "mcp_servers.plain.args=[]",
    ];
    for (const input of [{ ...base, ...extensions }, { ...base, ...extensions, resumeSessionId: "sess-1" }]) {
      await runCodex(input);
      const got = await args();
      for (const override of expected) expect(got[got.indexOf(override) - 1]).toBe("-c");
      expect(got.some((arg) => arg.startsWith("mcp_servers.serena.required") || arg.startsWith("mcp_servers.plain.env") || arg.startsWith("mcp_servers.plain.enabled_tools"))).toBe(false);
      expect(got).toContain("mcp_servers.conveyor.required=true");
    }
  });

  test("classifies usage-limit failures for automatic retry", async () => {
    const files = await fixture(`
      console.error("You have hit your usage limit. Try again later.");
      process.exit(1);
    `);

    try {
      await runCodex({
        command: files.executable,
        workspace: files.workspace,
        artifactsDirectory: files.artifacts,
        prompt: "Implement",
        sandbox: "workspace-write",
        automaticApprovals: true,
        mcp: { command: "bun", args: ["mcp.ts"] },
      });
      throw new Error("expected Codex failure");
    } catch (error) {
      expect(error).toBeInstanceOf(CodexRunnerError);
      expect(error).toMatchObject({ kind: "usage-limit", exitCode: 1 });
    }
  });

  const APPROVAL_WARNING = "WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.";
  const REFRESH_NOISE = "ERROR codex_login::auth::manager: Failed to refresh token status=401 Unauthorized";

  test("approval settings follow the harness: none without automaticApprovals, fresh or resumed", async () => {
    for (const resumeSessionId of [undefined, "sess-9"]) {
      const files = await fixture(`
        const args = process.argv.slice(2);
        await new Response(Bun.stdin.stream()).text();
        await Bun.write(process.env.CAPTURE, JSON.stringify({ args }));
        await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({ version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: [] }));
      `);
      await runCodex({ ...runInput(files), automaticApprovals: false, ...(resumeSessionId ? { resumeSessionId, persistSession: true } : {}), env: { ...defaultRunVariables(), CAPTURE: files.capture } });
      const args = (JSON.parse(await readFile(files.capture, "utf8")) as { args: string[] }).args;
      expect(args.some((arg) => arg.startsWith("approval_policy="))).toBe(false);
    }
  });

  describe("resuming a thread saved with a human approval reviewer", () => {
    // The fake honours the saved record unless the launch overrides the reviewer, like Codex.
    const honouring = `
      const args = process.argv.slice(2);
      await new Response(Bun.stdin.stream()).text();
      const id = args[args.length - 2];
      const saved = await Bun.file(process.env.CODEX_HOME + "/sessions/2026/rollout-" + id + ".jsonl").text();
      let reviewer = JSON.parse(saved.split("\\n")[0]).approvals_reviewer;
      args.forEach((arg, index) => { if (args[index - 1] === "-c" && arg.startsWith("approvals_reviewer=")) reviewer = JSON.parse(arg.slice("approvals_reviewer=".length)); });
      if (reviewer === "user") {
        console.error(${JSON.stringify("WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.")});
        process.exit(1);
      }
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({ version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: [] }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
    `;
    async function resumed(automaticApprovals: boolean) {
      const files = await fixture(honouring);
      const home = path.join(files.directory, "codex-home");
      await mkdir(path.join(home, "sessions", "2026"), { recursive: true });
      await writeFile(path.join(home, "sessions", "2026", "rollout-sess-human.jsonl"), `${JSON.stringify({ approvals_reviewer: "user" })}\n`);
      return runCodex({ ...runInput(files), automaticApprovals, resumeSessionId: "sess-human", persistSession: true, env: { ...defaultRunVariables(), CODEX_HOME: home } });
    }

    test("continues without asking when automaticApprovals is true", async () => {
      const result = await resumed(true);
      expect(result.stageResult.status).toBe("done");
      expect(result.sessionId).toBe("sess-human");
    });

    test("is rejected for approval when automaticApprovals is false", async () => {
      await expect(resumed(false)).rejects.toMatchObject({ kind: "process", message: expect.stringContaining("configured to ask a human for approval") });
    });
  });

  const failing = (stdout: string, stderr: string) => `
    await new Response(Bun.stdin.stream()).text();
    console.error(${JSON.stringify(stderr)});
    ${stdout ? `console.log(${JSON.stringify(stdout)});` : ""}
    process.exit(1);
  `;
  const limitEvent = (text: string) => `${JSON.stringify({ type: "error", message: text })}\n${JSON.stringify({ type: "turn.failed", error: { message: text } })}`;
  const LIMIT = "You've hit your usage limit. Upgrade to Pro, or try again at Dec 22nd, 2026 9:30 PM.";

  test("a usage-limit exit stays a usage-limit failure beside the 401 and the approval warning, in stdout or stderr, and names the reset", async () => {
    const noise = `${REFRESH_NOISE}\n${"x".repeat(5000)}\n${APPROVAL_WARNING}`;
    for (const [stdout, stderr] of [[limitEvent(LIMIT), noise], [limitEvent(LIMIT), `${REFRESH_NOISE}\n${APPROVAL_WARNING}`], ["", `${noise}\n${LIMIT}`]] as const) {
      const files = await fixture(failing(stdout, stderr));
      const error = await runCodex(runInput(files)).catch((caught) => caught);
      expect(error).toBeInstanceOf(CodexRunnerError);
      expect(error).toMatchObject({ kind: "usage-limit", exitCode: 1 });
      expect(error.message).toContain("Dec 22nd, 2026 9:30 PM");
    }
  });

  test("the 401 and the approval warning alone are a login failure, not a usage limit or a process failure", async () => {
    const files = await fixture(failing("", `${REFRESH_NOISE}\n${APPROVAL_WARNING}`));
    await expect(runCodex(runInput(files))).rejects.toMatchObject({ kind: "login", exitCode: 1 });
    const other = await fixture(failing("", "something else broke"));
    await expect(runCodex(runInput(other))).rejects.toMatchObject({ kind: "process" });
  });

  const runInput = (files: Awaited<ReturnType<typeof fixture>>) => ({
    command: files.executable,
    workspace: files.workspace,
    artifactsDirectory: files.artifacts,
    prompt: "Implement",
    sandbox: "workspace-write" as const,
    automaticApprovals: true,
    mcp: { command: "bun", args: ["mcp.ts"] },
  });

  test("a structured result that fails validation is an invalid-result error carrying the session id", async () => {
    const files = await fixture(`
      const args = process.argv.slice(2);
      await new Response(Bun.stdin.stream()).text();
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "failure", status: "blocked", summary: "x", reason: null, metrics: {}, artifacts: []
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-invalid" }));
    `);

    await expect(runCodex(runInput(files))).rejects.toMatchObject({
      kind: "invalid-result",
      sessionId: "thread-invalid",
      message: expect.stringContaining("structured output failed validation"),
    });
  });

  describe("a failure's stop explanation", () => {
    const explanation = { cause: "The database migration needs a decision.", options: [
  { label: "Use the old table", description: "Keeps the old schema.", recommended: true, recommendedReason: "Smallest change." },
  { label: "Rename it", description: "Renames the table.", recommended: false, recommendedReason: null },
  { label: "Split it", description: "Two tables.", recommended: false, recommendedReason: null },
] };
    const option = (label: string, recommended: boolean) => ({ label, description: `${label} does this.`, recommended, recommendedReason: recommended ? "Why." : null });
    const resultFile = (extra: Record<string, unknown>) => `
      const args = process.argv.slice(2);
      await new Response(Bun.stdin.stream()).text();
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "failure", status: "blocked", summary: "s", reason: "r", metrics: {}, artifacts: [], ...${JSON.stringify(extra)}
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-x" }));
    `;

    test("AC-14.3: the run envelope carries the stop explanation", async () => {
      const envelope = await runCodex(runInput(await fixture(resultFile({ stopExplanation: explanation }))));
      expect(envelope.stageResult.stopExplanation).toEqual(explanation);
    });

    test("AC-19.2: a failure with a null stop explanation still produces an envelope", async () => {
      const envelope = await runCodex(runInput(await fixture(resultFile({ stopExplanation: null }))));
      expect(envelope.stageResult).toMatchObject({ outcome: "failure", status: "blocked", reason: "r" });
      expect(envelope.stageResult.stopExplanation ?? null).toBeNull();
    });

    /** The run of a result whose stop explanation is refused: an invalid-result error with the session id and the validation message. */
    const refused = async (options: unknown[], expected: string) => {
      const files = await fixture(resultFile({ stopExplanation: { cause: "c", options } }));
      const error = await runCodex(runInput(files)).then(() => null, (thrown: unknown) => thrown);
      expect(error).toMatchObject({ kind: "invalid-result", sessionId: "thread-x" });
      expect((error as Error).message).toMatch(/structured output failed validation.*stopExplanation\.options/s);
      expect((error as Error).message).toContain(expected);
    };

    test("AC-15.2: one option is an invalid-result error carrying the validation message", () => refused([option("A", true)], "at least two"));
    test("AC-16.2: five options are an invalid-result error carrying the validation message", () =>
      refused([option("A", true), option("B", false), option("C", false), option("D", false), option("E", false)], "at most four"));
    test("AC-17.2: no recommended option is an invalid-result error carrying the validation message", () => refused([option("A", false), option("B", false)], "recommend"));
    test("AC-18.2: two recommended options are an invalid-result error carrying the validation message", () => refused([option("A", true), option("B", true)], "recommend"));
  });

  test("a malformed JSONL stream stays a protocol error", async () => {
    const files = await fixture(`
      await new Response(Bun.stdin.stream()).text();
      console.log("this is not json");
    `);

    await expect(runCodex(runInput(files))).rejects.toMatchObject({ kind: "protocol" });
  });
  const commandEvents = (output: string, exitCode: number) => `
      const args = process.argv.slice(2);
      await new Response(Bun.stdin.stream()).text();
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: []
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "t" }));
      console.log(JSON.stringify({ type: "item.completed", item: { id: "i", type: "command_execution", command: "ls", aggregated_output: ${JSON.stringify(output)}, exit_code: ${exitCode}, status: "failed" } }));
  `;

  test("a command that cannot start in the sandbox is a sandbox error naming it, and the result is not returned", async () => {
    const files = await fixture(commandEvents("bwrap: No permissions to create a new namespace\n", 1));
    await expect(runCodex(runInput(files))).rejects.toMatchObject({
      kind: "sandbox",
      message: expect.stringContaining("bwrap: No permissions to create a new namespace"),
    });
  });

  test("an ordinary failing command still returns the agent's result", async () => {
    const files = await fixture(commandEvents("ls: cannot access 'x': No such file or directory\n", 2));
    await expect(runCodex(runInput(files))).resolves.toMatchObject({ stageResult: { status: "done" } });
  });
});
