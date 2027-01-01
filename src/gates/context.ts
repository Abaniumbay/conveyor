// The context a gate function receives: what Conveyor stores about one item, as plain data. It is
// built fresh for every evaluation from stored records only, and holds no token, credential,
// configuration secret or environment value. Its shape is declared in gate-context.d.ts.txt, which is
// what gate files import; a test keeps the two in step.

import type { ConveyorConfig } from "../config/load";
import type { TaskStore } from "../tasks/deps";
import { testPlanOf } from "../source/managed-sections";
import { criteriaOf } from "../tasks/item";

/** The version of the context; a new number means a field changed incompatibly. */
export const GATE_CONTEXT_VERSION = 1 as const;

export type GateContextStore = Pick<TaskStore,
  | "getIssue" | "listChildren" | "listDependencies" | "todos" | "criterionTestEvidence" | "getCurrentPullRequest"
  | "findings" | "notes" | "listStageTransitions" | "listIssueRuns" | "executions"
>;

type Reference = { id: string; number: number; title: string; state: string };

export interface GateContext {
  version: typeof GATE_CONTEXT_VERSION;
  issue: { id: string; number: number; url: string; title: string; body: string; state: string; labels: string[] };
  criteria: Array<{ id: string; text: string; manual: boolean }>;
  testPlan: { cases: unknown[]; constraints: { mustNotTouch: string[]; reuse: string[]; redLines: string[] } } | null;
  todos: Array<{ id: string; text: string; status: string; note?: string }>;
  linkedTests: Array<{ criterionId: string; manual: boolean; tests: Array<{ name: string; file: string; line?: number; caseId?: string }> }>;
  children: Reference[];
  dependencies: Reference[];
  change: { id: string; number: number; url: string; state: string; mergedAt: string | null } | null;
  /** The repository's CI `mode` and the newest recorded CI gate outcome for the item (`latest`, null before CI ran). */
  ci: { mode: "required" | "advisory" | "disabled"; latest: { stage: string; headSha: string; outcome: "passed" | "failed"; checkNames: string[]; createdAt: string } | null };
  findings: Array<{ id: string; author: string; state: string; path: string | null; line: number | null; body: string; type: string; priority: string | null }>;
  notes: Array<{ id: string; kind: string; text: string; stage: string; author: string }>;
  stage: { current: string; previous: string | null };
  earlierStages: Array<{ stage: string; runs: Array<{ id: string; kind: string; status: string; attempt: number }> }>;
  lastResult: unknown;
}

/** The item's context in `stageId`; null for an unknown item. */
export function buildGateContext(
  deps: { store: GateContextStore; config: ConveyorConfig },
  issueId: string,
  stageId: string,
): GateContext | null {
  const { store } = deps;
  const issue = store.getIssue(issueId);
  if (!issue) return null;
  const reference = (id: string): Reference | null => {
    const other = store.getIssue(id);
    return other ? { id: other.id, number: other.sourceNumber, title: other.title, state: other.sourceState } : null;
  };
  const plan = testPlanOf(issue.body);
  const pull = store.getCurrentPullRequest(issueId);
  const transitions = store.listStageTransitions(issueId).filter((transition) => transition.status === "completed");
  const newestFirst = store.listIssueRuns(issueId);
  const runs = newestFirst.slice().reverse();
  const previous = [...transitions].reverse().find((transition) => transition.toStage === stageId && transition.fromStage !== null)?.fromStage ?? null;
  const visited = [...new Set(transitions.flatMap((transition) => (transition.fromStage ? [transition.fromStage] : [])))].filter((stage) => stage !== stageId);
  const observation = store.executions().latestCiGateObservation(issueId);
  const latestCi = observation
    ? { stage: observation.stage, headSha: observation.headSha, outcome: observation.outcome, checkNames: [...observation.checkNames], createdAt: observation.createdAt }
    : null;
  return {
    version: GATE_CONTEXT_VERSION,
    issue: { id: issue.id, number: issue.sourceNumber, url: issue.sourceUrl, title: issue.title, body: issue.body, state: issue.sourceState, labels: [...issue.labels] },
    criteria: criteriaOf(issue.body),
    testPlan: plan ? { cases: plan.cases, constraints: plan.constraints } : null,
    todos: (store.todos().get(issueId)?.items ?? []).map(({ id, text, status, note }) => ({ id, text, status, ...(note ? { note } : {}) })),
    linkedTests: store.criterionTestEvidence(issueId).map(({ criterionId, manual, tests }) => ({
      criterionId, manual,
      tests: tests.map(({ name, file, line, caseId }) => ({ name, file, ...(line === undefined ? {} : { line }), ...(caseId === undefined ? {} : { caseId }) })),
    })),
    children: store.listChildren(issueId).flatMap((child) => reference(child.issueId) ?? []),
    dependencies: store.listDependencies(issueId).flatMap((id) => reference(id) ?? []),
    change: pull ? { id: pull.id, number: pull.number, url: pull.url, state: pull.state, mergedAt: pull.mergedAt } : null,
    ci: { mode: deps.config.repositories[issue.repositoryId]?.ci.mode ?? "disabled", latest: latestCi },
    findings: store.findings().listVisible(issueId).map((finding) => ({
      id: finding.id, author: finding.author, state: finding.state, path: finding.path, line: finding.line, body: finding.body, type: finding.type, priority: finding.priority,
    })),
    notes: store.notes().list(issueId).map(({ id, kind, text, stage, author }) => ({ id, kind, text, stage, author })),
    stage: { current: stageId, previous },
    earlierStages: visited.map((stage) => ({
      stage,
      runs: runs.filter((run) => run.stageId === stage).map(({ id, kind, status, attempt }) => ({ id, kind, status, attempt })),
    })),
    lastResult: structuredClone(newestFirst.find((run) => run.result !== null && run.result !== undefined)?.result ?? null),
  };
}
