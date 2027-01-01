import { describe, expect, test } from "bun:test";

import { GitHubCodeHost } from "../../../../src/plugins/github/code/codehost";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../../../src/plugins/github/shared/adapter";

const C1 = "1".repeat(40);
const LIMIT = 1024;
const notFound = (path: string) => new GitHubTransportError(`GitHub API GET ${path} failed: HTTP 404 Not Found`, 1, "HTTP 404");

/** GitHub's repository, commit and contents endpoints for owner/tools, scripted at the transport. */
class Scripted implements GitHubTransport {
  readonly paths: string[] = [];
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.paths.push(request.path);
    const answer = this.answer(request.path);
    if (answer === null) throw notFound(request.path);
    return answer as T;
  }
  private answer(path: string): unknown {
    if (path === "repos/owner/tools") return { private: false, visibility: "public" };
    if (path === "repos/owner/secret") return { private: true, visibility: "private" };
    // A branch, a lightweight tag and an annotated tag (which GitHub peels) all give the commit.
    if (["main", "v1", "v2", C1].some((ref) => path === `repos/owner/tools/commits/${ref}`)) return { sha: C1 };
    const [route, query] = path.split("?");
    if (query !== `ref=${C1}`) return null;
    if (route === "repos/owner/tools/contents/README.md") return { type: "file", size: 5, encoding: "base64", content: Buffer.from("hello").toString("base64") };
    if (route === "repos/owner/tools/contents/big.bin") return { type: "file", size: LIMIT + 1, encoding: "none", content: "" };
    if (route === "repos/owner/tools/contents/docs") return [{ name: "a.md", type: "file", size: 3 }, { name: "sub", type: "dir", size: 0 }];
    return null;
  }
}

function host() {
  const transport = new Scripted();
  return { transport, host: new GitHubCodeHost(new GitHubAdapter(transport, "conveyor")) };
}
const read = (h: GitHubCodeHost, repository: string, path: string, ref: string) => h.readRepositoryContent({ repository, path, ref, maxBytes: LIMIT });

describe("the GitHub code host's content read", () => {
  test("reads a file at the commit the ref resolved to", async () => {
    const { transport, host: h } = host();
    for (const ref of ["main", "v1", "v2", C1]) {
      const result = await read(h, "owner/tools", "README.md", ref);
      expect(result).toMatchObject({ found: true, kind: "file", commitSha: C1, size: 5 });
      expect(result.found && result.kind === "file" && new TextDecoder().decode(result.bytes!)).toBe("hello");
    }
    expect(transport.paths.filter((path) => path.includes("/contents/"))).toEqual(Array(4).fill(`repos/owner/tools/contents/README.md?ref=${C1}`));
  });

  test("lists a folder and the root at the commit", async () => {
    const { host: h } = host();
    expect(await read(h, "owner/tools", "docs", "v1")).toEqual({ found: true, kind: "dir", commitSha: C1, entries: [{ name: "a.md", type: "file", size: 3 }, { name: "sub", type: "dir", size: 0 }] });
  });

  test("gives a different not-found reason for a repository, a ref and a path", async () => {
    const { host: h } = host();
    expect(await read(h, "nobody/none", "README.md", "main")).toEqual({ found: false, reason: "repository-not-found" });
    expect(await read(h, "owner/tools", "README.md", "missing-branch")).toEqual({ found: false, reason: "ref-not-found" });
    expect(await read(h, "owner/tools", "no/such/path", "main")).toEqual({ found: false, reason: "path-not-found" });
  });

  test("reports an oversize file's size without its bytes", async () => {
    const { host: h } = host();
    expect(await read(h, "owner/tools", "big.bin", "main")).toEqual({ found: true, kind: "file", commitSha: C1, size: LIMIT + 1, bytes: null });
  });

  test("reads visibility from the repository endpoint", async () => {
    const { transport, host: h } = host();
    expect(await h.repositoryVisibility({ repository: "owner/secret" })).toBe("private");
    expect(await h.repositoryVisibility({ repository: "owner/tools" })).toBe("public");
    expect(transport.paths).toEqual(["repos/owner/secret", "repos/owner/tools"]);
  });
});
