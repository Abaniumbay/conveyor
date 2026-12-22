import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { agentFilesystemCommand, agentFilesystemPlan, type AgentFilesystemOptions } from "../../src/isolation/sandbox";
import { bwrapUnavailableReason } from "../support/bwrap";

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;
if (unavailable) console.warn(`SKIPPED writable folder sandbox tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function layout(folders: string[] | undefined): Promise<{ workspace: string; filesystem: AgentFilesystemOptions }> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "conveyor-writable-folders-")));
  roots.push(root);
  const workspace = path.join(root, "workspace");
  const run = path.join(root, "run");
  await Promise.all([mkdir(path.join(workspace, "src"), { recursive: true }), mkdir(path.join(run, "home"), { recursive: true }), mkdir(path.join(run, "scratch"), { recursive: true })]);
  await writeFile(path.join(workspace, "src", "a.txt"), "original\n");
  const filesystem: AgentFilesystemOptions = {
    command: "/bin/sh", env: { PATH: "/usr/bin:/bin", HOME: path.join(run, "home") }, workspace, artifacts: run, home: path.join(run, "home"), scratch: path.join(run, "scratch"),
    writable: [], workingDirectory: workspace, ...(folders ? { writableFolders: folders } : {}),
  };
  return { workspace, filesystem };
}

function run(filesystem: AgentFilesystemOptions, script: string) {
  const launch = agentFilesystemCommand(filesystem, ["/bin/sh", "-c", script]);
  const child = Bun.spawnSync(launch.argv, { env: launch.env, stdout: "pipe", stderr: "pipe" });
  return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
}

describe("the plan of a run with writable folders", () => {
  test("only the folders are bound read-write over the working folder, and a run without them is unchanged", async () => {
    const { workspace, filesystem } = await layout([".serena/cache"]);
    const { mounts } = agentFilesystemPlan(filesystem);
    const folder = path.join(workspace, ".serena", "cache");
    expect(mounts.join("\0")).toContain(["--bind", folder, folder].join("\0"));
    const without = await layout(undefined);
    const binds = (list: string[]) => list.filter((mount) => mount === "--bind").length;
    expect(binds(mounts)).toBe(binds(agentFilesystemPlan(without.filesystem).mounts) + 1);
  });
});

describeSandbox("a read-only run with writable folders in Bubblewrap", () => {
  test("AC-3.1: a command creates files in folders that are absent from the checkout", async () => {
    const { workspace, filesystem } = await layout([".serena/cache", ".serena/memories"]);
    expect(existsSync(path.join(workspace, ".serena"))).toBe(false);
    const result = run(filesystem, "echo x > .serena/cache/index && cat .serena/cache/index && echo y > .serena/memories/m");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toBe("x\n");
    expect(readFileSync(path.join(workspace, ".serena", "cache", "index"), "utf8")).toBe("x\n");
  });

  test("AC-4.1: every other path of the working folder stays read-only", async () => {
    const { workspace, filesystem } = await layout([".serena/cache"]);
    for (const script of ["echo z > src/new.txt", "echo z >> src/a.txt", "echo z > root.txt", "mkdir .serena/other", "echo z > .serena/top.txt", "rm src/a.txt"]) {
      const result = run(filesystem, script);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("Read-only file system");
    }
    expect(readFileSync(path.join(workspace, "src", "a.txt"), "utf8")).toBe("original\n");
    for (const missing of ["src/new.txt", "root.txt", ".serena/other", ".serena/top.txt"]) expect(existsSync(path.join(workspace, missing))).toBe(false);
    expect(run(filesystem, "echo z > .serena/cache/ok").code).toBe(0);
  });

  test("without the setting the same write fails", async () => {
    const { filesystem } = await layout(undefined);
    const result = run(filesystem, "mkdir -p .serena/cache");
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("Read-only file system");
  });

  test("AC-14.1: a folder over tracked files cannot change them", async () => {
    const { workspace, filesystem } = await layout(["docs"]);
    await mkdir(path.join(workspace, "docs"));
    await writeFile(path.join(workspace, "docs", "a.txt"), "original");
    for (const args of [["init", "-q"], ["add", "docs/a.txt"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: workspace }).exitCode).toBe(0);
    }
    const result = run(filesystem, "echo changed > docs/a.txt && echo more > docs/b.txt");
    expect(result.code).toBe(0);
    expect(readFileSync(path.join(workspace, "docs", "a.txt"), "utf8")).toBe("original");
    expect(existsSync(path.join(workspace, "docs", "b.txt"))).toBe(false);
    expect(Bun.spawnSync(["git", "diff", "HEAD"], { cwd: workspace }).stdout.toString()).toBe("");
  });

  test("AC-14.2: a workspace-write run gets the same protection for tracked files", async () => {
    const { workspace, filesystem } = await layout(["docs"]);
    await mkdir(path.join(workspace, "docs"));
    await writeFile(path.join(workspace, "docs", "a.txt"), "original");
    for (const args of [["init", "-q"], ["add", "docs/a.txt"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: workspace }).exitCode).toBe(0);
    }
    const writer = { ...filesystem, writable: [workspace], writableGit: true };
    expect(run(writer, "echo changed > docs/a.txt").code).toBe(0);
    expect(readFileSync(path.join(workspace, "docs", "a.txt"), "utf8")).toBe("original");
    expect(Bun.spawnSync(["git", "status", "--porcelain", "--", "docs"], { cwd: workspace }).stdout.toString()).toBe("");
  });
});
