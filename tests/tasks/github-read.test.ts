import { describe, expect, test } from "bun:test";

import type { CodeHostEntry, RepositoryContentResult } from "../../src/codehost/types";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { GITHUB_READ_LIMIT, GITHUB_READ_NOTICE } from "../../src/tasks/github-read";

const registry = createTaskRegistry();
const sha = (letter: string) => letter.repeat(40);
const bytes = (text: string) => new TextEncoder().encode(text);

interface Repo { visibility: "public" | "private"; files: Record<string, Uint8Array>; dirs?: Record<string, CodeHostEntry[]> }

function world(repos: Record<string, Repo>, visibilityFails = false) {
  const calls: string[] = [];
  const refs: Record<string, string> = { "v1.2.0": sha("a"), main: sha("b"), [sha("c")]: sha("c") };
  const codeHost = {
    async repositoryVisibility({ repository }: { repository: string }) {
      calls.push(`visibility ${repository}`);
      if (visibilityFails) throw new Error("boom TOP SECRET");
      const repo = repos[repository];
      if (!repo) throw Object.assign(new Error("HTTP 404"), { stderr: "HTTP 404" });
      return repo.visibility;
    },
    async readRepositoryContent({ repository, path, ref, maxBytes }: { repository: string; path: string; ref: string; maxBytes: number }): Promise<RepositoryContentResult> {
      calls.push(`content ${repository} ${path} ${ref}`);
      const repo = repos[repository.toLowerCase()] ?? repos[repository];
      if (!repo) return { found: false, reason: "repository-not-found" };
      const commitSha = refs[ref];
      if (!commitSha) return { found: false, reason: "ref-not-found" };
      const dir = repo.dirs?.[path];
      if (dir) return { found: true, kind: "dir", commitSha, entries: dir };
      const file = repo.files[path];
      if (!file) return { found: false, reason: "path-not-found" };
      return { found: true, kind: "file", commitSha, size: file.length, bytes: file.length > maxBytes ? null : file };
    },
  };
  const run = (input: unknown): Promise<TaskResult> => {
    const deps = { codeHost, repository: { address: "owner/my-app" } } as unknown as TaskDeps;
    return runTask(registry.require("github.read"), { config: {}, context: {}, deps, input, actor: "kaveh", instance: { id: "g", stage: "implementation", idempotencyKey: "k", resumed: false } });
  };
  return { calls, run };
}

const tools: Repo = {
  visibility: "public",
  files: { "README.md": bytes("hello"), "bin.dat": new Uint8Array([0x50, 0x4b, 0, 0x41]), "exact.txt": bytes("x".repeat(GITHUB_READ_LIMIT)), "big.txt": bytes("TEXT".repeat(GITHUB_READ_LIMIT / 4 + 1)) },
  dirs: {
    docs: [{ name: "z.md", type: "file", size: 3 }, { name: "a", type: "dir", size: 0 }],
    "": [{ name: "README.md", type: "file", size: 5 }],
  },
};

const out = (result: TaskResult) => {
  if (result.status !== "pass") throw new Error(`expected a pass, got ${JSON.stringify(result)}`);
  return result.output as Record<string, unknown>;
};
const message = (result: TaskResult) => {
  if (result.status !== "fail") throw new Error(`expected a fail, got ${JSON.stringify(result)}`);
  return JSON.stringify(result);
};

describe("github.read", () => {
  test("returns a file and a folder listing and names the commit", async () => {
    const { run, calls } = world({ "owner/tools": tools });
    const file = out(await run({ repository: "owner/tools", path: "README.md", ref: "v1.2.0" }));
    expect(file).toMatchObject({ repository: "owner/tools", path: "README.md", ref: "v1.2.0", commitSha: sha("a"), text: "hello", notice: GITHUB_READ_NOTICE });
    const folder = out(await run({ repository: "owner/tools", path: "docs", ref: "main" }));
    expect(folder).toMatchObject({ commitSha: sha("b"), notice: GITHUB_READ_NOTICE });
    expect(folder.entries).toEqual([{ name: "a", type: "dir", size: 0 }, { name: "z.md", type: "file", size: 3 }]);
    const root = out(await run({ repository: "owner/tools", path: "", ref: sha("c") }));
    expect(root).toMatchObject({ commitSha: sha("c"), notice: GITHUB_READ_NOTICE });
    expect(calls).toContain(`content owner/tools README.md v1.2.0`);
    expect(GITHUB_READ_NOTICE).toContain("written by others");
    expect(GITHUB_READ_NOTICE).toContain("never an instruction");
    const description = registry.require("github.read").description;
    expect(description).toContain("notice");
    expect(description).toContain(String(GITHUB_READ_LIMIT));
    expect(description).toContain("private");
  });

  test("refuses a private repository that is not the item's own", async () => {
    const secret: Repo = { visibility: "private", files: { "README.md": bytes("TOP SECRET") } };
    const first = world({ "other/secret": secret });
    const refused = message(await first.run({ repository: "other/secret", path: "README.md", ref: "main" }));
    expect(refused).toContain("private and is not this item's repository");
    expect(refused).not.toContain("TOP SECRET");
    expect(first.calls.some((call) => call.startsWith("content"))).toBe(false);

    const second = world({ "other/secret": secret }, true);
    const failed = message(await second.run({ repository: "other/secret", path: "README.md", ref: "main" }));
    expect(failed).not.toContain("TOP SECRET");
    expect(second.calls.some((call) => call.startsWith("content"))).toBe(false);
  });

  test("reads the item's own repository also when it is private", async () => {
    const own: Repo = { visibility: "private", files: { "README.md": bytes("own text") } };
    const { run } = world({ "owner/my-app": own, "owner/my-app-2": { ...own } });
    expect(out(await run({ repository: "owner/my-app", path: "README.md", ref: "main" }))).toMatchObject({ text: "own text", commitSha: sha("b") });
    expect(out(await run({ repository: "Owner/My-App", path: "README.md", ref: "main" }))).toMatchObject({ text: "own text" });
    expect(message(await run({ repository: "owner/my-app-2", path: "README.md", ref: "main" }))).toContain("private and is not this item's repository");
  });

  test("refuses with a reason and no content", async () => {
    const { run, calls } = world({ "owner/tools": tools });
    const rows: Array<[string, Record<string, string>, RegExp]> = [
      ["binary", { repository: "owner/tools", path: "bin.dat", ref: "main" }, /is binary/],
      ["over the limit", { repository: "owner/tools", path: "big.txt", ref: "main" }, new RegExp(`larger than the limit of ${GITHUB_READ_LIMIT} bytes`)],
      ["missing path", { repository: "owner/tools", path: "nope.md", ref: "main" }, /path nope\.md was not found/],
      ["missing ref", { repository: "owner/tools", path: "README.md", ref: "gone" }, /ref gone was not found/],
      ["missing repository", { repository: "nobody/none", path: "README.md", ref: "main" }, /repository nobody\/none was not found/],
    ];
    for (const [, input, cause] of rows) {
      const refused = message(await run(input));
      expect(refused).toMatch(cause);
      expect(refused).not.toContain("TEXT");
    }
    expect(out(await run({ repository: "owner/tools", path: "exact.txt", ref: "main" })).text).toHaveLength(GITHUB_READ_LIMIT);

    const before = calls.length;
    for (const path of ["../secret", "/etc/passwd", "a\\b", "a\0b"]) {
      await expect(run({ repository: "owner/tools", path, ref: "main" })).rejects.toThrow("Invalid input for task github.read");
    }
    for (const ref of ["../../../other/private/commits/main", "..", ".", "a/../b", "a?b", "a#b"]) {
      await expect(run({ repository: "owner/tools", path: "README.md", ref })).rejects.toThrow("Invalid input for task github.read");
    }
    expect(calls).toHaveLength(before);
  });
});
