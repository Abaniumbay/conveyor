// The deterministic rules that name failed tests: from a runner's log and from a JUnit report.

import { describe, expect, test } from "bun:test";

import { errorSignature, failuresFromLog, failuresFromReports } from "../../src/app/flaky";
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

  test("a failure keeps its whole error up to the issue's own limit, not less", () => {
    const body = ["expect(received).toBe(expected)", 'Expected: podman 4.9', `Received: ${"p".repeat(1_400)}`, "at run (/repo/tests/podman.test.ts:42:17)"].join("\n");
    const kept = failuresFromReports([report("g1", [{ classname: "Podman", name: "starts", message: body }])], run)?.[0]?.error;
    expect(kept).toContain("tests/podman.test.ts:42");
    expect(kept!.length).toBeGreaterThan(1_000);
    const long = failuresFromReports([report("g1", [{ classname: "Podman", name: "starts", message: "x".repeat(3_000) }])], run)?.[0]?.error;
    expect(long).toHaveLength(2_000);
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

  test("the whole failure of the lone test is kept: error line, expected and received values and the location, bounded", () => {
    const log = [
      "preparing", "error: expect(received).toBe(expected)", "", 'Expected: "podman 4.9"', 'Received: "podman 5.0"', "",
      "      at <anonymous> (/repo/tests/podman.test.ts:42:17)", "(fail) Real Podman 4.9 > starts a container [812ms]",
    ].join("\n");
    const error = failuresFromLog(log)?.[0]?.error ?? "";
    expect(error.split("\n")).toEqual([
      "error: expect(received).toBe(expected)", 'Expected: "podman 4.9"', 'Received: "podman 5.0"', "at <anonymous> (/repo/tests/podman.test.ts:42:17)",
    ]);
    const diff = Array.from({ length: 300 }, (_, index) => `- expected diff line ${index}`).join("\n");
    const long = failuresFromLog(log.replace('Expected: "podman 4.9"', `Expected: "podman 4.9"\n${diff}`))?.[0]?.error ?? "";
    expect(long.startsWith("error: expect(received)")).toBe(true);
    expect(long.length).toBeLessThanOrEqual(2_000);
  });

  test("the signature of an error ignores the line and column of a location but not a different value", () => {
    const at = (line: number, received: string) => `error: expect(received).toBe(expected)\nReceived: "${received}"\n at <anonymous> (/repo/tests/podman.test.ts:${line}:17)`;
    expect(errorSignature(at(42, "podman 5.0"))).toBe(errorSignature(at(47, "podman 5.0")));
    expect(errorSignature(at(42, "podman 5.0"))).not.toBe(errorSignature(at(42, "podman 5.1")));
  });
});
