import { describe, expect, test } from "bun:test";

import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";

const ADDRESS = "owner/my-app";

class Scripted implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  constructor(private readonly update: "ok" | 422, private readonly state = "behind") {}

  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    if (request.method === "PUT") {
      if (this.update === 422) throw new GitHubTransportError(`GitHub API PUT ${request.path} failed (HTTP 422)`, 1, `HTTP 422 {"message":"expected head sha didn't match current head ref."}`);
      return { message: "Updating pull request branch.", url: "u" } as T;
    }
    if (request.path === `repos/${ADDRESS}/pulls/5`) return { number: 5, state: "open", mergeable: true, mergeable_state: this.state, base: { ref: "main" }, head: { ref: "f", sha: "h1" } } as T;
    if (request.path === `repos/${ADDRESS}/compare/main...h1`) return { behind_by: 3 } as T;
    throw new Error(`unscripted ${request.path}`);
  }
}

const host = (transport: GitHubTransport) => new GitHubCodeHost(new GitHubAdapter(transport, "conveyor"));
const CHANGE = { address: ADDRESS, id: `github:${ADDRESS}#pr-5` };

describe("GitHub update-branch", () => {
  test("AC-5.3 reads behind-base from the compare endpoint and updates with the expected head; a 422 is a refusal", async () => {
    const ok = new Scripted("ok");
    expect(await host(ok).changeBranchState(CHANGE)).toEqual({ headSha: "h1", behind: true, conflict: false });
    expect(await host(ok).updateChangeBranch({ ...CHANGE, expectedHeadSha: "h1" })).toEqual({ updated: true });
    const put = ok.requests.find((request) => request.method === "PUT")!;
    expect(put.path).toBe(`repos/${ADDRESS}/pulls/5/update-branch`);
    expect(put.body).toEqual({ expected_head_sha: "h1" });

    expect(await host(new Scripted("ok", "dirty")).changeBranchState(CHANGE)).toMatchObject({ conflict: true });

    const refused = await host(new Scripted(422)).updateChangeBranch({ ...CHANGE, expectedHeadSha: "h1" });
    expect(refused).toEqual({ updated: false, reason: "expected head sha didn't match current head ref." });
  });
});
