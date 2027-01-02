import { afterAll, describe, expect, test } from "bun:test";
import { defaultRunVariables } from "../../src/isolation/run-environment";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { log, type LogRecord } from "../../src/log/logger";
import type { Harness, HarnessRunInput } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { ClaudeCodeRunnerError } from "../../src/plugins/claude-code/claude-code";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { ReviewFindings } from "../../src/db/review-findings";
import { ItemTodos } from "../../src/db/todos";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { HarnessResumeInput, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { parseManagedSections, upsertManagedSection, type ManagedSectionName } from "../../src/source/managed-sections";
import { WorkspaceError } from "../../src/workspace/manager";
import { load as loadLevels, type Levels } from "../config/mcp-servers-fixture";
import { load as loadAccess, type Levels as AccessLevels } from "../config/run-access-fixture";

const directories: string[] = [];
afterAll(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
type Call = HarnessRunInput & HarnessResumeInput;
type Behaviour = (call: Call, runId: string, store: ConveyorStore) => Partial<RunEnvelope["stageResult"]> & { sessionId?: string | null };

let usage: RunEnvelope["usage"] = { ...EMPTY_USAGE };
const envelope = (over: ReturnType<Behaviour>): RunEnvelope => ({
  stageResult: { outcome: "success", status: "done", summary: "All done", reason: null, metrics: {}, ...over },
  sessionId: over.sessionId === undefined ? "sess-1" : over.sessionId,
  usage: { ...usage }, cost: { ...UNAVAILABLE_COST }, durationMs: 5, exitCode: 0, artifacts: [], stderr: "",
});

async function world(options: { sessionResume?: boolean; noWorkspace?: boolean; createFails?: Error; otherHarness?: boolean; unavailable?: string[]; working?: string[] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-agent-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body: "Body",
    sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const enrollment = store.activateEnrollment("i1");
  const workspace = path.join(root, "ws");
  await mkdir(workspace);
  if (!options.noWorkspace) store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: workspace, branch: "conveyor/7", status: "active" });
  const managerCalls: Array<{ op: string; input: Record<string, unknown> }> = [];
  const workspaces = {
    create: async (input: Record<string, unknown>) => {
      if (options.createFails) throw options.createFails;
      managerCalls.push({ op: "create", input });
      const created = path.join(root, "created");
      await mkdir(created, { recursive: true });
      return { path: created, branch: "conveyor/7-fix-it" };
    },
    restore: async (input: Record<string, unknown>) => { managerCalls.push({ op: "restore", input }); await mkdir(input.workspacePath as string, { recursive: true }); },
    ensureScratch: async (workspacePath: string) => { await mkdir(`${workspacePath}.tmp`, { recursive: true }); },
    remove: async () => {},
  };
  const instructions = path.join(root, "kaveh.md");
  await writeFile(instructions, "You are Kaveh.");
  const config = {
    hash: "cfg",
    root: path.join(root, "conveyor-root"),
    settings: {
      database: path.join(root, "state", "db.sqlite"), logs: path.join(root, "state", "logs"),
      workspaces: path.join(root, "state", "workspaces"), artifacts: path.join(root, "artifacts"),
      interruptGraceMs: 100, agentRunTokenWarning: 15_000_000, image: { reference: "example.com/app:1" },
    },
    repositories: {
      repo: { folder: path.join(root, "repo-folder"), pipeline: "repo" },
      other: { folder: path.join(root, "other-folder"), pipeline: "other" },
    },
    pipelines: {
      repo: { stages: [{ id: "implementation", actions: [], settings: {} }, { id: "review", name: "Code review", actions: [], settings: {} }, { id: "ci-gate", actions: [], settings: {} }] },
      other: { stages: [{ id: "implementation", actions: [], settings: {} }] },
    },
    web: { listen: "127.0.0.1:4310" },
    agents: {
      kaveh: { runner: "codex", instructions, tasks: ["agent.reportProgress"], name: "Kaveh", title: "Implementer", workspaceAccess: "write" },
      shirin: { runner: "codex", instructions, tasks: ["agent.reportProgress"], name: "Shirin", title: "Reviewer", workspaceAccess: "read-only" },
    },
    runners: {
      codex: { type: "codex", command: "codex", sandbox: "workspace-write", automaticApprovals: true },
      claude: { type: "claude-code", command: "claude", sandbox: "workspace-write" },
    },
  } as unknown as ConveyorConfig;
  // Shirin runs on a harness of another type, with calls of its own.
  if (options.otherHarness) config.agents.shirin!.runner = "claude";
  const otherCalls: Call[] = [];
  const logins = { failed: [] as Array<[string, string | null]>, recovered: [] as string[], released: [] as string[], unavailable: new Set(options.unavailable ?? []), working: new Set(options.working ?? []) };

  const calls: Call[] = [];
  const leases: Array<{ runId: string; allowedTools: readonly string[]; toolNameGuidance: unknown; closed: boolean }> = [];
  let behaviour: Behaviour = () => ({});
  const harness: Harness = {
    id: "fake",
    capabilities: { sessionResume: options.sessionResume ?? true },
    profile: codexProfile,
    async run(input) {
      calls.push(input);
      return envelope(behaviour(input, leases.at(-1)!.runId, store));
    },
  };
  const controller = new AbortController();
  const deps = {
    store, config, items: {} as never, git: {} as never, workspaces,
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1", sourceGuidance: "GUIDE", signal: controller.signal,
    harnesses: {
      codex: harness,
      "claude-code": { ...harness, async run(input: HarnessRunInput) { otherCalls.push(input as Call); return envelope(behaviour(input as Call, leases.at(-1)!.runId, store)); } },
    },
    harnessLogin: {
      unavailable: (type: string) => logins.unavailable.has(type),
      confirmed: async (type: string) => !logins.working.has(type),
      failed: (type: string, waiting: string | null) => { logins.failed.push([type, waiting]); },
      recovered: (type: string) => { logins.recovered.push(type); },
      release: (itemId: string) => { logins.released.push(itemId); },
    },
    delivery: async () => ({ pullRequest: null, checks: [] }),
    mcp: {
      create: async (input: { runId: string; allowedTools: readonly string[]; toolNameGuidance?: unknown }) => {
        const lease = { runId: input.runId, allowedTools: input.allowedTools, toolNameGuidance: input.toolNameGuidance, closed: false };
        leases.push(lease);
        return { configuration: { command: "bun", args: ["mcp"] }, close: () => { lease.closed = true; } };
      },
    },
  } as unknown as TaskDeps;
  const context = { run: { stage: "implementation", attempt: 1, feedback: null, taskInstanceId: "implement" } } as unknown as Partial<TaskContext>;
  const run = (resumed: boolean, config: unknown = { agent: "kaveh" }, stage = "implementation") =>
    runTask(registry.require("agent.run"), {
      context, deps, config,
      instance: { id: "implement", stage, idempotencyKey: "key-1", resumed },
    });
  return { store, run, context, deps, config, calls, otherCalls, logins, leases, controller, managerCalls, root, setBehaviour: (b: Behaviour) => { behaviour = b; } };
}
type World = Awaited<ReturnType<typeof world>>;

const asks = (prompt: string): Behaviour => (_call, runId, store) => {
  store.openQuestion({ issueId: "i1", runId, prompt, reason: "need it", options: [] });
  return { outcome: "failure", status: "needs-input", summary: "Asked", reason: prompt, sessionId: "sess-1" };
};
const outcome = (result: TaskResult) => (result as Extract<TaskResult, { status: "pass" }>).output as Record<string, unknown>;
const stripRun = ({ runId: _r, sessionId: _s, ...rest }: Record<string, unknown>) => rest;
const answer = (w: World, text: string) => {
  const question = w.store.listOpenQuestions()[0]!;
  w.store.answerQuestion(question.id, "web", { answer: text });
  return question;
};

describe("agent.run", () => {
  test("runs the next listed agent when the first one's harness cannot run, and says so", async () => {
    const w = await world();
    w.deps.config.agents.kaveh!.tasks = ["workspace.push"];
    w.deps.config.agents.shirin!.tasks = ["conversation.get"];
    let calls = 0;
    w.setBehaviour(() => {
      if (++calls === 1) throw Object.assign(new Error("Claude usage limit reached"), { kind: "usage-limit" });
      return {};
    });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(result.status).toBe("pass");
    expect(outcome(result)).toMatchObject({ agentId: "shirin", status: "done" });
    expect(w.calls[0]!.prompt).toContain("workspace.push → tools.mcp__conveyor__workspace_push");
    expect(w.calls[1]!.prompt).toContain("conversation.get → tools.mcp__conveyor__conversation_get");
    expect(w.calls[1]!.prompt).not.toContain("tools.mcp__conveyor__workspace_push");
    expect(w.leases[1]!.allowedTools).toEqual(["conversation.get"]);
    const notes = w.store.listConversationMessages("i1", 100).filter((message) => message.actorName === "Conveyor").map((message) => message.message);
    expect(notes).toEqual(["Kaveh could not run because it reached a usage limit, so Shirin takes over Implementation."]);
  });

  const conveyorNotes = (w: World) => w.store.listConversationMessages("i1", 100).filter((m) => m.actorName === "Conveyor").map((m) => m.message);

  test("the hand-over message is one plain sentence and the error text goes to the log", async () => {
    const raw = "Codex exited with code 1: 2026-12-22T00:34:59.079193Z ERROR codex_login::auth::manager: Failed to refresh token status=401\n2026-12-22T00:34:59.347212Z  WARN codex_mcp_startup: MCP server unavailable";
    const records: LogRecord[] = [];
    const sink = { write: (record: LogRecord) => { records.push(record); } };
    const detach = log.attach(sink);
    try {
      for (const [stage, name] of [["ci-gate", "CI Gate"], ["review", "Code review"]] as const) {
        const w = await world();
        let calls = 0;
        w.setBehaviour(() => { if (++calls === 1) throw Object.assign(new Error(raw), { kind: "process" }); return {}; });
        await w.run(false, { agents: ["kaveh", "shirin"] }, stage);
        const notes = conveyorNotes(w);
        expect(notes).toEqual([`Kaveh could not run because its process exited with an error, so Shirin takes over ${name}.`]);
        for (const leak of ["ERROR", "WARN", "2026-12-22", "exited with code", "\n"]) expect(notes[0]).not.toContain(leak);
      }
    } finally {
      detach();
    }
    const logged = records.filter((record) => record.item === "i1" && JSON.stringify(record).includes("codex_mcp_startup"));
    expect(logged).toHaveLength(2);
    expect(JSON.stringify(logged[0])).toContain("Failed to refresh token");
  });

  test("each cause that hands the stage over is worded in plain words", async () => {
    const cases: Array<[Error, boolean, string]> = [
      [Object.assign(new Error("Claude usage limit reached\n2026-12-22T00:00:00Z WARN x"), { kind: "usage-limit" }), false, "it reached a usage limit"],
      [Object.assign(new Error("OAuth session expired\n2026-12-22T00:00:00Z ERROR y"), { kind: "login" }), true, "its login expired or was refused"],
      [Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }), false, "its command could not be started"],
    ];
    const records: LogRecord[] = [];
    const detach = log.attach({ write: (record: LogRecord) => { records.push(record); } });
    for (const [error, otherHarness, cause] of cases) {
      const w = await world({ otherHarness });
      let calls = 0;
      w.setBehaviour(() => { if (++calls === 1) throw error; return {}; });
      records.length = 0;
      await w.run(false, { agents: ["kaveh", "shirin"] });
      expect(records.some((record) => record.item === "i1" && JSON.stringify(record).includes(error.message.split("\n")[0]!))).toBe(true);
      const notes = conveyorNotes(w);
      expect(notes).toEqual([`Kaveh could not run because ${cause}, so Shirin takes over Implementation.`]);
      for (const leak of ["WARN", "ERROR", "2026", "ENOENT", "expired\n"]) expect(notes[0]).not.toContain(leak);
    }
    detach();
  });

  const loginError = () => Object.assign(new Error("OAuth session expired and could not be refreshed"), { kind: "login" });

  test("a login failure runs the next agent on a working harness, reports the harness once and is no infrastructure failure", async () => {
    const w = await world({ otherHarness: true });
    let calls = 0;
    w.setBehaviour(() => { if (++calls === 1) throw loginError(); return {}; });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(outcome(result)).toMatchObject({ agentId: "shirin", status: "done" });
    expect(w.logins.failed).toEqual([["codex", null]]);
    expect(w.otherCalls).toHaveLength(1);
    const messages = w.store.listConversationMessages("i1", 100).filter((m) => m.actorName === "Conveyor").map((m) => m.message);
    expect(messages).toEqual(["Kaveh could not run because its login expired or was refused, so Shirin takes over Implementation."]);
  });

  test("with no agent left on a working harness a login failure waits, naming the harness, and never tries the same harness twice", async () => {
    const w = await world();
    w.setBehaviour(() => { throw loginError(); });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(result).toMatchObject({ status: "pending", unlimited: true, message: expect.stringMatching(/codex login/) });
    expect(w.calls).toHaveLength(1);
    expect(w.logins.failed).toEqual([["codex", "i1"]]);
  });

  test("a login error while the login check says it works is an ordinary failure: no harness is marked and the item does not wait", async () => {
    const w = await world({ working: ["codex"] });
    w.setBehaviour(() => { throw loginError(); });
    const error = await w.run(false, { agent: "kaveh" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(w.logins.failed).toEqual([]);
  });

  test("a harness known to fail is never started: the next agent runs, or the item waits with no call at all", async () => {
    const w = await world({ otherHarness: true, unavailable: ["codex"] });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(result.status).toBe("pass");
    expect(w.calls).toHaveLength(0);
    expect(w.otherCalls).toHaveLength(1);
    expect(w.logins.failed).toEqual([]);
    const only = await world({ unavailable: ["codex"] });
    const waiting = await only.run(false, { agent: "kaveh" });
    expect(waiting).toMatchObject({ status: "pending", unlimited: true, message: expect.stringContaining("codex login") });
    expect(only.calls).toHaveLength(0);
    expect(only.logins.failed).toEqual([["codex", "i1"]]);
  });

  const invalid = (sessionId: string | null = "sess-1") => Object.assign(
    new Error("Codex structured output failed validation: reason: a failed result requires a reason"), { kind: "invalid-result", sessionId });
  const notes = (w: World) => w.store.listConversationMessages("i1", 100).filter((m) => m.actorName === "Conveyor");

  test("an invalid structured result resumes the same session with the validation message and uses the corrected result", async () => {
    const w = await world();
    let calls = 0;
    w.setBehaviour(() => { if (++calls === 1) throw invalid(); return { summary: "Fixed" }; });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(outcome(result)).toMatchObject({ agentId: "kaveh", summary: "Fixed" });
    expect(w.calls).toHaveLength(2);
    expect(w.calls[1]!.resumeSessionId).toBe("sess-1");
    expect(w.calls[1]!.prompt).toContain("a failed result requires a reason");
    expect(notes(w)).toEqual([]);
  });

  test("a question opened before an invalid result is kept when the corrected result is needs-input", async () => {
    const w = await world();
    let calls = 0;
    w.setBehaviour((call, runId, store) => {
      if (++calls === 1) {
        store.openQuestion({ issueId: "i1", runId, prompt: "Which database?", reason: "need it", options: [] });
        throw invalid();
      }
      return { outcome: "failure", status: "needs-input", summary: "Asked", reason: "Which database?", sessionId: "sess-1" };
    });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(result.status).toBe("pending");
    expect(w.calls).toHaveLength(2);
    expect(notes(w)).toEqual([]);
  });

  test("a second invalid result is an infrastructure error and runs no fallback agent", async () => {
    const w = await world();
    w.setBehaviour(() => { throw invalid(); });
    const error = await w.run(false, { agents: ["kaveh", "shirin"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(2);
    expect(w.leases.every((lease) => lease.allowedTools.includes("agent.reportProgress"))).toBe(true);
    expect(notes(w)).toEqual([]);
  });

  test("a process that fails to start or a missing CLI runs the next agent", async () => {
    for (const failure of [Object.assign(new Error("Claude Code exited with code 1"), { kind: "process" }), Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" })]) {
      const w = await world();
      let calls = 0;
      w.setBehaviour(() => { if (++calls === 1) throw failure; return {}; });
      expect(outcome(await w.run(false, { agents: ["kaveh", "shirin"] }))).toMatchObject({ agentId: "shirin" });
      expect(notes(w)).toHaveLength(1);
    }
  });

  test("an MCP or protocol error does not run the next agent and is an infrastructure error", async () => {
    const w = await world();
    w.setBehaviour(() => { throw Object.assign(new Error("Codex emitted invalid JSONL: x"), { kind: "protocol" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(1);
    expect(notes(w)).toEqual([]);
  });

  test("AC-8.2: a Claude Code login that cannot be refreshed is not retried as infrastructure and says to run `claude login`", async () => {
    const w = await world();
    const failure = new ClaudeCodeRunnerError("the Claude Code login has expired and cannot be refreshed: renew it with `claude login`", "process", 1, "");
    w.setBehaviour(() => { throw failure; });
    const error = await w.run(false, { agents: ["kaveh"] }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(InfrastructureError);
    expect((error as Error).message).toContain("claude login");
  });

  test("AC-10.1: an unreachable login refresh endpoint is an infrastructure error the executor retries", async () => {
    const w = await world();
    const failure = new ClaudeCodeRunnerError("Claude Code could not start: the login refresh endpoint was unreachable or failed; the run is retried", "protocol", 1, "");
    w.setBehaviour(() => { throw failure; });
    await expect(w.run(false, { agents: ["kaveh"] })).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("a sandbox setup failure does not run the next agent and is an infrastructure error naming the sandbox error", async () => {
    const w = await world();
    w.setBehaviour(() => { throw Object.assign(new Error("Codex sandbox could not start commands: bwrap: No permissions to create a new namespace"), { kind: "sandbox" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toThrow(/bwrap: No permissions to create a new namespace/);
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(2);
    expect(notes(w)).toEqual([]);
  });

  test("a WorkspaceError preparing the workspace does not run the next agent or post a fallback message", async () => {
    const w = await world({ noWorkspace: true, createFails: new WorkspaceError("cannot fetch origin/main: incorrect old value provided") });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(0);
    expect(w.leases).toHaveLength(0);
    expect(w.store.listConversationMessages("i1", 100).filter((m) => m.actorName === "Conveyor")).toEqual([]);
  });

  test("puts the same handover in every prompt: fresh, fallback and resumed, keeping the issue when todos are huge", async () => {
    const w = await world();
    new ItemTodos(w.store.sqlite()).set("i1", Array.from({ length: 80 }, (_, i) => ({ id: `t${i}`, text: "x".repeat(200), status: "pending" as const })), null, "2026-01-01T00:00:00Z");
    let calls = 0;
    w.setBehaviour((_call, runId, store) => {
      if (++calls === 1) throw Object.assign(new Error("usage limit"), { kind: "usage-limit" });
      if (calls === 2) return asks("Which?")(_call, runId, store);
      return {};
    });
    await w.run(false, { agents: ["kaveh", "shirin"] });
    answer(w, "this");
    await w.run(true, { agents: ["kaveh", "shirin"] });
    const handovers = w.calls.map((call) => /"handover": \{[\s\S]*?\n  \}/.exec(call.prompt)?.[0]);
    for (const call of w.calls) expect(call.prompt).toContain('"handover"');
    expect(w.calls[1]!.prompt).toContain("The previous run on this stage was by Kaveh, not by you (Shirin)");
    expect(w.calls[1]!.prompt).toContain('"fullState": "todo.get"');
    expect(w.calls[1]!.prompt).toContain('"title": "Fix it"');
    expect(handovers.every(Boolean)).toBe(true);
    // fresh (Kaveh) and fallback (Shirin) differ only in the previous-run part
    const withoutPrevious = (text: string) => text.replace(/"previousRun": \{[\s\S]*$/, "");
    expect(withoutPrevious(handovers[0]!)).toBe(withoutPrevious(handovers[1]!));
    expect(handovers[1]).toContain("Kaveh");
    expect(w.calls[2]!.prompt).toContain('"handover"');
    expect(w.calls.at(-1)!.prompt).toContain("Which?");
  });

  test("does not fall back when the run was interrupted, or when the last agent fails", async () => {
    const w = await world();
    w.setBehaviour(() => { throw Object.assign(new Error("stopped"), { kind: "interrupted" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toThrow("stopped");
    expect(w.calls).toHaveLength(1);
    w.setBehaviour(() => { throw Object.assign(new Error("broken"), { kind: "process" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toThrow("broken");
    expect(w.calls).toHaveLength(3);
  });

  test("takes exactly one of agent or agents", () => {
    const schema = registry.require("agent.run").config!;
    expect(schema.safeParse({ agent: "kaveh" }).success).toBe(true);
    expect(schema.safeParse({ agents: ["kaveh", "shirin"] }).success).toBe(true);
    expect(schema.safeParse({ agent: "kaveh", agents: ["shirin"] }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ agents: [] }).success).toBe(false);
  });

  test("warns in the conversation when a run passes the token budget, without stopping it", async () => {
    const w = await world();
    usage = { ...EMPTY_USAGE, inputTokens: 39_600_000 };
    try {
      expect((await w.run(false)).status).toBe("pass");
    } finally {
      usage = { ...EMPTY_USAGE };
    }
    const warnings = w.store.listConversationMessages("i1", 100).filter((message) => message.actorName === "Conveyor");
    expect(warnings.map((message) => message.message)).toEqual([
      "Kaveh's run used 39.6M input tokens, over the 15M budget. It was not stopped. A run this large usually means the item is too big or coupled with other work; consider refining it.",
    ]);
    const second = await world();
    await second.run(false);
    expect(second.store.listConversationMessages("i1", 100).filter((message) => message.actorName === "Conveyor")).toEqual([]);
  });

  test("skips the agent when the only feedback is a failure the stage's own actions repair", async () => {
    const w = await world();
    (w.context.run as { feedback: unknown }).feedback = {
      from: { stage: "implementation", taskInstanceId: "criteriaSynced" }, message: "checklist out of sync", repairedByActions: true,
    };
    expect(await w.run(false)).toEqual({ status: "pass" });
    expect(w.calls).toHaveLength(0);
  });

  test("ensures the workspace itself when none is recorded and invalidates the workspace context", async () => {
    const w = await world({ noWorkspace: true });
    expect(registry.require("agent.run").invalidates).toContain("workspace");
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    expect(w.managerCalls.map((c) => c.op)).toEqual(["create"]);
    const stored = w.store.getActiveWorkspace("i1")!;
    expect(stored.branch).toBe("conveyor/7-fix-it");
    expect(w.calls[0]!.workspace).toBe(stored.path);
  });

  test("restores the recorded workspace when its directory is missing", async () => {
    const w = await world();
    await rm(w.store.getActiveWorkspace("i1")!.path, { recursive: true, force: true });
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    expect(w.managerCalls.map((c) => c.op)).toEqual(["restore"]);
    expect(w.managerCalls[0]!.input).toMatchObject({ workspacePath: w.store.getActiveWorkspace("i1")!.path, branch: "conveyor/7", baseBranch: "main" });
  });

  test("runs the agent through the harness, records the run and captures the result", async () => {
    const w = await world();
    w.setBehaviour(() => ({ summary: "Implemented", sessionId: "sess-9" }));
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    const call = w.calls[0]!;
    expect(call).toMatchObject({ command: "codex", workspace: path.join(w.store.getActiveWorkspace("i1")!.path), sandbox: "workspace-write", automaticApprovals: true });
    expect(call.prompt).toContain("You are Kaveh.");
    expect(call.prompt).toContain('"stageId": "implementation"');
    expect(call.prompt).toContain("agent.reportProgress → tools.mcp__conveyor__agent_reportProgress");
    expect(call.prompt).toContain("Do not invent status names such as blocked-external");
    expect(call.mcp).toEqual({ command: "/conveyor/bin/conveyor", args: ["mcp"] });
    expect(call.resumeSessionId).toBeUndefined();
    expect(w.leases).toEqual([{ runId: expect.any(String), allowedTools: ["agent.reportProgress"], toolNameGuidance: codexProfile.toolNameGuidance, closed: true }]);
    const runId = w.leases[0]!.runId;
    expect(outcome(result)).toEqual({ agentId: "kaveh", status: "done", summary: "Implemented", reason: null, sessionId: "sess-9", runId });
    expect(w.store.getRun(runId)).toMatchObject({ status: "succeeded", sessionId: "sess-9", kind: "producer", stageId: "implementation" });
    expect(w.store.listConversationMessages("i1").map((m) => [m.actorType, m.message])).toEqual([["agent", "Implementation completed: Implemented."]]);
  });

  test("a run whose harness fails ends failed, and one that was interrupted ends interrupted", async () => {
    const w = await world();
    w.setBehaviour(() => { throw new Error("the harness broke"); });
    await w.run(false).catch(() => undefined);
    const interrupted = await world();
    interrupted.setBehaviour(() => { interrupted.controller.abort(); throw new Error("stopped"); });
    await interrupted.run(false).catch(() => undefined);
    expect(w.store.stepExecutions().ofRun(w.leases[0]!.runId)).toMatchObject({ outcome: "failed", finishedAt: expect.any(String) });
    expect(interrupted.store.stepExecutions().ofRun(interrupted.leases[0]!.runId)).toMatchObject({ outcome: "interrupted", finishedAt: expect.any(String) });
  });

  test("a failed run stores the usage and cost its error carries, and zeros for a plain error", async () => {
    const stored = async (error: Error) => {
      const w = await world();
      w.setBehaviour(() => { throw error; });
      await w.run(false).catch(() => undefined);
      const runId = w.leases[0]!.runId;
      return {
        status: (w.store.getRun(runId) as { status: string }).status,
        row: w.store.sqlite().query("SELECT input_tokens, cached_tokens, output_tokens, output_exact, source, amount FROM usage_cost_entries WHERE run_id = ?").get(runId),
      };
    };
    const carrying = (usage: object, cost?: object) => Object.assign(new Error("the harness broke"), { usage, ...(cost ? { cost } : {}) });
    expect(await stored(carrying({ inputTokens: 3030, cachedTokens: 3000, outputTokens: 11, outputExact: false }))).toEqual({
      status: "failed", row: { input_tokens: 3030, cached_tokens: 3000, output_tokens: 11, output_exact: 0, source: "unavailable", amount: 0 },
    });
    expect((await stored(carrying({ inputTokens: 2, cachedTokens: 0, outputTokens: 50, outputExact: true }, { amount: 0.5, currency: "USD", source: "reported" }))).row).toEqual(
      { input_tokens: 2, cached_tokens: 0, output_tokens: 50, output_exact: 1, source: "reported", amount: 0.5 },
    );
    expect((await stored(new Error("plain"))).row).toEqual({ input_tokens: 0, cached_tokens: 0, output_tokens: 0, output_exact: 0, source: "unavailable", amount: 0 });
  });

  test("an agent's settings.environment and its run context reach its harness, beside the harness's own variables", async () => {
    const w = await world();
    Object.assign(w.deps.config.agents.kaveh!, { environment: { NUGET_PACKAGES: "/caches/nuget" } });
    expect((await w.run(false)).status).toBe("pass");
    // The service's PATH never reaches a run on a worker: the image's applies.
    const { PATH: _servicePath, ...runVariables } = defaultRunVariables();
    expect(w.calls[0]!.env).toEqual({
      ...runVariables,
      NUGET_PACKAGES: "/caches/nuget",
      CONVEYOR_RUN_ID: expect.any(String), CONVEYOR_REPOSITORY_ID: w.deps.repository.id, CONVEYOR_ITEM_ID: expect.any(String),
      CONVEYOR_STAGE_ID: expect.any(String), CONVEYOR_AGENT_ID: "kaveh",
    });
    expect(w.calls[0]!.programVariables).toEqual([]);

    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude", configDir: "/claude-config", environment: { ANTHROPIC_API_KEY: "key" } };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    expect((await w.run(false, { agent: "jamshid" })).status).toBe("pass");
    expect(w.calls.at(-1)!.env).toMatchObject({ NUGET_PACKAGES: "/caches/nuget", ANTHROPIC_API_KEY: "key", CLAUDE_CONFIG_DIR: "/claude-config", CONVEYOR_AGENT_ID: "jamshid" });
    expect(w.calls.at(-1)!.programVariables).toEqual(["ANTHROPIC_API_KEY"]);
  });

  test("an agent's shell: false reaches a Claude Code harness; without the field there is no shell key", async () => {
    const w = await world();
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude" };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    expect((await w.run(false, { agent: "jamshid" })).status).toBe("pass");
    expect("shell" in w.calls.at(-1)!).toBe(false);
    config.agents.jamshid = { ...config.agents.jamshid as object, shell: false };
    expect((await w.run(false, { agent: "jamshid" })).status).toBe("pass");
    expect(w.calls.at(-1)).toMatchObject({ shell: false });
  });

  test("a run whose MCP servers all answer records no MCP failure and posts no MCP note", async () => {
    const w = await world();
    const answering = `process.stdin.on("data", (c) => { for (const l of String(c).split("\\n").filter(Boolean)) { const { id, method } = JSON.parse(l); if (method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }) + "\\n"); } });`;
    Object.assign(w.deps.config.agents.kaveh!, {
      mcpServers: { serena: { command: process.execPath, args: ["-e", answering], env: {}, startupTimeoutSec: 5, gitExclude: [] } },
    });
    expect((await w.run(false)).status).toBe("pass");
    expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
    expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
  });

  test("a run without MCP servers records no MCP failure and posts no MCP note", async () => {
    const w = await world();
    expect((await w.run(false)).status).toBe("pass");
    expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
    expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
  });

  test("an agent without extensions passes no config or MCP servers", async () => {
    const w = await world();
    expect((await w.run(false)).status).toBe("pass");
    expect(w.calls[0]!.config).toBeUndefined();
    expect(w.calls[0]!.mcpServers).toBeUndefined();
  });

  describe("writable roots resolved from the settings levels", () => {
    /** Gives the world the writable-root levels of a loaded configuration, and the access of the agent. */
    async function useRoots(w: World, levels: AccessLevels, access: "workspace-write" | "read-only" | "confined" = "workspace-write") {
      const loaded = await loadAccess({ ...levels, agents: { kaveh: { harness: "codex", ...levels.agents?.kaveh } } });
      const config = w.deps.config;
      Object.assign(config.settings, { writableRoots: loaded.settings.writableRoots });
      Object.assign(config, { repositories: loaded.repositories, pipelines: loaded.pipelines });
      Object.assign(config.runners.codex!, { writableRoots: "writableRoots" in loaded.runners.codex! ? loaded.runners.codex.writableRoots : undefined });
      Object.assign(config.agents.kaveh!, { workspaceAccess: access, writableRoots: loaded.agents.kaveh!.writableRoots });
    }
    async function gitWorkspace(w: World) {
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: workspace });
      const git = path.join(workspace, ".git");
      return { workspace, base: [git, ...["objects", "refs", "logs"].map((d) => path.join(git, d)), `${workspace}.tmp`] };
    }
    async function cacheDir(): Promise<string> {
      await mkdir(path.join(homedir(), ".cache"), { recursive: true });
      const dir = await mkdtemp(path.join(homedir(), ".cache/conveyor-agent-"));
      directories.push(dir);
      return realpath(dir);
    }
    const missing = (name: string) => path.join(homedir(), ".cache", `conveyor-agent-missing-${name}`);
    async function tmpDir(): Promise<string> {
      const dir = await mkdtemp("/tmp/conveyor-root-");
      directories.push(dir);
      return dir;
    }

    test("AC-3.2: another repository's stage root is not handed over, even for the same stage id", async () => {
      const w = await world();
      const dir = await cacheDir();
      await useRoots(w, { repositories: { repo: {}, other: {} }, stagesOf: { other: { implementation: { writableRoots: [dir] } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots ?? []).not.toContain(dir);
    });

    test("AC-4.1: a read-only agent gets no writable roots from any level", async () => {
      const w = await world();
      await gitWorkspace(w);
      const [a, b, c, d, e] = [await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir()];
      await useRoots(w, {
        root: { writableRoots: [a] },
        repositories: { repo: { settings: { writableRoots: [b] } } },
        stages: { implementation: { writableRoots: [c] } },
        harnesses: { codex: { writableRoots: [d] } },
        agents: { kaveh: { settings: { writableRoots: [e] } } },
      }, "read-only");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.sandbox).toBe("read-only");
      expect(w.calls[0]!.writableRoots).toBeUndefined();
    });

    test("AC-4.2: a read-only run is not rejected for a host-tmp root", async () => {
      const w = await world();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [await tmpDir()] } } } }, "read-only");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls).toHaveLength(1);
      expect(w.calls[0]!.writableRoots).toBeUndefined();
    });

    test("AC-5.1: a confined agent gets no writable roots from any level", async () => {
      const w = await world();
      await gitWorkspace(w);
      const [a, b, c, d, e] = [await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir()];
      await useRoots(w, {
        root: { writableRoots: [a] },
        repositories: { repo: { settings: { writableRoots: [b] } } },
        stages: { implementation: { writableRoots: [c] } },
        harnesses: { codex: { writableRoots: [d] } },
        agents: { kaveh: { settings: { writableRoots: [e] } } },
      }, "confined");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]).not.toHaveProperty("writableRoots");
    });

    test("AC-5.2: a confined run is not rejected for a host-tmp root", async () => {
      const w = await world();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [await tmpDir()] } } } }, "confined");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls).toHaveLength(1);
      expect(w.calls[0]).not.toHaveProperty("writableRoots");
    });

  });

  describe("MCP servers resolved from the settings levels", () => {
    /** Gives the world the levels of a loaded configuration: its root, repositories, pipelines, harness and agent. */
    async function useLevels(w: World, levels: Levels) {
      const loaded = await loadLevels({ ...levels, agents: { kaveh: { harness: "codex", ...levels.agents?.kaveh } } });
      const config = w.deps.config as unknown as { settings: Record<string, unknown>; runners: Record<string, Record<string, unknown>>; agents: Record<string, Record<string, unknown>> } & Record<string, unknown>;
      config.settings = { ...config.settings, mcpServers: loaded.settings.mcpServers };
      config.repositories = loaded.repositories;
      config.pipelines = loaded.pipelines;
      config.runners.codex = { ...config.runners.codex, mcpServers: (loaded.runners.codex as { mcpServers?: unknown }).mcpServers };
      config.agents.kaveh = { ...config.agents.kaveh, mcpServers: loaded.agents.kaveh!.mcpServers };
    }
    const failing = { command: process.execPath, args: ["-e", "console.error('serena exploded'); process.exit(4)"], startupTimeoutSec: 5 };

    test("AC-2.2: a root server reaches the harness with {workspace} replaced, and its files are git-excluded", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      await useLevels(w, { root: { serena: { command: "serena", args: ["--project", "{workspace}"], env: { SERENA_HOME: "/s" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"], gitExclude: [".serena/"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ serena: { command: "/conveyor/bin/serena", args: ["--project", "/workspace"], env: { SERENA_HOME: "/s" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"] } });
      expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).toContain(".serena/\n");
    });

    test("AC-2.4: a read-only agent's run gets the server limited to readOnlyTools", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      (w.deps.config.agents.kaveh as { workspaceAccess: string }).workspaceAccess = "read-only";
      await useLevels(w, { root: { serena: { command: "serena", args: ["--project", "{workspace}"], enabledTools: ["find_symbol", "replace_symbol_body"], readOnlyTools: ["find_symbol"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ serena: { command: "/conveyor/bin/serena", args: ["--project", "/workspace"], env: {}, enabledTools: ["find_symbol"] } });
    });

    test("AC-3.3: a workspace-write agent's run gets enabledTools and never readOnlyTools", async () => {
      const w = await world();
      await useLevels(w, { root: { serena: { command: "serena", enabledTools: ["find_symbol", "replace_symbol_body"], readOnlyTools: ["find_symbol"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers!.serena!.enabledTools).toEqual(["find_symbol", "replace_symbol_body"]);
      expect("readOnlyTools" in w.calls[0]!.mcpServers!.serena!).toBe(false);
    });

    test("AC-4.3: a server withheld from a read-only agent is not started, probed or excluded", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      (w.deps.config.agents.kaveh as { workspaceAccess: string }).workspaceAccess = "read-only";
      await useLevels(w, { root: { serena: { ...failing, gitExclude: [".serena/"], enabledTools: ["find_symbol"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toBeUndefined();
      expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
      expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
      expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).not.toContain(".serena/");
    });

    test("AC-3.2: a server of another repository is not started; moved to this repository it is", async () => {
      const w = await world();
      await useLevels(w, { repositories: { repo: {}, other: { servers: { serena: failing } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toBeUndefined();
      expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
      const moved = await world();
      await useLevels(moved, { repositories: { repo: { servers: { serena: { command: "serena" } } }, other: {} } });
      expect((await moved.run(false)).status).toBe("pass");
      expect(moved.calls[0]!.mcpServers!.serena!.command).toBe("/conveyor/bin/serena");
    });

    test("AC-4.2: a server of another stage is not started; on this stage it is", async () => {
      const other = await world();
      await useLevels(other, { stages: { review: { lint: { command: "lint" } } } });
      expect((await other.run(false)).status).toBe("pass");
      expect(other.calls[0]!.mcpServers).toBeUndefined();
      const same = await world();
      await useLevels(same, { stages: { implementation: { lint: { command: "lint" } } } });
      expect((await same.run(false)).status).toBe("pass");
      expect(same.calls[0]!.mcpServers!.lint!.command).toBe("/conveyor/bin/lint");
    });

    test("AC-5.2: a run starts the field-by-field merged server", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await useLevels(w, {
        repositories: { repo: { servers: { helper: { command: "helper", args: ["--project", "{workspace}"] } } } },
        agents: { kaveh: { servers: { helper: { enabledTools: ["find_symbol"] } } } },
      });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ helper: { command: "/conveyor/bin/helper", args: ["--project", "/workspace"], env: {}, enabledTools: ["find_symbol"] } });
    });

    test("AC-6.2: a run below a false level starts no server, probes none and excludes no files", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      await useLevels(w, { root: { serena: { ...failing, gitExclude: [".serena/"] } }, repositories: { repo: { servers: { serena: false } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toBeUndefined();
      expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
      expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
      expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).not.toContain(".serena/");
    });

    test("AC-7.3: an agent definition after a repository's false is what runs", async () => {
      const w = await world();
      await useLevels(w, {
        root: { serena: { command: "serena" } },
        repositories: { repo: { servers: { serena: false } } },
        agents: { kaveh: { servers: { serena: { command: "serena2" } } } },
      });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ serena: { command: "/conveyor/bin/serena", args: [], env: {} } });
    });
  });

  describe("MCP server writableFolders", () => {
    async function useLevels(w: World, levels: Levels) {
      const loaded = await loadLevels({ ...levels, agents: { kaveh: { harness: "codex", ...levels.agents?.kaveh } } });
      const config = w.deps.config as unknown as { settings: Record<string, unknown>; agents: Record<string, Record<string, unknown>> } & Record<string, unknown>;
      config.settings = { ...config.settings, mcpServers: loaded.settings.mcpServers };
      config.repositories = loaded.repositories;
      config.pipelines = loaded.pipelines;
    }
    const answering = `process.stdin.on("data", (c) => { for (const l of String(c).split("\\n").filter(Boolean)) { const { id, method } = JSON.parse(l); if (method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }) + "\\n"); } });`;
    const failures = (w: World) => w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure");
    const workspaceOf = (w: World) => w.store.getActiveWorkspace("i1")!.path;
    const readOnly = (w: World) => { (w.deps.config.agents.kaveh as { workspaceAccess: string }).workspaceAccess = "read-only"; };
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" }).stdout.toString();
    async function repository(w: World, files: Record<string, string> = { "tracked.txt": "t" }) {
      const workspace = workspaceOf(w);
      git(workspace, "init", "-q");
      for (const [name, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
        await writeFile(path.join(workspace, name), content);
      }
      git(workspace, "add", "-A");
      git(workspace, "commit", "-qm", "init");
      return workspace;
    }
    const serena = (extra: Record<string, unknown> = {}) => ({ command: "serena", readOnlyTools: ["find_symbol"], writableFolders: [".serena/cache", ".serena/memories"], ...extra });

    test("AC-2.2: a withheld server hands the harness no folder and creates nothing; a server with readOnlyTools does", async () => {
      const withheld = await world();
      const workspace = await repository(withheld);
      readOnly(withheld);
      await useLevels(withheld, { root: { serena: { command: "serena", writableFolders: [".serena/cache"] } } });
      expect((await withheld.run(false)).status).toBe("pass");
      expect(withheld.calls[0]!.mcpServers).toBeUndefined();
      expect(withheld.calls[0]!.writableFolders).toBeUndefined();
      expect(existsSync(path.join(workspace, ".serena"))).toBe(false);
      expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).not.toContain("serena");

      const control = await world();
      await repository(control);
      readOnly(control);
      await useLevels(control, { root: { serena: { command: "serena", readOnlyTools: ["find_symbol"], writableFolders: [".serena/cache"] } } });
      expect((await control.run(false)).status).toBe("pass");
      expect(control.calls[0]!.writableFolders).toEqual([".serena/cache"]);
    });

    test("AC-12.1: a folder reaching outside the worktree through a link fails the run before the harness, naming the server", async () => {
      const cases: Array<[string, (workspace: string, outside: string) => Promise<void>, string]> = [
        ["a link above the folder", async (workspace, outside) => { await symlink(outside, path.join(workspace, ".serena")); }, ".serena/cache"],
        ["the folder itself", async (workspace, outside) => { await symlink(outside, path.join(workspace, "cache")); }, "cache"],
      ];
      for (const access of ["read-only", "workspace-write"]) {
        for (const [, link, entry] of cases) {
          const w = await world();
          const workspace = await repository(w);
          if (access === "read-only") readOnly(w);
          const outside = await mkdtemp(path.join(tmpdir(), "conveyor-outside-"));
          directories.push(outside);
          await useLevels(w, { root: { engine: serena({ writableFolders: [entry] }) } });
          // The link appears after the configuration loaded.
          await link(workspace, outside);
          const failure = await w.run(false).then(() => "", (error: Error) => error.message);
          expect(w.calls).toEqual([]);
          for (const part of ["engine", entry, "outside the worktree"]) expect(failure).toContain(part);
          expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).not.toContain("serena");
          expect(await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: outside, dot: true }))).toEqual([]);
        }
      }
    });

    test("AC-12.2: a plain directory, absent or present, is not refused and reaches the harness", async () => {
      for (const present of [false, true]) {
        const w = await world();
        const workspace = await repository(w);
        readOnly(w);
        if (present) await mkdir(path.join(workspace, ".serena"), { recursive: true });
        await useLevels(w, { root: { serena: serena() } });
        expect((await w.run(false)).status).toBe("pass");
        expect(w.calls[0]!.writableFolders).toEqual([".serena/cache", ".serena/memories"]);
      }
    });

    test("AC-13.1: Git metadata, however reached, fails the run naming the server and Git", async () => {
      const entries = [".git", ".git/hooks", ".git/info", ".git/objects/x"];
      for (const linked of [false, true]) {
        for (const entry of entries) {
          const w = await world();
          const workspace = workspaceOf(w);
          if (linked) {
            const main = await mkdtemp(path.join(tmpdir(), "conveyor-main-"));
            directories.push(main);
            git(main, "init", "-q");
            git(main, "commit", "-q", "--allow-empty", "-m", "init");
            git(main, "worktree", "add", "-q", "-b", "linked", workspace);
          } else await repository(w);
          const before = await Bun.file(path.join(workspace, ".git")).exists();
          await useLevels(w, { root: { engine: serena({ writableFolders: [entry] }) } });
          const failure = await w.run(false).then(() => "", (error: Error) => error.message);
          expect(w.calls).toEqual([]);
          for (const part of ["engine", entry, "Git"]) expect(failure).toContain(part);
          expect(await Bun.file(path.join(workspace, ".git")).exists()).toBe(before);
        }
      }
      const w = await world();
      const workspace = workspaceOf(w);
      const main = await mkdtemp(path.join(tmpdir(), "conveyor-main-"));
      directories.push(main);
      git(main, "init", "-q");
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      git(main, "worktree", "add", "-q", "-b", "linked", workspace);
      const gitDirectory = (await realpath(path.join(main, ".git", "worktrees"))) + "/" + (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: path.join(main, ".git", "worktrees"), onlyFiles: false })))[0];
      await useLevels(w, { root: { engine: serena({ writableFolders: ["meta"] }) } });
      await symlink(gitDirectory, path.join(workspace, "meta"));
      const failure = await w.run(false).then(() => "", (error: Error) => error.message);
      expect(w.calls).toEqual([]);
      for (const part of ["engine", "meta", "Git"]) expect(failure).toContain(part);
    });

    test("AC-13.2: names that only start like Git metadata are granted", async () => {
      const w = await world();
      await repository(w);
      readOnly(w);
      await useLevels(w, { root: { serena: serena({ writableFolders: [".github/cache", ".gitcache", "docs/.git-notes"] }) } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableFolders).toEqual([".github/cache", ".gitcache", "docs/.git-notes"]);
    });

    test("AC-15.1 / AC-15.2: the folders are excluded from Git without gitExclude, and only they", async () => {
      const w = await world();
      const workspace = await repository(w);
      await useLevels(w, { root: { serena: serena({ readOnlyTools: undefined }) } });
      expect((await w.run(false)).status).toBe("pass");
      expect((await w.run(false)).status).toBe("pass");
      const exclude = await Bun.file(path.join(workspace, ".git", "info", "exclude")).text();
      for (const folder of ["/.serena/cache/", "/.serena/memories/"]) expect(exclude.split("\n").filter((line) => line === folder)).toHaveLength(1);
      for (const [name, content] of Object.entries({ ".serena/cache/index": "i", ".serena/memories/m.md": "m", "src/x.ts": "x" })) {
        await mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
        await writeFile(path.join(workspace, name), content);
      }
      git(workspace, "add", "--all");
      expect(git(workspace, "status", "--porcelain").trim()).toBe("A  src/x.ts");
      for (const [name, content] of Object.entries({ ".serena/other.txt": "o", "src/.serena/cache/x": "x", "cache-notes.txt": "c" })) {
        await mkdir(path.dirname(path.join(workspace, name)), { recursive: true });
        await writeFile(path.join(workspace, name), content);
      }
      const untracked = git(workspace, "status", "--porcelain", "-uall").split("\n").filter((line) => line.startsWith("??")).map((line) => line.slice(3)).sort();
      expect(untracked).toEqual([".serena/other.txt", "cache-notes.txt", "src/.serena/cache/x"]);
    });

    test("AC-15.3 / AC-16.1 / AC-16.2: a read-only run excludes its folders, and the clean-tree check ignores what is written there", async () => {
      const { createCliGit } = await import("../../src/workspace/git");
      const control = await world();
      const controlWorkspace = await repository(control);
      await mkdir(path.join(controlWorkspace, ".serena", "cache"), { recursive: true });
      await writeFile(path.join(controlWorkspace, ".serena", "cache", "index"), "i");
      expect((await createCliGit().status(controlWorkspace)).clean).toBe(false);

      const w = await world();
      const workspace = await repository(w);
      readOnly(w);
      await useLevels(w, { root: { serena: serena() } });
      expect((await w.run(false)).status).toBe("pass");
      await mkdir(path.join(workspace, ".serena", "cache"), { recursive: true });
      await writeFile(path.join(workspace, ".serena", "cache", "index"), "i");
      expect(git(workspace, "status", "--porcelain")).toBe("");
      expect((await createCliGit().status(workspace)).clean).toBe(true);
      await writeFile(path.join(workspace, "stray.txt"), "s");
      expect((await createCliGit().status(workspace)).clean).toBe(false);
    });
  });

  describe("httpsHosts resolved from the settings levels", () => {
    /** Gives the world the host levels of a loaded configuration. */
    async function useHosts(w: World, levels: AccessLevels) {
      const loaded = await loadAccess({ ...levels, agents: { kaveh: { harness: "codex" }, jamshid: { harness: "claude" }, ...levels.agents } });
      const config = w.deps.config;
      Object.assign(config.settings, { httpsHosts: loaded.settings.httpsHosts });
      Object.assign(config, { repositories: loaded.repositories, pipelines: loaded.pipelines });
      Object.assign(config.runners.codex!, { httpsHosts: "httpsHosts" in loaded.runners.codex! ? loaded.runners.codex.httpsHosts : undefined });
      Object.assign(config.agents.kaveh!, { httpsHosts: loaded.agents.kaveh!.httpsHosts });
    }
    const own = { extra: { agentEgress: { httpsHosts: ["own.example.com"] } } };
    const egress = { extra: { agentEgress: {} } };

    test("AC-1.1: the root's host joins the repository's own on fresh and resumed runs", async () => {
      const w = await world();
      await useHosts(w, { root: { httpsHosts: ["root.example.com"] }, repositories: { repo: own } });
      expect((await w.run(false)).status).toBe("pass");
      w.setBehaviour(asks("Which database?"));
      await w.run(false);
      answer(w, "PostgreSQL");
      w.setBehaviour(() => ({}));
      await w.run(true);
      expect(w.calls.length).toBeGreaterThanOrEqual(3);
      for (const call of w.calls) expect(call.egress!.httpsHosts).toEqual(["root.example.com", "own.example.com"]);
    });

    test("AC-2.1: a stage's host reaches that stage's runs and not another stage's", async () => {
      const here = await world();
      await useHosts(here, { stages: { implementation: { httpsHosts: ["impl.example.com"] } }, repositories: { repo: egress } });
      expect((await here.run(false)).status).toBe("pass");
      expect(here.calls[0]!.egress!.httpsHosts).toEqual(["impl.example.com"]);
      const elsewhere = await world();
      await useHosts(elsewhere, { stages: { review: { httpsHosts: ["review.example.com"] } }, repositories: { repo: egress } });
      expect((await elsewhere.run(false)).status).toBe("pass");
      expect(elsewhere.calls[0]!.egress!.httpsHosts).toEqual([]);
    });

    test("AC-3.1: a repository's host does not reach another repository's runs; moved to this one it does", async () => {
      const w = await world();
      await useHosts(w, { repositories: { repo: egress, other: { settings: { httpsHosts: ["other.example.com"] }, ...egress } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.egress!.httpsHosts).toEqual([]);
      const moved = await world();
      await useHosts(moved, { repositories: { repo: { settings: { httpsHosts: ["other.example.com"] }, ...egress }, other: egress } });
      expect((await moved.run(false)).status).toBe("pass");
      expect(moved.calls[0]!.egress!.httpsHosts).toEqual(["other.example.com"]);
    });

  });

  test("a Claude Code agent gets the same handover as a Codex agent", async () => {
    const w = await world();
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude" };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude", workspaceAccess: "workspace-write" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    await w.run(false, { agent: "kaveh" });
    await w.run(false, { agent: "jamshid" });
    const section = (prompt: string) => /"handover": \{[\s\S]*?"worktree"/.exec(prompt)?.[0];
    expect(section(w.calls[0]!.prompt)).toBeDefined();
    expect(section(w.calls[1]!.prompt)).toBe(section(w.calls[0]!.prompt));
  });

  test("only a Codex agent is told how Codex code execution names Conveyor's tools", async () => {
    const w = await world();
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude" };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude", workspaceAccess: "read-only" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    await w.run(false, { agent: "kaveh" });
    await w.run(false, { agent: "jamshid" });
    const [codex, claude] = [w.calls[0]!.prompt, w.calls[1]!.prompt];
    expect(codex).toContain("This run is granted: agent.reportProgress.");
    expect(codex).toContain("In Codex code execution, the callable names of these tools are normalized as follows:");
    expect(codex).toContain("agent.reportProgress → tools.mcp__conveyor__agent_reportProgress");
    expect(codex).toContain("ALL_TOOLS");
    expect(claude).toContain("This run is granted: agent.reportProgress.");
    expect(claude).not.toContain("Codex");
    expect(claude).not.toContain("tools.mcp__conveyor__");
    expect(claude).not.toContain("ALL_TOOLS");
    // The run's MCP server explains the same to its agent.
    expect(w.leases[0]!.toolNameGuidance).toBe(codexProfile.toolNameGuidance);
    expect(w.leases[1]!.toolNameGuidance).toBeUndefined();
  });

  test("a read-only agent gets network (web search) but no writable roots", async () => {
    const w = await world();
    Object.assign(w.deps.config.agents.shirin!, { network: true, writableRoots: [w.root] });
    expect((await w.run(false, { agent: "shirin" })).status).toBe("pass");
    expect(w.calls[0]!.sandbox).toBe("read-only");
    expect(w.calls[0]!.network).toBe(true);
    expect(w.calls[0]!.writableRoots).toBeUndefined();
  });

  test("an agent without network gets none", async () => {
    const w = await world();
    expect((await w.run(false)).status).toBe("pass");
    expect(w.calls[0]!.network).toBeUndefined();
  });

  test("passes the run's abort signal to the harness", async () => {
    const w = await world();
    w.setBehaviour((call) => { expect(call.signal).toBeDefined(); return {}; });
    await w.run(false);
    expect(w.calls[0]!.signal).toBe(w.controller.signal);
    w.controller.abort();
    expect(w.calls[0]!.signal?.aborted).toBe(true);
  });

  test("a question parks the action and records what is needed to resume", async () => {
    const w = await world();
    w.setBehaviour(asks("Which database?"));
    const result = await w.run(false);
    expect(result).toEqual({ status: "pending", message: "Waiting for an answer: Which database?" });
    expect(w.leases[0]!.closed).toBe(true);
    expect(w.store.listRunsForExecution("i1", "implementation", "producer", "key-1")[0]).toMatchObject({ status: "succeeded", sessionId: "sess-1" });
  });

  test("a question answered before the run returned is continued on the next poll", async () => {
    const w = await world();
    w.setBehaviour((call, runId, store) => {
      const result = asks("Which database?")(call, runId, store);
      store.answerQuestion(store.listOpenQuestions()[0]!.id, "web", { answer: "SQLite" });
      return result;
    });
    expect(await w.run(false)).toEqual({ status: "pending", message: "Waiting for an answer: Which database?", after: 0 });
    w.setBehaviour(() => ({ summary: "Used SQLite" }));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls[1]!.answeredQuestion).toEqual({ question: "Which database?", answer: "SQLite" });
  });

  test("an open question stays pending without running the harness again", async () => {
    const w = await world();
    w.setBehaviour(asks("Which database?"));
    await w.run(false);
    const again = await w.run(true);
    expect(again).toEqual({ status: "pending", message: "Waiting for an answer: Which database?" });
    expect(w.calls).toHaveLength(1);
    expect(w.leases).toHaveLength(1);
  });

  test("a resume-capable and an incapable harness produce the same outcome once the question is answered", async () => {
    const outcomes: Array<Record<string, unknown>> = [];
    const finalCalls: Call[] = [];
    for (const sessionResume of [true, false]) {
      const w = await world({ sessionResume });
      w.setBehaviour(asks("Which database?"));
      await w.run(false);
      answer(w, "PostgreSQL");
      w.deps.config.agents.kaveh!.tasks = ["conversation.get"];
      w.setBehaviour(() => ({ summary: "Used PostgreSQL" }));
      const result = await w.run(true);
      expect(result.status).toBe("pass");
      outcomes.push(stripRun(outcome(result)));
      finalCalls.push(w.calls[1]!);
      expect(w.calls).toHaveLength(2);
      expect(w.calls[1]!.prompt).toContain("conversation.get → tools.mcp__conveyor__conversation_get");
      expect(w.calls[1]!.prompt).not.toContain("tools.mcp__conveyor__agent_reportProgress");
      expect(w.calls[1]!.prompt).toContain("Do not invent status names such as blocked-external");
    }
    expect(outcomes[0]).toEqual(outcomes[1]!);
    expect(outcomes[0]).toEqual({ agentId: "kaveh", status: "done", summary: "Used PostgreSQL", reason: null });

    const [resumed, fresh] = finalCalls as [Call, Call];
    expect(resumed.resumeSessionId).toBe("sess-1");
    expect(resumed.answeredQuestion).toEqual({ question: "Which database?", answer: "PostgreSQL" });
    expect(resumed.prompt).toContain("PostgreSQL");
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.answeredQuestion).toBeUndefined();
    expect(fresh.prompt).toContain("You are Kaveh.");
    expect(fresh.prompt).toContain("Which database?");
    expect(fresh.prompt).toContain("PostgreSQL");
  });

  test("a capable harness without a recorded session gets a fresh attempt with the answer", async () => {
    const w = await world({ sessionResume: true });
    w.setBehaviour((_c, runId, store) => {
      store.openQuestion({ issueId: "i1", runId, prompt: "Which?", reason: "r", options: [] });
      return { outcome: "failure", status: "needs-input", summary: "Asked", reason: "Which?", sessionId: null };
    });
    await w.run(false);
    answer(w, "A");
    w.setBehaviour(() => ({}));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls[1]!.resumeSessionId).toBeUndefined();
    expect(w.calls[1]!.prompt).toContain("Which?");
  });

  test("a crash during the resumed run keeps the answer for the next attempt", async () => {
    const w = await world({ sessionResume: false });
    w.setBehaviour(asks("Which database?"));
    await w.run(false);
    answer(w, "PostgreSQL");
    w.setBehaviour(() => { throw new Error("crashed"); });
    await expect(w.run(true)).rejects.toThrow("crashed");
    w.setBehaviour(() => ({ summary: "Used PostgreSQL" }));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls[2]!.prompt).toContain("Which database?");
    expect(w.calls[2]!.prompt).toContain("PostgreSQL");
  });

  test("a fresh execution of the same stage receives an earlier answered question", async () => {
    const w = await world();
    w.setBehaviour(asks("Old question?"));
    await w.run(false);
    answer(w, "old answer");
    w.setBehaviour(() => ({}));
    // A later visit of the same stage: a different execution key, resumed after a crash before any run.
    const other = await runTask(registry.require("agent.run"), {
      context: {}, config: { agent: "kaveh" }, deps: w.deps,
      instance: { id: "implement", stage: "implementation", idempotencyKey: "key-2", resumed: true },
    });
    expect(other.status).toBe("pass");
    expect(w.calls[1]!.resumeSessionId).toBeUndefined();
    expect(w.calls[1]!.prompt).toContain("Old question?");
    expect(w.calls[1]!.prompt).toContain("old answer");
  });

  test("a resumed execution that never asked a question runs a fresh attempt", async () => {
    const w = await world();
    w.setBehaviour(() => ({}));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.prompt).toContain('"answeredQuestions": {\n      "count": 0');
  });

  /** A configured stage: the packaged ones carry the gate that makes them what their name says; any other id carries its tasks as written. */
  const configured = (id: string, tasks?: { actions?: string[]; exitGate?: string[] }) => {
    const gates: Record<string, string[]> = { planning: ["item.testPlanComplete"], refinement: ["item.criteriaDefined"] };
    const own = tasks ?? { actions: id === "implementation" ? ["agent.run"] : [], exitGate: gates[id] ?? [] };
    return { id, settings: {}, actions: (own.actions ?? []).map((task) => ({ task })), exitGate: (own.exitGate ?? []).map((task) => ({ task })) };
  };

  describe("return-to-planning", () => {
    const withPlanning = (w: World, stages: Array<string | ReturnType<typeof configured>>) => {
      const config = w.deps.config as unknown as Record<string, unknown>;
      config.repositories = { repo: { folder: path.join(w.root, "repo-folder"), pipeline: "p" } };
      config.pipelines = { p: { stages: stages.map((stage) => typeof stage === "string" ? configured(stage) : stage) } };
    };
    const returns = (reason: string | null) => ({ outcome: "failure" as const, status: "return-to-planning", summary: "Plan is wrong", reason });

    test("returns the item to the planning stage with the reason", async () => {
      const w = await world();
      withPlanning(w, ["planning", "implementation"]);
      w.setBehaviour(() => returns("AC-1.2 cannot be tested through the public interface"));
      expect(await w.run(false)).toEqual({
        status: "fail", message: "AC-1.2 cannot be tested through the public interface", route: { return: "planning" },
      });
    });

    test("is refused without a reason, saying a reason is required", async () => {
      const w = await world();
      withPlanning(w, ["planning", "implementation"]);
      w.setBehaviour(() => returns("   "));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("a reason is required");
    });

    test("is refused when the stages have no planning stage, naming it", async () => {
      const w = await world();
      withPlanning(w, ["implementation"]);
      w.setBehaviour(() => returns("Wrong case"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("planning");
    });
  });

  describe("returns follow what a stage is configured with, not its id", () => {
    const planningStage = configured("test-design", { exitGate: ["item.testPlanComplete"] });
    const refinementStage = configured("intake", { exitGate: ["item.criteriaDefined", "item.refinementComplete"] });
    const build = configured("build", { actions: ["agent.run"] });
    const stagesOf = (w: World, stages: Array<ReturnType<typeof configured>>) => Object.assign(w.deps.config, {
      repositories: { repo: { folder: path.join(w.root, "repo-folder"), pipeline: "p" } }, pipelines: { p: { stages } },
    });
    const returns = (status: string, reason: string | null) => ({ outcome: "failure" as const, status, summary: "Wrong", reason });

    test("AC-18: return-to-planning routes to the stage with the test-plan gate, under any id", async () => {
      const w = await world();
      stagesOf(w, [refinementStage, planningStage, build]);
      w.setBehaviour(() => returns("return-to-planning", "  Wrong case  "));
      expect(await w.run(false)).toEqual({ status: "fail", message: "Wrong case", route: { return: "test-design" } });
    });

    test("AC-20: return-to-refinement routes to the stage with the criteria gate, under any id", async () => {
      const w = await world();
      stagesOf(w, [refinementStage, configured("breakdown-check", { exitGate: ["breakdown.reviewed"] }), planningStage, build]);
      w.setBehaviour(() => returns("return-to-refinement", "AC-2 is untestable"));
      expect(await w.run(false)).toEqual({ status: "fail", message: "AC-2 is untestable", route: { return: "intake" } });
    });

    test.each([["return-to-planning", "test-design"], ["return-to-refinement", "intake"]])("AC-21 and AC-22: %s with a blank reason is refused, whatever the stages are called", async (status) => {
      for (const reason of ["   ", "", null]) {
        const w = await world();
        stagesOf(w, [refinementStage, planningStage, build]);
        w.setBehaviour(() => returns(status, reason));
        const result = await w.run(false);
        expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
        expect((result as { message: string }).message).toContain("a reason is required");
        expect((result as { message: string }).message).toContain(status === "return-to-planning" ? "planning" : "refinement");
      }
    });

    test("AC-21: a blank reason is reported before a missing destination", async () => {
      const w = await world();
      stagesOf(w, [build]);
      w.setBehaviour(() => returns("return-to-planning", "  "));
      expect((await w.run(false) as { message: string }).message).toContain("a reason is required");
    });

    test("AC-23: with no stage that has the test-plan gate there is no destination, even for a stage named planning", async () => {
      for (const stages of [[build], [configured("planning", { actions: ["agent.run"], exitGate: ["change.criteriaChecked"] }), build]]) {
        const w = await world();
        stagesOf(w, stages);
        w.setBehaviour(() => returns("return-to-planning", "Wrong case"));
        const result = await w.run(false);
        expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
        expect(result).not.toHaveProperty("route.return");
        expect((result as { message: string }).message).toContain("no planning stage");
      }
    });

    test("AC-24: with no stage that has the criteria gate there is no destination, even for a stage named refinement", async () => {
      for (const stages of [[planningStage, build], [configured("refinement", { actions: ["agent.run"] }), planningStage, build]]) {
        const w = await world();
        stagesOf(w, stages);
        w.setBehaviour(() => returns("return-to-refinement", "Wrong criterion"));
        const result = await w.run(false);
        expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
        expect(result).not.toHaveProperty("route.return");
        expect((result as { message: string }).message).toContain("no refinement stage");
      }
    });
  });

  describe("return-to-refinement", () => {
    const withStages = (w: World, stages: Array<string | ReturnType<typeof configured>>) => {
      Object.assign(w.deps.config, {
        repositories: { repo: { folder: path.join(w.root, "repo-folder"), pipeline: "p" } },
        pipelines: { p: { stages: stages.map((stage) => typeof stage === "string" ? configured(stage) : stage) } },
      });
    };
    const returns = (reason: string | null, status = "return-to-refinement") => ({ outcome: "failure" as const, status, summary: "Criterion is wrong", reason });
    const all = ["refinement", "planning", "implementation"];

    test("returns the item to the refinement stage", async () => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns("AC-3 needs a [Manual] marker"));
      expect(await w.run(false)).toEqual({ status: "fail", message: "AC-3 needs a [Manual] marker", route: { return: "refinement" } });
    });

    test("an unknown near-miss status is still an invalid result", async () => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns("Wrong", "return-to-refinment"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain('unexpected failure status "return-to-refinment"');
    });

    test("carries the reason trimmed", async () => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns("  \n AC-4 bundles two behaviours: split it into two criteria \n "));
      expect(await w.run(false)).toMatchObject({ message: "AC-4 bundles two behaviours: split it into two criteria", route: { return: "refinement" } });
    });

    test.each([["   "], [""], [null]])("is refused for the reason %j, saying a reason is required", async (reason) => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns(reason));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("a reason is required");
      expect((result as { message: string }).message).toContain("refinement");
    });

    test("is refused when the stages have no refinement stage, naming it", async () => {
      const w = await world();
      withStages(w, ["planning", "implementation"]);
      w.setBehaviour(() => returns("Wrong criterion"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("no refinement stage");
    });

    test("is refused, without throwing, when no pipeline is configured", async () => {
      const w = await world();
      w.setBehaviour(() => returns("Wrong criterion"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("no refinement stage");
    });

    test("a missing reason is reported before a missing stage", async () => {
      const w = await world();
      withStages(w, ["planning"]);
      w.setBehaviour(() => returns(""));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("a reason is required");
    });

    test("after the return and a criteria change, only a freshly recorded plan passes the gate", async () => {
      const w = await world();
      withStages(w, all);
      Object.assign(w.deps.config, { labels: { enrollment: "conveyor", metadata: { noSplit: "conveyor:no-split" } } });
      const issue = (body: string) => ({ id: "i1", number: 7, url: "https://x/7", title: "Fix it", body, state: "open" as const, labels: ["conveyor"], updatedAt: "2026-01-01T00:00:00Z" });
      const body = [
        "<!-- conveyor:acceptance-criteria:start -->",
        "- [ ] One <!-- conveyor:criterion:AC-1 -->", "- [ ] Two <!-- conveyor:criterion:AC-2 -->",
        "<!-- conveyor:acceptance-criteria:end -->", "",
      ].join("\n");
      let source = issue(body);
      w.store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body, sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      Object.assign(w.deps, {
        items: {
          getIssue: async () => source,
          managedRevision: (text: string) => parseManagedSections(text).revision,
          updateManagedSection: async (input: { section: ManagedSectionName; markdown: string; expectedRevision: string; baseBody: string }) => {
            source = { ...source, body: upsertManagedSection(input.baseBody, input.section, input.markdown, input.expectedRevision) };
            return source;
          },
        },
      });
      const kase = (id: string, criterionId: string) => ({ id, criterionId, proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind: "behaviour" });
      const constraints = { mustNotTouch: ["x"], reuse: ["y"], redLines: ["z"] };
      const tool = (name: string, input: unknown) => runTask(registry.require(name), {
        context: {}, config: {}, deps: w.deps, input, actor: "agent", instance: { id: name, stage: "planning", idempotencyKey: "k", resumed: false },
      } as never);
      const gate = async () => {
        const loaded = (outcome(await tool("item.load", {}) as TaskResult)) as unknown as Partial<TaskContext>["item"];
        return runTask(registry.require("item.testPlanComplete"), {
          context: { item: loaded }, config: {}, deps: w.deps, instance: { id: "g", stage: "planning", idempotencyKey: "k", resumed: false },
        } as never);
      };
      await tool("item.setTestPlan", { cases: [kase("AC-1.1", "AC-1"), kase("AC-2.1", "AC-2")], constraints });
      expect((await gate()).status).toBe("pass");

      w.setBehaviour(() => returns("AC-2 needs a [Manual] marker"));
      expect(await w.run(false)).toMatchObject({ status: "fail", route: { return: "refinement" } });

      await tool("item.setCriteria", { criteria: [{ id: "AC-1", text: "One" }, { id: "AC-2", text: "Two [Manual]" }, { id: "AC-3", text: "Three" }] });
      expect(await gate()).toMatchObject({ status: "fail", message: expect.stringContaining("recorded again") });
      await tool("item.setTestPlan", { cases: [kase("AC-1.1", "AC-1"), { ...kase("AC-2.1", "AC-2"), kind: "manual" }, kase("AC-3.1", "AC-3")], constraints });
      expect((await gate()).status).toBe("pass");
    });

    test("the two returns route to their own stages, never swapped", async () => {
      const planning = await world();
      withStages(planning, all);
      planning.setBehaviour(() => returns("Plan is wrong", "return-to-planning"));
      expect(await planning.run(false)).toMatchObject({ route: { return: "planning" } });
      const refinement = await world();
      withStages(refinement, all);
      refinement.setBehaviour(() => returns("Criterion is wrong"));
      expect(await refinement.run(false)).toMatchObject({ route: { return: "refinement" } });
    });
  });

  test.each([
    ["blocked", "Cannot reach the registry"],
    ["rejected", "Out of scope"],
  ])("%s stops with the agent's reason", async (status, reason) => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status, summary: "No go", reason }));
    expect(await w.run(false)).toMatchObject({ status: "fail", message: reason, route: { stop: status } });
    expect(w.calls[0]!.prompt).toContain("name the concrete blocker, the evidence that established it, and the exact action");
    expect(w.store.listConversationMessages("i1").at(-1)?.message).toBe(
      `Implementation stopped as ${status}.\n\n**Why:** ${reason}.\n\n**Summary:** No go.`,
    );
  });

  test("a stop keeps the line breaks of its reason and summary", async () => {
    const w = await world();
    const reason = "Two things stop this item.\n\n1. The login is refused.\n2. The deploy key is missing.\n\nChoose one option.";
    w.setBehaviour(() => ({ outcome: "failure", status: "blocked", summary: "Done so far:\n- Tests written.\n- Code not pushed.", reason }));
    await w.run(false);
    const message = w.store.listConversationMessages("i1").at(-1)!.message;
    expect(message).toStartWith("Implementation stopped as blocked.");
    expect(message).toContain(reason);
    expect(message).toContain("- Tests written.\n- Code not pushed.");
  });

  test("a long reason is shortened only after a complete sentence", async () => {
    const reasonOf = async (reason: string) => {
      const w = await world();
      w.setBehaviour(() => ({ outcome: "failure", status: "blocked", summary: "No go", reason }));
      await w.run(false);
      return /\*\*Why:\*\* ([\s\S]*)\n\n\*\*Summary/.exec(w.store.listConversationMessages("i1").at(-1)!.message)![1]!;
    };
    const long = Array.from({ length: 40 }, (_, index) => `Step ${index + 1} failed for a reason that is stated here.`).join(" ");
    const cut = await reasonOf(long);
    expect(cut.length).toBeLessThan(long.length);
    expect(long.startsWith(cut)).toBe(true);
    expect(cut).toEndWith("here.");
    expect(cut).not.toContain("…");
    const firstSentence = `${"word ".repeat(130).trim()} end.`;
    expect(await reasonOf(`${firstSentence} Then a short one.`)).toBe(firstSentence);
    expect(await reasonOf("One short sentence.")).toBe("One short sentence.");
  });

  test("treats a shutdown-only control socket blocker as interrupted, but preserves a substantive blocker", async () => {
    const w = await world();
    w.controller.abort();
    w.setBehaviour(() => ({ outcome: "failure", status: "blocked", summary: "Conveyor calls failed: socket connection was closed unexpectedly", reason: "The socket connection was closed unexpectedly" }));
    expect(await w.run(false)).toEqual({ status: "fail", message: "Agent control connection was interrupted by service shutdown", route: { stop: "interrupted" } });
    expect(w.store.listRunsForExecution("i1", "implementation", "producer", "key-1")[0]).toMatchObject({ status: "interrupted" });

    const substantive = await world();
    substantive.controller.abort();
    substantive.setBehaviour(() => ({ outcome: "failure", status: "blocked", summary: "Socket connection was closed unexpectedly", reason: "Permission denied while publishing after the socket connection was closed unexpectedly" }));
    expect(await substantive.run(false)).toMatchObject({ status: "fail", message: "Permission denied while publishing after the socket connection was closed unexpectedly", route: { stop: "blocked" } });
  });

  test("changes-requested with a finding recorded in the run passes so the gates decide", async () => {
    const w = await world();
    w.setBehaviour((_call, runId, store) => {
      new ReviewFindings(store.sqlite()).create({ issueId: "i1", runId, author: "kaveh", headSha: "h1", body: "Rename this" });
      return { outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "see findings" };
    });
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    expect(outcome(result)).toMatchObject({ status: "changes-requested", reason: "see findings" });
  });

  test.each(["earlier-agent", "imported"] as const)("changes-requested reuses an open %s finding without creating a duplicate", async (source) => {
    const w = await world();
    const findings = new ReviewFindings(w.store.sqlite());
    if (source === "earlier-agent") {
      findings.create({ issueId: "i1", runId: "earlier", author: "reviewer", headSha: "older-head", body: "Still needs fixing" });
    } else {
      findings.importNative("i1", [{ providerKey: "thread:1", author: "review-bot", trusted: true, body: "Still needs fixing", url: "https://x/7#review", path: null, line: null, resolved: false }], "older-head", "2026-01-01T00:00:00Z");
    }
    const original = findings.list("i1")[0]!;
    for (const outcome of ["failure", "success"] as const) {
      w.setBehaviour(() => ({ outcome, status: "changes-requested", summary: `Needs work: ${original.id}`, reason: outcome === "failure" ? "see existing finding" : null }));
      expect((await w.run(false)).status).toBe("pass");
      expect(findings.list("i1").map((finding) => finding.id)).toEqual([original.id]);
    }
    expect(w.calls[0]!.prompt).toContain("do not create duplicate findings");
  });

  test("changes-requested with no finding is an error stop", async () => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "no evidence" }));
    expect(await w.run(false)).toEqual({
      status: "fail", message: "Reviewer requested changes without an open finding for this item", route: { stop: "error" },
    });
  });

  test("AC-4.4: changes-requested is not satisfied by a finding closed as won't fix", async () => {
    const w = await world();
    const findings = new ReviewFindings(w.store.sqlite());
    const finding = findings.create({ issueId: "i1", runId: null, author: "reviewer", headSha: "older-head", body: "Advisory", priority: "P3" });
    findings.wontFix("i1", finding.id, "conveyor");
    w.setBehaviour(() => ({ outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "advisory only" }));
    expect(await w.run(false)).toEqual({
      status: "fail", message: "Reviewer requested changes without an open finding for this item", route: { stop: "error" },
    });
  });

  test.each(["resolved", "dismissed", "withdrawn"] as const)("changes-requested cannot reuse a %s finding", async (state) => {
    const w = await world();
    const findings = new ReviewFindings(w.store.sqlite());
    findings.importNative("i1", [{ providerKey: "thread:1", author: "reviewer", trusted: true, body: "Old finding", url: "https://x/7#review", path: null, line: null, resolved: false }], "older-head", "2026-01-01T00:00:00Z");
    const finding = findings.list("i1")[0]!;
    if (state === "resolved") findings.resolve("i1", finding.id, "reviewer");
    else if (state === "dismissed") findings.dismiss("i1", finding.id, { actor: "owner", reason: "does not apply", at: "2026-01-02T00:00:00Z" });
    else findings.importNative("i1", [], "current-head", "2026-01-02T00:00:00Z");
    expect(findings.get("i1", finding.id)?.state).toBe(state);
    w.setBehaviour(() => ({ outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "old finding" }));
    expect(await w.run(false)).toMatchObject({ status: "fail", route: { stop: "error" } });
  });

  test("an open finding for another item does not justify changes-requested even when created by this run", async () => {
    const w = await world();
    w.store.upsertIssue({ id: "other", repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://x/8", title: "Other item", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    w.setBehaviour((_call, runId, store) => {
      new ReviewFindings(store.sqlite()).create({ issueId: "other", runId, author: "reviewer", headSha: "head", body: "Other item defect" });
      return { outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "unrelated finding" };
    });
    expect(await w.run(false)).toMatchObject({ status: "fail", route: { stop: "error" } });
  });

  test("an unknown failure status is an actionable invalid result", async () => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status: "blocked-external", summary: "Hm", reason: "because" }));
    const result = await w.run(false) as Extract<TaskResult, { status: "fail" }>;
    expect(result.route).toEqual({ stop: "error" });
    expect(result.message).toContain("Agent returned an invalid result");
    expect(result.message).toContain("blocked-external");
  });

  test("needs-input without an open question is an actionable invalid result", async () => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status: "needs-input", summary: "Hm", reason: "?" }));
    const result = await w.run(false) as Extract<TaskResult, { status: "fail" }>;
    expect(result.route).toEqual({ stop: "error" });
    expect(result.message).toContain("Agent returned an invalid result");
    expect(result.message).toContain("question");
  });

  test("a harness failure marks the run failed, closes the lease and propagates", async () => {
    const w = await world();
    w.setBehaviour(() => { throw new Error("codex crashed"); });
    await expect(w.run(false)).rejects.toThrow("codex crashed");
    expect(w.leases[0]!.closed).toBe(true);
    expect(w.store.getRun(w.leases[0]!.runId)?.status).toBe("failed");
  });

  test("requires a configured agent", async () => {
    const w = await world();
    await expect(w.run(false, { agent: "nobody" })).rejects.toThrow("unknown agent: nobody");
    await expect(w.run(false, {})).rejects.toThrow();
  });
});

describe("agent tools", () => {
  const tool = (w: World, name: string, input: unknown, run: { id: string; actor: { id: string; name: string; title: string } | null } | undefined) =>
    runTask(registry.require(name), {
      context: {}, config: {}, deps: { store: w.store, config: {}, issueId: "i1", ...(run ? { run } : {}) } as unknown as TaskDeps, input,
      instance: { id: name, stage: "implementation", idempotencyKey: "k", resumed: false },
    });
  const actor = { id: "kaveh", name: "Kaveh", title: "Implementer" };

  async function withRun() {
    const w = await world();
    w.setBehaviour(() => ({}));
    await w.run(false);
    return { w, run: { id: w.leases[0]!.runId, actor } };
  }
  const events = (w: World, runId: string) => w.store.listRunEventsPage(runId, { limit: 50 }).events.map((e: { type: string; payload: unknown }) => [e.type, e.payload]);

  test("askQuestion normalizes a value-backed structured choice and records the event", async () => {
    const { w, run } = await withRun();
    const result = await tool(w, "agent.askQuestion", {
      prompt: "Which?", reason: "Need it", options: [{ label: " Current main commit ", value: " current-main ", description: "Use the current main commit." }], allowFreeText: false, maxSelections: 2,
    }, run);
    const questionId = (outcome(result) as { questionId: string }).questionId;
    expect(outcome(result)).toEqual({ accepted: true, questionId });
    expect(w.store.getQuestion(questionId)).toMatchObject({
      prompt: "Which?", reason: "Need it", runId: run.id, allowFreeText: false, maxSelections: 2, minSelections: 1, status: "open",
      options: [{ id: "current-main", label: "Current main commit", description: "Use the current main commit." }],
    });
    expect(events(w, run.id)).toContainEqual(["question", { questionId }]);
  });

  test("askQuestion keeps valid choices when another choice is malformed", async () => {
    const { w, run } = await withRun();
    const result = await tool(w, "agent.askQuestion", {
      prompt: "Which?", reason: "Need it", options: [{ id: "yes", label: "Yes" }, null], allowFreeText: false,
    }, run);
    const questionId = (outcome(result) as { questionId: string }).questionId;
    expect(w.store.getQuestion(questionId)?.options).toEqual([{ id: "yes", label: "Yes" }]);
  });

  test("askQuestion rejects a question with neither a usable choice nor free text", async () => {
    const { w, run } = await withRun();
    await expect(tool(w, "agent.askQuestion", {
      prompt: "Which?", reason: "Need it", options: [{ id: "missing-label" }], allowFreeText: false,
    }, run)).rejects.toThrow("at least one valid choice or free-text input");
    expect(w.store.listOpenQuestions()).toEqual([]);
  });

  test("report tools record run events; reportProgress also posts to the conversation", async () => {
    const { w, run } = await withRun();
    for (const [name, event] of [["agent.reportRationale", "report_rationale"], ["agent.reportBlocker", "report_blocker"], ["agent.reportResult", "report_result"], ["agent.reportMilestone", "report_milestone"]] as const) {
      expect(outcome(await tool(w, name, { note: name }, run))).toEqual({ accepted: true });
      expect(events(w, run.id)).toContainEqual([event, { note: name }]);
    }
    await tool(w, "agent.reportProgress", { message: "Halfway" }, run);
    expect(events(w, run.id)).toContainEqual(["report_progress", { message: "Halfway" }]);
    const last = w.store.listConversationMessages("i1").at(-1)!;
    expect(last).toMatchObject({ actorType: "agent", actorId: "kaveh", actorName: "Kaveh", actorTitle: "Implementer", message: "Halfway", runId: run.id, stageId: "implementation" });
  });

  test("recordArtifact records one event for both legacy tool names", async () => {
    const { w, run } = await withRun();
    await tool(w, "agent.recordArtifact", { name: "log", path: "a.txt" }, run);
    expect(events(w, run.id)).toContainEqual(["record_artifact", { name: "log", path: "a.txt" }]);
  });

  test("progress without an actor records only the event", async () => {
    const { w, run } = await withRun();
    const before = w.store.listConversationMessages("i1").length;
    await tool(w, "agent.reportProgress", { message: "x" }, { id: run.id, actor: null });
    expect(w.store.listConversationMessages("i1")).toHaveLength(before);
  });

  test("a tool call needs a run", async () => {
    const { w } = await withRun();
    await expect(tool(w, "agent.reportRationale", {}, undefined)).rejects.toThrow("run");
  });

  test("conversation.get returns the issue's messages, capped at 100", async () => {
    const { w } = await withRun();
    for (let i = 0; i < 3; i++) w.store.appendConversationMessage({ issueId: "i1", runId: null, stageId: "implementation", actorType: "user", actorId: "u", actorName: "U", actorTitle: null, message: `m${i}` });
    const result = outcome(await tool(w, "conversation.get", { limit: 2 }, undefined)) as { issueId: string; messages: Array<{ message: string }> };
    expect(result.issueId).toBe("i1");
    expect(result.messages).toHaveLength(2);
    const all = outcome(await tool(w, "conversation.get", {}, undefined)) as { messages: unknown[] };
    expect(all.messages.length).toBeGreaterThanOrEqual(3);
    expect((await tool(w, "conversation.get", { limit: 1, extra: true }, undefined)).status).toBe("pass");
    expect(registry.require("conversation.get")).toMatchObject({ kind: "tool" });
  });
});

describe("agent.run toolchain paths", () => {
  const dir = async (w: World, name: string) => { const d = path.join(w.root, name); await mkdir(d, { recursive: true }); return d; };
  /** A run of the world's agent in another repository or at another stage. */
  const runAt = (w: World, repository: string, stage: string) => {
    Object.assign(w.deps, { repository: { id: repository, address: "o/r", folder: "/f", baseBranch: "main" } });
    Object.assign(w.context.run!, { stage });
    return runTask(registry.require("agent.run"), {
      context: w.context, deps: w.deps, config: { agent: "kaveh" },
      instance: { id: "implement", stage, idempotencyKey: `key-${repository}-${stage}`, resumed: false },
    });
  };
  const stageSettings = (w: World, repository: string, stage: string, settings: Record<string, unknown>) => {
    Object.assign(w.config.pipelines[repository]!.stages.find((candidate) => candidate.id === stage)!, { settings });
  };

});

describe("agent.run continues blocked work the pipeline can address", () => {
  const findingGate = { id: "findings", task: "change.findingsResolved", onFail: { return: "implementation" } };
  const OPEN = "Open review finding FID (Rename this) is still unresolved and must be fixed in the code.";
  const blocked = (reason: string) => ({ outcome: "failure" as const, status: "blocked", summary: "Cannot pass", reason });
  const approval = { reviewer: "shirin", headSha: "h1", checkedAt: "2026-01-01T00:00:00Z" };

  type Setup = { stage?: string; finding?: boolean; failedCi?: boolean; approved?: string[]; operator?: boolean; enabled?: boolean; review?: boolean };
  async function ready(setup: Setup = {}) {
    const w = await world();
    const { stage = "implementation", finding = false, failedCi = false, approved = ["AC-1", "AC-2"], operator = true, enabled = true, review = true } = setup;
    w.config.settings.continueBlockedWork = enabled;
    if (operator) w.config.web.steering = { agent: "kaveh", workspace: "/tmp/operator" } as never;
    if (stage === "review" && review) Object.assign(w.config.pipelines.repo!.stages[1]!, { exitGate: [findingGate] });
    Object.assign(w.context, {
      run: { stage, attempt: 1, feedback: null, taskInstanceId: "implement" },
      item: { criteria: [{ id: "AC-1", text: "First", manual: false }, { id: "AC-2", text: "Second", manual: false }] },
      change: { headSha: "h1", criteria: ["AC-1", "AC-2"].map((id) => ({ id, approval: approved.includes(id) ? approval : null })) },
      ci: { headSha: "h1", runs: [{ id: "r1", name: "unit-tests", state: failedCi ? "failed" : "passed", url: null, rerunnable: true, hasLog: true, log: "FAIL tests/a.test.ts > parses input" }] },
    });
    const id = finding ? new ReviewFindings(w.store.sqlite()).create({ issueId: "i1", runId: "earlier", author: "shirin", headSha: "h1", body: "Rename this" }).id : "F-0";
    return { w, id };
  }
  const agent = (stage: string) => (stage === "review" ? "shirin" : "kaveh");
  const run = (w: World, stage = "implementation") => w.run(false, { agent: agent(stage) });
  const STOP = { status: "fail" as const, route: { stop: "blocked" } };

  test("an open review finding returns to the stage that corrects findings, with the agent's reason and the finding id", async () => {
    const { w, id } = await ready({ stage: "review", finding: true });
    w.setBehaviour(() => blocked(OPEN.replace("FID", id)));
    const result = await run(w, "review");
    expect(result).toMatchObject({ status: "fail", route: { return: "implementation" } });
    expect((result as { route: object }).route).not.toHaveProperty("stop");
    expect((result as { message: string }).message).toContain(id);
    expect((result as { message: string }).message).toContain("must be fixed in the code");
  });

  test("a finding block the pipeline cannot route anywhere keeps the blocked stop", async () => {
    const { w, id } = await ready({ stage: "review", finding: true, review: false });
    Object.assign(w.config.pipelines.repo!.stages[1]!, { exitGate: [{ id: "findings", task: "change.findingsResolved", onFail: { stop: "blocked" } }] });
    w.setBehaviour(() => blocked(OPEN.replace("FID", id)));
    expect(await run(w, "review")).toMatchObject({ ...STOP, message: OPEN.replace("FID", id) });
  });

  test("failing tests recorded in the current head's CI return to the current stage", async () => {
    const { w } = await ready({ failedCi: true });
    const reason = "The unit tests fail: parses input in tests/a.test.ts still fails after my change; I ran out of attempts.";
    w.setBehaviour(() => blocked(reason));
    const result = await run(w);
    expect(result).toMatchObject({ status: "fail", message: reason, route: { return: "implementation" } });
  });

  test("failing tests blocked from a stage without the ci gate return to the stage that holds it", async () => {
    const { w } = await ready({ stage: "review", failedCi: true });
    Object.assign(w.config.pipelines.repo!.stages[0]!, { exitGate: [{ id: "ci", task: "ci.passed", onFail: { stop: "blocked" } }] });
    w.setBehaviour(() => blocked("The unit tests fail."));
    expect(await run(w, "review")).toMatchObject({ status: "fail", route: { return: "implementation" } });
  });

  test("a gate whose return names a missing stage keeps the blocked stop", async () => {
    const { w, id } = await ready({ stage: "review", finding: true, review: false });
    Object.assign(w.config.pipelines.repo!.stages[1]!, { exitGate: [{ id: "findings", task: "change.findingsResolved", onFail: { return: "nowhere" } }] });
    w.setBehaviour(() => blocked(OPEN.replace("FID", id)));
    expect(await run(w, "review")).toMatchObject(STOP);
  });

  test("an unsatisfied acceptance criterion returns to the current stage", async () => {
    const { w } = await ready({ approved: ["AC-1"] });
    w.setBehaviour(() => blocked("Acceptance criterion AC-2 is not satisfied: the error path is still untested and unimplemented."));
    const result = await run(w);
    expect(result).toMatchObject({ status: "fail", route: { return: "implementation" } });
    expect((result as { message: string }).message).toContain("AC-2");
  });

  test.each([
    ["findings and tests", "Open review finding FID and the unit tests fail."],
    ["findings and criteria", "Open review finding FID is unresolved and AC-2 is not satisfied."],
    ["tests and criteria", "The unit tests fail and AC-2 is not satisfied."],
  ])("%s together are continued", async (_name, reason) => {
    const { w, id } = await ready({ finding: true, failedCi: true, approved: ["AC-1"] });
    w.setBehaviour(() => blocked(reason.replace("FID", id)));
    const result = await run(w);
    expect(result).toMatchObject({ status: "fail", route: { return: "implementation" } });
    expect((result as { route: object }).route).not.toHaveProperty("stop");
  });

  test("the failure carries the evidence that identifies the unfinished work", async () => {
    const { w, id } = await ready({ finding: true, failedCi: true, approved: ["AC-1"] });
    const reason = `Remaining work: open finding ${id} is unresolved; the unit tests fail; AC-2 is not satisfied.`;
    w.setBehaviour(() => blocked(reason));
    const result = await run(w) as { message: string; details: { requiredFixes: string[]; evidence: string[] } };
    expect(result.message).toContain(reason);
    expect(result.details.requiredFixes.length).toBeGreaterThan(0);
    expect(result.details.evidence.length).toBeGreaterThan(0);
    const all = [...result.details.requiredFixes, ...result.details.evidence].join("\n");
    for (const needle of [id, "unit-tests", "AC-2", "Rename this"]) expect(all).toContain(needle);
  });

  test.each([
    ["an external credential", "Open finding FID is unresolved, and I am also waiting for the vendor to grant API credentials."],
    ["a service outage", "Open finding FID is unresolved and the unit tests fail, and the staging service is down so they cannot run."],
    ["another repository", "AC-2 is not satisfied and depends on another repository releasing its package first."],
  ])("a block that also names %s keeps the blocked stop", async (_name, reason) => {
    const { w, id } = await ready({ finding: true, failedCi: true, approved: ["AC-1"] });
    w.setBehaviour(() => blocked(reason.replace("FID", id)));
    expect(await run(w)).toMatchObject({ ...STOP, message: reason.replace("FID", id) });
  });

  test.each([
    ["a product decision", "Open finding FID is unresolved, but fixing it needs a product decision from the owner."],
    ["the owner deciding", "Open finding FID is unresolved and the owner must decide which behaviour is intended."],
    ["human approval", "AC-2 is unsatisfied and requires human approval of the scope change."],
  ])("a block that also names %s keeps the blocked stop", async (_name, reason) => {
    const { w, id } = await ready({ finding: true, failedCi: true, approved: ["AC-1"] });
    w.setBehaviour(() => blocked(reason.replace("FID", id)));
    expect(await run(w)).toMatchObject({ ...STOP, message: reason.replace("FID", id) });
  });

  test.each([
    ["no findings", () => {}],
    ["the only finding is resolved", (f: ReviewFindings, issue: string, id: string) => { f.resolve(issue, id, "kaveh"); }],
    ["the only finding is dismissed", (f: ReviewFindings, issue: string, id: string) => { f.dismiss(issue, id, { actor: "owner", reason: "no", at: "2026-01-01T00:00:00Z" }); }],
    ["the only open finding belongs to another item", (f: ReviewFindings, issue: string, id: string, w: World) => {
      w.store.upsertIssue({ id: "i2", repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://x/8", title: "Other", body: "B", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      w.store.sqlite().run("UPDATE findings SET issue_id = 'i2' WHERE id = ?", [id]);
    }],
  ])("findings the item does not hold open (%s) are not continued", async (name, close) => {
    const reason = "Open review finding F-9 is still unresolved.";
    const { w, id } = await ready({ stage: "review", finding: name !== "no findings" });
    close(new ReviewFindings(w.store.sqlite()), "i1", id, w);
    w.setBehaviour(() => blocked(reason));
    expect(await run(w, "review")).toMatchObject({ ...STOP, message: reason });
  });

  test.each([
    ["no CI recorded", (c: Record<string, unknown>) => { c.ci = null; }],
    ["every run passed", () => {}],
    ["the failed run is for an older head", (c: Record<string, unknown>) => { (c.ci as { headSha: string }).headSha = "old"; }],
  ])("failing tests the CI evidence does not show (%s) are not continued", async (_name, mutate) => {
    const { w } = await ready({ failedCi: _name !== "every run passed" });
    mutate(w.context as Record<string, unknown>);
    w.setBehaviour(() => blocked("The unit tests fail."));
    expect(await run(w)).toMatchObject({ ...STOP, message: "The unit tests fail." });
  });

  test.each([
    ["every criterion approved", { approved: ["AC-1", "AC-2"] }, "AC-2 is not satisfied."],
    ["only a manual criterion unapproved", { approved: ["AC-1"], manualAc2: true }, "AC-2 is not satisfied."],
    ["the named criterion does not exist", { approved: ["AC-1"] }, "AC-9 is not satisfied."],
  ])("unsatisfied criteria the item does not show (%s) are not continued", async (_name, setup, reason) => {
    const { w } = await ready(setup);
    if ((setup as { manualAc2?: boolean }).manualAc2) (w.context.item!.criteria[1] as { manual: boolean }).manual = true;
    w.setBehaviour(() => blocked(reason));
    expect(await run(w)).toMatchObject({ ...STOP, message: reason });
  });

  test("one corroborated kind plus one uncorroborated kind, and a block naming no unfinished work, keep the blocked stop", async () => {
    const mixed = await ready({ finding: true });
    const reason = `Open finding ${mixed.id} is unresolved and the unit tests fail.`;
    mixed.w.setBehaviour(() => blocked(reason));
    expect(await run(mixed.w)).toMatchObject({ ...STOP, message: reason });
    const vague = await ready({ finding: true, failedCi: true, approved: [] });
    vague.w.setBehaviour(() => blocked("Cannot continue; I could not complete this stage."));
    expect(await run(vague.w)).toMatchObject({ ...STOP, message: "Cannot continue; I could not complete this stage." });
  });

  test("with the switch off or no Operator, an otherwise eligible block stays a stop", async () => {
    for (const setup of [{ enabled: false }, { operator: false }]) {
      const { w, id } = await ready({ finding: true, failedCi: true, approved: ["AC-1"], ...setup });
      const reason = `Remaining work: open finding ${id} is unresolved; the unit tests fail; AC-2 is not satisfied.`;
      w.setBehaviour(() => blocked(reason));
      expect(await run(w)).toMatchObject({ ...STOP, message: reason });
    }
  });

  test("only blocked is continued: rejected stays a stop even with every condition met", async () => {
    const { w, id } = await ready({ finding: true, failedCi: true, approved: ["AC-1"] });
    const reason = `Remaining work: open finding ${id} is unresolved; the unit tests fail; AC-2 is not satisfied.`;
    w.setBehaviour(() => ({ outcome: "failure", status: "rejected", summary: "No", reason }));
    expect(await run(w)).toMatchObject({ status: "fail", message: reason, route: { stop: "rejected" } });
  });
});
