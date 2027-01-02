import { describe, expect, setSystemTime, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { QUALITY_REPORT_MAX_BYTES, readQualityEvidence } from "../../../../src/app/ci-quality-report";
import { InfrastructureError } from "../../../../src/tasks/contract";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../../../src/plugins/github/shared/adapter";
import { RetryingGitHubTransport } from "../../../../src/plugins/github/shared/retry";
import { CiRerunDeferredError, CiRerunRejectedError, CiStartRefusedError } from "../../../../src/app/ci-provider";
import { GitHubActionsCiProvider } from "../../../../src/plugins/github/ci/actions";
import { GitHubReadCache } from "../../../../src/plugins/github/shared/read-cache";
import { createCiGateMemory, evaluateCiGate, ExternalWaitError, parseCiGateOptions } from "../../../../src/app/ci-gate";
import { ciProviderContract } from "../../../app/ci-provider.contract";

class FakeTransport implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  workflows = new Set<string>();
  runs: unknown[] = [];
  jobs: Record<number, unknown> = {};
  annotations: Record<number, unknown[]> = {};
  workflowRuns: unknown[] = [];
  artifacts: Record<number, unknown[]> = {};
  archives: Record<number, Uint8Array> = {};
  rerunFailure: GitHubTransportError | null = null;
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    if (request.path.includes("/actions/runs?") && request.path.includes("head_sha=")) return { workflow_runs: this.workflowRuns } as T;
    if (request.path.includes("/artifacts")) return this.artifact(request.path) as T;
    if (request.path.includes("/pulls/")) return { head: { sha: "commit-1" } } as T;
    if (request.path.includes("/check-runs/") && request.path.includes("/annotations")) {
      const id = Number(request.path.split("/").at(-2));
      return [this.annotations[id] ?? []] as T;
    }
    if (request.path.includes("/check-runs")) return [{ check_runs: this.runs }] as T;
    if (request.path.includes("/actions/jobs/")) return this.job(request.path) as T;
    if (request.path.includes("/contents/.github/workflows/")) {
      const found = [...this.workflows].some((workflow) => request.path.includes(encodeURIComponent(workflow)));
      if (!found) throw new GitHubTransportError("404 Not Found", 1, "404 Not Found");
      return {} as T;
    }
    if (request.path.includes("/labels")) return {} as T;
    throw new Error(`unexpected transport path: ${request.path}`);
  }
  /** What the job log endpoint answers. */
  logText = "build log";
  private job(path: string): unknown {
    if (path.endsWith("/logs")) return this.logText;
    if (!path.endsWith("/rerun")) return this.jobs[Number(path.split("/").at(-1))];
    if (this.rerunFailure) throw this.rerunFailure;
    return {};
  }
  private artifact(path: string): unknown {
    const id = Number(path.split("/").at(-2));
    return path.endsWith("/zip") ? this.archives[id]! : { artifacts: this.artifacts[id] ?? [] };
  }
}

function storedZip(path: string, content: string): Uint8Array {
  const name = new TextEncoder().encode(path);
  const data = new TextEncoder().encode(content);
  const bytes: number[] = [];
  const u16 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff);
  const u32 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
  u32(0x04034b50); u16(20); u16(0); u16(0); u16(0); u16(0); u32(0); u32(data.length); u32(data.length); u16(name.length); u16(0);
  for (const part of [name, data]) for (const byte of part) bytes.push(byte);
  const centralStart = bytes.length;
  u32(0x02014b50); u16(20); u16(20); u16(0); u16(0); u16(0); u16(0); u32(0); u32(data.length); u32(data.length); u16(name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(0);
  bytes.push(...name);
  const centralSize = bytes.length - centralStart;
  u32(0x06054b50); u16(0); u16(0); u16(1); u16(1); u32(centralSize); u32(centralStart); u16(0);
  return new Uint8Array(bytes);
}

const triggerSet = [
  { label: "run-web-e2e", workflow: "web-e2e.yml", check: "Web", replaces: [] },
  { label: "run-android-e2e", workflow: "android-e2e.yml", check: "Android", replaces: [] },
  { label: "run-full-suite", workflow: "full-suite.yml", check: "Full", replaces: ["run-web-e2e", "run-android-e2e"] },
];
function provider(transport: FakeTransport) { return new GitHubActionsCiProvider(new GitHubAdapter(transport, "conveyor"), triggerSet); }
const change = { repository: "owner/repo", changeId: "7", url: "https://github.com/owner/repo/pull/7" };
function check(id: number, name: string, status: string, conclusion: string | null, app = "github-actions") {
  return { id, name, status, conclusion, details_url: `https://ci/${id}`, app: { slug: app }, started_at: null, completed_at: null };
}

ciProviderContract("GitHub Actions", async () => {
  const transport = new FakeTransport(); transport.runs = [check(12, "Cancelled", "completed", "cancelled")];
  const instance = new GitHubActionsCiProvider(new GitHubAdapter(transport, "conveyor"));
  return {
    provider: instance,
    change,
    commit: "commit-1",
    didRerun: () => transport.requests.some((request) => request.path.endsWith("/rerun")),
  };
});

describe("GitHub Actions CiProvider contract", () => {
  test("maps checks neutrally and picks an actual run over a newer skipped run", async () => {
    const transport = new FakeTransport();
    transport.runs = [
      check(5, "Build", "completed", "success"),
      check(9, "Build", "completed", "skipped"),
      check(8, "External", "completed", "failure", "third-party"),
      check(10, "Queued", "queued", null),
    ];
    const runs = await provider(transport).list(change, "commit-1");
    expect(runs.find((run) => run.name === "Build")).toMatchObject({ id: "5", state: "passed", canRerun: false, hasLog: true });
    expect(runs.find((run) => run.name === "External")).toMatchObject({ id: "8", state: "failed", canRerun: false, hasLog: false });
    expect(runs.find((run) => run.name === "Queued")?.state).toBe("queued");
  });
  test("latest comparable attempt wins and unrelated skipped attempts use latest ID", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(3, "Build", "completed", "failure"), check(4, "Build", "completed", "success"), check(2, "Skipped", "completed", "skipped"), check(7, "Skipped", "completed", "skipped")];
    const runs = await provider(transport).list(change, "commit-1");
    expect(runs.find((run) => run.name === "Build")).toMatchObject({ id: "4", state: "passed" });
    expect(runs.find((run) => run.name === "Skipped")?.id).toBe("7");
  });
  test("identifies a failed GitHub Actions job with no runner or executed steps as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { runner_name: null, steps: [] };
    transport.annotations[12] = [{ message: "Account billing stopped this job." }];

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result).toMatchObject({
      name: "Tests",
      state: "failed",
      neverStarted: { annotation: "Account billing stopped this job." },
    });
    expect(transport.requests.map((request) => request.path)).toContain("repos/owner/repo/actions/jobs/12");
    expect(transport.requests.map((request) => request.path)).toContain("repos/owner/repo/check-runs/12/annotations?per_page=100");
  });

  test("identifies a refused job with an empty runner name and runner id 0 as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { status: "completed", conclusion: "failure", runner_id: 0, runner_name: "", steps: [] };
    transport.annotations[12] = [{ message: "The job was not started because recent account payments have failed or your spending limit needs to be increased." }];

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result).toMatchObject({
      state: "failed",
      neverStarted: { annotation: "The job was not started because recent account payments have failed or your spending limit needs to be increased." },
    });
  });

  test("identifies a failed job with an absent runner name and no steps as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { steps: [] };

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result?.neverStarted).toBeDefined();
  });

  test("does not classify a failed job with a runner name and no started steps as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { runner_name: "GitHub Actions 3", steps: [] };

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result?.neverStarted).toBeUndefined();
  });

  test("does not classify an empty-runner-name job with a completed or in-progress step as never started", async () => {
    for (const status of ["completed", "in_progress"]) {
      const transport = new FakeTransport();
      transport.runs = [check(12, "Tests", "completed", "failure")];
      transport.jobs[12] = { runner_name: "", steps: [{ status }] };

      const [result] = await provider(transport).list(change, "commit-1");

      expect(result?.neverStarted).toBeUndefined();
    }
  });

  test("does not classify a failed job with an executed step as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { runner_name: null, steps: [{ status: "completed" }] };

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result?.neverStarted).toBeUndefined();
    expect(transport.requests.some((request) => request.path.includes("/annotations"))).toBe(false);
  });
  test("reruns and reads logs only when the mapped run advertises those capabilities", async () => {
    const transport = new FakeTransport(); transport.runs = [check(12, "Cancelled", "completed", "cancelled")];
    const instance = provider(transport);
    const [run] = await instance.list(change, "commit-1");
    expect(run).toMatchObject({ canRerun: true, hasLog: true, state: "cancelled" });
    await instance.rerun(change, run!.id);
    await expect(instance.log(change, run!.id)).resolves.toBe("build log");
    expect(transport.requests.some((request) => request.path.endsWith("/rerun"))).toBe(true);
    expect(transport.requests.some((request) => request.path.endsWith("/logs"))).toBe(true);
  });
  test("AC-19 reads a complete failed-check log without the line cap that bounds log()", async () => {
    const transport = new FakeTransport(); transport.runs = [check(12, "Failed", "completed", "failure")];
    transport.jobs[12] = { runner_name: "r", steps: [{ status: "completed" }] };
    transport.logText = Array.from({ length: 5000 }, (_, index) => index === 11 ? "FAIL tests/a.test.ts > parses the string" : `line ${index + 1}`).join("\n");
    const instance = provider(transport);
    const [run] = await instance.list(change, "commit-1");
    const full = await instance.fullLog!(change, run!.id);
    expect(full).toBe(transport.logText);
    expect(full.split("\n")).toHaveLength(5000);
    expect((await instance.log(change, run!.id, 20)).split("\n").length).toBeLessThan(100);
  });
  test("a rerun the provider refuses for good is rejected without the raw provider text; a rate limit or server error stays transient", async () => {
    const refusal = (status: number, text: string) => new GitHubTransportError(`GitHub API POST repos/owner/repo/actions/jobs/12/rerun failed: ${text} (HTTP ${status})`, 1, `gh: ${text} (HTTP ${status})`);
    for (const status of [403, 404, 422]) {
      const transport = new FakeTransport();
      transport.rerunFailure = refusal(status, "Resource not accessible by integration token ghp_secret");
      const error = await provider(transport).rerun(change, "12").catch((caught) => caught);
      expect(error).toBeInstanceOf(CiRerunRejectedError);
      const message = (error as Error).message;
      expect(message).toStartWith(`GitHub refused the rerun (HTTP ${status}): `);
      expect(message).not.toContain("ghp_secret");
      expect(message).not.toContain("Resource not accessible");
    }
    // The operator learns what to change, not only a status code.
    const forbidden = new FakeTransport();
    forbidden.rerunFailure = refusal(403, "Resource not accessible by integration");
    expect(((await provider(forbidden).rerun(change, "12").catch((caught) => caught)) as Error).message).toContain("Actions write permission");
    // A rate limit was refused without effect, so the write is known not to have happened.
    for (const failure of [refusal(403, "You have exceeded a secondary rate limit"), refusal(429, "Too Many Requests")]) {
      const transport = new FakeTransport();
      transport.rerunFailure = failure;
      expect(await provider(transport).rerun(change, "12").catch((caught) => caught)).toBeInstanceOf(CiRerunDeferredError);
    }
    // A server error may follow an accepted request: it is surfaced unchanged and never treated as known-unsent.
    const bad = refusal(502, "Bad Gateway");
    const transport = new FakeTransport();
    transport.rerunFailure = bad;
    expect(await provider(transport).rerun(change, "12").catch((caught) => caught)).toBe(bad);
  });
  test("AC-1.2 reports whether a failed check's own workflow run is still open, from the workflow run's status", async () => {
    const withRun = (status: string) => {
      const transport = new FakeTransport();
      transport.runs = [{ ...check(11, "Tests", "completed", "failure"), details_url: "https://github.com/owner/repo/actions/runs/900/job/11" }];
      transport.jobs[11] = { runner_name: "r", steps: [{ status: "completed" }] };
      transport.workflowRuns = [{ id: 900, head_sha: "commit-1", status }];
      return transport;
    };
    for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
      const [run] = await provider(withRun(status)).list(change, "commit-1");
      expect(run).toMatchObject({ name: "Tests", state: "failed", invocationOpen: true });
    }
    const [done] = await provider(withRun("completed")).list(change, "commit-1");
    expect(done).toMatchObject({ state: "failed" });
    expect(done!.invocationOpen).toBeFalsy();
    // Another app's job and a job without a workflow run link are never open and need no workflow-run read.
    const other = new FakeTransport();
    other.runs = [{ ...check(8, "External", "completed", "failure", "third-party"), details_url: "https://github.com/owner/repo/actions/runs/900/job/8" }, check(12, "Plain", "completed", "failure")];
    other.jobs[12] = { runner_name: "r", steps: [{ status: "completed" }] };
    other.workflowRuns = [{ id: 900, head_sha: "commit-1", status: "in_progress" }];
    const listed = await provider(other).list(change, "commit-1");
    expect(listed.some((run) => run.invocationOpen)).toBe(false);
    expect(other.requests.some((request) => request.path.includes("/actions/runs"))).toBe(false);
  });
  test("AC-9.1 AC-10.1 over the real read cache, a workflow_run completed delivery turns an open failed check into a reported failure", async () => {
    const transport = new FakeTransport();
    transport.runs = [{ ...check(11, "Tests", "completed", "failure"), details_url: "https://github.com/owner/repo/actions/runs/900/job/11" }];
    transport.jobs[11] = { runner_name: "r", steps: [{ status: "completed" }] };
    transport.workflowRuns = [{ id: 900, head_sha: "commit-1", status: "in_progress" }];
    const cache = new GitHubReadCache(transport);
    const real = new GitHubActionsCiProvider(new GitHubAdapter(cache, "conveyor"), triggerSet);
    const [open] = await real.list(change, "commit-1");
    expect(open).toMatchObject({ name: "Tests", state: "failed", invocationOpen: true });

    const memory = createCiGateMemory();
    const options = parseCiGateOptions({ settleSeconds: 60, pollSeconds: 30, timeoutMinutes: 60 });
    const evaluate = (now: number) => evaluateCiGate({ change, headSha: "commit-1", issueKey: "issue-1", options, provider: real, memory, now });
    const waiting = await evaluate(1_000_000).catch((caught) => caught);
    expect(waiting).toBeInstanceOf(ExternalWaitError);
    expect((waiting as Error).message).toContain("Waiting for CI");

    transport.workflowRuns = [{ id: 900, head_sha: "commit-1", status: "completed" }];
    cache.applyDelivery("workflow_run", { repository: { full_name: "owner/repo" }, action: "completed", workflow_run: { id: 900, head_sha: "commit-1", status: "completed", conclusion: "failure" } });
    const [done] = await real.list(change, "commit-1");
    expect(done).toMatchObject({ name: "Tests", state: "failed" });
    expect(done!.invocationOpen).toBeFalsy();
    const outcome = await evaluate(1_030_000);
    expect(outcome.status).toBe("changes-requested");
    expect(JSON.stringify(outcome)).toContain("Tests");
    expect(transport.requests.some((request) => request.path.endsWith("/rerun"))).toBe(false);
  });
  const checkGets = (transport: FakeTransport) => transport.requests.filter((request) => request.method === "GET" && request.path.endsWith("check-runs?per_page=100")).length;
  test("AC-1.1 in a polled repository, a listing read right after the trigger label is read again until the gate check is in it", async () => {
    const transport = new FakeTransport();
    transport.workflows = new Set(["full-suite.yml"]);
    transport.runs = [check(1, "Full", "completed", "skipped"), check(2, "Quick", "completed", "success")];
    const real = new GitHubActionsCiProvider(new GitHubAdapter(new GitHubReadCache(transport), "conveyor"), triggerSet);
    const memory = createCiGateMemory();
    const options = parseCiGateOptions({ settleSeconds: 1, pollSeconds: 60, timeoutMinutes: 180 });
    const evaluate = (now: number) => evaluateCiGate({ change, headSha: "commit-1", issueKey: "issue-1", options, provider: real, memory, now });
    const counts: number[] = [];
    for (const now of [0, 60_000]) {
      const waiting = await evaluate(now).catch((caught) => caught);
      expect(waiting).toBeInstanceOf(ExternalWaitError);
      expect((waiting as Error).message).toContain("Full to start");
      counts.push(checkGets(transport));
    }
    expect(transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"))).toHaveLength(1);
    transport.runs = [...transport.runs, check(3, "Full", "completed", "success")];
    const outcome = await evaluate(120_000);
    expect(outcome).toMatchObject({ outcome: "success", status: "done" });
    expect(counts[1]).toBeGreaterThan(counts[0]!);
    expect(checkGets(transport)).toBeGreaterThan(counts[1]!);
  });
  test("AC-2.1 after a rerun, a listing still showing the earlier run is read again until the rerun's run has completed", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(5, "Tests", "completed", "cancelled")];
    const real = new GitHubActionsCiProvider(new GitHubAdapter(new GitHubReadCache(transport), "conveyor"), triggerSet);
    await real.list(change, "commit-1");
    await real.rerun(change, "5");
    const before = checkGets(transport);
    for (const expected of [1, 2]) {
      expect(await real.list(change, "commit-1")).toMatchObject([{ name: "Tests", state: "cancelled" }]);
      expect(checkGets(transport)).toBe(before + expected);
    }
    transport.runs = [check(5, "Tests", "completed", "cancelled"), check(6, "Tests", "in_progress", null)];
    expect(await real.list(change, "commit-1")).toMatchObject([{ name: "Tests", state: "running" }]);
    // A running listing is used for the running-checks lifetime (15 minutes); then GitHub is read again.
    setSystemTime(new Date(Date.now() + 15 * 60_000));
    try {
      transport.runs = [check(5, "Tests", "completed", "cancelled"), check(6, "Tests", "completed", "success")];
      expect(await real.list(change, "commit-1")).toMatchObject([{ name: "Tests", state: "passed" }]);
      const settled = checkGets(transport);
      expect(await real.list(change, "commit-1")).toMatchObject([{ name: "Tests", state: "passed" }]);
      expect(checkGets(transport)).toBe(settled);
    } finally {
      setSystemTime();
    }
  });
  test("AC-2.1 a read of another head's finished listing does not make the rerun head's old run count as finished", async () => {
    const transport = new FakeTransport();
    const real = new GitHubActionsCiProvider(new GitHubAdapter(new GitHubReadCache(transport), "conveyor"), triggerSet);
    transport.runs = [check(9, "Other", "completed", "success")];
    await real.list(change, "commit-2");
    transport.runs = [check(5, "Tests", "completed", "cancelled")];
    await real.list(change, "commit-1");
    await real.rerun(change, "5");
    await real.list(change, "commit-1");
    transport.runs = [check(9, "Other", "completed", "success")];
    // The rerun dropped every listing; the first read stores it, the second is a held finished listing.
    await real.list(change, "commit-2");
    await real.list(change, "commit-2");
    transport.runs = [check(5, "Tests", "completed", "cancelled")];
    const before = checkGets(transport);
    await real.list(change, "commit-1");
    expect(checkGets(transport)).toBe(before + 1);
  });
  test("AC-4.1 with a managed webhook, a head whose awaited checks all completed costs one check-run request", async () => {
    const transport = new FakeTransport();
    transport.workflows = new Set(["full-suite.yml"]);
    transport.runs = [check(2, "Quick", "completed", "success"), check(3, "Full", "completed", "success")];
    const cache = new GitHubReadCache(transport);
    cache.useDeliveries(() => true);
    const real = new GitHubActionsCiProvider(new GitHubAdapter(cache, "conveyor"), triggerSet);
    const memory = createCiGateMemory();
    const options = parseCiGateOptions({ settleSeconds: 1, pollSeconds: 60, timeoutMinutes: 180 });
    const evaluate = (now: number) => evaluateCiGate({ change, headSha: "commit-1", issueKey: "issue-1", options, provider: real, memory, now });
    try {
      setSystemTime(new Date("2027-01-01T00:00:00Z"));
      expect(await evaluate(0).catch((caught) => caught)).toBeInstanceOf(ExternalWaitError);
      expect(await evaluate(60_000)).toMatchObject({ outcome: "success" });
      setSystemTime(new Date("2027-01-01T02:00:00Z"));
      expect(await evaluate(3_600_000)).toMatchObject({ outcome: "success" });
    } finally {
      setSystemTime();
    }
    expect(checkGets(transport)).toBe(1);
    expect(transport.requests.some((request) => request.method === "POST")).toBe(false);
  });
  test("AC-9.1 a 403 saying the workflow run is still going is a deferred refusal, not a missing permission", async () => {
    const refusal = (status: number, text: string) => new GitHubTransportError(`GitHub API POST repos/owner/repo/actions/jobs/12/rerun failed: ${text} (HTTP ${status})`, 1, `gh: ${text} (HTTP ${status})`);
    for (const text of ["The workflow run containing this job is already running", "Workflow run is still in progress", "The workflow run is still in progress token ghp_secret"]) {
      const transport = new FakeTransport();
      transport.rerunFailure = refusal(403, text);
      const error = await provider(transport).rerun(change, "12").catch((caught) => caught);
      expect(error).toBeInstanceOf(CiRerunDeferredError);
      expect(error).not.toBeInstanceOf(CiRerunRejectedError);
      expect((error as Error).message).not.toMatch(/Actions write permission|grant/i);
      expect((error as Error).message).not.toContain("ghp_secret");
    }
  });
  test("AC-10.1 any other 403 stays a permanent rejection naming the Actions write permission", async () => {
    const refusal = (status: number, text: string) => new GitHubTransportError(`GitHub API POST repos/owner/repo/actions/jobs/12/rerun failed: ${text} (HTTP ${status})`, 1, `gh: ${text} (HTTP ${status})`);
    for (const text of ["Resource not accessible by integration", "Must have admin rights to Repository", ""]) {
      const transport = new FakeTransport();
      transport.rerunFailure = refusal(403, text);
      const error = await provider(transport).rerun(change, "12").catch((caught) => caught);
      expect(error).toBeInstanceOf(CiRerunRejectedError);
      expect((error as Error).message).toStartWith("GitHub refused the rerun (HTTP 403): ");
      expect((error as Error).message).toContain("Actions write permission");
    }
  });
  test("lists the workflow run a check belongs to, so a rerun can be told from an unrelated run, without reading its job", async () => {
    const transport = new FakeTransport(); transport.runs = [{ ...check(12, "Tests", "completed", "success"), details_url: "https://github.com/owner/repo/actions/runs/900/job/12" }];
    expect((await provider(transport).list(change, "commit-1"))[0]).toMatchObject({ group: "900" });
    expect(transport.requests.some((request) => request.path.includes("/actions/jobs/"))).toBe(false);
  });
  test("a definite authentication rejection is permanent with an actionable reason; a 5xx that mentions a rate limit stays ambiguous", async () => {
    const refusal = (status: number, text: string) => new GitHubTransportError(`GitHub API POST repos/owner/repo/actions/jobs/12/rerun failed: ${text} (HTTP ${status})`, 1, `gh: ${text} (HTTP ${status})`);
    const unauthorized = new FakeTransport();
    unauthorized.rerunFailure = refusal(401, "Bad credentials ghp_secret");
    const rejected = await provider(unauthorized).rerun(change, "12").catch((caught) => caught) as Error;
    expect(rejected).toBeInstanceOf(CiRerunRejectedError);
    expect(rejected.message).toStartWith("GitHub refused the rerun (HTTP 401): ");
    expect(rejected.message).toContain("renew the token");
    expect(rejected.message).not.toContain("ghp_secret");
    // An ambiguous response to a write is never treated as known-unsent, whatever its body says.
    const gateway = refusal(502, "upstream rate limit exceeded, too many requests");
    const transport = new FakeTransport();
    transport.rerunFailure = gateway;
    expect(await provider(transport).rerun(change, "12").catch((caught) => caught)).toBe(gateway);
  });
  test("overlapping workflow invocations: list keeps one run per name, invocations returns the requested workflow's own newest result, even a skipped one", async () => {
    const at = (id: number, workflow: number, status: string, conclusion: string | null) =>
      ({ ...check(id, "Tests", status, conclusion), details_url: `https://github.com/owner/repo/actions/runs/${workflow}/job/${id}` });
    const transport = new FakeTransport();
    transport.runs = [at(11, 900, "completed", "failure"), at(12, 900, "completed", "success"), at(20, 901, "completed", "success")];
    transport.jobs = { 11: { runner_name: "r", steps: [{ status: "completed" }] } };
    const instance = provider(transport);
    expect((await instance.list(change, "commit-1")).map((run) => run.id)).toEqual(["20"]);
    expect(await instance.invocations(change, "commit-1", [{ name: "Tests", group: "900" }])).toMatchObject([{ id: "12", state: "passed", group: "900" }]);
    transport.runs = [at(11, 900, "completed", "failure"), at(12, 900, "completed", "skipped")];
    expect((await instance.list(change, "commit-1")).map((run) => run.id)).toEqual(["11"]);
    expect(await instance.invocations(change, "commit-1", [{ name: "Tests", group: "900" }])).toMatchObject([{ id: "12", state: "skipped" }]);
    expect(await instance.invocations(change, "commit-1", [{ name: "Tests", group: "999" }])).toEqual([]);
  });
  test("a rerun whose response is lost is sent once even though the original job still reports completed", async () => {
    // GitHub accepted the POST (the original job stays completed) but the response never arrived.
    const posts: string[] = [];
    const inner: GitHubTransport = {
      async request<T>(request: GitHubTransportRequest): Promise<T> {
        if (request.method === "POST") { posts.push(request.path); throw new GitHubTransportError("GitHub API POST failed: Bad Gateway (HTTP 502)", 1, "gh: Bad Gateway (HTTP 502)"); }
        return { status: "completed" } as T;
      },
    };
    const retrying = new RetryingGitHubTransport(inner, { backoffMs: [1, 1], sleep: async () => {} });
    const error = await new GitHubActionsCiProvider(new GitHubAdapter(retrying, "conveyor")).rerun(change, "12").catch((caught) => caught);
    expect(error).toBeInstanceOf(GitHubTransportError);
    expect(posts).toHaveLength(1);
  });
  test("records the change as the owner of the check runs and job log it reads, so retention can attribute them", async () => {
    const transport = new FakeTransport(); transport.runs = [check(12, "Cancelled", "completed", "cancelled")];
    const instance = provider(transport);
    const [run] = await instance.list(change, "commit-1");
    await instance.log(change, run!.id);
    const owned = (suffix: string) => transport.requests.find((request) => request.path.includes(suffix) && (suffix === "/logs" ? request.path.endsWith(suffix) : true));
    expect(owned("/check-runs?")?.owners).toEqual([`change:${change.changeId}`]);
    expect(owned("/logs")?.owners).toEqual([`change:${change.changeId}`]);
  });
  test("reads only matching reports from the current check's completed workflow run at the requested head", async () => {
    const transport = new FakeTransport();
    transport.jobs[101] = { run_id: 1 };
    transport.workflowRuns = [
      { id: 1, head_sha: "commit-1", status: "completed" },
      { id: 2, head_sha: "other-commit", status: "completed" },
      { id: 3, head_sha: "commit-1", status: "in_progress" },
      { id: 4, head_sha: "commit-1", status: "completed" },
    ];
    transport.artifacts[1] = [
      { id: 11, name: "junit", expired: false },
      { id: 12, name: "other", expired: false },
    ];
    transport.archives[11] = storedZip("reports/results.xml", "<testsuite><testcase name=\"passes\"/></testsuite>");
    transport.artifacts[4] = [{ id: 41, name: "junit", expired: false }];

    await expect(provider(transport).reports(change, "commit-1", [{ id: "101", name: "Check", state: "passed", url: null, canRerun: false, hasLog: true }], { artifact: "junit", path: "reports/*.xml" })).resolves.toEqual([
      { runId: "1", artifactId: "11", path: "reports/results.xml", content: "<testsuite><testcase name=\"passes\"/></testsuite>" },
    ]);
    expect(transport.requests.map((request) => request.path)).toContain("repos/owner/repo/actions/runs?head_sha=commit-1&per_page=100");
    expect(transport.requests.some((request) => request.path.includes("/runs/2/artifacts") || request.path.includes("/runs/3/artifacts") || request.path.includes("/runs/4/artifacts"))).toBe(false);
    expect(transport.requests.some((request) => request.path.includes("/artifacts/12/zip"))).toBe(false);
  });
  test("starts only present workflows, honors replacement, and does not restart running jobs", async () => {
    const transport = new FakeTransport();
    transport.workflows = new Set(["web-e2e.yml", "android-e2e.yml", "full-suite.yml"]);
    transport.runs = [check(1, "Web", "in_progress", null)];
    const instance = provider(transport);
    expect(await instance.start(change, "commit-1", 60_000, 0)).toEqual(["Full"]);
    expect(transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"))).toHaveLength(1);
    expect(transport.requests.find((request) => request.method === "POST" && request.path.endsWith("/labels"))?.body).toEqual({ labels: ["run-full-suite"] });
  });
  test("startCheck starts one configured trigger and refuses unnamed or already-run checks", async () => {
    const transport = new FakeTransport();
    transport.workflows = new Set(["web-e2e.yml"]);
    const instance = provider(transport);
    const labels = () => transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"));
    await instance.startCheck(change, "commit-1", "Web");
    expect(labels()).toHaveLength(1);
    expect(labels()[0]!.body).toEqual({ labels: ["run-web-e2e"] });

    await expect(instance.startCheck(change, "commit-1", "unknown")).rejects.toThrow(/no configured trigger/);
    transport.runs = [check(1, "Web", "in_progress", null)];
    await expect(instance.startCheck(change, "commit-1", "Web")).rejects.toThrow(/already ran or is running/);
    transport.workflows = new Set();
    await expect(instance.startCheck(change, "commit-1", "Web")).rejects.toThrow(/not present/);
    await expect(instance.startCheck(change, "commit-1", "Web")).rejects.toBeInstanceOf(CiStartRefusedError);
    expect(labels()).toHaveLength(1);
  });
  test("starts both platform workflows when the replacing workflow is absent", async () => {
    const transport = new FakeTransport();
    transport.workflows = new Set(["web-e2e.yml", "android-e2e.yml"]);
    const instance = provider(transport);
    expect(await instance.start(change, "commit-1", 60_000, 0)).toEqual(["Web", "Android"]);
    const labels = transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"));
    expect(labels.map((request) => (request.body as { labels: string[] }).labels[0])).toEqual(["run-web-e2e", "run-android-e2e"]);
  });
  test("retriggering a skipped configured run is bounded by the retry window", async () => {
    const transport = new FakeTransport(); transport.workflows.add("web-e2e.yml");
    transport.runs = [check(2, "Web", "completed", "skipped")];
    const instance = provider(transport);
    expect(await instance.start(change, "commit-1", 10_000, 0)).toEqual(["Web"]);
    expect(await instance.start(change, "commit-1", 10_000, 1_000)).toEqual(["Web"]);
    expect(transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"))).toHaveLength(1);
  });
});

describe("GitHub Actions CI definitions", () => {
  const b64 = (text: string) => ({ encoding: "base64", content: Buffer.from(text).toString("base64") });
  class WorkflowTransport implements GitHubTransport {
    readonly requests: GitHubTransportRequest[] = [];
    files: Record<string, string> | Error = {};
    async request<T>(request: GitHubTransportRequest): Promise<T> {
      this.requests.push(request);
      const match = /\/contents\/\.github\/workflows(?:\/([^?]+))?\?ref=(.+)$/.exec(request.path);
      if (!match) throw new Error(`unexpected transport path: ${request.path}`);
      if (this.files instanceof Error) throw this.files;
      if (!match[1]) return Object.keys(this.files).map((name) => ({ name, type: "file" })) as T;
      const text = this.files[decodeURIComponent(match[1])];
      if (text === undefined) throw new GitHubTransportError("404 Not Found", 1, "404 Not Found");
      return b64(text) as T;
    }
  }
  const make = (transport: WorkflowTransport, triggers = triggerSet) => new GitHubActionsCiProvider(new GitHubAdapter(transport, "conveyor"), triggers);

  test("a workflow triggered by pull_request, push or pull_request_target (string, list or map) is applicable", async () => {
    for (const on of ["on: pull_request", "on: [push, workflow_dispatch]", "on:\n  pull_request_target:\n    branches: [main]", "on:\n  push:\n    branches: [main]"]) {
      const transport = new WorkflowTransport();
      transport.files = { "ci.yml": `name: CI\n${on}\njobs: {}\n` };
      const result = await make(transport, []).definitions(change, "sha1");
      expect(result).toMatchObject({ defined: true, provable: true });
      expect(result.summary).toContain("ci.yml");
      expect(transport.requests[0]?.path).toBe("repos/owner/repo/contents/.github/workflows?ref=sha1");
    }
  });
  test("workflows that never run for a change are not a definition", async () => {
    const transport = new WorkflowTransport();
    transport.files = { "nightly.yml": "on:\n  schedule:\n    - cron: '0 0 * * *'\njobs: {}\n", "notes.txt": "x", "bad.yml": ": : :\n\t-" };
    const result = await make(transport, []).definitions(change, "sha1");
    expect(result).toMatchObject({ defined: false, provable: true });
  });
  test("a configured trigger whose workflow is present counts as a definition", async () => {
    const transport = new WorkflowTransport();
    transport.files = { "web-e2e.yml": "on: workflow_dispatch\njobs: {}\n" };
    const result = await make(transport).definitions(change, "sha1");
    expect(result).toMatchObject({ defined: true, provable: true });
    expect(result.summary).toContain("run-web-e2e");
  });
  test("a missing workflows directory is provably undefined; other errors are not provable", async () => {
    const missing = new WorkflowTransport();
    missing.files = new GitHubTransportError("404 Not Found", 1, "404 Not Found");
    expect(await make(missing, []).definitions(change, "sha1")).toMatchObject({ defined: false, provable: true });
    const broken = new WorkflowTransport();
    broken.files = new Error("HTTP 502");
    expect(await make(broken, []).definitions(change, "sha1")).toMatchObject({ defined: false, provable: false });
  });
  test("a provable answer is cached per commit; an unprovable one is retried", async () => {
    const transport = new WorkflowTransport();
    transport.files = { "ci.yml": "on: push\njobs: {}\n" };
    const instance = make(transport, []);
    await instance.definitions(change, "sha1");
    const first = transport.requests.length;
    await instance.definitions(change, "sha1");
    expect(transport.requests).toHaveLength(first);
    await instance.definitions(change, "sha2");
    expect(transport.requests.length).toBeGreaterThan(first);
  });
});

function deflatedZip(path: string, content: Uint8Array): Uint8Array {
  const name = new TextEncoder().encode(path);
  const data = deflateRawSync(content);
  const bytes: number[] = [];
  const u16 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff);
  const u32 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
  u32(0x04034b50); u16(20); u16(0); u16(8); u16(0); u16(0); u32(0); u32(data.length); u32(content.length); u16(name.length); u16(0);
  for (const part of [name, data]) for (const byte of part) bytes.push(byte);
  const centralStart = bytes.length;
  u32(0x02014b50); u16(20); u16(20); u16(0); u16(8); u16(0); u16(0); u32(0); u32(data.length); u32(content.length); u16(name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(0);
  bytes.push(...name);
  const centralSize = bytes.length - centralStart;
  u32(0x06054b50); u16(0); u16(0); u16(1); u16(1); u32(centralSize); u32(centralStart); u16(0);
  return new Uint8Array(bytes);
}

const quality = { artifact: "quality-report", path: "quality-report.json" };
const validReport = JSON.stringify({ version: 1, checks: [{ id: "lint", title: "Lint", status: "fail", summary: "1 problem", violations: [{ file: "src/a.ts", message: "bad" }] }, { id: "a-1", title: "T", status: "pass", summary: "ok", violations: [] }] });
const hasLog = (id: string) => ({ id, name: "Check", state: "passed" as const, url: null, canRerun: false, hasLog: true });
const encoder = new TextEncoder();

function completed(transport: FakeTransport, runId = 1) {
  transport.jobs[101] = { run_id: runId };
  transport.workflowRuns = [{ id: runId, head_sha: "commit-1", status: "completed" }];
}

describe("GitHub Actions report attempt provenance", () => {
  const junit = { artifact: "junit", path: "r.xml" };
  const rerunRun = (startedAt: string) => ({ id: "101", name: "Check", state: "failed" as const, url: null, canRerun: true, hasLog: true, startedAt });

  test("an artifact left by an earlier attempt is marked stale; one made after the rerun's jobs started is not", async () => {
    const transport = new FakeTransport();
    transport.jobs[101] = { run_id: 1, run_attempt: 2 };
    transport.workflowRuns = [{ id: 1, head_sha: "commit-1", status: "completed", run_attempt: 2 }];
    transport.artifacts[1] = [
      { id: 11, name: "junit", expired: false, created_at: "2026-01-01T10:00:00Z" },
      { id: 12, name: "junit", expired: false, created_at: "2026-01-01T12:05:00Z" },
    ];
    transport.archives[11] = storedZip("r.xml", "<testsuite><testcase name=\"old\"/></testsuite>");
    transport.archives[12] = storedZip("r.xml", "<testsuite><testcase name=\"new\"/></testsuite>");
    const reports = await provider(transport).reports(change, "commit-1", [rerunRun("2026-01-01T12:00:00Z")], junit);
    expect(reports.map((report) => [report.artifactId, report.attempt, report.stale ?? false])).toEqual([["11", "2", true], ["12", "2", false]]);
  });

  test("a rerun of one failed job leaves its successful sibling from the first attempt: the sibling's start does not date the rerun", async () => {
    const transport = new FakeTransport();
    transport.jobs[101] = { run_id: 1, run_attempt: 2 };
    transport.jobs[102] = { run_id: 1, run_attempt: 1 };
    transport.workflowRuns = [{ id: 1, head_sha: "commit-1", status: "completed", run_attempt: 2 }];
    transport.artifacts[1] = [{ id: 11, name: "junit", expired: false, created_at: "2026-01-01T10:30:00Z" }];
    transport.archives[11] = storedZip("r.xml", "<testsuite><testcase name=\"first attempt\"/></testsuite>");
    const sibling = { id: "102", name: "Lint", state: "passed" as const, url: null, canRerun: true, hasLog: true, startedAt: "2026-01-01T10:00:00Z" };
    const reports = await provider(transport).reports(change, "commit-1", [sibling, rerunRun("2026-01-01T12:00:00Z")], junit);
    expect(reports.map((report) => [report.artifactId, report.stale ?? false])).toEqual([["11", true]]);
    // A job whose own attempt the provider does not say dates nothing: the artifact cannot be attributed.
    transport.jobs[101] = { run_id: 1 };
    const unattributed = await provider(transport).reports(change, "commit-1", [rerunRun("2026-01-01T12:00:00Z")], junit);
    expect(unattributed.map((report) => report.stale ?? false)).toEqual([true]);
  });
});

describe("GitHub Actions quality report evidence", () => {
  test("returns only the locator-matching entry, stored or deflated, and never downloads other artifacts", async () => {
    for (const zip of [storedZip, (path: string, content: string) => deflatedZip(path, encoder.encode(content))]) {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }, { id: 12, name: "other", expired: false }];
      transport.archives[11] = zip("quality-report.json", validReport);
      expect(await provider(transport).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([
        { runId: "1", artifactId: "11", path: "quality-report.json", content: validReport },
      ]);
      expect(transport.requests.some((request) => request.path.includes("/artifacts/12/zip"))).toBe(false);
    }
    const transport = new FakeTransport();
    completed(transport);
    transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
    transport.archives[11] = storedZip("other.json", validReport);
    expect(await provider(transport).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([]);
  });

  test("excludes artifacts of an older head, of unfinished runs, expired artifacts and unreferenced runs", async () => {
    const stale = new FakeTransport();
    stale.jobs[101] = { run_id: 2 };
    stale.workflowRuns = [{ id: 2, head_sha: "old-commit", status: "completed" }, { id: 1, head_sha: "commit-1", status: "completed" }];
    stale.artifacts[2] = [{ id: 21, name: "quality-report", expired: false }];
    stale.archives[21] = storedZip("quality-report.json", validReport);
    expect(await provider(stale).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([]);
    expect(stale.requests.some((request) => request.path.includes("/runs/2/artifacts") || request.path.includes("/artifacts/21/zip"))).toBe(false);

    const running = new FakeTransport();
    running.jobs[101] = { run_id: 3 };
    running.jobs[102] = { run_id: 5 };
    running.workflowRuns = [{ id: 3, head_sha: "commit-1", status: "in_progress" }, { id: 5, head_sha: "commit-1", status: "queued" }];
    for (const [run, artifact] of [[3, 31], [5, 51]] as const) {
      running.artifacts[run] = [{ id: artifact, name: "quality-report", expired: false }];
      running.archives[artifact] = storedZip("quality-report.json", validReport);
    }
    expect(await provider(running).reports(change, "commit-1", [hasLog("101"), hasLog("102")], quality)).toEqual([]);
    expect(running.requests.some((request) => request.path.includes("/artifacts"))).toBe(false);

    const expired = new FakeTransport();
    completed(expired);
    expired.workflowRuns = [{ id: 1, head_sha: "commit-1", status: "completed" }, { id: 4, head_sha: "commit-1", status: "completed" }];
    expired.artifacts[1] = [{ id: 11, name: "quality-report", expired: true }];
    expired.archives[11] = storedZip("quality-report.json", validReport);
    expired.artifacts[4] = [{ id: 41, name: "quality-report", expired: false }];
    expired.archives[41] = storedZip("quality-report.json", validReport);
    expect(await provider(expired).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([]);
    expect(expired.requests.some((request) => request.path.includes("/artifacts/11/zip") || request.path.includes("/runs/4/artifacts") || request.path.includes("/artifacts/41/zip"))).toBe(false);
  });

  test("distinguishes none, one valid, multiple and unusable reports", async () => {
    const read = (setup: (transport: FakeTransport) => void) => {
      const transport = new FakeTransport();
      completed(transport);
      setup(transport);
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality);
    };
    expect((await read(() => {})).kind).toBe("none");
    const valid = await read((t) => { t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }]; t.archives[11] = storedZip("quality-report.json", validReport); });
    expect(valid.kind).toBe("valid");
    if (valid.kind === "valid") expect(valid.report.checks.map((entry) => entry.id)).toEqual(["lint", "a-1"]);
    const twoArtifacts = await read((t) => {
      t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }, { id: 12, name: "quality-report", expired: false }];
      t.archives[11] = storedZip("quality-report.json", validReport);
      t.archives[12] = storedZip("quality-report.json", validReport);
    });
    expect(twoArtifacts).toEqual({ kind: "multiple", count: 2, paths: ["quality-report.json", "quality-report.json"] });
    const globbed = await (async () => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = storedZip("quality-report.json", validReport);
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], { artifact: "quality-report", path: "*.json" });
    })();
    expect(globbed.kind).toBe("valid");
    const invalid = await read((t) => { t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }]; t.archives[11] = storedZip("quality-report.json", "not json"); });
    expect(invalid).toMatchObject({ kind: "unusable", reason: expect.stringContaining("quality-report.json") });
    const notZip = await read((t) => { t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }]; t.archives[11] = new Uint8Array([1, 2, 3]); });
    expect(notZip).toMatchObject({ kind: "unusable", reason: expect.stringContaining("not a readable ZIP archive") });
  });

  test("an unusable reason never echoes the document", async () => {
    const marker = "SECRET-MARKER-123";
    const documents: Array<[string, string]> = [
      [JSON.stringify({ version: 1, checks: [], extra: marker }), 'unrecognized key "extra"'],
      [JSON.stringify({ version: 1, checks: [{ id: "lint", title: marker, status: "x", summary: "", violations: [] }] }), "checks[0].status"],
      [JSON.stringify({ version: marker, checks: [] }), "version"],
      [`${marker} not json`, "the report is not valid JSON"],
    ];
    for (const [document, rule] of documents) {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = storedZip("quality-report.json", document);
      const evidence = await readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality);
      expect(evidence.kind).toBe("unusable");
      if (evidence.kind === "unusable") {
        expect(evidence.reason).not.toContain("SECRET");
        expect(evidence.reason).toContain("quality-report.json");
        expect(evidence.reason).toContain(rule);
      }
    }
  });

  test("a provider outage throws InfrastructureError instead of none or unusable", async () => {
    const download = new FakeTransport();
    completed(download);
    download.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
    const failing = new GitHubActionsCiProvider(new GitHubAdapter({ request: async (request) => {
      if (request.path.endsWith("/zip")) throw new GitHubTransportError("500 boom", 1, "500 boom");
      return download.request(request);
    } }, "conveyor"), triggerSet);
    await expect(readQualityEvidence(failing, change, "commit-1", [hasLog("101")], quality)).rejects.toBeInstanceOf(InfrastructureError);
    const listing = new FakeTransport();
    listing.jobs[101] = { run_id: 1 };
    const failingList = new GitHubActionsCiProvider(new GitHubAdapter({ request: async (request) => {
      if (request.path.includes("head_sha=")) throw new Error("outage");
      return listing.request(request);
    } }, "conveyor"), triggerSet);
    await expect(readQualityEvidence(failingList, change, "commit-1", [hasLog("101")], quality)).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("the byte limit is measured on decoded bytes and bounds inflation", async () => {
    const read = (archive: Uint8Array, locator = quality) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: locator.artifact, expired: false }];
      transport.archives[11] = archive;
      return { transport, evidence: readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], locator) };
    };
    const atLimit = validReport + " ".repeat(QUALITY_REPORT_MAX_BYTES - encoder.encode(validReport).length);
    expect(encoder.encode(atLimit).length).toBe(QUALITY_REPORT_MAX_BYTES);
    expect((await read(storedZip("quality-report.json", atLimit)).evidence).kind).toBe("valid");
    expect((await read(deflatedZip("quality-report.json", encoder.encode(atLimit))).evidence).kind).toBe("valid");
    const over = `{"version":1,"x":"SECRET-MARKER${"a".repeat(QUALITY_REPORT_MAX_BYTES)}"}`;
    const stored = await read(storedZip("quality-report.json", over)).evidence;
    expect(stored.kind).toBe("unusable");
    const storedReason = stored.kind === "unusable" ? stored.reason : "";
    expect(storedReason).toContain(`artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`);
    expect(storedReason).not.toContain("SECRET");
    const oneOver = validReport + " ".repeat(QUALITY_REPORT_MAX_BYTES + 1 - encoder.encode(validReport).length);
    expect((await read(storedZip("quality-report.json", oneOver)).evidence)).toMatchObject({ kind: "unusable", reason: expect.stringContaining(`artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`) });
    // multi-byte: fewer characters than the limit, more bytes
    const multibyte = "é".repeat(QUALITY_REPORT_MAX_BYTES / 2 + 1);
    expect(multibyte.length).toBeLessThan(QUALITY_REPORT_MAX_BYTES);
    expect((await read(storedZip("quality-report.json", multibyte)).evidence)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("byte limit") });
    const multibyteValid = validReport.replace('"bad"', `"${"é".repeat(QUALITY_REPORT_MAX_BYTES / 2)}"`);
    expect(multibyteValid.length).toBeLessThan(QUALITY_REPORT_MAX_BYTES);
    expect(encoder.encode(multibyteValid).length).toBeGreaterThan(QUALITY_REPORT_MAX_BYTES);
    expect((await read(storedZip("quality-report.json", multibyteValid)).evidence)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("byte limit") });
    // zip bomb: tiny compressed, huge inflated
    const bomb = deflatedZip("quality-report.json", new Uint8Array(QUALITY_REPORT_MAX_BYTES * 100).fill(97));
    expect(await read(bomb).evidence).toMatchObject({ kind: "unusable", reason: expect.stringContaining(String(QUALITY_REPORT_MAX_BYTES)) });
    // JUnit is not tightened by the quality limit
    const junit = { artifact: "junit", path: "reports/*.xml" };
    const xml = `<testsuite><!--${"x".repeat(QUALITY_REPORT_MAX_BYTES + 1_024)}--><testcase name="passes"/></testsuite>`;
    for (const archive of [storedZip("reports/results.xml", xml), deflatedZip("reports/results.xml", encoder.encode(xml))]) {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "junit", expired: false }];
      transport.archives[11] = archive;
      expect(await provider(transport).reports(change, "commit-1", [hasLog("101")], junit)).toEqual([{ runId: "1", artifactId: "11", path: "reports/results.xml", content: xml }]);
    }
  });

  test("the inflate cap, not only the declared size, stops a stream with an in-range declared length", async () => {
    const content = new Uint8Array(QUALITY_REPORT_MAX_BYTES * 100).fill(97);
    const limit = `artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`;
    const lying = buildZip([{ path: "quality-report.json", data: deflateRawSync(content), method: 8, declared: 1_000 }]);
    const honest = buildZip([{ path: "quality-report.json", data: deflateRawSync(content), method: 8, declared: content.length }]);
    const run = (archive: Uint8Array, artifact: string, path: string, maxBytes?: number) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: artifact, expired: false }];
      transport.archives[11] = archive;
      return provider(transport).reports(change, "commit-1", [hasLog("101")], { artifact, path }, maxBytes === undefined ? {} : { maxBytes });
    };
    expect(await run(lying, "quality-report", "quality-report.json", QUALITY_REPORT_MAX_BYTES)).toEqual([{ runId: "1", artifactId: "11", path: "quality-report.json", content: "", error: limit }]);
    expect(await run(honest, "quality-report", "quality-report.json", QUALITY_REPORT_MAX_BYTES)).toEqual([{ runId: "1", artifactId: "11", path: "quality-report.json", content: "", error: limit }]);
    for (const archive of [lying, honest]) {
      const unlimited = await run(archive, "junit", "quality-report.json");
      expect(unlimited).toHaveLength(1);
      expect(unlimited[0]!.content.length).toBe(content.length);
      expect(unlimited[0]!.error).toBeUndefined();
    }
  });

  test("a corrupt-tailed stream is stopped by the inflate cap in a quality read, and fails unlimited", async () => {
    const compressed = deflateRawSync(new Uint8Array(QUALITY_REPORT_MAX_BYTES * 100).fill(97));
    const corrupt = compressed.slice();
    corrupt.fill(0xff, Math.floor(corrupt.length / 2));
    const archive = buildZip([{ path: "quality-report.json", data: corrupt, method: 8, declared: 1_000 }]);
    const run = (artifact: string, options: { maxBytes?: number }) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: artifact, expired: false }];
      transport.archives[11] = archive;
      return provider(transport).reports(change, "commit-1", [hasLog("101")], { artifact, path: "quality-report.json" }, options);
    };
    const limited = await run("quality-report", { maxBytes: QUALITY_REPORT_MAX_BYTES });
    expect(limited[0]!.error).toBe(`artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`);
    const unlimited = await run("junit", {}).then((reports) => reports, (error: unknown) => error);
    expect(Array.isArray(unlimited) ? unlimited[0]!.error ?? "" : String(unlimited)).not.toContain("byte limit");
    expect(Array.isArray(unlimited) && unlimited[0]!.content === "" ? unlimited[0]!.error : "failed").toBeDefined();
  });

  test("ambiguous quality matches are never inflated", async () => {
    const compressed = deflateRawSync(new Uint8Array(1_000).fill(97));
    const corrupt = compressed.slice(0, compressed.length - 2); // any inflate attempt would fail
    const entries = ["a", "b", "c"].map((name) => ({ path: `${name}.json`, data: corrupt, method: 8 as const, declared: 1_000 }));
    const transport = new FakeTransport();
    completed(transport);
    transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }, { id: 12, name: "quality-report", expired: false }];
    transport.archives[11] = buildZip(entries);
    transport.archives[12] = buildZip([{ path: "d.json", data: encoder.encode(validReport) }]);
    const reports = await provider(transport).reports(change, "commit-1", [hasLog("101")], { artifact: "quality-report", path: "*.json" }, { maxBytes: QUALITY_REPORT_MAX_BYTES });
    expect(reports.map((report) => report.path)).toEqual(["a.json", "b.json", "c.json", "d.json"]);
    for (const report of reports) {
      expect(report.content).toBe("");
      expect(report.error).toContain("ambiguous");
      expect(report.error).not.toContain("not readable");
    }
    expect(await readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], { artifact: "quality-report", path: "*.json" })).toMatchObject({ kind: "multiple", count: 4 });
  });

  test("a quality archive keeps every match when one entry is unreadable, and names the failing entry", async () => {
    const archive = buildZip([
      { path: "a.json", data: encoder.encode(validReport) },
      { path: "b.json", data: encoder.encode("{}"), badLocal: true },
    ]);
    const read = (path: string) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = archive;
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], { artifact: "quality-report", path });
    };
    expect(await read("*.json")).toEqual({ kind: "multiple", count: 2, paths: ["a.json", "b.json"] });
    expect(await read("b.json")).toMatchObject({ kind: "unusable", reason: expect.stringContaining('path "b.json"') });
    expect(await read("b.json")).toMatchObject({ reason: expect.stringContaining("artifact entry b.json is not readable") });
  });

  test("a directory that does not match its declared entries is unusable, a genuinely empty ZIP is none", async () => {
    const read = (archive: Uint8Array) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = archive;
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality);
    };
    const zip = storedZip("quality-report.json", validReport);
    const eocd = zip.length - 22;
    const emptyDirectory = zip.slice();
    new DataView(emptyDirectory.buffer).setUint32(eocd + 12, 0, true); // zero-length directory that still declares one entry
    expect(await read(emptyDirectory)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("does not match its declared entries") });
    const outOfRange = zip.slice();
    new DataView(outOfRange.buffer).setUint32(eocd + 12, 100_000, true);
    expect(await read(outOfRange)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("out of range") });
    expect(await read(buildZip([]))).toEqual({ kind: "none" });
  });

  test("malformed UTF-8 in a quality payload is unusable while JUnit decoding keeps its replacement behaviour", async () => {
    const prefix = encoder.encode('{"version":1,"checks":[{"id":"lint","title":"');
    const suffix = encoder.encode('","status":"pass","summary":"ok","violations":[]}]}');
    const transport = new FakeTransport();
    completed(transport);
    transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
    transport.archives[11] = buildZip([{ path: "quality-report.json", data: new Uint8Array([...prefix, 0xff, ...suffix]) }]);
    expect(await readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("artifact entry quality-report.json is not valid UTF-8") });
    const junit = await provider(transport).reports(change, "commit-1", [hasLog("101")], quality);
    expect(junit[0]!.content).toContain("\uFFFD");
    expect(junit[0]!.error).toBeUndefined();
  });
});

interface ZipSpec { path: string; data: Uint8Array; method?: 0 | 8; declared?: number; badLocal?: boolean }

/** A ZIP of the given entries; `declared` lies about the uncompressed size and `badLocal` corrupts the local header. */
function buildZip(entries: ZipSpec[]): Uint8Array {
  const bytes: number[] = [];
  const u16 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff);
  const u32 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
  const locals: number[] = [];
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    locals.push(bytes.length);
    u32(entry.badLocal ? 0 : 0x04034b50); u16(20); u16(0); u16(entry.method ?? 0); u16(0); u16(0); u32(0); u32(entry.data.length); u32(entry.declared ?? entry.data.length); u16(name.length); u16(0);
    for (const part of [name, entry.data]) for (const byte of part) bytes.push(byte);
  }
  const centralStart = bytes.length;
  entries.forEach((entry, index) => {
    const name = encoder.encode(entry.path);
    u32(0x02014b50); u16(20); u16(20); u16(0); u16(entry.method ?? 0); u16(0); u16(0); u32(0); u32(entry.data.length); u32(entry.declared ?? entry.data.length); u16(name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(locals[index]!);
    bytes.push(...name);
  });
  const centralSize = bytes.length - centralStart;
  u32(0x06054b50); u16(0); u16(0); u16(entries.length); u16(entries.length); u32(centralSize); u32(centralStart); u16(0);
  return new Uint8Array(bytes);
}
