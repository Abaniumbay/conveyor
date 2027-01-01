// The rules that find flaky tests, kept free of storage and of any provider: naming the failed tests of an execution (from a JUnit
// report, else from the runner's log, else not at all), comparing the executions of one check, and the wording of what the gate
// tells. All of it is deterministic; no model decides whether a failure is flaky.

import { ERROR_LINE, normalizeCiDiagnostic, SUBTEST_LINE, TEST_FAILURE_LINE } from "./ci-gate";
import type { CiChange, CiProvider, CiRun, CiTestReport, CiTestReportLocator } from "./ci-provider";
import { flakyTestKey, type FailedTest, type FlakyExecution, type FlakyTest } from "../db/flaky";
import { junitCases, type JunitCase } from "../tasks/change-criteria";


/** A report that fails more tests than this is not evidence that fits the gate's snapshot: it names none. */
const MAX_FAILED_TESTS = 200;
const ERROR_CHARS = 2_000;
export const MAX_REPORT_CHARS = 5_000_000;
/** How the gate reads JUnit: no entry larger than the limit is inflated, and every matching file is still read. */
export const REPORT_READ = { maxBytes: MAX_REPORT_CHARS, boundOnly: true } as const;

/** `file.ext:42:17` → a location whose line and column do not matter. */
const LOCATION = /(\.\w+):\d+(?::\d+)?/g;

/** The same error twice, whatever differs only in timestamps, paths, ids, durations or hashes. */
export function errorSignature(error: string): string {
  return error.split("\n").map((line) => normalizeCiDiagnostic(line.replace(LOCATION, "$1:<line>"))).filter(Boolean).join(" ").slice(0, ERROR_CHARS);
}

const QUALIFIED = /\s[>›]\s|::|[/.:]/;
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
    // A `# Subtest:` line opens a test; only a result line says it failed.
    if (SUBTEST_LINE.test(line)) continue;
    const match = line.match(TEST_FAILURE_LINE);
    const name = (match?.[1] ?? match?.[2])?.replace(/\s*\(failed\)$/i, "").trim();
    if (!name) continue;
    const earlier = named.get(name);
    // A qualified name repeated verbatim is a runner's summary; a bare name repeated could be two tests.
    if (earlier !== undefined && (earlier !== line || !QUALIFIED.test(name))) return null;
    named.set(name, line);
  }
  if (named.size === 0 || named.size > MAX_FAILED_TESTS) return null;
  // A log's error lines belong to the job, not to one test: they are the error of a test only when it is the one that failed.
  const error = named.size === 1 ? errorBlock(lines) : "";
  return [...named.keys()].map((name) => ({ suite: null, file: null, name, error }));
}

/**
 * The whole failure a log shows: from its first error line through the lines that follow (the expected and received values, the
 * source location) up to the next line that reports a test, bounded by {@link ERROR_CHARS}.
 */
function errorBlock(lines: readonly string[]): string {
  const start = lines.findIndex((line) => ERROR_LINE.test(line) && !TEST_FAILURE_LINE.test(line));
  if (start < 0) return "";
  const rest = lines.slice(start);
  const end = rest.findIndex((line, index) => index > 0 && TEST_FAILURE_LINE.test(line));
  return rest.slice(0, end < 0 ? undefined : end).join("\n").slice(0, ERROR_CHARS);
}

/** A report cut off or malformed is no evidence: its tags nest and close properly, and every testcase was counted. */
function wellFormed(xml: string, cases: number): boolean {
  const bare = xml.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "").replace(/<\?[\s\S]*?\?>/g, "").replace(/<!DOCTYPE[^>]*>/gi, "");
  const stack: string[] = [];
  let testcases = 0;
  for (const tag of bare.matchAll(/<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g)) {
    const [, closing, name = "", , selfClosing] = tag;
    if (closing) { if (stack.pop() !== name) return false; continue; }
    if (name === "testcase") testcases += 1;
    if (!selfClosing) stack.push(name);
  }
  return stack.length === 0 && testcases === cases;
}

const failedCase = (test: JunitCase) => test.outcome === "failed" || test.outcome === "errored";

/**
 * The failed tests one run's JUnit report names. A report belongs to the run when it came from the run's invocation (its `group`,
 * else its id) and not from another attempt of it; a report without an attempt, or a run without one, cannot be told apart and is kept.
 * Null when no usable report applies.
 */
export function failuresFromReports(reports: readonly CiTestReport[], run: Pick<CiRun, "id" | "group" | "attempt">): FailedTest[] | null {
  const mine = reports.filter((report) => report.runId === (run.group ?? run.id) && !report.stale
    && !(report.attempt !== undefined && run.attempt !== undefined && report.attempt !== run.attempt));
  if (mine.length === 0 || mine.some((report) => report.error !== undefined)) return null;
  const failures: FailedTest[] = [];
  for (const report of mine) {
    if (report.content.length > MAX_REPORT_CHARS) return null;
    const cases = junitCases(report.content, report.path);
    if ("error" in cases || !wellFormed(report.content, cases.length)) return null;
    for (const test of cases.filter(failedCase)) failures.push({ suite: test.suite ?? test.suiteName ?? null, file: test.file ?? null, name: test.name, error: (test.message ?? "").slice(0, ERROR_CHARS) });
    if (failures.length > MAX_FAILED_TESTS) return null;
  }
  return failures.length > 0 ? failures : null;
}

/**
 * What the usable JUnit reports of a passed run say about one test: `passed` when it ran and passed, `not-passed` when the report
 * has it skipped, failed or not at all, and null when no usable report applies (then nothing is known either way).
 */
export function passedInReports(reports: readonly CiTestReport[], run: Pick<CiRun, "id" | "group" | "attempt">, test: FlakyTest): "passed" | "not-passed" | null {
  const mine = reports.filter((report) => report.runId === (run.group ?? run.id) && !report.stale
    && !(report.attempt !== undefined && run.attempt !== undefined && report.attempt !== run.attempt));
  if (mine.length === 0 || mine.some((report) => report.error !== undefined)) return null;
  let passed = false;
  for (const report of mine) {
    const cases = usableCases(report);
    if (cases === null) return null;
    if (cases.some((found) => isPassOf(found, test))) passed = true;
  }
  return passed ? "passed" : "not-passed";
}

/** The cases of a report, or null when it is too large, not JUnit, or not well formed. */
function usableCases(report: CiTestReport): JunitCase[] | null {
  if (report.content.length > MAX_REPORT_CHARS) return null;
  const cases = junitCases(report.content, report.path);
  return "error" in cases || !wellFormed(report.content, cases.length) ? null : cases;
}

const isPassOf = (found: JunitCase, test: FlakyTest): boolean =>
  (found.suite ?? found.suiteName ?? null) === test.suite && (found.file ?? null) === test.file && found.name === test.name && found.outcome === "passed";

/** Failed tests of a run with where they were named from. */
export interface NamedTests { tests: FailedTest[]; from: "report" | "log" }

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
  /** Runs already named from a report earlier: their immutable artifact is not read again. */
  stored?: (run: CiRun) => FailedTest[] | null;
}): Promise<Map<string, NamedTests>> {
  const named = new Map<string, NamedTests>();
  if (input.failed.length === 0) return named;
  const settled = (run: CiRun) => input.stored?.(run) ?? null;
  let reports: CiTestReport[] = [];
  if (input.locator && input.provider.reports && input.failed.some((run) => settled(run) === null)) {
    try { reports = await input.provider.reports(input.change, input.commit, input.listed, input.locator, REPORT_READ); }
    catch { reports = []; }
  }
  for (const run of input.failed) {
    // One workflow invocation with several failed runs has one report for all of them: it cannot say which run each case belongs to.
    const kept = settled(run);
    if (kept) { named.set(run.id, { tests: kept, from: "report" }); continue; }
    const siblings = input.failed.filter((other) => (other.group ?? other.id) === (run.group ?? run.id)
      && !(other.attempt !== undefined && run.attempt !== undefined && other.attempt !== run.attempt)).length;
    const fromReport = siblings === 1 ? failuresFromReports(reports, run) : null;
    const tests = fromReport ?? failuresFromLog(await input.log(run));
    if (tests) named.set(run.id, { tests, from: fromReport ? "report" : "log" });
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
