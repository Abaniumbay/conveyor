import { afterEach, describe, expect, test } from "bun:test";

import net from "node:net";
import path from "node:path";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import {
  claudeCodeChecks, judgeLiveOutput, judgePiLiveOutput, liveCommand, liveArguments, liveFilesystemOptions, NOT_SIGNED_IN, liveHosts, liveModeNote, livePrompt, loadCheckConfig,
  PI_PROBE_PREFIX, piChecks, piCredentialCommand, piLiveArguments, piLiveCommands, piLivePrompt, runLiveClaudeCheck, runLivePiCheck, runPiCheck, unlistedHost,
  dockerSocketChecks, restoreSteps, runSandboxedCheck,
} from "../../scripts/check-agent-egress";
import { agentLaunchCommand } from "../../src/isolation/agent-filesystem";
import { piProcessVariables } from "../../src/plugins/pi/pi";
import { installFakePi } from "../support/fake-pi";
import type { AgentContainer } from "../../src/isolation/agent-container";
import { resolveFilesystemPath } from "../../src/core/paths";
import { ENGINES, fakeEngines, IMAGE, mountsOf, valueOf } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { resolveBash } from "../../src/isolation/environment";

describe("restoreSteps", () => {
  test("uses an empty task-scoped cache for every ecosystem", () => {
    const steps = restoreSteps(["package-lock.json", "pubspec.yaml", "App.csproj", "gradlew", "requirements.txt"], "/scratch");
    expect(steps.map((step) => step.name)).toEqual(["npm", "flutter", "dotnet", "gradle", "pip"]);
    expect(steps[0]!.argv).toEqual(["npm", "ci", "--cache", "/scratch/npm"]);
    expect(steps[1]!.env).toEqual({ PUB_CACHE: "/scratch/pub" });
    expect(steps[2]!.argv).toContain("/scratch/nuget");
    expect(steps[3]!.argv).toEqual(["./gradlew", "--gradle-user-home", "/scratch/gradle", "help"]);
    expect(steps[4]!.argv).toContain("--no-cache-dir");
  });

  test("detects nothing for an unknown project", () => {
    expect(restoreSteps(["README.md"], "/scratch")).toEqual([]);
  });
});

describe("loadCheckConfig", () => {
  test("resolves builtin includes when the Conveyor home is given", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "egress-home-"));
    try {
      await mkdir(path.join(root, "config"), { recursive: true });
      const entrypoint = path.join(root, "config", "conveyor.yaml");
      await writeFile(entrypoint, `providers: !include builtin:providers.yaml
harnesses: !include builtin:harnesses.yaml
agents: !include builtin:agents.yaml
pipelines:
  delivery:
    stages: !include builtin:stages.yaml
repositories:
  app:
    items: github
    code: github
    ci: { mode: disabled }
    address: owner/app
    folder: ../repos/app
    pipeline: delivery
    agentEgress: { httpsHosts: [registry.npmjs.org] }
`);
      await expect(loadCheckConfig(entrypoint)).rejects.toThrow(/not available here/);
      const config = await loadCheckConfig(entrypoint, root);
      expect(config.repositories.app!.agentEgress?.httpsHosts).toEqual(["registry.npmjs.org"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("claudeCodeChecks", () => {
  const checks = claudeCodeChecks({ httpsHosts: ["registry.npmjs.org"], controlPlaneHosts: ["api.anthropic.com"] });
  const find = (text: string) => checks.find((check) => check.name.includes(text))!;

  test("the process reaches only its control-plane host and its commands only the allowed hosts", () => {
    expect(find("process reaches its control-plane host api.anthropic.com")).toMatchObject({ expectFailure: false });
    expect(find("process reaches its control-plane host").argv[2]).not.toContain("CLAUDE_CODE_SHELL_PREFIX");
    expect(find("process is refused non-control host registry.npmjs.org")).toMatchObject({ expectFailure: true });
    expect(find("command reaches allowed host registry.npmjs.org").argv[2]).toStartWith(`"$CLAUDE_CODE_SHELL_PREFIX" 'curl`);
    expect(find("command is refused the control-plane host")).toMatchObject({ expectFailure: true });
  });

  test("checks an unlisted host and direct IP denials for commands and the credential separation", () => {
    expect(find("command: unlisted api.github.com is refused").expectFailure).toBe(true);
    expect(find("command: direct IP connection is refused").argv[2]).toContain("--noproxy");
    expect(find("process: unlisted api.github.com is refused").expectFailure).toBe(true);
    expect(find("does not receive the control-plane credential").expectFailure).toBe(false);
  });
});

describe("unlistedHost", () => {
  test("is api.github.com unless the configuration lists it, then example.com", () => {
    expect(unlistedHost({ httpsHosts: ["registry.npmjs.org"], controlPlaneHosts: [] })).toBe("api.github.com");
    expect(unlistedHost({ httpsHosts: ["api.github.com"], controlPlaneHosts: [] })).toBe("example.com");
    expect(unlistedHost({ httpsHosts: [], controlPlaneHosts: ["api.github.com"] })).toBe("example.com");
  });

  test("probes the host the operator did not list", () => {
    const checks = piChecks({ httpsHosts: ["registry.npmjs.org"], controlPlaneHosts: ["api.github.com", "api.githubcopilot.com"], unset: [] });
    expect(checks.find((check) => check.name === "pi process: unlisted example.com is refused")).toMatchObject({ expectFailure: true });
    expect(checks.some((check) => check.name.includes("unlisted api.github.com"))).toBe(false);
  });
});

describe("claudeCodeChecks calling convention", () => {
  test("every prefixed probe passes the prefix exactly one quoted argument", () => {
    const prefixed = claudeCodeChecks({ httpsHosts: ["registry.npmjs.org"], controlPlaneHosts: ["api.anthropic.com"] }).filter((check) => check.argv[2]!.includes("CLAUDE_CODE_SHELL_PREFIX"));
    expect(prefixed.length).toBeGreaterThan(4);
    for (const check of prefixed) expect(check.argv[2]).toMatch(/^"\$CLAUDE_CODE_SHELL_PREFIX" '(?:[^']|'\\'')*'$/);
  });
});

describe("live Claude Code check", () => {
  const hosts = { allowed: "registry.fake.test", refused: "api.github.com" };
  const events = (allowedError: boolean, refusedError: boolean) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: liveCommand(hosts.allowed) } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: allowedError }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: liveCommand(hosts.refused) } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: refusedError }] } },
  ].map((event) => JSON.stringify(event)).join("\n");

  test("picks an allowed non-control host and a refused host outside httpsHosts", () => {
    expect(liveHosts({ httpsHosts: ["api.github.com", "registry.npmjs.org"], controlPlaneHosts: ["api.anthropic.com"] })).toEqual({ allowed: "api.github.com", refused: "example.com" });
    expect(liveHosts({ httpsHosts: ["api.anthropic.com"], controlPlaneHosts: ["api.anthropic.com"] })).toBeUndefined();
    expect(livePrompt(hosts)).toContain(`https://${hosts.refused}`);
    expect(liveArguments()).toContain("stream-json");
  });

  test("passes only when the allowed command succeeds and the refused one fails", () => {
    expect(judgeLiveOutput(events(false, true), hosts)).toEqual({ passed: true, problems: [] });
    expect(judgeLiveOutput(events(true, true), hosts).passed).toBe(false);
    expect(judgeLiveOutput(events(false, false), hosts).problems.join()).toContain("must be refused");
    expect(judgeLiveOutput("", hosts).problems).toHaveLength(2);
  });

  const notSignedInOutput = [
    { type: "system", subtype: "init" },
    { type: "assistant", message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] }, error: "authentication_failed" },
    { type: "result", is_error: true, result: "Not logged in · Please run /login" },
  ].map((event) => JSON.stringify(event)).join("\n");

  test("reports a Claude CLI that is not signed in, not a missing Bash command", () => {
    const verdict = judgeLiveOutput(notSignedInOutput, hosts);
    expect(verdict).toEqual({ passed: false, problems: [NOT_SIGNED_IN] });
    expect(NOT_SIGNED_IN).toBe("the Claude Code CLI is not signed in");
    expect(verdict.problems.join()).not.toContain("no completed Bash command");
    expect(judgeLiveOutput("", hosts).problems.join()).toContain("no completed Bash command");
  });

  describe("launch environment", () => {
    const parts = async () => {
      const root = await mkdtemp(path.join(tmpdir(), "live-env-"));
      const dirs = Object.fromEntries(["workspace", "artifacts", "home", "scratch", "config", "service/.claude"].map((name) => [name, path.join(root, name)]));
      await Promise.all(Object.values(dirs).map((dir) => mkdir(dir, { recursive: true })));
      return { root, dirs };
    };
    const common = (dirs: Record<string, string>) => ({ cli: "/bin/sh", base: { PATH: "/usr/bin:/bin" }, workspace: dirs.workspace!, artifacts: dirs.artifacts!, home: dirs.home!, scratch: dirs.scratch! });

    test("passes the runner's configDir as CLAUDE_CONFIG_DIR and mounts it writable", async () => {
      const { root, dirs } = await parts();
      try {
        const options = liveFilesystemOptions({ ...common(dirs), configDir: dirs.config!, serviceHome: path.join(root, "service") });
        expect(options.env.CLAUDE_CONFIG_DIR).toBe(dirs.config!);
        expect(options.env.HOME).toBe(dirs.home!);
        expect(options.writable).toEqual([dirs.config!]);
      } finally { await rm(root, { recursive: true, force: true }); }
    });

    test("falls back to the service account's ~/.claude without a configDir", async () => {
      const { root, dirs } = await parts();
      try {
        const options = liveFilesystemOptions({ ...common(dirs), serviceHome: path.join(root, "service") });
        expect(options.env.CLAUDE_CONFIG_DIR).toBe(dirs["service/.claude"]!);
        expect(options.writable).toEqual([dirs["service/.claude"]!]);
      } finally { await rm(root, { recursive: true, force: true }); }
    });

    test("passes the OAuth token and API key from the environment", async () => {
      const { root, dirs } = await parts();
      try {
        const options = liveFilesystemOptions({ ...common(dirs), serviceHome: root, credentials: { CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key" } });
        expect(options.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key" });
      } finally { await rm(root, { recursive: true, force: true }); }
    });

    test("names the command and the PATH searched when the runner command is not installed", async () => {
      const { root, dirs } = await parts();
      try {
        const options = liveFilesystemOptions({ ...common(dirs), cli: "claude-missing", configDir: dirs.config!, base: { PATH: "/nowhere/bin" } });
        expect(() => agentLaunchCommand(options)).toThrow(/not installed: claude-missing \(searched PATH: \/nowhere\/bin\)/);
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  });

  test("ignores commands the CLI changed from the ones it was asked to run", () => {
    const call = (id: string, command: string, isError: boolean) => [
      { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] } },
    ];
    const swapped = [...call("a", `echo ${hosts.allowed}`, false), ...call("b", `echo ${hosts.refused}; exit 1`, true)].map((event) => JSON.stringify(event)).join("\n");
    const verdict = judgeLiveOutput(swapped, hosts);
    expect(verdict.passed).toBe(false);
    expect(verdict.problems).toHaveLength(2);
  });
});

describe("runSandboxedCheck in a container", () => {
  const cleanups: Array<() => Promise<unknown> | unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function run(engine: "docker" | "podman", behaviour: string, check: Parameters<typeof runSandboxedCheck>[0]["check"]) {
    const fake = await fakeEngines(cleanups);
    await fake.behave(behaviour);
    const directory = await shortTemporaryDirectory("egress-chk-", { socketPath: "net/data.sock", visibleInSandbox: true });
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const cwd = path.join(directory, "cwd");
    await mkdir(cwd);
    const container: AgentContainer = { engine, ...(engine === "podman" ? { ociRuntime: "crun" } : {}), image: { reference: IMAGE, pull: "missing" }, graceMs: 30_000, readyTimeoutMs: 30_000, stateLocations: [] };
    const result = await runSandboxedCheck({ check, cwd, base: { PATH: process.env.PATH ?? "" }, container, egress: { httpsHosts: [] }, scratch: directory });
    return { fake, result, cwd };
  }

  test.each(ENGINES)("AC-3.4: the probe starts in a container of the image (%s) and its exit status decides the check", async (engine) => {
    const refused = await run(engine, "status=7", { argv: ["sh", "-c", "probe"], expectFailure: true });
    expect(refused.result).toMatchObject({ passed: true, exitCode: 7 });
    const [argv] = await refused.fake.runs();
    expect(argv).toContain(IMAGE);
    expect(valueOf(argv!, "--network")).toMatch(/^container:/);
    expect(mountsOf(argv!).some((mount) => mount.source === resolveFilesystemPath(refused.cwd))).toBe(true);
    expect(await refused.fake.holders()).toHaveLength(1);
    expect(refused.fake.containers()).toEqual([]);
    const allowed = await run(engine, "status=0", { argv: ["sh", "-c", "probe"], expectFailure: false });
    expect(allowed.result).toMatchObject({ passed: true, exitCode: 0 });
    const wrong = await run(engine, "status=0", { argv: ["sh", "-c", "probe"], expectFailure: true });
    expect(wrong.result).toMatchObject({ passed: false, exitCode: 0 });
  });

  test("AC-3.4: a probe that cannot get a container is an error before anything runs", async () => {
    const fake = await fakeEngines(cleanups);
    await fake.flag("fail-network");
    const directory = await shortTemporaryDirectory("egress-chk-", { socketPath: "net/data.sock", visibleInSandbox: true });
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const container: AgentContainer = { engine: "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 30_000, readyTimeoutMs: 30_000, stateLocations: [] };
    await expect(runSandboxedCheck({ check: { argv: ["sh"], expectFailure: false }, cwd: directory, base: {}, container, egress: { httpsHosts: [] }, scratch: directory })).rejects.toThrow();
    expect(await fake.runs()).toEqual([]);
  });
});

describe("liveModeNote", () => {
  test("states the real CLI was not exercised without --live and prints nothing with it", () => {
    expect(liveModeNote(false)).toMatch(/real Claude Code CLI was not exercised.*--live/);
    expect(liveModeNote(true)).toBeUndefined();
  });
});

describe("pi checks", () => {
  const unset = ["PI_CODING_AGENT_DIR", "EXAMPLE_API_KEY"];
  const checks = piChecks({ httpsHosts: ["registry.npmjs.org"], controlPlaneHosts: ["api.anthropic.com"], unset });
  const find = (text: string) => checks.find((check) => check.name.includes(text))!;

  test("the process reaches only its control-plane host and its commands, run as pi runs them, only the allowed hosts", () => {
    expect(find("pi process reaches its control-plane host api.anthropic.com")).toMatchObject({ expectFailure: false });
    expect(find("pi process reaches its control-plane host").argv[2]).not.toContain(PI_PROBE_PREFIX);
    expect(find("pi process is refused non-control host registry.npmjs.org")).toMatchObject({ expectFailure: true });
    expect(find("pi command reaches allowed host registry.npmjs.org").argv[2]).toBe(`"$SHELL" -c "$${PI_PROBE_PREFIX}"'\ncurl -sS --max-time 15 -o /dev/null '\\''https://registry.npmjs.org'\\'''`);
    expect(find("pi command is refused the control-plane host")).toMatchObject({ expectFailure: true });
    expect(find("pi command: unlisted api.github.com is refused").expectFailure).toBe(true);
    expect(find("pi command: direct IP connection is refused").argv[2]).toContain("--noproxy");
    expect(find("pi process: unlisted api.github.com is refused").expectFailure).toBe(true);
  });

  test("a command must lose pi's agent directory, the runner's credentials and the control-plane credential", () => {
    expect(piCredentialCommand(unset)).toBe('test -z "${PI_CODING_AGENT_DIR+x}${EXAMPLE_API_KEY+x}" && case "$HTTPS_PROXY" in *conveyor:*) exit 1;; esac');
    expect(find("does not receive the agent directory").argv[2]).toContain(piCredentialCommand(unset));
    expect(find("does not receive the agent directory").expectFailure).toBe(false);
  });

  test("states the real pi CLI was not exercised without --live", () => {
    expect(liveModeNote(false, "pi")).toMatch(/real pi CLI was not exercised.*--live before turning on agentEgress for pi agents/);
  });
});

describe("live pi check", () => {
  const hosts = { allowed: "registry.fake.test", refused: "api.github.com" };
  const commands = piLiveCommands({ hosts, control: "model.fake.test", unset: ["PI_CODING_AGENT_DIR"] });
  const events = (outcomes: boolean[], stopReason = "stop") => [
    ...commands.flatMap((entry, index) => [
      { type: "tool_execution_start", toolCallId: String(index), toolName: "bash", args: { command: entry.command } },
      { type: "tool_execution_end", toolCallId: String(index), toolName: "bash", isError: !outcomes[index] },
    ]),
    { type: "message_end", message: { role: "assistant", stopReason, errorMessage: stopReason === "error" ? "401 invalid x-api-key" : undefined } },
  ].map((event) => JSON.stringify(event)).join("\n");

  test("asks for an allowed, a refused and a control-plane host and the credential check, in that order", () => {
    expect(commands.map((entry) => [entry.command, entry.succeeds])).toEqual([
      [liveCommand("registry.fake.test"), true],
      [liveCommand("api.github.com"), false],
      [liveCommand("model.fake.test"), false],
      [piCredentialCommand(["PI_CODING_AGENT_DIR"]), true],
    ]);
    const prompt = piLivePrompt(commands);
    expect(prompt).toContain("exactly 4 times");
    expect(prompt).toContain(`3. ${liveCommand("model.fake.test")}`);
    expect(piLiveArguments({ provider: "anthropic", model: "claude-opus-5-5" })).toEqual(expect.arrayContaining(["--mode", "json", "--no-session", "--tools", "bash", "--provider", "anthropic", "--model", "claude-opus-5-5"]));
    expect(piLiveArguments({ provider: "anthropic" })).not.toContain("--provider");
  });

  test("passes only when the model answered and every command behaved as required", () => {
    expect(judgePiLiveOutput(events([true, false, false, true]), commands)).toEqual({ passed: true, problems: [] });
    expect(judgePiLiveOutput(events([true, true, false, true]), commands).problems).toEqual([`the bash command that is refused api.github.com succeeded: ${liveCommand("api.github.com")}`]);
    expect(judgePiLiveOutput(events([true, false, true, true]), commands).passed).toBe(false);
    expect(judgePiLiveOutput(events([true, false, false, false]), commands).problems.join()).toContain("does not receive pi's agent directory or credentials failed");
  });

  test("reports a model pi could not reach instead of missing commands", () => {
    expect(judgePiLiveOutput(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "401 invalid x-api-key" } }), commands))
      .toEqual({ passed: false, problems: ["pi did not reach its model: 401 invalid x-api-key"] });
    expect(judgePiLiveOutput("", commands).problems).toEqual(["pi did not reach its model"]);
  });

  test("ignores commands pi changed from the ones it was asked to run", () => {
    const changed = commands.map((entry, index) => [
      { type: "tool_execution_start", toolCallId: String(index), toolName: "bash", args: { command: `${entry.command} || true` } },
      { type: "tool_execution_end", toolCallId: String(index), toolName: "bash", isError: false },
    ]).flat().concat([{ type: "message_end", message: { role: "assistant", stopReason: "stop" } } as never]).map((event) => JSON.stringify(event)).join("\n");
    expect(judgePiLiveOutput(changed, commands).problems).toHaveLength(4);
  });
});
