import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore, type CriterionTestEvidence } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { BaseTestsRecord, ChangeContext, TaskContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
type Pass = Extract<TaskResult, { status: "pass" }>;
type Fail = Extract<TaskResult, { status: "fail" }>;
type Outcome = "passed" | "failed" | "errored" | "skipped";
type Case = { name: string; classname?: string | null; outcome: Outcome };
type Link = [name: string, file: string];

const REASON = "Existing validation already rejects this input";
const evidence = (criterionId: string, tests: Link[], baseSatisfiedReason: string | null = null): CriterionTestEvidence => ({
  criterionId, manual: false, tests: tests.map(([name, file]) => ({ name, file })), baseSatisfiedReason, recordedHead: null, sourceLinkHead: null, recordedAt: "2026-12-22T00:00:00Z",
});

async function check(options: { evidence: CriterionTestEvidence[]; cases?: Case[]; recordedHead?: string | null; hostHead?: string; setting?: boolean }) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-base-failed-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  try {
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
    store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "T", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.replaceCriterionTestEvidence("i1", options.evidence);
    const baseTests: BaseTestsRecord | undefined = options.recordedHead === null || options.recordedHead === undefined && !options.cases
      ? undefined
      : { status: "ran", headSha: options.recordedHead ?? "head1", mergeBaseSha: "m", tests: [], cases: (options.cases ?? []).map((entry) => ({ classname: null, ...entry })) };
    const deps = {
      store, config: { repositories: { repo: { settings: options.setting === false ? {} : { baseTests: { command: "x", report: "r.xml" } } } } },
      repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" }, issueId: "i1",
      codeHost: { async getChange() { return { headSha: options.hostHead ?? "head1" }; } },
    } as unknown as TaskDeps;
    const change = { ref: { provider: "github", id: "github:o/r#pr-5", number: 5 }, headSha: "head1" } as unknown as ChangeContext;
    const context = { change, ...(baseTests ? { baseTests } : {}) } as unknown as Partial<TaskContext>;
    return await runTask(registry.require("change.baseTestsFailed"), { context, deps, config: {}, instance: { id: "baseTestsFailed", stage: "implementation", idempotencyKey: "k", resumed: false } } as never);
  } finally {
    store.close();
  }
}

const message = (result: TaskResult) => (result as Fail).message;
const serialized = (result: TaskResult) => JSON.stringify((result as Pass).output);
const one = (name: string, outcome: Outcome = "passed", file = "tests/a.test.ts") => ({ evidence: [evidence("AC-1", [[name, file]])], cases: [{ name, outcome }] });

describe("change.baseTestsFailed", () => {
  test("AC-1.1 fails naming the criterion, test and file of a test that passes on the base", async () => {
    const result = await check(one("rejects an empty name"));
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("AC-1");
    expect(message(result)).toContain("rejects an empty name");
    expect(message(result)).toContain("tests/a.test.ts");
  });

  test("AC-1.2 lists every passing-on-base test in one message and leaves out the others", async () => {
    const result = await check({
      evidence: [evidence("AC-1", [["t1", "tests/a.test.ts"], ["t2", "tests/b.test.ts"]]), evidence("AC-2", [["t3", "tests/c.test.ts"], ["t4", "tests/d.test.ts"]])],
      cases: [{ name: "t1", outcome: "passed" }, { name: "t2", outcome: "failed" }, { name: "t3", outcome: "passed" }, { name: "t4", outcome: "passed" }],
    });
    expect(result.status).toBe("fail");
    for (const part of ["AC-1", "t1", "tests/a.test.ts", "AC-2", "t3", "tests/c.test.ts", "t4", "tests/d.test.ts"]) expect(message(result)).toContain(part);
    expect(message(result)).not.toContain("t2");
    expect(message(result)).not.toContain("tests/b.test.ts");
  });

  test("AC-1.3 matches by exact name or classname#name, case-sensitively", async () => {
    const result = await check({
      evidence: [evidence("AC-1", [["Suite#does it", "tests/a.test.ts"]]), evidence("AC-2", [["does it too", "tests/b.test.ts"]]), evidence("AC-3", [["DOES IT TOO", "tests/c.test.ts"]])],
      cases: [{ name: "does it", classname: "Suite", outcome: "passed" }, { name: "does it too", outcome: "passed" }],
    });
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("Suite#does it");
    expect(message(result)).toContain("does it too");
    expect(message(result)).not.toContain("DOES IT TOO");
    expect(message(result)).not.toContain("tests/c.test.ts");
  });

  test("AC-1.4 carries no route of its own", async () => {
    const result = await check(one("t"));
    expect(result.status).toBe("fail");
    expect("route" in result).toBe(false);
  });

  test("AC-2.1 passes when every matching case failed, errored or was skipped", async () => {
    const result = await check({
      evidence: [evidence("AC-1", [["t1", "tests/a.test.ts"]]), evidence("AC-2", [["t2", "tests/b.test.ts"]]), evidence("AC-3", [["t3", "tests/c.test.ts"]])],
      cases: [{ name: "t1", outcome: "failed" }, { name: "t2", outcome: "errored" }, { name: "t3", outcome: "skipped" }],
    });
    expect(result.status).toBe("pass");
  });

  test("AC-2.2 one passing test among failing ones fails, naming only it", async () => {
    const result = await check({
      evidence: [evidence("AC-1", [["bad", "tests/a.test.ts"], ["good", "tests/b.test.ts"]])],
      cases: [{ name: "bad", outcome: "passed" }, { name: "good", outcome: "failed" }],
    });
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("bad");
    expect(message(result)).not.toContain("good");
  });

  test("AC-3.1 a test with no case in the report counts as failing on the base", async () => {
    const result = await check({ evidence: [evidence("AC-1", [["needs the new module", "tests/new.test.ts"]])], cases: [{ name: "other test", outcome: "passed" }] });
    expect(result.status).toBe("pass");
  });

  test("AC-3.2 an absent test does not hide a passing one", async () => {
    const result = await check({ evidence: [evidence("AC-1", [["absent test", "tests/a.test.ts"], ["present test", "tests/b.test.ts"]])], cases: [{ name: "present test", outcome: "passed" }] });
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("present test");
    expect(message(result)).toContain("tests/b.test.ts");
    expect(message(result)).not.toContain("absent test");
  });

  test("AC-3.3 a name matching two cases counts as failing on the base", async () => {
    const cases: Case[] = [{ name: "dup", classname: "SuiteA", outcome: "passed" }, { name: "dup", classname: "SuiteB", outcome: "passed" }];
    expect((await check({ evidence: [evidence("AC-1", [["dup", "tests/a.test.ts"]])], cases })).status).toBe("pass");
    expect((await check({ evidence: [evidence("AC-1", [["SuiteA#dup", "tests/a.test.ts"]])], cases })).status).toBe("fail");
  });

  test("AC-3.4 an empty report passes", async () => {
    expect((await check({ evidence: [evidence("AC-1", [["t", "tests/a.test.ts"]])], cases: [] })).status).toBe("pass");
  });

  test("AC-5.1 lists an already-satisfied criterion as skipped with its reason", async () => {
    const result = await check({
      evidence: [evidence("AC-1", [["t1", "tests/a.test.ts"]], REASON), evidence("AC-2", [["t2", "tests/b.test.ts"]])],
      cases: [{ name: "t2", outcome: "failed" }],
    });
    expect(result.status).toBe("pass");
    expect((result as Pass).output).toMatchObject({ skipped: [{ criterionId: "AC-1", reason: REASON }] });
  });

  test("AC-5.2 a skipped criterion's passing test is not counted, and it is still listed in the failure", async () => {
    const result = await check({
      evidence: [evidence("AC-1", [["skipped test", "tests/a.test.ts"]], REASON), evidence("AC-2", [["real test", "tests/b.test.ts"]])],
      cases: [{ name: "skipped test", outcome: "passed" }, { name: "real test", outcome: "passed" }],
    });
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("real test");
    expect(message(result)).not.toContain("skipped test");
    expect(message(result)).toContain("AC-1");
    expect(message(result)).toContain(REASON);
    expect((result as Fail).details).toMatchObject({ skipped: [{ criterionId: "AC-1", reason: REASON }] });
  });

  test("AC-5.3 a criterion without an opt-out is not listed as skipped", async () => {
    const result = await check({
      evidence: [evidence("AC-1", [["t1", "tests/a.test.ts"]]), evidence("AC-2", [["t2", "tests/b.test.ts"]])],
      cases: [{ name: "t1", outcome: "failed" }, { name: "t2", outcome: "failed" }],
    });
    expect(result.status).toBe("pass");
    expect((result as Pass).output).toMatchObject({ skipped: [] });
  });

  test("AC-6.1 a base run recorded for another head never passes", async () => {
    const data = { evidence: [evidence("AC-1", [["t", "tests/a.test.ts"]])], cases: [{ name: "t", outcome: "failed" as const }] };
    const stale = await check({ ...data, recordedHead: "old-head" });
    expect(stale.status).toBe("fail");
    expect(message(stale)).toContain("old-head");
    expect(message(stale)).toContain("head1");
    expect((await check({ ...data, recordedHead: "head1" })).status).toBe("pass");
  });

  test("AC-6.2 compares with the live head of the code host, not the context's", async () => {
    const result = await check({ ...one("t", "failed"), recordedHead: "head1", hostHead: "head2" });
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("head1");
    expect(message(result)).toContain("head2");
  });

  test("AC-6.3 a configured repository with no base run recorded fails", async () => {
    const result = await check({ evidence: [evidence("AC-1", [["t", "tests/a.test.ts"]])], recordedHead: null });
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("No base run is recorded");
    expect(message(result)).toContain("change.baseTestsRun");
  });

  test("AC-7.1 a repository without the setting passes and says the base run is not configured", async () => {
    const result = await check({ evidence: [evidence("AC-1", [["t", "tests/a.test.ts"]])], recordedHead: null, setting: false });
    expect(result.status).toBe("pass");
    expect(serialized(result)).toContain("not configured");
  });

  test("AC-7.2 without the setting the record is not consulted", async () => {
    const result = await check({ ...one("t", "passed"), recordedHead: "old-head", setting: false });
    expect(result.status).toBe("pass");
    expect(serialized(result)).toContain("not configured");
  });
});
