import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { writableFolderMounts } from "../../src/isolation/writable-folders";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function git(workspace: string, ...args: string[]): void {
  expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: workspace }).exitCode).toBe(0);
}

/** A worktree with a tracked file, a link out of it, a link into Git metadata, a file and a scratch folder. */
async function worktree() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "conveyor-writable-folders-")));
  roots.push(root);
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  const scratch = path.join(root, "scratch");
  await Promise.all([mkdir(path.join(workspace, "docs"), { recursive: true }), mkdir(outside), mkdir(scratch)]);
  await writeFile(path.join(workspace, "docs", "a.txt"), "original");
  await writeFile(path.join(workspace, "f"), "file");
  git(workspace, "init", "-q");
  git(workspace, "add", "docs/a.txt");
  git(workspace, "commit", "-qm", "init");
  await symlink(outside, path.join(workspace, "link"));
  await symlink(path.join(workspace, ".git", "hooks"), path.join(workspace, "gitlink"));
  return { root, workspace, outside, scratch };
}

describe("the writable folders of a run", () => {
  test("AC-5.2: a folder outside the worktree, Git metadata, a link or a file on the way is refused with its reason", async () => {
    const w = await worktree();
    const refused = (entry: string) => {
      try {
        writableFolderMounts({ workspace: w.workspace, scratch: w.scratch, folders: [entry] });
      } catch (error) {
        return (error as Error).message;
      }
      return "not refused";
    };
    const prefix = (entry: string) => `agent filesystem: writable folder ${entry} `;
    expect(refused("../x")).toBe(`${prefix("../x")}is not a folder inside the worktree`);
    expect(refused("/abs")).toBe(`${prefix("/abs")}is not a folder inside the worktree`);
    expect(refused(".git/hooks")).toBe(`${prefix(".git/hooks")}is Git metadata of the worktree, which a server may never write`);
    expect(refused("a/.git")).toBe(`${prefix("a/.git")}is Git metadata of the worktree, which a server may never write`);
    expect(refused("link")).toBe(`${prefix("link")}follows a symbolic link to ${w.outside}, outside the worktree`);
    expect(refused("gitlink")).toBe(`${prefix("gitlink")}follows a symbolic link into Git metadata (${path.join(w.workspace, ".git", "hooks")})`);
    expect(refused("f/sub")).toBe(`${prefix("f/sub")}is not a directory (f is a file)`);
  });

  test("AC-5.2: a folder over tracked files is backed by a private directory, another by its own path, and a plan only checks", async () => {
    const w = await worktree();
    const mounts = writableFolderMounts({ workspace: w.workspace, scratch: w.scratch, folders: ["docs", ".cache/x"] });
    expect(mounts).toEqual([
      { folder: "docs", source: path.join(w.scratch, "writable-folders", "docs"), target: path.join(w.workspace, "docs") },
      { folder: ".cache/x", source: path.join(w.workspace, ".cache", "x"), target: path.join(w.workspace, ".cache", "x") },
    ]);
    expect(existsSync(path.join(w.scratch, "writable-folders", "docs"))).toBe(true);
    expect(existsSync(path.join(w.workspace, ".cache", "x"))).toBe(true);

    const fresh = await worktree();
    const unprepared = writableFolderMounts({ workspace: fresh.workspace, scratch: fresh.scratch, folders: ["docs", ".cache/x"], unprepared: true });
    expect(unprepared.map(({ source }) => source)).toEqual([path.join(fresh.workspace, "docs"), path.join(fresh.workspace, ".cache", "x")]);
    expect(existsSync(path.join(fresh.workspace, ".cache"))).toBe(false);
    expect(existsSync(path.join(fresh.scratch, "writable-folders"))).toBe(false);
  });
});
