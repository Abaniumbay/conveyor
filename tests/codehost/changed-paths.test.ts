import { describe, expect, test } from "bun:test";
import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { GitHubReadCache } from "../../src/plugins/github/shared/read-cache";

type File = { filename: string; previous_filename?: string; status: string };

class Script implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  pullReads = 0;
  constructor(private readonly opts: { heads?: string[]; changed?: number; files: File[] | Error; pageError?: boolean }) {}
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    if (request.path.includes("/files")) {
      if (this.opts.files instanceof Error) throw this.opts.files;
      if (this.opts.pageError) throw new GitHubTransportError("gh failed", 1, "HTTP 502");
      return this.opts.files as T;
    }
    const heads = this.opts.heads ?? ["abc123"];
    const sha = heads[Math.min(this.pullReads++, heads.length - 1)];
    return {
      number: 8, html_url: "u", state: "open", draft: true, mergeable_state: "clean",
      head: { ref: "feature", sha }, base: { ref: "main" },
      ...(this.opts.changed === undefined ? {} : { changed_files: this.opts.changed }),
    } as T;
  }
}

const added = (n: number, prefix = "src/f"): File[] =>
  Array.from({ length: n }, (_, i) => ({ filename: `${prefix}${String(i).padStart(3, "0")}.ts`, status: "added" }));
const call = (t: GitHubTransport, cache = false) =>
  new GitHubCodeHost(new GitHubAdapter(cache ? new GitHubReadCache(t as never) : t, "conveyor"))
    .listChangedPaths({ address: "owner/repo", id: "github:owner/repo#pr-8", expectedHeadSha: "abc123" });
const ok = (r: Awaited<ReturnType<typeof call>>) => { if (!r.available) throw new Error(`unavailable: ${r.reason}`); return r.paths; };

describe("GitHub listChangedPaths", () => {
  test("AC-1.1 added file", async () => {
    expect(ok(await call(new Script({ changed: 1, files: [{ filename: "src/new.ts", status: "added" }] })))).toEqual(["src/new.ts"]);
  });
  test("AC-2.1 modified file", async () => {
    expect(ok(await call(new Script({ changed: 1, files: [{ filename: "docs/guide/readme.md", status: "modified" }] })))).toEqual(["docs/guide/readme.md"]);
  });
  test("AC-3.1 deleted file", async () => {
    expect(ok(await call(new Script({ changed: 1, files: [{ filename: "src/gone.ts", status: "removed" }] })))).toEqual(["src/gone.ts"]);
  });
  const rename: File = { filename: "src/new-name.ts", previous_filename: "protected/old-name.ts", status: "renamed" };
  test("AC-4.1 rename old path", async () => {
    expect(ok(await call(new Script({ changed: 1, files: [rename] })))).toContain("protected/old-name.ts");
  });
  test("AC-5.1 rename new path, deduplicated", async () => {
    const paths = ok(await call(new Script({ changed: 2, files: [rename, { filename: "a.ts", status: "modified" }] })));
    expect([...paths].sort()).toEqual(["a.ts", "protected/old-name.ts", "src/new-name.ts"]);
  });
  test("AC-5.2 empty inventory is success", async () => {
    expect(await call(new Script({ changed: 0, files: [] }))).toEqual({ available: true, paths: [] });
  });
  test("AC-6.1 later page path included", async () => {
    const t = new Script({ changed: 101, files: [...added(100), { filename: "later/page-two.ts", status: "added" }] });
    const paths = ok(await call(t));
    expect(paths).toHaveLength(101);
    expect(paths).toContain("later/page-two.ts");
    expect(t.requests.find((r) => r.path.includes("/files"))).toMatchObject({ paginate: true });
    expect(t.requests.find((r) => r.path.includes("/files"))!.path).toStartWith("repos/owner/repo/pulls/8/files");
  });
  test("AC-6.2 later page rename both paths", async () => {
    const paths = ok(await call(new Script({ changed: 101, files: [...added(100), { filename: "p2/new.ts", previous_filename: "p2/old.ts", status: "renamed" }] })));
    expect(paths).toContain("p2/new.ts");
    expect(paths).toContain("p2/old.ts");
  });
  test("AC-7.1 head moves during read", async () => {
    expect(await call(new Script({ heads: ["abc123", "def456"], changed: 1, files: [{ filename: "a.ts", status: "added" }] }))).toEqual({ available: false, reason: "head-moved" });
  });
  test("AC-7.2 stale head", async () => {
    expect(await call(new Script({ heads: ["def456"], changed: 1, files: [{ filename: "a.ts", status: "added" }] }))).toEqual({ available: false, reason: "head-moved" });
  });
  test("AC-7.3 recheck bypasses read cache", async () => {
    const t = new Script({ heads: ["abc123", "def456"], changed: 1, files: [{ filename: "a.ts", status: "added" }] });
    expect(await call(t, true)).toEqual({ available: false, reason: "head-moved" });
    expect(t.pullReads).toBe(2);
  });
  test("AC-8.1 3000-file limit", async () => {
    expect(await call(new Script({ changed: 3001, files: added(3000) }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("AC-8.2 listing shorter than changed_files", async () => {
    expect(await call(new Script({ changed: 3, files: added(2) }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("AC-8.3 missing changed_files", async () => {
    expect(await call(new Script({ files: added(1) }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("AC-8.4 failed read", async () => {
    expect(await call(new Script({ changed: 1, files: new GitHubTransportError("gh failed", 1, "HTTP 502") }))).toEqual({ available: false, reason: "failed" });
  });
  test("AC-8.5 failure on later page discards earlier pages", async () => {
    expect(await call(new Script({ changed: 101, files: added(100), pageError: true }))).toEqual({ available: false, reason: "failed" });
  });
});
