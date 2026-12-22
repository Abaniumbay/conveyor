// Real-runtime checks of a read-only working folder with a writable folder over it. Each engine is skipped, with the
// reason printed, unless it is usable here (see tests/support/container-engine.ts).
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { localBackend } from "../../src/execution/local";
import { renderContainerArgv } from "../../src/isolation/container-launch";
import { hostPlatform } from "../../src/isolation/image-preparation";
import { writableFolderMounts } from "../../src/isolation/writable-folders";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { prepareAgentRun } from "../../src/worker/agent-launch";
import { agentSpecSchema } from "../../src/worker/job-protocol";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(60_000);
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Starts a container on a read-only working folder with the folders mounted as a run does, and runs the command. */
async function runIn(engine: (typeof REAL_ENGINES)[number], folders: string[], command: string) {
  const base = await shortTemporaryDirectory("cv-wf-", { visibleInSandbox: true });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, scratch] = [path.join(base, "ws"), path.join(base, "scratch")];
  await Promise.all([mkdir(path.join(workspace, "src"), { recursive: true }), mkdir(scratch, { recursive: true })]);
  await writeFile(path.join(workspace, "src", "a.txt"), "original\n");
  const mounts = [
    { source: workspace, target: "/workspace", readOnly: true },
    ...writableFolderMounts({ workspace, scratch, folders }).map(({ source, folder }) => ({ source, target: `/workspace/${folder}`, readOnly: false })),
  ];
  const environmentFile = path.join(base, "env");
  await writeFile(environmentFile, "PATH=/usr/bin:/bin\n", { mode: 0o600 });
  const name = `conveyor-wf-${process.pid}-${Date.now()}`;
  cleanups.push(async () => { Bun.spawnSync([engine, "rm", "--force", name], { stdout: "ignore", stderr: "ignore" }); });
  const argv = renderContainerArgv({
    engine, name, image: TEST_IMAGE, platform: hostPlatform(), workdir: "/workspace", mounts, network: { mode: "none" },
    environment: {}, environmentFile, user: { uid: process.getuid!(), gid: process.getgid!() }, command: ["sh", "-c", command],
  });
  const child = Bun.spawnSync([engine, ...argv], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  return { workspace, code: child.exitCode, stderr: child.stderr.toString() };
}

for (const engine of REAL_ENGINES) {
  const reason = unusableReason(engine);
  if (reason) console.warn(`SKIPPED real-runtime writable folder tests for ${engine}: ${reason}`);
  (reason ? describe.skip : describe)(`a read-only working folder with writable folders in a real ${engine} container`, () => {
    test("AC-5.2: the server creates a file in a folder that was absent from the checkout", async () => {
      const result = await runIn(engine, [".serena/cache"], "echo x > /workspace/.serena/cache/index");
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(readFileSync(path.join(result.workspace, ".serena", "cache", "index"), "utf8")).toBe("x\n");
    });

    test("AC-6.2: writes elsewhere in the working folder are refused, and the folder stays writable", async () => {
      for (const command of ["echo z > /workspace/src/a.txt", "echo z > /workspace/root.txt", "mkdir /workspace/.serena/other"]) {
        const result = await runIn(engine, [".serena/cache"], command);
        expect(result.code).not.toBe(0);
        expect(result.stderr.toLowerCase()).toContain("read-only file system");
        expect(readFileSync(path.join(result.workspace, "src", "a.txt"), "utf8")).toBe("original\n");
        expect(existsSync(path.join(result.workspace, "root.txt"))).toBe(false);
        expect(existsSync(path.join(result.workspace, ".serena", "other"))).toBe(false);
      }
      expect((await runIn(engine, [".serena/cache"], "echo z > /workspace/.serena/cache/ok")).code).toBe(0);
    });
  });
}

/** The worker's own launch: a read-only job spec with a writable folder, started by `prepareAgentRun` in a real podman container. */
async function runOnWorker(command: string) {
  const base = await shortTemporaryDirectory("cv-wf-", { visibleInSandbox: true });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [directory, workspace, objects] = ["job", "ws", "objects"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([mkdir(path.join(directory, "home"), { recursive: true }), mkdir(path.join(workspace, "src"), { recursive: true }), mkdir(objects, { recursive: true })]);
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: workspace }).exitCode).toBe(0);
  await writeFile(path.join(workspace, "src", "a.txt"), "original\n");
  const spec = agentSpecSchema.parse({
    job: "0".repeat(32), image: { reference: TEST_IMAGE }, harness: "sh", releaseManifest: null, arguments: ["-c", command], environment: {}, writable: false,
    home: "/home/agent", scratch: "/scratch", result: null, emptyFolders: [], writableFolders: [".serena/cache"], files: [], programs: {},
    httpsHosts: [], controlPlaneHosts: [], mcpPort: null, relay: null, resources: {}, graceMs: 1_000,
  });
  const control = new AbortController();
  const prepared = await prepareAgentRun({
    spec, backend: localBackend, owner: `conveyor-wf-${process.pid}`, signal: control.signal, harness: Bun.which("sh") ?? undefined, open: () => { throw new Error("no routes in this test"); },
    folders: { directory: await realpath(directory), workspace: await realpath(workspace), objects: await realpath(objects), roots: { home: path.join(directory, "home") }, files: [] },
  });
  if ("missing" in prepared) throw new Error(`the image lacks ${prepared.missing.join(", ")}`);
  cleanups.push(() => prepared.close());
  const process_ = prepared.start("");
  const [code, stderr] = await Promise.all([process_.exited, new Response(process_.stderr).text(), new Response(process_.stdout).text()]).then(([exit, error]) => [exit, error] as const);
  return { workspace, directory, code, stderr };
}

const podman = unusableReason("podman");
if (podman) console.warn(`SKIPPED the worker launch writable folder tests: ${podman}`);
(podman ? describe.skip : describe)("the worker's launch of a read-only agent run with a writable folder in real podman", () => {
  test("AC-8.2: the folder, backed by the job, is written and the rest of the working folder is refused", async () => {
    const inside = await runOnWorker("echo x > /workspace/.serena/cache/a");
    expect(inside.stderr).toBe("");
    expect(inside.code).toBe(0);
    // The write went to the job's folder, not to the checkout.
    expect(readFileSync(path.join(inside.directory, "writable-0", "a"), "utf8")).toBe("x\n");
    expect(existsSync(path.join(inside.workspace, ".serena", "cache", "a"))).toBe(false);
    const outside = await runOnWorker("echo z > /workspace/src/b");
    expect(outside.code).not.toBe(0);
    expect(outside.stderr.toLowerCase()).toContain("read-only file system");
    expect(existsSync(path.join(outside.workspace, "src", "b"))).toBe(false);
  });
});
