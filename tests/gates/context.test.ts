import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildGateContext, GATE_CONTEXT_VERSION } from "../../src/gates/context";
import { ConveyorStore } from "../../src/db/store";
import declaration from "../../src/gates/gate-context.d.ts.txt" with { type: "text" };
import { parseManagedSections, renderAcceptanceCriteriaSection, renderTestPlanSection, upsertManagedSection, type TestPlan } from "../../src/source/managed-sections";
import type { ConveyorConfig } from "../../src/config/load";

const directories: string[] = [];
afterEach(async () => {
  delete process.env.CONVEYOR_TEST_TOKEN;
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const plan: TestPlan = {
  criteriaDigest: "d",
  cases: [{ id: "AC-1.1", criterionId: "AC-1", proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind: "behaviour" }],
  constraints: { mustNotTouch: ["x"], reuse: [], redLines: [] },
};

/** The top-level keys the shipped declaration names in its GateContext interface. */
export function declaredKeys(text: string): string[] {
  const body = /export interface GateContext \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]!);
}

test("the gate context carries every stored part, its version and no secret", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-gate-context-"));
  directories.push(root);
  process.env.CONVEYOR_TEST_TOKEN = "tok-123456";
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  let body = "";
  body = upsertManagedSection(body, "acceptance-criteria", renderAcceptanceCriteriaSection([{ id: "AC-1", text: "First" }, { id: "AC-2", text: "[Manual] Second" }]), parseManagedSections(body).revision);
  body = upsertManagedSection(body, "test-plan", renderTestPlanSection(plan), parseManagedSections(body).revision);
  const issue = (id: string, number: number, extra: Record<string, unknown> = {}) =>
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://x/${number}`, title: `T${number}`, body: number === 7 ? body : "", sourceState: "open", labels: ["a"], sourceUpdatedAt: "2026-01-01T00:00:00Z", ...extra });
  issue("i1", 7);
  issue("child", 8);
  issue("blocker", 9);
  store.activateEnrollment("i1");
  store.replaceRelationships("child", { parentId: "i1", siblingOrder: null }, []);
  store.replaceRelationships("i1", null, ["blocker"]);
  store.todos().set("i1", [
    { id: "t1", text: "one", status: "done" }, { id: "t2", text: "two", status: "pending" }, { id: "t3", text: "three", status: "in_progress" },
  ], null, "2026-01-01T00:00:00Z");
  store.replaceCriterionTestEvidence("i1", [{
    criterionId: "AC-1", manual: false, baseSatisfiedReason: null, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-01-01T00:00:00Z",
    tests: [{ name: "does it", file: "tests/a.test.ts", caseId: "AC-1.1" }],
  }]);
  store.upsertPullRequest({ issueId: "i1", id: "github:o/r#5", number: 5, url: "https://x/pull/5", state: "open" });
  store.findings().create({ issueId: "i1", runId: null, author: "reviewer", headSha: "abc", body: "Fix the thing", path: "src/a.ts", line: 3 });
  store.notes().add("i1", { kind: "decision", text: "Chose A", paths: [], author: "kaveh", stage: "planning", runId: "r0" }, "2026-01-01T00:00:00Z");
  for (const [id, from, to] of [["t-a", null, "refinement"], ["t-b", "refinement", "planning"], ["t-c", "planning", "implementation"]] as const) {
    store.beginStageTransition({ id, issueId: "i1", fromStage: from, toStage: to, kind: "advanced", sourceMutationId: null, detail: { reason: null, requiredFixes: [], resultStatus: null } as never });
    store.completeStageTransition(id);
  }
  store.createRun({ id: "run-1", issueId: "i1", stageId: "planning", attempt: 1, kind: "producer", status: "running", configHash: "c", startedAt: "2026-01-01T00:00:01Z" });
  store.finishRun("run-1", { status: "succeeded", exitCode: 0, result: { outcome: "done", summary: "planned" }, sessionId: null, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "unavailable", durationMs: 1 } } as never);

  const journal = store.executions();
  journal.recordCiGateObservation({
    issueId: "i1", stage: "implementation", expectedEpoch: journal.stageEpoch("i1"), taskKey: "ci", headSha: "head-1", outcome: "failed",
    fingerprint: null, checkNames: ["Tests"], evidence: [], changeUrl: "https://x/pull/5",
  });
  const config = { repositories: { repo: { ci: { mode: "advisory", token: "config-secret-value" } } } } as unknown as ConveyorConfig;
  const context = buildGateContext({ store, config }, "i1", "implementation")!;

  expect(context.version).toBe(GATE_CONTEXT_VERSION);
  expect(context.issue).toMatchObject({ number: 7, title: "T7", labels: ["a"] });
  expect(context.criteria.map((criterion) => [criterion.id, criterion.text, criterion.manual])).toEqual([["AC-1", "First", false], ["AC-2", "[Manual] Second", true]]);
  expect(context.testPlan?.cases.map((entry) => (entry as { id: string }).id)).toEqual(["AC-1.1"]);
  expect(context.todos.map((todo) => [todo.text, todo.status])).toEqual([["one", "done"], ["two", "pending"], ["three", "in_progress"]]);
  expect(context.linkedTests).toEqual([{ criterionId: "AC-1", manual: false, tests: [{ name: "does it", file: "tests/a.test.ts", caseId: "AC-1.1" }] }]);
  expect(context.children.map((child) => child.number)).toEqual([8]);
  expect(context.dependencies.map((dependency) => dependency.number)).toEqual([9]);
  expect(context.change).toMatchObject({ number: 5, state: "open" });
  expect(context.ci.mode).toBe("advisory");
  expect(context.ci.latest).toMatchObject({ stage: "implementation", headSha: "head-1", outcome: "failed", checkNames: ["Tests"] });
  expect(context.findings.map((finding) => finding.body)).toEqual(["Fix the thing"]);
  expect(context.notes.map((note) => note.text)).toEqual(["Chose A"]);
  expect(context.stage).toEqual({ current: "implementation", previous: "planning" });
  expect(context.earlierStages.map((entry) => entry.stage)).toEqual(["refinement", "planning"]);
  expect(context.earlierStages[1]!.runs.map((run) => run.id)).toEqual(["run-1"]);
  expect(context.lastResult).toEqual({ outcome: "done", summary: "planned" });

  const text = JSON.stringify(context);
  expect(JSON.parse(text)).toEqual(context);
  for (const secret of ["tok-123456", "config-secret-value"]) expect(text).not.toContain(secret);
  expect(Object.keys(context).sort()).toEqual(declaredKeys(declaration).sort());
  expect(buildGateContext({ store, config }, "missing", "implementation")).toBeNull();
});
