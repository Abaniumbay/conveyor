// Real-runtime checks of a read-only working folder with a writable folder over it. Each engine is skipped, with the
// reason printed, unless it is usable here (see tests/support/container-engine.ts).
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { renderContainerArgv } from "../../src/isolation/container-launch";
import { hostPlatform } from "../../src/isolation/image-preparation";
import { writableFolderMounts } from "../../src/isolation/writable-folders";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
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
