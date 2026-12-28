// Repair issues for flaky tests: a real RepositorySync and a real store over a fake item source that remembers the issues it was
// given, with their bodies and comments.

import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { FlakyIssueFiler } from "../../src/app/flaky-issues";
import { RepositorySync } from "../../src/app/repository-sync";
import { flakyTestKey, type FlakyTest } from "../../src/db/flaky";
import { ConveyorStore } from "../../src/db/store";
import { parseManagedSections } from "../../src/source/managed-sections";
import type { SourceIssue } from "../../src/source/types";
import { ciRun, ciWorld, cleanDirectories, report, visit } from "../support/ci-world";
import { itemWorld, type ItemWorld } from "../support/item-world";

let opened: ItemWorld | null = null;
afterEach(async () => { await opened?.close(); opened = null; await cleanDirectories(); });

const TEST: FlakyTest = { suite: "Cart", file: null, name: "totals" };
const KEY = flakyTestKey("Tests", TEST);

async function setup(options: { ci?: Record<string, unknown> } = {}) {
  const world = await itemWorld((root) => ({
    repositories: {
      repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default", ci: { mode: "required", ...options.ci, flaky: { maxReruns: 1, ...(options.ci?.flaky as object | undefined) } } },
      other: { source: "github", address: "owner/other", folder: root, pipeline: "default", ci: { mode: "required", ...options.ci, flaky: { maxReruns: 1, ...(options.ci?.flaky as object | undefined) } } },
    },
  }));
  opened = world;
  world.store.upsertRepository({ id: "other", configName: "other", source: "github", address: "owner/other", folder: world.root, configHash: world.config.hash });
  const issues = new Map<string, SourceIssue>();
  const calls = { created: [] as Array<{ address: string; title: string; body: string; labels: readonly string[] }>, comments: [] as Array<{ number: number; markdown: string }>, forbidden: 0 };
  let createDelay: Promise<void> = Promise.resolve();
  const hooks = { entered: null as (() => void) | null, loseNext: false, loseNextComment: false, rejectNextComment: false, listed: [] as string[] };
  const source = {
    ...world.items.client,
    listIssues: async (address: string) => { hooks.listed.push(`list ${calls.created.length}`); return [...issues.values()].filter((issue) => issue.url.includes(`/${address}/`)); },
    getIssue: async (address: string, number: number) => issues.get(`${address}#${number}`)!,
    getIssueProvenance: async () => ({ enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }),
    ensureLabels: async () => {},
    createIssue: async (input: { address: string; title: string; body: string; labels: readonly string[] }): Promise<SourceIssue> => {
      calls.created.push(input);
      hooks.entered?.();
      await createDelay;
      const number = [...issues.keys()].filter((key) => key.startsWith(`${input.address}#`)).length + 1;
      const issue: SourceIssue = { id: `${input.address}#${number}`, number, url: `https://example.com/${input.address}/issues/${number}`, title: input.title, body: input.body, state: "open", stateReason: null, labels: [...input.labels], updatedAt: "2026-10-17T00:00:00Z" };
      issues.set(`${input.address}#${number}`, issue);
      // The source kept the issue but the answer never reached Conveyor.
      if (hooks.loseNext) { hooks.loseNext = false; throw new Error("response lost"); }
      return issue;
    },
    addComment: async (_address: string, number: number, markdown: string) => {
      if (hooks.rejectNextComment) { hooks.rejectNextComment = false; throw new Error("comment refused"); }
      calls.comments.push({ number, markdown });
      // The source kept the comment but the answer never reached Conveyor.
      if (hooks.loseNextComment) { hooks.loseNextComment = false; throw new Error("response lost"); }
      return calls.comments.length;
    },
    hasCommentWithMarker: async (_address: string, number: number, marker: string) => calls.comments.some((comment) => comment.number === number && comment.markdown.includes(marker)),
    repositoryVisibility: async () => "private" as const,
    getIssueFieldValues: async () => ({}),
    forgetRepository: () => {},
    forgetIssue: () => {},
  };
  const makeSync = (syncStore: ItemWorld["store"] = world.store) => new RepositorySync({
    config: world.config, store: syncStore, source, fencedSource: () => source, trust: { isTrusted: async () => true },
    webhooks: { url: () => null, register: async () => {}, redeliverMissed: async () => 0, ping: async () => true },
    purge: async () => {}, resumePurges: () => {}, interruptIneligibleRuns: () => [], runsEnded: async () => {}, schedule: () => {},
    refreshStatusComments: () => {}, restoreFeedback: () => {}, relabelOldPausedItems: async () => {}, upgradeLegacyApprovals: async () => {},
    reconcileRelationships: async () => {}, forgetRelationships: () => {}, backfillCiIndicators: async () => {}, applyCiEvent: async () => {},
    wakeClearedFollowUps: () => {}, restorePendingStatus: () => {}, recoverClosedItem: async () => {}, recoverPendingScheduledAnswers: () => {},
    recoverWorkspaceScratch: async () => {}, eventsSettled: async () => {}, shuttingDown: () => false, itemFields: (issueId) => ({ item: issueId }),
  });
  const filer = (sync = makeSync(), store: ItemWorld["store"] = world.store) => new FlakyIssueFiler({ config: world.config, store, sync, source: () => source });
  const store = world.store.flakyTests();
  const detect = (repositoryId: string, run: number, extra: { error?: string; commit?: string; check?: string; test?: FlakyTest | null; at?: string } = {}) => store.detect({
    repositoryId, check: extra.check ?? "Tests", test: extra.test === undefined ? TEST : extra.test, commit: extra.commit ?? "a".repeat(40), at: extra.at ?? `2026-01-01T00:00:0${run % 10}Z`,
    evidence: [
      { executionKey: `ci:${run}`, role: "failing", commit: extra.commit ?? "a".repeat(40), runRef: `https://ci.example.com/runs/${run}`, error: extra.error ?? "expected 3 got 4\n  at totals (cart.test.ts:9)" },
      { executionKey: `ci:${run}p`, role: "passing", commit: "b".repeat(40), runRef: `https://ci.example.com/runs/${run}p`, error: null },
    ],
  });
  return { world, calls, issues, hooks, makeSync, filer, detect, store, setDelay: (promise: Promise<void>) => { createDelay = promise; } };
}

const criteriaOf = (body: string) => (parseManagedSections(body).sections["acceptance-criteria"] ?? "").split("\n").filter((line) => /^- \[ \] .* <!-- conveyor:criterion:AC-\d+ -->$/.test(line));

describe("filing a repair issue", () => {
  test("AC-40.1 AC-41.1 AC-42.1 AC-43.1 AC-45.1: a flaky test gets one standalone, enrolled issue in its own repository, with the evidence", async () => {
    const t = await setup();
    const { key } = t.detect("other", 101, { commit: "a".repeat(40) });
    t.detect("other", 101);
    t.detect("other", 103);
    t.detect("other", 105);
    await t.filer().file("other", [key]);
    expect(t.calls.created).toHaveLength(1);
    const created = t.calls.created[0]!;
    expect(created.address).toBe("owner/other");
    expect(created.title).toContain("Cart#totals");
    expect(created.labels).toEqual(["conveyor"]);
    expect(t.world.items.children.size + t.world.items.blockers.size).toBe(0);
    const stored = t.world.store.getIssueByNumber("other", 1)!;
    expect(stored.labels).toContain("conveyor");
    expect(stored).toMatchObject({ projectedStage: "implementation", projectedState: "active", sourceState: "open" });
    for (const sha of ["a".repeat(40), "b".repeat(40)]) expect(created.body).toContain(sha);
    for (const run of ["https://ci.example.com/runs/101", "https://ci.example.com/runs/101p", "https://ci.example.com/runs/103", "https://ci.example.com/runs/105"]) expect(created.body).toContain(run);
    expect(created.body).toContain("Distinct failing executions recorded: 3");
    expect(created.body).toContain("expected 3 got 4");
  });

  test("AC-42.1 AC-43.1: a base-branch failure's commit and run are in the evidence too", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 1);
    t.store.detect({ repositoryId: "repo", check: "Tests", test: TEST, commit: "c".repeat(40), at: "2026-01-01T00:00:09Z", evidence: [{ executionKey: "base:7", role: "base", commit: "d".repeat(40), runRef: "https://ci.example.com/runs/7", error: "expected 3 got 4" }] });
    await t.filer().file("repo", [key]);
    expect(t.calls.created[0]!.body).toContain("d".repeat(40));
    expect(t.calls.created[0]!.body).toContain("https://ci.example.com/runs/7");
  });

  test("AC-44.1: a very long error is bounded, with a note", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 1, { error: "x".repeat(100_000) });
    await t.filer().file("repo", [key]);
    const body = t.calls.created[0]!.body;
    expect(body.length).toBeLessThan(6_000);
    expect(body).toContain("truncated");
  });

  test("AC-54.1 AC-55.1 AC-56.1 AC-57.1 AC-58.1 AC-59.1: the criteria ask for the cause removed, nothing skipped, weakened or retried, 20 stress runs, stated in the pull request", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 1);
    await t.filer().file("repo", [key]);
    const criteria = criteriaOf(t.calls.created[0]!.body);
    expect(criteria).toHaveLength(6);
    const text = criteria.join("\n").toLowerCase();
    expect(criteria.find((line) => /cause/.test(line) && /removed/.test(line))).toBeDefined();
    expect(criteria.find((line) => /stays enabled/.test(line) && /skipped/.test(line))).toBeDefined();
    expect(criteria.find((line) => /assertion/.test(line) && /removed or weakened/.test(line))).toBeDefined();
    expect(criteria.find((line) => /retry/.test(line) && /not a fix/.test(line))).toBeDefined();
    expect(criteria.find((line) => /20 consecutive/.test(line) && /parallel test load/.test(line))).toBeDefined();
    expect(criteria.find((line) => /pull request description/.test(line) && /number of passing stress executions/.test(line))).toBeDefined();
    expect(text).not.toContain("retry wrapper is a fix");
  });

  test("AC-46.1: new evidence for a test with an open issue is added to it once, never as another issue", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    const filer = t.filer();
    await filer.file("repo", [key]);
    t.detect("repo", 109, { commit: "e".repeat(40), error: "a new error" });
    await filer.file("repo", [key]);
    await filer.file("repo", [key]);
    expect(t.calls.created).toHaveLength(1);
    expect(t.calls.comments).toHaveLength(1);
    expect(t.calls.comments[0]!.number).toBe(1);
    for (const text of ["https://ci.example.com/runs/109", "e".repeat(40), "a new error", "Distinct failing executions recorded: 2"]) expect(t.calls.comments[0]!.markdown).toContain(text);
  });

  test("AC-47.1: two overlapping filings of a new test create one issue and the second one's evidence is added to it", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    let release!: () => void;
    t.setDelay(new Promise<void>((resolve) => { release = resolve; }));
    const entered = new Promise<void>((resolve) => { t.hooks.entered = resolve; });
    const filer = t.filer();
    const first = filer.file("repo", [key]);
    // The first filing is inside the source's create call: only now does the second execution fail and the second filing start.
    await entered;
    t.detect("repo", 102, { error: "second error" });
    const second = filer.file("repo", [key]);
    release();
    await Promise.all([first, second]);
    expect(t.calls.created).toHaveLength(1);
    expect(t.store.trackingHistory("repo", key)).toHaveLength(1);
    expect(t.store.tracking("repo", key)?.issueNumber).toBe(1);
    expect(t.calls.comments.map((comment) => comment.markdown).join("\n")).toContain("https://ci.example.com/runs/102");
  });

  test("AC-48.1: after the source accepted the issue but its answer was lost, the source is observed and no second issue is made", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    t.hooks.loseNext = true;
    await expect(t.filer().file("repo", [key])).rejects.toThrow("response lost");
    expect(t.calls.created).toHaveLength(1);
    expect(t.store.tracking("repo", key)?.issueNumber).toBeNull();
    // A fresh filer and sync, as after a restart: the source is read before anything is created.
    t.hooks.listed.length = 0;
    await t.filer(t.makeSync()).file("repo", [key]);
    expect(t.hooks.listed).toEqual(["list 1"]);
    expect(t.calls.created).toHaveLength(1);
    expect(t.store.tracking("repo", key)).toMatchObject({ issueNumber: 1, issueUrl: "https://example.com/owner/my-app/issues/1" });
    expect([...t.issues.values()].filter((issue) => issue.state === "open")).toHaveLength(1);
  });

  test("AC-49.1 AC-50.1: a test that comes back after its repair was completed gets a new issue linking the old one", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    const filer = t.filer();
    await filer.file("repo", [key]);
    const old = t.issues.get("owner/my-app#1")!;
    old.state = "closed";
    old.stateReason = "completed";
    old.closedAt = "2026-03-01T00:00:00Z";
    t.detect("repo", 120, { at: "2026-04-01T00:00:00Z" });
    await filer.file("repo", [key]);
    expect(t.calls.created).toHaveLength(2);
    expect(t.calls.comments).toEqual([]);
    expect(t.calls.created[1]!.body).toContain("#1");
    expect(t.calls.created[1]!.body).toContain(old.url);
    expect(t.store.trackingHistory("repo", key).map((row) => row.issueNumber)).toEqual([1, 2]);
    expect(t.store.tracking("repo", key)?.previousUrl).toBe(old.url);
  });

  test("AC-49.1: evidence recorded before the repair was completed is not a recurrence, however late it is reported", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    const filer = t.filer();
    await filer.file("repo", [key]);
    // A failure Conveyor recorded before the repair was completed; its comment is only now due.
    t.detect("repo", 109, { at: "2026-02-01T00:00:00Z", commit: "e".repeat(40) });
    const old = t.issues.get("owner/my-app#1")!;
    old.state = "closed";
    old.stateReason = "completed";
    old.closedAt = "2026-03-01T00:00:00Z";
    await filer.file("repo", [key]);
    expect(t.calls.created).toHaveLength(1);
    // A real recurrence after the completion still opens a new issue.
    t.detect("repo", 120, { at: "2026-04-01T00:00:00Z", commit: "f".repeat(40) });
    await filer.file("repo", [key]);
    expect(t.calls.created).toHaveLength(2);
  });

  test("AC-46.1: a comment the source saved but whose answer was lost is not posted again; a refused one is", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    const filer = t.filer();
    await filer.file("repo", [key]);
    t.detect("repo", 109, { commit: "e".repeat(40) });
    t.hooks.loseNextComment = true;
    await expect(filer.file("repo", [key])).rejects.toThrow("response lost");
    expect(t.calls.comments).toHaveLength(1);
    await filer.file("repo", [key]);
    expect(t.calls.comments).toHaveLength(1);
    expect(t.store.tracking("repo", key)?.pendingKeys).toBeNull();
    t.detect("repo", 110, { commit: "d".repeat(40) });
    t.hooks.rejectNextComment = true;
    await expect(filer.file("repo", [key])).rejects.toThrow("comment refused");
    await filer.file("repo", [key]);
    expect(t.calls.comments).toHaveLength(2);
  });

  test("a filing that failed is finished by resume, whichever gate recorded it", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    t.hooks.loseNext = true;
    await expect(t.filer().file("repo", [key])).rejects.toThrow("response lost");
    await t.filer().resume();
    expect(t.calls.created).toHaveLength(1);
    expect(t.store.tracking("repo", key)).toMatchObject({ issueNumber: 1 });
    // Nothing is owed any more: a second pass asks nothing of the source.
    t.hooks.listed.length = 0;
    await t.filer().resume();
    expect(t.hooks.listed).toEqual([]);
  });

  test("every change of a repair issue's state is in the history, and an unchanged replay adds none", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    const filer = t.filer();
    const stages = () => t.world.store.events().read({ type: "ci.flakyRepair" }).map((event) => (event.payload as { stage: string }).stage);
    await filer.file("repo", [key]);
    expect(stages()).toEqual(["planned", "filed"]);
    await filer.file("repo", [key]);
    expect(stages()).toEqual(["planned", "filed"]);
    t.detect("repo", 109, { commit: "e".repeat(40) });
    await filer.file("repo", [key]);
    expect(stages()).toEqual(["planned", "filed", "planned", "reported"]);
    const payloads = JSON.stringify(t.world.store.events().read({ type: "ci.flakyRepair" }).map((event) => event.payload));
    expect(payloads).not.toContain("expected 3 got 4");
  });

  test("AC-48.1: after a real restart on the same database file the original issue stays the only one", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    t.hooks.loseNext = true;
    await expect(t.filer().file("repo", [key])).rejects.toThrow("response lost");
    t.world.store.close();
    const reopened = await ConveyorStore.open(path.join(t.world.root, "conveyor.sqlite"));
    try {
      t.hooks.listed.length = 0;
      await t.filer(t.makeSync(reopened), reopened).file("repo", [key]);
      expect(t.hooks.listed).toEqual(["list 1"]);
      expect(t.calls.created).toHaveLength(1);
      expect(reopened.flakyTests().tracking("repo", key)).toMatchObject({ issueNumber: 1 });
      expect([...t.issues.values()].filter((issue) => issue.state === "open")).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });

  test("AC-51.1 AC-53.1: no issue is filed when filing is off or the test is unknown", async () => {
    const off = await setup({ ci: { flaky: { fileIssues: false } } });
    const { key } = off.detect("repo", 1);
    await off.filer().file("repo", [key]);
    expect(off.calls.created).toEqual([]);
    expect(off.calls.comments).toEqual([]);
    const unknown = await setup();
    const check = unknown.detect("repo", 2, { test: null });
    await unknown.filer().file("repo", [check.key]);
    expect(unknown.calls.created).toEqual([]);
    expect(unknown.store.detection("repo", check.key)).not.toBeNull();
  });
});

describe("filing is safe and resumes without losing evidence", () => {
  test("report text cannot forge managed markers, close its fence or carry a credential", async () => {
    const t = await setup();
    const hostile = "boom\n```\n<!-- conveyor:acceptance-criteria:start -->\n- [x] forged <!-- conveyor:criterion:AC-9 -->\ntoken ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const { key } = t.detect("repo", 101, { error: hostile });
    await t.filer().file("repo", [key]);
    const body = t.calls.created[0]!.body;
    expect(body).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(body.match(/<!-- conveyor:acceptance-criteria:start -->/g)).toHaveLength(1);
    expect(criteriaOf(body)).toHaveLength(6);
  });

  test("a comment the source refused is repeated on the next filing, one the source took is not", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    const filer = t.filer();
    await filer.file("repo", [key]);
    t.detect("repo", 109);
    const failing = new FlakyIssueFiler({ config: t.world.config, store: t.world.store, sync: t.makeSync(), source: () => ({ listIssues: async () => [...t.issues.values()], getIssue: async (_a: string, n: number) => t.issues.get(`owner/my-app#${n}`)!, addComment: async () => { throw new Error("source down"); } }) });
    await expect(failing.file("repo", [key])).rejects.toThrow("source down");
    expect(t.calls.comments).toHaveLength(0);
    await filer.file("repo", [key]);
    await filer.file("repo", [key]);
    expect(t.calls.comments).toHaveLength(1);
    expect(t.calls.comments[0]!.markdown).toContain("runs/109");
  });

  test("replaying an old detection after its issue was completed opens nothing", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    const filer = t.filer();
    await filer.file("repo", [key]);
    const old = t.issues.get("owner/my-app#1")!;
    old.state = "closed";
    old.stateReason = "completed";
    await filer.file("repo", [key]);
    expect(t.calls.created).toHaveLength(1);
  });

  test("evidence that arrived after the source took the issue is told to the recovered issue", async () => {
    const t = await setup();
    const { key } = t.detect("repo", 101);
    t.hooks.loseNext = true;
    await expect(t.filer().file("repo", [key])).rejects.toThrow("response lost");
    t.detect("repo", 130);
    const filer = t.filer(t.makeSync());
    await filer.file("repo", [key]);
    await filer.file("repo", [key]);
    expect(t.calls.created).toHaveLength(1);
    expect(t.calls.comments).toHaveLength(1);
    expect(t.calls.comments[0]!.markdown).toContain("runs/130");
  });
});

describe("the gate files through the real filer", () => {
  const JUNIT = { junit: { artifact: "junit", path: "*.xml" } };
  const failing = (id: string, attempt: string) => ciRun("Tests", "failed", { id, group: `g-${attempt}`, attempt });

  async function gate(ci: Record<string, unknown>, log?: string) {
    const t = await setup({ ci });
    const w = await ciWorld({ config: t.world.config, address: "owner/my-app", filing: (store) => t.filer(t.makeSync(store), store) });
    w.provider.runs = [ciRun("Tests", "failed", { id: "id-1", group: "g", attempt: "1" })];
    if (log === undefined) w.provider.reportsByCommit.head1 = [report("g", [{ classname: "Cart", name: "totals" }], { attempt: "1" })];
    else w.provider.logs["id-1"] = log;
    w.provider.onRerun = () => { w.provider.runs = [ciRun("Tests", "passed", { id: "id-2", group: "g", attempt: "2" })]; };
    return { t, w };
  }

  test("AC-40.1 AC-51.1 AC-52.1: with the setting omitted a detection creates the issue, and the next failure comments on it", async () => {
    const { t, w } = await gate(JUNIT);
    await visit(w);
    expect(await visit(w)).toMatchObject({ status: "pass" });
    expect(t.calls.created).toHaveLength(1);
    expect(t.calls.created[0]).toMatchObject({ address: "owner/my-app" });
    expect(t.calls.created[0]!.title).toContain("Cart#totals");
    w.changeState.change.headSha = "head2";
    w.provider.runs = [failing("id-9", "9")];
    w.provider.reportsByCommit.head2 = [report("g-9", [{ classname: "Cart", name: "totals", message: "again" }], { attempt: "9" })];
    await visit(w);
    expect(t.calls.created).toHaveLength(1);
    expect(t.calls.comments).toHaveLength(1);
    expect(t.calls.comments[0]!.markdown).toContain("head2");
  });

  test("AC-51.1: with filing disabled nothing is created or commented, and the detection is in the history", async () => {
    const { t, w } = await gate({ ...JUNIT, flaky: { fileIssues: false } });
    await visit(w); await visit(w);
    expect(t.calls.created).toEqual([]);
    expect(t.calls.comments).toEqual([]);
    expect(w.store.flakyTests().detections("repo")).toHaveLength(1);
    expect(w.store.events().read({ type: "ci.flakyTest" })).toHaveLength(1);
  });

  test("AC-53.1: a check whose failing test is not known creates no issue", async () => {
    const { t, w } = await gate({}, "##[error]Process completed with exit code 1.");
    await visit(w); await visit(w); await visit(w);
    expect(w.store.flakyTests().detections("repo").map((entry) => entry.test)).toEqual([null]);
    expect(t.calls.created).toEqual([]);
  });
});
