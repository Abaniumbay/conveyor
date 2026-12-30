import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { WaitDispatcher } from "../../src/app/wait-dispatcher";
import { waitEventListenerContext } from "../../src/app/wait-listener";
import { GitHubEventListener, LISTEN_EVENTS, type ListenerBackoff } from "../../src/plugins/github/shared/event-listener";
import { ConveyorStore } from "../../src/db/store";
import { ciTopic, changeTopic } from "../../src/events/topics";
import { ConsoleSink, log, type LogRecord } from "../../src/log/logger";
import { childPids, until } from "../support/wait";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
// Every test runs at this instant, so a wake-up that is "not yet due" is one that lies after it.
const T0 = Date.parse("2030-01-01T00:00:00.000Z");
const FUTURE = () => new Date(Date.now() + 5 * 60_000).toISOString();
const FAST: Partial<ListenerBackoff> = { baseMs: 20, capMs: 80, stableMs: 10_000 };

const directories: string[] = [];
const stores: ConveyorStore[] = [];
const listeners: GitHubEventListener[] = [];
let records: LogRecord[] = [];

afterEach(async () => {
  jest.useRealTimers();
  setSystemTime();
  for (const listener of listeners.splice(0)) listener.close();
  for (const store of stores.splice(0)) store.close();
  log.configure({ sinks: [new ConsoleSink()] });
  records = [];
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// The documented shape of `gh event listen` output: one CloudEvent per line (see src/plugins/github/shared/event-listener.ts).
const suite = (repository: string, sha: string, conclusion: string | null) => JSON.stringify({
  specversion: "1.0", id: "e1", type: "com.github.pull_request.check_suite.status.changed.v1",
  data: { api_url: `https://api.github.com/repos/${repository}/check-suites/9`, head_sha: sha, conclusion },
});
const pullRequestEvent = (kind: string, repository: string, number: number) => JSON.stringify({
  specversion: "1.0", id: "e2", type: `com.github.pull_request.${kind}.v1`,
  data: { api_url: `https://api.github.com/repos/${repository}/pulls/${number}` },
});

/** The timers the listener has pending; only a test with fake timers reads it. */
const pendingTimers = () => jest.getTimerCount();

async function world() {
  setSystemTime(T0);
  const dir = await mkdtemp(path.join(tmpdir(), "conveyor-listener-"));
  directories.push(dir);
  const store = await ConveyorStore.open(path.join(dir, "db.sqlite"));
  stores.push(store);
  store.recordConfigSnapshot("hash", {});
  for (const [id, address] of [["app", "Owner/App"], ["other", "Owner/Other"]] as const) {
    store.upsertRepository({ id, configName: id, source: "github", address, folder: `/srv/${id}`, configHash: "hash" });
  }
  const journal = store.executions();
  let issues = 0;
  const wakes: string[] = [];
  const dispatcher = new WaitDispatcher({
    journal,
    addressOf: () => null,
    numberOf: () => null,
    wake: (issueId) => { wakes.push(issueId); journal.wakeNow(issueId); },
  });
  log.configure({ sinks: [{ write: (record) => { records.push(record); } }] });

  /** A fake `gh`: records `pid epoch-ns args` per spawn, then runs `body`. */
  async function fakeGh(body: string, name = "gh"): Promise<string> {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\necho "$$ $(date +%s%N) $*" >> "${dir}/spawns"\n${body}\n`);
    await chmod(file, 0o755);
    return file;
  }
  const spawns = async () => (existsSync(path.join(dir, "spawns")) ? (await readFile(path.join(dir, "spawns"), "utf8")).trim().split("\n").filter(Boolean) : []);
  const spawnPids = async () => (await spawns()).map((line) => Number(line.split(" ")[0]));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** Writes the lines a fake gh prints (via `cat`). */
  const lines = async (...text: string[]) => { await writeFile(path.join(dir, "lines"), text.map((line) => `${line}\n`).join("")); };

  function park(repositoryId: string, number: number, topics: string[], kind: "ci" | "change" = "ci", wakeAt = FUTURE()) {
    const id = `issue-${++issues}`;
    store.upsertIssue({
      id, repositoryId, sourceNumber: number, sourceUrl: "https://example.com/1", title: "T", body: "B",
      sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    const epoch = journal.stageEpoch(id);
    const { record } = journal.planExecution({ itemId: id, stage: "review", stageEpoch: epoch, attempt: 1, list: "exit-gate", taskInstanceId: "gate" });
    journal.markPending(record.id, { wakeAt, deadlineAt: null, waitFor: { topics, kind } }, epoch);
    journal.saveCursor({ issueId: id, stage: "review", stageEpoch: epoch, attempt: 1, returns: 0, list: "exit-gate", taskInstanceId: "gate", state: "pending", feedback: null, pendingSince: null, wakeAt, deadlineAt: null }, epoch);
    return { id, epoch, wakeAt };
  }
  const end = (issue: { id: string; epoch: number }) => journal.clearCursor(issue.id, issue.epoch);
  const wakeAt = (id: string) => journal.getCursor(id)!.wakeAt;
  const wokenEvents = (id: string) => (store.sqlite().query("SELECT COUNT(*) AS n FROM events WHERE type = 'task.woken' AND issue_id = ?").get(id) as { n: number }).n;

  /** The cache drops the listener asks for, in order. */
  const forgotten: string[] = [];
  const cache = { forgetChange: (address: string, number: number) => { forgotten.push(`change ${address} ${number}`); }, forgetRepository: (address: string) => { forgotten.push(`repository ${address}`); } };

  function listener(command: string, backoff: Partial<ListenerBackoff> = FAST) {
    const instance = new GitHubEventListener({
      ...waitEventListenerContext({ journal, addresses: () => ["Owner/App", "Owner/Other"], dispatcher }),
      cache,
      command,
      backoff,
    });
    instance.start();
    listeners.push(instance);
    return instance;
  }
  const warnings = () => records.filter((record) => record.level === "warn");
  /**
   * A second wait and the event that wakes it. A fake gh prints it after the events that must wake nothing,
   * and the listener handles a stream's lines in order, so its wake shows every earlier line was handled.
   */
  function sentinel() {
    const item = park("app", 9999, [changeTopic("Owner/App", 9999)], "change");
    return { item, line: pullRequestEvent("review.submitted", "Owner/App", 9999), handled: () => until(() => wakes.includes(item.id)) };
  }
  return { sentinel, dir, store, journal, fakeGh, spawns, spawnPids, alive, lines, park, end, wakeAt, wokenEvents, listener, wakes, warnings, forgotten, cache, dispatcher };
}

const HOLD = "exec sleep 60";
const emit = (dir: string) => `cat "${dir}/lines"; ${HOLD}`;

describe("listener lifecycle", () => {
  test("AC-1.1 one process per repository with a pending wait, not one per sync or wait", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    const gh = await w.fakeGh(HOLD);
    const before = childPids();
    const listener = w.listener(gh);
    listener.sync();
    listener.sync();
    // A process is started inside sync(), so these are all the processes that were started.
    expect(childPids().filter((pid) => !before.includes(pid))).toHaveLength(1);
    await until(async () => (await w.spawns()).length === 1);
    const spawned = await w.spawns();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toContain("event listen");
    expect(spawned[0]).toContain("Owner/App");
    expect(spawned[0]).toContain(LISTEN_EVENTS[0]);
    expect(listener.active).toEqual(["owner/app"]);
  });

  test("AC-1.2 the subscription stops with the last wait and is kept while another is pending", async () => {
    const w = await world();
    const a = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const b = w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    const gh = await w.fakeGh(HOLD);
    const before = childPids();
    const listener = w.listener(gh);
    expect(childPids().filter((child) => !before.includes(child))).toHaveLength(1);
    await until(async () => (await w.spawns()).length === 1);
    const [pid] = await w.spawnPids();
    w.end(a);
    listener.sync();
    expect(listener.active).toEqual(["owner/app"]);
    expect(w.alive(pid!)).toBe(true);
    w.end(b);
    listener.sync();
    await until(() => !w.alive(pid!));
    expect(listener.active).toEqual([]);
    expect(await w.spawns()).toHaveLength(1);
  });

  test("AC-1.3 repositories are independent", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const gh = await w.fakeGh(HOLD);
    const before = childPids();
    const listener = w.listener(gh);
    expect(childPids().filter((pid) => !before.includes(pid))).toHaveLength(1);
    await until(async () => (await w.spawns()).length === 1);
    expect((await w.spawns())[0]).toContain("Owner/App");
    w.park("other", 2, [ciTopic("Owner/Other", SHA)]);
    listener.sync();
    await until(async () => (await w.spawns()).length === 2);
    expect((await w.spawns())[1]).toContain("Owner/Other");
    expect(listener.active).toEqual(["owner/app", "owner/other"]);
  });

  test("AC-1.4 a stale epoch or an item that is not pending keeps no subscription", async () => {
    const w = await world();
    const running = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    w.store.sqlite().query("UPDATE stage_cursors SET state = 'running' WHERE issue_id = ?").run(running.id);
    const stale = w.park("app", 2, [ciTopic("Owner/App", OTHER_SHA)]);
    w.store.sqlite().query("UPDATE wait_subscriptions SET stage_epoch = ? WHERE issue_id = ?").run(stale.epoch + 1, stale.id);
    const gh = await w.fakeGh(HOLD);
    const before = childPids();
    const listener = w.listener(gh);
    listener.sync();
    expect(childPids().filter((pid) => !before.includes(pid))).toEqual([]);
    expect(listener.active).toEqual([]);
    // A subscription that was valid is stopped once its item is no longer pending.
    const live = w.park("other", 3, [ciTopic("Owner/Other", SHA)]);
    listener.sync();
    await until(async () => (await w.spawns()).length === 1);
    const [pid] = await w.spawnPids();
    w.store.sqlite().query("UPDATE stage_cursors SET state = 'running' WHERE issue_id = ?").run(live.id);
    listener.sync();
    await until(() => !w.alive(pid!));
  });
});

describe("wakes", () => {
  test("AC-2.1 a completed check suite wakes the CI wait of its head at once", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    await w.lines(suite("Owner/App", SHA, "success"));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakes.length === 1);
    expect(w.wakes).toEqual([item.id]);
    // The poll was due five minutes later: the event woke the wait before that.
    expect(Date.parse(w.wakeAt(item.id)!)).toBeLessThanOrEqual(T0);
    expect(Date.parse(w.wakeAt(item.id)!)).toBeLessThan(Date.parse(item.wakeAt));
    expect(w.wokenEvents(item.id)).toBe(1);
  });

  test("AC-2.2 a check suite that has not completed wakes nothing", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const last = w.sentinel();
    await w.lines(suite("Owner/App", SHA, null), suite("Owner/App", SHA, ""), JSON.stringify({
      type: "com.github.pull_request.check_suite.status.changed.v1",
      data: { api_url: "https://api.github.com/repos/Owner/App/check-suites/9", head_sha: SHA },
    }), last.line);
    w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    expect(w.wakes).toEqual([last.item.id]);
    expect(w.wakeAt(item.id)).toBe(item.wakeAt);
    expect(w.wokenEvents(item.id)).toBe(0);
  });

  test("AC-2.3 a completion for another head wakes only that head's wait", async () => {
    const w = await world();
    const s = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const t = w.park("app", 2, [ciTopic("Owner/App", OTHER_SHA)]);
    const last = w.sentinel();
    await w.lines(suite("Owner/App", OTHER_SHA, "success"), last.line);
    w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    expect(w.wakes).toEqual([t.id, last.item.id]);
    expect(w.wakeAt(s.id)).toBe(s.wakeAt);
  });

  test("AC-2.4 the repository matches case-insensitively", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    expect(ciTopic("Owner/App", SHA)).toBe(`ci:owner/app:${SHA}`);
    await w.lines(suite("OWNER/app", SHA, "failure"));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakes.includes(item.id));
  });

  async function prWake(kind: string): Promise<void> {
    const w = await world();
    const item = w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    await w.lines(pullRequestEvent(kind, "Owner/App", 5));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakes.length === 1);
    expect(w.wakes).toEqual([item.id]);
    expect(Date.parse(w.wakeAt(item.id)!)).toBeLessThanOrEqual(T0);
    expect(Date.parse(w.wakeAt(item.id)!)).toBeLessThan(Date.parse(item.wakeAt));
    expect(w.wokenEvents(item.id)).toBe(1);
  }

  test("AC-3.1 a pull request review event wakes the change wait", () => prWake("review.submitted"));
  test("AC-3.2 a pull request merge conflict event wakes the change wait", () => prWake("merge_conflict.changed"));
  test("AC-3.3 a pull request head change event wakes the change wait", () => prWake("head.changed"));

  test("AC-3.4 an event for another pull request wakes only that one", async () => {
    const w = await world();
    const a = w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    const b = w.park("app", 6, [changeTopic("Owner/App", 6)], "change");
    const last = w.sentinel();
    await w.lines(pullRequestEvent("review.submitted", "Owner/App", 6), last.line);
    w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    expect(w.wakes).toEqual([b.id, last.item.id]);
    expect(w.wakeAt(a.id)).toBe(a.wakeAt);
  });

  test("AC-3.5 each event wakes the kind of wait it concerns", async () => {
    const w = await world();
    const c = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const d = w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    const last = w.sentinel();
    await w.lines(pullRequestEvent("review.submitted", "Owner/App", 5), last.line);
    const gh = await w.fakeGh(emit(w.dir));
    w.listener(gh);
    await last.handled();
    expect(w.wakes).toEqual([d.id, last.item.id]);
    expect(w.wakeAt(c.id)).toBe(c.wakeAt);
  });

  test("AC-3.5 a check suite completion wakes the CI wait only", async () => {
    const w = await world();
    const c = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const d = w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    const last = w.sentinel();
    await w.lines(suite("Owner/App", SHA, "success"), last.line);
    w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    expect(w.wakes).toEqual([c.id, last.item.id]);
    expect(w.wakeAt(d.id)).toBe(d.wakeAt);
  });
});

describe("events that wake nothing", () => {
  test("AC-4.1 an event without a pending wait is ignored and starts nothing", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const last = w.sentinel();
    await w.lines(pullRequestEvent("review.submitted", "Owner/App", 99), suite("Owner/App", OTHER_SHA, "success"), pullRequestEvent("head.changed", "Owner/App", 99), last.line);
    const listener = w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    expect(w.wakes).toEqual([last.item.id]);
    expect(w.wokenEvents(item.id)).toBe(0);
    expect(w.wakeAt(item.id)).toBe(item.wakeAt);
    expect((w.store.sqlite().query("SELECT COUNT(*) AS n FROM task_executions WHERE state = 'running'").get() as { n: number }).n).toBe(0);
    expect(listener.active).toEqual(["owner/app"]);
    expect(w.warnings()).toEqual([]);
  });

  test("AC-4.2 a stale subscription or a running item wakes nothing", async () => {
    const w = await world();
    const live = w.park("app", 1, [ciTopic("Owner/App", OTHER_SHA)]);
    const stale = w.park("app", 2, [ciTopic("Owner/App", SHA)]);
    w.store.sqlite().query("UPDATE wait_subscriptions SET stage_epoch = ? WHERE issue_id = ?").run(stale.epoch + 1, stale.id);
    const running = w.park("app", 3, [ciTopic("Owner/App", SHA)]);
    w.store.sqlite().query("UPDATE stage_cursors SET state = 'running' WHERE issue_id = ?").run(running.id);
    const last = w.sentinel();
    await w.lines(suite("Owner/App", SHA, "success"), last.line);
    w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    expect(w.wakes).toEqual([last.item.id]);
    expect(w.wokenEvents(stale.id) + w.wokenEvents(running.id)).toBe(0);
    expect(w.wakeAt(live.id)).toBe(live.wakeAt);
  });

  test("AC-4.3 an event of another repository is ignored", async () => {
    const w = await world();
    const app = w.park("app", 1, [ciTopic("Owner/App", OTHER_SHA)]);
    const other = w.park("other", 1, [ciTopic("Owner/Other", SHA)]);
    const last = w.sentinel();
    await w.lines(suite("Owner/Other", SHA, "success"), last.line);
    const gh = await w.fakeGh(emit(w.dir));
    // A listener for the app repository only: the config lists just that repository.
    const instance = new GitHubEventListener({
      ...waitEventListenerContext({ journal: w.journal, addresses: () => ["Owner/App"], dispatcher: new WaitDispatcher({ journal: w.journal, addressOf: () => null, numberOf: () => null, wake: (id) => { w.wakes.push(id); } }) }),
      cache: w.cache, command: gh, backoff: FAST,
    });
    listeners.push(instance);
    instance.start();
    await last.handled();
    expect(w.wakes).toEqual([last.item.id]);
    expect(w.wakeAt(other.id)).toBe(other.wakeAt);
    expect(w.wakeAt(app.id)).toBe(app.wakeAt);
  });
});

describe("what the listener prints", () => {
  test("AC-5.1 a malformed line is logged and skipped, and a later event still wakes", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    await w.lines("{not json", suite("Owner/App", SHA, "success"));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakes.includes(item.id));
    const bad = w.warnings().filter((record) => record.message.includes("not JSON"));
    expect(bad).toHaveLength(1);
    expect(bad[0]!.line).toBe("{not json");
    expect(await w.spawns()).toHaveLength(1);
  });

  test("AC-5.2 JSON of the wrong shape is skipped", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    await w.lines("null", "[]", "{}", "42", '"text"', JSON.stringify({ type: "com.example.other.v1", data: {} }), JSON.stringify({ type: "com.github.pull_request.review.submitted.v1", data: {} }), "", suite("Owner/App", SHA, "success"));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakes.includes(item.id));
    expect(w.wakes).toEqual([item.id]);
    expect(await w.spawns()).toHaveLength(1);
    expect(w.warnings()).toEqual([]);
  });

  test("AC-5.3 a split line is reassembled and a truncated tail is not handled", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const line = suite("Owner/App", SHA, "success");
    const cut = Math.floor(line.length / 2);
    const gh = await w.fakeGh(`printf '%s' '${line.slice(0, cut)}'; sleep 0.2; printf '%s\\n' '${line.slice(cut)}'; printf '%s' '${line.slice(0, cut)}'`);
    w.listener(gh, { baseMs: 60_000, capMs: 60_000, stableMs: 10_000 });
    await until(() => w.warnings().some((record) => record.message.includes("not JSON")));
    expect(w.wakes).toEqual([item.id]);
    expect(w.wokenEvents(item.id)).toBe(1);
  });
});

describe("gh unavailable or failing", () => {
  test("AC-6.1 a missing gh logs once and leaves the poll alone", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const listener = w.listener(path.join(w.dir, "no-such-gh"), { baseMs: 60_000, capMs: 60_000, stableMs: 10_000 });
    await until(() => w.warnings().length === 1);
    // The listener waits to restart: a sync starts no second attempt, which would warn at once.
    for (let i = 0; i < 4; i++) listener.sync();
    expect(w.warnings()).toHaveLength(1);
    expect(w.wakeAt(item.id)).toBe(item.wakeAt);
  });

  test("AC-6.2 a gh too old for `event` logs the cause once; the item is still due at its wake_at", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)], "ci", new Date(T0 + 300).toISOString());
    w.listener(await w.fakeGh(`echo 'unknown command "event" for "gh"' >&2; exit 1`), { baseMs: 60_000, capMs: 60_000, stableMs: 10_000 });
    await until(() => w.warnings().length === 1);
    expect(w.warnings()[0]!.cause).toContain('unknown command "event"');
    expect(w.wakeAt(item.id)).toBe(item.wakeAt);
    const dueAt = (at: number) => (w.store.sqlite().query("SELECT issue_id FROM stage_cursors WHERE wake_at <= ?").all(new Date(at).toISOString()) as Array<{ issue_id: string }>).some((row) => row.issue_id === item.id);
    expect(dueAt(T0)).toBe(false);
    expect(dueAt(T0 + 300)).toBe(true);
  });

  test("AC-6.3 an unauthenticated gh logs once", async () => {
    const w = await world();
    const item = w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    w.listener(await w.fakeGh(`echo 'To get started with GitHub CLI, please run: gh auth login' >&2; exit 4`), { baseMs: 60_000, capMs: 60_000, stableMs: 10_000 });
    await until(() => w.warnings().length === 1);
    // The restart delay is a minute, so this one warning is the only one there can be.
    expect(w.warnings()).toHaveLength(1);
    expect(w.warnings()[0]!.exitCode).toBe(4);
    expect(w.warnings()[0]!.cause).toContain("gh auth login");
    expect(w.wakeAt(item.id)).toBe(item.wakeAt);
  });

  test("AC-6.4 an unexpected exit logs one warning and does not touch the poll wake", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    w.listener(await w.fakeGh("exit 1"), { baseMs: 60_000, capMs: 60_000, stableMs: 10_000 });
    await until(() => w.warnings().length === 1);
    expect(w.warnings()).toHaveLength(1);
    expect(w.wakeAt(item.id)).toBe(item.wakeAt);
    expect(w.wakes).toEqual([]);
  });
});

describe("restart", () => {
  test("AC-7.1 an unexpected exit is followed by a restart that can wake", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    await w.lines(suite("Owner/App", SHA, "success"));
    const gh = await w.fakeGh(`if [ "$(wc -l < "${w.dir}/spawns")" -le 1 ]; then exit 1; fi\n${emit(w.dir)}`);
    w.listener(gh);
    await until(() => w.wakes.includes(item.id));
    expect(await w.spawns()).toHaveLength(2);
    const pids = await w.spawnPids();
    expect(w.alive(pids[1]!)).toBe(true);
  });

  /** A gh that fails at once; the restart timer is the test's, so each delay is read from the clock it moves. */
  async function failingListenerOnControlledClock(backoff: ListenerBackoff) {
    jest.useFakeTimers();
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const listener = w.listener(await w.fakeGh("exit 1"), backoff);
    return { w, listener };
  }

  /** The restart that follows the n-th exit: not before `delay` has passed, and at exactly `delay`. */
  async function restartsAfter(w: Awaited<ReturnType<typeof world>>, delay: number, spawned: number): Promise<void> {
    await until(() => w.warnings().length === spawned);
    expect(pendingTimers()).toBe(1);
    jest.advanceTimersByTime(delay - 1);
    expect(pendingTimers()).toBe(1);
    jest.advanceTimersByTime(1);
    expect(pendingTimers()).toBe(0);
    await until(async () => (await w.spawns()).length === spawned + 1);
  }

  test("AC-7.2 the delay doubles from the base up to the cap", async () => {
    const { w } = await failingListenerOnControlledClock({ baseMs: 20, capMs: 80, stableMs: 150 });
    await restartsAfter(w, 20, 1);
    await restartsAfter(w, 40, 2);
    await restartsAfter(w, 80, 3);
    await restartsAfter(w, 80, 4);
    expect(await w.spawns()).toHaveLength(5);
  });

  test("AC-7.2 the delay returns to the base after a run that stayed up", async () => {
    jest.useFakeTimers();
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    // The fourth run stays up until the test releases it; the others exit at once.
    const release = path.join(w.dir, "release");
    const gh = await w.fakeGh(`if [ "$(wc -l < "${w.dir}/spawns")" -eq 4 ]; then while [ ! -e "${release}" ]; do sleep 0.05; done; fi\nexit 1`);
    w.listener(gh, { baseMs: 20, capMs: 80, stableMs: 150 });
    await restartsAfter(w, 20, 1);
    await restartsAfter(w, 40, 2);
    await restartsAfter(w, 80, 3);
    await until(async () => (await w.spawns()).length === 4);
    // The run has been up for the stable threshold when it ends.
    setSystemTime(Date.now() + 150);
    await writeFile(release, "");
    await restartsAfter(w, 20, 4);
    expect(await w.spawns()).toHaveLength(5);
  });

  test("AC-7.3 no restart once the wait ended, and the timer is cancelled", async () => {
    const { w, listener } = await failingListenerOnControlledClock({ baseMs: 300, capMs: 300, stableMs: 10_000 });
    const item = { id: "issue-1", epoch: w.journal.stageEpoch("issue-1") };
    await until(() => w.warnings().length === 1);
    expect(pendingTimers()).toBe(1);
    const known = childPids();
    w.end(item);
    listener.sync();
    expect(pendingTimers()).toBe(0);
    jest.advanceTimersByTime(600);
    expect(childPids().filter((pid) => !known.includes(pid))).toEqual([]);
    expect(await w.spawns()).toHaveLength(1);
    expect(w.warnings()).toHaveLength(1);
    expect(listener.active).toEqual([]);
  });

  test("AC-6.5 one warning per failure, none duplicated", async () => {
    // The restart timer is the test's: it moves it by the base delay after each failure that was reported.
    const { w, listener } = await failingListenerOnControlledClock({ baseMs: 20, capMs: 20, stableMs: 10_000 });
    await restartsAfter(w, 20, 1);
    await restartsAfter(w, 20, 2);
    await until(() => w.warnings().length === 3);
    // Stop at the third failure: closing keeps further exits out of the count.
    listener.close();
    expect(listener.active).toEqual([]);
    // Each failure was reported once: one warning for each of the three spawns.
    expect(await w.spawns()).toHaveLength(3);
    expect(w.warnings()).toHaveLength(3);
  });

  test("AC-7.4 a deliberate stop is neither a warning nor a restart", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const listener = w.listener(await w.fakeGh(HOLD));
    await until(async () => (await w.spawns()).length === 1);
    const [pid] = await w.spawnPids();
    w.end(item);
    listener.sync();
    await until(() => !w.alive(pid!));
    const second = w.park("app", 2, [ciTopic("Owner/App", SHA)]);
    listener.sync();
    await until(async () => (await w.spawns()).length === 2);
    const pids = await w.spawnPids();
    listener.close();
    await until(() => !w.alive(pids[1]!));
    w.end(second);
    expect(listener.active).toEqual([]);
    expect(await w.spawns()).toHaveLength(2);
    expect(w.warnings()).toEqual([]);
  });
});

describe("a wake only makes the item due", () => {
  test("AC-8.3 the payload writes nothing but the wake", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const tables = ["ci_indicators", "github_read_cache", "github_mirror", "change_records"]
      .filter((name) => w.store.sqlite().query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    const snapshot = () => tables.map((name) => JSON.stringify(w.store.sqlite().query(`SELECT * FROM ${name}`).all()));
    const before = snapshot();
    const suites = w.store.sqlite().query("SELECT type, COUNT(*) AS n FROM events GROUP BY type ORDER BY type").all();
    await w.lines(suite("Owner/App", SHA, "failure"));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakes.length === 1);
    expect(snapshot()).toEqual(before);
    const after = w.store.sqlite().query("SELECT type, COUNT(*) AS n FROM events GROUP BY type ORDER BY type").all() as Array<{ type: string; n: number }>;
    const changed = after.filter((row) => (suites as Array<{ type: string; n: number }>).find((old) => old.type === row.type)?.n !== row.n).map((row) => row.type);
    expect(changed).toEqual(["task.woken"]);
    expect(w.journal.getCursor(item.id)!.state).toBe("pending");
  });

  test("AC-8.4 a burst of events wakes the wait once", async () => {
    const w = await world();
    const item = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const line = suite("Owner/App", SHA, "success");
    const last = w.sentinel();
    await w.lines(line, line, line, line, line, last.line);
    w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    expect(w.wakes).toEqual([item.id, last.item.id]);
    expect(w.wokenEvents(item.id)).toBe(1);
  });
});

describe("cached reads", () => {
  test("a matching event drops the cached reads of its pull request before waking the wait", async () => {
    const w = await world();
    const issue = w.park("app", 5, [changeTopic("Owner/App", 5)], "change");
    await w.lines(pullRequestEvent("review.submitted", "Owner/App", 5));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakeAt(issue.id) !== issue.wakeAt);
    expect(w.forgotten).toEqual(["change Owner/App 5"]);
  });

  test("a finished check suite that names no pull request drops the repository's cached reads", async () => {
    const w = await world();
    const issue = w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    await w.lines(suite("Owner/App", SHA, "success"));
    w.listener(await w.fakeGh(emit(w.dir)));
    await until(() => w.wakeAt(issue.id) !== issue.wakeAt);
    expect(w.forgotten).toEqual(["repository Owner/App"]);
  });

  test("an event no wait is pending for drops nothing", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const last = w.sentinel();
    await w.lines(pullRequestEvent("review.submitted", "Owner/App", 99), suite("Owner/App", OTHER_SHA, "success"), last.line);
    w.listener(await w.fakeGh(emit(w.dir)));
    await last.handled();
    // Only the sentinel's own pull request was dropped.
    expect(w.forgotten).toEqual(["change Owner/App 9999"]);
  });
});

describe("listener subscription", () => {
  const P = "com.github.pull_request.";
  const MERGE = `${P}merge_conflict.changed.v1`;
  const [REVIEW, STATE, HEAD, SUITE] = [`${P}review.submitted.v1`, `${P}state.changed.v1`, `${P}head.changed.v1`, `${P}check_suite.status.changed.v1`];
  const eventsOf = (line: string) => line.split("--event ")[1]!.trim().split(",");
  const refusal = (...types: string[]) => `echo 'invalid subscription request: HTTP 422: Unsupported event types: ${types.join(", ")} (https://api.github.com/event-subscriptions)' >&2; echo 'EventSubscription.event_types unsupported' >&2; exit 1`;
  const spawnCount = (dir: string) => `$(wc -l < "${dir}/spawns")`;
  const GENERIC = "gh event listen stopped; waits keep polling";
  const dueAt = (w: Awaited<ReturnType<typeof world>>, id: string, at: number) => (w.store.sqlite().query("SELECT issue_id FROM stage_cursors WHERE wake_at <= ?").all(new Date(at).toISOString()) as Array<{ issue_id: string }>).some((row) => row.issue_id === id);

  test("AC-1.1 LISTEN_EVENTS keeps the four accepted types and not the merge-conflict one", () => {
    expect([...LISTEN_EVENTS] as string[]).not.toContain(MERGE);
    expect([...LISTEN_EVENTS] as string[]).toEqual([REVIEW, STATE, HEAD, SUITE]);
    expect(LISTEN_EVENTS).toHaveLength(4);
  });

  test("AC-2.1 the first process is started without the merge-conflict type", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    w.listener(await w.fakeGh(HOLD));
    await until(async () => (await w.spawns()).length === 1);
    const spawned = await w.spawns();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).not.toContain("merge_conflict");
    expect(new Set(eventsOf(spawned[0]!))).toEqual(new Set(LISTEN_EVENTS));
  });

  test("AC-3.1 a change wait keeps its poll wake_at while the listener runs", async () => {
    const w = await world();
    const item = w.park("app", 5, [changeTopic("Owner/App", 5)], "change", new Date(T0 + 300).toISOString());
    w.listener(await w.fakeGh(HOLD));
    await until(async () => (await w.spawns()).length === 1);
    expect((await w.spawns())[0]).not.toContain("merge_conflict");
    expect(w.wakeAt(item.id)).toBe(item.wakeAt);
    expect(w.wakes).toEqual([]);
    expect(dueAt(w, item.id, T0)).toBe(false);
    expect(dueAt(w, item.id, T0 + 300)).toBe(true);
  });

  test("AC-4.1 a refusal naming one type makes the next process subscribe without it", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    w.listener(await w.fakeGh(`case "$*" in *${HEAD}*) ${refusal(HEAD)};; esac\n${HOLD}`));
    await until(async () => (await w.spawns()).length === 2);
    const spawned = await w.spawns();
    expect(eventsOf(spawned[0]!)).toEqual([...LISTEN_EVENTS]);
    expect(eventsOf(spawned[1]!)).toEqual([REVIEW, STATE, SUITE]);
    expect(spawned).toHaveLength(2);
  });

  test("AC-5.1 AC-6.1 a refusal naming two types drops both, with one warning naming them", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const sentinel = w.sentinel();
    await w.lines(sentinel.line);
    w.listener(await w.fakeGh(`case "$*" in *${STATE}*|*${REVIEW}*) ${refusal(STATE, REVIEW)};; esac\n${emit(w.dir)}`));
    await sentinel.handled();
    const spawned = await w.spawns();
    expect(spawned).toHaveLength(2);
    expect(eventsOf(spawned[1]!)).toEqual([HEAD, SUITE]);
    expect(w.warnings()).toHaveLength(1);
    const record = JSON.stringify(w.warnings()[0]);
    expect(record).toContain(STATE);
    expect(record).toContain(REVIEW);
  });

  test("AC-5.2 successive refusals accumulate", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const gh = await w.fakeGh(`n=${spawnCount(w.dir)}\nif [ "$n" -eq 1 ]; then ${refusal(REVIEW)}; fi\nif [ "$n" -eq 2 ]; then ${refusal(STATE)}; fi\n${HOLD}`);
    w.listener(gh);
    await until(async () => (await w.spawns()).length === 3);
    expect(eventsOf((await w.spawns())[2]!)).toEqual([HEAD, SUITE]);
  });

  test("AC-7.1 a restarted listener that keeps running logs nothing more", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const sentinel = w.sentinel();
    await w.lines(sentinel.line);
    w.listener(await w.fakeGh(`case "$*" in *${HEAD}*) ${refusal(HEAD)};; esac\n${emit(w.dir)}`));
    await sentinel.handled();
    expect(await w.spawns()).toHaveLength(2);
    expect(w.warnings()).toHaveLength(1);
  });

  test("AC-8.1 an unrelated exit after a drop logs one generic warning without the dropped type", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const gh = await w.fakeGh(`n=${spawnCount(w.dir)}\nif [ "$n" -eq 1 ]; then ${refusal(HEAD)}; fi\nif [ "$n" -eq 2 ]; then echo boom >&2; exit 1; fi\n${HOLD}`);
    w.listener(gh);
    await until(async () => (await w.spawns()).length === 3);
    expect(w.warnings()).toHaveLength(2);
    expect(w.warnings()[1]!.message).toBe(GENERIC);
    expect(w.warnings()[1]!.exitCode).toBe(1);
    expect(JSON.stringify(w.warnings()[1])).not.toContain("head.changed");
    expect(eventsOf((await w.spawns())[2]!)).not.toContain(HEAD);
  });

  test("AC-9.1 a dropped type stays dropped for another repository of the same listener", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const listener = w.listener(await w.fakeGh(`case "$*" in *${HEAD}*) ${refusal(HEAD)};; esac\n${HOLD}`));
    await until(async () => (await w.spawns()).length === 2);
    w.park("other", 2, [ciTopic("Owner/Other", SHA)]);
    listener.sync();
    await until(async () => (await w.spawns()).length === 3);
    const spawned = await w.spawns();
    expect(spawned[2]).toContain("Owner/Other");
    expect(eventsOf(spawned[2]!)).toEqual([REVIEW, STATE, SUITE]);
    expect(w.warnings()).toHaveLength(1);
    expect(spawned).toHaveLength(3);
  });

  test("AC-10.1 a refusal naming only unknown types is an ordinary failure with the existing backoff", async () => {
    jest.useFakeTimers();
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    const unknown = `${P}unknown.thing.v1`;
    w.listener(await w.fakeGh(`if [ "${spawnCount(w.dir)}" -eq 1 ]; then ${refusal(unknown)}; fi\n${HOLD}`), { baseMs: 20, capMs: 80, stableMs: 10_000 });
    await until(() => w.warnings().length === 1);
    expect(w.warnings()[0]!.message).toBe(GENERIC);
    expect(w.warnings()[0]!.cause).toContain(unknown);
    expect(pendingTimers()).toBe(1);
    jest.advanceTimersByTime(19);
    expect(pendingTimers()).toBe(1);
    jest.advanceTimersByTime(1);
    expect(pendingTimers()).toBe(0);
    await until(async () => (await w.spawns()).length === 2);
    const spawned = await w.spawns();
    expect(eventsOf(spawned[1]!)).toEqual([...LISTEN_EVENTS]);
    expect(w.warnings()).toHaveLength(1);
  });

  test("AC-10.2 a mix of a subscribed and an unknown type drops only the subscribed one", async () => {
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    w.listener(await w.fakeGh(`if [ "${spawnCount(w.dir)}" -eq 1 ]; then ${refusal(HEAD, `${P}unknown.thing.v1`)}; fi\n${HOLD}`));
    await until(async () => (await w.spawns()).length === 2);
    expect(eventsOf((await w.spawns())[1]!)).toEqual([REVIEW, STATE, SUITE]);
    expect(w.warnings()).toHaveLength(1);
  });

  describe("when every type is refused", () => {
    async function refused() {
      jest.useFakeTimers();
      const w = await world();
      const ci = w.park("app", 1, [ciTopic("Owner/App", SHA)], "ci", new Date(T0 + 300).toISOString());
      const change = w.park("app", 5, [changeTopic("Owner/App", 5)], "change", new Date(T0 + 300).toISOString());
      const listener = w.listener(await w.fakeGh(refusal(...LISTEN_EVENTS)));
      await until(() => w.warnings().length === 1);
      return { w, listener, ci, change };
    }
    const quiet = async (w: Awaited<ReturnType<typeof world>>, listener: GitHubEventListener) => {
      for (let i = 0; i < 5; i += 1) listener.sync();
      for (let i = 0; i < 10; i += 1) { jest.advanceTimersByTime(60_000); await Promise.resolve(); }
      listener.sync();
      await Promise.resolve();
    };

    test("AC-11.1 AC-12.1 no further process, no timer, and exactly one warning", async () => {
      const { w, listener } = await refused();
      const known = childPids();
      await quiet(w, listener);
      expect(await w.spawns()).toHaveLength(1);
      expect(childPids().filter((pid) => !known.includes(pid))).toEqual([]);
      expect(pendingTimers()).toBe(0);
      expect(w.warnings()).toHaveLength(1);
      expect(w.warnings()[0]!.message).toContain("no event type");
      expect(w.warnings()[0]!.message).toContain("waits keep polling");
      for (const type of LISTEN_EVENTS) expect(JSON.stringify(w.warnings()[0])).toContain(type);
    });

    test("AC-11.2 the last types dropped by successive refusals stop the listener too", async () => {
      jest.useFakeTimers();
      const w = await world();
      w.park("app", 1, [ciTopic("Owner/App", SHA)]);
      const gh = await w.fakeGh(`n=${spawnCount(w.dir)}\nif [ "$n" -eq 1 ]; then ${refusal(REVIEW, STATE, HEAD)}; fi\nif [ "$n" -eq 2 ]; then ${refusal(SUITE)}; fi\n${HOLD}`);
      const listener = w.listener(gh);
      await until(() => w.warnings().some((record) => String(record.message).includes("no event type")));
      await quiet(w, listener);
      const spawned = await w.spawns();
      expect(spawned).toHaveLength(2);
      expect(eventsOf(spawned[1]!)).toEqual([SUITE]);
    });

    test("AC-11.3 two repositories refused at once start no empty subscription and log one warning", async () => {
      jest.useFakeTimers();
      const w = await world();
      const known = childPids();
      w.park("app", 1, [ciTopic("Owner/App", SHA)]);
      w.park("other", 2, [ciTopic("Owner/Other", SHA)]);
      const listener = w.listener(await w.fakeGh(refusal(...LISTEN_EVENTS)));
      await until(async () => (await w.spawns()).length === 2);
      await until(() => childPids().every((pid) => known.includes(pid)));
      await quiet(w, listener);
      const spawned = await w.spawns();
      expect(spawned).toHaveLength(2);
      for (const line of spawned) expect(eventsOf(line)).toEqual([...LISTEN_EVENTS]);
      expect(pendingTimers()).toBe(0);
      expect(w.warnings()).toHaveLength(1);
      expect(w.warnings()[0]!.message).toContain("no event type");
    });

    test("AC-13.1 the waits keep their poll wake_at and are due at it", async () => {
      const { w, ci, change } = await refused();
      for (const item of [ci, change]) {
        expect(w.wakeAt(item.id)).toBe(item.wakeAt);
        expect(dueAt(w, item.id, T0)).toBe(false);
        expect(dueAt(w, item.id, T0 + 300)).toBe(true);
      }
      expect(w.wakes).toEqual([]);
    });
  });

  test("AC-14.2 a 422 that names no unsupported types drops nothing", async () => {
    jest.useFakeTimers();
    const w = await world();
    w.park("app", 1, [ciTopic("Owner/App", SHA)]);
    w.listener(await w.fakeGh(`if [ "${spawnCount(w.dir)}" -eq 1 ]; then echo 'invalid subscription request: HTTP 422: Validation failed (https://api.github.com/event-subscriptions)' >&2; exit 1; fi\n${HOLD}`), { baseMs: 20, capMs: 80, stableMs: 10_000 });
    await until(() => w.warnings().length === 1);
    expect(w.warnings()[0]!.message).toBe(GENERIC);
    jest.advanceTimersByTime(19);
    expect(pendingTimers()).toBe(1);
    jest.advanceTimersByTime(1);
    await until(async () => (await w.spawns()).length === 2);
    expect(eventsOf((await w.spawns())[1]!)).toEqual([...LISTEN_EVENTS]);
    expect(w.warnings()).toHaveLength(1);
  });
});
