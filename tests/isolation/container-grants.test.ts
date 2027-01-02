import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { containerGrantMounts, type ContainerGrants } from "../../src/isolation/container-grants";
import { CONTAINER_WORKSPACE } from "../../src/isolation/container-launch";
import { startScriptConfinement } from "../../src/isolation/script-launch";
import { ENGINES, fakeEngines, IMAGE, mountsOf } from "../support/fake-container-engine";

const roots: string[] = [];
const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A working folder, a protected service location with a document, a configuration folder and a symlink to the protected one. */
async function world() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "conveyor-grants-")));
  roots.push(root);
  const folder = path.join(root, "work");
  const protectedDir = path.join(root, "service", "data");
  const config = path.join(root, "config");
  const extra = path.join(root, "extra");
  const toolchain = path.join(root, "toolchain");
  for (const directory of [folder, protectedDir, path.join(config, "assets"), extra, toolchain]) await mkdir(directory, { recursive: true });
  await writeFile(path.join(protectedDir, "conveyor.db"), "db");
  await writeFile(path.join(config, "conveyor.yaml"), "secret");
  await writeFile(path.join(config, "assets", "data.json"), "{}");
  await symlink(protectedDir, path.join(root, "innocent"));
  const grants = (over: Partial<ContainerGrants> = {}): ContainerGrants => ({
    folder, writableRoots: [], toolchainPaths: [], readableFiles: [],
    protectedLocations: [protectedDir, path.join(config, "conveyor.yaml")], configurationFolders: [config], ...over,
  });
  return { root, folder, protectedDir, config, extra, toolchain, grants };
}

describe("the grants of a container launch", () => {
  test("AC-5.1: a grant never replaces a fixed mount of the sandbox", async () => {
    const w = await world();
    for (const fixed of ["/tmp", "/usr/lib"]) {
      expect(() => containerGrantMounts(w.grants({ writableRoots: [fixed] }))).toThrow(`script writable root "${fixed}" would replace a fixed mount of the sandbox`);
    }
    expect(() => containerGrantMounts(w.grants({ toolchainPaths: ["/"] }))).toThrow('script toolchain path "/" would replace a fixed mount of the sandbox');
  });

  test("AC-5.1: a symlink to a protected location does not bypass it", async () => {
    const w = await world();
    const link = path.join(w.root, "innocent");
    expect(() => containerGrantMounts(w.grants({ writableRoots: [link] }))).toThrow(` (resolves to ${w.protectedDir}) would expose the protected service location ${w.protectedDir}`);
    expect(() => containerGrantMounts(w.grants({ writableRoots: [w.protectedDir] }))).toThrow(`would expose the protected service location ${w.protectedDir}`);
  });

  test("AC-5.1: a directory grant may not contain the configuration folder", async () => {
    const w = await world();
    expect(() => containerGrantMounts(w.grants({ protectedLocations: [], writableRoots: [w.root] }))).toThrow(`would expose the configuration folder ${w.config}`);
    expect(() => containerGrantMounts(w.grants({ protectedLocations: [], toolchainPaths: [w.root] }))).toThrow(`would expose the configuration folder ${w.config}`);
  });

  test("AC-5.1: a toolchain path that overlaps the run's own paths or cannot be mounted is refused", async () => {
    const w = await world();
    const nested = path.join(w.extra, "nested");
    await mkdir(nested);
    expect(() => containerGrantMounts(w.grants({ protectedLocations: [], configurationFolders: [], toolchainPaths: [w.root] }))).toThrow(`agent toolchain path ${w.root} overlaps run path ${w.folder}`);
    expect(() => containerGrantMounts(w.grants({ writableRoots: [nested], toolchainPaths: [w.extra] }))).toThrow(`agent toolchain path ${w.extra} overlaps run path ${nested}`);
    const missing = path.join(w.root, "no-toolchain");
    const asFile = path.join(w.config, "assets", "data.json");
    for (const declared of [missing, asFile, "/usr/lib"]) {
      expect(() => containerGrantMounts(w.grants({ protectedLocations: [], configurationFolders: [], toolchainPaths: [declared] }))).toThrow(`agent toolchain path cannot be mounted: ${declared}`);
    }
  });

  test("AC-5.1: a declared file is absolute and exists as a regular file", async () => {
    const w = await world();
    expect(() => containerGrantMounts(w.grants({ readableFiles: ["relative/data.json"] }))).toThrow("script declared file must be an absolute path resolved by the caller: relative/data.json");
    const missing = path.join(w.config, "assets", "absent.json");
    expect(() => containerGrantMounts(w.grants({ readableFiles: [missing] }))).toThrow(`script declared file does not exist: ${missing}`);
    expect(() => containerGrantMounts(w.grants({ readableFiles: [path.join(w.config, "assets")] }))).toThrow("is not a regular file");
  });

  test("AC-5.1: an exact asset beside a protected document is mounted read-only alone; roots are writable and toolchains read-only at their own paths", async () => {
    const w = await world();
    const asset = path.join(w.config, "assets", "data.json");
    const mounts = containerGrantMounts(w.grants({ readableFiles: [asset], writableRoots: [w.extra], toolchainPaths: [w.toolchain] }));
    expect(mounts).toEqual([
      { source: w.extra, target: w.extra, readOnly: false },
      { source: w.toolchain, target: w.toolchain, readOnly: true },
      { source: asset, target: asset, readOnly: true },
    ]);
    const inside = path.join(w.folder, "notes.txt");
    await writeFile(inside, "n");
    expect(containerGrantMounts(w.grants({ readableFiles: [inside] }))).toEqual([{ source: inside, target: path.posix.join(CONTAINER_WORKSPACE, "notes.txt"), readOnly: true }]);
  });
});

describe("a protected file inside the working folder", () => {
  test.each(ENGINES)("AC-5.4: the container sees it as an empty read-only file and nothing else of the folder is hidden (%s)", async (engine) => {
    await fakeEngines(cleanups);
    const { root, folder } = await world();
    const secret = path.join(folder, "conveyor.local.secret");
    await Promise.all([writeFile(secret, "secret"), writeFile(path.join(folder, "notes.txt"), "notes")]);
    const script = path.join(root, "job.sh");
    await writeFile(script, "true\n");
    const base = await mkdtemp(path.join("/tmp", "cv-hide-"));
    roots.push(base);
    const launch = await startScriptConfinement({
      confinement: "container", key: "hide", folder, script, interpreter: ["sh"], grants: [], hidden: [secret], user: { uid: process.getuid!(), gid: process.getgid!() },
      directories: { directory: path.join(base, "run"), network: path.join(base, "net"), home: path.join(base, "run/home"), scratch: path.join(base, "run/scratch") },
      egress: undefined, runtime: { engine }, image: { reference: IMAGE, pull: "missing" }, environment: { PATH: "/usr/bin:/bin" },
      cache: undefined, resources: undefined, graceMs: 30_000,
    });
    cleanups.push(() => launch.close());
    const mounts = mountsOf(launch.argv);
    expect(mounts).toContainEqual({ source: "/dev/null", target: `${CONTAINER_WORKSPACE}/conveyor.local.secret`, readOnly: true });
    expect(mounts.filter((mount) => mount.source === "/dev/null")).toHaveLength(1);
    expect(mounts.filter((mount) => mount.target === CONTAINER_WORKSPACE)).toEqual([{ source: folder, target: CONTAINER_WORKSPACE, readOnly: false }]);
  });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A repository with one commit and two linked worktrees A and B, and an unrelated second repository. */
async function linkedWorld() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "conveyor-linked-")));
  roots.push(root);
  const repository = path.join(root, "repo");
  await mkdir(repository);
  git(repository, "init", "-q", "-b", "main");
  await writeFile(path.join(repository, "kept.txt"), "kept");
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", "one");
  await mkdir(path.join(repository, ".git/info"), { recursive: true });
  await writeFile(path.join(repository, ".git/info/exclude"), "ignored\n");
  const a = path.join(root, "A");
  const b = path.join(root, "B");
  git(repository, "worktree", "add", "-q", "-b", "a", a);
  git(repository, "worktree", "add", "-q", "-b", "b", b);
  const other = path.join(root, "R2");
  await mkdir(other);
  git(other, "init", "-q");
  return { root, common: path.join(repository, ".git"), a, b, other: path.join(other, ".git") };
}

async function startStep(root: string, folder: string, engine: (typeof ENGINES)[number]) {
  const script = path.join(root, "job.sh");
  await writeFile(script, "true\n");
  const base = await mkdtemp(path.join("/tmp", "cv-git-"));
  roots.push(base);
  const directories = { directory: path.join(base, "run"), network: path.join(base, "net"), home: path.join(base, "run/home"), scratch: path.join(base, "run/scratch") };
  const job = {
    confinement: "container" as const, key: "git", folder, script, interpreter: ["sh"], grants: [], hidden: [], user: { uid: process.getuid!(), gid: process.getgid!() },
    directories, egress: undefined, runtime: { engine }, image: { reference: IMAGE, pull: "missing" as const }, environment: { PATH: "/usr/bin:/bin" },
    cache: undefined, resources: undefined, graceMs: 30_000,
  };
  return { job, directories, script, start: () => startScriptConfinement(job) };
}

describe("a script step on a git worktree", () => {
  test.each(ENGINES)("AC-1.1: a step on a linked worktree gets its Git paths read-only (%s)", async (engine) => {
    await fakeEngines(cleanups);
    const w = await linkedWorld();
    const step = await startStep(w.root, w.a, engine);
    const launch = await step.start();
    cleanups.push(() => launch.close());
    const own = path.join(w.common, "worktrees/A");
    const expected = [own, ...["objects", "refs", "logs", "config", "info/exclude"].map((name) => path.join(w.common, name))];
    const packed = path.join(w.common, "packed-refs");
    if (await Bun.file(packed).exists()) expected.push(packed);
    const git = mountsOf(launch.argv).filter((mount) => !mount.source.endsWith(".capture") && ![w.a, step.script, step.directories.home, step.directories.scratch].includes(mount.source));
    expect(git.map((mount) => mount.source).sort()).toEqual(expected.sort());
    for (const mount of git) expect(mount).toEqual({ source: mount.source, target: mount.source, readOnly: true });
    const sources = mountsOf(launch.argv).map((mount) => mount.source);
    for (const forbidden of [path.join(w.common, "hooks"), path.join(w.common, "worktrees/B"), w.common, path.join(w.common, "worktrees")]) expect(sources).not.toContain(forbidden);
  });

  test.each(ENGINES)("AC-1.2: a folder without a linked worktree gets no Git mount (%s)", async (engine) => {
    await fakeEngines(cleanups);
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "conveyor-plain-")));
    roots.push(root);
    const clone = path.join(root, "clone");
    const empty = path.join(root, "empty");
    await Promise.all([mkdir(clone), mkdir(empty)]);
    git(clone, "init", "-q");
    await writeFile(path.join(clone, "f"), "f");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "one");
    for (const folder of [clone, empty]) {
      const step = await startStep(root, folder, engine);
      const launch = await step.start();
      cleanups.push(() => launch.close());
      expect(mountsOf(launch.argv).map((mount) => mount.source).filter((source) => !source.endsWith(".capture")).sort()).toEqual([folder, step.script, step.directories.home, step.directories.scratch].sort());
    }
  });

  test.each(["another worktree's git dir", "a folder without a back-reference", "a commondir of another repository"] as const)("AC-2.1: a .git file or commondir that points elsewhere fails the setup (%s)", async (row) => {
    const engines = await fakeEngines(cleanups);
    const w = await linkedWorld();
    if (row === "another worktree's git dir") await writeFile(path.join(w.a, ".git"), `gitdir: ${path.join(w.common, "worktrees/B")}\n`);
    else if (row === "a folder without a back-reference") {
      const elsewhere = path.join(w.root, "elsewhere");
      await Promise.all([mkdir(path.join(elsewhere, "objects"), { recursive: true }), mkdir(path.join(elsewhere, "refs"), { recursive: true })]);
      await writeFile(path.join(w.a, ".git"), `gitdir: ${elsewhere}\n`);
    } else await writeFile(path.join(w.common, "worktrees/A/commondir"), `${w.other}\n`);
    const step = await startStep(w.root, w.a, ENGINES[0]);
    await expect(step.start()).rejects.toThrow(/git metadata/i);
    expect(await engines.runs()).toEqual([]);
    expect(engines.containers()).toEqual([]);
    expect((await engines.calls()).some((call) => /\brun\b/.test(call))).toBe(false);
    expect(existsSync(step.directories.directory)).toBe(false);
  });
});
