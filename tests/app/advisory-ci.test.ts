import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CiChange, CiProvider, CiRun } from "../../src/app/ci-provider";
import { ConveyorStore } from "../../src/db/store";
import { AdvisoryCiWatches } from "../../src/app/advisory-ci";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;
const ID = "issue-1";

class FakeCi implements CiProvider {
  runs: CiRun[] = [];
  logs: Record<string, string> = {};
  listed = 0;
  async start() { return []; }
  async list(_c: CiChange, _commit: string) { this.listed++; return this.runs; }
  reruns: string[] = [];
  async rerun(_c: CiChange, runId: string) { this.reruns.push(runId); }
  async definitions() { return { defined: true, provable: true, summary: "" }; }
  async log(_c: CiChange, runId: string) { return this.logs[runId] ?? ""; }
}
const run = (name: string, state: CiRun["state"]): CiRun => ({ id: `id-${name}`, name, state, url: `https://ci/${name}`, canRerun: false, hasLog: true });

async function setup(directory?: string) {
  const dir = directory ?? await mkdtemp(path.join(tmpdir(), "conveyor-advisory-"));
  if (!directory) directories.push(dir);
  const store = await ConveyorStore.open(path.join(dir, "conveyor.sqlite"));
  if (!directory) {
    store.recordConfigSnapshot("hash", {});
    store.upsertRepository({ id: "repo-1", configName: "sample", source: "github", address: "owner/sample", folder: "/srv/sample", configHash: "hash" });
    store.upsertIssue({ id: ID, repositoryId: "repo-1", sourceNumber: 1, sourceUrl: "u", title: "T", body: "B", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z" });
  }
  const provider = new FakeCi();
  const posted: Array<{ itemId: string; stage: string; message: string }> = [];
  const watches = new AdvisoryCiWatches(store.advisoryWatchStore(), store.executions(), {
    resolve: () => ({ provider, address: "owner/sample", ignoreChecks: [] }),
    post: (itemId, stage, message) => { posted.push({ itemId, stage, message }); },
  });
  return { dir, store, provider, posted, watches };
}

const ensure = (w: AdvisoryCiWatches, head: string, now = T0, over: Record<string, unknown> = {}) =>
  w.ensureWatch({ repositoryId: "repo-1", itemId: ID, headSha: head, stage: "implementation", change: { changeId: "5", url: "https://x/pull/5" }, now, ...over });

describe("AdvisoryCiWatches", () => {
  test("a duplicate start reuses the watch for the same head", async () => {
    const { watches } = await setup();
    const a = ensure(watches, "head1");
    const b = ensure(watches, "head1", T0 + MIN);
    expect(b.id).toBe(a.id);
    expect(b.startedAt).toBe(a.startedAt);
    expect(a.state).toBe("active");
    expect(a.deadlineAt).toBe(new Date(T0 + 3 * 60 * MIN).toISOString());
  });

  test("announces once, posts exactly one passed message after the settle window and never repeats", async () => {
    const { watches, provider, posted } = await setup();
    provider.runs = [run("build", "running")];
    ensure(watches, "head1", T0, { settleMs: 150_000 });
    await watches.pollDueWatches(T0 + MIN);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.message).toContain("CI started for head1");
    expect(posted[0]!.stage).toBe("implementation");
    // Not due yet: nothing is listed.
    const listed = provider.listed;
    await watches.pollDueWatches(T0 + MIN + 1_000);
    expect(provider.listed).toBe(listed);

    provider.runs = [run("build", "passed")];
    await watches.pollDueWatches(T0 + 2 * MIN); // inside the 150 s settle window
    expect(posted).toHaveLength(1);
    await watches.pollDueWatches(T0 + 3 * MIN);
    expect(posted).toHaveLength(2);
    expect(posted[1]!.message).toContain("CI passed");
    expect(posted[1]!.message).toContain("https://ci/build");
    expect(watches.get(ID, "head1")!.state).toBe("passed");
    await watches.pollDueWatches(T0 + 10 * MIN);
    await watches.pollDueWatches(T0 + 20 * MIN);
    expect(posted).toHaveLength(2);
  });

  test("a watch that never saw a run settles with an explicit no-runs message", async () => {
    const { watches, provider, posted } = await setup();
    provider.runs = [];
    ensure(watches, "head1abcdef", T0, { settleMs: 60_000 });
    await watches.pollDueWatches(T0 + 2 * MIN);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.message).toContain("no CI runs were reported for head1ab");
    expect(posted[0]!.message).not.toContain("CI passed");
  });

  test("a failure posts one message with focused logs", async () => {
    const { watches, provider, posted } = await setup();
    provider.runs = [run("build", "failed"), run("lint", "passed")];
    provider.logs["id-build"] = "boom: expected 1 got 2";
    ensure(watches, "head1");
    await watches.pollDueWatches(T0 + 3 * MIN);
    const final = posted.at(-1)!.message;
    expect(final).toContain("CI failed");
    expect(final).toContain("build (failed)");
    expect(final).toContain("boom: expected 1 got 2");
    expect(watches.get(ID, "head1")!.state).toBe("failed");
  });

  test("AC-23.1: a failed rerunnable check is never rerun, on the first poll, later polls or a duplicate watch", async () => {
    const { watches, provider, store } = await setup();
    provider.runs = [{ ...run("build", "failed"), canRerun: true }];
    ensure(watches, "head1");
    await watches.pollDueWatches(T0 + 3 * MIN);
    ensure(watches, "head1", T0 + 4 * MIN);
    await watches.pollDueWatches(T0 + 6 * MIN);
    await watches.pollDueWatches(T0 + 9 * MIN);
    expect(provider.reruns).toEqual([]);
    expect(store.executions().ciMarks(ID, "head1", "failed-rerun")).toEqual([]);
    expect(store.executions().ciMarks(ID, "head1", "failed-first")).toEqual([]);
  });

  test("AC-28.1: a failing test observed by an advisory watch is only reported: nothing is rerun and no item is stopped", async () => {
    const { watches, provider, posted, store } = await setup();
    // Another check is still running, so the watch is alive for every poll below and observes both executions of Tests.
    provider.runs = [{ ...run("Tests", "failed"), canRerun: true }, run("slow", "running")];
    provider.logs["id-Tests"] = "(fail) Cart > totals [3ms]";
    ensure(watches, "head1");
    await watches.pollDueWatches(T0 + 3 * MIN);
    expect(watches.get(ID, "head1")!.state).not.toBe("failed");
    provider.runs = [{ ...run("Tests", "passed"), canRerun: true }, run("slow", "running")];
    await watches.pollDueWatches(T0 + 6 * MIN);
    provider.runs = [{ ...run("Tests", "passed"), canRerun: true }, run("slow", "passed")];
    await watches.pollDueWatches(T0 + 10 * MIN);
    expect(provider.reruns).toEqual([]);
    expect(posted.map((entry) => entry.message).filter((message) => message.includes("CI failed")).length).toBeLessThanOrEqual(1);
    expect(store.executions().ciMarks(ID, "head1", "failed-first")).toEqual([]);
    expect(store.executions().ciMarks(ID, "head1", "failed-rerun")).toEqual([]);
  });

  test("AC-24.1: a failed rerunnable check posts its single failure message with focused logs, also across a restart", async () => {
    const first = await setup();
    first.provider.runs = [{ ...run("build", "failed"), canRerun: true }];
    first.provider.logs["id-build"] = "boom: expected 1 got 2";
    ensure(first.watches, "head1");
    await first.watches.pollDueWatches(T0 + 3 * MIN);
    await first.watches.pollDueWatches(T0 + 6 * MIN);
    const failures = first.posted.filter((entry) => entry.message.includes("CI failed"));
    expect(failures).toHaveLength(1);
    expect(failures[0]!.message).toContain("build (failed)");
    expect(failures[0]!.message).toContain("boom: expected 1 got 2");
    first.store.close();

    const second = await setup(first.dir);
    second.provider.runs = [{ ...run("build", "failed"), canRerun: true }];
    second.provider.logs["id-build"] = "boom: expected 1 got 2";
    await second.watches.pollDueWatches(T0 + 9 * MIN);
    expect(second.posted).toEqual([]);
    expect(second.provider.reruns).toEqual([]);
    second.store.close();
  });

  test("a restart with the same database keeps the watch and posts the final message exactly once", async () => {
    const first = await setup();
    first.provider.runs = [run("build", "running")];
    ensure(first.watches, "head1");
    await first.watches.pollDueWatches(T0 + MIN);
    expect(first.posted).toHaveLength(1);
    first.store.close();

    const second = await setup(first.dir);
    second.provider.runs = [run("build", "passed")];
    await second.watches.pollDueWatches(T0 + 3 * MIN);
    expect(second.posted.map((p) => p.message.split("\n")[0])).toEqual([expect.stringContaining("CI passed")]);
    second.store.close();

    const third = await setup(first.dir);
    third.provider.runs = [run("build", "passed")];
    await third.watches.pollDueWatches(T0 + 9 * MIN);
    expect(third.posted).toHaveLength(0);
    expect(third.watches.get(ID, "head1")!.finalMessageAt).not.toBeNull();
  });

  test("a new head supersedes older active watches, whose final message is suppressed", async () => {
    const { watches, provider, posted } = await setup();
    provider.runs = [run("build", "passed")];
    ensure(watches, "head1");
    ensure(watches, "head2", T0 + MIN);
    expect(watches.get(ID, "head1")!.state).toBe("superseded");
    await watches.pollDueWatches(T0 + 5 * MIN);
    const messages = posted.map((p) => p.message);
    expect(messages.filter((m) => m.includes("head1") || m.includes("CI passed at head1"))).toHaveLength(0);
    expect(messages.some((m) => m.includes("CI passed at head2"))).toBe(true);
    expect(watches.get(ID, "head1")!.finalMessageAt).toBeNull();
  });

  test("past the deadline one timeout message is posted", async () => {
    const { watches, provider, posted } = await setup();
    provider.runs = [run("build", "running")];
    ensure(watches, "head1", T0, { timeoutMs: 10 * MIN });
    await watches.pollDueWatches(T0 + 5 * MIN);
    await watches.pollDueWatches(T0 + 11 * MIN);
    await watches.pollDueWatches(T0 + 30 * MIN);
    const finals = posted.filter((p) => p.message.includes("did not finish"));
    expect(finals).toHaveLength(1);
    expect(watches.get(ID, "head1")!.state).toBe("timed-out");
  });

  test("an already announced head is not announced again by the watch", async () => {
    const { watches, provider, posted, store } = await setup();
    store.executions().markCi(ID, "head1", "announced", "", new Date(T0).toISOString());
    provider.runs = [run("build", "running")];
    ensure(watches, "head1");
    await watches.pollDueWatches(T0 + MIN);
    expect(posted).toHaveLength(0);
  });

  test("nextWakeAt reports the earliest active wake-up and ignores finished watches", async () => {
    const { watches, provider } = await setup();
    expect(watches.nextWakeAt()).toBeNull();
    ensure(watches, "head1");
    expect(watches.nextWakeAt()).toBe(new Date(T0 + MIN).toISOString());
    provider.runs = [run("build", "failed")];
    await watches.pollDueWatches(T0 + 3 * MIN);
    expect(watches.nextWakeAt()).toBeNull();
  });

  test("an unreadable provider before the deadline retries; past it one timeout message is posted", async () => {
    const { watches, provider, posted } = await setup();
    provider.list = async () => { throw new Error("api down"); };
    ensure(watches, "head1", T0, { timeoutMs: 10 * MIN });
    await watches.pollDueWatches(T0 + 2 * MIN);
    expect(posted).toHaveLength(0);
    expect(watches.get(ID, "head1")!.state).toBe("active");
    await watches.pollDueWatches(T0 + 11 * MIN);
    await watches.pollDueWatches(T0 + 30 * MIN);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.message).toContain("could not be read");
    expect(posted[0]!.message).toContain("api down");
    expect(watches.get(ID, "head1")!.state).toBe("timed-out");
  });

  test("an overlapping pollDueWatches call is a no-op", async () => {
    const { watches, provider, posted } = await setup();
    provider.runs = [run("build", "running")];
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    provider.list = async () => { provider.listed++; await gate; return provider.runs; };
    ensure(watches, "head1");
    const first = watches.pollDueWatches(T0 + MIN);
    await watches.pollDueWatches(T0 + MIN);
    expect(provider.listed).toBe(1);
    release();
    await first;
    expect(posted).toHaveLength(1);
  });
});

describe("AdvisoryCiWatches and events", () => {
  async function withPoll(pollMs: (repositoryId: string) => number) {
    const base = await setup();
    const watches = new AdvisoryCiWatches(base.store.advisoryWatchStore(), base.store.executions(), {
      resolve: () => ({ provider: base.provider, address: "owner/sample", ignoreChecks: [] }),
      post: (itemId, stage, message) => { base.posted.push({ itemId, stage, message }); },
      pollMs,
    });
    return { ...base, watches };
  }

  test("the poll interval comes from the repository, so healthy webhooks can make it a fallback", async () => {
    const { watches } = await withPoll(() => 5 * MIN);
    expect(Date.parse(ensure(watches, "head1").wakeAt) - T0).toBe(5 * MIN);
  });

  test("a finished run makes the head's watch due at once", async () => {
    const { watches } = await withPoll(() => 5 * MIN);
    ensure(watches, "head1");
    expect(watches.wakeHead("repo-1", "head1", T0 + MIN)).toBe(1);
    expect(watches.nextWakeAt()).toBe(new Date(T0 + MIN).toISOString());
  });

  test("a finished run of another head wakes nothing", async () => {
    const { watches } = await withPoll(() => 5 * MIN);
    ensure(watches, "head1");
    expect(watches.wakeHead("repo-1", "head2", T0 + MIN)).toBe(0);
  });

  test("with every run finished, only the settle window remains and it looks again when that ends", async () => {
    const { watches, provider } = await withPoll(() => 5 * MIN);
    provider.runs = [run("build", "passed")];
    ensure(watches, "head1", T0, { settleMs: 150_000 });
    watches.wakeHead("repo-1", "head1", T0 + MIN);
    await watches.pollDueWatches(T0 + MIN);
    expect(watches.nextWakeAt()).toBe(new Date(T0 + 150_000).toISOString());
  });
});
