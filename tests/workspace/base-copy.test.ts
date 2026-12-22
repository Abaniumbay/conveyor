import { afterEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile, appendFile, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { prepareBaseCopy, type BaseCopy } from "../../src/workspace/base-copy";

const directories: string[] = [];
const copies: BaseCopy[] = [];
afterEach(async () => {
  await Promise.all(copies.splice(0).map((c) => c.release()));
  await Promise.all(directories.splice(0).map(async (d) => { await Bun.spawn(["chmod", "-R", "u+rwx", d]).exited; await rm(d, { recursive: true, force: true }); }));
});

async function sh(cwd: string, ...args: string[]) {
  const p = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
  return out.trim();
}

async function put(dir: string, file: string, content: string | Uint8Array, mode?: number) {
  await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await writeFile(path.join(dir, file), content);
  if (mode !== undefined) await chmod(path.join(dir, file), mode);
}
const commit = async (work: string, message: string) => { await sh(work, "add", "-A"); await sh(work, "commit", "-m", message); return sh(work, "rev-parse", "HEAD"); };

/** A bare origin, a clone `work` with `base` files committed on main and pushed, then a feature branch. */
async function repo(base: Record<string, string | Uint8Array>, exec: string[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-base-copy-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  await sh(root, "init", "--bare", "-b", "main", remote);
  await sh(root, "clone", remote, work);
  for (const [file, content] of Object.entries(base)) await put(work, file, content, exec.includes(file) ? 0o755 : undefined);
  await put(work, ".gitignore", "node_modules/\ndist/\n");
  const mergeBase = await commit(work, "base");
  await sh(work, "push", "origin", "main");
  await sh(work, "checkout", "-b", "feat");
  return { root, remote, work, mergeBase };
}
const read = (...parts: string[]) => readFile(path.join(...parts), "utf8");
const exists = (file: string) => lstat(file).then(() => true, () => false);
const prepare = async (work: string, headSha: string, keep: string[], baseRef = "origin/main") => {
  const copy = await prepareBaseCopy({ worktree: work, headSha, baseRef, keep });
  copies.push(copy);
  return copy;
};

test("AC-1.1 a kept modified file is at head and an unlisted one at the merge base", async () => {
  const { work } = await repo({ "tests/a.test.ts": "base-a", "src/a.ts": "base-src" });
  await put(work, "tests/a.test.ts", "head-a"); await put(work, "src/a.ts", "head-src");
  const copy = await prepare(work, await commit(work, "head"), ["tests/a.test.ts"]);
  expect(await read(copy.folder, "tests/a.test.ts")).toBe("head-a");
  expect(await read(copy.folder, "src/a.ts")).toBe("base-src");
});

test("AC-1.2 a kept added file in a new nested directory and several keep entries are honoured", async () => {
  const { work } = await repo({ "tests/c.test.ts": "base-c" });
  await put(work, "tests/new/deep/b.test.ts", "head-b"); await put(work, "tests/c.test.ts", "head-c");
  const copy = await prepare(work, await commit(work, "head"), ["tests/new/deep/b.test.ts", "tests/c.test.ts"]);
  expect(await read(copy.folder, "tests/new/deep/b.test.ts")).toBe("head-b");
  expect(await read(copy.folder, "tests/c.test.ts")).toBe("head-c");
});

test("AC-1.3 kept content comes from the head, not the moved base branch", async () => {
  const { root, remote, work } = await repo({ "tests/a.test.ts": "base-a" });
  await put(work, "tests/a.test.ts", "head-a");
  const head = await commit(work, "head");
  const other = path.join(root, "other");
  await sh(root, "clone", remote, other);
  await put(other, "tests/a.test.ts", "main-tip-a");
  await commit(other, "tip"); await sh(other, "push", "origin", "main");
  await sh(work, "fetch", "origin");
  const copy = await prepare(work, head, ["tests/a.test.ts"]);
  expect(await read(copy.folder, "tests/a.test.ts")).toBe("head-a");
});

test("AC-1.4 a kept file is at the committed content despite a working edit, and a binary is byte-identical", async () => {
  const { work } = await repo({ "x": "x" });
  const bytes = new Uint8Array([0x00, 0xff, 0x10, 0x80]);
  await put(work, "tests/d.test.ts", "committed"); await put(work, "tests/fixture.bin", bytes);
  const head = await commit(work, "head");
  await put(work, "tests/d.test.ts", "uncommitted-edit");
  const copy = await prepare(work, head, ["tests/d.test.ts", "tests/fixture.bin"]);
  expect(await read(copy.folder, "tests/d.test.ts")).toBe("committed");
  expect(new Uint8Array(await readFile(path.join(copy.folder, "tests/fixture.bin")))).toEqual(bytes);
});

test("AC-2.1 a modified file outside keep is at the merge base, and mergeBase is the real merge base", async () => {
  const { root, remote, work, mergeBase } = await repo({ "src/a.ts": "m-src", "src/sub/x.ts": "m-x" });
  const other = path.join(root, "other");
  await sh(root, "clone", remote, other);
  await put(other, "src/a.ts", "main-tip-src");
  await commit(other, "tip"); await sh(other, "push", "origin", "main");
  await put(work, "src/a.ts", "head-src"); await put(work, "src/sub/x.ts", "head-x");
  const head = await commit(work, "head");
  await sh(work, "fetch", "origin");
  const copy = await prepare(work, head, ["tests/a.test.ts"].slice(0, 0));
  expect(await read(copy.folder, "src/a.ts")).toBe("m-src");
  expect(await read(copy.folder, "src/sub/x.ts")).toBe("m-x");
  expect(copy.mergeBase).toBe(await sh(work, "merge-base", head, "origin/main"));
  expect(copy.mergeBase).toBe(mergeBase);
});

test("AC-2.2 a local main that differs from origin/main does not change the result", async () => {
  const { work, mergeBase } = await repo({ "src/a.ts": "m-src" });
  await sh(work, "checkout", "main");
  await put(work, "src/a.ts", "local-main"); await commit(work, "local");
  await sh(work, "checkout", "feat");
  await put(work, "src/a.ts", "head-src");
  const copy = await prepare(work, await commit(work, "head"), []);
  expect(copy.mergeBase).toBe(mergeBase);
  expect(await read(copy.folder, "src/a.ts")).toBe("m-src");
});

test("AC-2.3 a modified binary and a flipped executable bit are restored with merge-base bytes and mode", async () => {
  const bytes = new Uint8Array([0x00, 0x01, 0xfe]);
  const { work } = await repo({ "bin/tool.bin": bytes, "scripts/run.sh": "echo base" }, ["scripts/run.sh"]);
  await put(work, "bin/tool.bin", new Uint8Array([9, 9])); await put(work, "scripts/run.sh", "echo head", 0o644);
  const copy = await prepare(work, await commit(work, "head"), ["unrelated"].slice(0, 0));
  expect(new Uint8Array(await readFile(path.join(copy.folder, "bin/tool.bin")))).toEqual(bytes);
  expect(await read(copy.folder, "scripts/run.sh")).toBe("echo base");
  expect((await stat(path.join(copy.folder, "scripts/run.sh"))).mode & 0o111).not.toBe(0);
});

test("AC-2.4 a renamed file puts the old path back and leaves the new path absent", async () => {
  const { work } = await repo({ "src/old.ts": "old" });
  await sh(work, "mv", "src/old.ts", "src/renamed.ts");
  await put(work, "src/renamed.ts", "edited");
  const copy = await prepare(work, await commit(work, "head"), []);
  expect(await read(copy.folder, "src/old.ts")).toBe("old");
  expect(await exists(path.join(copy.folder, "src/renamed.ts"))).toBe(false);
});

test("AC-3.1 a deleted tracked file is present with merge-base content", async () => {
  const { work } = await repo({ "src/gone.ts": "m-gone" });
  await sh(work, "rm", "src/gone.ts");
  const copy = await prepare(work, await commit(work, "head"), []);
  expect(await read(copy.folder, "src/gone.ts")).toBe("m-gone");
});

test("AC-3.2 a deleted directory comes back with its nested files", async () => {
  const { work } = await repo({ "lib/x/one.ts": "one", "lib/x/y/two.ts": "two" });
  await sh(work, "rm", "-r", "lib/x");
  const copy = await prepare(work, await commit(work, "head"), []);
  expect(await read(copy.folder, "lib/x/one.ts")).toBe("one");
  expect(await read(copy.folder, "lib/x/y/two.ts")).toBe("two");
});

test("AC-4.1 added files outside keep are absent and unchanged files are present", async () => {
  const { work } = await repo({ "src/stable.ts": "stable" });
  await put(work, "src/new.ts", "n"); await put(work, "src/newdir/n.ts", "n");
  const copy = await prepare(work, await commit(work, "head"), []);
  expect(await exists(path.join(copy.folder, "src/new.ts"))).toBe(false);
  expect(await exists(path.join(copy.folder, "src/newdir/n.ts"))).toBe(false);
  expect(await read(copy.folder, "src/stable.ts")).toBe("stable");
});

test("AC-4.2 added files stay absent when edited or staged after the head commit", async () => {
  const { work } = await repo({ "src/stable.ts": "stable" });
  await put(work, "src/new.ts", "n");
  const head = await commit(work, "head");
  await put(work, "src/new.ts", "edited"); await put(work, "src/staged.ts", "s"); await sh(work, "add", "src/staged.ts");
  const copy = await prepare(work, head, []);
  expect(await exists(path.join(copy.folder, "src/new.ts"))).toBe(false);
  expect(await exists(path.join(copy.folder, "src/staged.ts"))).toBe(false);
});

async function ignoredRepo() {
  const r = await repo({ "src/a.ts": "a" });
  await mkdir(path.join(r.work, ".git/info"), { recursive: true });
  await appendFile(path.join(r.work, ".git/info/exclude"), ".cache/\n");
  await put(r.work, "node_modules/pkg/index.js", "module.exports=1");
  await put(r.work, "node_modules/pkg/cli.js", "cli");
  await put(r.work, "node_modules/.bin/real", "#!/bin/sh", 0o755);
  await symlink("../pkg/cli.js", path.join(r.work, "node_modules/.bin/tool"));
  await put(r.work, "dist/out.bin", new Uint8Array([0, 1, 2, 255]));
  await put(r.work, ".cache/c.json", "{}");
  await put(r.work, "src/a.ts", "head");
  const head = await commit(r.work, "head");
  return { ...r, head };
}

test("AC-5.1 ignored files from .gitignore and info/exclude are copied byte-identical, keeping the executable bit", async () => {
  const { work, head } = await ignoredRepo();
  const copy = await prepare(work, head, []);
  expect(await read(copy.folder, "node_modules/pkg/index.js")).toBe("module.exports=1");
  expect(new Uint8Array(await readFile(path.join(copy.folder, "dist/out.bin")))).toEqual(new Uint8Array([0, 1, 2, 255]));
  expect(await read(copy.folder, ".cache/c.json")).toBe("{}");
  expect((await stat(path.join(copy.folder, "node_modules/.bin/real"))).mode & 0o111).not.toBe(0);
});

test("AC-5.2 a relative symlink in an ignored folder is still a resolving symlink", async () => {
  const { work, head } = await ignoredRepo();
  const copy = await prepare(work, head, []);
  const link = path.join(copy.folder, "node_modules/.bin/tool");
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await readlink(link)).toBe("../pkg/cli.js");
  expect(await read(link)).toBe("cli");
});

test("AC-5.3 writing to an ignored file in the copy does not change the worktree", async () => {
  const { work, head } = await ignoredRepo();
  const copy = await prepare(work, head, []);
  const binary = new Uint8Array(await readFile(path.join(work, "dist/out.bin")));
  await writeFile(path.join(copy.folder, "node_modules/pkg/index.js"), "changed");
  await truncate(path.join(copy.folder, "node_modules/pkg/index.js"), 0);
  await appendFile(path.join(copy.folder, "dist/out.bin"), "more");
  expect(await read(work, "node_modules/pkg/index.js")).toBe("module.exports=1");
  expect(new Uint8Array(await readFile(path.join(work, "dist/out.bin")))).toEqual(binary);
});

async function snapshot(work: string) {
  const files: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (full === path.join(work, ".git")) continue;
      if (entry.isDirectory()) await walk(full);
      else files[path.relative(work, full)] = `${(await lstat(full)).mode}:${entry.isSymbolicLink() ? await readlink(full) : (await readFile(full)).toString("hex")}`;
    }
  };
  await walk(work);
  return {
    head: await sh(work, "rev-parse", "HEAD"), status: await sh(work, "status", "--porcelain=v2", "--branch"), staged: await sh(work, "ls-files", "-s"),
    index: (await readFile(path.join(work, ".git/index"))).toString("hex"), files,
  };
}

test("AC-6.1 a dirty worktree is unchanged while the copy exists and after release", async () => {
  const { work } = await repo({ "src/a.ts": "a", "src/del.ts": "d", "src/mod.ts": "m", "tests/t.test.ts": "t" });
  await put(work, "src/a.ts", "head"); await put(work, "tests/t.test.ts", "head-t"); await put(work, "tests/added.test.ts", "added");
  await sh(work, "rm", "src/del.ts");
  const head = await commit(work, "head");
  await put(work, "src/mod.ts", "unstaged"); await put(work, "staged.ts", "s"); await sh(work, "add", "staged.ts");
  await put(work, "untracked.txt", "u"); await put(work, "node_modules/p.js", "p");
  const before = await snapshot(work);
  const copy = await prepare(work, head, ["tests/t.test.ts", "tests/added.test.ts"]);
  expect(await snapshot(work)).toEqual(before);
  await copy.release();
  expect(await snapshot(work)).toEqual(before);
});

test("AC-6.2 the copy is outside the worktree and does not show in git status", async () => {
  const { work } = await repo({ "src/a.ts": "a" });
  await put(work, "src/a.ts", "b");
  const head = await commit(work, "head");
  const before = await sh(work, "status", "--porcelain", "--ignored");
  const copy = await prepare(work, head, []);
  expect(path.relative(work, copy.folder).startsWith("..")).toBe(true);
  expect(await sh(work, "status", "--porcelain", "--ignored")).toBe(before);
});

test("AC-6.3 hooks and filter drivers never run", async () => {
  const { root, work } = await repo({ "a.txt": "base\n" });
  const marker = path.join(root, "marker");
  for (const hook of ["post-checkout", "reference-transaction"]) await put(work, `.git/hooks/${hook}`, `#!/bin/sh\necho ${hook} >> ${marker}\n`, 0o755);
  await sh(work, "config", "filter.mark.smudge", `sh -c 'echo smudge >> ${marker}; cat'`);
  await sh(work, "config", "filter.mark.clean", `sh -c 'echo clean >> ${marker}; cat'`);
  await put(work, ".gitattributes", "*.txt filter=mark\n");
  await put(work, "a.txt", "head\n");
  const head = await commit(work, "head");
  await rm(marker, { force: true });
  const before = await snapshot(work);
  await rm(marker, { force: true }); // the snapshot's own git status may run the clean filter
  const kept = await prepare(work, head, ["a.txt"]);
  expect(await read(kept.folder, "a.txt")).toBe("head\n");
  await kept.release();
  const unkept = await prepare(work, head, []);
  expect(await read(unkept.folder, "a.txt")).toBe("base\n");
  await unkept.release();
  expect(await exists(marker) ? await read(marker) : "").toBe("");
  expect(await snapshot(work)).toEqual(before);
});

test("AC-6.4 an unknown base, a non-commit head and a missing keep path reject and leave nothing behind", async () => {
  const { work } = await repo({ "src/a.ts": "a" });
  await put(work, "src/a.ts", "b");
  const head = await commit(work, "head");
  const before = await snapshot(work);
  await expect(prepareBaseCopy({ worktree: work, headSha: head, baseRef: "origin/nope", keep: [] })).rejects.toThrow("origin/nope");
  await expect(prepareBaseCopy({ worktree: work, headSha: "0".repeat(40), baseRef: "origin/main", keep: [] })).rejects.toThrow("not a commit");
  await expect(prepareBaseCopy({ worktree: work, headSha: head, baseRef: "origin/main", keep: ["tests/missing.test.ts"] })).rejects.toThrow("tests/missing.test.ts");
  const parent = `${work}.tmp/base-copy`;
  expect(await exists(parent) ? await readdir(parent) : []).toEqual([]);
  expect(await snapshot(work)).toEqual(before);
});

test("AC-7.1 release removes the folder and leaves the worktree's ignored files", async () => {
  const { work, head } = await ignoredRepo();
  const copy = await prepare(work, head, []);
  expect((await stat(copy.folder)).isDirectory()).toBe(true);
  await copy.release();
  await expect(stat(copy.folder)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await read(work, "node_modules/pkg/index.js")).toBe("module.exports=1");
});

test("AC-7.2 release removes read-only folders and files created by tests", async () => {
  const { work, head } = await ignoredRepo();
  const copy = await prepare(work, head, []);
  await chmod(path.join(copy.folder, "node_modules/pkg/index.js"), 0o444);
  await chmod(path.join(copy.folder, "node_modules/pkg"), 0o555);
  await put(copy.folder, "coverage/out.json", "{}");
  await copy.release();
  await expect(stat(copy.folder)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await read(work, "node_modules/pkg/index.js")).toBe("module.exports=1");
});

test("AC-7.3 releasing twice is harmless and does not remove a later copy", async () => {
  const { work, head } = await ignoredRepo();
  const first = await prepare(work, head, []);
  await first.release();
  const second = await prepare(work, head, []);
  await first.release();
  expect(await read(second.folder, "node_modules/pkg/index.js")).toBe("module.exports=1");
});
