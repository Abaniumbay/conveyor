import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Harness } from "../../src/harness/types";
import { EnvironmentChecker } from "../../src/environment/checker";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { runClaudeCode } from "../../src/plugins/claude-code/claude-code";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { claudeSessionProblem } from "../../src/plugins/claude-code/sessions";
import { runCodex } from "../../src/plugins/codex/codex";
import { codexSessionProblem } from "../../src/plugins/codex/home";
import { codexProfile } from "../../src/plugins/codex/profile";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { cliGit } from "../../src/workspace/git";
import { BRANCH, remoteWorld, type RemoteWorldOptions } from "./remote-world";
import { until } from "./worker-world";

const registry = createTaskRegistry();
export const SECRET = "the-real-login";

export interface AgentWorldOptions extends RemoteWorldOptions {
  mcpServers?: Record<string, unknown>;
  /** The harness's own timeout. */
  timeoutMs?: number;
  /** The run waits, before it starts, for the check of its environment on the worker it is placed on, as in the service. */
  environment?: boolean;
}

/** The item's `agent.run` with the real runners, whose executables run a shell script each test gives. */
export async function agentWorld(cleanups: (() => unknown)[], { mcpServers, timeoutMs, environment, ...options }: AgentWorldOptions = {}) {
  const w = await remoteWorld(cleanups, {
    harnesses: { "claude-code": "2.1.0", codex: "0.50.0" },
    ...options,
    agents: {
      kaveh: {}, reviewer: { extra: { workspaceAccess: "read-only" } }, codex: { harness: "codex" },
    },
    root: { ...(mcpServers ? { mcpServers } : {}), ...options.root },
  });
  const dir = (name: string) => path.join(w.base, name);
  const [bin, claudeConfig, codexHome] = ["harness-bin", "claude-config", "codex-home"].map(dir) as [string, string, string];
  await Promise.all([bin, claudeConfig, codexHome, dir("state/artifacts")].map((directory) => mkdir(directory, { recursive: true })));
  for (const name of ["claude", "codex"]) {
    await writeFile(path.join(bin, name), `#!/bin/sh\nset -e\necho started >> ${w.seen}/starts\n. ${dir("scenario.sh")}\n`);
    await chmod(path.join(bin, name), 0o755);
  }
  // First, so that a harness installed on this machine is never started.
  process.env.PATH = `${bin}:${process.env.PATH}`;
  await writeFile(path.join(claudeConfig, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: Date.now() + 86_400_000 } }));
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: SECRET }));
  const conveyor = dir("conveyor");
  await writeFile(conveyor, "#!/bin/sh\n");
  await chmod(conveyor, 0o755);
  const instructions = dir("instructions.md");
  await writeFile(instructions, "Do it.");
  for (const agent of Object.values(w.config.agents)) agent.instructions = instructions;

  const { store } = w;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: w.repository, configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title: "Fix it", body: "Body", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.recordWorkspace({ id: "w1", enrollmentId: store.activateEnrollment("i1").id, path: w.workspace, branch: BRANCH, status: "active" });

  // Conveyor's tools, at the socket the service serves them on.
  const toolCalls: string[] = [];
  const tools = Bun.serve({ unix: mcpSocketPath(w.config.settings.artifacts), fetch: async (request) => { toolCalls.push(await request.text()); return new Response("answered"); } });
  cleanups.push(() => tools.stop(true));

  const harnesses: Record<string, Harness> = {
    "claude-code": { id: "claude-code", capabilities: { sessionResume: true }, profile: claudeCodeProfile, sessionProblem: ({ sessionId }) => claudeSessionProblem({ sessionId, env: { CLAUDE_CONFIG_DIR: claudeConfig } }), run: (input) => runClaudeCode({ ...input, ...(timeoutMs ? { timeoutMs } : {}), env: { ...input.env, CLAUDE_CONFIG_DIR: claudeConfig } }) },
    codex: { id: "codex", capabilities: { sessionResume: true }, profile: codexProfile, sessionProblem: ({ sessionId }) => codexSessionProblem({ sessionId, env: { CODEX_HOME: codexHome } }), run: (input) => runCodex({ ...input, env: { ...input.env, CODEX_HOME: codexHome } }) },
  };
  const deps = {
    store, config: w.config, items: {}, git: cliGit, execution: w.execution,
    ...(environment ? { environment: new EnvironmentChecker({ config: () => w.config, checks: () => w.store.environmentChecks(), execution: w.execution }) } : {}), harnesses, issueId: "i1", sourceGuidance: "",
    workspaces: { create: async () => ({ path: w.workspace, branch: BRANCH, baseRevision: "0".repeat(40) }), restore: async () => undefined, ensureScratch: async (folder: string) => { await mkdir(`${folder}.tmp`, { recursive: true }); }, remove: async () => undefined },
    repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" },
    delivery: async () => ({ pullRequest: null, checks: [] }),
    mcp: { create: async ({ runId }: { runId: string }) => {
      const context = path.join(w.config.settings.artifacts, runId, "mcp-context.json");
      await mkdir(path.dirname(context), { recursive: true });
      await writeFile(context, JSON.stringify({ runId }), { mode: 0o600 });
      return { configuration: { command: conveyor, args: ["__mcp", "--context", context] }, close: () => undefined };
    } },
  } as unknown as TaskDeps;
  const run = async (scenario: string, { agents = ["kaveh"], signal, resumed = false, key = "key-1", issueId = "i1", feedback = null, attempt = 1 }: { agents?: string[]; signal?: AbortSignal; resumed?: boolean; key?: string; issueId?: string; feedback?: { from: { stage: string; taskInstanceId: string }; message: string } | null; attempt?: number } = {}) => {
    await writeFile(dir("scenario.sh"), `${scenario}\n`);
    return runTask(registry.require("agent.run"), {
      context: { run: { stage: "implementation", attempt, feedback, taskInstanceId: "implement", stageEpoch: 1, maxAttempts: 3, enteredAt: "2026-01-01T00:00:00Z" } },
      deps: { ...deps, issueId, ...(signal ? { signal } : {}) }, config: { agents },
      instance: { id: "implement", stage: "implementation", idempotencyKey: key, resumed },
    });
  };
  const tool = (name: string, input: unknown) => runTask(registry.require(name), {
    context: {}, deps, config: undefined, input, instance: { id: name, stage: "implementation", idempotencyKey: name, resumed: false },
  });
  const starts = async () => (await readFile(path.join(w.seen, "starts"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const note = (name: string) => readFile(path.join(w.seen, name), "utf8");
  const noted = (name: string) => until(() => existsSync(path.join(w.seen, name)));
  /** A step of a scenario that waits for `tell(name)`. */
  const wait = (name: string) => `while [ ! -e ${w.seen}/${name} ]; do sleep 0.02; done`;
  return { ...w, script: w.run, dir, claudeConfig, codexHome, toolCalls, run, tool, starts, note, noted, wait, tell: (name: string) => writeFile(path.join(w.seen, name), ""), runsOf: () => store.listRunsForStage("i1", "implementation", "producer") };
}

