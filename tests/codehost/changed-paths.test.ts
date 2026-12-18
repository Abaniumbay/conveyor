import { describe, expect, test } from "bun:test";
import { GitHubCodeHost } from "../../src/plugins/github/code/codehost";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { GitHubReadCache } from "../../src/plugins/github/shared/read-cache";

type File = { filename: string; previous_filename?: string; status: string };

class Script implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  readonly order: string[] = [];
  pullReads = 0;
  constructor(
    private readonly opts: {
      heads?: string[];
      bases?: string[];
      updated?: string[];
      pull?: (i: number) => unknown;
      changed?: number;
      files: unknown;
      pageError?: boolean;
      throwOnFiles?: Error;
    },
  ) {}
  private page(n: number): unknown[] {
    return (this.opts.files as unknown[]).slice((n - 1) * 100, n * 100);
  }
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    if (request.path.includes("/files")) {
      this.order.push("files");
      if (this.opts.throwOnFiles) throw this.opts.throwOnFiles;
      if (!Array.isArray(this.opts.files)) return this.opts.files as T;
      if (request.paginate) {
        const pages: unknown[][] = [];
        for (let n = 1; this.page(n).length > 0; n++) {
          if (this.opts.pageError && n === 2) throw new GitHubTransportError("gh failed", 1, "HTTP 502");
          pages.push(this.page(n));
        }
        return pages.flat() as T;
      }
      const n = Number(/page=(\d+)/.exec(request.path)?.[1] ?? 1);
      if (this.opts.pageError && n === 2) throw new GitHubTransportError("gh failed", 1, "HTTP 502");
      return this.page(n) as T;
    }
    this.order.push("pull");
    const heads = this.opts.heads ?? ["abc123"];
    const bases = this.opts.bases ?? ["base1"];
    const i = this.pullReads++;
    if (this.opts.pull) return this.opts.pull(i) as T;
    const updated = this.opts.updated ?? ["t1"];
    return {
      updated_at: updated[Math.min(i, updated.length - 1)],
      number: 8, html_url: "u", state: "open", draft: true, mergeable_state: "clean",
      head: { ref: "feature", sha: heads[Math.min(i, heads.length - 1)] },
      base: { ref: "main", sha: bases[Math.min(i, bases.length - 1)] },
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
    expect(paths).toContain("src/f000.ts");
    expect(t.requests.find((r) => r.path.includes("/files"))).toMatchObject({ paginate: true });
    expect(t.requests.find((r) => r.path.includes("/files"))!.path).toStartWith("repos/owner/repo/pulls/8/files");
  });
  test("AC-6.2 later page rename both paths", async () => {
    const paths = ok(await call(new Script({ changed: 101, files: [...added(100), { filename: "p2/new.ts", previous_filename: "p2/old.ts", status: "renamed" }] })));
    expect(paths).toContain("p2/new.ts");
    expect(paths).toContain("p2/old.ts");
  });
  test("AC-7.1 head moves during read", async () => {
    const t = new Script({ heads: ["abc123", "def456"], changed: 1, files: [{ filename: "a.ts", status: "added" }] });
    expect(await call(t)).toEqual({ available: false, reason: "head-moved" });
    expect(t.order).toEqual(["pull", "files", "pull"]);
  });
  test("head that moves and returns is unavailable", async () => {
    const t = new Script({ updated: ["t1", "t2"], changed: 1, files: [{ filename: "a.ts", status: "added" }] });
    expect(await call(t)).toEqual({ available: false, reason: "head-moved" });
  });
  test("base moving during read is unavailable", async () => {
    const t = new Script({ bases: ["b1", "b2"], changed: 1, files: [{ filename: "a.ts", status: "added" }] });
    expect(await call(t)).toEqual({ available: false, reason: "head-moved" });
  });
  test("AC-7.2 stale head", async () => {
    expect(await call(new Script({ heads: ["def456"], changed: 1, files: [{ filename: "a.ts", status: "added" }] }))).toEqual({ available: false, reason: "head-moved" });
  });
  test("AC-7.3 recheck bypasses read cache", async () => {
    const t = new Script({ heads: ["abc123", "def456"], changed: 1, files: [{ filename: "a.ts", status: "added" }] });
    expect(await call(t, true)).toEqual({ available: false, reason: "head-moved" });
    expect(t.pullReads).toBe(2);
    expect(t.order).toEqual(["pull", "files", "pull"]);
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
    expect(await call(new Script({ changed: 1, files: [], throwOnFiles: new GitHubTransportError("gh failed", 1, "HTTP 502") }))).toEqual({ available: false, reason: "failed" });
  });
  test("AC-8.5 failure on later page discards earlier pages", async () => {
    expect(await call(new Script({ changed: 101, files: added(101), pageError: true }))).toEqual({ available: false, reason: "failed" });
  });
});

describe("GitHub listChangedPaths validation", () => {
  const one = { changed: 1 };
  test("shared path deduplicated across rename and file", async () => {
    const paths = ok(await call(new Script({ changed: 2, files: [
      { filename: "new.ts", previous_filename: "shared.ts", status: "renamed" },
      { filename: "shared.ts", status: "removed" },
    ] })));
    expect([...paths].sort()).toEqual(["new.ts", "shared.ts"]);
  });
  test("non-array listing is unavailable", async () => {
    expect(await call(new Script({ changed: 0, files: null }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("entry without filename is unavailable", async () => {
    expect(await call(new Script({ ...one, files: [{}] }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("rename without previous filename is unavailable", async () => {
    expect(await call(new Script({ ...one, files: [{ filename: "n.ts", status: "renamed" }] }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("repeated file row is unavailable", async () => {
    const files = [...added(100), added(100)[99]];
    expect(await call(new Script({ changed: 101, files }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("null pull is unavailable", async () => {
    expect(await call(new Script({ ...one, files: added(1), pull: () => null }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("pull without base sha is unavailable", async () => {
    const pull = () => ({ number: 8, html_url: "u", state: "open", head: { ref: "f", sha: "abc123" }, base: { ref: "main" }, changed_files: 1 });
    expect(await call(new Script({ ...one, files: added(1), pull }))).toEqual({ available: false, reason: "incomplete" });
  });
  for (const filename of ["./protected/approval.ts", "a/../b.ts", "a//b.ts", "dir/", "a/./b.ts"]) {
    test(`non-canonical path ${filename} is unavailable`, async () => {
      expect(await call(new Script({ ...one, files: [{ filename, status: "added" }] }))).toEqual({ available: false, reason: "incomplete" });
    });
  }
  test("non-canonical previous path is unavailable", async () => {
    expect(await call(new Script({ ...one, files: [{ filename: "n.ts", previous_filename: "./o.ts", status: "renamed" }] }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("unrecognized status is unavailable", async () => {
    expect(await call(new Script({ ...one, files: [{ filename: "new.ts", status: "unexpected" }] }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("nested row array is unavailable, not an empty inventory", async () => {
    expect(await call(new Script({ changed: 0, files: [[]] }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("same-second head change and reset with a different diff is unavailable", async () => {
    const pull = (i: number) => ({ number: 8, html_url: "u", state: "open", head: { ref: "f", sha: "abc123" }, base: { ref: "main", sha: "b" }, changed_files: 1, updated_at: "t1", additions: i === 0 ? 1 : 9 });
    expect(await call(new Script({ ...one, files: added(1), pull }))).toEqual({ available: false, reason: "head-moved" });
  });
  test("rows listed for another head are unavailable even when pull metadata is identical", async () => {
    const contents_url = (sha: string) => `https://api.github.com/repos/owner/repo/contents/a.ts?ref=${sha}`;
    const stale = [{ filename: "a.ts", status: "added", contents_url: contents_url("def456") }];
    expect(await call(new Script({ ...one, files: stale }))).toEqual({ available: false, reason: "head-moved" });
    const fresh = [{ filename: "a.ts", status: "added", contents_url: contents_url("abc123") }];
    expect(await call(new Script({ ...one, files: fresh }))).toEqual({ available: true, paths: ["a.ts"] });
  });
  test("row without status is unavailable", async () => {
    expect(await call(new Script({ ...one, files: [{ filename: "moved.ts" }] }))).toEqual({ available: false, reason: "incomplete" });
  });
  test("plain Error from transport is unavailable", async () => {
    expect(await call(new Script({ ...one, files: [], throwOnFiles: new Error("spawn gh ENOENT") }))).toEqual({ available: false, reason: "failed" });
  });
  test("decoding failure is unavailable", async () => {
    expect(await call(new Script({ ...one, files: [], throwOnFiles: new SyntaxError("bad json") }))).toEqual({ available: false, reason: "failed" });
  });
  test("overlapping read does not reuse another read's in-flight files", async () => {
    const deferred = () => { let go!: () => void; const p = new Promise<void>((r) => (go = r)); return { p, go }; };
    const aFiles = deferred();
    const aFilesAsked = deferred();
    const bPull = deferred();
    const bPullAsked = deferred();
    let pulls = 0;
    let filesCalls = 0;
    const transport: GitHubTransport = {
      async request<T>(request: GitHubTransportRequest): Promise<T> {
        if (request.path.includes("/files")) {
          const n = ++filesCalls;
          if (n === 1) { aFilesAsked.go(); await aFiles.p; bPull.go(); }
          return [{ filename: n === 1 ? "a.ts" : "b.ts", status: "added" }] as T;
        }
        const n = ++pulls;
        // Read 1 is B's first pull: hold it while A reads its pull and requests its listing.
        if (n === 1) { bPullAsked.go(); await bPull.p; }
        const sha = n === 1 || n === 4 ? "def456" : "abc123";
        return { number: 8, html_url: "u", state: "open", draft: true, head: { ref: "f", sha }, base: { ref: "main", sha: "b" }, changed_files: 1 } as T;
      },
    };
    const host = new GitHubCodeHost(new GitHubAdapter(new GitHubReadCache(transport as never), "conveyor"));
    const input = { address: "owner/repo", id: "github:owner/repo#pr-8" };
    const second = host.listChangedPaths({ ...input, expectedHeadSha: "def456" });
    await bPullAsked.p;
    const first = host.listChangedPaths({ ...input, expectedHeadSha: "abc123" });
    await aFilesAsked.p;
    // B proceeds while A's stale listing is still in flight; B must not reuse it.
    // A's listing completes and B's held pull is released in the same step, so A's listing is
    // cached when B asks for its own.
    aFiles.go();
    expect(ok(await second)).toEqual(["b.ts"]);
    expect(filesCalls).toBe(2);
    await first;
  });
});
