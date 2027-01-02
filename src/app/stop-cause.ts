// The cause a stop is recorded with when it comes from a failure outside a stage's own tasks (a runner crash, a lost worker,
// a harness that cannot run). A failure that establishes no more specific cause is Other.

import type { StopCause } from "../core/stop-cause";
import { ContainerSetupError } from "../isolation/agent-container";
import { ExecutionLostError, NoWorkerError } from "../execution/types";
import { WorkspaceError } from "../workspace/manager";
import { isUsageLimitError } from "./retry-policy";

const LOGIN_FAILURE = /\b(?:claude code|codex|claude|harness) login\b|\blogin (?:has )?expired\b|\bnot logged in\b|\bclaude login\b|\bcodex login\b|\blogin (?:failed|is missing|is unreadable)\b/i;
const MISSING_TOOL = /not installed or not found on PATH|command not found|spawn \S+ ENOENT|executable file not found/i;

const chain = (error: unknown): unknown[] => {
  const links: unknown[] = [];
  for (let current: unknown = error; current !== undefined && current !== null && links.length < 4; current = current instanceof Error ? current.cause : undefined) links.push(current);
  return links;
};

const messages = (error: unknown): string => {
  const parts: string[] = [];
  for (let current: unknown = error, depth = 0; current !== undefined && current !== null && depth < 4; depth += 1) {
    if (current instanceof Error) { parts.push(current.message); current = current.cause; } else { parts.push(String(current)); break; }
  }
  return parts.join("\n");
};

/** The cause of a stop that follows a failure Conveyor did not get from a gate: usage limit or login, environment, else Other. */
export function causeOfFailure(error: unknown): StopCause {
  if (chain(error).some(isUsageLimitError) || LOGIN_FAILURE.test(messages(error))) return "Usage limit or login";
  const environmental = chain(error).some((link) => link instanceof ContainerSetupError || link instanceof ExecutionLostError || link instanceof NoWorkerError || link instanceof WorkspaceError);
  if (environmental || MISSING_TOOL.test(messages(error))) return "Environment";
  return "Other";
}

/** Whether a failure is (or was caused by) a container that could not be set up. */
export function isContainerSetupFailure(error: unknown): boolean {
  return chain(error).some((link) => link instanceof ContainerSetupError);
}
