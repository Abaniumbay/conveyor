import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { classifyUpstreamError } from "../../src/tasks/upstream-error";
import { GitPushRejectedError, cliGit, createCliGit, ensureGitExcludes } from "../../src/workspace/git";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function sh(cwd: string, ...args: string[]) {
  const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
  return out.trim();
}

test("cliGit reports status, heads and ahead/behind from local refs, and push updates origin/<branch>", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  await writeFile(path.join(work, "a"), "1");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "one");
  await sh(work, "checkout", "-b", "feat");

  expect(await cliGit.aheadBehind(work, "feat")).toBeNull();
  expect(await cliGit.revParse(work, "refs/remotes/origin/feat")).toBeNull();
  expect(await cliGit.status(work)).toEqual({ clean: true });
  await writeFile(path.join(work, "b"), "x");
  expect(await cliGit.status(work)).toEqual({ clean: false });

  await cliGit.push(work, "feat", { forceWithLease: false });
  const head = await sh(work, "rev-parse", "HEAD");
  expect(await cliGit.revParse(work, "refs/remotes/origin/feat")).toBe(head);
  expect(await cliGit.aheadBehind(work, "feat")).toEqual({ ahead: 0, behind: 0 });

  await writeFile(path.join(work, "c"), "y");
  await sh(work, "add", "c"); await sh(work, "commit", "-m", "two");
  expect(await cliGit.aheadBehind(work, "feat")).toEqual({ ahead: 1, behind: 0 });
  await cliGit.fetch(work, "origin", "feat");
});

test("cliGit lease push honors an observed head after a server-side update despite a stale tracking ref", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const server = path.join(root, "server");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  await writeFile(path.join(work, "a"), "1");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "base");
  await sh(work, "checkout", "-b", "feat");
  await cliGit.push(work, "feat", { forceWithLease: false });
  const staleHead = await sh(work, "rev-parse", "HEAD");
  await sh(root, "clone", remote, server);
  await sh(server, "checkout", "feat");
  await writeFile(path.join(server, "server"), "2");
  await sh(server, "add", "."); await sh(server, "commit", "-m", "server update");
  await sh(server, "push", "origin", "feat");
  const observedHead = await sh(server, "rev-parse", "HEAD");

  await writeFile(path.join(work, "local"), "3");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "local update");
  await cliGit.fetch(work, "origin", "feat");
  expect(await cliGit.revParse(work, observedHead)).toBe(observedHead);
  await sh(work, "rebase", observedHead);
  await sh(work, "update-ref", "refs/remotes/origin/feat", staleHead);
  expect(await cliGit.revParse(work, "refs/remotes/origin/feat")).toBe(staleHead);

  await cliGit.push(work, "feat", { forceWithLease: true, expectedRemoteHead: observedHead });
  expect(await sh(root, "--git-dir", remote, "rev-parse", "refs/heads/feat")).toBe(await sh(work, "rev-parse", "HEAD"));
});

test("cliGit identifies an observed remote head that has not been fetched as unavailable", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const server = path.join(root, "server");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  await writeFile(path.join(work, "a"), "1");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "base");
  await sh(work, "checkout", "-b", "feat");
  await cliGit.push(work, "feat", { forceWithLease: false });
  await sh(root, "clone", remote, server);
  await sh(server, "checkout", "feat");
  await writeFile(path.join(server, "server"), "2");
  await sh(server, "add", "."); await sh(server, "commit", "-m", "server update");
  await sh(server, "push", "origin", "feat");
  const observedHead = await sh(server, "rev-parse", "HEAD");

  expect(await cliGit.revParse(work, observedHead)).toBeNull();
  expect(await cliGit.missingPatchCommits(work, observedHead, "HEAD")).toBeNull();
});

test("cliGit counts a published commit rewritten by a conflict-resolving rebase as retained, and still reports a dropped one", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const work = path.join(root, "work");
  await sh(root, "init", "-b", "main", work);
  const lines = Array.from({ length: 20 }, (_, index) => String(index + 1));
  await writeFile(path.join(work, "f"), `${lines.join("\n")}\n`);
  await sh(work, "add", "."); await sh(work, "commit", "-m", "base");
  await sh(work, "checkout", "-b", "feat");
  await writeFile(path.join(work, "f"), `${lines.map((line) => line === "10" ? "ten" : line).join("\n")}\n`);
  await sh(work, "commit", "-am", "feature change");
  await writeFile(path.join(work, "g"), "extra\n");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "second");
  const published = await sh(work, "rev-parse", "HEAD");
  const featureChange = await sh(work, "rev-parse", "HEAD~1");
  await sh(work, "checkout", "main");
  await writeFile(path.join(work, "f"), `${lines.map((line) => line === "10" ? "TEN-main" : line).join("\n")}\n`);
  await sh(work, "commit", "-am", "main change on the same line");

  // Replay the branch on main, resolving the conflict by keeping the feature's line.
  await sh(work, "checkout", "-b", "rebased", "main");
  await writeFile(path.join(work, "f"), `${lines.map((line) => line === "10" ? "ten (on main)" : line).join("\n")}\n`);
  await sh(work, "commit", "-am", "feature change");
  await writeFile(path.join(work, "g"), "extra\n");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "second");

  expect(await cliGit.missingPatchCommits(work, published, "rebased")).toEqual([featureChange]);
  expect(await cliGit.missingPatchCommits(work, published, "rebased", "main")).toEqual([]);

  // The same rebase without the feature change drops it, even though main touched the same line.
  await sh(work, "checkout", "-b", "dropped", "main");
  await writeFile(path.join(work, "g"), "extra\n");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "second");
  expect(await cliGit.missingPatchCommits(work, published, "dropped", "main")).toEqual([featureChange]);
});

test("cliGit lease push rejects an unseen remote head without overwriting it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const server = path.join(root, "server");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  await writeFile(path.join(work, "a"), "1");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "base");
  await sh(work, "checkout", "-b", "feat");
  await cliGit.push(work, "feat", { forceWithLease: false });
  const observedHead = await sh(work, "rev-parse", "HEAD");
  await sh(root, "clone", remote, server);
  await sh(server, "checkout", "feat");
  await writeFile(path.join(server, "server"), "2");
  await sh(server, "add", "."); await sh(server, "commit", "-m", "server update");
  await sh(server, "push", "origin", "feat");
  const remoteHead = await sh(server, "rev-parse", "HEAD");
  await writeFile(path.join(work, "local"), "3");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "local update");

  await expect(cliGit.push(work, "feat", { forceWithLease: true, expectedRemoteHead: observedHead }))
    .rejects.toMatchObject({ currentHeadSha: remoteHead } satisfies Partial<GitPushRejectedError>);
  expect(await sh(root, "--git-dir", remote, "rev-parse", "refs/heads/feat")).toBe(remoteHead);
});

test("cliGit lease push rejects when the remote moves during the attempt", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const server = path.join(root, "server");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  await writeFile(path.join(work, "a"), "1");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "base");
  await sh(work, "checkout", "-b", "feat");
  await cliGit.push(work, "feat", { forceWithLease: false });
  const observedHead = await sh(work, "rev-parse", "HEAD");
  await sh(root, "clone", remote, server);
  await sh(server, "checkout", "feat");
  await writeFile(path.join(server, "server"), "2");
  await sh(server, "add", "."); await sh(server, "commit", "-m", "prepared move");
  const movedHead = await sh(server, "rev-parse", "HEAD");
  await sh(server, "push", "origin", "HEAD:refs/heads/prepared-move");
  await writeFile(path.join(work, "local"), "3");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "local update");
  const hook = path.join(work, ".git", "hooks", "pre-push");
  await writeFile(hook, `#!/bin/sh\ngit --git-dir="$2" update-ref refs/heads/feat ${movedHead}\n`);
  await chmod(hook, 0o755);

  await expect(cliGit.push(work, "feat", { forceWithLease: true, expectedRemoteHead: observedHead }))
    .rejects.toMatchObject({ currentHeadSha: movedHead } satisfies Partial<GitPushRejectedError>);
  expect(await sh(root, "--git-dir", remote, "rev-parse", "refs/heads/feat")).toBe(movedHead);
});

test("ensureGitExcludes keeps tool files out of every worktree's status, once, without touching tracked files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const main = path.join(root, "main");
  const linked = path.join(root, "linked");
  await sh(root, "init", "-b", "main", main);
  await writeFile(path.join(main, "a"), "1");
  await sh(main, "add", "."); await sh(main, "commit", "-m", "one");
  await sh(main, "worktree", "add", "-b", "feat", linked);
  await Bun.write(path.join(linked, ".serena", "project.yml"), "x");
  expect(await cliGit.status(linked)).toEqual({ clean: false });

  await ensureGitExcludes(linked, [".serena/"]);
  await ensureGitExcludes(linked, [".serena/", ".serena/"]);

  expect(await cliGit.status(linked)).toEqual({ clean: true });
  const exclude = await readFile(path.join(main, ".git", "info", "exclude"), "utf8");
  expect(exclude.split("\n").filter((line) => line === ".serena/")).toHaveLength(1);
  expect(await sh(main, "status", "--porcelain")).toBe("");
});

test("ensureGitExcludes does nothing outside a git checkout or without patterns", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  await ensureGitExcludes(root, [".serena/"]);
  await ensureGitExcludes(root, []);
});

test("cliGit fetch reports a branch the remote does not have, and fails for other reasons", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  await writeFile(path.join(work, "a"), "1");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "one");
  await sh(work, "push", "origin", "main");

  expect(await cliGit.fetch(work, "origin", "main")).toBe(true);
  expect(await cliGit.fetch(work, "origin", "conveyor/7-never-pushed")).toBe(false);
  await sh(work, "remote", "set-url", "origin", path.join(root, "missing.git"));
  await expect(cliGit.fetch(work, "origin", "main")).rejects.toThrow(/git fetch failed/);
});

async function hookedRemote(hookBody: string) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-git-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  await writeFile(path.join(work, "a"), "1");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "one");
  await sh(work, "checkout", "-b", "feat");
  const counter = path.join(root, "count");
  await writeFile(counter, "0");
  const hook = path.join(remote, "hooks", "pre-receive");
  await writeFile(hook, `#!/bin/sh\nn=$(cat "${counter}"); n=$((n+1)); echo $n > "${counter}"\ncat >/dev/null\n${hookBody}\n`);
  await chmod(hook, 0o755);
  return { root, remote, work, attempts: async () => Number((await readFile(counter, "utf8")).trim()) };
}

test("push retries 'fatal error in commit_refs_rules' and succeeds once GitHub recovers", async () => {
  const { work, attempts } = await hookedRemote('if [ "$n" -le 2 ]; then echo "fatal error in commit_refs_rules" >&2; exit 1; fi');
  await createCliGit({ pushRetryDelaysMs: [1, 1, 1] }).push(work, "feat", { forceWithLease: false });
  expect(await attempts()).toBe(3);
});

test("push retries an 'Internal Server Error' rejection", async () => {
  const { work, attempts } = await hookedRemote('if [ "$n" -le 1 ]; then echo "Internal Server Error" >&2; exit 1; fi');
  await createCliGit({ pushRetryDelaysMs: [1, 1] }).push(work, "feat", { forceWithLease: false });
  expect(await attempts()).toBe(2);
});

test("push rejected as non-fast-forward fails at once without retry", async () => {
  const { work, remote, root } = await hookedRemote("exit 0");
  await createCliGit({ pushRetryDelaysMs: [1, 1] }).push(work, "feat", { forceWithLease: false });
  const other = path.join(root, "other");
  await sh(root, "clone", "-b", "feat", remote, other);
  await writeFile(path.join(other, "o"), "o");
  await sh(other, "add", "."); await sh(other, "commit", "-m", "other");
  await sh(other, "push", "origin", "feat");
  await writeFile(path.join(work, "w"), "w");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "mine");
  // The git client rejects the push locally, so the remote hook cannot count attempts. A long
  // backoff makes a wrongly retried push exceed the test's own timeout instead.
  const started = Date.now();
  await expect(createCliGit({ pushRetryDelaysMs: [60_000] }).push(work, "feat", { forceWithLease: false })).rejects.toThrow(/rejected|non-fast-forward/);
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("push rejected transiently on every attempt throws a transient error after the delays run out", async () => {
  const { work, attempts } = await hookedRemote('echo "fatal error in commit_refs_rules" >&2; exit 1');
  let error: unknown;
  try { await createCliGit({ pushRetryDelaysMs: [1, 1] }).push(work, "feat", { forceWithLease: false }); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(Error);
  expect(classifyUpstreamError(error).kind).toBe("transient");
  expect(await attempts()).toBe(3);
});

/** A repository with `main` and an item branch, for the item's own committed change between two heads. */
async function itemRepository() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-item-"));
  directories.push(root);
  const work = path.join(root, "work");
  await sh(root, "init", "-b", "main", work);
  await writeFile(path.join(work, "asset.bin"), Buffer.from([0, 1, 2, 3]));
  await writeFile(path.join(work, "a.txt"), "a\n");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "base");
  // `origin/main` is what the base ref resolves to.
  await sh(work, "update-ref", "refs/remotes/origin/main", "HEAD");
  await sh(work, "checkout", "-b", "item");
  return { root, work, head: () => sh(work, "rev-parse", "HEAD") };
}

test("itemChanged: a rebase that resolves a conflict by dropping the item's binary edit is a change", async () => {
  const repo = await itemRepository();
  await writeFile(path.join(repo.work, "asset.bin"), Buffer.from([0, 1, 2, 4]));
  await sh(repo.work, "commit", "-am", "item edits the binary");
  const before = await repo.head();
  // The base edits the same binary differently; the rebase is resolved to the base's version.
  await sh(repo.work, "checkout", "-q", "main");
  await writeFile(path.join(repo.work, "asset.bin"), Buffer.from([0, 1, 2, 5]));
  await sh(repo.work, "commit", "-am", "base edits the binary");
  await sh(repo.work, "update-ref", "refs/remotes/origin/main", "HEAD");
  const base = await sh(repo.work, "rev-parse", "HEAD");
  await sh(repo.work, "checkout", "-q", "-B", "item", base);
  await sh(repo.work, "commit", "--allow-empty", "-m", "item, resolved to the base's binary");
  const result = await cliGit.itemChanged(repo.work, "main", before, await repo.head());
  expect(result).toEqual({ status: "ok", changed: true });
});

test("itemChanged: a base-only rebase is not a change, and a changed submodule pointer is one even when git is told to ignore submodules", async () => {
  const repo = await itemRepository();
  const entry = await repo.head();
  const gitlink = (sha: string) => sh(repo.work, "update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
  await gitlink("1111111111111111111111111111111111111111");
  await sh(repo.work, "commit", "-m", "item pins a dependency");
  const pinned = await repo.head();
  await sh(repo.work, "config", "diff.ignoreSubmodules", "all");
  await gitlink("2222222222222222222222222222222222222222");
  await sh(repo.work, "commit", "-m", "item moves the pin");
  expect(await cliGit.itemChanged(repo.work, "main", pinned, await repo.head())).toEqual({ status: "ok", changed: true });
  expect(await cliGit.itemChanged(repo.work, "main", entry, entry)).toEqual({ status: "ok", changed: false });
});
