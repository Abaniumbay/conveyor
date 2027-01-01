import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import type { GitHubTransport, GitHubTransportRequest } from "../../../../src/plugins/github/shared/adapter";
import { DEFAULT_GITHUB_CACHE_LIFETIMES, GITHUB_MIRROR_VERSION, GitHubReadCache, type GitHubMirrorEntry, type GitHubMirrorStorage } from "../../../../src/plugins/github/shared/read-cache";

afterEach(() => { setSystemTime(); });

const MINUTE = 60_000;
const T0 = new Date("2026-10-18T10:00:00Z");

/** A GitHub that answers from `responses` and records every request that reaches it. */
class FakeGitHub implements GitHubTransport {
  readonly requests: string[] = [];
  constructor(readonly responses: Record<string, unknown> = {}) {}
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(`${request.method} ${request.path}`);
    return (this.responses[`${request.method} ${request.path}`] ?? null) as T;
  }
}

function storage(): GitHubMirrorStorage & { rows: Map<string, GitHubMirrorEntry> } {
  const rows = new Map<string, GitHubMirrorEntry>();
  return {
    rows,
    get: (key) => rows.get(key) ?? null,
    set: (key, entry) => { rows.set(key, entry); },
    delete: (key) => { rows.delete(key); },
    keys: (prefix) => [...rows.keys()].filter((key) => key.startsWith(prefix)),
  };
}

const ISSUE = "repos/owner/app/issues/7";
const LISTING = "repos/owner/app/issues?state=all&per_page=100";
const SINCE_LISTING = "repos/owner/app/issues?state=all&per_page=100&since=2026-10-18T09%3A00%3A00Z";
const issue = (fields: Record<string, unknown> = {}) => ({ number: 7, title: "Seven", labels: [{ name: "conveyor" }], updated_at: "2026-10-18T10:00:00Z", ...fields });
const get = (path: string, extra: Partial<GitHubTransportRequest> = {}): GitHubTransportRequest => ({ method: "GET", path, ...extra });
const repository = { full_name: "Owner/App" };

function cache(responses: Record<string, unknown> = {}) {
  setSystemTime(T0);
  const github = new FakeGitHub(responses);
  const rows = storage();
  const instance = new GitHubReadCache(github);
  instance.useStorage(rows, DEFAULT_GITHUB_CACHE_LIFETIMES);
  return { github, rows, instance };
}

describe("reads", () => {
  test("a read within its lifetime is answered from the copy", async () => {
    const { github, instance } = cache({ [`GET ${ISSUE}`]: issue() });
    await instance.request(get(ISSUE));
    setSystemTime(new Date(T0.getTime() + 59 * MINUTE));
    expect(await instance.request<unknown>(get(ISSUE))).toEqual(issue());
    expect(github.requests).toEqual([`GET ${ISSUE}`]);
  });

  test("an issue older than its lifetime is read again", async () => {
    const { github, instance } = cache({ [`GET ${ISSUE}`]: issue() });
    await instance.request(get(ISSUE));
    setSystemTime(new Date(T0.getTime() + 60 * MINUTE));
    await instance.request(get(ISSUE));
    expect(github.requests).toHaveLength(2);
  });

  test("an item stored in another format version is read again", async () => {
    const { github, rows, instance } = cache({ [`GET ${ISSUE}`]: issue() });
    rows.set(ISSUE, { kind: "issue", version: GITHUB_MIRROR_VERSION + 1, value: issue({ title: "Old shape" }), at: T0.getTime() });
    expect(await instance.request<unknown>(get(ISSUE))).toEqual(issue());
    expect(rows.get(ISSUE)?.version).toBe(GITHUB_MIRROR_VERSION);
  });

  test("the repository part of a path is matched without regard to case", async () => {
    const { github, instance } = cache({ "GET repos/Owner/App/issues/7": issue() });
    await instance.request(get("repos/Owner/App/issues/7"));
    await instance.request(get("repos/owner/app/issues/7"));
    expect(github.requests).toHaveLength(1);
  });

  test("the rate limit and webhook state are never copied", async () => {
    const { github, instance } = cache();
    for (const path of ["rate_limit", "repos/owner/app/hooks", "repos/owner/app/hooks/1/deliveries?per_page=100"]) {
      await instance.request(get(path));
      await instance.request(get(path));
    }
    expect(github.requests).toHaveLength(6);
  });

  test("a deploy's runs, jobs, statuses and branch commits are never copied, a comparison is", async () => {
    const { github, instance } = cache();
    const never = [
      "repos/owner/app/actions/workflows/cd.yml/runs?head_sha=abc&per_page=100",
      "repos/owner/app/actions/runs/7/jobs?filter=latest&per_page=100",
      "repos/owner/app/commits/abc/statuses?per_page=100",
      "repos/owner/app/commits?sha=main&per_page=100",
    ];
    for (const path of never) {
      await instance.request(get(path));
      await instance.request(get(path));
    }
    expect(github.requests).toHaveLength(never.length * 2);
    const compare = "repos/owner/app/compare/abc...def";
    await instance.request(get(compare));
    await instance.request(get(compare));
    expect(github.requests).toHaveLength(never.length * 2 + 1);
  });

  test("a GraphQL query is copied; a mutation is not and drops the copied queries", async () => {
    const { github, instance } = cache();
    const query: GitHubTransportRequest = { method: "POST", path: "graphql", body: { query: "query { node }" } };
    await instance.request(query);
    await instance.request(query);
    await instance.request({ method: "POST", path: "graphql", body: { query: "mutation { resolve }" } });
    await instance.request(query);
    expect(github.requests).toEqual(["POST graphql", "POST graphql", "POST graphql"]);
  });
});

describe("check runs", () => {
  const CHECKS = "repos/owner/app/commits/abc/check-runs?per_page=100";
  const page = (runs: Array<Record<string, unknown>>) => [{ total_count: runs.length, check_runs: runs }];

  test("a commit whose runs all finished is not read again in a repository with a webhook", async () => {
    const { github, instance } = cache({ [`GET ${CHECKS}`]: page([{ id: 1, name: "test", status: "completed", conclusion: "success" }]) });
    instance.useDeliveries(() => true);
    await instance.request(get(CHECKS, { paginate: true }));
    setSystemTime(new Date(T0.getTime() + 24 * 60 * MINUTE));
    await instance.request(get(CHECKS, { paginate: true }));
    expect(github.requests).toHaveLength(1);
  });

  test("a commit with a running check is read again after the running-checks lifetime", async () => {
    const { github, instance } = cache({ [`GET ${CHECKS}`]: page([{ id: 1, name: "test", status: "in_progress", conclusion: null }]) });
    await instance.request(get(CHECKS, { paginate: true }));
    setSystemTime(new Date(T0.getTime() + 14 * MINUTE));
    await instance.request(get(CHECKS, { paginate: true }));
    setSystemTime(new Date(T0.getTime() + 15 * MINUTE));
    await instance.request(get(CHECKS, { paginate: true }));
    expect(github.requests).toHaveLength(2);
  });

  test("AC-1.2 a listing missing the awaited check is read again, even with a webhook, until the check is in it", async () => {
    const quick = { id: 2, name: "Quick", status: "completed", conclusion: "success" };
    const full = { id: 3, name: "Full", status: "completed", conclusion: "success" };
    const { github, instance } = cache({ [`GET ${CHECKS}`]: page([quick]) });
    instance.useDeliveries(() => true);
    instance.awaitCheck("owner/app", "abc", "Full");
    await instance.request(get(CHECKS, { paginate: true }));
    setSystemTime(new Date(T0.getTime() + MINUTE));
    await instance.request(get(CHECKS, { paginate: true }));
    expect(github.requests).toHaveLength(2);
    github.responses[`GET ${CHECKS}`] = page([quick, full]);
    setSystemTime(new Date(T0.getTime() + 2 * MINUTE));
    expect(await instance.request<unknown>(get(CHECKS, { paginate: true }))).toEqual(page([quick, full]));
    expect(github.requests).toHaveLength(3);
    setSystemTime(new Date(T0.getTime() + 24 * 60 * MINUTE));
    await instance.request(get(CHECKS, { paginate: true }));
    await instance.request(get(CHECKS, { paginate: true }));
    expect(github.requests).toHaveLength(3);
  });

  test("AC-3.1 a finished listing of a polled repository is read again after the shorter of the lifetimes", async () => {
    const responses = { [`GET ${CHECKS}`]: page([{ id: 1, name: "test", status: "completed", conclusion: "success" }]) };
    const counts: number[] = [];
    for (const [lifetimes, first, second] of [
      [DEFAULT_GITHUB_CACHE_LIFETIMES, 14, 15],
      [{ ...DEFAULT_GITHUB_CACHE_LIFETIMES, finishedChecks: Number.POSITIVE_INFINITY }, 14, 15],
      [{ ...DEFAULT_GITHUB_CACHE_LIFETIMES, finishedChecks: 5 * MINUTE }, 4, 5],
    ] as const) {
      setSystemTime(T0);
      const github = new FakeGitHub(responses);
      const instance = new GitHubReadCache(github);
      instance.useStorage(storage(), lifetimes);
      await instance.request(get(CHECKS, { paginate: true }));
      setSystemTime(new Date(T0.getTime() + first * MINUTE));
      await instance.request(get(CHECKS, { paginate: true }));
      counts.push(github.requests.length);
      setSystemTime(new Date(T0.getTime() + second * MINUTE));
      await instance.request(get(CHECKS, { paginate: true }));
      counts.push(github.requests.length);
    }
    expect(counts).toEqual([1, 2, 1, 2, 1, 2]);
  });

  test("a check_run delivery updates the commit's copy, which then needs no read", async () => {
    const { github, instance } = cache({ [`GET ${CHECKS}`]: page([{ id: 1, name: "test", status: "in_progress", conclusion: null }]) });
    instance.useDeliveries(() => true);
    await instance.request(get(CHECKS, { paginate: true }));
    instance.applyDelivery("check_run", { repository, action: "completed", check_run: { id: 1, name: "test", head_sha: "abc", status: "completed", conclusion: "success" } });
    setSystemTime(new Date(T0.getTime() + 60 * MINUTE));
    expect(await instance.request<unknown>(get(CHECKS, { paginate: true }))).toEqual(page([{ id: 1, name: "test", head_sha: "abc", status: "completed", conclusion: "success" }]));
    expect(github.requests).toHaveLength(1);
  });
});

describe("deliveries", () => {
  test("an issue delivery updates every held listing entry", async () => {
    const { github, instance } = cache({
      [`GET ${LISTING}`]: [issue()],
      [`GET ${SINCE_LISTING}`]: [issue()],
    });
    await instance.request(get(LISTING));
    await instance.request(get(SINCE_LISTING));

    instance.applyDelivery("issues", { repository, action: "edited", issue: issue({ title: "Delivered", updated_at: "2026-10-18T10:05:00Z" }) });

    await expect(instance.request<unknown>(get(LISTING))).resolves.toEqual([issue({ title: "Delivered", updated_at: "2026-10-18T10:05:00Z" })]);
    await expect(instance.request<unknown>(get(SINCE_LISTING))).resolves.toEqual([issue({ title: "Delivered", updated_at: "2026-10-18T10:05:00Z" })]);
    expect(github.requests).toEqual([`GET ${LISTING}`, `GET ${SINCE_LISTING}`]);
  });

  test("an issue delivery with the same timestamp replaces held listing entries", async () => {
    const { instance } = cache({ [`GET ${LISTING}`]: [issue()] });
    await instance.request(get(LISTING));

    instance.applyDelivery("issues", { repository, action: "edited", issue: issue({ title: "Same time" }) });

    await expect(instance.request<unknown>(get(LISTING))).resolves.toEqual([issue({ title: "Same time" })]);
  });

  test("an older issue delivery leaves held listing entries unchanged", async () => {
    const { instance } = cache({ [`GET ${LISTING}`]: [issue({ title: "Newer", updated_at: "2026-10-18T10:05:00Z" })] });
    await instance.request(get(LISTING));

    instance.applyDelivery("issues", { repository, action: "edited", issue: issue({ title: "Older", updated_at: "2026-10-18T09:00:00Z" }) });

    await expect(instance.request<unknown>(get(LISTING))).resolves.toEqual([issue({ title: "Newer", updated_at: "2026-10-18T10:05:00Z" })]);
  });

  test("an issue delivery replaces the copy of the issue", async () => {
    const { github, instance } = cache({ [`GET ${ISSUE}`]: issue() });
    await instance.request(get(ISSUE));
    instance.applyDelivery("issues", { repository, action: "labeled", issue: issue({ labels: [{ name: "conveyor" }, { name: "priority" }], updated_at: "2026-10-18T10:05:00Z" }) });
    expect(await instance.request<unknown>(get(ISSUE))).toMatchObject({ labels: [{ name: "conveyor" }, { name: "priority" }] });
    expect(github.requests).toHaveLength(1);
  });

  test("an issue delivery older than the copy changes nothing", async () => {
    const { instance } = cache({ [`GET ${ISSUE}`]: issue({ updated_at: "2026-10-18T10:05:00Z" }) });
    await instance.request(get(ISSUE));
    instance.applyDelivery("issues", { repository, action: "labeled", issue: issue({ title: "Older", updated_at: "2026-10-18T09:00:00Z" }) });
    expect(await instance.request<unknown>(get(ISSUE))).toMatchObject({ title: "Seven" });
  });

  test("a pull request delivery replaces the copy of the pull request", async () => {
    const { github, instance } = cache();
    instance.applyDelivery("pull_request", { repository, action: "synchronize", pull_request: { number: 9, head: { sha: "new" }, mergeable: null, state: "open", updated_at: "2026-10-18T10:05:00Z" } });
    expect(await instance.request<unknown>(get("repos/owner/app/pulls/9"))).toMatchObject({ head: { sha: "new" } });
    expect(github.requests).toEqual([]);
  });

  test("a review delivery drops the pull request's reviews, so they are read again", async () => {
    const { github, instance } = cache();
    await instance.request(get("repos/owner/app/pulls/9/reviews?per_page=100"));
    instance.applyDelivery("pull_request_review", { repository, action: "submitted", pull_request: { number: 9 } });
    await instance.request(get("repos/owner/app/pulls/9/reviews?per_page=100"));
    expect(github.requests).toHaveLength(2);
  });

  test("a member delivery drops that person's permission", async () => {
    const { github, instance } = cache();
    await instance.request(get("repos/owner/app/collaborators/someone/permission"));
    instance.applyDelivery("member", { repository, action: "edited", member: { login: "someone" } });
    await instance.request(get("repos/owner/app/collaborators/someone/permission"));
    expect(github.requests).toHaveLength(2);
  });

  test("a comment delivery drops the issue's comments, not the issue", async () => {
    const { github, instance } = cache({ [`GET ${ISSUE}`]: issue() });
    await instance.request(get(ISSUE));
    await instance.request(get(`${ISSUE}/comments?per_page=100`));
    instance.applyDelivery("issue_comment", { repository, action: "created", issue: issue({ updated_at: "2026-10-18T10:05:00Z" }), comment: { id: 1 } });
    await instance.request(get(ISSUE));
    await instance.request(get(`${ISSUE}/comments?per_page=100`));
    expect(github.requests).toEqual([`GET ${ISSUE}`, `GET ${ISSUE}/comments?per_page=100`, `GET ${ISSUE}/comments?per_page=100`]);
  });
});

describe("Conveyor's own writes", () => {
  test("an issue title edit updates every held listing", async () => {
    const updated = issue({ title: "Renamed" });
    const { instance } = cache({ [`GET ${LISTING}`]: [issue()], [`GET ${SINCE_LISTING}`]: [issue()], [`PATCH ${ISSUE}`]: updated });
    await instance.request(get(LISTING));
    await instance.request(get(SINCE_LISTING));

    await instance.request({ method: "PATCH", path: ISSUE, body: { title: "Renamed" } });

    await expect(instance.request<unknown>(get(LISTING))).resolves.toEqual([updated]);
    await expect(instance.request<unknown>(get(SINCE_LISTING))).resolves.toEqual([updated]);
  });

  test("an issue body edit updates every held listing", async () => {
    const updated = issue({ body: "Updated body" });
    const { instance } = cache({ [`GET ${LISTING}`]: [issue()], [`GET ${SINCE_LISTING}`]: [issue()], [`PATCH ${ISSUE}`]: updated });
    await instance.request(get(LISTING));
    await instance.request(get(SINCE_LISTING));

    await instance.request({ method: "PATCH", path: ISSUE, body: { body: "Updated body" } });

    await expect(instance.request<unknown>(get(LISTING))).resolves.toEqual([updated]);
    await expect(instance.request<unknown>(get(SINCE_LISTING))).resolves.toEqual([updated]);
  });

  test("an issue edit updates labels in every held listing", async () => {
    const updated = issue({ labels: [{ name: "conveyor" }, { name: "conveyor:review" }] });
    const { instance } = cache({ [`GET ${LISTING}`]: [issue()], [`GET ${SINCE_LISTING}`]: [issue()], [`PATCH ${ISSUE}`]: updated });
    await instance.request(get(LISTING));
    await instance.request(get(SINCE_LISTING));

    await instance.request({ method: "PATCH", path: ISSUE, body: { labels: ["conveyor", "conveyor:review"] } });

    await expect(instance.request<unknown>(get(LISTING))).resolves.toEqual([updated]);
    await expect(instance.request<unknown>(get(SINCE_LISTING))).resolves.toEqual([updated]);
  });

  test("an issue edit stores the issue GitHub returns", async () => {
    const { github, instance } = cache({ [`PATCH ${ISSUE}`]: issue({ title: "Renamed" }) });
    await instance.request({ method: "PATCH", path: ISSUE, body: { title: "Renamed" } });
    expect(await instance.request<unknown>(get(ISSUE))).toMatchObject({ title: "Renamed" });
    expect(github.requests).toEqual([`PATCH ${ISSUE}`]);
  });

  test("a label write keeps the labels GitHub returns on the held issue", async () => {
    const { github, instance } = cache({ [`GET ${ISSUE}`]: issue(), [`PUT ${ISSUE}/labels`]: [{ name: "conveyor" }, { name: "conveyor:review" }] });
    await instance.request(get(ISSUE));
    await instance.request({ method: "PUT", path: `${ISSUE}/labels`, body: { labels: ["conveyor", "conveyor:review"] } });
    expect(await instance.request<unknown>(get(ISSUE))).toMatchObject({ labels: [{ name: "conveyor" }, { name: "conveyor:review" }] });
    expect(github.requests).toEqual([`GET ${ISSUE}`, `PUT ${ISSUE}/labels`]);
  });

  test("a label write updates every held listing without changing other fields", async () => {
    const initial = issue({ title: "Preserved title", body: "Preserved body", state: "closed" });
    const labels = [{ name: "conveyor" }, { name: "conveyor:review" }];
    const { instance } = cache({ [`GET ${LISTING}`]: [initial], [`GET ${SINCE_LISTING}`]: [initial], [`PUT ${ISSUE}/labels`]: labels });
    await instance.request(get(LISTING));
    await instance.request(get(SINCE_LISTING));

    await instance.request({ method: "PUT", path: `${ISSUE}/labels`, body: { labels: ["conveyor", "conveyor:review"] } });

    const expected = [{ ...initial, labels }];
    await expect(instance.request<unknown>(get(LISTING))).resolves.toEqual(expected);
    await expect(instance.request<unknown>(get(SINCE_LISTING))).resolves.toEqual(expected);
  });

  test("a listing read already in flight keeps labels written while it was pending", async () => {
    const labels = [{ name: "conveyor" }, { name: "conveyor:review" }];
    let completeRead: ((value: unknown) => void) | undefined;
    const staleRead = new Promise<unknown>((resolve) => { completeRead = resolve; });
    const { github, instance } = cache({ [`GET ${LISTING}`]: [issue()], [`PUT ${ISSUE}/labels`]: labels });
    await instance.request(get(LISTING));
    setSystemTime(new Date(T0.getTime() + 60 * MINUTE));
    github.responses[`GET ${LISTING}`] = staleRead;

    const listing = instance.request<unknown>(get(LISTING));
    await Promise.resolve();
    await instance.request({ method: "PUT", path: `${ISSUE}/labels`, body: { labels: ["conveyor", "conveyor:review"] } });
    completeRead!([issue()]);

    await expect(listing).resolves.toEqual([issue({ labels })]);
  });

  test("a pull request edit stores the pull request GitHub returns", async () => {
    const { github, instance } = cache({ "PATCH repos/owner/app/pulls/9": { number: 9, body: "New" } });
    await instance.request({ method: "PATCH", path: "repos/owner/app/pulls/9", body: { body: "New" } });
    expect(await instance.request<unknown>(get("repos/owner/app/pulls/9"))).toEqual({ number: 9, body: "New" });
    expect(github.requests).toHaveLength(1);
  });

  test("a merge drops the copy of the pull request", async () => {
    const { github, instance } = cache();
    await instance.request(get("repos/owner/app/pulls/9"));
    await instance.request({ method: "PUT", path: "repos/owner/app/pulls/9/merge", body: {} });
    await instance.request(get("repos/owner/app/pulls/9"));
    expect(github.requests.filter((request) => request.startsWith("GET"))).toHaveLength(2);
  });
});

test("forgetting a repository makes its next reads go to GitHub", async () => {
  const { github, instance } = cache({ [`GET ${ISSUE}`]: issue() });
  await instance.request(get(ISSUE));
  instance.forgetRepository("Owner/App");
  await instance.request(get(ISSUE));
  expect(github.requests).toHaveLength(2);
});

describe("forgetChange", () => {
  const PULL = "repos/owner/app/pulls/5";
  const OTHER = "repos/owner/app/pulls/6";
  const paths = [PULL, `${PULL}/reviews`, `${PULL}/comments`, "repos/owner/app/commits/old/check-runs", OTHER, `${OTHER}/reviews`];
  const query: GitHubTransportRequest = { method: "POST", path: "graphql", body: { query: "query { node }" } };

  test("drops the pull request, its reviews, comments, check runs and graphql reads, and keeps another pull request's", async () => {
    const { github, instance } = cache(Object.fromEntries(paths.map((path) => [`GET ${path}`, { number: 5, updated_at: "2026-10-18T10:00:00Z" }])));
    for (const path of paths) await instance.request(get(path));
    await instance.request(query);
    github.requests.length = 0;

    instance.forgetChange("Owner/App", 5);
    for (const path of paths) await instance.request(get(path));
    await instance.request(query);

    expect(github.requests.sort()).toEqual([
      "GET repos/owner/app/commits/old/check-runs", `GET ${PULL}`, `GET ${PULL}/comments`, `GET ${PULL}/reviews`, "POST graphql",
    ].sort());
  });
});

describe("workflow-run listings", () => {
  const runsPath = (sha: string) => `repos/owner/app/actions/runs?head_sha=${sha}&per_page=100`;
  const listing = (...runs: Array<[number, string]>) => ({ workflow_runs: runs.map(([id, status]) => ({ id, head_sha: "abc", status, conclusion: status === "completed" ? "success" : null })) });
  const workflowRun = (sha: string) => ({ repository, action: "completed", workflow_run: { id: 900, head_sha: sha, status: "completed", conclusion: "failure" } });
  const checkSuite = (sha: string) => ({ repository, action: "completed", check_suite: { id: 5, head_sha: sha, status: "completed" } });
  const at = (minutes: number) => setSystemTime(new Date(T0.getTime() + minutes * MINUTE));

  test("AC-1.1 a workflow_run completed delivery makes the next read see the completed run", async () => {
    const { github, instance } = cache({ [`GET ${runsPath("abc")}`]: listing([900, "in_progress"], [901, "completed"]) });
    expect(((await instance.request(get(runsPath("abc")))) as any).workflow_runs[0].status).toBe("in_progress");
    github.responses[`GET ${runsPath("abc")}`] = listing([900, "completed"], [901, "completed"]);
    at(1);
    expect(((await instance.request(get(runsPath("abc")))) as any).workflow_runs[0].status).toBe("in_progress");
    instance.applyDelivery("workflow_run", workflowRun("abc"));
    const after = (await instance.request(get(runsPath("abc")))) as any;
    expect(after.workflow_runs.map((run: any) => [run.id, run.status])).toEqual([[900, "completed"], [901, "completed"]]);
  });

  test("AC-2.1 a check_suite delivery for the commit forces the next read to the transport", async () => {
    const { github, instance } = cache({ [`GET ${runsPath("abc")}`]: listing([1, "completed"]) });
    await instance.request(get(runsPath("abc")));
    at(1);
    instance.applyDelivery("check_suite", checkSuite("abc"));
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toHaveLength(2);
  });

  test("AC-3.1 a delivery for one commit leaves another commit's listing held", async () => {
    const { github, instance } = cache({ [`GET ${runsPath("abc")}`]: listing([1, "in_progress"]), [`GET ${runsPath("def")}`]: listing([2, "in_progress"]) });
    await instance.request(get(runsPath("abc")));
    await instance.request(get(runsPath("def")));
    github.requests.length = 0;
    instance.applyDelivery("workflow_run", workflowRun("abc"));
    instance.applyDelivery("check_suite", checkSuite("abc"));
    at(1);
    expect(((await instance.request(get(runsPath("def")))) as any).workflow_runs[0].id).toBe(2);
    expect(github.requests).toEqual([]);
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toEqual([`GET ${runsPath("abc")}`]);
  });

  test("AC-4.1 a workflow_run delivery with no held listing stores nothing", async () => {
    const { github, rows, instance } = cache({ [`GET ${runsPath("abc")}`]: listing([900, "completed"], [901, "completed"], [902, "completed"]) });
    instance.applyDelivery("workflow_run", workflowRun("abc"));
    expect(rows.rows.size).toBe(0);
    const read = (await instance.request(get(runsPath("abc")))) as any;
    expect(github.requests).toHaveLength(1);
    expect(read.workflow_runs.map((run: any) => run.id)).toEqual([900, 901, 902]);
  });

  test("AC-5.1 a listing with an unfinished run is read again after runningChecks", async () => {
    const { github, instance } = cache({ [`GET ${runsPath("abc")}`]: listing([1, "completed"], [2, "queued"]) });
    await instance.request(get(runsPath("abc")));
    at(14);
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toHaveLength(1);
    at(15);
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toHaveLength(2);
  });

  test("AC-6.1 an empty listing is read again after runningChecks", async () => {
    const { github, instance } = cache({ [`GET ${runsPath("abc")}`]: { workflow_runs: [] } });
    await instance.request(get(runsPath("abc")));
    at(14);
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toHaveLength(1);
    at(15);
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toHaveLength(2);
  });

  test("AC-7.1 a listing whose runs all completed keeps the other lifetime", async () => {
    const { github, instance } = cache({ [`GET ${runsPath("abc")}`]: listing([1, "completed"], [2, "completed"]) });
    await instance.request(get(runsPath("abc")));
    at(16);
    await instance.request(get(runsPath("abc")));
    at(59);
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toHaveLength(1);
    at(60);
    await instance.request(get(runsPath("abc")));
    expect(github.requests).toHaveLength(2);
  });

  test("AC-8.1 forgetChange drops the repository's workflow-run listings and nothing of other repositories", async () => {
    const other = "repos/owner/other/actions/runs?head_sha=abc&per_page=100";
    const log = "repos/owner/app/actions/jobs/9/logs";
    const paths = [runsPath("abc"), runsPath("def"), other, log];
    const { github, instance } = cache(Object.fromEntries([...paths.slice(0, 3).map((path) => [`GET ${path}`, listing([1, "completed"])]), [`GET ${log}`, "log text"]]));
    for (const path of paths) await instance.request(get(path));
    github.requests.length = 0;
    instance.forgetChange("Owner/App", 5);
    for (const path of paths) await instance.request(get(path));
    expect(github.requests.sort()).toEqual([`GET ${runsPath("abc")}`, `GET ${runsPath("def")}`].sort());
  });
});

describe("read cache", () => {
  test("forgetIssue drops one issue, what is below it and the issue listings, and keeps another issue", async () => {
    const listing = "repos/owner/app/issues?state=all";
    const paths = [ISSUE, `${ISSUE}/comments`, "repos/owner/app/issues/8", listing];
    const { github, instance } = cache(Object.fromEntries(paths.map((path) => [`GET ${path}`, [{ number: 7 }]])));
    for (const path of paths) await instance.request(get(path));
    github.requests.length = 0;

    instance.forgetIssue("Owner/App", 7);
    for (const path of paths) await instance.request(get(path));

    expect(github.requests.sort()).toEqual([`GET ${ISSUE}`, `GET ${ISSUE}/comments`, `GET ${listing}`].sort());
  });
});

describe("settings documentation", () => {
  test("AC-11.1 docs/configuration.md says runningChecks also bounds a workflow-run listing with an unfinished run", async () => {
    const text = await Bun.file(new URL("../../../../docs/configuration.md", import.meta.url)).text();
    const line = text.split("\n").find((l) => l.trim().startsWith("runningChecks:")) ?? "";

    expect(line).toContain("workflow-run listing");
    expect(line).toContain("still runs");
  });

  test("AC-5.1 docs/configuration.md says how finishedChecks works for webhook and polled repositories", async () => {
    const text = await Bun.file(new URL("../../../../docs/configuration.md", import.meta.url)).text();
    const line = text.split("\n").find((l) => l.trim().startsWith("finishedChecks:")) ?? "";
    const after = text.slice(text.indexOf(line)).split("\n\n").find((p) => p.includes("`finishedChecks` applies")) ?? "";

    expect(line).toContain("webhook");
    for (const word of ["polled", "runningChecks", "missing", "earlier run"]) expect(after).toContain(word);
  });
});
