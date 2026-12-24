import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { shortTemporaryDirectory } from "./short-temporary-directory";

const REAL_TEST = path.resolve(import.meta.dir, "../isolation/pod-userns-real.test.ts");
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

/** `bun test` of the real-Podman file with only `bin` on PATH, with or without the requirement. */
async function runReal(bin: string, required: boolean) {
  const env: Record<string, string> = { PATH: bin, HOME: process.env.HOME ?? "/", ...(required ? { CONVEYOR_REQUIRE_REAL_ENGINE: "podman" } : {}) };
  const child = Bun.spawn([process.execPath, "test", REAL_TEST], { env, cwd: path.resolve(import.meta.dir, "../.."), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, output: stdout + stderr };
}

/** A folder for PATH that holds a `podman` that answers `info` and image inspection as told. */
async function podmanThat(script: string): Promise<string> {
  const bin = await shortTemporaryDirectory("cv-engine-");
  cleanups.push(() => rm(bin, { recursive: true, force: true }));
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "podman"), `#!/bin/sh\n${script}\n`);
  await chmod(path.join(bin, "podman"), 0o755);
  return bin;
}

describe("the real-engine requirement", () => {
  test("AC-17.1: without Podman the real tests skip with the reason, and fail where the requirement is set", async () => {
    const bin = await podmanThat("exit 1");
    await rm(path.join(bin, "podman"));
    const skipped = await runReal(bin, false);
    expect(skipped.code).toBe(0);
    expect(skipped.output).toContain("podman is not installed");
    expect(skipped.output).toContain("skip");
    const required = await runReal(bin, true);
    expect(required.code).not.toBe(0);
    expect(required.output).toContain("podman is not installed");
  });

  test("AC-17.2: a Podman that is not rootless, or lacks the test image, also fails where the requirement is set and skips otherwise", async () => {
    const notRootless = await podmanThat('case "$1" in info) echo false;; *) exit 1;; esac');
    const noImage = await podmanThat('case "$1" in info) echo true;; *) echo "no such image" >&2; exit 1;; esac');
    for (const [bin, why] of [[notRootless, "podman is not rootless here"], [noImage, "no local image conveyor-test-busybox:local"]] as const) {
      const skipped = await runReal(bin, false);
      expect(skipped.code).toBe(0);
      expect(skipped.output).toContain(why);
      const required = await runReal(bin, true);
      expect(required.code).not.toBe(0);
      expect(required.output).toContain(why);
    }
  });
});
