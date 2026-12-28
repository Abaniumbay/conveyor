// Real-Podman checks of the memory-capture wrapper: the container writes its own memory events to a folder of the host when its command
// ends, so a kill for memory is known without reading a cgroup that `--rm` removes with the container. Skipped, with the reason, unless a
// rootless Podman and the test image are usable here; in the Real Podman 4.9 job an engine that cannot run them fails the file.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { hostPlatform } from "../../src/isolation/image-preparation";
import { MEMORY_CAPTURE_FILE, MEMORY_PEAK_FILE, MEMORY_CAPTURE_TARGET, removeContainer, renderContainerArgv, watchProcessLimit } from "../../src/isolation/container-launch";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { NOTHING, OK, remoteWorld } from "../support/remote-world";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(120_000);
const ENGINE = REAL_ENGINES[0];
const MEMORY = 64 * 1024 ** 2;
const environment = () => ({ ...(process.env as Record<string, string>) });

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A container of the test image started from the rendered launch, with the capture folder of its own; nothing watches it. */
async function start(command: string[], options: { memory?: boolean; mounts?: { source: string; target: string }[]; image?: string } = {}) {
  const name = `conveyor-capture-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const base = await shortTemporaryDirectory("cv-capture-", { visibleInSandbox: true });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const capture = path.join(base, "capture");
  await mkdir(capture);
  await writeFile(path.join(base, "env"), "");
  const argv = renderContainerArgv({
    engine: ENGINE, name, image: options.image ?? TEST_IMAGE, platform: hostPlatform(), workdir: "/", network: { mode: "none" }, environment: {}, environmentFile: path.join(base, "env"),
    mounts: (options.mounts ?? []).map((mount) => ({ ...mount, readOnly: false })), user: { uid: process.getuid!(), gid: process.getgid!() },
    resources: options.memory === false ? undefined : { memory: MEMORY }, memoryCapture: capture, command,
  });
  cleanups.push(() => removeContainer(ENGINE, ENGINE, name, environment(), 30_000).catch(() => undefined));
  const child = Bun.spawn([ENGINE, ...argv], { env: environment(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  cleanups.push(() => child.kill("SIGKILL"));
  const read = () => readFile(path.join(capture, MEMORY_CAPTURE_FILE), "utf8").catch(() => null);
  const gone = () => Bun.spawnSync([ENGINE, "ps", "--all", "--filter", `name=${name}`, "--format", "{{.Names}}"]).stdout.toString().trim() === "";
  return { name, child, capture, base, read, gone, stdout: () => new Response(child.stdout).text(), stderr: () => new Response(child.stderr).text() };
}

const reason = unusableReason(ENGINE);
(reason ? describe.skip : describe)("the memory events a real podman container writes when its command ends", () => {
  test("AC-1.4: a container that ends without a kill hands its record to the host: the capture is written inside the real container, the container is gone, and no kill is reported", async () => {
    const run = await start(["sh", "-c", "echo hi; exit 3"]);
    const watch = watchProcessLimit(ENGINE, ENGINE, run.name, environment(), { captureFolder: run.capture });
    expect(await run.child.exited, await run.stderr()).toBe(3);
    expect(await run.stdout()).toBe("hi\n");
    const events = await run.read();
    expect(events).toMatch(/^oom_kill 0$/m);
    expect(events).toMatch(/^oom 0$/m);
    const peak = (await readFile(path.join(run.capture, MEMORY_PEAK_FILE), "utf8")).trim();
    expect(peak).toMatch(/^[1-9]\d*$/);
    expect(run.gone()).toBe(true);
    await watch.finish();
    expect(watch.killedForMemory).toBe(false);
    expect(watch.memoryPeak).toBe(Number(peak));
  });

  test("AC-6.5: a signal to the engine client reaches the command, which ends the container with its own code, and the capture is written", async () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const run = await start(["sh", "-c", 'trap "echo got; exit 7" TERM INT; echo ready; while :; do sleep 0.05; done']);
      const reader = run.child.stdout.getReader();
      let seen = "";
      const deadline = Date.now() + 30_000;
      while (!seen.includes("ready") && Date.now() < deadline) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(1_000).then(() => null)]);
        if (chunk === null) continue;
        if (chunk.done) break;
        seen += Buffer.from(chunk.value).toString();
      }
      expect(seen).toContain("ready");
      run.child.kill(signal);
      const code = await Promise.race([run.child.exited, Bun.sleep(10_000).then(() => "late" as const)]);
      expect({ signal, code }).toEqual({ signal, code: 7 });
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) seen += Buffer.from(chunk.value).toString();
      expect(seen).toContain("got");
      expect(await run.read()).not.toBeNull();
      expect(run.gone()).toBe(true);
    }
  });

  test("AC-1.7: the capture folder is empty when the command starts, and the working folder holds nothing of the capture", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "cv-ws-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    await writeFile(path.join(workspace, "mine.txt"), "mine");
    const run = await start(["sh", "-c", `ls -A ${MEMORY_CAPTURE_TARGET}; echo ---; ls -A /workspace`], { memory: false, mounts: [{ source: workspace, target: "/workspace" }] });
    expect(await run.child.exited, await run.stderr()).toBe(0);
    expect(await run.stdout()).toBe("---\nmine.txt\n");
    expect(await readdir(workspace)).toEqual(["mine.txt"]);
    expect(await run.read()).not.toBeNull();
  });
});

/** An image of the host's own BusyBox with only the applets named (and always /bin/busybox), as the CI job provides the test image. */
async function importImage(tag: string, applets: string[]): Promise<void> {
  const busybox = Bun.which("busybox")!;
  const root = await mkdtemp(path.join(tmpdir(), "cv-image-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "bin"), { recursive: true });
  await mkdir(path.join(root, "tmp"), { recursive: true });
  await chmod(path.join(root, "tmp"), 0o1777);
  await copyFile(busybox, path.join(root, "bin/busybox"));
  await chmod(path.join(root, "bin/busybox"), 0o755);
  for (const applet of applets) await symlink("busybox", path.join(root, "bin", applet));
  // The libraries of the Bun executable that a run mounts into the image and runs there, as the CI job's test image carries them.
  const libraries = Bun.spawnSync(["sh", "-c", 'ldd "$1" | tr -s " \\t" "\\n\\n" | grep "^/" | sort -u | while read -r library; do cp --parents -L "$library" "$0"; done', root, process.execPath], { stderr: "pipe" });
  expect(libraries.exitCode, libraries.stderr.toString()).toBe(0);
  const imported = Bun.spawnSync(["sh", "-c", 'tar -C "$0" -c . | podman import - "$1"', root, tag], { stderr: "pipe" });
  expect(imported.exitCode, imported.stderr.toString()).toBe(0);
  cleanups.push(() => Bun.spawnSync([ENGINE, "rmi", "--force", tag]));
}

const busybox = Bun.which("busybox");
(reason || busybox === null ? describe.skip : describe)("a script step in a real podman container whose image lacks a program of the capture", () => {
  const WORLD = (reference: string) => ({ realEngine: true, root: { image: { reference }, resources: { memory: "64MiB" } } });
  const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);

  test("AC-6.6: an image without /bin/sh is a setup failure that names the shell, the image and the capture; an image with sh but no cp runs the step", async () => {
    const withoutShell = `conveyor-test-no-shell:${process.pid}`;
    await importImage(withoutShell, ["cat", "sleep"]);
    const missing = await remoteWorld(cleanups, WORLD(withoutShell));
    const error = await failure(missing.run(`cat > /dev/null; ${OK}`, { key: "no-shell" }));
    expect(error.message).toContain("has no shell (/bin/sh)");
    expect(error.message).toContain(withoutShell);
    expect(error.message).toContain("memory-kill capture");
    expect(error.message).not.toMatch(/out of memory/i);
    expect(await missing.leftovers()).toEqual(NOTHING);

    const withoutCopy = `conveyor-test-no-cp:${process.pid}`;
    await importImage(withoutCopy, ["sh", "cat", "printf", "sleep"]);
    const working = await remoteWorld(cleanups, WORLD(withoutCopy));
    expect(await working.run(`cat > /dev/null; ${OK}`, { key: "no-cp" })).toMatchObject({ status: "pass" });
    expect(await working.leftovers()).toEqual(NOTHING);
  });
});
