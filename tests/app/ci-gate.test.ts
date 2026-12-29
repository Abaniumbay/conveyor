import { describe, expect, test } from "bun:test";
import type { CiChange, CiProvider, CiRun } from "../../src/app/ci-provider";
import { boundLog, boundSnapshotLogs, ciFailureFingerprint, createCiGateMemory, evaluateCiGate, ExternalWaitError, FOCUSED_LOG_BREAK, parseCiGateOptions } from "../../src/app/ci-gate";
import { RepositoryPausedError } from "../../src/core/repository-pause";
import { focusGitHubActionsLog } from "../../src/plugins/github/ci/actions";
import { InfrastructureError } from "../../src/tasks/contract";

class FakeProvider implements CiProvider {
  sha = "abcdef1234567890";
  runs: CiRun[] = [];
  waiting: string[] = [];
  readonly reruns: string[] = [];
  readonly started: Array<{ commit: string; retryWindowMs: number }> = [];
  logs = "2026-01-01T00:00:00.0000000Z step one\n2026-01-01T00:00:01.0000000Z ##[error]boom";
  async start(_change: CiChange, commit: string, retryWindowMs: number) { this.started.push({ commit, retryWindowMs }); return this.waiting; }
  async list() { return this.runs; }
  async definitions() { return { defined: true, provable: true, summary: "fake" }; }
  async rerun(_change: CiChange, runId: string) { this.reruns.push(runId); }
  async log() { return this.logs; }
}

const options = parseCiGateOptions({ settleSeconds: 60, pollSeconds: 30, timeoutMinutes: 60 });
const change = { repository: "owner/repo", changeId: "7", url: "https://github.com/owner/repo/pull/7" };
function run(id: string, name: string, state: CiRun["state"], extra: Partial<CiRun> = {}): CiRun {
  return { id, name, state, url: `https://ci/${id}`, canRerun: false, hasLog: true, ...extra };
}
function gate(provider: FakeProvider, memory = createCiGateMemory(), now = 1_000_000) {
  return evaluateCiGate({ change, headSha: provider.sha, issueKey: "issue-1", options, provider, memory, now });
}

describe("provider-neutral CI gate", () => {
  test("reports every provider read, runs or error, to the observer", async () => {
    const provider = new FakeProvider(); provider.runs = [run("1", "Tests", "running")];
    const seen: unknown[] = [];
    const observe = (observation: unknown) => seen.push(observation);
    await evaluateCiGate({ change, headSha: provider.sha, issueKey: "issue-1", options, provider, memory: createCiGateMemory(), now: 1, observe }).catch(() => {});
    provider.list = async () => { throw new Error("down"); };
    await expect(evaluateCiGate({ change, headSha: provider.sha, issueKey: "issue-1", options, provider, memory: createCiGateMemory(), now: 1, observe })).rejects.toThrow("down");
    expect(seen).toEqual([{ runs: [run("1", "Tests", "running")] }, { error: new Error("down") }]);
  });

  test("starts configured CI for the current commit and waits for it", async () => {
    const provider = new FakeProvider(); provider.waiting = ["Browser tests"];
    const error = await gate(provider).catch((caught) => caught);
    expect(error).toBeInstanceOf(ExternalWaitError);
    expect((error as ExternalWaitError).message).toContain("Browser tests to start");
    expect(provider.started).toEqual([{ commit: provider.sha, retryWindowMs: options.retriggerAfterMs }]);
  });
  test("waits for pending runs and settle window, then passes", async () => {
    const provider = new FakeProvider(); provider.runs = [run("1", "Tests", "running")];
    await expect(gate(provider)).rejects.toThrow("Waiting for CI");
    provider.runs = [run("2", "Tests", "passed")];
    const memory = createCiGateMemory(); memory.firstSeen.set(`issue-1@${provider.sha}`, 0);
    expect(await gate(provider, memory, 1_000_000)).toMatchObject({ outcome: "success", status: "done" });
  });
  test("returns focused failure logs", async () => {
    const provider = new FakeProvider(); provider.runs = [run("1", "Tests", "failed")];
    const outcome = await gate(provider);
    expect(outcome.status).toBe("changes-requested");
    expect(outcome.summary).toContain("##[error]boom");
    expect(outcome.requiredFixes?.[0]).toContain("ci.getLogs");
  });
  test("raises infrastructure retry for a never-started failed GitHub Actions job", async () => {
    const provider = new FakeProvider();
    provider.runs = [run("1", "Tests", "failed", { neverStarted: { annotation: "Account billing stopped this job." } })];

    await expect(gate(provider)).rejects.toBeInstanceOf(InfrastructureError);
    await expect(gate(provider)).rejects.toThrow("Account billing stopped this job.");
  });
  test("reruns a cancelled capable run once, and times out pending CI", async () => {
    const provider = new FakeProvider(); provider.runs = [run("1", "Tests", "cancelled", { canRerun: true })];
    const memory = createCiGateMemory();
    await expect(gate(provider, memory)).rejects.toThrow(ExternalWaitError);
    expect((await gate(provider, memory)).status).toBe("changes-requested");
    expect(provider.reruns).toEqual(["1"]);
    memory.firstSeen.set(`issue-1@${provider.sha}`, 0);
    const pending = new FakeProvider(); pending.runs = [run("2", "Pending", "running")];
    const timedOut = await gate(pending, memory, options.timeoutMs + 1);
    expect(timedOut).toMatchObject({ outcome: "failure", status: "blocked" });
  });

  test("AC-8.1 AC-8.2: a cancelled check whose run is still open is waited for without a rerun, and rerun once after the run completed", async () => {
    const provider = new FakeProvider();
    provider.runs = [run("1", "Tests", "cancelled", { canRerun: true, invocationOpen: true })];
    const memory = createCiGateMemory();
    await expect(gate(provider, memory)).rejects.toBeInstanceOf(ExternalWaitError);
    expect(provider.reruns).toEqual([]);
    expect(memory.reruns).toEqual(new Set());
    provider.runs = [run("1", "Tests", "cancelled", { canRerun: true })];
    await expect(gate(provider, memory)).rejects.toBeInstanceOf(ExternalWaitError);
    expect(provider.reruns).toEqual(["1"]);
    await gate(provider, memory).catch(() => {});
    expect(provider.reruns).toEqual(["1"]);
  });
  test("keeps a cancelled run eligible when its rerun is deferred by a repository pause", async () => {
    const provider = new FakeProvider();
    provider.runs = [run("1", "Tests", "cancelled", { canRerun: true })];
    const memory = createCiGateMemory();
    let paused = true;
    provider.rerun = async (_change, runId) => {
      provider.reruns.push(runId);
      if (paused) throw new RepositoryPausedError();
    };

    await expect(gate(provider, memory)).rejects.toBeInstanceOf(RepositoryPausedError);
    expect(memory.reruns).toEqual(new Set());

    paused = false;
    await expect(gate(provider, memory)).rejects.toBeInstanceOf(ExternalWaitError);
    expect(provider.reruns).toEqual(["1", "1"]);
  });
  test("a new commit gets its own settle clock and focused logs trim cleanup", async () => {
    const provider = new FakeProvider(); provider.sha = "fedcba987"; provider.runs = [run("1", "Tests", "passed")];
    await expect(gate(provider)).rejects.toThrow(ExternalWaitError);
    expect(focusGitHubActionsLog("before\n##[error]bad\nPost job cleanup.\nafter", 5)).toBe("before\n##[error]bad");
  });

  test("focused logs include a failing test that is far above the final error", () => {
    const noise = (count: number, label: string) => Array.from({ length: count }, (_, index) => `ok ${index} - ${label} ${index}`);
    const log = [
      ...noise(300, "early"),
      "# Subtest: concurrent solve calls and a timeout claim resolve once and apply Elo once",
      "not ok 89 - concurrent solve calls and a timeout claim resolve once and apply Elo once",
      "  ---",
      "  name: 'AssertionError'",
      "  expected: 1",
      "  actual: 2",
      "  ...",
      ...noise(800, "late"),
      "# fail 1",
      "##[error]Process completed with exit code 1.",
      "Post job cleanup.",
    ].map((line) => `2026-10-01T03:14:22.2215186Z ${line}`).join("\n");
    const focused = focusGitHubActionsLog(log, 20);
    expect(focused).toContain("not ok 89 - concurrent solve calls");
    expect(focused).toContain("name: 'AssertionError'");
    expect(focused).toContain("actual: 2");
    expect(focused).toContain("##[error]Process completed with exit code 1.");
    expect(focused).not.toContain("Post job cleanup.");
    expect(focused.split("\n").length).toBeLessThanOrEqual(45);
  });

  test("focused logs include a Flutter failure reported inside a ##[group] block", () => {
    const log = [
      "##[group]❌ /work/mobile/test/ui/broken_calculator_how_to_play_test.dart: pressing works again after dismissal (failed)",
      ...Array.from({ length: 30 }, (_, index) => `Warning: hit test detail ${index}`),
      "══╡ EXCEPTION CAUGHT BY FLUTTER TEST FRAMEWORK ╞════════════════",
      "The following TestFailure was thrown running a test:",
      "Expected: non-empty",
      "  Actual: WhereIterable<Text>:[]",
      ...Array.from({ length: 400 }, (_, index) => `✅ passing test ${index}`),
      "  MOBILE: failure",
      "##[error]Process completed with exit code 1.",
    ].join("\n");
    const focused = focusGitHubActionsLog(log, 40);
    expect(focused).toContain("broken_calculator_how_to_play_test.dart");
    expect(focused).toContain("Expected: non-empty");
    expect(focused).toContain("Actual: WhereIterable<Text>:[]");
  });

  test("focused logs recognise common test-runner failure markers", () => {
    for (const marker of ["✖ adds numbers", "❌ test/a_test.dart: adds numbers", "FAIL src/a.test.ts", "--- FAIL: TestAdd (0.00s)", "(fail) ci gate > stops repeated failures [1.2ms]", "AssertionError [ERR_ASSERTION]: 1 == 2"]) {
      const log = [marker, ...Array.from({ length: 200 }, (_, index) => `line ${index}`), "##[error]failed"].join("\n");
      expect(focusGitHubActionsLog(log, 10)).toContain(marker);
    }
  });
});

describe("boundLog", () => {
  const focused = [
    "❌ test/a_test.dart: hides the button (failed)",
    "Expected: no matching candidates",
    FOCUSED_LOG_BREAK,
    ...Array.from({ length: 100 }, (_, index) => `✅ passing test ${index}`),
    "##[error]Process completed with exit code 1.",
  ].join("\n");

  test("a line limit trims the tail but keeps the failing-test blocks", () => {
    const bounded = boundLog(focused, { lines: 3 });
    expect(bounded.split("\n")).toEqual([
      "❌ test/a_test.dart: hides the button (failed)", "Expected: no matching candidates", FOCUSED_LOG_BREAK,
      "✅ passing test 98", "✅ passing test 99", "##[error]Process completed with exit code 1.",
    ]);
  });

  test("a byte limit keeps the start of the failing blocks and the end of the tail", () => {
    const bounded = boundLog(focused, { bytes: 400 });
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(400);
    expect(bounded).toContain("Expected: no matching candidates");
    expect(bounded).toContain("##[error]Process completed with exit code 1.");
    expect(bounded).not.toContain("passing test 0\n");
  });

  test("an unfocused log is a tail; very long lines are cut", () => {
    expect(boundLog("a\nb\nc", { lines: 2 })).toBe("b\nc");
    expect(boundLog("x".repeat(1000), {}).length).toBeLessThan(500);
  });

  test("snapshot logs share one budget and runs without a log are untouched", () => {
    const snapshot = { runs: [{ log: focused }, { log: null }, { log: focused }] };
    const bounded = boundSnapshotLogs(snapshot, 1000);
    expect(bounded.runs[1]!.log).toBeNull();
    const total = bounded.runs.reduce((sum, run) => sum + Buffer.byteLength(run.log ?? ""), 0);
    expect(total).toBeLessThanOrEqual(1000);
    expect(bounded.runs[0]!.log).toContain("Expected: no matching candidates");
    expect(boundSnapshotLogs({ runs: [{ log: null }] }, 10).runs[0]!.log).toBeNull();
  });
});

describe("ciFailureFingerprint", () => {
  const failure = (name: string, log: string | null) => ({ name, state: "failed" as const, url: null, log });

  describe("echoed Run script blocks", () => {
    const fp = (log: string, name = "Deploy") => ciFailureFingerprint([failure(name, log)]);
    const run = (script: string[], ...after: string[]) => ["##[group]Run ./deploy.sh", ...script, "##[endgroup]", ...after].join("\n");
    const echoed = ["echo \"ERROR: round $ID\"", "|| fail \"expected a tag\"", "shell: /usr/bin/bash -e {0}"];

    test("AC-1.1 a changing printed line changes the fingerprint behind an identical echoed script", () => {
      const a = fp(run(echoed, "ERROR: round 1"));
      const b = fp(run(echoed, "ERROR: round 2"));
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(a).not.toBe(b);
    });

    test("AC-2.1 different echoed error text with equal printed lines gives the same fingerprint", () => {
      const a = fp(run(["echo \"ERROR: deploy failed\""], "ERROR: connection refused"));
      const b = fp(run(["|| fail \"expected a tag\""], "ERROR: connection refused"));
      expect(a).not.toBeNull();
      expect(b).toBe(a);
    });

    test("AC-2.2 timestamp-prefixed lines still delimit the block", () => {
      const stamp = (ts: string, log: string) => log.split("\n").map((l) => `${ts} ${l}`).join("\n");
      const a = fp(stamp("2026-10-18T10:00:00.1234567Z", run(["echo \"ERROR: deploy failed\""], "ERROR: connection refused")));
      const b = fp(stamp("2026-10-19T11:01:02.7654321Z", run(["|| fail \"expected a tag\""], "ERROR: connection refused")));
      expect(a).not.toBeNull();
      expect(b).toBe(a);
    });

    test("AC-2.3 a log with the Run block matches one without it", () => {
      const a = fp(run(["echo \"ERROR: deploy failed\""], "ERROR: connection refused"));
      expect(a).not.toBeNull();
      expect(fp("ERROR: connection refused")).toBe(a);
    });

    test("AC-3.1 more than three echoed error lines do not crowd out the printed line", () => {
      const a = fp(run(["echo \"ERROR: one\"", "echo \"error two\"", "|| fail \"expected a tag\"", "echo \"fatal: four\""], "ERROR: printed failure"));
      expect(a).not.toBeNull();
      expect(fp("ERROR: printed failure")).toBe(a);
    });

    test("AC-4.1 error lines only inside a Run block give null", () => {
      expect(fp(["##[group]Run echo \"ERROR: deploy failed\"", "echo \"ERROR: deploy failed\"", "##[endgroup]", "Deploying…", "done"].join("\n"))).toBeNull();
    });

    test("AC-4.2 one check with only echoed errors makes the whole fingerprint null", () => {
      const deploy = ["##[group]Run echo \"ERROR: deploy failed\"", "echo \"ERROR: deploy failed\"", "##[endgroup]", "done"].join("\n");
      expect(ciFailureFingerprint([failure("Unit", "not ok 4 - rejects expired tokens"), failure("Deploy", deploy)])).toBeNull();
    });

    test("AC-5.1 both Run blocks are dropped and the line after the second counts", () => {
      const log = (second: string, printed: string) => [
        "##[group]Run echo \"ERROR: one\"", "echo \"ERROR: one\"", "##[endgroup]", "step one output",
        "##[group]Run " + second, second, "##[endgroup]", printed,
      ].join("\n");
      const a = fp(log("echo \"ERROR: two\"", "ERROR: printed 1"));
      const b = fp(log("echo \"ERROR: two\"", "ERROR: printed 2"));
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(a).not.toBe(b);
      expect(fp(log("|| fail \"expected a tag\"", "ERROR: printed 1"))).toBe(a);
    });

    test("AC-5.2 a line printed between two Run blocks is kept", () => {
      const log = (printed: string) => [
        "##[group]Run echo \"ERROR: one\"", "echo \"ERROR: one\"", "##[endgroup]", printed,
        "##[group]Run echo \"ERROR: two\"", "echo \"ERROR: two\"", "##[endgroup]",
      ].join("\n");
      const a = fp(log("ERROR: between 1"));
      const b = fp(log("ERROR: between 2"));
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(a).not.toBe(b);
    });

    test("AC-6.1 error lines in a step-opened group still count", () => {
      const log = (n: number) => ["##[group]Test results", `Error: assertion mismatch in case ${n}`, "##[endgroup]"].join("\n");
      expect(fp(log(7))).not.toBeNull();
      expect(fp(log(7))).not.toBe(fp(log(8)));
    });

    test("AC-6.2 a group titled Runtime errors is not a Run block", () => {
      const log = (w: string) => ["##[group]Runtime errors", `Error: ${w}`, "##[endgroup]"].join("\n");
      expect(fp(log("first"))).not.toBeNull();
      expect(fp(log("first"))).not.toBe(fp(log("second")));
    });

    test("AC-6.3 a non-Run group after a Run block still counts", () => {
      const log = (n: number) => ["##[group]Run echo \"ERROR: x\"", "echo \"ERROR: x\"", "##[endgroup]", "##[group]Test results", `Error: boom ${n}`, "##[endgroup]"].join("\n");
      expect(fp(log(1))).not.toBeNull();
      expect(fp(log(1))).not.toBe(fp(log(2)));
    });

    test("AC-7.1 logs without a Run group keep their pre-change digests", () => {
      expect(fp("##[error]first substantive error\n##[error]second substantive error\n##[error]third substantive error\n##[error]fourth", "Errors"))
        .toBe("de634a32b4781674936844c1400a52e45639c4603163a394f9cdb085ff3bd6cb");
      expect(fp("not ok 4 - rejects expired tokens", "Unit")).toBe("faab58c1fb13501263668738a4569e8b6781564b05668f4c475d4cbbe6b8ed07");
      expect(ciFailureFingerprint([failure("Unit", "##[group]Test results\nError: assertion mismatch in case 7\n##[endgroup]"), failure("Lint", "FAIL style.test.ts")]))
        .toBe("f4d7ca156ec5486a558705b3b1305fd2959694d5d932cd3d11d6a336a42b5c0f");
    });
  });

  test("returns null for an unavailable-log note even when its text contains an error word", () => {
    expect(ciFailureFingerprint([failure("Tests", "(log unavailable: GitHub API GET repos/o/r/actions/jobs/1/logs failed: gh: Not Found (HTTP 404))")])).toBeNull();
  });

  test("normalizes volatile values and check order while retaining failing-test identity", () => {
    const first = ciFailureFingerprint([
      failure("Unit", "2026-10-18T10:00:00.123Z not ok 4 - rejects expired tokens (12ms)\nabc1234\nError: job id=123e4567-e89b-12d3-a456-426614174000"),
      failure("Lint", "FAIL /tmp/worker-17/src/style.test.ts (run id=18)"),
    ]);
    const second = ciFailureFingerprint([
      failure("Lint", "FAIL /tmp/worker-98/src/style.test.ts (run id=92)"),
      failure("Unit", "2026-10-19T11:01:02.456Z not ok 4 - rejects expired tokens (96ms)\nfedcba9\nError: job id=68b3f993-8c9d-4753-a6b3-0dc6a48c4e4b\n…\nError: unrelated log tail"),
    ]);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    const firstErrors = ciFailureFingerprint([failure("Errors", "##[error]first substantive error\n##[error]second substantive error\n##[error]third substantive error\n##[error]first log tail")]);
    const secondErrors = ciFailureFingerprint([failure("Errors", "##[error]first substantive error\n##[error]second substantive error\n##[error]third substantive error\n##[error]changed log tail")]);
    expect(secondErrors).toBe(firstErrors);
  });

  test("changes when a check, test, or substantive error changes and rejects missing diagnostics", () => {
    const baseline = ciFailureFingerprint([failure("Unit", "not ok 4 - rejects expired tokens")]);
    expect(ciFailureFingerprint([failure("Unit", "not ok 4 - accepts expired tokens")])).not.toBe(baseline);
    expect(ciFailureFingerprint([failure("Lint", "not ok 4 - rejects expired tokens")])).not.toBe(baseline);
    expect(ciFailureFingerprint([failure("Unit", "##[error]database unavailable")])).not.toBe(baseline);
    const withError = ciFailureFingerprint([failure("Unit", "Error: database unavailable")]);
    expect(ciFailureFingerprint([failure("Unit", "Error: permission denied")])).not.toBe(withError);
    expect(ciFailureFingerprint([failure("Unit", null)])).toBeNull();
    expect(ciFailureFingerprint([failure("Unit", "")])).toBeNull();
  });

  test("a Node test runner's passing tests are not part of the failure", () => {
    // Node's TAP output opens every test with `# Subtest:`, passing or not; tests merged meanwhile must not make a repeat look new.
    const tap = (passing: string[], failing: string[]) => ciFailureFingerprint([failure("test", [
      ...passing.flatMap((name, index) => [`# Subtest: ${name}`, `ok ${index + 1} - ${name}`]),
      ...failing.flatMap((name) => [`# Subtest: ${name}`, `not ok 9 - ${name}`]),
      "ERROR: staging scenario: expected greeting hello, got bye",
    ].join("\n"))]);
    expect(tap(["adds"], [])).toBe(tap(["adds", "greets a name"], []));
    expect(tap(["adds"], ["taxes"])).toBe(tap(["adds", "greets a name"], ["taxes"]));
    expect(tap(["adds"], ["taxes"])).not.toBe(tap(["adds"], ["rounds"]));
  });

  test("recognizes Bun failure names independently of volatile output", () => {
    const failedTest = (name: string, timestamp: string, duration: string) => ciFailureFingerprint([
      failure("Tests and typecheck", `${timestamp} (fail) CI gate > ${name} [${duration}]\nerror: expect(received).toBe(expected)\nExpected: true`),
    ]);

    expect(failedTest("stops repeated failures", "2026-10-18T10:00:00.000Z", "1.2ms")).toBe(failedTest("stops repeated failures", "2026-10-19T11:01:02.000Z", "96.4ms"));
    expect(failedTest("stops repeated failures", "2026-10-18T10:00:00.000Z", "1.2ms")).not.toBe(failedTest("routes changed failures", "2026-10-19T11:01:02.000Z", "96.4ms"));
  });
});
