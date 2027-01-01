import { afterEach, describe, expect, test } from "bun:test";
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
