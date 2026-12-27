import { runClaudeCode } from "./claude-code";
import { claudeCodeProfile } from "./profile";
import { readClaudeQuota } from "./quota";
import { claudeSessionProblem } from "./sessions";
import type { Harness } from "../../harness/types";

/** Claude Code as a harness (read-only agents). Sessions persist so `--resume` can continue them. */
export const claudeCodeHarness: Harness = {
  id: "claude-code",
  capabilities: { sessionResume: true },
  profile: claudeCodeProfile,
  // Claude Code reports its quota in its stream, which Conveyor stores with the run's events.
  quota: ({ harnessEvents }) => readClaudeQuota(harnessEvents()),
  sessionProblem: claudeSessionProblem,
  run: ({ answeredQuestion: _answeredQuestion, ...input }) => runClaudeCode(input),
  // The Operator: a read-only or workspace-write turn whose final message is the report.
  steer: async ({ filesystem, mcp, ...input }) => {
    if (!mcp) throw new Error("An Operator run on Claude Code needs the scoped Conveyor MCP server");
    const run = await runClaudeCode({ ...input, mcp, report: true, ...(filesystem === "scratch" ? { confined: true } : {}) });
    return {
      summary: run.stageResult.summary, sessionId: run.sessionId, usage: run.usage, durationMs: run.durationMs,
      exitCode: run.exitCode, stderr: run.stderr, ...(run.cleanupError ? { cleanupError: run.cleanupError } : {}),
    };
  },
};
