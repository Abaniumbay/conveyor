import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { ConveyorService } from "../../../src/app/service";
import type { LoadSample } from "../../../src/worker/protocol";
import { COORDINATOR_STARTED_AT } from "../../../src/app/worker-problems";
import { BUILD } from "../../../src/version";
import { diffDashboard, applyDashboardPatch, normalizeDashboard } from "../../../src/web/model";
import type { SystemStatusViewModel } from "../../../src/web/types";
import { dashboardViews } from "../../support/dashboard";
import { renderDashboard } from "../../support/render-dashboard";
import { cleanFixtures, fixture, WORKERS } from "../../support/machines-fixture";

cleanFixtures();

// The coordinator of these tests started three hours ago, so that a mismatch can be as old as the cases need.
beforeEach(() => setSystemTime(new Date(COORDINATOR_STARTED_AT + 3 * 3_600_000)));
afterEach(() => setSystemTime());

const GIB = 1024 ** 3;
const SENTENCES = {
  disk: "free space on that machine",
  memory: "lower its slots or add memory",
  unstable: "check that machine's network and service",
  release: "conveyor worker doctor",
  lost: "start it, or remove it from the configuration",
};
const minutes = (count: number) => new Date(Date.now() - count * 60_000).toISOString();
const FACTS = (version: string) => ({ protocol: 2, version, architecture: "arm64" as const, slots: 4, engine: null, harnesses: {} });

type T = Awaited<ReturnType<typeof fixture>>;
const kinds = (t: T, name: string) => t.dashboard().workers!.find((worker) => worker.name === name)!.problems!.map(({ kind }) => kind);
const sentences = (t: T, name: string) => t.dashboard().workers!.find((worker) => worker.name === name)!.problems!.map(({ text }) => text);
let reports = 0;
/** A report of the worker: `free` of a 1000 GiB disk and `used` of 16 GiB memory (fractions); each one a few minutes later than the last. */
function report(t: T, workerId: string, free: number, used: number) {
  const sample: LoadSample = { cpuLoad: 0.1, memoryUsedBytes: Math.round(used * 16 * GIB), memoryTotalBytes: 16 * GIB, diskFreeBytes: Math.round(free * 1000 * GIB), diskTotalBytes: 1000 * GIB };
  reports += 1;
  expect(t.workers.recordLoad(workerId, sample, new Date(Date.now() - 3_600_000 + reports * 120_000).toISOString())).toBe(true);
}
/** The worker's `lost` events, oldest first, take these ages in minutes; every loss is followed by a reconnection. */
function loseAt(t: T, workerId: string, ages: number[]) {
  const first = (t.store.sqlite().query("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get() as { seq: number }).seq;
  for (const _ of ages) { t.workers.setPresence(workerId, "lost"); t.workers.setPresence(workerId, "connected", FACTS(BUILD.version)); }
  const lost = t.store.sqlite().query("SELECT seq FROM events WHERE seq > ? AND type = 'worker.presenceChanged' AND json_extract(payload_json, '$.presence') = 'lost' ORDER BY seq").all(first) as { seq: number }[];
  lost.forEach(({ seq }, index) => t.store.sqlite().query("UPDATE events SET occurred_at = ? WHERE seq = ?").run(minutes(ages[index]!), seq));
}
const lostFor = (t: T, workerId: string, age: number) => {
  t.workers.setPresence(workerId, "lost");
  t.store.sqlite().query("UPDATE workers SET presence_at = ? WHERE id = ?").run(minutes(age), workerId);
};
const differsFor = (t: T, workerId: string, age: number, version = "0.0.1") => {
  t.workers.setPresence(workerId, "connected", FACTS(version));
  t.store.sqlite().query("UPDATE workers SET release_at = ? WHERE id = ?").run(minutes(age), workerId);
};
/** The Status page, where each machine is listed with its problems. */
const statusPage = (t: T) => renderDashboard({ ...t.dashboard(), view: "status" });
/** The worker's entry on the Status page. */
const item = (page: string, name: string) => {
  const start = page.indexOf(`href="/workers/${name}"`);
  expect(start).toBeGreaterThan(-1);
  return page.slice(start, page.indexOf("</article>", start));
};

describe("AC-1: little disk space", () => {
  test("AC-1.1: a latest report with free disk below 15% marks the worker and the panel says what to do", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    report(t, pi.id, 0.149, 0.1);
    const problems = t.dashboard().workers!.find((worker) => worker.name === "pi")!.problems!;
    expect(problems.map(({ kind }) => kind)).toEqual(["little-disk"]);
    expect(problems[0]!.text).toContain(SENTENCES.disk);
    expect(item(statusPage(t), "pi")).toContain(problems[0]!.text);
  });

  test("AC-1.2: exactly 15% free and just above it are not problems", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    report(t, pi.id, 0.15, 0.1);
    expect(kinds(t, "pi")).toEqual([]);
    report(t, pi.id, 0.151, 0.1);
    expect(kinds(t, "pi")).toEqual([]);
  });

  test("AC-1.3: only the latest report decides, and a worker without a report has no resource problem", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.worker("alpha");
    report(t, pi.id, 0.05, 0.1);
    expect(kinds(t, "pi")).toEqual(["little-disk"]);
    report(t, pi.id, 0.6, 0.1);
    expect(kinds(t, "pi")).toEqual([]);
    expect(kinds(t, "alpha")).toEqual([]);
  });

  test("AC-1.4: the sentence is in the entry of the worker that has the problem only", async () => {
    const t = await fixture();
    report(t, t.worker("pi").id, 0.05, 0.1);
    report(t, t.worker("alpha").id, 0.6, 0.1);
    const page = statusPage(t);
    expect(item(page, "pi")).toContain(SENTENCES.disk);
    expect(item(page, "alpha")).not.toContain(SENTENCES.disk);
    expect(item(page, "alpha")).not.toContain("worker-problems");
  });

  test("AC-1.5: the problem reaches the browser's model through normalize, diff and patches", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    report(t, pi.id, 0.05, 0.1);
    const before = normalizeDashboard(t.dashboard());
    expect(before.system.workers![0]!.problems!.map(({ kind }) => kind)).toEqual(["little-disk"]);
    report(t, pi.id, 0.6, 0.1);
    const after = normalizeDashboard(t.dashboard());
    const replayed = JSON.parse(JSON.stringify(before)) as typeof before;
    for (const change of diffDashboard(before, after)) applyDashboardPatch(replayed, change);
    expect(replayed).toEqual(JSON.parse(JSON.stringify(after)));
    expect(replayed.system.workers![0]!.problems).toEqual([]);
  });
});

describe("AC-2: little memory", () => {
  test("AC-2.1: memory in use above 90% marks the worker with its sentence", async () => {
    const t = await fixture();
    report(t, t.worker("pi").id, 0.5, 14.5 / 16);
    expect(kinds(t, "pi")).toEqual(["little-memory"]);
    expect(item(statusPage(t), "pi")).toContain(SENTENCES.memory);
  });

  test("AC-2.2: exactly 90% in use is not a problem and a worker without a report has none", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.worker("alpha");
    t.workers.recordLoad(pi.id, { cpuLoad: 0, memoryUsedBytes: 900, memoryTotalBytes: 1000, diskFreeBytes: 500, diskTotalBytes: 1000 }, minutes(1));
    expect(kinds(t, "pi")).toEqual([]);
    expect(kinds(t, "alpha")).toEqual([]);
  });

  test("AC-2.3: disk and memory are independent and only the latest report counts", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    report(t, pi.id, 0.5, 0.95);
    report(t, pi.id, 0.05, 0.5);
    expect(kinds(t, "pi")).toEqual(["little-disk"]);
    report(t, pi.id, 0.05, 0.95);
    expect(kinds(t, "pi")).toEqual(["little-disk", "little-memory"]);
    expect(sentences(t, "pi")[0]).toContain(SENTENCES.disk);
    expect(sentences(t, "pi")[1]).toContain(SENTENCES.memory);
  });
});

describe("AC-3: unstable connection", () => {
  test("AC-3.1: three losses within the hour mark a worker that is connected now", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    loseAt(t, pi.id, [50, 30, 10]);
    expect(t.dashboard().workers![0]!.presence).toBe("connected");
    expect(kinds(t, "pi")).toEqual(["unstable-connection"]);
    expect(item(statusPage(t), "pi")).toContain(SENTENCES.unstable);
  });

  test("AC-3.2: two losses are not enough, three are", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    loseAt(t, pi.id, [30, 10]);
    expect(kinds(t, "pi")).toEqual([]);
    loseAt(t, pi.id, [5]);
    expect(kinds(t, "pi")).toEqual(["unstable-connection"]);
  });

  test("AC-3.3: a loss older than one hour does not count", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    loseAt(t, pi.id, [61, 30, 10]);
    expect(kinds(t, "pi")).toEqual([]);
    const alpha = t.worker("alpha");
    loseAt(t, alpha.id, [59, 30, 10]);
    expect(kinds(t, "alpha")).toEqual(["unstable-connection"]);
  });

  test("AC-3.4: only the losses of that worker count, not other changes or other workers' losses", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    const alpha = t.worker("alpha");
    loseAt(t, pi.id, [20, 10]);
    for (let i = 0; i < 5; i++) { t.workers.setDrained(pi.id, true); t.workers.setDrained(pi.id, false); }
    loseAt(t, alpha.id, [30, 20, 10]);
    expect(kinds(t, "pi")).toEqual([]);
    expect(kinds(t, "alpha")).toEqual(["unstable-connection"]);
  });
});

describe("AC-4: different release", () => {
  test("AC-4.1: a release that differs for more than 30 minutes marks the worker and names the doctor", async () => {
    const t = await fixture();
    differsFor(t, t.worker("pi").id, 31);
    expect(kinds(t, "pi")).toEqual(["different-release"]);
    expect(item(statusPage(t), "pi")).toContain(SENTENCES.release);
  });

  test("AC-4.2: 29 and exactly 30 minutes are not yet a problem, 31 is", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    differsFor(t, pi.id, 29);
    expect(kinds(t, "pi")).toEqual([]);
    t.store.sqlite().query("UPDATE workers SET release_at = ? WHERE id = ?").run(new Date(Date.now() - 30 * 60_000 + 50).toISOString(), pi.id);
    expect(kinds(t, "pi")).toEqual([]);
    differsFor(t, pi.id, 31);
    expect(kinds(t, "pi")).toEqual(["different-release"]);
  });

  test("AC-4.3: the coordinator's own release, and no reported release, are no problem", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    differsFor(t, pi.id, 120, BUILD.version);
    t.workers.setPresence(t.worker("alpha").id, "lost");
    t.store.sqlite().exec("UPDATE workers SET facts_json = NULL, release_at = NULL WHERE name = 'alpha'");
    expect(kinds(t, "pi")).toEqual([]);
    expect(kinds(t, "alpha")).toEqual([]);
  });

  test("AC-4.5: a worker that kept its old release while the coordinator changed its own counts from the coordinator's change", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    differsFor(t, pi.id, 600);
    setSystemTime(new Date(COORDINATOR_STARTED_AT + 29 * 60_000));
    expect(kinds(t, "pi")).toEqual([]);
    setSystemTime(new Date(COORDINATOR_STARTED_AT + 31 * 60_000));
    expect(kinds(t, "pi")).toEqual(["different-release"]);
  });

  test("AC-4.4: a release that changes again counts from the change", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    differsFor(t, pi.id, 40, "0.0.1");
    expect(kinds(t, "pi")).toEqual(["different-release"]);
    t.workers.setPresence(pi.id, "connected", FACTS("0.0.2"));
    expect(kinds(t, "pi")).toEqual([]);
  });
});

describe("AC-5: a configured worker is lost", () => {
  test("AC-5.1: a configured worker lost for more than 5 minutes is marked with its sentence", async () => {
    const t = await fixture();
    lostFor(t, t.worker("pi").id, 6);
    expect(kinds(t, "pi")).toEqual(["configured-lost"]);
    expect(item(statusPage(t), "pi")).toContain(SENTENCES.lost);
  });

  test("AC-5.2: lost for 4 minutes and for exactly 5 is no problem, for 6 it is", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    lostFor(t, pi.id, 4);
    expect(kinds(t, "pi")).toEqual([]);
    t.store.sqlite().query("UPDATE workers SET presence_at = ? WHERE id = ?").run(new Date(Date.now() - 5 * 60_000 + 50).toISOString(), pi.id);
    expect(kinds(t, "pi")).toEqual([]);
    lostFor(t, pi.id, 6);
    t.store.sqlite().query("UPDATE workers SET presence_at = ? WHERE id = ?").run(minutes(6), pi.id);
    expect(kinds(t, "pi")).toEqual(["configured-lost"]);
  });

  test("AC-5.3: only a named worker that is lost has it", async () => {
    const t = await fixture();
    Object.assign(t.config.workers!.machines, { gamma: WORKERS.machines.pi, delta: WORKERS.machines.pi });
    lostFor(t, t.worker("pi").id, 10);
    lostFor(t, t.worker("beta").id, 10);
    t.worker("gamma");
    t.workers.setPresence(t.worker("delta").id, "draining");
    const lost = t.dashboard().workers!.filter(({ problems }) => problems!.some(({ kind }) => kind === "configured-lost")).map(({ name }) => name);
    expect(lost).toEqual(["pi"]);
  });
});

describe("AC-6: a problem is no longer shown once its condition no longer holds", () => {
  test("AC-6.1: a newer healthy report clears the disk and memory problems, on the page and in the live model", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    report(t, pi.id, 0.05, 0.95);
    const before = normalizeDashboard(t.dashboard());
    expect(kinds(t, "pi")).toEqual(["little-disk", "little-memory"]);
    report(t, pi.id, 0.4, 0.5);
    expect(kinds(t, "pi")).toEqual([]);
    const after = normalizeDashboard(t.dashboard());
    const replayed = JSON.parse(JSON.stringify(before)) as typeof before;
    for (const change of diffDashboard(before, after)) applyDashboardPatch(replayed, change);
    expect(replayed.system.workers![0]!.problems).toEqual([]);
    expect(statusPage(t)).not.toContain(SENTENCES.disk);
    expect(statusPage(t)).not.toContain(SENTENCES.memory);
  });

  test("AC-6.2: the unstable connection clears when the losses age out, with no new event", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    loseAt(t, pi.id, [59, 30, 10]);
    expect(kinds(t, "pi")).toEqual(["unstable-connection"]);
    t.store.sqlite().exec("UPDATE events SET occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at, '-3 minutes') WHERE type = 'worker.presenceChanged'");
    expect(kinds(t, "pi")).toEqual([]);
  });

  test("AC-6.3: the release problem clears on the coordinator's release, the lost one on reconnecting", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    differsFor(t, pi.id, 31);
    lostFor(t, pi.id, 6);
    expect(kinds(t, "pi")).toEqual(["different-release", "configured-lost"]);
    t.workers.setPresence(pi.id, "connected", FACTS(BUILD.version));
    expect(kinds(t, "pi")).toEqual([]);
  });

  test("AC-6.4: removing the machine from the configuration clears the configured-lost problem", async () => {
    const t = await fixture();
    lostFor(t, t.worker("pi").id, 10);
    expect(kinds(t, "pi")).toEqual(["configured-lost"]);
    const without = dashboardViews(new ConveyorService({ ...t.config, workers: { ...WORKERS, machines: {} } } as never, t.store, {} as never));
    expect(without.dashboard("csrf").workers![0]!.problems).toEqual([]);
  });

  test("AC-6.5: a healthy worker has no problem and the page none of the sentences", async () => {
    const t = await fixture();
    const pi = t.worker("pi");
    t.workers.setPresence(pi.id, "connected", FACTS(BUILD.version));
    report(t, pi.id, 0.5, 0.4);
    expect(t.dashboard().workers![0]!.problems).toEqual([]);
    const page = statusPage(t);
    for (const sentence of Object.values(SENTENCES)) expect(page).not.toContain(sentence);
    expect(item(page, "pi")).not.toContain("worker-problems");
  });
});

describe("the coordinator's own disk and memory use the same thresholds", () => {
  test("a coordinator with little disk and memory is marked, one with enough is not", async () => {
    const t = await fixture();
    const status = (free: number, used: number): SystemStatusViewModel => {
      const disk = { available: true, usedBytes: 100 - free, totalBytes: 100, availableBytes: free };
      return { memory: { usedBytes: used, totalBytes: 100, processBytes: 1 }, disk, storage: { artifacts: disk, temporaryDirectory: { ...disk, sharesFilesystemWithArtifacts: true }, workspaceScratch: { ...disk, sharesFilesystemWithArtifacts: true } }, uptimeSeconds: 60 };
    };
    const page = (free: number, used: number) => renderDashboard({ ...t.dashboard(), view: "status", status: status(free, used) });
    const low = page(14, 91);
    expect(low).toContain(SENTENCES.disk);
    expect(low).toContain(SENTENCES.memory);
    const fine = page(15, 90);
    expect(fine).not.toContain(SENTENCES.disk);
    expect(fine).not.toContain(SENTENCES.memory);
  });
});
