// The one entry point for agent tool calls arriving over MCP. The MCP server filters tools by
// the grant first; this enforces it again, then validates input, actor and preconditions, and
// journals mutating calls by run, tool and input so a retried call returns the stored response.

import { createHash } from "node:crypto";

import type { ConveyorStore } from "../db/store";
import { canonicalToolName } from "./aliases";
import type { AgentActor } from "./agent-support";
import { runTask, TaskInputError, type TaskRegistry, type TaskDefinition } from "./contract";
import type { TaskDeps } from "./deps";
import { ToolRequestError } from "./errors";
import { OPERATOR_STEERING_TOOLS } from "./operator";

export interface ToolGrant {
  runId: string;
  stageId: string;
  /** False for a system-scoped (steering) grant, which has no item. */
  issueScoped: boolean;
  actor: AgentActor | null;
  /** Canonical tool names. */
  tasks: ReadonlySet<string>;
}

export interface DispatchEnv {
  registry: TaskRegistry;
  deps: () => TaskDeps;
  /** The head SHA of the item's live change request, or null when it has none. */
  liveHeadSha: (options?: { refresh?: boolean }) => Promise<string | null>;
  store: Pick<ConveyorStore, "beginSourceMutation" | "completeSourceMutation" | "failSourceMutation">;
}

/** The only tools that work without an item (the steering grant). */
const ITEM_FREE_TOOLS: ReadonlySet<string> = new Set([
  "agent.reportProgress",
  "agent.reportRationale",
  "agent.reportBlocker",
  "agent.reportResult",
  "agent.reportMilestone",
  "agent.recordArtifact",
  ...OPERATOR_STEERING_TOOLS,
]);

/** Recording tools can be called before a change request exists, where the head SHA is simply left out. */
function omitHint(name: string): string {
  return name === "change.recordCriterionTests" ? "; omit headSha until a change request exists" : "";
}

/** Asks the tool whether it refuses the call, before anything of the call is journaled; a refusal throws its reason. */
async function refuseBeforeJournal(definition: TaskDefinition, input: unknown, call: { actor: AgentActor | null; grant: ToolGrant }, env: DispatchEnv): Promise<void> {
  if (!definition.refuse) return;
  const deps = env.deps();
  deps.run = { id: call.grant.runId, actor: call.actor };
  const reason = await definition.refuse({ deps, input, stage: call.grant.stageId });
  if (reason) throw new Error(reason);
}

/** Refuses a tool whose headSha is not the change's current head. */
async function assertCurrentHead(name: string, input: unknown, headSha: string, env: DispatchEnv, fresh: boolean): Promise<void> {
  // A fresh tool reads the head from the code host once, so a refusal costs no second read.
  let live = await env.liveHeadSha(fresh ? { refresh: true } : undefined);
  // A cached change can lag a push whose webhook never arrived: read it once more before refusing.
  if (!fresh && live !== null && live !== headSha) live = await env.liveHeadSha({ refresh: true });
  // Before a change exists, workspace.push validates its lease against origin itself. Every
  // other SHA-bearing tool remains fenced by the authoritative change head.
  if (live === null && name !== "workspace.push") throw new ToolRequestError(`${name}: the item has no change request to check headSha ${headSha} against${omitHint(name)}`);
  if (live !== null && live !== headSha) {
    const { criterionId, criterionIds } = input as { criterionId?: unknown; criterionIds?: unknown };
    const requested = [...(typeof criterionId === "string" ? [criterionId] : []), ...(Array.isArray(criterionIds) ? criterionIds.filter((id): id is string => typeof id === "string") : [])];
    const refused = requested.length > 0 ? ` (refused criteria: ${[...new Set(requested)].join(", ")})` : "";
    throw new ToolRequestError(`${name}: headSha ${headSha} is not the current change head ${live}${refused}; read change.get and retry`);
  }
}

export async function dispatchTool(
  call: { name: string; input: unknown; actor: AgentActor | null; grant: ToolGrant },
  env: DispatchEnv,
): Promise<unknown> {
  const name = canonicalToolName(call.name);
  const { grant } = call;
  if (!grant.tasks.has(name)) throw new Error(`MCP tool is not granted: ${name}`);
  const definition = env.registry.get(name);
  if (!definition || definition.kind !== "tool") throw new Error(`Unknown MCP tool: ${name}`);

  const parsed = definition.input!.safeParse(call.input ?? {});
  if (!parsed.success) throw new TaskInputError(name, parsed.error.message);
  const input: unknown = parsed.data;

  if (!grant.issueScoped && !ITEM_FREE_TOOLS.has(name)) throw new Error(`${name} requires an issue-scoped MCP grant`);
  if (grant.issueScoped && OPERATOR_STEERING_TOOLS.has(name)) {
    throw new Error(`${name} requires an active steering MCP grant`);
  }
  if (grant.issueScoped && !call.actor) throw new Error(`${name} requires an actor`);

  const headSha = (input as { headSha?: unknown }).headSha;
  // A system-scoped Operator tool has no item grant to read a head from: it checks the head it is given itself.
  if (typeof headSha === "string" && grant.issueScoped) await assertCurrentHead(name, input, headSha, env, definition.freshHead === true);

  await refuseBeforeJournal(definition, input, call, env);

  const mutating = definition.mutating === true && definition.journal !== false;
  // A client retry is a new request, so the key is the call's content, not a transport id.
  const idempotencyKey = mutating
    ? `mcp:${grant.runId}:${name}:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`
    : "";

  const execute = async (): Promise<unknown> => {
    const deps = env.deps();
    deps.run = { id: grant.runId, actor: call.actor };
    const result = await runTask(definition, {
      config: {},
      context: {},
      deps,
      input,
      ...(call.actor ? { actor: call.actor.id } : {}),
      instance: { id: name, stage: grant.stageId, idempotencyKey, resumed: false },
    });
    if (result.status === "fail" || result.status === "pending") throw new Error(result.message);
    return result.output ?? { accepted: true };
  };

  if (!mutating) return execute();

  const mutation = env.store.beginSourceMutation({ idempotencyKey, source: "mcp", operation: name, request: input });
  if (mutation.status === "succeeded") return mutation.response ?? { accepted: true };
  try {
    const result = await execute();
    env.store.completeSourceMutation(mutation.id, result);
    return result;
  } catch (error) {
    env.store.failSourceMutation(mutation.id, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
