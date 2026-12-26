// Continuing a `blocked` agent result whose only remaining work is work the item's pipeline can still do.
//
// The decision is deterministic: it reads the result's text and the item's recorded evidence (open
// findings, the CI runs of the current head, the criteria approved for it). Anything doubtful keeps the
// blocked stop. A continuation is a `return` route, so the stage executor's own `maxReturns` guard and
// counter apply to it.

import type { Finding } from "../db/review-findings";
import type { AgentContext, TaskContext } from "./context";

type Kind = "findings" | "tests" | "criteria";

/** The exit-gate task that decides each kind of work, and so names the stage that corrects it. */
const GATE: Record<Kind, string> = { findings: "change.findingsResolved", tests: "ci.passed", criteria: "change.criteriaChecked" };

/** Something outside the pipeline's reach: an external prerequisite or a decision reserved for a person. */
const OUTSIDE = new RegExp([
  "\\b(?:waiting|wait(?:s|ing)? for|awaits?|depends? on|requires?|needs?)\\b[^.;]*\\b(?:vendor|credentials?|api keys?|secrets?|another repository|other repository|upstream|third[- ]party|release|access|permission|approval|provision\\w*)\\b",
  "\\b(?:service|server|staging|registry|network|api|outage)\\b[^.;]*\\b(?:down|unavailable|unreachable|offline)\\b",
  "\\b(?:down|unavailable|unreachable|offline)\\b[^.;]*\\bso (?:they|it|the)\\b",
  "\\b(?:product|design|business) decision\\b",
  "\\b(?:owner|maintainer|human|person|operator|user|stakeholder)s?\\b[^.;]*\\b(?:must|needs? to|has to|should) (?:decide|choose|approve|confirm|answer)\\b",
  "\\b(?:needs?|requires?|awaiting|pending)\\b[^.;]*\\b(?:decision|human|owner|manual)\\b[^.;]*\\b(?:from|by|of|approval|input)\\b",
  "\\bhuman (?:approval|input|decision|review)\\b",
  "\\b(?:owner|human|person) (?:input|decision|approval)\\b",
].join("|"), "i");

const mentionsFindings = (text: string) => /\b(?:review )?findings?\b/i.test(text);
const mentionsTests = (text: string) => /\b(?:unit |integration |ci )?tests?\b[^.;]*\b(?:fail\w*|red|broken)\b|\bfail\w*\b[^.;]*\btests?\b|\bci\b[^.;]*\bfail\w*/i.test(text);
const namedCriteria = (text: string) => [...new Set([...text.matchAll(/\bAC-\d+\b/g)].map((match) => match[0]))];
const mentionsCriteria = (text: string) => namedCriteria(text).length > 0 || /\bacceptance criteri(?:on|a)\b/i.test(text);

export interface Continuation {
  /** The stage the failure's `return` route names. */
  target: string;
  requiredFixes: string[];
  evidence: string[];
}

export interface ContinuationInput {
  enabled: boolean;
  hasOperator: boolean;
  stage: string;
  /** The current stage's task entries (actions then exit gate) and the pipeline's stage ids. */
  tasks: Array<{ task: string; onFail?: unknown }>;
  stages: string[];
  /** Every stage's task entries, by stage id. */
  stageTasks?: Record<string, Array<{ task: string; onFail?: unknown }>>;
  context: Partial<TaskContext>;
  findings: { listVisible(issueId: string): Finding[] };
  issueId: string;
  result: Pick<AgentContext, "summary" | "reason">;
}

const trimmed = (text: string, limit = 300) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/** The stage a kind's work is corrected in: the `return` of its exit gate, else the current stage; null when it has no way back. */
function targetOf(kind: Kind, input: ContinuationInput): string | null {
  let holder = input.stage;
  let gate = input.tasks.find((entry) => entry.task === GATE[kind]);
  if (!gate) {
    for (const [id, tasks] of Object.entries(input.stageTasks ?? {})) {
      gate = tasks.find((entry) => entry.task === GATE[kind]);
      if (gate) { holder = id; break; }
    }
  }
  if (!gate) return input.stage;
  const route = gate.onFail as { return?: unknown } | null | undefined;
  return typeof route?.return === "string" && input.stages.includes(route.return) ? route.return : holder === input.stage || !input.stages.includes(holder) ? null : holder;
}

export function continuationOf(input: ContinuationInput): Continuation | null {
  if (!input.enabled || !input.hasOperator) return null;
  const text = [input.result.reason, input.result.summary].filter((part): part is string => typeof part === "string" && part.trim() !== "").join("\n");
  if (!text || OUTSIDE.test(text)) return null;
  const kinds: Kind[] = [];
  if (mentionsFindings(text)) kinds.push("findings");
  if (mentionsTests(text)) kinds.push("tests");
  if (mentionsCriteria(text)) kinds.push("criteria");
  if (kinds.length === 0) return null;

  const requiredFixes: string[] = [];
  const evidence: string[] = [];
  const { change, ci, item } = input.context;
  for (const kind of kinds) {
    if (kind === "findings") {
      const open: Finding[] = input.findings.listVisible(input.issueId).filter((finding) => finding.state === "open");
      if (open.length === 0) return null;
      for (const finding of open) {
        requiredFixes.push(`Resolve review finding ${finding.id}: ${trimmed(finding.body)}`);
        evidence.push(`Open finding ${finding.id} by ${finding.author}${finding.path ? ` at ${finding.path}${finding.line ? `:${finding.line}` : ""}` : ""}: ${trimmed(finding.body)}`);
      }
    } else if (kind === "tests") {
      if (!ci || (change && ci.headSha !== change.headSha)) return null;
      const failed = ci.runs.filter((run) => run.state === "failed");
      if (failed.length === 0) return null;
      for (const run of failed) {
        requiredFixes.push(`Fix the failing check ${run.name}`);
        evidence.push(`Check ${run.name} failed at ${ci.headSha}${run.log ? `: ${trimmed(run.log)}` : ""}`);
      }
    } else {
      const unsatisfied = (item?.criteria ?? []).filter((criterion) => {
        if (criterion.manual) return false;
        const recorded = change?.criteria.find((entry) => entry.id === criterion.id);
        if (recorded?.manual || recorded?.criterionManual) return false;
        return !(change && recorded?.approval && recorded.approval.headSha === change.headSha);
      });
      const named = namedCriteria(text);
      const chosen = named.length > 0 ? named.map((id) => unsatisfied.find((criterion) => criterion.id === id)) : unsatisfied;
      if (chosen.length === 0 || chosen.some((criterion) => !criterion)) return null;
      for (const criterion of chosen) {
        requiredFixes.push(`Satisfy acceptance criterion ${criterion!.id}: ${trimmed(criterion!.text)}`);
        evidence.push(`Criterion ${criterion!.id} is not approved${change ? ` for ${change.headSha}` : ""}`);
      }
    }
  }
  const targets = new Set(kinds.map((kind) => targetOf(kind, input)));
  const [target] = [...targets];
  if (targets.size !== 1 || !target) return null;
  return { target, requiredFixes, evidence };
}
