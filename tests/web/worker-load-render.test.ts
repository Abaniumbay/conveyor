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
  graph: { nodes: [], relationships: [] }, counts: { board: 0, attention: 0 }, activeWork: { runnerCount: 0, runnerCapacity: 4, runs: [] }, stages: [], backlog: [],
  done: emptyColumn("done", "Done"), attention: emptyColumn("attention", "Label problems"), questions: [], needsYou: [], systemWarnings: [], repositories: [], restrictedRepositories: [],
  steering: { enabled: false, agent: null, selected: null, recent: [] }, selectedIssue: null, csrfToken: "csrf-token", now: NOW,
};

const load = (overrides: Partial<WorkerLoadViewModel> = {}): WorkerLoadViewModel => ({
  at: minutesAgo(2), cpuLoad: 0.42, memoryUsedBytes: 3 * GIB, memoryTotalBytes: 8 * GIB, diskFreeBytes: 120 * GIB, diskTotalBytes: 200 * GIB, ...overrides,
});
const worker = (name: string, latest: WorkerLoadViewModel | null | undefined, id = `w-${name}`): WorkerViewModel => ({
  id, name, presence: "connected", since: "2026-12-20T10:00:00Z", architecture: "arm64", slots: 2, accepts: true, drained: false, leases: 0, jobs: [],
  ...(latest === undefined ? {} : { load: latest }),
});
const status = (overrides: Partial<SystemStatusViewModel> = {}): SystemStatusViewModel => ({
  cpuLoad: 0.07, memory: { usedBytes: 2 * GIB, totalBytes: 8 * GIB, processBytes: 1 }, disk: { available: true, usedBytes: 50 * GIB, availableBytes: 50 * GIB, totalBytes: 100 * GIB },
  storage: { artifacts: { available: false }, temporaryDirectory: { available: false }, workspaceScratch: { available: false } }, uptimeSeconds: 1, ...overrides,
});

/** The entry of one worker in the Workers section. */
const entryOf = (html: string, name: string) => {
  const start = html.indexOf(`<strong>${name}</strong>`);
  const end = html.indexOf("</li>", start);
  return html.slice(start, end);
};

describe("the load of each machine on the System panel", () => {
  test("a worker that reported shows CPU, memory in use, free disk and the age of the report [AC-1.1]", () => {
    const entry = entryOf(renderDashboard({ ...dashboard, workers: [worker("pi", load())] }), "pi");
    expect(entry).toContain("<dt>CPU</dt><dd>42%</dd>");
    expect(entry).toContain("<dt>Memory</dt><dd>3.0 GB</dd>");
    expect(entry).toContain("<dt>Disk free</dt><dd>120 GB</dd>");
    expect(entry).toContain("Reported 2 min ago");
  });

  test("age wording runs from just now to days, and a time ahead of now reads just now [AC-1.3]", () => {
    const age = (seconds: number) => formatAge(new Date(Date.parse(NOW) - seconds * 1_000).toISOString(), NOW);
    expect([age(5), age(59), age(120), age(59 * 60), age(3 * 3_600), age(2 * 86_400)]).toEqual(["just now", "just now", "2 min ago", "59 min ago", "3 h ago", "2 d ago"]);
    expect(age(-30)).toBe("just now");
    expect(formatAge("not a time", NOW)).toBe("just now");
    expect(entryOf(renderDashboard({ ...dashboard, workers: [worker("pi", load({ at: minutesAgo(-5) }))] }), "pi")).toContain("Reported just now");
  });

  test("a worker without values says so, with no zeros or age, and its neighbour is unaffected [AC-2.1]", () => {
    const html = renderDashboard({ ...dashboard, workers: [worker("old", null), worker("older", undefined), worker("pi", load())] });
    for (const name of ["old", "older"]) {
      const entry = entryOf(html, name);
      expect(entry).toContain("No values known");
      expect(entry).not.toMatch(/0%|0 B|0 GB|CPU|Reported/);
    }
    expect(entryOf(html, "pi")).toContain("42%");
    expect(entryOf(html, "pi")).not.toContain("No values known");
  });

  test("a reported zero is shown as zero, not as no values [AC-2.2]", () => {
    const entry = entryOf(renderDashboard({ ...dashboard, workers: [worker("pi", load({ cpuLoad: 0, memoryUsedBytes: 0, diskFreeBytes: 0, at: minutesAgo(1) }))] }), "pi");
    expect(entry).toContain("<dt>CPU</dt><dd>0%</dd>");
    expect(entry).toContain("<dt>Memory</dt><dd>0 B</dd>");
    expect(entry).toContain("<dt>Disk free</dt><dd>0 B</dd>");
    expect(entry).toContain("Reported 1 min ago");
    expect(entry).not.toContain("No values known");
  });

  test("the coordinator's CPU, memory in use and free disk are listed before the workers [AC-3.1]", () => {
    const html = renderDashboard({ ...dashboard, status: status(), workers: [worker("pi", load())] });
    const section = html.slice(html.indexOf("<h2>Workers</h2>"));
    const coordinator = section.slice(section.indexOf("Coordinator"), section.indexOf("<strong>pi</strong>"));
    expect(coordinator).toContain("<dt>CPU</dt><dd>7%</dd>");
    expect(coordinator).toContain("<dt>Memory</dt><dd>2.0 GB</dd>");
    expect(coordinator).toContain("<dt>Disk free</dt><dd>50 GB</dd>");
    expect(section.indexOf("Coordinator")).toBeLessThan(section.indexOf("<strong>pi</strong>"));
  });

  test("the coordinator is listed with no worker, and an unmeasured disk reads unavailable [AC-3.2]", () => {
    const html = renderDashboard({ ...dashboard, status: status({ disk: { available: false } }), workers: [] });
    expect(html).toContain("No worker has joined.");
    expect(html).toContain("Coordinator");
    expect(html).toContain("<dt>Disk free</dt><dd>unavailable</dd>");
    expect(html).not.toContain("<dt>Disk free</dt><dd>0 B</dd>");
  });

  test("a status from before CPU load was measured parses and shows CPU as unknown [AC-3.4]", () => {
    const { cpuLoad: _cpu, ...older } = status();
    expect(systemStatusSchema.safeParse(older).success).toBe(true);
    const html = renderDashboard({ ...dashboard, status: older, workers: [] });
    expect(html).toContain("<dt>CPU</dt><dd>unknown</dd>");
    expect(html).toContain("<dt>Memory</dt><dd>2.0 GB</dd>");
    expect(html).toContain("<dt>Disk free</dt><dd>50 GB</dd>");
  });
});

describe("the load on a worker's page", () => {
  const page = (latest: WorkerLoadViewModel | null, day: WorkerLoadViewModel[] = [], week: WorkerLoadViewModel[] = [], name = "pi") =>
    renderDashboard({ ...dashboard, view: "worker", workerPage: { worker: worker(name, latest), steps: [], nextBefore: null, timeline: [], history: { day, week }, now: NOW } });

  test("shows the same figures and age as the System panel [AC-4.1]", () => {
    const panel = entryOf(renderDashboard({ ...dashboard, workers: [worker("pi", load())] }), "pi");
    const html = page(load());
    for (const figure of ["<dt>CPU</dt><dd>42%</dd>", "<dt>Memory</dt><dd>3.0 GB</dd>", "<dt>Disk free</dt><dd>120 GB</dd>", "Reported 2 min ago"]) {
      expect(panel).toContain(figure);
      expect(html).toContain(figure);
    }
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
    const panel = renderDashboard({ ...dashboard, workers: names.map((name, index) => worker(name, load(), `w${index}`)) });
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
