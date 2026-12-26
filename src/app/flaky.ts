// The rules that find flaky tests, kept free of storage and of any provider: naming the failed tests of an execution (from a JUnit
// report, else from the runner's log, else not at all), comparing the executions of one check, and the wording of what the gate
// tells. All of it is deterministic; no model decides whether a failure is flaky.

import { ERROR_LINE, normalizeCiDiagnostic, TEST_FAILURE_LINE } from "./ci-gate";
import type { CiChange, CiProvider, CiRun, CiTestReport, CiTestReportLocator } from "./ci-provider";
import { flakyTestKey, type FailedTest, type FlakyExecution, type FlakyTest } from "../db/flaky";
import { junitCases, type JunitCase } from "../tasks/change-criteria";


const ERROR_LINES = 3;
const ERROR_CHARS = 2_000;

/** The same error twice, whatever differs only in timestamps, paths, ids, durations or hashes. */
export function errorSignature(error: string): string {
  return error.split("\n").map(normalizeCiDiagnostic).filter(Boolean).join(" ").slice(0, ERROR_CHARS);
}

const bareLine = (line: string) => line.trim().replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\s+/, "");

/**
 * The failed tests a runner's log names, or null when it names none or names them ambiguously: the same name on two different
 * failing lines could be two tests, and a test must never be guessed. A line repeated verbatim (a runner's summary) is one test.
 */
export function failuresFromLog(log: string | null | undefined): FailedTest[] | null {
  if (!log || log.trimStart().startsWith("(log unavailable:")) return null;
  const lines = log.split("\n").map(bareLine).filter((line) => line !== "" && line !== "…");
  const named = new Map<string, string>();
  for (const line of lines) {
    const match = line.match(TEST_FAILURE_LINE);
    const name = (match?.[1] ?? match?.[2])?.replace(/\s*\(failed\)$/i, "").trim();
    if (!name) continue;
    const earlier = named.get(name);
    if (earlier !== undefined && earlier !== line) return null;
    named.set(name, line);
  }
  if (named.size === 0) return null;
  const error = [...new Set(lines.filter((line) => ERROR_LINE.test(line) && !TEST_FAILURE_LINE.test(line)))].slice(0, ERROR_LINES).join("\n");
  return [...named.keys()].map((name) => ({ suite: null, file: null, name, error }));
}

const failedCase = (test: JunitCase) => test.outcome === "failed" || test.outcome === "errored";

/**
 * The failed tests one run's JUnit report names. A report belongs to the run when it came from the run's invocation (its `group`,
 * else its id) and not from another attempt of it; a report without an attempt, or a run without one, cannot be told apart and is kept.
 * Null when no usable report applies.
 */
export function failuresFromReports(reports: readonly CiTestReport[], run: Pick<CiRun, "id" | "group" | "attempt">): FailedTest[] | null {
  const mine = reports.filter((report) => report.runId === (run.group ?? run.id)
    && !(report.attempt !== undefined && run.attempt !== undefined && report.attempt !== run.attempt));
  if (mine.length === 0 || mine.some((report) => report.error !== undefined)) return null;
  const failures: FailedTest[] = [];
  for (const report of mine) {
    const cases = junitCases(report.content, report.path);
    if ("error" in cases) return null;
    for (const test of cases.filter(failedCase)) failures.push({ suite: test.suite, file: test.file ?? null, name: test.name, error: test.message ?? "" });
  }
  return failures.length > 0 ? failures : null;
}

/**
 * Names the failed tests of each failed run at a commit: from the repository's JUnit report when it gives one, else from the run's
 * log. A run with no unambiguous name is absent from the result. A report read that fails leaves the logs to name the tests.
 */
export async function nameFailedRuns(input: {
  provider: CiProvider;
  change: CiChange;
  commit: string;
  listed: readonly CiRun[];
  failed: readonly CiRun[];
  locator: CiTestReportLocator | undefined;
  log: (run: CiRun) => Promise<string | null>;
}): Promise<Map<string, FailedTest[]>> {
  const named = new Map<string, FailedTest[]>();
  if (input.failed.length === 0) return named;
  let reports: CiTestReport[] = [];
  if (input.locator && input.provider.reports) {
    try { reports = await input.provider.reports(input.change, input.commit, input.listed, input.locator); }
    catch { reports = []; }
  }
  for (const run of input.failed) {
    // One workflow invocation with several failed runs has one report for all of them: it cannot say which run each case belongs to.
    const siblings = input.failed.filter((other) => (other.group ?? other.id) === (run.group ?? run.id)
      && !(other.attempt !== undefined && run.attempt !== undefined && other.attempt !== run.attempt)).length;
    const fromReport = siblings === 1 ? failuresFromReports(reports, run) : null;
    const tests = fromReport ?? failuresFromLog(await input.log(run));
    if (tests) named.set(run.id, tests);
  }
  return named;
}

/** What a comparison of two executions of one check at one commit concludes: this test failed in `failing` and not in `other`. */
export interface Flake { test: FlakyTest | null; failing: FlakyExecution; other: FlakyExecution }

const keyOf = (test: FlakyTest) => flakyTestKey("", test);

/**
 * The tests flaky by comparing the executions of one check that share a group: a test that failed in one execution and did not in
 * another completed execution. A test failing in both is no evidence. An execution with an unknown failing test cannot be compared
 * with another failed one; against a passed one it makes the check itself flaky.
 */
export function compareExecutions(executions: readonly FlakyExecution[]): Flake[] {
  const flakes: Flake[] = [];
  for (const failing of executions) {
    if (failing.outcome !== "failed") continue;
    for (const other of executions) {
      if (other.key === failing.key) continue;
      if (failing.tests === null) {
        if (other.outcome === "passed") flakes.push({ test: null, failing, other });
        continue;
      }
      if (other.outcome === "failed" && other.tests === null) continue;
      const also = new Set((other.outcome === "failed" ? other.tests ?? [] : []).map(keyOf));
      for (const test of failing.tests) if (!also.has(keyOf(test))) flakes.push({ test, failing, other });
    }
  }
  return flakes;
}

export const testKeyOf = keyOf;
