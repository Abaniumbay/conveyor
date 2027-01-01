import { describe, expect, test } from "bun:test";

import { CiRerunRejectedError } from "../../src/app/ci-provider";
import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";

const ADDRESS = "owner/my-app";

/** GitHub's Actions, status and compare endpoints scripted at the transport. */
class ScriptedDeploy implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  answers = new Map<string, unknown>();
  refuse: number | null = null;

  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    if (request.method === "POST" && this.refuse !== null) {
      throw new GitHubTransportError(`GitHub API POST ${request.path} failed (HTTP ${this.refuse})`, 1, `HTTP ${this.refuse}`);
    }
    const key = Object.keys(Object.fromEntries(this.answers)).find((candidate) => request.path === candidate);
    return (key === undefined ? { workflow_runs: [] } : this.answers.get(key)) as T;
  }
}

const host = (transport: GitHubTransport) => new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));
const runsPath = (workflow: string, commit: string) => `repos/${ADDRESS}/actions/workflows/${workflow}/runs?head_sha=${commit}&per_page=100`;
const jobsPath = (id: number) => `repos/${ADDRESS}/actions/runs/${id}/jobs?filter=latest&per_page=100`;

describe("GitHub deploy reads", () => {
  test("reads a workflow's runs and jobs for a commit", async () => {
    const github = new ScriptedDeploy();
    github.answers.set(runsPath("cd.yml", "m1"), { workflow_runs: [
      { id: 7, run_attempt: 2, status: "completed", conclusion: "failure", html_url: `https://github.com/${ADDRESS}/actions/runs/7`, head_sha: "m1" },
      { id: 8, run_attempt: 1, status: "in_progress", conclusion: null, html_url: `https://github.com/${ADDRESS}/actions/runs/8`, head_sha: "m1" },
      { id: 9, run_attempt: 1, status: "completed", conclusion: "success", html_url: "x", head_sha: "other" },
    ] });
    github.answers.set(jobsPath(7), { jobs: [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "deploy", status: "completed", conclusion: "failure" },
      { name: "notify", status: "completed", conclusion: "skipped" },
    ] });
    github.answers.set(jobsPath(8), { jobs: [{ name: "build", status: "in_progress", conclusion: null }] });

    const runs = await host(github).deployRuns({ address: ADDRESS, workflow: "cd.yml", commit: "m1" });

    expect(runs).toEqual([
      { id: "8", attempt: 1, url: `https://github.com/${ADDRESS}/actions/runs/8`, state: "in_progress", jobs: [{ name: "build", state: "in_progress" }] },
      { id: "7", attempt: 2, url: `https://github.com/${ADDRESS}/actions/runs/7`, state: "failure", jobs: [{ name: "build", state: "success" }, { name: "deploy", state: "failure" }, { name: "notify", state: "skipped" }] },
    ]);
    expect(github.requests[0]!.path).toBe(runsPath("cd.yml", "m1"));
    expect(await host(github).deployRuns({ address: ADDRESS, workflow: "cd.yml", commit: "none" })).toEqual([]);
  });

  test("maps cancelled, timed out and queued runs", async () => {
    const github = new ScriptedDeploy();
    const run = (id: number, status: string, conclusion: string | null) => ({ id, status, conclusion, html_url: "u", head_sha: "m1" });
    github.answers.set(runsPath("cd.yml", "m1"), { workflow_runs: [run(3, "completed", "cancelled"), run(2, "completed", "timed_out"), run(1, "queued", null)] });
    for (const id of [1, 2, 3]) github.answers.set(jobsPath(id), { jobs: [] });
    expect((await host(github).deployRuns({ address: ADDRESS, workflow: "cd.yml", commit: "m1" })).map((entry) => entry.state)).toEqual(["cancelled", "timed_out", "queued"]);
  });

  test("reads a named commit status", async () => {
    const github = new ScriptedDeploy();
    github.answers.set(`repos/${ADDRESS}/commits/m1/statuses?per_page=100`, [
      { context: "deploy/production", state: "success", target_url: "https://deploy.example.com/runs/9" },
      { context: "ci/build", state: "failure", target_url: null },
      { context: "deploy/production", state: "pending", target_url: null },
    ]);
    expect(await host(github).commitStatus({ address: ADDRESS, context: "deploy/production", commit: "m1" })).toEqual({ state: "success", url: "https://deploy.example.com/runs/9" });
    expect(await host(github).commitStatus({ address: ADDRESS, context: "deploy/staging", commit: "m1" })).toBeNull();
  });

  test("tells whether a commit contains another", async () => {
    const github = new ScriptedDeploy();
    for (const [pair, status] of [["m1...m2", "ahead"], ["m1...m1", "identical"], ["m1...x1", "diverged"], ["m2...m1", "behind"]] as const) {
      github.answers.set(`repos/${ADDRESS}/compare/${pair}`, { status });
    }
    const contains = (commit: string, candidate: string) => host(github).commitContains({ address: ADDRESS, commit, candidate });
    expect([await contains("m1", "m2"), await contains("m1", "m1"), await contains("m1", "x1"), await contains("m2", "m1")]).toEqual([true, true, false, false]);
  });

  test("lists the commits of a branch after one, newest first", async () => {
    const github = new ScriptedDeploy();
    github.answers.set(`repos/${ADDRESS}/commits?sha=main&per_page=100`, [{ sha: "m3" }, { sha: "m2" }, { sha: "m1" }, { sha: "m0" }]);
    expect(await host(github).commitsAfter({ address: ADDRESS, branch: "main", commit: "m1" })).toEqual(["m3", "m2"]);
  });

  test("reruns the failed jobs of a run", async () => {
    const github = new ScriptedDeploy();
    await host(github).rerunFailedJobs({ address: ADDRESS, runId: "7" });
    expect(github.requests).toEqual([{ method: "POST", path: `repos/${ADDRESS}/actions/runs/7/rerun-failed-jobs`, once: true }]);

    for (const code of [403, 404]) {
      const refusing = new ScriptedDeploy();
      refusing.refuse = code;
      await expect(host(refusing).rerunFailedJobs({ address: ADDRESS, runId: "7" })).rejects.toBeInstanceOf(CiRerunRejectedError);
      expect(refusing.requests).toHaveLength(1);
    }
  });
});
