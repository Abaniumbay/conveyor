// The wrapper a Podman container's command runs through, run here by the host's own `sh` (the wrapper uses nothing but its built-ins), and
// the reader of the file it writes. No engine is involved.
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { killedAtLimit, killedForOwnLimit, MEMORY_CAPTURE_FILE, MEMORY_PEAK_FILE, memoryCaptureCommand, readMemoryCapture, watchProcessLimit } from "../../src/isolation/container-launch";

const KILLED = "low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\n";
const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await chmod(folder, 0o700).catch(() => undefined);
    await rm(folder, { recursive: true, force: true });
  }
});

/** A folder for the capture and the file the wrapper copies the events from. */
async function fixture(events: string | null = KILLED) {
  const folder = await mkdtemp(path.join(tmpdir(), "capture-"));
  folders.push(folder);
  const source = path.join(folder, "source");
  if (events !== null) await writeFile(source, events);
  const capture = path.join(folder, "out");
  await mkdir(capture);
  const file = path.join(capture, MEMORY_CAPTURE_FILE);
  return { folder, source, capture, file };
}

const wrapped = (command: string[], f: { file: string; source: string }) => memoryCaptureCommand(command, f.file, f.source);

async function run(argv: string[], stdin: Uint8Array | string = "") {
  const child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write(stdin);
  child.stdin.end();
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
  return { stdout: Buffer.from(stdout), stderr, code };
}

describe("the memory-capture wrapper", () => {
  test("AC-1.4: the command gets its stdin and its arguments untouched, and the memory events are copied when it ends", async () => {
    const f = await fixture();
    const input = Buffer.alloc(1024 * 1024, "stdin line\n");
    const argv = ["sh", "-c", 'cat; printf "%s\\0" "$@"', "sh", "a b", "it's", "$HOME", "x\ny", ""];
    const result = await run(wrapped(argv, f), input);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.equals(Buffer.concat([input, Buffer.from("a b\0it's\0$HOME\0x\ny\0\0")]))).toBe(true);
    const copied = await readFile(f.file, "utf8");
    expect(copied).toBe(KILLED);
    expect(killedForOwnLimit(copied)).toBe(true);
  });

  test("AC-1.4: the highest memory use is copied beside the events, and nothing is made when the container has none", async () => {
    const f = await fixture();
    const peakSource = path.join(f.folder, "peak-source");
    await writeFile(peakSource, "67108864\n");
    const result = await run(memoryCaptureCommand(["sh", "-c", "exit 0"], f.file, f.source, path.join(f.capture, MEMORY_PEAK_FILE), peakSource));
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.capture, MEMORY_PEAK_FILE), "utf8")).toBe("67108864\n");
    const none = await fixture();
    expect((await run(memoryCaptureCommand(["sh", "-c", "exit 0"], none.file, none.source, path.join(none.capture, MEMORY_PEAK_FILE), path.join(none.folder, "missing")))).code).toBe(0);
    expect(readMemoryCapture(none.capture, MEMORY_PEAK_FILE)).toBeNull();
  });

  test("AC-6.4: a kill seen below the cgroup that carries the limit counts only when the container's use reached that limit", async () => {
    const MIB64 = 64 * 1024 ** 2;
    const below = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\n";
    expect(killedAtLimit(below, `${MIB64}\n`, MIB64)).toBe(true);
    expect(killedAtLimit(below, `${Math.ceil(MIB64 * 0.9)}\n`, MIB64)).toBe(true);
    expect(killedAtLimit(below, `${Math.floor(MIB64 * 0.5)}\n`, MIB64)).toBe(false);
    expect(killedAtLimit(below, null, MIB64)).toBe(false);
    expect(killedAtLimit(below, `${MIB64}\n`, undefined)).toBe(false);
    expect(killedAtLimit(below, "garbage", MIB64)).toBe(false);
    expect(killedAtLimit("oom 0\noom_kill 0\n", `${MIB64}\n`, MIB64)).toBe(false);
    expect(killedAtLimit(KILLED, null, undefined)).toBe(true);
    // Through the watch, from the files of the capture folder.
    const f = await fixture(null);
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture, memoryLimit: MIB64 });
    await writeFile(path.join(f.capture, MEMORY_CAPTURE_FILE), below);
    await writeFile(path.join(f.capture, MEMORY_PEAK_FILE), `${MIB64}\n`);
    await watch.finish();
    expect(watch.killedForMemory).toBe(true);
  });

  test("AC-2.3: the command's own exit code is returned whatever it is, and the capture is written each time", async () => {
    for (const [script, code] of [["exit 0", 0], ["exit 3", 3], ["exit 255", 255], ["kill -9 $$", 137], ["sh -c 'kill -9 $$'; exit $?", 137]] as const) {
      const f = await fixture();
      const result = await run(wrapped(["sh", "-c", script], f));
      expect({ script, code: result.code }).toEqual({ script, code });
      expect(await readFile(f.file, "utf8")).toBe(KILLED);
      // Only what the command itself printed: the wrapper adds nothing, not even a shell's report of a killed job.
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.replace(/^.*Killed\n?/gm, "")).toBe("");
    }
    const f = await fixture();
    const missing = await run(wrapped(["no-such-command-in-this-test"], f));
    expect(missing.code).toBe(127);
    expect(await readFile(f.file, "utf8")).toBe(KILLED);
  });

  test("AC-2.4: a capture that cannot be made changes neither the exit code nor the output, and nothing is printed or waited for", async () => {
    const script = "echo out; echo err >&2; exit 3";
    const cases: [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<{ source: string; file: string }>][] = [
      ["no source file", async (f) => ({ source: path.join(f.folder, "absent"), file: f.file })],
      ["no capture folder", async (f) => ({ source: f.source, file: path.join(f.folder, "absent-folder", MEMORY_CAPTURE_FILE) })],
      ["a capture folder that is not writable", async (f) => { await chmod(f.capture, 0o500); return { source: f.source, file: f.file }; }],
      ["a source that is a directory", async (f) => ({ source: f.capture, file: f.file })],
    ];
    for (const [label, change] of cases) {
      const f = await fixture();
      const started = Date.now();
      const result = await run(wrapped(["sh", "-c", script], await change(f)));
      expect({ label, code: result.code, stdout: result.stdout.toString(), stderr: result.stderr }).toEqual({ label, code: 3, stdout: "out\n", stderr: "err\n" });
      expect(Date.now() - started).toBeLessThan(5_000);
      // A file that was made anyway is empty, and an empty file is no kill.
      expect(killedForOwnLimit(await readFile(f.file, "utf8").catch(() => ""))).toBe(false);
    }
  });

  test("AC-6.5: a signal reaches the command, and the wrapper ends with the command's own code, having written the capture", async () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const f = await fixture();
      const child = Bun.spawn(wrapped(["sh", "-c", 'trap "echo got; exit 7" TERM INT; echo ready; while :; do sleep 0.05; done'], f), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const reader = child.stdout.getReader();
      let seen = "";
      while (!seen.includes("ready")) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += Buffer.from(value).toString();
      }
      expect(seen).toContain("ready");
      child.kill(signal);
      const rest = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; seen += Buffer.from(value).toString(); } })();
      const code = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "late" as const)]);
      await rest;
      expect({ signal, code }).toEqual({ signal, code: 7 });
      expect(seen).toContain("got");
      expect(await readFile(f.file, "utf8")).toBe(KILLED);
      // No `sleep` of the command is left running.
      const left = Bun.spawnSync(["pgrep", "-f", `^sleep 0.05$`]);
      expect(left.stdout.toString().trim()).toBe("");
    }
  });

  test("a path the shell could take for more than a path is refused when the wrapper is made", () => {
    expect(() => memoryCaptureCommand(["true"], "/out/it's", "/src")).toThrow("cannot be passed to a shell");
    expect(() => memoryCaptureCommand(["true"], "/out/f", "/src; rm x")).toThrow("cannot be passed to a shell");
  });
});

describe("the memory events of a capture, as the watch reads them", () => {
  /** Starts the watch of a Podman container that cannot be asked, and finishes it after `events` were written to the capture folder. */
  async function watched(write: (folder: string) => Promise<void>, memoryLimit?: number) {
    const f = await fixture(null);
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture, memoryLimit });
    await write(f.capture);
    await watch.finish();
    return watch.killedForMemory;
  }
  const put = (content: string) => (folder: string) => writeFile(path.join(folder, MEMORY_CAPTURE_FILE), content);

  test("AC-1.5: a kill is reported from the capture alone, read when the watch is finished, and only when the container's own limit was reached", async () => {
    expect(await watched(put("oom 1\noom_kill 1\n"))).toBe(true);
    expect(await watched(put("oom 0\noom_kill 0\n"))).toBe(false);
    expect(await watched(put("oom 1\noom_kill 0\n"))).toBe(false);
    expect(await watched(put("oom 0\noom_kill 1\n"))).toBe(false);
    expect(await watched(async () => undefined)).toBe(false);
    expect(await watched(put(""))).toBe(false);
    expect(await watched(put("oom_kill 1\n"))).toBe(false);
  });

  test("AC-6.1: a record that is not a kill for the container's own limit gives no warning; a kill at the limit, seen through the peak of use, does", async () => {
    const LIMIT = 64 * 1024 ** 2;
    const peak = (use: number) => async (folder: string) => { await writeFile(path.join(folder, MEMORY_PEAK_FILE), `${use}\n`); };
    const both = (events: string, use: number) => async (folder: string) => { await put(events)(folder); await peak(use)(folder); };
    expect(await watched(put("oom 1\noom_kill 1\n"), LIMIT)).toBe(true);
    expect(await watched(both("oom 0\noom_kill 1\n", Math.ceil(LIMIT * 0.9)), LIMIT)).toBe(true);
    expect(await watched(both("oom 0\noom_kill 1\n", 1024 ** 2), LIMIT)).toBe(false);
    expect(await watched(both("oom 0\noom_kill 1\n", Math.floor(LIMIT * 0.7)), LIMIT)).toBe(false);
    expect(await watched(put("oom 0\noom_kill 1\n"), LIMIT)).toBe(false);
    expect(await watched(put("garbled text, not a record"), LIMIT)).toBe(false);
  });

  test("AC-12.2: nothing is decided while the container runs: the record is read once the watch is finished, with no waiting between", async () => {
    const f = await fixture(null);
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture });
    await put("oom 1\noom_kill 1\n")(f.capture);
    expect(watch.killedForMemory).toBe(false);
    await watch.finish();
    expect(watch.killedForMemory).toBe(true);
  });

  test("AC-2.5: only a small regular file of the capture folder is read, never a link", async () => {
    const linked = await watched(async (folder) => {
      const target = path.join(folder, "..", `elsewhere-${process.pid}`);
      await writeFile(target, "oom 1\noom_kill 1\n");
      folders.push(target);
      await symlink(target, path.join(folder, MEMORY_CAPTURE_FILE));
    });
    expect(linked).toBe(false);
    expect(await watched(put(`oom 1\noom_kill 1\n${"x".repeat(10 * 1024 * 1024)}`))).toBe(false);
    expect(await watched(put(`oom 1\noom_kill 1\n${"x".repeat(200)}\n`))).toBe(true);
    const huge = "oom 99999999999999999999\noom_kill 1\n";
    expect(await watched(put(huge))).toBe(killedForOwnLimit(huge));
    expect(await watched(async (folder) => { await mkdir(path.join(folder, MEMORY_CAPTURE_FILE)); })).toBe(false);
  });

  test("the reader gives nothing for a folder that does not exist", () => {
    expect(readMemoryCapture(path.join(tmpdir(), "no-such-capture-folder-for-this-test"))).toBeNull();
  });
});
