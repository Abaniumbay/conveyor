import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { DiskSnapshot, DISK_SNAPSHOT_INTERVAL_MS, type DirectoryMeasure } from "../../src/app/disk-snapshot";
import { log } from "../../src/log/logger";
import { until as waitUntil, afterReactions } from "../support/wait";

const MINUTE = 60_000;

/** A clock and timer the test drives: advance() moves time and runs every timer that falls due. */
function world() {
  let now = 1_000_000;
  let timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  return {
    now: () => now,
    schedule: (run: () => void, ms: number) => {
      const timer = { at: now + ms, run, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
    pending: () => timers.filter((timer) => timer.live).length,
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = timers.filter((timer) => timer.live && timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = Math.max(now, due.at);
        due.live = false;
        due.run();
        await settle();
      }
      now = target;
      timers = timers.filter((timer) => timer.live);
    },
  };
}
const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); await afterReactions(); };

const DIRECTORIES = { state: "/s", logs: "/l", artifacts: "/a", worktrees: "/w", backups: "/b" };

function counting(outcomes: (name: string, call: number) => number | null | Error = () => 100) {
  const starts: Array<{ name: string; at: number }> = [];
  const counts: Record<string, number> = {};
  return {
    starts, counts,
    measure: ((name: string) => {
      counts[name] = (counts[name] ?? 0) + 1;
      const outcome = outcomes(name, counts[name]!);
      if (outcome instanceof Error) return Promise.reject(outcome);
      return Promise.resolve(outcome);
    }) as DirectoryMeasure,
  };
}

afterEach(() => log.configure({ sinks: [] }));

describe("DiskSnapshot", () => {
  test("AC-3.1 AC-4.1: figures appear once measured and a directory without one is absent", async () => {
    const clock = world();
    const measured = counting((name) => (name === "state" ? 0 : name === "logs" ? 1024 : new Error("denied")));
    const snapshot = new DiskSnapshot({ directories: DIRECTORIES, measure: measured.measure, ...clock });
    expect(snapshot.sizes()).toEqual({});
    snapshot.start();
    await settle();
    expect(snapshot.sizes()).toEqual({ state: 0, logs: 1024 });
    snapshot.stop();
  });

  test("AC-5.1 AC-5.2: reading never measures; a pass runs exactly each five minutes, busy or idle", async () => {
    for (const busy of [true, false]) {
      const clock = world();
      const measured = counting();
      const snapshot = new DiskSnapshot({ directories: DIRECTORIES, measure: measured.measure, ...clock });
      snapshot.start();
      await settle();
      expect(measured.counts).toEqual({ state: 1, logs: 1, artifacts: 1, worktrees: 1, backups: 1 });
      for (let request = 0; request < 50; request += 1) snapshot.sizes();
      await clock.advance(4 * MINUTE + 59_000);
      if (busy) for (let request = 0; request < 50; request += 1) snapshot.sizes();
      expect(measured.counts.state).toBe(1);
      await clock.advance(1000);
      expect(measured.counts).toEqual({ state: 2, logs: 2, artifacts: 2, worktrees: 2, backups: 2 });
      for (let interval = 3; interval <= 4; interval += 1) {
        for (let tick = 0; tick < 30; tick += 1) { if (busy) snapshot.sizes(); await clock.advance(10_000); }
        expect(measured.counts.state).toBe(interval);
      }
      snapshot.stop();
    }
  });

  test("AC-5.3: a pass slower than the interval is never overlapped and the next start is an interval later at the earliest", async () => {
    const clock = world();
    const starts: number[] = [];
    let release!: () => void;
    let concurrent = 0;
    let overlapped = false;
    const measure: DirectoryMeasure = async (name) => {
      if (name !== "state") return 1;
      starts.push(clock.now());
      concurrent += 1;
      overlapped ||= concurrent > 1;
      if (starts.length === 1) await new Promise<void>((resolve) => { release = resolve; });
      concurrent -= 1;
      return 7;
    };
    const snapshot = new DiskSnapshot({ directories: DIRECTORIES, measure, ...clock });
    snapshot.start();
    await settle();
    await clock.advance(12 * MINUTE);
    expect(starts).toHaveLength(1);
    expect(snapshot.sizes()).toEqual({});
    release();
    await settle();
    await clock.advance(MINUTE);
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(DISK_SNAPSHOT_INTERVAL_MS);
    expect(overlapped).toBe(false);
    snapshot.stop();
  });

  test("AC-5.2: every directory starts at least an interval after its own previous start, even when an earlier one speeds up", async () => {
    const clock = world();
    const starts: Record<string, number[]> = {};
    const calls: Record<string, number> = {};
    const measure: DirectoryMeasure = async (name) => {
      (starts[name] ??= []).push(clock.now());
      calls[name] = (calls[name] ?? 0) + 1;
      // logs is slow in the first pass and fast afterwards, which used to pull artifacts closer.
      if (name === "logs" && calls[name] === 1) await new Promise<void>((resolve) => clock.schedule(resolve, 2 * MINUTE));
      return 1;
    };
    const snapshot = new DiskSnapshot({ directories: DIRECTORIES, measure, ...clock });
    snapshot.start();
    await settle();
    await clock.advance(20 * MINUTE);
    snapshot.stop();
    for (const name of Object.keys(DIRECTORIES)) {
      expect(starts[name]!.length).toBeGreaterThan(2);
      for (let i = 1; i < starts[name]!.length; i += 1) expect(starts[name]![i]! - starts[name]![i - 1]!).toBeGreaterThanOrEqual(DISK_SNAPSHOT_INTERVAL_MS);
    }
  });

  test("AC-3.3 AC-5.4: a failed measurement keeps the last good figure and is not retried inside the interval", async () => {
    const clock = world();
    const measured = counting((name, call) => (name === "state" ? (call === 1 ? 4096 : new Error("boom")) : name === "logs" ? 100 : name === "artifacts" && call === 1 ? new Error("boom") : 5));
    const snapshot = new DiskSnapshot({ directories: DIRECTORIES, measure: measured.measure, ...clock });
    snapshot.start();
    await settle();
    expect(snapshot.sizes().artifacts).toBeUndefined();
    for (const step of [MINUTE, 3 * MINUTE, 59_000]) { await clock.advance(step); snapshot.sizes(); }
    expect(measured.counts.artifacts).toBe(1);
    await clock.advance(1000);
    expect(measured.counts.artifacts).toBe(2);
    expect(snapshot.sizes()).toEqual({ state: 4096, logs: 100, artifacts: 5, worktrees: 5, backups: 5 });
    snapshot.stop();
  });

  test("AC-5.5: stopping ends the schedule and drops a pending pass's result", async () => {
    const clock = world();
    let release!: () => void;
    const measured = counting();
    let pendingSecond = false;
    const measure: DirectoryMeasure = async (name, directory) => {
      if (measured.counts.state === 1 && name === "state" && !pendingSecond) {
        pendingSecond = true;
        measured.counts.state = 2;
        await new Promise<void>((resolve) => { release = resolve; });
        return 999;
      }
      return measured.measure(name, directory);
    };
    const snapshot = new DiskSnapshot({ directories: DIRECTORIES, measure, ...clock });
    snapshot.start();
    await settle();
    await clock.advance(5 * MINUTE);
    snapshot.stop();
    release();
    await settle();
    expect(snapshot.sizes().state).toBe(100);
    const before = { ...measured.counts };
    await clock.advance(15 * MINUTE);
    expect(measured.counts).toEqual(before);
    expect(clock.pending()).toBe(0);
  });

  describe("the real measurer", () => {
    const roots: string[] = [];
    afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

    test("AC-3.2: agrees with du -sk times 1024 and skips a missing directory", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "conveyor-disk-"));
      roots.push(root);
      await mkdir(path.join(root, "a/b/c"), { recursive: true });
      await mkdir(path.join(root, "empty"));
      for (const name of ["one", "two", "three"]) await writeFile(path.join(root, "a/b", name), Buffer.alloc(10_000));
      const directories = { tree: path.join(root, "a"), empty: path.join(root, "empty"), whole: root, missing: path.join(root, "nope") };
      const snapshot = new DiskSnapshot({ directories, schedule: () => () => {} });
      snapshot.start();
      await waitUntil(() => Object.keys(snapshot.sizes()).length >= 3);
      snapshot.stop();
      const sizes = snapshot.sizes();
      expect(Object.keys(sizes).sort()).toEqual(["empty", "tree", "whole"]);
      for (const [name, directory] of Object.entries(directories)) {
        if (name === "missing") continue;
        const du = Bun.spawnSync(["du", "-sk", directory]).stdout.toString();
        expect(sizes[name]).toBe(Number(du.split(/\s/)[0]) * 1024);
      }
    });
  });
});
