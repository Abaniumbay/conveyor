import { describe, expect, test } from "bun:test";
import renderToString from "preact-render-to-string";

import type { StopExplanationView } from "../../src/core/stop-explanation";
import { boardSelectionFromUrl, boardViewModel } from "../../src/web/app/derive";
import type { DashboardItem, DashboardModel } from "../../src/web/model";
import { NeedsYouCards } from "../../src/web/needs-you-cards";
import type { QuestionViewModel } from "../../src/web/types";

function item(number: number, overrides: Partial<DashboardItem> = {}): DashboardItem {
  return {
    id: `github:owner/repo#${number}`, repository: "repo", repositoryPaused: false, repositoryColor: 1, number, title: `Item ${number}`,
    url: null, state: "needs-intervention", labels: [], issueType: null, issueFields: [], acceptanceCriteria: [], todos: null, indicators: [],
    activity: null, reason: null, cost: null, duration: null, stateChangedAt: null, waiting: null, blocked: false, inconsistent: false,
    closable: false, noSplit: false, tone: "danger", parent: null, children: [], dependencies: [], working: false,
    needsAttention: true, retryable: false, paused: false, pausable: false, promoted: false, promotable: false, resumable: false, resumableRollup: false, stoppedRollup: false,
    placement: "stage", column: "review", stage: "review", order: number, needsYou: true, conversation: null,
    ...overrides,
  };
}

const stop = (overrides: Partial<StopExplanationView> = {}): StopExplanationView => ({
  stopId: "s", source: "fallback", whatHappened: "A step failed.", why: "", certainty: "unknown", cause: null,
  holdsUp: { waiting: [], summary: "" }, whoActs: "The owner", retryAt: null, options: [], ...overrides,
});

function draw(items: DashboardItem[], { questions = [], canManage = true, url = "https://conveyor.example.com/board" }: { questions?: QuestionViewModel[]; canManage?: boolean; url?: string } = {}): string {
  const model: DashboardModel = {
    items: Object.fromEntries(items.map((entry) => [entry.id, entry])),
    stages: {
      implementation: { id: "implementation", name: "Implementation", description: null, icon: null, actors: [], cost: null, order: 0 },
      review: { id: "review", name: "Review", description: null, icon: null, actors: [], cost: null, order: 1 },
    },
    questions: Object.fromEntries(questions.map((question) => [question.id, question])),
    repositories: {},
    restrictedRepositories: {},
    graph: { nodes: [], relationships: [] },
    system: {
      title: "Conveyor", updatedAt: "2026-12-30T00:00:00Z", project: "1 repositories", totalUsage: "0 runs", harnessUsage: [], draining: null,
      activeWork: { runnerCount: 0, runnerCapacity: 2, runs: [] }, doneTotal: 0, systemWarnings: [],
      steering: { enabled: false, agent: null, recent: [] },
    },
  };
  const account = { id: "a", username: "owner", role: canManage ? "superuser" as const : "user" as const, avatar: "🐼" };
  const view = boardViewModel({ model, account, csrfToken: "token", selection: boardSelectionFromUrl(new URL(url)) });
  return renderToString(<NeedsYouCards model={view} canManage={canManage} />);
}

/** The card of one item, from its article to the article's end. */
function entry(html: string, number: number): string {
  const start = html.indexOf(`data-needs-you-entry="github:owner/repo#${number}"`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<article", start), html.indexOf("</article>", start));
}

const approval = { kind: "board" as const, stageId: "review", gateId: null, reason: "A person approves.", paths: [], changeUrl: null };
const id = encodeURIComponent("github:owner/repo#1");

describe("the Needs you cards above the track", () => {
  test("with nothing to do the area says so", () => {
    const html = draw([item(1, { needsYou: false, state: "active", tone: "active", needsAttention: false })]);
    expect(html).toContain("Nothing needs you");
    expect(html).not.toContain("data-needs-you-entry");
  });

  test("an approval says what it approves and approves it, with the item a link away", () => {
    const card = entry(draw([item(1, { approval })]), 1);
    expect(card).toContain(">Approve to leave Review</h3>");
    expect(card).toContain('action="/manual-gates/approve"');
    expect(card).toContain('name="stageId" value="review"');
    expect(card).toContain(">Approve</button>");
    expect(card).toContain('href="/issues/repo/1">Open</a>');
  });

  test("a stop takes the recommended option, with its full wording as its name", () => {
    const options = [
      { id: "later", label: "Retry in half an hour", kind: "retry-later" as const, action: "Retries the failed step after 30 minutes.", cost: "", recommended: false, recommendedReason: null, delayMinutes: 30, stage: null },
      { id: "back", label: "Send it back to implementation", kind: "return" as const, action: "Returns the item to Implementation.", cost: "", recommended: true, recommendedReason: null, delayMinutes: null, stage: "implementation" },
    ];
    const card = entry(draw([item(1, { stopCause: "CI failure", stopExplanation: stop({ options }) })]), 1);
    expect(card).toContain(">CI failure</h3>");
    expect(card).toContain(`action="/api/issues/${id}/choose"`);
    expect(card).toContain('name="optionId" value="back"');
    expect(card).toContain('aria-label="Send it back to implementation: Returns the item to Implementation."');
    expect(card).toContain(">To Implementation</button>");
    expect(card).toContain(">More</a>");
  });

  test("a stop without options retries when it can", () => {
    const card = entry(draw([item(1, { retryable: true })]), 1);
    expect(card).toContain(">Stopped</h3>");
    expect(card).toContain(`action="/api/issues/${id}/retry"`);
    expect(card).toContain(">Retry</button>");
  });

  test("a planned retry says when, with nothing to send", () => {
    const card = entry(draw([item(1, { retryable: true, stopExplanation: stop({ retryAt: "2026-12-30T10:00:00Z" }) })]), 1);
    expect(card).toContain("Retries at");
    expect(card).toContain('datetime="2026-12-30T10:00:00Z"');
    expect(card).not.toContain("<form");
    expect(card).toContain(">Open</a>");
  });

  test("a stopped parent resumes", () => {
    const card = entry(draw([item(1, { resumableRollup: true, stoppedRollup: true })]), 1);
    expect(card).toContain(`action="/api/issues/${id}/resume-waiting"`);
    expect(card).toContain(">Resume</button>");
  });

  test("follow-ups are marked done at their gate", () => {
    const gate = { stageId: "review", gateId: "follow-ups", kind: "follow-up" as const, required: true, waiting: true, approvedBy: null, approvedAt: null };
    const card = entry(draw([item(1, { manualGates: [gate] })]), 1);
    expect(card).toContain(">Follow-ups to do</h3>");
    expect(card).toContain('name="gateId" value="follow-ups"');
    expect(card).toContain(">Done</button>");
  });

  test("a question shows its prompt and is answered on the item's page", () => {
    const question: QuestionViewModel = { id: "q", issueId: "github:owner/repo#1", repository: "repo", repositoryColor: 1, issueNumber: 1, issueTitle: "Item 1", prompt: "Which colour?", reason: "", options: [], allowFreeText: true };
    const card = entry(draw([item(1, { state: "needs-input" })], { questions: [question] }), 1);
    expect(card).toContain(">Which colour?</h3>");
    expect(card).toContain('href="/issues/repo/1">Answer</a>');
    expect(card).not.toContain("<form");
  });

  test("a stage the source does not show yet names the stage", () => {
    const card = entry(draw([item(1, { state: "active", awaitingSource: { stage: "review", since: "2026-12-30T09:00:00Z" } })]), 1);
    expect(card).toContain(">Review is not visible at the source yet</h3>");
    expect(card).toContain('href="/issues/repo/1">Open</a>');
    expect(card).toContain('Since <time datetime="2026-12-30T09:00:00Z"');
  });

  test("a reader who may not decide gets no button that sends a decision", () => {
    const card = entry(draw([item(1, { approval })], { canManage: false }), 1);
    expect(card).not.toContain("<form");
    expect(card).toContain("A superuser must decide");
    expect(card).toContain('href="/issues/repo/1">Open</a>');
  });

  test("one card per station shows its first item and pages to the others", () => {
    const html = draw([item(1, { retryable: true }), item(2, { approval })]);
    expect(html.match(/data-needs-you-station=/g)).toHaveLength(1);
    expect(entry(html, 2)).not.toContain(" hidden");
    expect(entry(html, 1)).toContain(" hidden");
    expect(entry(html, 2)).toContain(">1/2<");
    expect(entry(html, 1)).toContain(">2/2<");
  });

  test("an item's title is text", () => {
    expect(entry(draw([item(1, { retryable: true, title: "<b>bold</b>" })]), 1)).toContain("&lt;b>bold&lt;/b>");
  });

  test("a filter that leaves none of a card's items fades the card and hides nothing", () => {
    const html = draw([item(1, { retryable: true })], { url: "https://conveyor.example.com/board?q=nothing-like-it" });
    expect(html).toContain("data-faded");
    expect(html).toContain('data-needs-you-entry="github:owner/repo#1"');
  });

  test("choosing another state fades the cards", () => {
    expect(draw([item(1, { retryable: true })], { url: "https://conveyor.example.com/board?state=working" })).toContain("data-faded");
  });

  test("a card no filter excludes stays bright", () => {
    expect(draw([item(1, { retryable: true })])).not.toContain("data-faded");
  });
});
