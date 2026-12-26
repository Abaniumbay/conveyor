// The deterministic rules that name failed tests: from a runner's log and from a JUnit report.

import { describe, expect, test } from "bun:test";

import { failuresFromLog, failuresFromReports } from "../../src/app/flaky";
import { junit, report } from "../support/ci-world";

describe("naming failed tests from a log", () => {
  test("a passing TAP subtest is not a failure; only the not ok line is", () => {
    const log = ["# Subtest: adds", "ok 1 - adds", "# Subtest: taxes", "not ok 2 - taxes", "  error: expected 3"].join("\n");
    expect(failuresFromLog(log)?.map((failure) => failure.name)).toEqual(["taxes"]);
  });

  test("the same bare name on two failing lines is ambiguous, a qualified summary repeat is not", () => {
    expect(failuresFromLog("(fail) works [1ms]\n(fail) works [2ms]")).toBeNull();
    expect(failuresFromLog("(fail) Cart > totals [1ms]\n(fail) Cart > totals [1ms]")?.map((failure) => failure.name)).toEqual(["Cart > totals"]);
  });
});

describe("naming failed tests from a JUnit report", () => {
  const run = { id: "g1", group: "g1" };

  test("a testcase without a classname keeps the enclosing testsuite as its suite", () => {
    const xml = `<testsuites><testsuite name="a"><testcase name="works"><failure message="x">s</failure></testcase></testsuite><testsuite name="b"><testcase name="works"><failure message="x">s</failure></testcase></testsuite></testsuites>`;
    const failures = failuresFromReports([{ runId: "g1", artifactId: "a", path: "r.xml", content: xml }], run);
    expect(failures?.map((failure) => failure.suite)).toEqual(["a", "b"]);
  });

  test("a report the provider marks stale is not the run's evidence", () => {
    expect(failuresFromReports([report("g1", [{ classname: "Cart", name: "tax" }], { stale: true })], run)).toBeNull();
  });

  test("a truncated report names nothing", () => {
    const whole = junit([{ classname: "Cart", name: "totals" }]);
    expect(failuresFromReports([report("g1", [{ classname: "Cart", name: "totals" }])], run)).not.toBeNull();
    expect(failuresFromReports([{ runId: "g1", artifactId: "a", path: "r.xml", content: whole.replace("</testsuite>", "") }], run)).toBeNull();
    expect(failuresFromReports([{ runId: "g1", artifactId: "a", path: "r.xml", content: whole.replace("</testcase>", "") }], run)).toBeNull();
  });
});

describe("the error of a test named from a log", () => {
  test("a job-wide error line is the error of a lone failed test, not of several", () => {
    const one = failuresFromLog("(fail) Cart > totals [1ms]\nerror: expected 3");
    expect(one?.[0]?.error).toContain("expected 3");
    const two = failuresFromLog("(fail) Cart > totals [1ms]\n(fail) Cart > tax [1ms]\nerror: expected 3");
    expect(two?.map((failure) => failure.error)).toEqual(["", ""]);
  });
});
