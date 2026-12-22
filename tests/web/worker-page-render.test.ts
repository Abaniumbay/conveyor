import { describe, expect, test } from "bun:test";
import { renderDashboard } from "../support/render-dashboard";
import type { DashboardViewModel, StageColumnViewModel, WorkerStepViewModel, WorkerTimelineEntry } from "../../src/web/types";

const emptyColumn = (id: string, name: string): StageColumnViewModel => ({ id, name, actors: [], cost: null, totalIssues: 0, page: 1, totalPages: 1, issues: [] });

const dashboard: DashboardViewModel = {
  title: "Conveyor",
  project: "sample/repo",
  totalUsage: "0 in · 0 out",
  harnessUsage: [],
  draining: null,
  updatedAt: "2026-09-29T12:00:00Z",
  revision: "revision-1",
  view: "board",
  repositoryId: null,
  graph: { nodes: [], relationships: [] },
  counts: { board: 0, attention: 0 },
  activeWork: { runnerCount: 0, runnerCapacity: 4, runs: [] },
  stages: [],
  backlog: [],
  done: emptyColumn("done", "Done"),
  attention: emptyColumn("attention", "Label problems"),
  questions: [],
  needsYou: [],
  systemWarnings: [],
  repositories: [],
  restrictedRepositories: [],
  steering: { enabled: false, agent: null, selected: null, recent: [] },
  selectedIssue: null,
  csrfToken: "csrf-token",
};

/** A worker as the System panel shows it: `jobs` leases, each with an origin. */
const poolWorker = (name: string, presence: "connected" | "draining" | "lost", slots: number | null, jobs: number) => ({
  id: `w-${name}`, name, presence, since: "2026-12-20T10:00:00Z", architecture: slots === null ? null : "arm64", slots, accepts: true, drained: false, leases: jobs,
  jobs: Array.from({ length: jobs }, (_, index) => ({ id: `${name}-j${index}`, repository: "app", issueNumber: 7, stageId: "verify", stepId: "check", since: "2026-12-20T10:05:00Z" })),
});

describe("the Workers section of the System panel", () => {
  const sectionOf = (html: string) => html.slice(html.indexOf("<h2>Workers</h2>"));

  test("the Workers section opens with how many workers are connected and how many slots are in use, once", () => {
    const html = renderDashboard({ ...dashboard, workers: [poolWorker("pi", "connected", 2, 1), poolWorker("arm", "connected", 3, 2), poolWorker("old", "lost", 4, 0)] });
    const section = sectionOf(html);
    const line = "2 of 3 workers connected, 3 of 5 slots in use";
    expect(section.split(line)).toHaveLength(2);
    expect(section.split("workers connected")).toHaveLength(2);
    expect(section.indexOf(line)).toBeGreaterThan("<h2>Workers</h2>".length - 1);
    expect(section.indexOf(line)).toBeLessThan(section.indexOf("<strong>pi</strong>"));
    expect(section.slice("<h2>Workers</h2>".length, section.indexOf(line))).not.toContain("<strong>");
  });

  test("a lease whose origin is gone still takes a slot", () => {
    const html = renderDashboard({ ...dashboard, workers: [{ ...poolWorker("pi", "connected", 2, 1), leases: 2 }] });
    expect(sectionOf(html)).toContain("1 of 1 workers connected, 2 of 2 slots in use");
  });

  test("a lost worker's slots and jobs, and a worker without facts, add nothing to the slots", () => {
    const workers = [poolWorker("pi", "connected", 2, 1), poolWorker("gone", "lost", 6, 3), poolWorker("fresh", "lost", null, 0)];
    expect(sectionOf(renderDashboard({ ...dashboard, workers }))).toContain("1 of 3 workers connected, 1 of 2 slots in use");
    expect(sectionOf(renderDashboard({ ...dashboard, workers: [poolWorker("pi", "lost", 2, 0), poolWorker("fresh", "lost", null, 0)] }))).toContain("0 of 2 workers connected, 0 of 0 slots in use");
  });

  test("a draining worker counts as connected, with its slots and jobs", () => {
    const html = renderDashboard({ ...dashboard, workers: [poolWorker("pi", "connected", 2, 0), poolWorker("arm", "draining", 3, 2)] });
    expect(sectionOf(html)).toContain("2 of 2 workers connected, 2 of 5 slots in use");
  });

  test("without a workers endpoint there is no Workers section and no summary line", () => {
    const html = renderDashboard({ ...dashboard });
    expect(html).not.toContain("<h2>Workers</h2>");
    expect(html).not.toContain("workers connected");
  });

  test("every worker in the System panel links to its page, and draining keeps its own address", () => {
    const html = renderDashboard({ ...dashboard, workers: [poolWorker("pi", "connected", 2, 0), poolWorker("old-arm", "lost", null, 0)] });
    expect(html).toContain('<a href="/workers/pi"><strong>pi</strong></a>');
    expect(html).toContain('<a href="/workers/old-arm"><strong>old-arm</strong></a>');
    expect(html).toContain('action="/workers/pi/drain"');
  });
});

describe("a worker's page", () => {
  const step = (id: string, extra: Partial<WorkerStepViewModel> = {}): WorkerStepViewModel => ({
    id, repository: "app", issueNumber: 7, stageId: "verify", stepId: "check", kind: "script", startedAt: "2026-12-20T10:05:00Z",
    finishedAt: "2026-12-20T10:06:30Z", durationMs: 90_000, outcome: "done", ...extra,
  });
  const workerPageHtml = (steps: WorkerStepViewModel[], nextBefore: string | null = null, timeline: WorkerTimelineEntry[] = []) => renderDashboard({
    ...dashboard, view: "worker", workerPage: { worker: poolWorker("pi", "connected", 2, 0), steps, nextBefore, timeline },
  });
  const entryOf = (html: string, id: string) => html.split('<li class="worker-step"').filter((part) => part.includes(`data-step="${id}"`))[0] ?? "";

  test("AC-1.3, AC-2.4, AC-3.5: the timeline lists each entry newest first with a label and a time, and a release change names both releases", () => {
    const html = workerPageHtml([step("s1")], null, [
      { at: "2026-12-20T12:00:00Z", kind: "resumed" }, { at: "2026-12-20T11:00:00Z", kind: "drained" }, { at: "2026-12-20T10:00:00Z", kind: "lost" },
      { at: "2026-12-20T09:00:00Z", kind: "releaseChanged", from: "0.29.0", to: "0.30.0" }, { at: "2026-12-20T08:00:00Z", kind: "connected" },
    ]);
    expect(html).toContain("<h3>Timeline</h3>");
    const items = html.split('<li class="worker-timeline-entry').slice(1);
    expect(items).toHaveLength(5);
    const labels = ["Resumed", "Drained", "Lost", "Release changed", "Connected"];
    items.forEach((item, index) => expect(item).toContain(`<strong>${labels[index]}</strong>`));
    expect(items[2]).toContain('<time datetime="2026-12-20T10:00:00Z"');
    expect(items[3]).toMatch(/0\.29\.0 → 0\.30\.0/);
  });

  test("AC-1.3: a worker with an empty timeline says nothing is recorded, with no empty list", () => {
    const html = workerPageHtml([step("s1")]);
    expect(html).toContain("Nothing is recorded yet.");
    expect(html).not.toContain('<li class="worker-timeline-entry');
    expect(html).not.toContain('<ul class="worker-timeline">');
  });

  test("a worker page lists each step with its item as a link, stage, step, start and duration, as text", () => {
    const html = workerPageHtml([step("s1", { stepId: "<i>check</i>" }), step("s2", { startedAt: "2026-12-20T10:10:00Z", finishedAt: null, durationMs: null, outcome: null })]);
    const done = entryOf(html, "s1");
    expect(done).toContain('<a href="/issues/app/7">app #7</a>');
    expect(done).toContain("verify");
    expect(done).toContain("&lt;i>check&lt;/i>");
    expect(done).not.toContain("<i>check</i>");
    expect(done).toContain('<time datetime="2026-12-20T10:05:00Z"');
    expect(done).not.toContain("10:06:30");
    expect(done).toContain("1 minute 30 seconds");
    const running = entryOf(html, "s2");
    expect(running).toContain("running");
    expect(running).toContain('<time datetime="2026-12-20T10:10:00Z"');
    expect(running.match(/<span class="worker-step-time">(.*?)<\/span>/)![1]).toMatch(/^<time[^>]*>[^<]*<\/time>$/);
    expect(running).not.toContain("minute");
    expect(running).not.toContain("second");
  });

  test("a worker page words each ending as done, failed or interrupted", () => {
    const html = workerPageHtml([step("s1", { outcome: "done" }), step("s2", { outcome: "failed" }), step("s3", { outcome: "interrupted" })]);
    for (const [id, ending] of [["s1", "done"], ["s2", "failed"], ["s3", "interrupted"]] as const) {
      const entry = entryOf(html, id);
      expect(entry).toContain(`>${ending}</strong>`);
      expect(entry).not.toContain("lost with the worker");
      expect(entry).not.toContain("running");
    }
  });

  test("a worker page says a step was lost with the worker, and only that step", () => {
    const html = workerPageHtml([step("s1", { outcome: "lost" }), step("s2", { outcome: "failed" }), step("s3", { outcome: "done" })]);
    expect(entryOf(html, "s1")).toContain("lost with the worker");
    expect(entryOf(html, "s2")).not.toContain("lost with the worker");
    expect(entryOf(html, "s3")).not.toContain("lost with the worker");
  });

  test("a worker page offers Older steps only when there is an older page, and a worker that ran nothing says so", () => {
    expect(workerPageHtml([step("s1")], "step-9")).toContain('<a href="/workers/pi?before=step-9">Older steps</a>');
    expect(workerPageHtml([step("s1")], null)).not.toContain("Older steps");
    const empty = workerPageHtml([]);
    expect(empty).toContain("ran no steps yet");
    expect(empty).not.toContain("Older steps");
  });
});
