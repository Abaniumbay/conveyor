// `change.codeUnchanged` over real git repositories: a bare origin, the item's clone with its branch and a second clone standing for a
// person. The stage-entry commits are recorded in a real store, as the executor records them when the item enters the stage.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { InfrastructureError } from "../../src/tasks/contract";
import { codeUnchanged, type ChangeCodeDeps } from "../../src/tasks/change-code";
import { cliGit, type GitOps } from "../../src/workspace/git";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function sh(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t.test", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_EDITOR: "true" } });
  const out = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${await new Response(child.stderr).text()}`);
  return out.trim();
}

/** `main` on a bare origin, the item's clone on branch `item` (pushed), and a second clone. */
async function scenario() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-code-"));
  directories.push(root);
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  await sh(root, "init", "--bare", "-b", "main", origin);
  await sh(root, "clone", origin, other);
  await writeFile(path.join(other, "base.txt"), "base\n");
  await writeFile(path.join(other, "asset.bin"), Buffer.from([0, 1, 2, 3]));
  await sh(other, "add", "."); await sh(other, "commit", "-m", "base");
  await sh(other, "push", "origin", "HEAD:main");
  await sh(root, "clone", origin, work);
  await sh(work, "checkout", "-b", "item");
  await writeFile(path.join(work, "feature.txt"), "feature\n");
  await sh(work, "add", "."); await sh(work, "commit", "-m", "feature");
  await sh(work, "push", "origin", "item");
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: work, configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "T", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  const enrollment = store.activateEnrollment("i1");
  store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: work, branch: "item", status: "active" });
  const head = () => sh(work, "rev-parse", "HEAD");
  return {
    root, work, other, store, head,
    /** Takes the stage's starting point from the workspace and the published branch as they are now. */
    async enter(stage = "review") {
      store.stageEntryBaselines().record("i1", { stage, worktreeHead: await head(), publishedHead: await sh(work, "ls-remote", "origin", "refs/heads/item").then((out) => out.split(/\s/)[0]!) });
    },
    async commit(name: string, content: string | Buffer, dir = work) {
      await writeFile(path.join(dir, name), content);
      await sh(dir, "add", "."); await sh(dir, "commit", "-m", `Change ${name}`);
      return sh(dir, "rev-parse", "HEAD");
    },
    async check(git: GitOps = cliGit, stage = "review") {
      const deps = { store, git, issueId: "i1", repository: { id: "repo", address: "o/r", folder: work, baseBranch: "main" } } as unknown as ChangeCodeDeps;
      return codeUnchanged.run({ instance: { id: "t", stage, idempotencyKey: "k", resumed: false }, deps, config: undefined, context: {} });
    },
  };
}

test("a check with no recorded starting point does not pass", async () => {
  const s = await scenario();
  const result = await s.check();
  expect(result.status).toBe("fail");
});

test("a starting point recorded for another stage is not this stage's", async () => {
  const s = await scenario();
  await s.enter("quality");
  expect((await s.check()).status).toBe("fail");
});

test("an unchanged item passes, and so does a commit nobody added", async () => {
  const s = await scenario();
  await s.enter();
  expect((await s.check()).status).toBe("pass");
});

test("leaving the stage ends its starting point, so a later visit cannot reuse it", async () => {
  const s = await scenario();
  const state = { issueId: "i1", feedbackCycle: 0, configHash: "h" };
  s.store.setStageState({ ...state, stageId: "review", status: "ready" });
  await s.enter();
  s.store.setStageState({ ...state, stageId: "review", status: "running" });
  expect(s.store.stageEntryBaselines().get("i1", "review")).not.toBeNull();
  s.store.setStageState({ ...state, stageId: "review", status: "ready" });
  expect(s.store.stageEntryBaselines().get("i1", "review")).not.toBeNull();
  s.store.setStageState({ ...state, stageId: "quality", status: "ready" });
  s.store.setStageState({ ...state, stageId: "review", status: "ready" });
  expect(s.store.stageEntryBaselines().get("i1", "review")).toBeNull();
  expect((await s.check()).status).toBe("fail");
});

test("a person's push before entry that the workspace never had: forcing the branch back to the workspace's head still counts", async () => {
  const s = await scenario();
  const local = await s.head();
  // A person pushes B on top of the workspace's A before the stage is entered.
  const clone = path.join(s.root, "person");
  await sh(s.root, "clone", path.join(s.root, "origin.git"), clone);
  await sh(clone, "checkout", "item");
  await s.commit("person.txt", "person\n", clone);
  await sh(clone, "push", "origin", "item");
  await s.enter();
  // During the stage the branch is forced back to A: both heads are A at the gate, but the published code changed.
  await sh(s.work, "push", "--force", "origin", "item");
  expect(await s.head()).toBe(local);
  const result = await s.check();
  expect(result.status).toBe("fail");
});

test("catching up with a branch a person pushed before entry is not a change", async () => {
  const s = await scenario();
  const clone = path.join(s.root, "person");
  await sh(s.root, "clone", path.join(s.root, "origin.git"), clone);
  await sh(clone, "checkout", "item");
  await s.commit("person.txt", "person\n", clone);
  await sh(clone, "push", "origin", "item");
  await s.enter();
  await sh(s.work, "pull", "--ff-only", "origin", "item");
  expect((await s.check()).status).toBe("pass");
});

test("an unreadable workspace head does not pass on the strength of an unchanged published head", async () => {
  const s = await scenario();
  await s.enter();
  const result = await s.check({ ...cliGit, revParse: async () => null });
  expect(result.status).toBe("fail");
});

test("a published branch that existed at entry and is gone does not pass", async () => {
  const s = await scenario();
  await s.enter();
  const result = await s.check({ ...cliGit, remoteBranchHead: async () => null });
  expect(result.status).toBe("fail");
});

test("a base-only rebase passes although the base tracking ref in this clone is stale", async () => {
  const s = await scenario();
  await s.enter();
  // A person rebases the item onto a moved main and pushes; this clone has fetched only the item's branch, not main.
  const clone = path.join(s.root, "person");
  await sh(s.root, "clone", path.join(s.root, "origin.git"), clone);
  await s.commit("base-only.txt", "base only\n", clone);
  await sh(clone, "push", "origin", "HEAD:main");
  await sh(clone, "checkout", "item");
  await sh(clone, "rebase", "origin/main");
  await sh(clone, "push", "--force", "origin", "item");
  await sh(s.work, "fetch", "origin", "+refs/heads/item:refs/remotes/origin/item");
  const rebased = await sh(clone, "rev-parse", "HEAD");
  await sh(s.work, "reset", "--hard", rebased);
  const mainBefore = await sh(s.work, "rev-parse", "origin/main");
  expect((await s.check()).status).toBe("pass");
  expect(await sh(s.work, "rev-parse", "origin/main")).not.toBe(mainBefore);
});

test("a git failure while bringing the heads up to date is an infrastructure error, not a verdict", async () => {
  const s = await scenario();
  await s.enter();
  await s.commit("changed.txt", "x\n");
  const failing: GitOps = { ...cliGit, fetch: async () => { throw new Error("git fetch failed: network is down"); } };
  await expect(s.check(failing)).rejects.toBeInstanceOf(InfrastructureError);
});

test("a change that was only committed in the workspace is named by both commits", async () => {
  const s = await scenario();
  await s.enter();
  const entry = await s.head();
  const changed = await s.commit("changed.txt", "x\n");
  const result = await s.check();
  expect(result.status).toBe("fail");
  const message = result.status === "fail" ? result.message : "";
  expect(message.indexOf(entry)).toBeGreaterThan(-1);
  expect(message.indexOf(changed)).toBeGreaterThan(message.indexOf(entry));
});
