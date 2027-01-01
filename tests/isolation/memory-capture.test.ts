// The wrapper a Podman container's command runs through, run here by the host's own `sh` (the wrapper uses nothing but its built-ins), and
// the reader of the file it writes. No engine is involved.
import { afterEach, describe, expect, jest, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterReactions, processGone } from "../support/wait";
import { MEMORY_CAPTURE_FILE, MEMORY_PEAK_FILE, memoryCaptureCommand, readMemoryCapture, watchProcessLimit } from "../../src/isolation/container-launch";

const KILLED = "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\n";
const PEAK = "62914560\n";
/** Whether a record shows a kill, as a reader of the file sees it. */
const shows = (text: string) => /^oom_kill [1-9]/m.test(text);
const folders: string[] = [];
afterEach(async () => {
  jest.useRealTimers();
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
  test("AC-1.3, AC-12.3: the command gets its stdin and its arguments untouched, the record and the peak are copied before the wrapper exits, and the watch reports them", async () => {
    const f = await fixture();
    const peakSource = path.join(f.folder, "peak-source");
    await writeFile(peakSource, PEAK);
    const input = Buffer.alloc(1024 * 1024, "stdin line\n");
    const argv = ["sh", "-c", 'cat; printf "%s\\0" "$@"', "sh", "a b", "it's", "$HOME", "x\ny", ""];
    const result = await run(memoryCaptureCommand(argv, f.file, f.source, path.join(f.capture, MEMORY_PEAK_FILE), peakSource), input);
    // Read at the moment the process has exited: both files are complete then.
    expect(await readFile(f.file, "utf8")).toBe(KILLED);
    expect(await readFile(path.join(f.capture, MEMORY_PEAK_FILE), "utf8")).toBe(PEAK);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.equals(Buffer.concat([input, Buffer.from("a b\0it's\0$HOME\0x\ny\0\0")]))).toBe(true);
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture });
    await watch.finish();
    expect(watch.killedForMemory).toBe(true);
    expect(watch.memoryPeak).toBe(62914560);
  });

  test("the highest memory use is copied beside the events, and nothing is made when the container has none", async () => {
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
      const result = await run(wrapped(["sh", "-c", script], await change(f)));
      expect({ label, code: result.code, stdout: result.stdout.toString(), stderr: result.stderr }).toEqual({ label, code: 3, stdout: "out\n", stderr: "err\n" });
      // A file that was made anyway is empty, and an empty file is no kill.
      expect(shows(await readFile(f.file, "utf8").catch(() => ""))).toBe(false);
    }
  });

  test("AC-6.5: a signal reaches the command, and the wrapper ends with the command's own code, having written the capture", async () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const f = await fixture();
      const child = Bun.spawn(wrapped(["sh", "-c", 'trap "echo got; exit 7" TERM INT; echo ready $$; while :; do sleep 0.05; done'], f), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const reader = child.stdout.getReader();
      let seen = "";
      while (!/ready \d+\n/.test(seen)) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += Buffer.from(value).toString();
      }
      expect(seen).toMatch(/ready \d+\n/);
      child.kill(signal);
      const rest = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; seen += Buffer.from(value).toString(); } })();
      const code = await child.exited;
      await rest;
      expect({ signal, code }).toEqual({ signal, code: 7 });
      expect(seen).toContain("got");
      expect(await readFile(f.file, "utf8")).toBe(KILLED);
      // The command's own shell (the process id it printed) is gone; no other process is looked at.
      const commandPid = Number(/ready (\d+)/.exec(seen)![1]);
      expect(processGone(commandPid)).toBe(true);
    }
  });

  test("a path the shell could take for more than a path is refused when the wrapper is made", () => {
    expect(() => memoryCaptureCommand(["true"], "/out/it's", "/src")).toThrow("cannot be passed to a shell");
    expect(() => memoryCaptureCommand(["true"], "/out/f", "/src; rm x")).toThrow("cannot be passed to a shell");
  });
});

describe("the memory events of a capture, as the watch reads them", () => {
  /** Starts the watch of a Podman container that cannot be asked, and finishes it after the files were written to the capture folder. */
  async function watched(write: (folder: string) => Promise<void>) {
    const f = await fixture(null);
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture });
    await write(f.capture);
    await watch.finish();
    return { killed: watch.killedForMemory, peak: watch.memoryPeak, removed: !existsSync(f.capture) };
  }
  const put = (content: string) => (folder: string) => writeFile(path.join(folder, MEMORY_CAPTURE_FILE), content);
  const peak = (content: string) => (folder: string) => writeFile(path.join(folder, MEMORY_PEAK_FILE), content);
  const both = (events: string, use: string | null) => async (folder: string) => { await put(events)(folder); if (use !== null) await peak(use)(folder); };
  const MIB64 = 64 * 1024 ** 2;

  test("AC-6.1: a kill is reported exactly when the record shows oom_kill above 0, whatever the peak", async () => {
    const no: [string, (folder: string) => Promise<void>][] = [
      ["no file", async () => undefined],
      ["an empty file", put("")],
      ["no kill", put("oom 0\noom_kill 0\n")],
      ["no kill, a peak of the whole limit", both("oom 0\noom_kill 0\n", `${MIB64}\n`)],
      ["an oom without a kill", put("oom 1\noom_kill 0\n")],
      ["garbled text", put("garbled text, not a record")],
      ["a kill that is no number", put("oom_kill abc\n")],
    ];
    for (const [label, write] of no) expect({ label, killed: (await watched(write)).killed }).toEqual({ label, killed: false });
    const yes: [string, (folder: string) => Promise<void>, number | null][] = [
      ["oom and kill", put("oom 1\noom_kill 1\n"), null],
      ["a kill with no peak file", put("oom 0\noom_kill 1\n"), null],
      ["a peak of 1 MiB", both("oom 0\noom_kill 1\n", `${1024 ** 2}\n`), 1024 ** 2],
      ["a peak of 60 MiB", both("oom 0\noom_kill 1\n", "62914560\n"), 62914560],
      ["a peak of 64 MiB", both("oom 0\noom_kill 1\n", `${MIB64}\n`), MIB64],
    ];
    for (const [label, write, expected] of yes) expect({ label, ...(await watched(write)) }).toMatchObject({ label, killed: true, peak: expected });
    // The peak is known when it is a valid whole number and not otherwise, with or without a kill.
    expect((await watched(both("oom 0\noom_kill 0\n", `${MIB64}\n`))).peak).toBe(MIB64);
    for (const text of ["garbled", "-5\n", "1.5\n", "0\n", ""]) expect((await watched(both(KILLED, text))).peak).toBeNull();
  });

  test("AC-12.2: nothing is decided while the container runs: the record is read once the watch is finished, with no waiting between", async () => {
    const f = await fixture(null);
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture });
    await put("oom 1\noom_kill 1\n")(f.capture);
    expect(watch.killedForMemory).toBe(false);
    await watch.finish();
    expect(watch.killedForMemory).toBe(true);
  });

  test("AC-24.2: finishing a watch does not wait for its poll pause, so it ends while the clock stands still", async () => {
    const f = await fixture(null);
    jest.useFakeTimers();
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture });
    // The loop has run an iteration and is parked in its poll pause on the clock the test holds; the clock is never moved.
    await afterReactions();
    await afterReactions();
    expect(await watch.finish()).toBeNull();
    expect(existsSync(f.capture)).toBe(false);
  });

  test("a finished watch removes the capture folder it read, and keeps what it read when it is finished again", async () => {
    const f = await fixture(null);
    const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture });
    await both(KILLED, PEAK)(f.capture);
    await watch.finish();
    expect(existsSync(f.capture)).toBe(false);
    await watch.finish();
    expect(watch.killedForMemory).toBe(true);
    expect(watch.memoryPeak).toBe(62914560);
  });

  test("the watch says the shell is missing when the container's wrapper wrote neither file, and not when it wrote either", async () => {
    const seen = async (write: (folder: string) => Promise<void>) => {
      const f = await fixture(null);
      const watch = watchProcessLimit("podman", path.join(f.folder, "no-such-engine"), "c1", {}, { captureFolder: f.capture });
      await write(f.capture);
      await watch.finish();
      await watch.finish();
      return watch.shellMissing;
    };
    expect(await seen(async () => undefined)).toBe(true);
    expect(await seen(put(""))).toBe(false);
    expect(await seen(peak(PEAK))).toBe(false);
    expect(watchProcessLimit("docker", "none", "c1", {}, {}).shellMissing).toBe(false);
  });

  test("AC-2.5: only a small regular file of the capture folder is read, never a link, for the record and for the peak", async () => {
    const linked = (name: string, text: string) => async (folder: string) => {
      const target = path.join(folder, "..", `elsewhere-${name}-${process.pid}`);
      await writeFile(target, text);
      folders.push(target);
      await symlink(target, path.join(folder, name));
    };
    expect((await watched(linked(MEMORY_CAPTURE_FILE, "oom 1\noom_kill 1\n"))).killed).toBe(false);
    expect((await watched(async (folder) => { await put("oom 1\noom_kill 1\n")(folder); await linked(MEMORY_PEAK_FILE, "62914560")(folder); })).peak).toBeNull();
    expect((await watched(put(`oom 1\noom_kill 1\n${"x".repeat(10 * 1024 * 1024)}`))).killed).toBe(false);
    expect((await watched(peak(`62914560${" ".repeat(10 * 1024 * 1024)}`))).peak).toBeNull();
    expect((await watched(put(`oom 1\noom_kill 1\n${"x".repeat(200)}\n`))).killed).toBe(true);
    expect((await watched(async (folder) => { await mkdir(path.join(folder, MEMORY_CAPTURE_FILE)); })).killed).toBe(false);
  });

  test("the reader gives nothing for a folder that does not exist", () => {
    expect(readMemoryCapture(path.join(tmpdir(), "no-such-capture-folder-for-this-test"))).toBeNull();
  });
});
