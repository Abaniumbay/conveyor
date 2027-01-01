import { repositoryCiSchema } from "../../src/config/schema";
// The flaky-test policy at the required-CI gate (`ci.passed`): how a check's failing tests are named, compared and recorded, and what
// the gate does about them. A real SQLite store and the real tasks; only the CI provider is fake.

import { afterEach, describe, expect, test } from "bun:test";

import { CiRerunRejectedError } from "../../src/app/ci-provider";
import { flakyTestKey } from "../../src/db/flaky";
import {
  PR_URL, ciRun, ciWorld, cleanDirectories, flakyOf, messageOf, namesOf, report, restarted, visit,
  type CiWorld, type Fail, type JunitCaseSpec, type Pending,
} from "../support/ci-world";

afterEach(cleanDirectories);

type Outcome = JunitCaseSpec[] | "pass" | "unnamed";
const JUNIT = { junit: { artifact: "junit", path: "*.xml" } };
const cart = (name: string, message = "boom"): JunitCaseSpec => ({ classname: "Cart", name, message });
const key = (suite: string, name: string) => flakyTestKey("", { suite, file: null, name });

/**
 * One check whose runs go through `outcomes`: the first is there from the start and each rerun request brings the next, as GitHub lists
 * them (only the newest run of a name), in one workflow invocation whose attempts are the runs in order.
 */
function check(world: CiWorld, name: string, outcomes: Outcome[], options: { head?: string; rerunnable?: boolean } = {}) {
  const head = options.head ?? "head1";
  const group = `g-${name}`;
  const reports = world.provider.reportsByCommit[head] ?? [];
  world.provider.reportsByCommit[head] = reports;
  let made = 0;
  const make = (outcome: Outcome) => {
    made += 1;
    const id = made === 1 && name === "Tests" ? "id-1" : `id-${name}-${made}`;
    const state = outcome === "pass" ? "passed" : "failed";
    if (Array.isArray(outcome)) reports.push(report(group, outcome, { attempt: String(made) }));
    if (outcome === "unnamed") world.provider.logs[id] = "##[error]Process completed with exit code 1.";
    return ciRun(name, state, { id, group, attempt: String(made), canRerun: options.rerunnable ?? true, startedAt: `2026-01-01T00:0${made}:00Z` });
  };
  const first = make(outcomes[0]!);
  world.provider.runs = [...world.provider.runs.filter((run) => run.name !== name), first];
  const previous = world.provider.onRerun;
  world.provider.onRerun = (target) => {
    if (target.name !== name) return previous(target);
    const next = outcomes[made];
    if (next === undefined) return;
    world.provider.runs = [...world.provider.runs.filter((run) => run.name !== name), make(next)];
  };
}

describe("detecting flaky tests at the gate", () => {
  test("AC-1.1 AC-16.1 AC-27.1: a test that fails and then passes at one commit is a flaky detection; the gate reruns first, then passes", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    const first = await visit(w) as Pending;
    expect(first.status).toBe("pending");
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
    expect(await visit(w)).toMatchObject({ status: "pass" });
    const [found, ...rest] = flakyOf(w);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ check: "Tests", test: { suite: "Cart", name: "totals" }, failureCount: 1 });
    expect(found!.evidence.map((item) => [item.role, item.commit])).toEqual([["failing", "head1"], ["passing", "head1"]]);
    expect(found!.evidence.map((item) => item.runRef)).toEqual(["https://ci/Tests", "https://ci/Tests"]);
    expect(w.store.events().read({ type: "ci.flakyTest" }).map((event) => event.payload)).toEqual([{ check: "Tests", test: "Cart#totals", commit: "head1", basis: "executions" }]);
  });

  test("AC-1.2: executions of another commit or another check are not comparable", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    await visit(w);
    w.changeState.change.headSha = "head2";
    w.provider.runs = [ciRun("Tests", "passed", { id: "id-9" })];
    await visit(w);
    expect(flakyOf(w)).toEqual([]);
    const b = await ciWorld({ ci: JUNIT });
    check(b, "Tests", [[cart("totals")]]);
    b.provider.runs.push(ciRun("Integration", "passed", { id: "id-int" }));
    expect((await visit(b)).status).toBe("pending");
    await visit(b);
    expect(flakyOf(b)).toEqual([]);
  });

  test("AC-3.1 AC-3.2: two executions failing in disjoint sets record every test of both", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals"), cart("tax")], [{ classname: "Auth", name: "login" }, { classname: "Auth", name: "logout" }]]);
    await visit(w);
    const second = await visit(w) as Fail;
    expect(namesOf(w)).toEqual(["Auth#login", "Auth#logout", "Cart#tax", "Cart#totals"]);
    expect(flakyOf(w).every((entry) => entry.evidence.every((item) => item.commit === "head1"))).toBe(true);
    expect(second.route).toEqual({ stop: "needs-intervention" });
    const small = await ciWorld({ ci: JUNIT });
    check(small, "Tests", [[{ classname: "A", name: "one" }], [{ classname: "B", name: "two" }]]);
    await visit(small); await visit(small);
    expect(namesOf(small)).toEqual(["A#one", "B#two"]);
    const same = await ciWorld({ ci: JUNIT });
    check(same, "Tests", [[{ classname: "A", name: "one" }], [{ classname: "A", name: "one" }]]);
    await visit(same); await visit(same);
    expect(namesOf(same)).toEqual([]);
  });

  test("AC-4.1 AC-6.1 AC-4.2: a failure shared by two executions is no evidence; the one that changed is, and the shared one is not routed as flaky", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals"), cart("tax")], [cart("totals"), { classname: "Auth", name: "login" }]]);
    await visit(w);
    const second = await visit(w) as Fail;
    expect(namesOf(w)).toEqual(["Auth#login", "Cart#tax"]);
    expect(second.route).toBeUndefined();
    expect(messageOf(second)).toContain("Cart#totals");
    expect(messageOf(second)).not.toContain("Auth#login (Tests)");
    const same = await ciWorld({ ci: JUNIT });
    check(same, "Tests", [[cart("totals"), cart("tax")], [cart("totals"), cart("tax")]]);
    await visit(same); await visit(same);
    expect(namesOf(same)).toEqual([]);
  });

  test("AC-6.2: separate evidence for the shared test classifies it as known flaky", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"], { head: "headA" });
    w.changeState.change.headSha = "headA";
    await visit(w); await visit(w);
    expect(namesOf(w)).toEqual(["Cart#totals"]);
    const later = await ciWorld({ ci: JUNIT });
    later.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "headA", at: "2026-01-01T00:00:00Z", evidence: [{ executionKey: "ci:x", role: "failing", commit: "headA", runRef: null, error: null }] });
    check(later, "Tests", [[cart("totals"), cart("tax")], [cart("totals"), { classname: "Auth", name: "login" }]]);
    await visit(later);
    const second = await visit(later) as Fail;
    // Cart#totals is known flaky now: only the tests the change may have caused are asked to be fixed.
    expect(second.details).toMatchObject({ requiredFixes: expect.not.arrayContaining([expect.stringContaining("Cart#totals")]) });
  });

  test("AC-9.1 AC-9.2: failures are identified by the configured JUnit report, failed and errored cases both", async () => {
    const w = await ciWorld({ ci: { junit: { artifact: "junit", path: "reports/*.xml" } } });
    check(w, "Tests", [[{ classname: "Cart", name: "totals" }, { classname: "Cart", name: "tax", outcome: "error" }, { classname: "Cart", name: "skip", outcome: "skipped" }, { classname: "Cart", name: "fine", outcome: "passed" }], "pass"]);
    w.provider.logs["id-1"] = "(fail) other > misleading name";
    await visit(w); await visit(w);
    expect(w.provider.reportCalls[0]).toMatchObject({ commit: "head1", locator: { artifact: "junit", path: "reports/*.xml" } });
    expect(namesOf(w)).toEqual(["Cart#tax", "Cart#totals"]);
  });

  test("AC-10.1 AC-10.2: without a usable report the runner log names the failed test", async () => {
    for (const mode of ["none", "error", "malformed", "misnested", "unconfigured"] as const) {
      const w = await ciWorld(mode === "unconfigured" ? {} : { ci: JUNIT });
      check(w, "Tests", ["unnamed", "pass"]);
      w.provider.logs["id-1"] = mode === "unconfigured" ? "not ok 3 - totals adds tax" : "(fail) Cart > totals [2ms]";
      if (mode === "error") w.provider.reportsByCommit.head1 = [{ runId: "g-Tests", artifactId: "a", path: "r.xml", content: "", error: "unreadable" }];
      // Balanced but misnested tags: every count matches and the structure is still broken.
      if (mode === "misnested") w.provider.reportsByCommit.head1 = [{ runId: "g-Tests", artifactId: "a", path: "r.xml", content: '<testsuite><testcase classname="X" name="bad"><failure message="m"/></testsuite></testcase>' }];
      if (mode === "malformed") w.provider.reportsByCommit.head1 = [{ runId: "g-Tests", artifactId: "a", path: "r.xml", content: "<html>not junit</html>" }];
      await visit(w); await visit(w);
      expect(namesOf(w)).toEqual([mode === "unconfigured" ? "totals adds tax" : "Cart > totals"]);
      if (mode === "unconfigured") expect(w.provider.calls.some((call) => call.startsWith("reports"))).toBe(false);
    }
  });

  test("AC-11.1 AC-11.2 AC-60.1: a flaky check without an unambiguous test is recorded at check level, with the test unknown", async () => {
    const w = await ciWorld();
    check(w, "Tests", ["unnamed", "pass"]);
    await visit(w); await visit(w); await visit(w);
    const [found] = flakyOf(w);
    expect(found).toMatchObject({ check: "Tests", test: null });
    expect(w.notes.filter(([, message]) => message.includes("Tests") && message.includes("not known"))).toHaveLength(1);
    const ambiguous = await ciWorld();
    check(ambiguous, "Tests", ["unnamed", "pass"]);
    ambiguous.provider.logs["id-1"] = "(fail) works [1ms]\n(fail) works [2ms]";
    await visit(ambiguous); await visit(ambiguous); await visit(ambiguous);
    expect(namesOf(ambiguous)).toEqual(["check:Tests"]);
    const named = await ciWorld({ ci: JUNIT });
    check(named, "Tests", [[cart("totals")], "pass"]);
    await visit(named); await visit(named);
    expect(named.notes.some(([, message]) => message.includes("not known"))).toBe(false);
  });

  test("AC-12.1 AC-12.2: cases that share a display name but not a suite or a file are tracked separately", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[{ classname: "a.Foo", name: "works" }], [{ classname: "b.Foo", name: "works" }]]);
    await visit(w); await visit(w);
    expect(flakyOf(w).map((entry) => [entry.test?.suite, entry.failureCount])).toEqual([["a.Foo", 1], ["b.Foo", 1]]);
    const files = await ciWorld({ ci: JUNIT });
    check(files, "Tests", [[{ classname: "Foo", name: "works", file: "src/a.test.ts" }], [{ classname: "Foo", name: "works", file: "src/b.test.ts" }]]);
    await visit(files); await visit(files);
    expect(flakyOf(files).map((entry) => entry.test?.file).sort()).toEqual(["src/a.test.ts", "src/b.test.ts"]);
  });

  test("AC-13.1 AC-13.2: a report of another attempt of the workflow is not evidence for the attempt being classified", async () => {
    const w = await ciWorld({ ci: JUNIT });
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-2", group: "W", attempt: "2" })];
    w.provider.reportsByCommit.head1 = [report("W", [cart("tax")], { attempt: "1" })];
    w.provider.logs["id-2"] = "##[error]Process completed with exit code 1.";
    w.provider.onRerun = () => { w.provider.runs = [ciRun("Tests", "passed", { id: "id-3", group: "W", attempt: "3" })]; };
    await visit(w); await visit(w); await visit(w);
    expect(namesOf(w)).toEqual(["check:Tests"]);
    const both = await ciWorld({ ci: JUNIT });
    both.provider.runs = [ciRun("Tests", "failed", { id: "id-2", group: "W", attempt: "2" })];
    both.provider.reportsByCommit.head1 = [report("W", [cart("tax")], { attempt: "1" }), report("W", [{ classname: "Auth", name: "login" }], { attempt: "2" })];
    both.provider.onRerun = () => { both.provider.runs = [ciRun("Tests", "passed", { id: "id-3", group: "W", attempt: "3" })]; };
    await visit(both); await visit(both);
    expect(namesOf(both)).toEqual(["Auth#login"]);
  });

  test("AC-14.1 AC-14.2: observing an execution again keeps the failure count; a new failing execution raises it", async () => {
    let w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    await visit(w); await visit(w);
    for (let i = 0; i < 3; i += 1) await visit(w);
    w = await restarted(w);
    check(w, "Tests", ["pass"]);
    await visit(w, { key: "another" });
    const detection = flakyOf(w)[0]!;
    expect(detection.failureCount).toBe(1);
    expect(detection.evidence).toHaveLength(2);
    w.changeState.change.headSha = "head9";
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-20", group: "g20", attempt: "1" })];
    w.provider.reportsByCommit.head9 = [report("g20", [cart("totals")], { attempt: "1" })];
    w.provider.onRerun = () => { w.provider.runs = [ciRun("Tests", "passed", { id: "id-21", group: "g20", attempt: "2" })]; };
    await visit(w);
    // The failure of a test known to be flaky is evidence the moment it is seen, with no passing comparison needed.
    expect(flakyOf(w)[0]!.failureCount).toBe(2);
    await visit(w);
    expect(flakyOf(w)[0]!.failureCount).toBe(2);
  });

  test("AC-15.1 AC-15.2: a detection survives a restart and is scoped to its repository", async () => {
    let w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    await visit(w); await visit(w);
    w = await restarted(w);
    w.changeState.change.headSha = "head2";
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-7", group: "g7", attempt: "1" })];
    w.provider.reportsByCommit.head2 = [report("g7", [cart("totals")], { attempt: "1" })];
    const result = await visit(w);
    expect(result.status).toBe("pending");
    expect(w.provider.reruns()).toEqual(["rerun id-7"]);
    // Only a known flake stops for intervention when its rerun fails the same way; an unknown test would be routed to the builder.
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-8", group: "g7", attempt: "2" })];
    w.provider.reportsByCommit.head2 = [report("g7", [cart("totals")], { attempt: "1" }), report("g7", [cart("totals")], { attempt: "2" })];
    const stopped = (await visit(w)) as Fail;
    expect(stopped.route).toEqual({ stop: "needs-intervention" });
    // The gate judged every failing test known flaky, so the stop's cause is the flaky test even though no check was marked flaky on this item.
    expect(stopped.cause).toBe("Flaky test");
    expect(w.store.flakyTests().detections("other")).toEqual([]);
    expect(w.store.flakyTests().isKnown("other", { suite: "Cart", file: null, name: "totals" })).toBe(false);
  });
});

describe("routing named failures", () => {
  test("AC-16.2 AC-16.3: a check that cannot be rerun and an unnamed failure take the normal route with no rerun", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")]], { rerunnable: false });
    const result = await visit(w) as Fail;
    expect(result.status).toBe("fail");
    expect(result.route).toBeUndefined();
    expect(w.provider.reruns()).toEqual([]);
    const unnamed = await ciWorld();
    check(unnamed, "Tests", ["unnamed"]);
    const first = await visit(unnamed) as Fail;
    expect(first.status).toBe("fail");
    expect(unnamed.provider.reruns()).toEqual([]);
  });

  test("AC-5.1 AC-5.2: a rerun failing in other tests does not claim the failure is not random; one failing in the same test is persistent", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[{ classname: "A", name: "one" }], [{ classname: "B", name: "two" }]]);
    await visit(w);
    const result = await visit(w) as Fail;
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result).toLowerCase()).not.toContain("not a random");
    expect(JSON.stringify(result)).toContain("A#one");
    expect(JSON.stringify(result)).toContain("B#two");
    const same = await ciWorld({ ci: JUNIT });
    check(same, "Tests", [[{ classname: "A", name: "one", message: "same" }], [{ classname: "A", name: "one", message: "same" }]]);
    await visit(same);
    const persistent = await visit(same) as Fail;
    expect(persistent.route).toBeUndefined();
    expect(messageOf(persistent)).toContain("A#one");
  });

  test("AC-7.1 AC-21.1 AC-23.1 AC-7.2: a failure that persists is looked up at the base; a pass there routes it to implementation", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals", "expected 3 got 4")], [cart("totals", "expected 3 got 4")]]);
    w.provider.baseCommits.head1 = "base1";
    w.provider.byCommit.base1 = [ciRun("Tests", "passed", { id: "base-run" })];
    await visit(w);
    const result = await visit(w) as Fail;
    expect(w.provider.calls).toContain("list@base1");
    expect(result.route).toBeUndefined();
    expect(result.details).toMatchObject({ requiredFixes: [expect.stringContaining("Cart#totals")] });
    expect(flakyOf(w)).toEqual([]);
    const known = await ciWorld({ ci: JUNIT });
    known.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    check(known, "Tests", [[cart("totals")], [cart("totals")]]);
    known.provider.baseCommits.head1 = "base1";
    await visit(known); await visit(known);
    expect(known.provider.calls.some((call) => call.endsWith("@base1"))).toBe(false);
    const unnamed = await ciWorld();
    check(unnamed, "Tests", ["unnamed", "unnamed"]);
    unnamed.provider.baseCommits.head1 = "base1";
    await visit(unnamed); await visit(unnamed);
    expect(unnamed.provider.calls.some((call) => call.endsWith("@base1"))).toBe(false);
  });

  test("AC-23.1 AC-23.2: without a base result, or when reading it fails, the failure is routed normally", async () => {
    for (const mode of ["missing", "throws"] as const) {
      const w = await ciWorld({ ci: JUNIT });
      check(w, "Tests", [[cart("totals")], [cart("totals")]]);
      w.provider.baseCommits.head1 = "base1";
      if (mode === "throws") w.provider.listFails.add("base1");
      await visit(w);
      const result = await visit(w) as Fail;
      expect(result.status).toBe("fail");
      expect(result.route).toBeUndefined();
      expect(messageOf(result)).toContain("Cart#totals");
      expect(flakyOf(w)).toEqual([]);
    }
  });

  test("AC-8.1 AC-25.2 AC-29.2: the same failure at the base is flaky evidence with the base commit; the budget being spent stops the item", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals", "expected 3 got 4 at 2026-01-01T10:00:01Z in /tmp/abc123")], [cart("totals", "expected 3 got 4 at 2026-01-01T10:05:09Z in /tmp/xyz789")]]);
    w.provider.baseCommits.head1 = "base1";
    w.provider.byCommit.base1 = [ciRun("Tests", "failed", { id: "base-run", group: "gb", attempt: "1" })];
    w.provider.reportsByCommit.base1 = [report("gb", [cart("totals", "expected 3 got 4 at 2026-01-01T11:11:11Z in /tmp/qqq000")], { attempt: "1" })];
    await visit(w);
    const result = await visit(w) as Fail;
    expect(result.route).toEqual({ stop: "needs-intervention" });
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
    expect(messageOf(result)).toContain("Cart#totals");
    const [found] = flakyOf(w);
    expect(found!.evidence.filter((item) => item.role === "base").map((item) => item.commit)).toEqual(["base1"]);
  });

  test("AC-8.2 AC-25.1: a base failure of another check, of a run not finished, or with another error is no evidence", async () => {
    for (const mode of ["other-check", "running", "other-error"] as const) {
      const w = await ciWorld({ ci: JUNIT });
      check(w, "Tests", [[cart("totals", "expected 3 got 4")], [cart("totals", "expected 3 got 4")]]);
      w.provider.baseCommits.head1 = "base1";
      w.provider.byCommit.base1 = [ciRun(mode === "other-check" ? "Other" : "Tests", mode === "running" ? "running" : "failed", { id: "base-run", group: "gb", attempt: "1" })];
      w.provider.reportsByCommit.base1 = [report("gb", [cart("totals", mode === "other-error" ? "TypeError: undefined is not an object" : "expected 3 got 4")], { attempt: "1" })];
      await visit(w);
      const result = await visit(w) as Fail;
      expect(result.status).toBe("fail");
      expect(result.route).toBeUndefined();
      expect(flakyOf(w)).toEqual([]);
    }
  });

  test("AC-18.1 AC-18.2 AC-22.1: known flaky failures are rerun at the gate; a possible regression beside them is routed normally", async () => {
    const w = await ciWorld({ ci: JUNIT });
    for (const name of ["totals", "login"]) w.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    check(w, "Tests", [[cart("totals"), cart("login")]]);
    const waiting = await visit(w);
    expect(waiting.status).toBe("pending");
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
    const mixed = await ciWorld({ ci: JUNIT });
    mixed.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Auth", file: null, name: "login" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    check(mixed, "Tests", [[{ classname: "Auth", name: "login" }, cart("totals")], [{ classname: "Auth", name: "login" }, cart("totals")]]);
    mixed.provider.baseCommits.head1 = "base1";
    mixed.provider.byCommit.base1 = [ciRun("Tests", "passed", { id: "base-run" })];
    await visit(mixed);
    const regression = await visit(mixed) as Fail;
    expect(regression.route).toBeUndefined();
    expect(JSON.stringify(regression.details)).toContain("Cart#totals");
    expect((regression.details as { requiredFixes: string[] }).requiredFixes.join("\n")).not.toContain("Auth#login");
  });

  test("AC-24.1: a check-level record cannot exempt an unnamed failure", async () => {
    const w = await ciWorld();
    check(w, "Tests", ["unnamed", "pass"]);
    await visit(w); await visit(w); await visit(w);
    expect(namesOf(w)).toEqual(["check:Tests"]);
    w.changeState.change.headSha = "head2";
    check(w, "Tests", ["unnamed", "unnamed"], { head: "head2" });
    const first = await visit(w) as Fail;
    expect(first.status).toBe("fail");
    expect(first.route).toBeUndefined();
    // The same check fails again on its rerun: it is a persistent failure, not a known flake, whatever the check-level record says.
    expect((await visit(w)).status).toBe("pending");
    const again = await visit(w) as Fail;
    expect(again.status).toBe("fail");
    expect(messageOf(again)).not.toContain("known flaky");
    expect(namesOf(w)).toEqual(["check:Tests"]);
  });

  test("AC-26.1 AC-27.2: a red check keeps the gate pending while its rerun runs; a passed rerun does not release another red check", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], [cart("totals")]]);
    await visit(w);
    w.provider.runs = [ciRun("Tests", "running", { id: "id-2", group: "g-Tests", attempt: "2" })];
    const waiting = await visit(w) as Pending;
    expect(waiting.status).toBe("pending");
    expect(waiting.waitFor?.kind).toBe("ci");
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-1", group: "g-Tests", attempt: "1" })];
    expect((await visit(w)).status).toBe("pending");
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
    for (const state of ["running", "queued"] as const) {
      const waiting = await ciWorld({ ci: JUNIT });
      check(waiting, "Tests", [[cart("totals")], "pass"]);
      waiting.provider.runs.push(ciRun("Lint", state, { id: "id-lint" }));
      await visit(waiting);
      // Another required check has not finished: the gate waits for it before it judges Tests, and requests no rerun meanwhile.
      const held = await visit(waiting) as Pending;
      expect(held.status).toBe("pending");
      expect(held.waitFor?.kind).toBe("ci");
      expect(waiting.provider.reruns()).toEqual([]);
    }
    const lint = await ciWorld({ ci: JUNIT });
    check(lint, "Tests", [[cart("totals")], "pass"]);
    lint.provider.runs.push(ciRun("Lint", "failed", { id: "id-lint", canRerun: false }));
    lint.provider.logs["id-lint"] = "##[error]lint";
    await visit(lint);
    expect((await visit(lint)).status).not.toBe("pass");
  });
});

describe("the rerun budget", () => {
  test("AC-29.1 AC-36.1 AC-37.1 AC-38.1: with limit 2 exactly two reruns are requested, then the item stops naming each test and its tracking issue", async () => {
    const w = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 2 } } });
    for (const name of ["totals", "login"]) w.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    const fail = [cart("totals"), cart("login")];
    check(w, "Tests", [fail, fail, fail]);
    const tracking = w.store.flakyTests().beginTracking("repo", key("Cart", "totals"), null, [], "2026-01-01T00:00:00Z");
    w.store.flakyTests().confirmPending(tracking.id, { number: 41, url: "https://github.com/owner/my-app/issues/41" });
    let last = await visit(w);
    for (let i = 0; i < 9; i += 1) last = await visit(w);
    expect(w.provider.reruns()).toHaveLength(2);
    expect((last as Fail).route).toEqual({ stop: "needs-intervention" });
    const message = messageOf(last);
    expect(message).toContain("Cart#totals");
    expect(message).toContain("Cart#login");
    expect(message).toContain("Tests");
    expect(message).toContain("https://github.com/owner/my-app/issues/41");
    expect(message).toContain("untracked");
  });

  test("AC-32.1 AC-39.1: with limit 0 no rerun is requested; an unconfirmed failure is routed and a known one stops as untracked", async () => {
    const a = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 0, fileIssues: false } } });
    check(a, "Tests", [[cart("totals")]]);
    const routed = await visit(a) as Fail;
    expect(routed.route).toBeUndefined();
    // A failure the change may have caused is a CI failure, the control for the known flaky stop below.
    expect(routed.cause).toBe("CI failure");
    // Later visits to the same red head still request nothing.
    for (let i = 0; i < 3; i += 1) expect(((await visit(a)) as Fail).status).toBe("fail");
    expect(a.provider.reruns()).toEqual([]);
    const b = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 0, fileIssues: false } } });
    b.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    check(b, "Tests", [[cart("totals")]]);
    const stopped = await visit(b) as Fail;
    expect(stopped.route).toEqual({ stop: "needs-intervention" });
    expect(stopped.cause).toBe("Flaky test");
    expect(messageOf(stopped)).toContain("Cart#totals");
    expect(messageOf(stopped)).toContain("untracked");
    for (let i = 0; i < 3; i += 1) expect((await visit(b) as Fail).route).toEqual({ stop: "needs-intervention" });
    expect(b.provider.reruns()).toEqual([]);
  });

  test("AC-37.2 AC-38.1: a known flaky failure beside an unrelated failing check is a CI failure, not a flaky-only stop", async () => {
    const w = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 0, fileIssues: false } } });
    w.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    check(w, "Tests", [[cart("totals")]]);
    w.provider.runs.push(ciRun("Lint", "failed", { id: "id-lint", canRerun: false }));
    w.provider.logs["id-lint"] = "error TS2322: type mismatch";
    const stopped = await visit(w) as Fail;
    expect(stopped.status).toBe("fail");
    expect(stopped.cause).toBe("CI failure");
  });

  test("AC-38.1: a known flaky failure beside a check with a recorded flaky failure is a Flaky test stop", async () => {
    const w = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 0, fileIssues: false } } });
    w.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    w.store.executions().recordFlakyCi("i1", "older-head", ["Lint"], "2026-01-01T00:00:00Z");
    check(w, "Tests", [[cart("totals")]]);
    w.provider.runs.push(ciRun("Lint", "failed", { id: "id-lint", canRerun: false }));
    w.provider.logs["id-lint"] = "error TS2322: type mismatch";
    expect(((await visit(w)) as Fail).cause).toBe("Flaky test");
  });

  test("AC-38.1: a stop after the automatic rerun is a Flaky test when every failing check has a recorded flaky failure by name or by test, and CI failure beside an unrelated one", async () => {
    const run = async (extra: boolean) => {
      const w = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 1, fileIssues: false } } });
      w.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
      w.store.executions().recordFlakyCi("i1", "older-head", ["Lint"], "2026-01-01T00:00:00Z");
      check(w, "Tests", [[cart("totals")], [cart("totals")]]);
      check(w, "Lint", ["unnamed", "unnamed"]);
      if (extra) check(w, "Build", ["unnamed", "unnamed"]);
      let last = await visit(w);
      for (let i = 0; i < 6 && last.status !== "fail"; i += 1) last = await visit(w);
      return last as Fail;
    };
    const flaky = await run(false);
    expect(flaky.status).toBe("fail");
    expect(flaky.cause).toBe("Flaky test");
    expect((await run(true)).cause).toBe("CI failure");
  });

  test("with no rerun, a return without a new commit stops at once and shows what CI wrote", async () => {
    const w = await ciWorld({ ci: { flaky: { maxReruns: 0 } } });
    w.provider.runs = [ciRun("test", "failed", { id: "run-1" })];
    w.provider.logs["run-1"] = [...Array.from({ length: 80 }, (_, i) => `ok ${i} passing`), "ERROR: expected greeting hello, got bye", "##[error]Process completed with exit code 1.", "Post job cleanup."].join("\n");
    const first = await visit(w);
    expect(first.status).toBe("fail");
    expect(first).not.toHaveProperty("route");
    expect((first as { message: string }).message).toContain("ERROR: expected greeting hello, got bye");
    const again = await visit(w);
    expect(again).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
    const message = (again as { message: string }).message;
    expect(message).toContain("ERROR: expected greeting hello, got bye");
    expect(message).not.toContain("ok 0 passing");
    expect(w.provider.reruns()).toEqual([]);
  });

  test("AC-33.1: by default nothing is rerun: a failed check is a failure", () => {
    expect(repositoryCiSchema.parse({ mode: "required" }).flaky).toEqual({ maxReruns: 0, fileIssues: true });
  });

  test("AC-34.1 AC-34.2: a rerun the provider accepted before a restart counts against the head's budget", async () => {
    for (const limit of [1, 2]) {
      let w = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: limit } } });
      w.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
      check(w, "Tests", [[cart("totals")], [cart("totals")]]);
      const original = w.provider.runs[0]!;
      w.provider.lostResponses = [new Error("response lost")];
      await visit(w).catch(() => undefined);
      expect(w.provider.reruns()).toEqual(["rerun id-1"]);
      // The provider accepted the request (it made a second run); the provider keeps that state across the restart.
      const accepted = { runs: w.provider.runs, reports: w.provider.reportsByCommit.head1 ?? [] };
      w = await restarted(w);
      w.provider.reportsByCommit.head1 = accepted.reports;
      // The provider does not list the accepted run yet: the original is still the red one. No second request is sent.
      w.provider.runs = [original];
      expect((await visit(w)).status).toBe("pending");
      expect(w.provider.reruns()).toEqual([]);
      w.provider.runs = accepted.runs;
      let n = 2;
      const again = () => { n += 1; w.provider.runs = [ciRun("Tests", "failed", { id: `id-r${n}`, group: "g-Tests", attempt: String(n) })]; w.provider.reportsByCommit.head1 = [report("g-Tests", [cart("totals")], { attempt: String(n) })]; };
      w.provider.onRerun = again;
      let last = await visit(w);
      for (let i = 0; i < 6; i += 1) last = await visit(w);
      expect(w.provider.reruns().length).toBe(limit - 1);
      expect((last as Fail).route).toEqual({ stop: "needs-intervention" });
    }
  });

  test("AC-35.1: a permanent refusal of a rerun stops the item blocked with the refusal, and later visits still block", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")]]);
    w.provider.rerunErrors = [new CiRerunRejectedError("Resource not accessible by integration")];
    const refused = await visit(w) as Fail;
    expect(refused.route).toEqual({ stop: "blocked" });
    expect(messageOf(refused)).toContain("Resource not accessible by integration");
    expect(w.store.executions().ciMarks("i1", "head1", "failed-rejected")).toHaveLength(1);
    const later = await visit(w) as Fail;
    expect(later.route).toEqual({ stop: "blocked" });
    expect(w.provider.reruns()).toHaveLength(1);
  });
});

describe("filing from the gate", () => {
  test("AC-40.1 AC-51.1 AC-52.1 AC-53.1: a named detection files its test once when filing is on, never when it is off, and never for a check-level one", async () => {
    const filed: Array<readonly string[]> = [];
    const filing = { file: async (_repository: string, keys: readonly string[]) => { filed.push(keys); } };
    const on = await ciWorld({ ci: JUNIT, filing });
    check(on, "Tests", [[cart("totals")], "pass"]);
    await visit(on); await visit(on);
    expect(filed).toEqual([[key("Cart", "totals")]]);
    const off = await ciWorld({ ci: { ...JUNIT, flaky: { fileIssues: false } }, filing });
    check(off, "Tests", [[cart("totals")], "pass"]);
    await visit(off); await visit(off);
    expect(filed).toHaveLength(1);
    expect(namesOf(off)).toEqual(["Cart#totals"]);
    const unknown = await ciWorld({ filing });
    check(unknown, "Tests", ["unnamed", "pass"]);
    await visit(unknown); await visit(unknown); await visit(unknown);
    expect(namesOf(unknown)).toEqual(["check:Tests"]);
    expect(filed.flat()).toEqual([key("Cart", "totals")]);
  });
});

describe("routing each failing check on its own evidence", () => {
  test("a named failure beside an unnamed one still gets its diagnostic rerun, and the unnamed one fails the gate", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    check(w, "Lint", ["unnamed"]);
    const first = await visit(w) as Fail;
    expect(first.status).toBe("fail");
    expect(messageOf(first)).toContain("Lint");
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
  });

  test("a named failure beside a running check keeps the gate pending and records nothing", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")]]);
    w.provider.runs.push(ciRun("Web", "running"));
    const probe = () => w.store.executions().recordCiGateObservation({
      issueId: "i1", stage: "impl", expectedEpoch: w.store.executions().stageEpoch("i1"), taskKey: `probe-${w.visits}`,
      headSha: "probe", outcome: "passed", fingerprint: null, checkNames: [], evidence: [], changeUrl: PR_URL,
    }).previous;
    const waiting = await visit(w);
    expect(waiting.status).toBe("pending");
    expect((waiting as { route?: unknown }).route).toBeUndefined();
    expect(w.provider.reruns()).toEqual([]);
    expect(probe()).toBeNull();
    w.provider.runs = w.provider.runs.map((run) => run.name === "Web" ? { ...run, state: "passed" as const } : run);
    const after = await visit(w);
    expect(after.status).not.toBe("pass");
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
  });

  test("the correction names every failed check, the named one with its failing tests", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    check(w, "Lint", ["unnamed"]);
    w.provider.runs.push(ciRun("CI gate", "failed", { id: "id-gate" }));
    w.provider.logs["id-gate"] = "failure success success";
    const result = await visit(w) as Fail;
    expect(result.status).toBe("fail");
    expect(result.route).toBeUndefined();
    const details = result.details as { requiredFixes: string[]; evidence: string[] };
    expect(details.requiredFixes).toHaveLength(3);
    for (const text of [messageOf(result), JSON.stringify(details.requiredFixes), details.evidence.join("\n")]) {
      for (const name of ["Tests", "Lint", "CI gate"]) {
        expect(text).toContain(name);
        expect(text).toContain(`https://ci/${name}`);
      }
      expect(text).toContain("Cart#totals");
    }
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
  });

  test("a named test repeats only when the earlier correction named it", async () => {
    const world = async () => ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 0 } } });
    // Each head has its own runs, as the provider lists them: the same check name, other run ids.
    const newHead = (w: CiWorld, head: string, build: () => void) => {
      w.provider.runs = [];
      build();
      w.provider.runs = w.provider.runs.map((run) => {
        if (w.provider.logs[run.id] !== undefined) w.provider.logs[`${run.id}-${head}`] = w.provider.logs[run.id]!;
        return { ...run, id: `${run.id}-${head}` };
      });
      w.changeState.change = { ...w.changeState.change, headSha: head };
    };
    const w = await world();
    const epoch = w.store.executions().stageEpoch("i1");
    check(w, "Tests", [[cart("totals"), cart("tax")]]);
    check(w, "Lint", ["unnamed"]);
    const first = await visit(w, { epoch }) as Fail;
    expect(first.status).toBe("fail");
    expect(first.route).toBeUndefined();
    expect(messageOf(first)).toContain("Cart#totals");
    expect(messageOf(first)).toContain("Cart#tax");
    newHead(w, "head2", () => check(w, "Tests", [[cart("totals")]], { head: "head2" }));
    const second = await visit(w, { epoch }) as Fail;
    expect(second.route).toEqual({ stop: "needs-intervention" });
    expect(messageOf(second)).toContain("same required CI failure repeated");
    newHead(w, "head3", () => check(w, "Tests", [[cart("shipping")]], { head: "head3" }));
    const third = await visit(w, { epoch }) as Fail;
    expect(third.status).toBe("fail");
    expect(third.route).toBeUndefined();
    expect(messageOf(third)).not.toContain("same required CI failure repeated");

    // The stop lists every failed check of the head, and marks only what repeated.
    const b = await world();
    check(b, "Tests", [[cart("totals"), cart("tax")]]);
    await visit(b, { epoch });
    newHead(b, "head2", () => {
      check(b, "Tests", [[cart("totals")]], { head: "head2" });
      check(b, "Lint", ["unnamed"], { head: "head2" });
      b.provider.logs["id-Lint-1"] = "##[error]a new lint failure";
    });
    const stop = await visit(b, { epoch }) as Fail;
    expect(stop.route).toEqual({ stop: "needs-intervention" });
    const line = (name: string) => messageOf(stop).split("\n").find((text) => text.startsWith(`- ${name} `))!;
    expect(line("Tests")).toContain("https://ci/Tests");
    expect(line("Tests")).toContain("Cart#totals (repeated)");
    expect(line("Tests")).not.toContain("Cart#tax");
    expect(line("Lint")).toContain("https://ci/Lint");
    expect(line("Lint")).not.toContain("repeated");
  });

  test("a rerun that is still running keeps the gate pending although another requested rerun failed again", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", ["unnamed", "unnamed"]);
    check(w, "Web", ["unnamed", "unnamed"]);
    await visit(w); // the first visit fails through the legacy route and remembers the failed set
    await visit(w); // the second visit reruns both
    expect(w.provider.reruns().length).toBe(2);
    // Tests' rerun is still running; Web's rerun failed again.
    w.provider.runs = w.provider.runs.map((run) => run.name === "Tests" ? { ...run, state: "running" as const } : run);
    const result = await visit(w);
    expect(result.status).toBe("pending");
  });

  test("with the rerun limit zero an unnamed failure is never rerun on a later visit", async () => {
    const w = await ciWorld({ ci: { ...JUNIT, flaky: { maxReruns: 0 } } });
    check(w, "Tests", ["unnamed", "unnamed"]);
    expect((await visit(w)).status).toBe("fail");
    expect((await visit(w)).status).toBe("fail");
    expect(w.provider.reruns()).toEqual([]);
  });
});

describe("a repository's flaky knowledge follows its lifecycle", () => {
  test("a repository removed from the configuration takes its detections with it", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    await visit(w); await visit(w);
    expect(namesOf(w)).toEqual(["Cart#totals"]);
    expect(w.store.flakyTests().executions("repo", "head1|g-Tests", "Tests")).toHaveLength(2);
    w.store.removeRepositoriesExcept([]);
    expect(w.store.flakyTests().detections("repo")).toEqual([]);
    expect(w.store.flakyTests().executions("repo", "head1|g-Tests", "Tests")).toEqual([]);
  });
});

describe("the evidence a detection rests on", () => {
  const passing = (name: string, outcome: NonNullable<JunitCaseSpec["outcome"]>): JunitCaseSpec => ({ classname: "Cart", name, outcome });

  test("a green rerun whose report ran and passed the test makes it flaky; one that skipped or omitted it does not", async () => {
    const proven = await ciWorld({ ci: JUNIT });
    check(proven, "Tests", [[cart("totals")], "pass"]);
    await visit(proven);
    proven.provider.reportsByCommit.head1!.push(report("g-Tests", [passing("totals", "passed")], { attempt: "2" }));
    expect(await visit(proven)).toMatchObject({ status: "pass" });
    expect(namesOf(proven)).toEqual(["Cart#totals"]);
    for (const other of [passing("totals", "skipped"), passing("tax", "passed")]) {
      const w = await ciWorld({ ci: JUNIT });
      check(w, "Tests", [[cart("totals")], "pass"]);
      await visit(w);
      w.provider.reportsByCommit.head1!.push(report("g-Tests", [other], { attempt: "2" }));
      expect(await visit(w)).toMatchObject({ status: "pass" });
      expect(namesOf(w)).toEqual([]);
    }
  });

  test("a report that arrives after the log named the failure replaces that naming without counting a second execution", async () => {
    const w = await ciWorld({ ci: JUNIT });
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-1", group: "g-Tests", attempt: "1" })];
    w.provider.logs["id-1"] = "(fail) Other > from the log [2ms]";
    expect((await visit(w)).status).toBe("pending");
    const early = w.store.flakyTests().execution("repo", "ci:id-1");
    expect(early).toMatchObject({ testsFrom: "log", tests: [{ name: "Other > from the log" }] });
    w.provider.reportsByCommit.head1 = [report("g-Tests", [cart("totals")], { attempt: "1" })];
    await visit(w);
    expect(w.store.flakyTests().execution("repo", "ci:id-1")).toMatchObject({ testsFrom: "report", tests: [{ suite: "Cart", name: "totals" }], at: early!.at });
    expect(w.store.flakyTests().executions("repo", "head1|g-Tests", "Tests")).toHaveLength(1);
  });

  test("a report already read is not downloaded again on the next load", async () => {
    const w = await ciWorld({ ci: JUNIT });
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-1", group: "g-Tests", attempt: "1" })];
    w.provider.reportsByCommit.head1 = [report("g-Tests", [cart("totals")], { attempt: "1" })];
    await visit(w);
    const afterFirst = w.provider.calls.filter((call) => call === "reports@head1").length;
    await visit(w);
    expect(w.provider.calls.filter((call) => call === "reports@head1").length).toBe(afterFirst);
    expect(w.store.flakyTests().execution("repo", "ci:id-1")?.tests).toMatchObject([{ name: "totals" }]);
  });

  test("a report too large to be evidence names no test", async () => {
    const w = await ciWorld({ ci: JUNIT });
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-1", group: "g-Tests", attempt: "1" })];
    w.provider.reportsByCommit.head1 = [report("g-Tests", [cart("totals", "x".repeat(5_100_000))], { attempt: "1" })];
    w.provider.logs["id-1"] = "##[error]Process completed with exit code 1.";
    await visit(w);
    expect(w.store.flakyTests().execution("repo", "ci:id-1")?.tests).toBeNull();
  });

  test("same-named checks of two workflow invocations are not compared with each other", async () => {
    const w = await ciWorld({ ci: JUNIT });
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-1", group: "wf-a" }), ciRun("Tests", "passed", { id: "id-2", group: "wf-b" })];
    w.provider.logs["id-1"] = "(fail) Cart > totals [2ms]";
    await visit(w); await visit(w);
    expect(namesOf(w)).toEqual([]);
  });

  test("a stage that moves on while a report is read publishes nothing", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    await visit(w);
    w.provider.onReports = () => { w.store.executions().bumpStageEpoch("i1"); };
    const epoch = w.store.executions().stageEpoch("i1");
    await expect(visit(w, { epoch })).rejects.toThrow();
    expect(namesOf(w)).toEqual([]);
  });
});

describe("judging a failure against its history and the base branch", () => {
  const seed = (w: CiWorld, error: string) => w.store.flakyTests().detect({
    repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z",
    evidence: [{ executionKey: "ci:old", role: "failing", commit: "x", runRef: "https://ci/old", error }],
  });

  test("AC-7.1 AC-21.1 AC-25.1: a known flake that now fails with another error is looked up at the base and routed normally when the base passes", async () => {
    const w = await ciWorld({ ci: JUNIT });
    seed(w, "old error X");
    check(w, "Tests", [[cart("totals", "new error Y")], [cart("totals", "new error Y")]]);
    w.provider.baseCommits.head1 = "base1";
    w.provider.byCommit.base1 = [ciRun("Tests", "passed", { id: "base-run", group: "gb" })];
    w.provider.reportsByCommit.base1 = [report("gb", [{ classname: "Cart", name: "totals", outcome: "passed" }])];
    await visit(w);
    const result = await visit(w) as Fail;
    expect(w.provider.calls).toContain("list@base1");
    expect(w.provider.calls).toContain("reports@base1");
    expect(result.status).toBe("fail");
    expect(result.route).toBeUndefined();
    // The gate judged the failure a regression, so the stop is a CI failure although the test is known flaky by identity.
    expect(result.cause).toBe("CI failure");
    expect(result.details).toMatchObject({ requiredFixes: [expect.stringContaining("Cart#totals")] });
  });

  test("AC-8.1: equal labels from different workflows are not the same check, so the base failure is no evidence", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals", "same")], [cart("totals", "same")]]);
    w.provider.baseCommits.head1 = "base1";
    w.provider.workflows = { "id-1": "ci.yml", "id-Tests-2": "ci.yml", "base-run": "nightly.yml" };
    w.provider.byCommit.base1 = [ciRun("Tests", "failed", { id: "base-run", group: "gb", attempt: "1" })];
    w.provider.reportsByCommit.base1 = [report("gb", [cart("totals", "same")], { attempt: "1" })];
    await visit(w);
    const result = await visit(w) as Fail;
    expect(result.route).toBeUndefined();
    expect(flakyOf(w)).toEqual([]);
    // The same workflow on the base is the same check.
    w.provider.workflows["base-run"] = "ci.yml";
    expect(((await visit(w)) as Fail).route).toEqual({ stop: "needs-intervention" });
    expect(flakyOf(w)).toHaveLength(1);
  });

  test("AC-7.1: a base result that cannot be read yet is not remembered; evidence that arrives later on the same head is used", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals", "same")], [cart("totals", "same")]]);
    w.provider.baseCommits.head1 = "base1";
    w.provider.byCommit.base1 = [ciRun("Tests", "failed", { id: "base-run", group: "gb", attempt: "1" })];
    await visit(w);
    const early = await visit(w) as Fail;
    expect(early.route).toBeUndefined();
    expect(flakyOf(w)).toEqual([]);
    w.provider.reportsByCommit.base1 = [report("gb", [cart("totals", "same")], { attempt: "1" })];
    const late = await visit(w) as Fail;
    expect(late.route).toEqual({ stop: "needs-intervention" });
    expect(flakyOf(w).map((entry) => entry.evidence.filter((item) => item.role === "base").map((item) => item.commit))).toEqual([["base1"]]);
  });

  test("AC-1.1 AC-13.1: the gate hands the provider each run's start time, so a rerun's report can be attributed to its attempt", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    await visit(w); await visit(w);
    const calls = w.provider.reportCalls.filter((call) => call.commit === "head1");
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.runs.length).toBeGreaterThan(0);
    for (const call of calls) for (const run of call.runs) expect(run.startedAt).toMatch(/^2026-01-01T00:0\d:00Z$/);
  });

  test("AC-60.1: an unknown test is told once even when the rerun passes beside a required check that is still running", async () => {
    const w = await ciWorld();
    check(w, "Tests", ["unnamed", "pass"]);
    await visit(w);
    await visit(w);
    // The rerun passed; another required check is now running.
    w.provider.runs = [...w.provider.runs, ciRun("Lint", "running", { id: "lint-1" })];
    expect((await visit(w)).status).toBe("pending");
    w.provider.runs = w.provider.runs.map((run) => run.name === "Lint" ? { ...run, state: "passed" as const } : run);
    expect((await visit(w)).status).toBe("pass");
    expect(w.notes.filter(([, message]) => message.includes("not known"))).toHaveLength(1);
    expect(w.notes.filter(([, message]) => message.includes("failed first and passed on one automatic rerun"))).toHaveLength(1);
  });

  test("AC-1.1: reports are read with a size bound, and a comparison already settled is not read again while another check runs", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    await visit(w);
    w.provider.runs = [...w.provider.runs, ciRun("Lint", "running", { id: "lint-1" })];
    await visit(w);
    expect(flakyOf(w)).toHaveLength(1);
    const before = w.provider.reportCalls.length;
    expect(before).toBeGreaterThan(0);
    for (const call of w.provider.reportCalls) expect(call.options).toMatchObject({ maxBytes: expect.any(Number), boundOnly: true });
    expect((await visit(w)).status).toBe("pending");
    expect((await visit(w)).status).toBe("pending");
    expect(w.provider.reportCalls.length).toBe(before);
  });

  test("AC-15.2: the gate of another repository does not take a test known in the first for known", async () => {
    const w = await ciWorld({ ci: JUNIT });
    w.store.upsertRepository({ id: "other", configName: "other", source: "github", address: "o/other", folder: "/f", configHash: "h" });
    w.store.flakyTests().detect({ repositoryId: "repo", check: "Tests", test: { suite: "Cart", file: null, name: "totals" }, commit: "x", at: "2026-01-01T00:00:00Z", evidence: [] });
    const ci = (w.deps.config as unknown as { repositories: { repo: { ci: unknown } } }).repositories.repo.ci;
    w.deps = { ...w.deps, repository: { id: "other", address: "o/other", folder: "/f", baseBranch: "main" }, config: { repositories: { other: { ci } } } as never };
    check(w, "Tests", [[cart("totals")], [cart("totals")]]);
    await visit(w);
    const result = await visit(w) as Fail;
    // Known in `repo`, this would stop for intervention; unknown here, the failure goes the normal way.
    expect(result.status).toBe("fail");
    expect(result.route).toBeUndefined();
    expect(w.store.flakyTests().detections("other")).toEqual([]);
  });
});

describe("a named failure whose workflow run has not finished", () => {
  const open = (world: CiWorld, state: boolean) => { world.provider.runs = world.provider.runs.map((run) => ({ ...run, invocationOpen: state })); };

  test("AC-5.1: the diagnostic rerun is held back while the check's run is open", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    open(w, true);
    const result = await visit(w) as Pending;
    expect(result.status).toBe("pending");
    expect((result as { route?: unknown }).route).toBeUndefined();
    expect(w.provider.reruns()).toEqual([]);
    expect(w.store.executions().ciMarks("i1", "head1", "failed-rerun")).toEqual([]);
    expect(flakyOf(w)).toEqual([]);
  });

  test("AC-6.2: the held-back diagnostic rerun is sent once, on the first visit after the run completed", async () => {
    const w = await ciWorld({ ci: JUNIT });
    check(w, "Tests", [[cart("totals")], "pass"]);
    open(w, true);
    expect((await visit(w)).status).toBe("pending");
    open(w, false);
    const second = await visit(w) as Pending;
    expect(second.status).toBe("pending");
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
    await visit(w);
    expect(w.provider.reruns()).toEqual(["rerun id-1"]);
  });
});
