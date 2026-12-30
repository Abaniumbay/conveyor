import { describe, expect, test } from "bun:test";
import renderToString from "preact-render-to-string";

import { boardSelectionFromUrl, boardViewModel } from "../../src/web/app/derive";
import { BoardBar } from "../../src/web/board-bar";
import type { DashboardItem, DashboardModel } from "../../src/web/model";
import { NeedsYouCards } from "../../src/web/needs-you-cards";
import { PhoneList, PhoneTrack } from "../../src/web/phone-board";
import type { ActiveRunViewModel, DashboardViewModel } from "../../src/web/types";

function item(number: number, overrides: Partial<DashboardItem> = {}): DashboardItem {
  return {
    id: `github:owner/repo#${number}`, repository: "repo", repositoryPaused: false, repositoryColor: 1, number, title: `Item ${number}`,
    url: null, state: "active", labels: [], issueType: null, issueFields: [], acceptanceCriteria: [], todos: null, indicators: [],
    activity: null, reason: null, cost: null, duration: null, stateChangedAt: null, waiting: null, blocked: false, inconsistent: false,
    closable: false, noSplit: false, tone: "active", parent: null, children: [], dependencies: [], working: false,
    needsAttention: false, retryable: false, paused: false, pausable: false, promoted: false, promotable: false, resumable: false, resumableRollup: false, stoppedRollup: false,
    placement: "stage", column: "implementation", stage: "implementation", order: number, needsYou: false, conversation: null,
    ...overrides,
  };
}

const STAGES = ["refinement", "planning", "implementation", "review", "merge", "deploy"];

function view(items: DashboardItem[], { runs = [], url = "https://conveyor.example.com/board" }: { runs?: ActiveRunViewModel[]; url?: string } = {}): DashboardViewModel {
  const model: DashboardModel = {
    items: Object.fromEntries(items.map((entry) => [entry.id, entry])),
    stages: Object.fromEntries(STAGES.map((id, order) => [id, { id, name: id[0]!.toUpperCase() + id.slice(1), description: null, icon: null, actors: [], cost: null, order }])),
    questions: {},
    repositories: {},
    restrictedRepositories: {},
    graph: { nodes: [], relationships: [] },
    system: {
      title: "Conveyor", updatedAt: "2026-12-30T00:00:00Z", project: "1 repositories", totalUsage: "0 runs", harnessUsage: [], draining: null,
      activeWork: { runnerCount: runs.length, runnerCapacity: 2, runs }, doneTotal: 47, systemWarnings: [],
      steering: { enabled: false, agent: null, recent: [] },
    },
  };
  return boardViewModel({ model, account: { id: "a", username: "owner", role: "superuser", avatar: "🐼" }, csrfToken: "token", selection: boardSelectionFromUrl(new URL(url)) });
}

const run = (number: number): ActiveRunViewModel => ({
  id: `run-${number}`, issueId: `github:owner/repo#${number}`, repository: "repo", repositoryColor: 1, issueNumber: number, issueTitle: `Item ${number}`,
  stageId: "implementation", kind: "agent", startedAt: "2026-12-30T10:00:00Z", agent: "kaveh",
});

describe("the phone's track", () => {
  test("puts Backlog, the stages and Done in rows of four that turn at the ends", () => {
    const html = renderToString(<PhoneTrack model={view([])} />);
    expect(html.match(/class="snake-row/g)).toHaveLength(2);
    expect(html.match(/class="snake-turn snake-turn--right"/g)).toHaveLength(1);
    expect(html).not.toContain("snake-turn--left");
    expect(html.indexOf('data-phone-station="backlog"')).toBeLessThan(html.indexOf('data-phone-station="stage:refinement"'));
    // The second row runs right to left: its first station stands in the last column.
    expect(html).toContain('style="grid-column:4"><button type="button" class="snake-button" data-phone-station="stage:review"');
  });

  test("a station with items has its count inside its circle, and an empty station a small dot", () => {
    const html = renderToString(<PhoneTrack model={view([item(1), item(2)])} />);
    expect(html).toContain('<span class="snake-dot">2</span><span class="snake-name">Implementation</span>');
    expect(html).toContain('<span class="snake-dot">47</span><span class="snake-name">Done</span>');
    expect(html).toContain('class="snake-station snake-station--none snake-station--empty" style="grid-column:2"><button type="button" class="snake-button" data-phone-station="stage:refinement" aria-pressed="false" aria-label="Refinement, 0 items"><span class="snake-dot"></span>');
  });

  test("holds the chosen station's heading with Show all, hidden until a station is chosen", () => {
    expect(renderToString(<PhoneTrack model={view([])} />)).toContain('<p class="phone-station-head" data-phone-station-head="true" hidden><strong data-phone-station-title="true"></strong><button type="button" class="phone-station-clear" data-phone-station-clear="true">Show all</button></p>');
  });

  test("the line of each row runs from its first station's centre to its last", () => {
    const html = renderToString(<PhoneTrack model={view([])} />);
    expect(html).toContain('class="snake-row" style="--from:12.5%;--to:12.5%"');
  });
});

describe("the phone's list", () => {
  test("lists working items with the agent's badge, the number with the stage, and the run's time", () => {
    const html = renderToString(<PhoneList model={view([item(4, { working: true })], { runs: [run(4)] })} />);
    expect(html).toContain('data-phone-list="working"');
    expect(html).toContain('<li data-phone-row-station="stage:implementation"><a class="phone-row phone-row--working repo-color-1" href="/issues/repo/4" data-phone-row="github:owner/repo#4">');
    expect(html).toContain('<span class="work-badge" aria-hidden="true">K</span>');
    expect(html).toContain('<span class="phone-row-meta"><strong>4</strong> Implementation</span>');
    expect(html).toContain('<time class="phone-row-side" datetime="2026-12-30T10:00:00Z" data-relative-time="true">');
  });

  test("lists blocked items with what blocks them", () => {
    const blocked = item(5, { dependencies: [{ id: "github:owner/repo#9", number: 9, title: "Item 9", repository: "repo", url: null, satisfied: false }] });
    const html = renderToString(<PhoneList model={view([blocked], { url: "https://conveyor.example.com/board?state=blocked" })} />);
    expect(html).toContain('class="phone-row phone-row--blocked');
    expect(html).toContain('<span class="phone-row-side">by 9</span>');
  });

  test("lists waiting items with their reason", () => {
    const html = renderToString(<PhoneList model={view([item(6, { paused: true })])} />);
    expect(html).toContain('data-phone-list="waiting"');
    expect(html).toContain('<span class="phone-row-side">Paused</span>');
  });

  test("says when the chosen state has no items", () => {
    expect(renderToString(<PhoneList model={view([item(6)], { url: "https://conveyor.example.com/board?state=running" })} />)).toContain('<p class="phone-list-empty">Nothing is being worked on</p>');
  });

  test("with Needs you listed shows no rows, whose cards are the list, but draws every state's rows and Done's for a chosen station", () => {
    const html = renderToString(<PhoneList model={view([item(7, { state: "needs-intervention", needsYou: true, needsAttention: true }), item(8), item(9, { placement: "done", column: null, stage: null })])} />);
    expect(html).toContain('data-phone-list="needs-you"');
    for (const group of ["working", "blocked", "waiting", "done"]) expect(html).toContain(`<div class="phone-group" data-phone-group="${group}" hidden>`);
    expect(html).toContain('<li data-phone-row-station="stage:implementation"><a class="phone-row phone-row--waiting');
    expect(html).toContain('<li data-phone-row-station="done"><a class="phone-row phone-row--done');
  });

  test("shows the listed state's group and keeps the others hidden", () => {
    const html = renderToString(<PhoneList model={view([item(8)])} />);
    expect(html).toContain('<div class="phone-group" data-phone-group="waiting"><h3 class="phone-group-head">Waiting</h3>');
    expect(html).toContain('<div class="phone-group" data-phone-group="working" hidden>');
  });

  test("shows the title as text", () => {
    expect(renderToString(<PhoneList model={view([item(8, { title: "<b>bold</b>" })])} />)).toContain("&lt;b>bold&lt;/b>");
  });
});

describe("the phone's counts", () => {
  test("without a choice marks the first state with items as the one listed, and hides the Needs you cards", () => {
    const model = view([item(1, { working: true }), item(2)]);
    expect(renderToString(<BoardBar model={model} />)).toContain('data-state-filter="running" aria-pressed="false" data-phone-chosen="true"');
    expect(renderToString(<NeedsYouCards model={model} canManage />)).toContain("data-phone-hidden");
  });

  test("with Needs you listed shows its cards", () => {
    const model = view([item(1, { state: "needs-intervention", needsYou: true, needsAttention: true })]);
    expect(renderToString(<BoardBar model={model} />)).toContain('data-state-filter="needs-you" aria-pressed="false" data-phone-chosen="true"');
    expect(renderToString(<NeedsYouCards model={model} canManage />)).not.toContain("data-phone-hidden");
  });
});
