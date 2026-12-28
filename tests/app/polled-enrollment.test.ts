import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { CodeHostRegistry } from "../../src/codehost/registry";
import type { CodeHost } from "../../src/codehost/types";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { ConsoleSink, log, type LogRecord } from "../../src/log/logger";
import { GitHubAdapter } from "../../src/plugins/github/shared/adapter";
import { GitHubReadCache } from "../../src/plugins/github/shared/read-cache";
import { GitHubSimulator } from "../support/github-simulator";
import { githubPlugins } from "../support/plugins";

const directories: string[] = [];
const originalNow = Date.now;
afterEach(async () => {
  Date.now = originalNow;
  log.configure({ sinks: [new ConsoleSink()] });
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const LABELS = {
  enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
  states: { done: "conveyor:done", blocked: "conveyor:blocked", "needs-intervention": "conveyor:needs-intervention" },
  metadata: { closable: "conveyor:closable", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
};
const ADDRESS = "owner/my-app";

interface Options {
  /** The repository `repo` has a managed webhook; a second, polled repository `other` is added. */
  managed?: boolean;
  /** Collects the service log. */
  logs?: LogRecord[];
}

/** A simulated GitHub, and a way to run a service (again) over one database behind the real adapter and read cache. */
async function world(options: Options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-polled-enrollment-"));
  directories.push(root);
  log.configure({ sinks: options.logs ? [{ write: (record: LogRecord) => { options.logs!.push(record); } }] : [] });
  let clock = Date.parse("2026-12-28T00:00:00Z");
  const github = new GitHubSimulator(() => new Date(clock));
  /** GitHub's clock moves on, so a later change has a later time. */
  const later = () => { clock += 60_000; };
  const repository = (source: string, address: string) => ({ source, address, folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [], ci: { mode: "disabled" } });
  const config = {
    hash: "h", root,
    settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "worktrees"), runners: 1, labelPrefix: "conveyor" },
    web: { listen: "127.0.0.1:7788", publicUrl: "https://conveyor.example.com" },
    sources: {
      github: { type: "github", webhookPath: "/hooks/github", webhookSecret: "secret", autoConfigureWebhook: options.managed === true },
      polled: { type: "github", autoConfigureWebhook: false },
    },
    labels: LABELS,
    pipelines: { default: {
      successStatuses: ["done"], failureStatuses: ["blocked"],
      stages: [{ id: "work", run: { type: "agent", agent: "a" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }],
    } },
    repositories: {
      repo: repository(options.managed ? "github" : "polled", ADDRESS),
      ...(options.managed ? { other: repository("polled", "owner/other") } : {}),
    },
    agents: {},
  } as unknown as ConveyorConfig;
  github.repository(ADDRESS);
  if (options.managed) github.repository("owner/other");
  const start = async () => {
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const adapter = new GitHubAdapter(new GitHubReadCache(github), "conveyor");
    const service = new ConveyorService(config, store, adapter as never, {
      plugins: githubPlugins(config, adapter),
      codeHosts: new CodeHostRegistry().register("github", {} as CodeHost),
    });
    service.drain("tests: nothing executes");
    return { service, store };
  };
  const running = await start();
  const issueId = (number: number) => `github:${ADDRESS}#${number}`;
  const view = (store: ConveyorStore, number: number) => {
    const issue = store.getIssueByNumber("repo", number);
    return {
      issue,
      /** Enrolled as the projection records it: listed, active and ready at its first stage, with a queue rank. An execution activates the enrollment record, and these tests execute nothing. */
      enrolled: issue !== null && issue.projectedState === "active" && issue.warning === null && issue.queueRank !== null &&
        store.getStageState(issue.id)?.status === "ready",
    };
  };
  const eventRequests = (number: number) => github.requests.filter((request) => new RegExp(`/issues/${number}/events`).test(request.path));
  return { github, later, start, view, issueId, eventRequests, ...running };
}

/** The warnings the service logged about one item. */
const itemLogs = (logs: LogRecord[], number: number) => logs.filter((record) => record.item === `repo:${number}` && record.level !== "info" && record.level !== "debug");

describe("a polled repository enrolls a newly labelled issue on the next tick", () => {
  test("AC-1.1 a label added on GitHub to a cached unlabelled issue is enrolled by the next tick", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    expect(w.view(w.store, 7).enrolled).toBe(false);
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");

    await w.service.tick();

    const seven = w.view(w.store, 7);
    expect(seven.issue?.labels).toContain("conveyor");
    expect(seven.enrolled).toBe(true);
    expect(seven.issue?.projectedState).not.toBe("waiting");
    expect(seven.issue?.projectedState).not.toBe("unlisted");
    expect(seven.issue?.warning ?? null).toBeNull();
    expect(w.store.events().read({ type: "repository.reconciled" }).length).toBeGreaterThan(0);
    w.store.close();
  });

  test("AC-1.2 a new service over the same database enrolls the labelled issue", async () => {
    const first = await world();
    first.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await first.service.reconcileAll();
    await first.service.close();
    first.store.close();
    first.later();
    first.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");

    const second = await first.start();
    await second.service.reconcileAll();
    await second.service.tick();

    expect(first.view(second.store, 7).enrolled).toBe(true);
    second.store.close();
  });

  test("AC-2.1 a new issue created with the label, missing from the cached listing, is enrolled", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 1, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.addIssue(ADDRESS, { number: 8, labels: [] });
    w.github.labelIssue(ADDRESS, 8, "conveyor", "maintainer");

    await w.service.tick();

    const eight = w.view(w.store, 8);
    expect(eight.enrolled).toBe(true);
    expect(eight.issue?.queueRank).not.toBeNull();
    expect(w.view(w.store, 1).enrolled).toBe(false);
    w.store.close();
  });

  test("AC-3.1 a cached history that predates the trusted label does not keep the issue blocked", async () => {
    const w = await world();
    w.github.repository(ADDRESS).permissions.set("outsider", "read");
    w.github.addIssue(ADDRESS, { number: 5, labels: [] });
    w.github.labelIssue(ADDRESS, 5, "conveyor", "outsider");
    await w.service.reconcileAll();
    expect(w.view(w.store, 5)).toMatchObject({ enrolled: false, issue: { projectedState: "waiting" } });
    w.later();
    w.github.unlabelIssue(ADDRESS, 5, "conveyor", "maintainer");
    w.later();
    w.github.labelIssue(ADDRESS, 5, "conveyor", "maintainer");

    await w.service.tick();

    const five = w.view(w.store, 5);
    expect(five.enrolled).toBe(true);
    expect(five.issue?.projectedState).not.toBe("waiting");
    expect(five.issue?.warning ?? "").not.toContain("Enrollment blocked");
    w.store.close();
  });

  test("AC-4.1 an unchanged enrolled issue keeps its enrollment and is not read again", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");
    await w.service.tick();
    const before = w.view(w.store, 7);
    const journey = w.store.events().read({ issueId: w.issueId(7) }).length;
    w.github.requests.length = 0;

    await w.service.tick();
    await w.service.tick();

    const after = w.view(w.store, 7);
    expect(after.enrolled).toBe(true);
    expect(w.store.getActiveEnrollment(w.issueId(7))).toBeNull();
    expect(after.issue?.queueRank).toBe(before.issue!.queueRank);
    expect(w.store.events().read({ issueId: w.issueId(7) }).length).toBe(journey);
    expect(after.issue?.projectedState).toBe(before.issue!.projectedState);
    expect(after.issue?.warning).toBe(before.issue!.warning);
    expect(w.eventRequests(7)).toEqual([]);
    expect(w.github.requests.filter((request) => request.path === "graphql" && JSON.stringify(request.body).includes("userContentEdits"))).toEqual([]);
    w.store.close();
  });

  test("AC-5.1 a new issue without the enrollment label stays unenrolled and unread", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");
    await w.service.tick();
    w.later();
    w.github.addIssue(ADDRESS, { number: 9, labels: ["bug"] });

    await w.service.tick();

    expect(w.store.getIssueByNumber("repo", 9)).toBeNull();
    expect(w.eventRequests(9)).toEqual([]);
    expect(w.store.isPurging(w.issueId(7))).toBe(false);
    expect(w.view(w.store, 7).enrolled).toBe(true);
    w.store.close();
  });

  test("AC-5.2 labels that only resemble the enrollment label do not enroll", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 1, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.addIssue(ADDRESS, { number: 10, labels: ["conveyor-docs", "conveyor:review"] });

    await w.service.tick();

    const ten = w.view(w.store, 10);
    expect(ten.enrolled).toBe(false);
    w.store.close();
  });

  test("AC-6.1 a label applied by an account without write permission leaves the issue waiting", async () => {
    const w = await world();
    w.github.repository(ADDRESS).permissions.set("outsider", "read");
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "outsider");

    await w.service.tick();

    const seven = w.view(w.store, 7);
    expect(seven.enrolled).toBe(false);
    expect(seven.issue?.projectedState).toBe("waiting");
    expect(seven.issue?.warning).toContain("untrusted");
    expect(["ready", "running"]).not.toContain(w.store.getStageState(seven.issue!.id)?.status);
    w.store.close();
  });

  test("AC-6.2 a cached trusted history does not enroll an issue an untrusted account re-labelled", async () => {
    const w = await world();
    w.github.repository(ADDRESS).permissions.set("outsider", "read");
    w.github.addIssue(ADDRESS, { number: 6, labels: [] });
    w.github.labelIssue(ADDRESS, 6, "conveyor", "maintainer");
    await w.service.reconcileAll();
    expect(w.view(w.store, 6).enrolled).toBe(true);
    w.later();
    w.github.unlabelIssue(ADDRESS, 6, "conveyor", "maintainer");
    await w.service.tick();
    for (let pass = 0; pass < 5 && w.store.getIssueByNumber("repo", 6); pass += 1) await w.service.tick();
    expect(w.store.getIssueByNumber("repo", 6)).toBeNull();
    w.later();
    w.github.labelIssue(ADDRESS, 6, "conveyor", "outsider");

    await w.service.tick();

    const six = w.view(w.store, 6);
    expect(six.enrolled).toBe(false);
    expect(six.issue?.projectedState).toBe("waiting");
    expect(six.issue?.warning).toContain("untrusted");
    w.store.close();
  });

  test("AC-7.1 the log names the repository, the issue and the untrusted labeler", async () => {
    const logs: LogRecord[] = [];
    const w = await world({ logs });
    w.github.repository(ADDRESS).permissions.set("outsider", "read");
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "outsider");
    logs.length = 0;

    await w.service.tick();

    const records = itemLogs(logs, 7);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ level: "warn", repository: "repo", item: "repo:7" });
    expect(records[0]!.message).toMatch(/untrusted/i);
    expect(JSON.stringify(records[0])).toContain("outsider");
    w.store.close();
  });

  test("AC-8.1 a label with no identifiable actor leaves the issue waiting", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", null);

    await w.service.tick();

    const seven = w.view(w.store, 7);
    expect(seven.enrolled).toBe(false);
    expect(seven.issue?.projectedState).toBe("waiting");
    expect(seven.issue?.warning).toBe("Enrollment blocked: the conveyor label has no verifiable actor.");
    w.store.close();
  });

  test("AC-9.1 the log says the label has no verifiable actor", async () => {
    const logs: LogRecord[] = [];
    const w = await world({ logs });
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", null);
    logs.length = 0;

    await w.service.tick();

    const records = itemLogs(logs, 7);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ level: "warn", repository: "repo", item: "repo:7" });
    expect(records[0]!.message).toMatch(/no verifiable actor/i);
    w.store.close();
  });

  test("AC-10.1 a failed permission lookup leaves the issue waiting, and a recovered one enrolls it", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");
    const recover = w.github.failRoute(/collaborators\/maintainer\/permission/);

    await w.service.tick();

    const blocked = w.view(w.store, 7);
    expect(blocked.enrolled).toBe(false);
    expect(blocked.issue?.projectedState).toBe("waiting");
    expect(blocked.issue?.warning).toBe("Enrollment blocked: the conveyor label actor could not be verified.");

    recover();
    await w.service.tick();
    expect(w.view(w.store, 7).enrolled).toBe(true);
    w.store.close();
  });

  test("AC-11.1 the log says the labeler's permission could not be verified", async () => {
    const logs: LogRecord[] = [];
    const w = await world({ logs });
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");
    w.github.failRoute(/collaborators\/maintainer\/permission/);
    logs.length = 0;

    await w.service.tick();

    const records = itemLogs(logs, 7);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ level: "warn", repository: "repo", item: "repo:7" });
    expect(records[0]!.message).toMatch(/permission could not be verified/i);
    w.store.close();
  });

  test("AC-12.1 a failed event-history read does not enroll the issue and keeps the others", async () => {
    const w = await world();
    w.github.addIssue(ADDRESS, { number: 1, labels: ["conveyor"] });
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    const one = w.view(w.store, 1);
    expect(one.enrolled).toBe(true);
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");
    w.github.failRoute(/issues\/7\/events/);

    await w.service.tick();

    const seven = w.view(w.store, 7);
    expect(seven.enrolled).toBe(false);
    if (seven.issue) expect(["waiting", "unlisted"]).toContain(seven.issue.projectedState ?? "");
    const after = w.view(w.store, 1);
    expect(after.enrolled).toBe(true);
    expect(after.issue?.projectedState).toBe(one.issue!.projectedState);
    w.store.close();
  });

  test("AC-13.1 the log says which issue's enrollment provenance could not be read", async () => {
    const logs: LogRecord[] = [];
    const w = await world({ logs });
    w.github.addIssue(ADDRESS, { number: 7, labels: ["bug"] });
    await w.service.reconcileAll();
    w.later();
    w.github.labelIssue(ADDRESS, 7, "conveyor", "maintainer");
    w.github.failRoute(/issues\/7\/events/);
    logs.length = 0;

    await w.service.tick();

    const records = itemLogs(logs, 7);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ repository: "repo", item: "repo:7" });
    expect(["warn", "error"]).toContain(records[0]!.level);
    expect(records[0]!.message).toMatch(/provenance could not be read/i);
    expect(records[0]!.error).toBeDefined();
    w.store.close();
  });

  test("AC-14.1 the log says the repository's issue listing failed, and the enrolled issue stays", async () => {
    const logs: LogRecord[] = [];
    const w = await world({ logs });
    w.github.addIssue(ADDRESS, { number: 7, labels: ["conveyor"] });
    await w.service.reconcileAll();
    const before = w.view(w.store, 7);
    expect(before.enrolled).toBe(true);
    w.github.failRoute(/^repos\/owner\/my-app\/issues\?/);
    logs.length = 0;

    await w.service.tick();

    const record = logs.find((entry) => entry.repository === "repo" && /issue listing/i.test(entry.message));
    expect(record).toBeDefined();
    expect(["warn", "error"]).toContain(record!.level);
    expect(record!.error).toBeDefined();
    const after = w.view(w.store, 7);
    expect(after.enrolled).toBe(true);
    expect(after.issue?.projectedState).toBe(before.issue!.projectedState);
    expect(w.store.events().read({ type: "repository.healthChanged" }).map((event) => event.payload)).toContainEqual({ check: "reconcile", healthy: false });
    w.store.close();
  });
});

describe("a tick leaves a webhook-managed repository's listing alone", () => {
  const listing = (w: Awaited<ReturnType<typeof world>>, address: string) =>
    w.github.requests.filter((request) => new RegExp(`^repos/${address}/issues\\?`).test(request.path));

  test("AC-15.1 a tick does not fetch the managed repository's issue listing", async () => {
    const w = await world({ managed: true });
    w.github.addIssue(ADDRESS, { number: 1, labels: ["conveyor"] });
    await w.service.reconcileAll();
    const reconciled = w.store.events().read({ type: "service.reconciled" }).length;
    w.github.requests.length = 0;

    await w.service.tick();

    expect(listing(w, ADDRESS)).toEqual([]);
    expect(listing(w, "owner/other").length).toBeGreaterThan(0);
    // The tick read the polled repository, so a pass is recorded; the managed repository added no listing to it.
    expect(w.store.events().read({ type: "service.reconciled" }).length).toBe(reconciled + 1);
    w.store.close();
  });

  test("AC-15.2 an expired cached listing of the managed repository is not read by a tick either", async () => {
    const w = await world({ managed: true });
    w.github.addIssue(ADDRESS, { number: 1, labels: ["conveyor"] });
    await w.service.reconcileAll();
    w.github.requests.length = 0;
    Date.now = () => originalNow() + 61 * 60_000;

    await w.service.tick();

    expect(listing(w, ADDRESS)).toEqual([]);
    expect(listing(w, "owner/other").length).toBeGreaterThan(0);
    w.store.close();
  });
});
