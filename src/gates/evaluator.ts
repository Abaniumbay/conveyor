// The service's way to evaluate a gate: build the item's context from its stored records, run the
// function in the gate runtime and, for a stage's own evaluations, record the answer in the item's history.

import type { ConveyorConfig } from "../config/load";
import { resolveStepImage } from "../config/run-access";
import type { GateEvaluator } from "../engine/stage-executor";
import type { TaskStore } from "../tasks/deps";
import { buildGateContext, type GateContextStore } from "./context";
import type { GateResult, GateRuntime } from "./runtime";

export interface GateEvaluationDeps {
  runtime: Pick<GateRuntime, "evaluate">;
  store: GateContextStore & Pick<TaskStore, "gateEvaluations">;
  config: ConveyorConfig;
  clock?: () => Date;
}

/** Runs one gate on the item's current context; records nothing, changes nothing. */
export async function tryGate(
  deps: Pick<GateEvaluationDeps, "runtime" | "store" | "config">,
  input: { issueId: string; stageId: string; gate: string; with: Record<string, unknown> },
): Promise<GateResult> {
  const context = buildGateContext(deps, input.issueId, input.stageId);
  if (!context) return { kind: "error", message: `unknown item ${input.issueId}` };
  // The gate starts in a container of the image its repository and stage give it.
  const repositoryId = deps.store.getIssue(input.issueId)?.repositoryId;
  return deps.runtime.evaluate(input.gate, context, input.with, resolveStepImage(deps.config, { ...(repositoryId === undefined ? {} : { repositoryId }), stageId: input.stageId }, undefined));
}

/** The evaluator a stage executor takes: each answer is also recorded in the item's history. */
export function gateEvaluator(deps: GateEvaluationDeps): GateEvaluator {
  return async (call) => {
    const result = await tryGate(deps, { issueId: call.issueId, stageId: call.stageId, gate: call.gate, with: call.with });
    deps.store.gateEvaluations().record(call.issueId, {
      stage: call.stageId, list: call.list, gateId: call.id, gate: call.gate, result: result.kind, message: result.message,
      evaluatedAt: (deps.clock?.() ?? new Date()).toISOString(),
    });
    return result;
  };
}
