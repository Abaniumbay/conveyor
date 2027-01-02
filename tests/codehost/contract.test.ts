import { describe, expect, test } from "bun:test";

import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubReadCache } from "../../src/plugins/github/shared/read-cache";

class FakeTransport implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  constructor(private readonly responses: unknown[]) {}
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (response instanceof Error) throw response;
    if (response === undefined) throw new Error("unexpected GitHub request");
    return response as T;
  }
}

/** Answers by method and path, so a test does not depend on which read finds out that the branch is behind. */
class RoutedTransport implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  constructor(private readonly routes: Record<string, unknown>) {}
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    const response = this.routes[`${request.method} ${request.path}`];
    if (response instanceof Error) throw response;
    if (response === undefined) throw new Error(`unexpected GitHub request ${request.method} ${request.path}`);
    return response as T;
  }
}

function pull(number: number, state = "open") {
  return {
    number, html_url: `https://github.com/owner/repo/pull/${number}`, state,
    merged: state === "merged", draft: true, mergeable_state: "clean",
    head: { ref: "feature", sha: "abc123" }, base: { ref: "main" },
  };
}

function listedPull(number: number, state = "open", mergedAt: string | null = null) {
  const { merged: _merged, ...pullRequest } = pull(number, state);
  return { ...pullRequest, merged_at: mergedAt };
}

describe("CodeHost contract: GitHub", () => {
  test("finds an existing open branch change without creating one", async () => {
    const transport = new FakeTransport([[listedPull(8)], pull(8)]);
    const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));

    const change = await host.findOpenChange({ address: "owner/repo", branch: "feature" });

    expect(change).toMatchObject({ id: "github:owner/repo#pr-8", number: 8, headSha: "abc123" });
    expect(transport.requests[0]).toMatchObject({ method: "GET", path: "repos/owner/repo/pulls?state=open&head=owner%3Afeature" });
    expect(transport.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("ensures an existing change idempotently and exposes neutral metadata", async () => {
    const transport = new FakeTransport([[listedPull(8)], pull(8)]);
    const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));

    const change = await host.ensureChange({
      address: "owner/repo", issueNumber: 12, branch: "feature", base: "main", title: "A feature", closes: true,
    });

    expect(change).toEqual({
      id: "github:owner/repo#pr-8", number: 8,
      url: "https://github.com/owner/repo/pull/8", state: "open", headSha: "abc123", draft: true, mergeable: true, mergedAt: null, body: "",
    });
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("prefers an open branch change over an older closed unmerged request", async () => {
    const closed = listedPull(3, "closed");
    const transport = new FakeTransport([[closed, listedPull(8)], pull(8)]);
    const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));

    const change = await host.ensureChange({
      address: "owner/repo", issueNumber: 12, branch: "feature", base: "main", title: "A feature", closes: true,
    });

    expect(change).toMatchObject({ id: "github:owner/repo#pr-8", number: 8, state: "open" });
    expect(transport.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("opens one change when the only matching request closed without merge", async () => {
    const closed = listedPull(3, "closed");
    const transport = new FakeTransport([[closed], pull(9), pull(9), [closed, listedPull(9)], pull(9)]);
    const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));
    const input = {
      address: "owner/repo", issueNumber: 12, branch: "feature", base: "main", title: "A feature", closes: true,
    };

    expect((await host.ensureChange(input)).id).toBe("github:owner/repo#pr-9");
    expect((await host.ensureChange(input)).id).toBe("github:owner/repo#pr-9");
    expect(transport.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  test("retains a matching merged request instead of opening another", async () => {
    const mergedAt = "2026-01-01T00:00:00.000Z";
    const listedMerged = listedPull(8, "closed", mergedAt);
    const merged = { ...pull(8, "closed"), merged: true, merged_at: mergedAt };
    const transport = new FakeTransport([[listedMerged], merged]);
    const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));

    const change = await host.ensureChange({
      address: "owner/repo", issueNumber: 12, branch: "feature", base: "main", title: "A feature", closes: true,
    });

    expect(change).toMatchObject({ id: "github:owner/repo#pr-8", state: "merged", mergedAt: "2026-01-01T00:00:00.000Z" });
    expect(transport.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("creates with closing or related references and reads the new change", async () => {
    for (const [closes, expectedBody] of [[true, "Closes #12"], [false, "Related to #12"]] as const) {
      const transport = new FakeTransport([[], pull(9), pull(9)]);
      const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));
      const change = await host.ensureChange({
        address: "owner/repo", issueNumber: 12, branch: "feature", base: "main", title: "A feature", closes,
      });
      expect(change.id).toBe("github:owner/repo#pr-9");
      expect(transport.requests[1]).toMatchObject({ method: "POST", body: { body: expectedBody } });
    }
  });

  test("squash merges successfully and preserves provider failure", async () => {
    const success = new FakeTransport([pull(8), { merged: true, sha: "merge123" }]);
    const host = new GitHubCodeHost(new GitHubAdapter(success, "conveyor"));
    await expect(host.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash" }))
      .resolves.toEqual({ merged: true, sha: "merge123" });

    const failed = new FakeTransport([new Error("merge blocked")]);
    const broken = new GitHubCodeHost(new GitHubAdapter(failed, "conveyor"));
    await expect(broken.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash" }))
      .rejects.toThrow("merge blocked");
  });

  test("sends the expected head SHA with the merge and classifies a moved head", async () => {
    const fenced = new FakeTransport([pull(8), { merged: true, sha: "merge123" }]);
    const host = new GitHubCodeHost(new GitHubAdapter(fenced, "conveyor"));
    await host.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash", expectedHeadSha: "abc123" });
    expect(fenced.requests[1]).toMatchObject({ method: "PUT", body: { merge_method: "squash", sha: "abc123" } });

    const moved = new FakeTransport([pull(8), new GitHubTransportError("gh failed", 1, "gh: Head branch was modified. Review and try the merge again. (HTTP 409)")]);
    const movedHost = new GitHubCodeHost(new GitHubAdapter(moved, "conveyor"));
    await expect(movedHost.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash", expectedHeadSha: "abc123" }))
      .resolves.toMatchObject({ merged: false, refusal: "head-moved" });
  });

  test("classifies repairable and policy merge refusals without converting provider outages", async () => {
    for (const [message, refusal] of [
      ["Pull request is not mergeable because it has conflicts.", "conflict"],
      ["This branch is out of date with the base branch.", "outdated"],
      ] as const) {
      // A conflict is confirmed by one read of the change, which reports it as not mergeable.
      const host = new GitHubCodeHost(new GitHubAdapter(new FakeTransport([pull(8), { merged: false, message }, ...(refusal === "conflict" ? [{ ...pull(8), mergeable_state: "dirty" }] : [])]), "conveyor"));
      await expect(host.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash" }))
        .resolves.toMatchObject({ merged: false, refusal, reason: message });
    }

    for (const [stderr, refusal] of [
      ["gh: Pull Request is not mergeable (HTTP 405)", "conflict"],
      ["gh: Base branch was modified. Review and try the merge again. (HTTP 405)", "outdated"],
      ["gh: Branch protection rules prevent this merge. (HTTP 405)", "blocked"],
      ["gh: Resource not accessible by integration (HTTP 403)", "blocked"],
      ["gh: Bad credentials (HTTP 401)", "blocked"],
    ] as const) {
      const host = new GitHubCodeHost(new GitHubAdapter(
        new FakeTransport([pull(8), new GitHubTransportError("gh failed", 1, stderr), ...(refusal === "conflict" ? [{ ...pull(8), mergeable_state: "dirty" }] : [])]),
        "conveyor",
      ));
      await expect(host.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash" }))
        .resolves.toMatchObject({ merged: false, refusal, reason: stderr });
    }

    // Merged without waiting for mergeability: "not mergeable" while GitHub is still computing it is retried, not a conflict.
    const computing = new GitHubCodeHost(new GitHubAdapter(new FakeTransport([pull(8), new GitHubTransportError("gh failed", 1, "gh: Pull Request is not mergeable (HTTP 405)"), { ...pull(8), mergeable_state: "unknown" }]), "conveyor"));
    await expect(computing.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash" }))
      .rejects.toMatchObject({ name: "InfrastructureError" });

    // A copy read while GitHub was still computing must not hide a conflict it has since found.
    const cachedTransport = new FakeTransport([
      { ...pull(8), mergeable_state: "unknown" },
      new GitHubTransportError("gh failed", 1, "gh: Pull Request is not mergeable (HTTP 405)"),
      { ...pull(8), mergeable_state: "dirty" },
    ]);
    const cached = new GitHubCodeHost(new GitHubAdapter(new GitHubReadCache(cachedTransport), "conveyor"));
    await expect(cached.getChange({ address: "owner/repo", id: "github:owner/repo#pr-8" })).resolves.toMatchObject({ mergeable: null });
    await expect(cached.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash" }))
      .resolves.toMatchObject({ merged: false, refusal: "conflict" });

    const unavailable = new GitHubCodeHost(new GitHubAdapter(new FakeTransport([pull(8), new GitHubTransportError("gh failed", 1, "HTTP 502")]), "conveyor"));
    await expect(unavailable.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash" }))
      .rejects.toThrow("gh failed");
  });

  describe("a required check that is expected", () => {
    const required = 'gh: Repository rule violations found\n\nRequired status check "build" is expected. (HTTP 405)';
    const merge = (host: GitHubCodeHost, expectedHeadSha?: string) =>
      host.mergeChange({ address: "owner/repo", id: "github:owner/repo#pr-8", method: "squash", ...(expectedHeadSha ? { expectedHeadSha } : {}) });
    const hostFor = (outcome: unknown, behindBy: number, base = "main") => {
      const transport = new RoutedTransport({
        "GET repos/owner/repo/pulls/8": { ...pull(8), mergeable_state: behindBy > 0 ? "behind" : "blocked", base: { ref: base } },
        "PUT repos/owner/repo/pulls/8/merge": outcome,
        [`GET repos/owner/repo/compare/${encodeURIComponent(base)}...abc123`]: { status: behindBy > 0 ? "diverged" : "ahead", ahead_by: 1, behind_by: behindBy },
      });
      return { transport, host: new GitHubCodeHost(new GitHubAdapter(transport, "conveyor")) };
    };
    const thrown = (stderr: string) => new GitHubTransportError("gh failed", 1, stderr);

    test("is outdated when the base has commits the head lacks (AC-1.1)", async () => {
      const { host } = hostFor(thrown(required), 1);
      await expect(merge(host, "abc123")).resolves.toEqual({ merged: false, refusal: "outdated", reason: required });
    });

    test("reads behind for the change's own base (AC-1.2)", async () => {
      const { host, transport } = hostFor(thrown(required), 2, "release/1");
      await expect(merge(host, "abc123")).resolves.toMatchObject({ merged: false, refusal: "outdated" });
      expect(transport.requests.some((r) => r.path.includes("release%2F1"))).toBe(true);
      expect(transport.requests.some((r) => r.path.includes("compare/main"))).toBe(false);
    });

    test("stays blocked, message untouched, when the head contains the base (AC-2.1)", async () => {
      const { host } = hostFor(thrown(required), 0);
      await expect(merge(host, "abc123")).resolves.toEqual({ merged: false, refusal: "blocked", reason: required });
    });

    test("a not-merged response is outdated when behind (AC-3.1)", async () => {
      const message = 'Required status check "build" is expected.';
      const { host } = hostFor({ merged: false, message }, 1);
      await expect(merge(host)).resolves.toEqual({ merged: false, refusal: "outdated", reason: message });
    });

    test("a not-merged response stays blocked when not behind (AC-3.2)", async () => {
      const message = "Pull request is not mergeable: required status check is expected.";
      const { host } = hostFor({ merged: false, message }, 0);
      await expect(merge(host)).resolves.toEqual({ merged: false, refusal: "blocked", reason: message });
    });

    test("other policy refusals stay blocked on a behind branch (AC-4.1, AC-4.2)", async () => {
      for (const stderr of [
        "gh: Resource not accessible by integration (HTTP 403)",
        "gh: Branch protection rules prevent this merge. (HTTP 405)",
      ]) {
        const { host } = hostFor(thrown(stderr), 3);
        await expect(merge(host)).resolves.toEqual({ merged: false, refusal: "blocked", reason: stderr });
      }
    });
  });

  test("maps GitHub mergeable_state to mergeable true, false or unknown (null)", async () => {
    const expected: Array<[string | undefined, boolean | null]> = [
      ["clean", true], ["has_hooks", true], ["unstable", true], ["dirty", false],
      ["blocked", null], ["behind", null], ["unknown", null], ["draft", null], [undefined, null],
    ];
    for (const [state, mergeable] of expected) {
      const raw = { ...pull(8), mergeable_state: state };
      const viaChange = new GitHubCodeHost(new GitHubAdapter(new FakeTransport([raw]), "conveyor"));
      expect((await viaChange.getChange({ address: "owner/repo", id: "github:owner/repo#pr-8" })).mergeable).toBe(mergeable);
      const viaDelivery = new GitHubCodeHost(new GitHubAdapter(new FakeTransport([raw, { check_runs: [] }]), "conveyor"));
      expect((await viaDelivery.getChangeDelivery({ address: "owner/repo", id: "github:owner/repo#pr-8" })).change.mergeable).toBe(mergeable);
    }
  });

  test("setChangeChecklist upserts the managed section in the pull request body and keeps human text", async () => {
    const transport = new FakeTransport([{ ...pull(8), body: "Human intro\n" }, { ...pull(8) }]);
    const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));
    await host.setChangeChecklist({ address: "owner/repo", id: "github:owner/repo#pr-8", markdown: "- [x] A <!-- conveyor:criterion:a -->" });
    expect(transport.requests[1]).toMatchObject({
      method: "PATCH", path: "repos/owner/repo/pulls/8",
      body: { body: "Human intro\n\n<details>\n<summary>Acceptance criteria</summary>\n\n<!-- conveyor:acceptance-criteria:start -->\n- [x] A <!-- conveyor:criterion:a -->\n<!-- conveyor:acceptance-criteria:end -->\n\n</details>\n" },
    });
  });

  test("setChangeDescription returns the updated change and skips a repeated provider update", async () => {
    const body = "Closes #8\n\n<!-- conveyor:acceptance-criteria:start -->\n- [ ] A\n<!-- conveyor:acceptance-criteria:end -->\nHuman footer";
    const updated = "Closes #8\n<!-- conveyor:description:start -->\nExplains the change\n<!-- conveyor:description:end -->\n\n<details>\n<summary>Acceptance criteria</summary>\n\n<!-- conveyor:acceptance-criteria:start -->\n- [ ] A\n<!-- conveyor:acceptance-criteria:end -->\n\n</details>\nHuman footer";
    const transport = new FakeTransport([{ ...pull(8), body }, { ...pull(8), body: updated }, { ...pull(8), body: updated }, { ...pull(8), body: updated }, { ...pull(8), body: updated }]);
    const host = new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));
    const result = await host.setChangeDescription({ address: "owner/repo", id: "github:owner/repo#pr-8", markdown: "Explains the change" });
    expect(result.body).toBe(updated);
    expect(transport.requests.filter((request) => request.method === "PATCH")).toEqual([
      { method: "PATCH", path: "repos/owner/repo/pulls/8", body: { body: updated } },
    ]);
    await host.setChangeDescription({ address: "owner/repo", id: "github:owner/repo#pr-8", markdown: "Explains the change" });
    expect(transport.requests.filter((request) => request.method === "PATCH")).toHaveLength(1);
  });

  test("getChange exposes the pull request body", async () => {
    const host = new GitHubCodeHost(new GitHubAdapter(new FakeTransport([{ ...pull(8), body: "Hi" }, { ...pull(8), body: null }]), "conveyor"));
    expect((await host.getChange({ address: "owner/repo", id: "github:owner/repo#pr-8" })).body).toBe("Hi");
    expect((await host.getChange({ address: "owner/repo", id: "github:owner/repo#pr-8" })).body).toBe("");
  });
});
