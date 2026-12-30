// SHA-bound acceptance-criterion approvals for the `change` group. The approvals table is the
// authority; the checklist in the pull request body is a projection of it, checked only for
// criteria approved at the change's current head.

import { z } from "zod";

import type { CiTestReport } from "../app/ci-provider";
import { safeRepositoryPath } from "../app/ci-quality-report";
import type { CodeHost } from "../codehost/types";
import { criterionTextHash, isCriterionApprovedAt, type CriterionApprovals } from "../db/review-records";
import { formatAcceptanceCriteria, ManagedSectionError, parseManagedSections, testPlanOf } from "../source/managed-sections";
import type { ChangeContext } from "./context";
import { fail, InfrastructureError, pass, pending, type TaskArgs, type TaskDefinition } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import { criteriaOf } from "./item";
import { withTodoReminder } from "./todo-reminder";
import { citedLookups, lookupIds, lookupText, unknownLookups } from "./release-citations";

/** What the criterion tasks of the change group use: approvals, test evidence, the change and the CI provider's test reports. */
export interface ChangeCriteriaDeps extends Pick<TaskDeps, "config" | "repository" | "issueId" | "run"> {
  store: Pick<TaskStore, "getIssue" | "getCurrentPullRequest" | "criterionApprovals" | "criterionTestEvidence" | "replaceCriterionTestEvidence" | "refreshCriterionTestEvidence" | "releaseLookups" | "todos">;
  codeHost?: Pick<CodeHost, "getChange" | "setChangeChecklist" | "sourceFileUrl" | "readFileAtRevision"> | null;
  ci?: Pick<NonNullable<TaskDeps["ci"]>, "provider">;
}

type Deps = ChangeCriteriaDeps;
type CriteriaHost = NonNullable<Deps["codeHost"]>;

const criterionInput = z.object({ criterionId: z.string().min(1).optional(), criterionIds: z.array(z.string().min(1)).min(1).optional(), headSha: z.string().min(1) }).strict()
  .refine((input) => (input.criterionId === undefined) !== (input.criterionIds === undefined), { message: "supply criterionId or criterionIds, not both", path: ["criterionIds"] });
type CriterionInput = z.output<typeof criterionInput>;
const oneLine = z.string().refine((value) => value.trim().length > 0 && !/[\r\n]/.test(value), "must be non-empty and one line");
const repositoryFile = safeRepositoryPath;
const linkedTest = z.object({ name: oneLine, file: repositoryFile, line: z.number().int().positive().optional(), description: oneLine.optional(), caseId: oneLine.optional() }).strict();
const criterionEvidence = z.union([z.object({ criterionId: z.string().min(1), tests: z.array(linkedTest).min(1), baseSatisfied: oneLine.optional(), lookups: lookupIds.optional() }).strict(), z.object({ criterionId: z.string().min(1), manual: z.literal(true) }).strict()]);
const removal = z.union([z.object({ criterionId: z.string().min(1), caseId: oneLine }).strict(), z.object({ criterionId: z.string().min(1), name: oneLine, file: repositoryFile }).strict()]);
const recordEvidenceInput = z.object({
  headSha: z.string().min(1).optional(),
  criteria: z.array(criterionEvidence).min(1).superRefine((entries, context) => { const seen = new Set<string>(); entries.forEach((entry, index) => { if (seen.has(entry.criterionId)) context.addIssue({ code: z.ZodIssueCode.custom, path: [index, "criterionId"], message: "criterion ids must be unique" }); seen.add(entry.criterionId); }); }).optional(),
  remove: z.array(removal).min(1).optional(),
}).strict().refine((input) => input.criteria !== undefined || input.remove !== undefined, "supply criteria, remove or both");
type RecordEvidenceInput = z.output<typeof recordEvidenceInput>;

const NO_CHANGE = "No change request exists yet";

export type JunitCase = {
  name: string; suite: string | null; outcome: "passed" | "skipped" | "failed" | "errored";
  /** The testcase's `file` attribute, when the report has one. */
  file?: string | null;
  /** The name of the enclosing `testsuite`, for reports whose testcases carry no `classname`. */
  suiteName?: string | null;
  /** The failure's message and text, for a failed or errored case. */
  message?: string;
};
const JUNIT_SIMILAR_LIMIT = 5;

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
    if (body === "amp") return "&";
    if (body === "lt") return "<";
    if (body === "gt") return ">";
    if (body === "quot") return '"';
    if (body === "apos") return "'";
    const code = body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** Returns a function that gives the name of the innermost named `<testsuite>` that encloses a position in the report. */
function suiteLookup(xml: string): (at: number) => string | null {
  const suites: Array<{ at: number; open: boolean; name: string | null }> = [];
  for (const tag of xml.matchAll(/<(\/?)testsuite\b([^>]*?)(\/?)>/g)) {
    if (tag[3] === "/") continue;
    suites.push({ at: tag.index!, open: tag[1] === "", name: tag[1] === "" ? /\bname\s*=\s*(["'])([\s\S]*?)\1/.exec(tag[2]!)?.[2] ?? null : null });
  }
  return (at) => {
    const stack: Array<string | null> = [];
    for (const tag of suites) {
      if (tag.at > at) break;
      if (tag.open) stack.push(tag.name); else stack.pop();
    }
    return [...stack].reverse().find((name) => name !== null && name !== "") ?? null;
  };
}

/** The outcome of a testcase body and, for a failure or error, its message. */
function junitOutcome(body: string): { outcome: JunitCase["outcome"]; message?: string } {
  const outcome = /<skipped\b/.test(body) ? "skipped" : /<failure\b/.test(body) ? "failed" : /<error\b/.test(body) ? "errored" : "passed";
  const problem = outcome === "failed" || outcome === "errored" ? /<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body) : null;
  if (!problem) return { outcome };
  const message = [/\bmessage\s*=\s*(["'])([\s\S]*?)\1/.exec(problem[1]!)?.[2], problem[2]].filter((part): part is string => !!part?.trim()).map((part) => decodeXml(part.replace(/^<!\[CDATA\[|\]\]>$/g, "")).trim()).join("\n");
  return { outcome, message };
}

export function junitCases(xml: string, path: string): JunitCase[] | { error: string } {
  if (!/<(?:testsuites?|testcase)\b/.test(xml)) return { error: `report ${path} is not JUnit XML` };
  const cases: JunitCase[] = [];
  const matcher = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  const enclosing = suiteLookup(xml);
  for (const match of xml.matchAll(matcher)) {
    const attrs = new Map<string, string>();
    for (const attr of match[1]!.matchAll(/([\w:.-]+)\s*=\s*(["'])([\s\S]*?)\2/g)) attrs.set(attr[1]!, decodeXml(attr[3]!));
    const name = attrs.get("name");
    if (!name) return { error: `report ${path} has a testcase without a name` };
    const { outcome, message } = junitOutcome(match[2] ?? "");
    cases.push({ name, suite: attrs.get("classname") ?? null, suiteName: enclosing(match.index!), outcome, ...(attrs.has("file") ? { file: attrs.get("file")! } : {}), ...(message === undefined ? {} : { message }) });
  }
  return cases.length > 0 ? cases : { error: `report ${path} contains no test cases` };
}

function displayJunitCase(test: JunitCase): string { return test.suite ? `${test.suite}#${test.name}` : test.name; }

function similarJunitCases(test: string, cases: JunitCase[]): string {
  const needle = test.toLowerCase();
  const names = [...new Set(cases.map(displayJunitCase).filter((name) => name.toLowerCase().includes(needle) || needle.includes(name.toLowerCase())))].slice(0, JUNIT_SIMILAR_LIMIT);
  return names.length > 0 ? ` Similar report cases: ${names.map((name) => `"${name}"`).join(", ")}.` : " No similar report cases were found.";
}

export function matchJunitCase(link: string, cases: JunitCase[]): JunitCase[] {
  const hash = link.indexOf("#");
  if (hash < 0) return cases.filter((test) => test.name === link);
  const suite = link.slice(0, hash);
  const name = link.slice(hash + 1);
  return suite.length > 0 && name.length > 0 ? cases.filter((test) => test.suite === suite && test.name === name) : [];
}

const MALFORMED = (detail: string) => `PR checklist markers are malformed: ${detail}; restore or remove the conveyor managed section`;

function testNameSegments(name: string): string[] {
  const qualified = name.split(/::|#| > /);
  const final = qualified.at(-1)!;
  // A plain title (whitespace, no qualifier separator) is one name; `Class.method` has no whitespace and still splits.
  const plain = qualified.length === 1 && /\s/.test(name);
  const qualifiers = qualified.slice(0, -1).flatMap((part) => part.includes("/") ? [] : part.split("."));
  const segments = plain ? [name] : qualified.length === 1 && !final.includes("/") ? final.split(".") : [...qualifiers, final];
  const names = segments.filter((segment) => segment.length > 0);
  return names.length > 0 ? names : [name];
}

/** `Class.method title` with identifier-like qualifiers: the fallback when the whole plain title is not in the source. */
function dotQualifiedSegments(name: string): string[] | null {
  const match = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.(\S.*)$/.exec(name);
  return match && !/::|#| > /.test(name) ? [...match[1]!.split("."), match[2]!] : null;
}

const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

/** Evaluates the body of a JS string literal; null when it holds an escape this check does not understand. */
function unescapeLiteral(body: string): string | null {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") { out += ch; continue; }
    const next = body[++i];
    if (next === undefined) return null;
    if (next === "u" || next === "x") {
      const braced = next === "u" && body[i + 1] === "{";
      const close = braced ? body.indexOf("}", i) : -1;
      if (braced && close < 0) return null;
      const hex = braced ? body.slice(i + 2, close) : body.slice(i + 1, i + 1 + (next === "u" ? 4 : 2));
      if (!/^[0-9a-fA-F]+$/.test(hex) || (!braced && hex.length !== (next === "u" ? 4 : 2))) return null;
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff) return null;
      out += String.fromCodePoint(code);
      i = braced ? close : i + hex.length;
    } else out += SIMPLE_ESCAPES[next] ?? next;
  }
  return out;
}

/** Lines (1-based) of quoted string literals whose evaluated value is `value`; template literals with `${` never count. */
function literalLines(source: string, value: string): number[] {
  const lines: number[] = [];
  let line = 1;
  for (let i = 0; i < source.length; i++) {
    const quote = source[i]!;
    if (quote === "\n") { line++; continue; }
    if (quote !== "'" && quote !== "\"" && quote !== "`") continue;
    const startLine = line;
    let j = i + 1;
    let substitution = false;
    for (; j < source.length && source[j] !== quote; j++) {
      if (source[j] === "\\") j++;
      else if (source[j] === "\n") { if (quote !== "`") break; line++; }
      else if (quote === "`" && source[j] === "$" && source[j + 1] === "{") substitution = true;
    }
    if (source[j] !== quote) { if (quote !== "`") continue; break; }
    if (!substitution && unescapeLiteral(source.slice(i + 1, j)) === value) lines.push(startLine);
    i = j;
  }
  return lines;
}

function sourceLineForSegments(source: string, segments: string[], name: string): { line: number } | { missing: string } {
  const final = segments.at(-1)!;
  const literal = literalLines(source, final)[0];
  const rawMatches = (segment: string) => !segment.includes("\\") && source.includes(segment);
  const missing = segments.find((segment) => segment !== final ? !source.includes(segment) : literal === undefined && !rawMatches(segment));
  if (missing) return { missing: segments.length === 1 ? name : missing };
  if (literal !== undefined) return { line: literal };
  return { line: source.split(/\r?\n/).findIndex((sourceLine) => sourceLine.includes(final)) + 1 };
}

function sourceLineForTest(source: string, name: string): { line: number } | { missing: string } {
  const whole = sourceLineForSegments(source, testNameSegments(name), name);
  if (!("missing" in whole)) return whole;
  const qualified = dotQualifiedSegments(name);
  if (!qualified) return whole;
  const fallback = sourceLineForSegments(source, qualified, name);
  return "missing" in fallback ? whole : fallback;
}

/** The item's criteria with their approval at `headSha` (an approval for another head or other text is none). */
export function criteriaView(deps: Deps, body: string, headSha: string): ChangeContext["criteria"] {
  const approvals = new Map(deps.store.criterionApprovals().list(deps.issueId).map((a) => [a.criterionId, a]));
  const evidence = new Map(deps.store.criterionTestEvidence(deps.issueId).map((entry) => [entry.criterionId, entry]));
  const projected = projectedChecklist(body).checked;
  return criteriaOf(deps.store.getIssue(deps.issueId)?.body ?? "").map(({ id, text, manual: criterionManual }) => {
    const approval = approvals.get(id);
    const recorded = evidence.get(id);
    return {
      id,
      manual: recorded?.manual ?? false,
      criterionManual,
      tests: recorded?.tests ?? [],
      ...(recorded?.lookups ? { lookups: recorded.lookups } : {}),
      recordedHead: recorded?.recordedHead ?? null,
      sourceLinkHead: recorded?.sourceLinkHead ?? null,
      projectedChecked: projected.get(id) ?? false,
      approval: approval && isCriterionApprovedAt(approvals, { id, text }, headSha)
        ? { reviewer: approval.reviewer, headSha: approval.headSha, checkedAt: approval.checkedAt }
        : null,
    };
  });
}

/** Checked state per criterion id (in order) of the checklist projected into a change body, or why it cannot be read. */
export function projectedChecklist(body: string): { checked: Map<string, boolean>; error: string | null } {
  const checked = new Map<string, boolean>();
  let markdown: string | undefined;
  try {
    markdown = parseManagedSections(body).sections["acceptance-criteria"];
  } catch (error) {
    if (error instanceof ManagedSectionError) return { checked, error: error.message };
    throw error;
  }
  for (const line of (markdown ?? "").split(/\r?\n/)) {
    const match = /^- \[([ xX])\]\s.*<!-- conveyor:criterion:([^\s>]+) -->$/.exec(line.trim());
    if (match?.[2]) checked.set(match[2], match[1] !== " ");
  }
  return { checked, error: null };
}

export type SyncResult = { ok: true } | { ok: false; malformed: boolean; message: string };

/** The checklist markdown for the item's criteria, or the reason it cannot be rendered (invalid or duplicate ids). */
function render(deps: Deps, headSha: string | null, host?: CriteriaHost): { markdown: string } | { error: string } {
  const approvals = new Map(deps.store.criterionApprovals().list(deps.issueId).map((a) => [a.criterionId, a]));
  const evidence = new Map(deps.store.criterionTestEvidence(deps.issueId).map((entry) => [entry.criterionId, entry]));
  const criteria = criteriaOf(deps.store.getIssue(deps.issueId)?.body ?? "");
  try {
    return {
      markdown: formatAcceptanceCriteria(criteria.map(({ id, text }) => {
        const recorded = evidence.get(id);
        const detail = recorded?.manual ? "manual" : recorded?.tests.length ? `tests: ${recorded.tests.map((test) => {
          const location = `${test.file}${test.line ? `:${test.line}` : ""}`;
          const linkedLocation = host && test.line && recorded.sourceLinkHead
            ? `[${location}](${host.sourceFileUrl({ address: deps.repository.address, path: test.file, headSha: recorded.sourceLinkHead, line: test.line })})`
            : location;
          return `${test.name} (${linkedLocation}${test.description ? ` — ${test.description}` : ""})`;
        }).join("; ")}` : "no tests linked";
        const detailWithReason = recorded?.baseSatisfiedReason ? `${detail}; already satisfied on base: ${recorded.baseSatisfiedReason}` : detail;
        const lookups = citedLookups(deps.store, deps.issueId, recorded?.lookups ?? []).map(lookupText);
        const detailWithLookups = lookups.length > 0 ? `${detailWithReason}; release lookups: ${lookups.join("; ")}` : detailWithReason;
        return { id, text, completed: isCriterionApprovedAt(approvals, { id, text }, headSha), detail: detailWithLookups };
      })),
    };
  } catch (error) {
    if (error instanceof ManagedSectionError) return { error: `The criteria cannot be rendered as a checklist: ${error.message}` };
    throw error;
  }
}

/** Renders the item's criteria into the change body, skipping the write when it already matches. Never throws on a malformed body. */
export function syncChecklist(host: CriteriaHost, deps: Deps, changeId: string): Promise<SyncResult> {
  // One publication at a time per change; each renders from the evidence stored when it starts, so an older write cannot finish after a newer one.
  const key = `${deps.repository.address}#${changeId}`;
  const run = (checklistQueues.get(key) ?? Promise.resolve()).then(() => syncChecklistNow(host, deps, changeId));
  const tail = run.then(() => undefined, () => undefined);
  checklistQueues.set(key, tail);
  void tail.then(() => { if (checklistQueues.get(key) === tail) checklistQueues.delete(key); });
  return run;
}

const checklistQueues = new Map<string, Promise<void>>();

async function syncChecklistNow(host: CriteriaHost, deps: Deps, changeId: string): Promise<SyncResult> {
  const address = deps.repository.address;
  const live = await host.getChange({ address, id: changeId });
  const body = live.body ?? "";
  const { error } = projectedChecklist(body);
  if (error) return { ok: false, malformed: true, message: MALFORMED(error) };
  const rendered = render(deps, live.headSha, host);
  if ("error" in rendered) return { ok: false, malformed: false, message: rendered.error };
  const existing = parseManagedSections(body).sections["acceptance-criteria"];
  if ((existing ?? "") === rendered.markdown) return { ok: true };
  try {
    await host.setChangeChecklist({ address, id: changeId, markdown: rendered.markdown });
  } catch (caught) {
    if (caught instanceof ManagedSectionError) return { ok: false, malformed: true, message: MALFORMED(caught.message) };
    throw caught;
  }
  return { ok: true };
}

function criterionTool(
  name: "change.checkCriterion" | "change.uncheckCriterion",
  description: string,
  record: (approvals: CriterionApprovals, issueId: string, entries: Array<{ criterionId: string; textHash: string }>, headSha: string, reviewer: string) => void,
): TaskDefinition<unknown, CriterionInput, Deps> {
  return {
    name,
    kind: "tool",
    description,
    reads: [], writes: [], invalidates: ["change"],
    mutating: true,
    // An upsert or delete: replaying a journaled response would skip a later check after an uncheck.
    journal: false,
    freshHead: true,
    input: criterionInput,
    async run({ deps, input, actor }: TaskArgs<unknown, CriterionInput, Deps>) {
      const { headSha } = input!;
      const single = input!.criterionId !== undefined;
      const requested = [...new Set(single ? [input!.criterionId!] : input!.criterionIds!)];
      const refused = `Refused criteria ${requested.join(", ")}`;
      const stored = deps.store.getCurrentPullRequest(deps.issueId);
      if (!stored) return fail(NO_CHANGE);
      const criteria = criteriaOf(deps.store.getIssue(deps.issueId)?.body ?? "");
      const known = criteria.map((criterion) => criterion.id);
      const unknown = requested.filter((id) => !known.includes(id));
      if (unknown.length > 0) {
        return fail(`${refused}. Unknown criteria: ${unknown.join(", ")}. The criteria of this item are: ${known.join(", ") || "(none)"}`);
      }
      const host = deps.codeHost;
      if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
      // The one read of the change in this call; it holds the head and the published markers.
      const live = await host.getChange({ address: deps.repository.address, id: stored.id });
      if (live.headSha !== headSha) return fail(`${refused}: headSha ${headSha} is not the current change head ${live.headSha}; read change.get and retry`);
      const reviewer = actor ?? deps.run?.actor?.id;
      if (!reviewer) throw new Error(`${name} needs an actor`);
      const problem = render(deps, headSha);
      if ("error" in problem) return fail(`${refused}: ${problem.error}`);
      const markers = projectedChecklist(live.body ?? "").error;
      if (markers) return fail(`${refused}: ${MALFORMED(markers)}`);
      record(deps.store.criterionApprovals(), deps.issueId, requested.map((criterionId) => ({ criterionId, textHash: criterionTextHash(criteria.find((c) => c.id === criterionId)!.text) })), headSha, reviewer);
      const synced = await syncChecklist(host, deps, stored.id);
      const result = single ? { criterionId: requested[0]!, headSha } : { criterionIds: requested, headSha };
      return pass(synced.ok ? result : { ...result, checklist: `Recorded, but the PR checklist could not be updated: ${synced.message}` });
    },
  };
}

export const checkCriterion = criterionTool(
  "change.checkCriterion",
  "Approve acceptance criteria for the current change head and tick them in the pull request checklist: criterionIds approves a list in one all-or-nothing call that publishes the checklist once, criterionId (legacy, one criterion) is still accepted; supply one of them. headSha must be the current head.",
  (approvals, issueId, entries, headSha, reviewer) => {
    const checkedAt = new Date().toISOString();
    approvals.approveAll(issueId, entries.map(({ criterionId, textHash }) => ({ criterionId, reviewer, headSha, checkedAt, textHash })));
  },
);

export const uncheckCriterion = criterionTool(
  "change.uncheckCriterion",
  "Withdraw the approval of acceptance criteria and untick them in the pull request checklist: criterionIds withdraws a list in one all-or-nothing call that publishes the checklist once, criterionId (legacy, one criterion) is still accepted; supply one of them. headSha must be the current head.",
  (approvals, issueId, entries) => approvals.withdrawAll(issueId, entries.map((entry) => entry.criterionId)),
);

/** Why the entries cannot be recorded: each criterion, planned case and lookup they name must exist on the item. Null when all do. */
function evidenceRefusal(deps: Deps, entries: NonNullable<RecordEvidenceInput["criteria"]>, removals: NonNullable<RecordEvidenceInput["remove"]>): string | null {
  const body = deps.store.getIssue(deps.issueId)?.body ?? "";
  const known = new Map(criteriaOf(body).map((criterion) => [criterion.id, criterion]));
  for (const entry of entries) {
    const criterion = known.get(entry.criterionId);
    if (!criterion) return `Unknown criterion "${entry.criterionId}"`;
    if ("manual" in entry && !criterion.manual) return `Criterion "${entry.criterionId}" is not marked [Manual]`;
  }
  for (const request of removals) if (!known.has(request.criterionId)) return `Unknown criterion "${request.criterionId}"`;
  const planned = new Set((testPlanOf(body)?.cases ?? []).map((plannedCase) => plannedCase.id));
  const tested = entries.flatMap((entry) => "tests" in entry ? [entry] : []);
  const unplanned = tested.flatMap((entry) => entry.tests).find((test) => test.caseId !== undefined && !planned.has(test.caseId));
  if (unplanned) return `Case "${unplanned.caseId}" is not in the test plan`;
  for (const entry of tested) {
    const seen = new Map<string, string>();
    for (const test of entry.tests) {
      if (test.caseId === undefined) continue;
      const identity = `${test.file}\u0000${test.name}`;
      const first = seen.get(test.caseId);
      if (first !== undefined && first !== identity) return `Case "${test.caseId}" of criterion "${entry.criterionId}" is given more than one test; link one test per case`;
      seen.set(test.caseId, identity);
    }
  }
  return unknownLookups(deps.store, deps.issueId, tested.flatMap((entry) => entry.lookups ?? []));
}

type StoredEvidence = ReturnType<Deps["store"]["criterionTestEvidence"]>[number];
type StoredTest = StoredEvidence["tests"][number];

/** The planned cases that need a linked test: not of kind manual and not of a `[Manual]` criterion. Shared by the exit gate and the recording answer. */
function casesNeedingTests(plan: ReturnType<typeof testPlanOf>, manualCriteria: ReadonlySet<string>): string[] {
  return (plan?.cases ?? []).filter((plannedCase) => plannedCase.kind !== "manual" && !manualCriteria.has(plannedCase.criterionId)).map((plannedCase) => plannedCase.id);
}

/** Removes the named links from the working copy; a message when one names a link that is not stored. */
function applyRemovals(working: Map<string, StoredEvidence>, touched: Map<string, StoredEvidence>, removals: NonNullable<RecordEvidenceInput["remove"]>): string | null {
  for (const request of removals) {
    const entry = working.get(request.criterionId);
    const matches = (test: StoredTest) => "caseId" in request ? test.caseId === request.caseId : test.caseId === undefined && test.name === request.name && test.file === request.file;
    const label = "caseId" in request ? `case "${request.caseId}"` : `test "${request.name}" in ${request.file}`;
    if (!entry || !entry.tests.some(matches)) return `Criterion "${request.criterionId}" has no linked ${label}`;
    entry.tests = entry.tests.filter((test) => !matches(test));
    touched.set(request.criterionId, entry);
  }
  return null;
}

/** One tests entry merged into the criterion's stored links: only the same cases (or the caseless links) are replaced. */
function mergedTests(existing: StoredEvidence | undefined, tests: ReadonlyArray<{ name: string; file: string; line?: number | undefined; description?: string | undefined; caseId?: string | undefined }>, headSha: string | null): StoredTest[] {
  const replacedCases = new Set(tests.flatMap((test) => test.caseId === undefined ? [] : [test.caseId]));
  const replacesCaseless = tests.some((test) => test.caseId === undefined);
  // Retained lines were read at the head they were recorded at; at another head they are not trusted until verification refreshes them.
  const sameHead = existing?.sourceLinkHead === headSha;
  const kept = (existing?.manual ? [] : existing?.tests ?? [])
    .filter((test) => test.caseId === undefined ? !replacesCaseless : !replacedCases.has(test.caseId))
    .map((test) => {
      if (sameHead || test.line === undefined) return test;
      const { line: _stale, ...rest } = test;
      return rest;
    });
  const added: StoredTest[] = [];
  for (const test of tests) {
    const recorded: StoredTest = { name: test.name, file: test.file };
    if (test.line !== undefined) recorded.line = test.line;
    if (test.description !== undefined) recorded.description = test.description;
    if (test.caseId !== undefined) recorded.caseId = test.caseId;
    if (!added.some((other) => other.name === recorded.name && other.file === recorded.file && other.caseId === recorded.caseId)) added.push(recorded);
  }
  return [...kept, ...added];
}

/** Applies the removals, then merges each entry into the stored evidence of its criterion; a message when a removal names a link that is not stored. */
function mergedEvidence(deps: Deps, input: RecordEvidenceInput, headSha: string | null): { entries: StoredEvidence[]; error: null } | { error: string } {
  const working = new Map(deps.store.criterionTestEvidence(deps.issueId).map((entry) => [entry.criterionId, { ...entry, tests: [...entry.tests] }]));
  const touched = new Map<string, StoredEvidence>();
  const problem = applyRemovals(working, touched, input.remove ?? []);
  if (problem) return { error: problem };
  const now = new Date().toISOString();
  const stamp = { recordedHead: headSha, sourceLinkHead: headSha, recordedAt: now };
  for (const entry of input.criteria ?? []) {
    const merged: StoredEvidence = "tests" in entry
      ? {
        criterionId: entry.criterionId, manual: false, tests: mergedTests(working.get(entry.criterionId), entry.tests, headSha),
        baseSatisfiedReason: entry.baseSatisfied ?? null,
        ...(entry.lookups?.length ? { lookups: [...new Set(entry.lookups)] } : {}),
        ...stamp,
      }
      : { criterionId: entry.criterionId, manual: true, tests: [], baseSatisfiedReason: null, ...stamp };
    working.set(entry.criterionId, merged);
    touched.set(entry.criterionId, merged);
  }
  return { entries: [...touched.values()], error: null };
}

/** The answer of a recording or removal: the cases now linked per criterion of the call and the planned cases still without a test. */
function recordingAnswer(deps: Deps, input: RecordEvidenceInput, headSha: string | null): Record<string, unknown> {
  const body = deps.store.getIssue(deps.issueId)?.body ?? "";
  const plan = testPlanOf(body);
  const order = (plan?.cases ?? []).map((plannedCase) => plannedCase.id);
  const stored = new Map(deps.store.criterionTestEvidence(deps.issueId).map((entry) => [entry.criterionId, entry]));
  const criteria = criteriaOf(body);
  const manualCriteria = new Set(criteria.filter((criterion) => criterion.manual).map((criterion) => criterion.id));
  const casesOf = (criterionId: string) => (stored.get(criterionId)?.tests ?? []).flatMap((test) => test.caseId === undefined ? [] : [test.caseId]);
  // Like the exit gate, count only links stored under current non-manual criteria.
  const linkedCases = new Set(criteria.filter((criterion) => !criterion.manual).flatMap((criterion) => casesOf(criterion.id)));
  const result: Record<string, unknown> = { headSha };
  if (input.criteria) {
    result.linked = input.criteria.map((entry) => ({
      criterionId: entry.criterionId,
      caseIds: [...new Set(casesOf(entry.criterionId))].sort((x, y) => order.indexOf(x) - order.indexOf(y)),
    }));
  }
  result.missingCases = casesNeedingTests(plan, manualCriteria).filter((id) => !linkedCases.has(id));
  return result;
}

/** Records tests per planned case (merging into the criterion's other links) or removes named links, atomically. */
export const recordCriterionTests: TaskDefinition<unknown, RecordEvidenceInput, Deps> = {
  name: "change.recordCriterionTests",
  kind: "tool",
  description: "Records tests whose name appears in its file as written, optionally qualified by its class, or a permitted manual designation for item criteria. Recording a test for a case (caseId) adds it or replaces only that case's link; links to the criterion's other cases stay, and tests without a caseId replace only the criterion's links that have no caseId. To remove a wrong link, pass remove: a list of { criterionId, caseId } or { criterionId, name, file } (name and file name a link without a caseId); a link that is not stored fails the whole call. The answer lists the linked cases (linked, per criterion of the call) and the planned cases still missing a test (missingCases, leaving out manual cases), so you can finish in the same run. A tests entry may carry baseSatisfied, a one-line reason the criterion is already satisfied on the base branch (so no test can fail there); it is shown to reviewers and replaced with the entry. It may also carry lookups, the ids of release lookups (release.latest) that prove the criterion, such as a version pinned to the latest release: each id must be a lookup recorded on the item, the checklist names each one's source, version and URL, and recording the entry again without them removes them. Before a pull request exists this is an unverified claim; the review gate verifies every linked test at the pull request head. With a pull request, headSha must be its current head and the managed checklist is refreshed. In an implementation run the answer also has todoReminder: the current todo, how many todos are still open, or a request to write a todo list.",
  reads: [], writes: [], invalidates: ["change"], mutating: true, journal: false,
  input: recordEvidenceInput,
  async run({ deps, input, instance }: TaskArgs<unknown, RecordEvidenceInput, Deps>) {
    const refusal = evidenceRefusal(deps, input!.criteria ?? [], input!.remove ?? []);
    if (refusal) return fail(`${refusal}; no evidence was recorded`);
    const stored = deps.store.getCurrentPullRequest(deps.issueId);
    if (!stored) {
      if (input!.headSha !== undefined) return fail("No change request exists yet; do not supply headSha until one exists");
      const merged = mergedEvidence(deps, input!, null);
      if (merged.error !== null) return fail(`${merged.error}; no evidence was recorded`);
      deps.store.replaceCriterionTestEvidence(deps.issueId, merged.entries);
      return pass(withTodoReminder(deps, instance?.stage, recordingAnswer(deps, input!, null)));
    }
    if (input!.headSha === undefined) return fail("A headSha is required while a change request exists; read change.get and retry");
    const host = deps.codeHost;
    if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
    const live = await host.getChange({ address: deps.repository.address, id: stored.id });
    if (live.headSha !== input!.headSha) return fail(`The change head is ${live.headSha}, not ${input!.headSha}; read change.get and retry`);
    const merged = mergedEvidence(deps, input!, live.headSha);
    if (merged.error !== null) return fail(`${merged.error}; no evidence was recorded`);
    deps.store.replaceCriterionTestEvidence(deps.issueId, merged.entries);
    // The stored evidence is the source of truth and is final; the checklist is a projection that the next recording and the exit gate refresh.
    const synced = await syncChecklist(host, deps, stored.id).catch((error: unknown): SyncResult => ({ ok: false, malformed: false, message: error instanceof Error ? error.message : String(error) }));
    const result = withTodoReminder(deps, instance?.stage, recordingAnswer(deps, input!, live.headSha));
    return pass(synced.ok ? result : { ...result, checklist: `Recorded, but the PR checklist could not be updated: ${synced.message}; the stored evidence is final and the checklist is refreshed by the next recording or removal, or when the evidence check passes` });
  },
};

/** A deterministic admission gate which also refreshes source lines at the verified head. */
export const criterionTestsVerified: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.criterionTestsVerified",
  kind: "check",
  description: "At implementation exit and before review, requires test evidence for every non-manual criterion and verifies each linked test name exists in its file at the current change head. It refreshes stored display lines and source-link heads only when all links verify.",
  reads: ["item", "change"], writes: [], invalidates: [], refreshesProjection: true,
  async run({ context, deps }: TaskArgs<unknown, unknown, Deps>) {
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    const host = deps.codeHost;
    if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
    const live = await host.getChange({ address: deps.repository.address, id: change.ref.id });
    if (live.headSha !== change.headSha) return fail(`Change head moved from ${change.headSha} to ${live.headSha}; record evidence for the current head`);
    const entries = new Map(deps.store.criterionTestEvidence(deps.issueId).map((entry) => [entry.criterionId, entry]));
    const files = new Map<string, string | null>();
    const gaps: string[] = [];
    const lines = new Map<string, number[]>();
    const plan = testPlanOf(deps.store.getIssue(deps.issueId)?.body ?? "");
    const covered = new Set<string>();
    for (const criterion of context.item!.criteria) {
      if (criterion.manual) continue;
      const entry = entries.get(criterion.id);
      if (!entry) {
        gaps.push(`${criterion.id}: no tests linked`);
        continue;
      }
      if (entry.tests.length === 0) {
        gaps.push(`${criterion.id}: no tests linked`);
        continue;
      }
      const foundLines: number[] = [];
      for (const test of entry.tests) {
        const label = test.caseId ? `${criterion.id} (case ${test.caseId})` : criterion.id;
        let source = files.get(test.file);
        if (source === undefined) {
          source = await host.readFileAtRevision({ address: deps.repository.address, path: test.file, headSha: live.headSha });
          files.set(test.file, source);
        }
        if (source === null) { gaps.push(`${label}: file ${test.file} is missing at ${live.headSha}`); continue; }
        const match = sourceLineForTest(source, test.name);
        if ("missing" in match) { gaps.push(`${label}: test "${match.missing}" must appear in ${test.file} as written at ${live.headSha}`); continue; }
        foundLines.push(match.line);
        if (test.caseId) covered.add(test.caseId);
      }
      if (foundLines.length === entry.tests.length) lines.set(criterion.id, foundLines);
    }
    // Cases linked from a manual criterion's entry are not read above; any linked case must still exist at the head.
    const manualCriteria = new Set(context.item!.criteria.filter((criterion) => criterion.manual).map((criterion) => criterion.id));
    const uncovered = casesNeedingTests(plan, manualCriteria).filter((id) => !covered.has(id) && !gaps.some((gap) => gap.includes(`(case ${id})`)));
    if (uncovered.length > 0) gaps.push(`planned cases without a linked test at ${live.headSha}: ${uncovered.join(", ")}`);
    if (gaps.length > 0) {
      return fail(`Criterion test evidence is incomplete or stale: ${gaps.join("; ")}`);
    }
    deps.store.refreshCriterionTestEvidence(deps.issueId, live.headSha, lines);
    const synced = await syncChecklist(host, deps, change.ref.id);
    return synced.ok ? pass() : fail(`Criterion test evidence was verified, but the PR checklist could not be updated: ${synced.message}`);
  },
};

/** Confirms linked tests executed successfully in head-bound JUnit artifacts when configured. */
export const criterionTestsPassed: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.criterionTestsPassed",
  kind: "check",
  description: "After required CI passes, verifies every linked non-manual criterion test has one exact, passing JUnit case in configured artifacts from the current change head. Without a JUnit locator, retains the source-link verification fallback.",
  observesExternal: true,
  reads: ["item", "change", "ci"], writes: [], invalidates: [],
  async run({ context, deps }: TaskArgs<unknown, unknown, Deps>) {
    const locator = deps.config.repositories[deps.repository.id]?.ci.junit;
    if (!locator) return pass({ fallback: "source-link verification" });
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    const ci = context.ci;
    if (!ci || ci.headSha !== change.headSha || ci.awaitingStart.length > 0 || ci.runs.some((run) => run.state === "queued" || run.state === "running")) {
      return pending("JUnit test report verification is waiting for CI for the current change head");
    }
    const host = deps.codeHost;
    if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
    const live = await host.getChange({ address: deps.repository.address, id: change.ref.id });
    if (live.headSha !== change.headSha) return pending(`Change head moved from ${change.headSha} to ${live.headSha}; waiting for CI for the new head`);
    const provider = deps.ci?.provider();
    if (!provider?.reports) throw new InfrastructureError(`CI provider cannot retrieve configured JUnit reports for ${deps.repository.id}`);
    let reports: CiTestReport[];
    try {
      reports = await provider.reports({ repository: deps.repository.address, changeId: String(change.ref.number ?? change.ref.id), url: change.url }, live.headSha, ci.runs.map((run) => ({ id: run.id, name: run.name, url: run.url, state: run.state, canRerun: run.rerunnable, hasLog: run.hasLog })), locator);
    } catch (error) {
      throw new InfrastructureError(`Could not retrieve configured JUnit reports for ${deps.repository.id}`, { cause: error });
    }
    if (reports.length === 0) return fail(`No JUnit report matched artifact "${locator.artifact}" and path "${locator.path}" for CI head ${live.headSha}`);
    const unreadable = reports.find((report) => report.error !== undefined);
    if (unreadable?.error) return fail(`Configured JUnit report is unusable: ${unreadable.error}`);
    const parsed = reports.map((report) => junitCases(report.content, report.path));
    const malformed = parsed.find((result): result is { error: string } => "error" in result);
    if (malformed) return fail(`Configured JUnit report is unusable: ${malformed.error}`);
    const cases = parsed.flat() as JunitCase[];
    const entries = new Map(deps.store.criterionTestEvidence(deps.issueId).map((entry) => [entry.criterionId, entry]));
    const gaps: string[] = [];
    for (const criterion of context.item!.criteria) {
      if (criterion.manual) continue;
      const links = entries.get(criterion.id)?.tests ?? [];
      if (links.length === 0) { gaps.push(`${criterion.id}: no tests linked`); continue; }
      for (const link of links) {
        const matches = matchJunitCase(link.name, cases);
        if (matches.length === 0) { gaps.push(`${criterion.id}: linked test "${link.name}" did not match a JUnit case.${similarJunitCases(link.name, cases)}`); continue; }
        if (matches.length > 1) { gaps.push(`${criterion.id}: linked test "${link.name}" is ambiguous; it matches ${matches.length} JUnit cases.${link.name.includes("#") ? " Rename the duplicate tests." : " Use suite#test."}${similarJunitCases(link.name, matches)}`); continue; }
        const outcome = matches[0]!.outcome;
        if (outcome !== "passed") gaps.push(`${criterion.id}: linked test "${link.name}" ${outcome === "errored" ? "errored" : `was ${outcome}`} in JUnit`);
      }
    }
    return gaps.length > 0 ? fail(`Criterion test report verification failed: ${gaps.join("; ")}`) : pass({ reports: reports.length, headSha: live.headSha });
  },
};

export const criteriaInSync: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.criteriaInSync",
  kind: "check",
  description: "Passes when the pull request checklist lists exactly the item's criteria ids.",
  repairedByActions: true,
  reads: ["item", "change"],
  writes: [],
  invalidates: [],
  run({ context }) {
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    if (change.projectionError) return fail(MALFORMED(change.projectionError));
    const wanted = context.item!.criteria.map((criterion) => criterion.id);
    const listed = new Set(change.projectedCriterionIds);
    const missing = wanted.filter((id) => !listed.has(id));
    const extra = change.projectedCriterionIds.filter((id) => !wanted.includes(id));
    if (missing.length === 0 && extra.length === 0) return pass();
    const parts = [
      ...(missing.length ? [`missing from the checklist: ${missing.join(", ")}`] : []),
      ...(extra.length ? [`not item criteria: ${extra.join(", ")}`] : []),
    ];
    return fail(`The pull request checklist is out of sync with the item's criteria (${parts.join("; ")}). Conveyor rewrites this checklist when it pushes the change; do not edit the pull request description.`);
  },
};

export const criteriaChecked: TaskDefinition<unknown, unknown, Deps> = {
  name: "change.criteriaChecked",
  kind: "check",
  description: "Passes when every non-manual criterion is approved for the current change head; manual criteria are excluded.",
  reads: ["item", "change"],
  writes: [],
  invalidates: [],
  run({ context }) {
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    const approved = new Set(change.criteria.filter((c) => c.approval?.headSha === change.headSha).map((c) => c.id));
    const missing = context.item!.criteria.filter((c) => !c.manual && !approved.has(c.id)).map((c) => c.id);
    return missing.length === 0 ? pass() : fail(`Criteria not approved for head ${change.headSha}: ${missing.join(", ")}`);
  },
};
