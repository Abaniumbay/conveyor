import { describe, expect, test } from "bun:test";
import { renderDashboard } from "../support/render-dashboard";
import { formatAge } from "../../src/web/format";
import { systemStatusSchema } from "../../src/web/model";
import type { DashboardViewModel, StageColumnViewModel, SystemStatusViewModel, WorkerLoadViewModel, WorkerViewModel } from "../../src/web/types";

const GIB = 1024 ** 3;
const NOW = "2026-12-22T12:00:00.000Z";
const minutesAgo = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const emptyColumn = (id: string, name: string): StageColumnViewModel => ({ id, name, actors: [], cost: null, totalIssues: 0, page: 1, totalPages: 1, issues: [] });

const dashboard: DashboardViewModel = {
  title: "Conveyor", project: "sample/repo", totalUsage: "0 in · 0 out", harnessUsage: [], draining: null, updatedAt: NOW, revision: "r", view: "board", repositoryId: null,
  counts: { board: 0, attention: 0 }, activeWork: { runnerCount: 0, runnerCapacity: 4, runs: [] }, stages: [], backlog: [],
  done: emptyColumn("done", "Done"), attention: emptyColumn("attention", "Label problems"), questions: [], needsYou: [], systemWarnings: [], repositories: [], restrictedRepositories: [],
  steering: { enabled: false, agent: null, selected: null, recent: [] }, selectedIssue: null, csrfToken: "csrf-token", now: NOW,
};

const load = (overrides: Partial<WorkerLoadViewModel> = {}): WorkerLoadViewModel => ({
  at: minutesAgo(2), cpuLoad: 0.42, memoryUsedBytes: 3 * GIB, memoryTotalBytes: 8 * GIB, diskFreeBytes: 120 * GIB, diskTotalBytes: 200 * GIB, ...overrides,
});
const worker = (name: string, latest: WorkerLoadViewModel | null | undefined, id = `w-${name}`): WorkerViewModel => ({
  id, name, presence: "connected", since: "2026-12-20T10:00:00Z", architecture: "arm64", slots: 2, drained: false, leases: 0, jobs: [],
  ...(latest === undefined ? {} : { load: latest }),
});
const status = (overrides: Partial<SystemStatusViewModel> = {}): SystemStatusViewModel => ({
  cpuLoad: 0.07, memory: { usedBytes: 2 * GIB, totalBytes: 8 * GIB, processBytes: 1 }, disk: { available: true, usedBytes: 50 * GIB, availableBytes: 50 * GIB, totalBytes: 100 * GIB },
  storage: { artifacts: { available: false }, temporaryDirectory: { available: false }, workspaceScratch: { available: false } }, uptimeSeconds: 1, ...overrides,
});

/** The Status page for these workers and this coordinator status. */
const statusPage = (workers: WorkerViewModel[], coordinator: SystemStatusViewModel | null = null) =>
  renderDashboard({ ...dashboard, view: "status", status: coordinator, workers });
/** One machine's card on the Status page, by the id of its heading. */
const cardOf = (html: string, headingId: string) => {
  const start = html.lastIndexOf("<article", html.indexOf(`id="${headingId}"`));
  return start < 0 ? "" : html.slice(start, html.indexOf("</article>", start));
};
const entryOf = (html: string, name: string) => cardOf(html, `status-worker-w-${name}`);
/** The value of one labelled meter in a card. */
const meter = (card: string, label: string) =>
  new RegExp(`<span class="status-meter-label">${label}</span><span class="status-meter-value">([^<]*)</span>`).exec(card)?.[1];

describe("the load of each machine on the Status page", () => {
  test("a worker that reported shows CPU, memory in use, disk in use and the age of the report [AC-1.1]", () => {
    const entry = entryOf(statusPage([worker("pi", load())]), "pi");
    expect(meter(entry, "CPU")).toBe("42%");
    expect(meter(entry, "Memory")).toBe("3.0 GB of 8.0 GB");
    expect(meter(entry, "Disk")).toBe("80 GB of 200 GB");
    expect(entry).toContain("<dt>Reported</dt><dd>2 min ago</dd>");
  });

  test("age wording runs from just now to days, and a time ahead of now reads just now [AC-1.3]", () => {
    const age = (seconds: number) => formatAge(new Date(Date.parse(NOW) - seconds * 1_000).toISOString(), NOW);
    expect([age(5), age(59), age(120), age(59 * 60), age(3 * 3_600), age(2 * 86_400)]).toEqual(["just now", "just now", "2 min ago", "59 min ago", "3 h ago", "2 d ago"]);
    expect(age(-30)).toBe("just now");
    expect(formatAge("not a time", NOW)).toBe("just now");
    expect(entryOf(statusPage([worker("pi", load({ at: minutesAgo(-5) }))]), "pi")).toContain("<dt>Reported</dt><dd>just now</dd>");
  });

  test("a worker without values says so, with no zeros or age, and its neighbour is unaffected [AC-2.1]", () => {
    const html = statusPage([worker("old", null), worker("older", undefined), worker("pi", load())]);
    for (const name of ["old", "older"]) {
      const entry = entryOf(html, name);
      expect(entry).toContain("It has not reported its load.");
      expect(entry).not.toMatch(/0%|0 B|status-meter|Reported/);
    }
    expect(meter(entryOf(html, "pi"), "CPU")).toBe("42%");
    expect(entryOf(html, "pi")).not.toContain("It has not reported its load.");
  });

  test("a reported zero is shown as zero, not as no values [AC-2.2]", () => {
    const entry = entryOf(statusPage([worker("pi", load({ cpuLoad: 0, memoryUsedBytes: 0, diskFreeBytes: 200 * GIB, at: minutesAgo(1) }))]), "pi");
    expect(meter(entry, "CPU")).toBe("0%");
    expect(meter(entry, "Memory")).toBe("0 B of 8.0 GB");
    expect(meter(entry, "Disk")).toBe("0 B of 200 GB");
    expect(entry).toContain("<dt>Reported</dt><dd>1 min ago</dd>");
    expect(entry).not.toContain("It has not reported its load.");
  });

  test("the coordinator's CPU, memory in use and disk in use are listed before the workers [AC-3.1]", () => {
    const html = statusPage([worker("pi", load())], status());
    const coordinator = cardOf(html, "status-coordinator");
    expect(meter(coordinator, "CPU")).toBe("7%");
    expect(meter(coordinator, "Memory")).toBe("2.0 GB of 8.0 GB");
    expect(meter(coordinator, "Disk")).toBe("50 GB of 100 GB");
    expect(html.indexOf('id="status-coordinator"')).toBeLessThan(html.indexOf('id="status-worker-w-pi"'));
  });

  test("the coordinator is listed with no worker, and an unmeasured disk reads unavailable [AC-3.2]", () => {
    const coordinator = cardOf(statusPage([], status({ disk: { available: false } })), "status-coordinator");
    expect(coordinator).toContain("Coordinator");
    expect(meter(coordinator, "Disk")).toBe("unavailable");
    expect(coordinator).not.toContain("0 B of");
  });

  test("a status from before CPU load was measured parses and shows CPU as unknown [AC-3.4]", () => {
    const { cpuLoad: _cpu, ...older } = status();
    expect(systemStatusSchema.safeParse(older).success).toBe(true);
    const coordinator = cardOf(statusPage([], older), "status-coordinator");
    expect(meter(coordinator, "CPU")).toBe("unknown");
    expect(meter(coordinator, "Memory")).toBe("2.0 GB of 8.0 GB");
    expect(meter(coordinator, "Disk")).toBe("50 GB of 100 GB");
  });
});

describe("the load on a worker's page", () => {
  const page = (latest: WorkerLoadViewModel | null, day: WorkerLoadViewModel[] = [], week: WorkerLoadViewModel[] = [], name = "pi") =>
    renderDashboard({ ...dashboard, view: "worker", workerPage: { worker: worker(name, latest), steps: [], nextBefore: null, timeline: [], history: { day, week }, now: NOW } });

  test("shows the same CPU, memory in use and age as the Status page [AC-4.1]", () => {
    const panel = entryOf(statusPage([worker("pi", load())]), "pi");
    const html = page(load());
    expect(meter(panel, "CPU")).toBe("42%");
    expect(html).toContain("<dt>CPU</dt><dd>42%</dd>");
    expect(meter(panel, "Memory")).toStartWith("3.0 GB of");
    expect(html).toContain("<dt>Memory</dt><dd>3.0 GB</dd>");
    expect(panel).toContain("<dt>Reported</dt><dd>2 min ago</dd>");
    expect(html).toContain("Reported 2 min ago");
    expect(html).toContain("<dt>Disk free</dt><dd>120 GB</dd>");
  });

  test("a worker without values shows no values known and empty periods [AC-4.2]", () => {
    const html = page(null);
    expect(html).toContain("No values known");
    expect(html).not.toMatch(/Reported|<dt>CPU/);
    expect(html.match(/No values in this period/g)).toHaveLength(2);
  });

  test("an all-zero series and a single report give finite widths within 0 to 100 [AC-5.4]", () => {
    const zero = load({ cpuLoad: 0, memoryUsedBytes: 0, diskFreeBytes: 0 });
    const html = page(zero, [zero, load({ at: minutesAgo(60), memoryTotalBytes: 0, diskTotalBytes: 0 })], [zero]);
    expect(html).not.toMatch(/NaN|Infinity|undefined/);
    for (const [, width] of html.matchAll(/style="width:([^"]*)%"/g)) {
      expect(width).toMatch(/^\d+(\.\d+)?$/);
      expect(Number(width)).toBeLessThanOrEqual(100);
      expect(Number(width)).toBeGreaterThan(0);
    }
  });

  test("worker-supplied names are text, and widths never come from strings [AC-7.1]", () => {
    const names = ["<img src=x onerror=alert(1)>", '"><script>x</script>', 'a" style="x'];
    const panel = statusPage(names.map((name, index) => worker(name, load(), `w${index}`)));
    const html = page(load(), [load()], [load()], names[0]);
    for (const out of [panel, html]) {
      expect(out).toContain("&lt;img");
      expect(out).not.toContain("<img src=x");
      expect(out).not.toContain("<script>x</script>");
    }
    expect(panel).toContain("&lt;script>");
    expect(panel).not.toContain('a" style="x');
    expect(panel).toContain(`href="/workers/${encodeURIComponent(names[0]!)}"`);
    expect(html).not.toMatch(/style="(?!width:\d+(\.\d+)?%")/);
  });

  test("values outside what a report may hold read unknown or are clamped, never raw [AC-7.2]", () => {
    const wild = load({ cpuLoad: Number.NaN, memoryUsedBytes: Number.POSITIVE_INFINITY, diskFreeBytes: -5, memoryTotalBytes: 1, diskTotalBytes: 1e308 });
    const html = page(wild, [wild, load({ memoryUsedBytes: 1e308, memoryTotalBytes: 1 })], []);
    expect(html).not.toMatch(/NaN|Infinity/);
    expect(html).toContain("<dt>CPU</dt><dd>unknown</dd>");
    for (const [, width] of html.matchAll(/style="width:([^"]*)%"/g)) expect(Number(width)).toBeLessThanOrEqual(100);
  });
});
