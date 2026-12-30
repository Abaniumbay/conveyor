import { createContext, Fragment, type ComponentChildren } from "preact";
import { useContext, useState } from "preact/hooks";
import { Accounts, Profile } from "./account-pages";
import { Notifications } from "./notification-page";
import { Reports } from "./report-page";

import { SectionScope, SummarySection, plural, sectionDomId } from "./disclosure";
import { IndicatorChips, IndicatorDetails } from "./indicators";
import { Team } from "./agent-pages";
import { AgentAvatar } from "./avatar";
import type { StopExplanationView } from "../core/stop-explanation";
import { formatDuration, reasonSummary } from "./format";
import { CoordinatorRow, LatestLoad, Problems, WorkerLoadSections } from "./worker-load";
import { renderSafeMarkdown } from "./markdown";
import type {
  DashboardView,
  DashboardViewModel,
  GraphNodeViewModel,
  GraphRelationshipViewModel,
  IssueCardViewModel,
  IssueCriterionViewModel,
  IssueTestPlanViewModel,
  IssueRelationViewModel,
  RecentActivityType,
  RepositoryDashboardSummary,
  StageActorViewModel,
  StageColumnViewModel,
  WorkerPageViewModel,
} from "./types";
import { BUILD } from "../version";

function safeUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function criterionState(criterion: IssueCriterionViewModel): { label: string; mark: string; className: string } {
  if (criterion.manual) return { label: "Manual", mark: "◌", className: "criterion-state--manual" };
  if (criterion.approved) return { label: "Approved", mark: "☑☑", className: "criterion-state--approved" };
  if (criterion.tests.length > 0) return { label: "Tests linked", mark: "☑", className: "criterion-state--tests-linked" };
  return { label: "Waiting", mark: "☐", className: "criterion-state--waiting" };
}

function issueHref(repository: string, number: number, tab?: "conversation" | "journey" | "logs"): string {
  const suffix = tab ? `/${tab}` : "";
  return `/issues/${encodeURIComponent(repository)}/${number}${suffix}`;
}

function viewHref(view: DashboardView): string {
  if (view === "graph") return "/graph";
  if (view === "recent") return "/recent";
  if (view === "attention") return "/attention";
  if (view === "team") return "/team";
  if (view === "agent") return "/operator";
  if (view === "reports") return "/reports";
  if (view === "repositories") return "/repositories";
  if (view === "about") return "/about";
  if (view === "accounts") return "/accounts";
  if (view === "profile") return "/profile";
  if (view === "notifications") return "/settings/notifications";
  return "/board";
}

function stationId(value: string): string {
  return `station-${value.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

function LocalTime({ value }: { value: string }) {
  return <time dateTime={value} data-local-time>…</time>;
}

function LocalClock({ value }: { value: string }) {
  return <time dateTime={value} data-local-clock>…</time>;
}

function Markdown({ text }: { text: string }) {
  return <div class="markdown" dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(text) }} />;
}

function RepositoryBadge({ repository }: { repository: string }) {
  return <a class="repository-badge" href={`/repositories/${encodeURIComponent(repository)}`} title={repository}><i class="repository-dot" aria-hidden="true" /><span class="repository-name">{repository}</span></a>;
}

function canManageDashboard(model: DashboardViewModel): boolean {
  return !model.account || model.account.role === "superuser";
}

function RelationLink({ relation, showCompletion = false }: { relation: IssueRelationViewModel; showCompletion?: boolean }) {
  const completed = showCompletion && relation.satisfied;
  return <a class={completed ? "relation-link--satisfied" : undefined} href={issueHref(relation.repository, relation.number)}>{relation.repository}:#{relation.number} {relation.title}</a>;
}

function hasRelationships(issue: IssueCardViewModel): boolean {
  return Boolean(issue.parent) || issue.children.length > 0 || issue.dependencies.length > 0;
}

function Relationships({ issue }: { issue: IssueCardViewModel }) {
  if (!hasRelationships(issue)) return null;
  return (
    <SummarySection name="relationships" class="relationships" title="Relationships" meta={plural((issue.parent ? 1 : 0) + issue.dependencies.length + issue.children.length, "related item")}>
      {issue.parent && <p><strong>Parent:</strong> <RelationLink relation={issue.parent} /></p>}
      {issue.dependencies.length > 0 && (
        <div>
          <strong>Blocked by:</strong>
          <ul>{issue.dependencies.map((dependency) => <li key={dependency.number}><RelationLink relation={dependency} showCompletion /></li>)}</ul>
        </div>
      )}
      {issue.children.length > 0 && (
        <div>
          <strong>Children:</strong>
          <ul>{issue.children.map((child) => <li key={child.number}><RelationLink relation={child} />{child.station && <span class="child-stage"> {child.station.name}</span>}{child.satisfied && <span class="child-done" aria-label="Done" role="img">✓</span>}</li>)}</ul>
        </div>
      )}
    </SummarySection>
  );
}

/**
 * What the board holds while it renders: which items are on it (a chip for one of them traces it in
 * place; any other links to it), and how many unfinished items wait on each.
 */
let boardLinks: { onBoard: ReadonlySet<string>; dependents: ReadonlyMap<string, number> } | null = null;

function boardLinksOf(model: DashboardViewModel): NonNullable<typeof boardLinks> {
  const cards = [...model.backlog, ...model.stages.flatMap((column) => column.issues), ...model.done.issues];
  const dependents = new Map<string, number>();
  for (const card of cards) {
    if (card.tone === "success" || card.tone === "muted") continue;
    for (const dependency of card.dependencies) {
      if (!dependency.satisfied) dependents.set(dependency.id, (dependents.get(dependency.id) ?? 0) + 1);
    }
  }
  return { onBoard: new Set(cards.map((card) => card.id)), dependents };
}

/** For the board's trace: the ids of an item's unfinished dependencies, or of a parent's unfinished parts. */
function idList(relations: readonly IssueRelationViewModel[]): string | undefined {
  const ids = relations.filter((relation) => !relation.satisfied).map((relation) => relation.id);
  return ids.length > 0 ? ids.join(" ") : undefined;
}

function BlocksChip({ issue }: { issue: IssueCardViewModel }) {
  const count = boardLinks?.dependents.get(issue.id) ?? 0;
  if (count === 0) return null;
  return <button type="button" class="dep-chip dep-chip--blocks" data-trace={issue.id} aria-pressed="false" aria-label={`#${issue.number} blocks ${count}: trace them`}>Blocks {count}</button>;
}

/** Unfinished dependencies as chips (a stopped one in red, with its state), and what this item blocks. */
function RelationshipSummary({ issue }: { issue: IssueCardViewModel }) {
  const waiting = issue.dependencies.filter((dependency) => !dependency.satisfied);
  const blocks = (boardLinks?.dependents.get(issue.id) ?? 0) > 0;
  if (waiting.length === 0 && !blocks) return null;
  return (
    <div class="relation-summary" aria-label={`Relationship summary for #${issue.number}`}>
      {waiting.length > 0 && <span class="relation-group relation-group--blocked">Waiting on</span>}
      {waiting.map((dependency) => {
        const stopped = dependency.signal === "stop";
        const label = `#${dependency.number}${stopped && dependency.state ? ` · ${dependency.state}` : ""}`;
        return boardLinks?.onBoard.has(dependency.id)
          ? <button type="button" class={`dep-chip${stopped ? " dep-chip--stop" : ""}`} data-trace={dependency.id} aria-pressed="false" aria-label={`Trace #${dependency.number}${dependency.state ? `, ${dependency.state.toLowerCase()}` : ""}`} title={dependency.title} key={dependency.id}>{label}</button>
          : <a class={`dep-chip${stopped ? " dep-chip--stop" : ""}`} href={issueHref(dependency.repository, dependency.number)} title={dependency.title} key={dependency.id}>{label}</a>;
      })}
      <BlocksChip issue={issue} />
    </div>
  );
}

/** A child shown outside its family's row (its parent is not on the board): a link to the parent. */
function FamilyThread({ issue }: { issue: IssueCardViewModel }) {
  const parent = issue.parent;
  if (!parent) return null;
  const progress = issue.parentProgress;
  return (
    <p class="family-thread">
      <svg class="family-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2v6.5A2.5 2.5 0 0 0 5.5 11H13" /><path d="M10 8l3 3-3 3" /></svg>
      <span class="family-thread-label">Part of</span>
      <a href={issueHref(parent.repository, parent.number)} title={`#${parent.number} ${parent.title}`}>#{parent.number} {parent.title}</a>
      {progress && <span class="family-thread-progress">{progress.done}/{progress.total}</span>}
    </p>
  );
}

function partsSummary(parent: IssueCardViewModel): string {
  const total = parent.children.length;
  const done = parent.children.filter((child) => child.satisfied).length;
  const parts = total === 1 ? "part" : "parts";
  return done === total ? `All ${total} ${parts} done` : `${done} of ${total} ${parts} done`;
}

const FAMILY_SIGNAL_WORDS = { done: "done", run: "running", wait: "waiting", stop: "stopped" } as const;

/** One square per child, done first, then the furthest along: no connecting line, so it never reads as a strike-through. */
function FamilySquares({ parent }: { parent: IssueCardViewModel }) {
  const signalOf = (child: IssueRelationViewModel) => child.satisfied ? "done" : child.signal ?? "wait";
  const children = [...parent.children].sort((left, right) =>
    Number(right.satisfied) - Number(left.satisfied) || (right.station?.index ?? 0) - (left.station?.index ?? 0));
  const counts = (Object.keys(FAMILY_SIGNAL_WORDS) as Array<keyof typeof FAMILY_SIGNAL_WORDS>)
    .map((signal) => ({ signal, count: children.filter((child) => signalOf(child) === signal).length }))
    .filter((entry) => entry.count > 0);
  return (
    <span class="family-squares" role="img" aria-label={counts.map((entry) => `${entry.count} ${FAMILY_SIGNAL_WORDS[entry.signal]}`).join(", ")}>
      {children.map((child) => (
        <span class={`family-square family-square--${signalOf(child)}`} title={`#${child.number} ${child.title}${child.station ? ` · ${child.station.name}` : ""}`} key={child.id} />
      ))}
    </span>
  );
}

export type DetailTab = "summary" | "conversation" | "journey" | "activity";

/** The browser application's live details: the selected tab and the content of the loaded tabs. */
export interface LiveDetails {
  tab: DetailTab;
  conversation: ComponentChildren;
  journey: ComponentChildren;
  activity: ComponentChildren;
}

/** The application provides each open item's tabs; without it (a test rendering a page) they are empty and Summary is shown. */
export const LiveDetailsContext = createContext<((issue: IssueCardViewModel) => LiveDetails) | null>(null);

function itemFacts(issue: IssueCardViewModel): { label: string; value: string }[] {
  return [
    issue.activity ? { label: "Current step", value: issue.activity } : null,
    !(issue.blocked || issue.stopExplanation) && issue.reason ? { label: "Source note", value: issue.reason } : null,
    issue.cost ? { label: "Usage", value: issue.cost } : null,
    issue.duration ? { label: "Duration", value: issue.duration } : null,
  ].filter((fact): fact is { label: string; value: string } => fact !== null);
}

function constraintGroupsOf(issue: IssueCardViewModel): { label: string; items: readonly string[] }[] {
  return [
    { label: "Must not touch", items: issue.testPlan?.constraints.mustNotTouch ?? [] },
    { label: "Reuse", items: issue.testPlan?.constraints.reuse ?? [] },
    { label: "Red lines", items: issue.testPlan?.constraints.redLines ?? [] },
  ].filter((group) => group.items.length > 0);
}

function DetailsDialog({ issue, id, selected = false, canManage = false }: { issue: IssueCardViewModel; id: string; selected?: boolean; canManage?: boolean }) {
  const live = useContext(LiveDetailsContext)?.(issue) ?? null;
  const shown: DetailTab = live?.tab ?? "summary";
  const tabProps = (tab: DetailTab) => ({ "aria-selected": shown === tab ? "true" as const : "false" as const, tabIndex: shown === tab ? 0 : -1 });
  const hiddenUnless = (tab: DetailTab) => shown !== tab;
  const url = safeUrl(issue.url);
  const stageBadge = issue.stageBadge;
  const facts = itemFacts(issue);
  const approvedCriteria = issue.acceptanceCriteria.filter((criterion) => criterion.approved).length;
  const constraintGroups = constraintGroupsOf(issue);
  const constraintCount = constraintGroups.reduce((sum, group) => sum + group.items.length, 0);
  const rollup = issue.children.length > 0;
  const shownCriteria = rollup ? [] : issue.acceptanceCriteria;
  const shownIds = new Set(shownCriteria.map((criterion) => criterion.id));
  const casesFor = (criterionId: string) => issue.testPlan?.cases.filter((testCase) => testCase.criterionId === criterionId) ?? [];
  const strayCases = issue.testPlan?.cases.filter((testCase) => !shownIds.has(testCase.criterionId)) ?? [];
  const summaryId = `${id}-summary`;
  const stopped = Boolean(issue.blocked || issue.stopExplanation);
  const hasFields = Boolean(issue.issueType) || issue.issueFields.length > 0;
  const hasGates = Boolean(issue.manualGates && issue.manualGates.length > 0);
  // One entry per section the panel renders below, in the same order and under the same conditions.
  const jumpLinks: { name: string; label: string }[] = [
    ...(stopped ? [{ name: "blocking-reason", label: "Blocking reason" }] : []),
    ...(facts.length > 0 ? [{ name: "item-facts", label: "Item facts" }] : []),
    ...(hasRelationships(issue) ? [{ name: "relationships", label: "Relationships" }] : []),
    ...issue.indicators.map((indicator) => ({ name: `indicator-${indicator.id}`, label: indicator.label })),
    ...(hasGates ? [{ name: "manual-gates", label: "Manual gate approvals" }] : []),
    ...(issue.todos ? [{ name: "todos", label: "Todos" }] : []),
    ...(rollup ? [] : [{ name: "acceptance-criteria", label: "Acceptance criteria" }]),
    ...(constraintCount > 0 ? [{ name: "constraints", label: "Constraints" }] : []),
    ...(strayCases.length > 0 ? [{ name: "test-plan", label: "Test plan" }] : []),
    ...(hasFields ? [{ name: "issue-fields", label: "Issue type and fields" }] : []),
    ...(issue.labels.length > 0 ? [{ name: "source-labels", label: "Source labels" }] : []),
  ];
  const conversationId = `${id}-conversation`;
  const journeyId = `${id}-journey`;
  const activityId = `${id}-activity`;
  return (
    <dialog class="issue-details issue-inspector" id={id} aria-labelledby={`${id}-title`} data-issue-id={issue.id} data-repository-id={issue.repository} data-issue-number={issue.number} data-selected-issue={selected ? "true" : undefined}>
      <header class="details-header">
        <div>
          <p class={`details-kicker repo-color-${issue.repositoryColor}`}>
            <RepositoryBadge repository={issue.repository} />
            <span class="issue-number">#{issue.number}</span>
            {stageBadge && <span class="repository-badge details-stage-badge" data-details-stage-badge>
              {stageBadge.icon && <span aria-hidden="true"><span class="details-stage-icon">{stageBadge.icon}</span>{" "}</span>}
              <span class="sr-only">Stage: </span>{stageBadge.name}
            </span>}
            {url && <a class="details-source-link" href={url} target="_blank" rel="noopener noreferrer">Open issue source ↗</a>}
          </p>
          <h2 id={`${id}-title`}>{issue.title}</h2>
        </div>
        <div class="details-header-actions">
          <form method="dialog"><button class="dialog-close" aria-label="Close issue details">×</button></form>
        </div>
      </header>
      <nav class="details-tabs" aria-label="Issue detail sections" role="tablist">
        <button type="button" role="tab" id={`${summaryId}-tab`} aria-controls={summaryId} {...tabProps("summary")} data-detail-tab="summary">Summary</button>
        <button type="button" role="tab" id={`${conversationId}-tab`} aria-controls={conversationId} {...tabProps("conversation")} data-detail-tab="conversation">Conversation</button>
        <button type="button" role="tab" id={`${journeyId}-tab`} aria-controls={journeyId} {...tabProps("journey")} data-detail-tab="journey">Journey</button>
        <button type="button" role="tab" id={`${activityId}-tab`} aria-controls={activityId} {...tabProps("activity")} data-detail-tab="activity">Technical logs</button>
      </nav>
      <section id={summaryId} role="tabpanel" aria-labelledby={`${summaryId}-tab`} data-detail-panel="summary" hidden={hiddenUnless("summary")}>
        <SectionScope.Provider value={id}><ApprovalBanner issue={issue} id={id} canManage={canManage} />
        {jumpLinks.length > 0 && <nav class="summary-links" aria-label="Jump to a section" data-summary-links>
          <ul>{jumpLinks.map((link) => <li key={link.name}><a href={`#${sectionDomId(id, link.name)}`} data-summary-link={link.name}>{link.label}</a></li>)}</ul>
        </nav>}
        <div class="details-status">
          <span class={`andon andon--${issueSignal(issue)}`} aria-hidden="true" />
          <strong>{issue.waiting ? waitingStateWord(issue.waiting.kind) : stateWords(issue)}</strong>
          {issue.promoted && <span class="issue-promoted-mark" data-promoted>· Promoted</span>}
          {issue.children.length > 0 && <span>· Roll-up</span>}
          {issue.closable && <span>· Closable</span>}
          {issue.noSplit && <span>· No split</span>}
        </div>
        {issue.approvalWarnings && issue.approvalWarnings.length > 0 && <ul class="issue-label-warnings" aria-label="Label warnings" data-approval-warnings>{issue.approvalWarnings.map((warning) => <li key={warning} class="issue-label-warning" role="alert">Warning: {warning}</li>)}</ul>}
        {canManage && issue.retryable && <form class="retry-form" data-retry-form data-retry-url={`/api/issues/${encodeURIComponent(issue.id)}/retry`}>
          {issue.retryTargetStage && <p>Retry will return this item to {issue.retryTargetStage}.</p>}
          <label for={`${id}-retry-note`}>Optional note for the next attempt</label>
          <textarea id={`${id}-retry-note`} name="note" rows={2} maxLength={4000} placeholder="Add feedback for the next attempt…" />
          <button type="submit" class="action-button action-button--secondary" data-retry-submit>Retry</button>
          <span role="status" aria-live="polite" data-retry-status />
        </form>}
        {canManage && issue.pausable && <form class="retry-form" data-pause-form data-pause-url={`/api/issues/${encodeURIComponent(issue.id)}/pause`}>
          <button type="submit" class="action-button action-button--secondary" data-pause-submit>Pause</button>
          <span role="status" aria-live="polite" data-pause-status />
        </form>}
        {canManage && issue.promotable && !issue.promoted && <form class="retry-form" data-promote-form data-promote-url={`/api/issues/${encodeURIComponent(issue.id)}/promote`}>
          <button type="submit" class="action-button action-button--secondary" data-promote-submit>Promote</button>
          <span role="status" aria-live="polite" data-promote-status />
        </form>}
        {canManage && issue.promoted && <form class="retry-form" data-unpromote-form data-unpromote-url={`/api/issues/${encodeURIComponent(issue.id)}/unpromote`}>
          <button type="submit" class="action-button action-button--secondary" data-unpromote-submit>Undo promotion</button>
          <span role="status" aria-live="polite" data-unpromote-status />
        </form>}
        {canManage && issue.resumable && <form class="retry-form" data-resume-form data-resume-url={`/api/issues/${encodeURIComponent(issue.id)}/resume`}>
          <button type="submit" class="action-button action-button--secondary" data-resume-submit>Resume</button>
          <span role="status" aria-live="polite" data-resume-status />
        </form>}
        {canManage && issue.resumableRollup && <form class="retry-form" data-resume-rollup-form data-resume-rollup-url={`/api/issues/${encodeURIComponent(issue.id)}/resume-waiting`}>
          <button type="submit" class="action-button action-button--secondary" data-resume-rollup-submit>Resume waiting for children</button>
          <span role="status" aria-live="polite" data-resume-rollup-status />
        </form>}
        {issue.waiting && <WaitingLine issue={issue} className="waiting-detail" />}
        {stopped && <BlockingReasonSection issue={issue} id={id} canManage={canManage} />}
        {facts.length > 0 && <ItemFactsSection facts={facts} />}
        <Relationships issue={issue} />
        <IndicatorDetails issue={issue} />
        {hasGates && issue.manualGates && <ManualGatesSection issue={issue} gates={issue.manualGates} canManage={canManage} />}
        <TodoChecklist issue={issue} />
        {!rollup && <CriteriaSection issue={issue} casesFor={casesFor} approvedCriteria={approvedCriteria} />}
        {constraintCount > 0 && <ConstraintsSection groups={constraintGroups} count={constraintCount} />}
        {strayCases.length > 0 && <TestPlanFallback cases={strayCases} />}
        {hasFields && (
          <SummarySection name="issue-fields" class="source-labels issue-metadata" title="Issue type and fields" meta={plural((issue.issueType ? 1 : 0) + issue.issueFields.length, "field")}>
            <div>
              {issue.issueType && <span class="source-label" data-issue-type>Type: {issue.issueType}</span>}
              {issue.issueFields.map((field) => <span class="source-label" key={field.name}>{field.name}: {field.value}</span>)}
            </div>
          </SummarySection>
        )}
        {issue.labels.length > 0 && (
          <SummarySection name="source-labels" class="source-labels" title="Source labels" meta={plural(issue.labels.length, "label")}>
            <div>{issue.labels.map((label) => <span class="source-label" key={label}>{label}</span>)}</div>
          </SummarySection>
        )}
        </SectionScope.Provider>
      </section>
      <section
        id={conversationId}
        role="tabpanel"
        aria-labelledby={`${conversationId}-tab`}
        data-detail-panel="conversation"
        hidden={hiddenUnless("conversation")}
      >
        {live?.conversation}
        <form class="conversation-compose" data-conversation-form>
          <label for={`${conversationId}-message`}>Message to the current or next agent</label>
          <textarea id={`${conversationId}-message`} name="message" rows={3} maxLength={4000} required placeholder="Add context or steer the work…" />
          <div class="conversation-compose-actions">
            <span>Shared with the next run.</span>
            <button type="submit" class="action-button action-button--secondary">Send</button>
          </div>
        </form>
      </section>
      <section
        id={journeyId}
        role="tabpanel"
        aria-labelledby={`${journeyId}-tab`}
        data-detail-panel="journey"
        hidden={hiddenUnless("journey")}
      >
        {live?.journey}
      </section>
      <section
        id={activityId}
        role="tabpanel"
        aria-labelledby={`${activityId}-tab`}
        data-detail-panel="activity"
        hidden={hiddenUnless("activity")}
      >
        {live?.activity}
      </section>
      {(issue.blocked || issue.stopExplanation) && issue.reason && (
        <dialog class="full-result" id={`${id}-full-result`} aria-labelledby={`${id}-full-result-title`}>
          <header>
            <h3 id={`${id}-full-result-title`}>Full result · #{issue.number}</h3>
            <form method="dialog"><button class="dialog-close" aria-label="Close full result">×</button></form>
          </header>
          <pre class="full-result-text">{issue.reason}</pre>
        </dialog>
      )}
    </dialog>
  );
}

function RelativeTime({ value }: { value: string }) {
  return <time dateTime={value} data-relative-time title={value} aria-label={value} tabIndex={0}>recently</time>;
}

function WaitingLine({ issue, className }: { issue: IssueCardViewModel; className?: string }) {
  const waiting = issue.waiting;
  if (!waiting) return null;
  return (
    <p class={waiting.missing === undefined ? className : `${className} worker-wait`}>
      <span>{waiting.reason}</span> · for <RelativeTime value={waiting.since} />
      {waiting.nextCheckAt && <> · next check <LocalClock value={waiting.nextCheckAt} /></>}
      {waiting.deadline && <> · gives up <LocalClock value={waiting.deadline} /></>}
    </p>
  );
}

function waitingStateWord(kind: "waiting" | "queued"): string {
  return kind === "queued" ? "Queued" : "Waiting";
}

/** How far an item's work is: its todos while they are open, else its criteria with linked tests. */
interface CardProgress {
  percent: number;
  /** What was done, as a count: "3 of 6 todos finished". */
  counts: string;
  /** The todo in progress, or null. */
  current: string | null;
  label: string;
}

function cardProgress(issue: IssueCardViewModel): CardProgress | null {
  const todos = issue.todos;
  // Todo progress shows while work is open, and at 100% while the item is being worked; a closed-out list stays in the item's details.
  if (todos && (todos.current || (issue.working && todos.skipped === 0))) {
    const counts = `${todos.finished} of ${todos.total} todos finished`;
    return { percent: todos.percent, counts, current: todos.current, label: `${counts} · ${todos.percent}%${todos.current ? ` · Now: ${todos.current}` : ""}` };
  }
  if (!todos && issue.evidence) {
    const evidence = issue.evidence;
    const counts = `${evidence.linked} of ${evidence.total} criteria with linked tests`;
    return { percent: evidence.percent, counts, current: null, label: `${counts} · ${evidence.percent}%` };
  }
  return null;
}

/** The card's progress as a fill behind it and a bar along its bottom edge; the numbers are in its hover card and the item's details. */
function TodoProgress({ progress }: { progress: CardProgress }) {
  return <span class="issue-progress" role="img" aria-label={`Progress: ${progress.label}`} />;
}

/** Why the card is where it is, in a line: what it waits for, or what stopped it. */
function cardWhy(issue: IssueCardViewModel): string | null {
  if (issue.waiting) return issue.waiting.reason;
  return boardState(issue) === "attention" ? issue.reason ?? issue.activity : null;
}

/**
 * The card's hover card: kept hidden in the card and shown, filled again after every redraw, by the
 * browser application, so it stays open while the item's progress changes under it.
 */
function CardTip({ issue, progress, stageLabel, agent }: { issue: IssueCardViewModel; progress: CardProgress | null; stageLabel: string | null; agent: string | null }) {
  const why = cardWhy(issue);
  return (
    <div class={`card-tip card-tip--${boardState(issue)}`} data-card-tip hidden>
      <p class="card-tip-head">
        <span class={`andon andon--${issueSignal(issue)}`} aria-hidden="true" />
        <span class="card-tip-state">{issue.waiting ? waitingStateWord(issue.waiting.kind) : stateWords(issue)}</span>
        {stageLabel && <span class="card-tip-stage">{stageLabel}</span>}
        {issue.stateChangedAt && <RelativeTime value={issue.stateChangedAt} />}
      </p>
      <p class="card-tip-title">#{issue.number} {issue.title}</p>
      {why && <p class="card-tip-why">{why}</p>}
      {progress && (
        <div class="card-tip-progress" style={`--progress:${progress.percent}%`}>
          <p><strong>{progress.percent}%</strong><span>{progress.counts}</span></p>
          <span class="card-tip-bar" />
          {progress.current && <p class="card-tip-now"><span>Now</span>{progress.current}</p>}
        </div>
      )}
      {(agent || issue.machine || issue.duration || issue.cost) && (
        <dl class="card-tip-facts">
          {agent && <div><dt>Agent</dt><dd>{agent}</dd></div>}
          {issue.machine && <div><dt>Runs on</dt><dd>{issue.machine}</dd></div>}
          {issue.duration && <div><dt>Time</dt><dd>{issue.duration}</dd></div>}
          {issue.cost && <div><dt>Usage</dt><dd>{issue.cost}</dd></div>}
        </dl>
      )}
      <p class="card-tip-hint">Click for details and actions</p>
    </div>
  );
}

function ManualGatesSection({ issue, gates, canManage }: { issue: IssueCardViewModel; gates: NonNullable<IssueCardViewModel["manualGates"]>; canManage: boolean }) {
  const waiting = gates.filter((gate) => gate.waiting).length;
  return (
    <SummarySection name="manual-gates" class="criteria" title="Manual gate approvals" meta={`${waiting} waiting`} open={waiting > 0}>
      <ul class="criteria-list">{gates.map((gate) => (
        <li key={`${gate.stageId}:${gate.kind}:${gate.gateId ?? "board"}`}>
          <strong>{gate.kind === "board" ? gate.stageId : gate.kind === "entry" ? `${gate.stageId} · Entry approval` : gate.kind === "follow-up" ? `${gate.stageId} · Follow-ups` : `${gate.stageId} · ${gate.gateId}`}</strong>{" "}
          <span>{gate.kind === "board" ? (gate.required ? "Board approval required" : "No board approval required") : gate.kind === "entry" ? "Configured entry approval" : gate.kind === "follow-up" ? "Follow-up acknowledgement required" : "Configured manual requirement"}</span>
          {gate.waiting && <p>{gate.kind === "board" ? "Waiting for board approval" : gate.kind === "entry" ? "Waiting for configured entry approval." : gate.kind === "follow-up" ? "Waiting for follow-up acknowledgement." : `Waiting for configured manual gate \"${gate.gateId}\".`}</p>}
          {gate.kind === "follow-up" && gate.notes?.map((note) => <p key={note}>{note}</p>)}
          {gate.approvedBy && <p>Approved by {gate.approvedBy}{gate.approvedAt ? ` at ${new Date(gate.approvedAt).toLocaleString()}` : ""}.</p>}
          {canManage && <div class="manual-gate-actions">
            {gate.kind === "board" && <form method="post" action="/manual-gates/requirement" data-manual-gate-form>
              <input type="hidden" name="csrf" value={issue.csrfToken ?? ""} />
              <input type="hidden" name="issueId" value={issue.id} />
              <input type="hidden" name="stageId" value={gate.stageId} />
              <input type="hidden" name="required" value={gate.required ? "false" : "true"} />
              <button type="submit" class="manual-gate-switch" role="switch" aria-checked={gate.required ? "true" : "false"}><span class="switch-track" aria-hidden="true"><span class="switch-knob" /></span><span>Require board approval before leaving {gate.stageId}</span></button>
            </form>}
            {gate.waiting && <form method="post" action="/manual-gates/approve" data-manual-gate-form>
              <input type="hidden" name="csrf" value={issue.csrfToken ?? ""} />
              <input type="hidden" name="issueId" value={issue.id} />
              <input type="hidden" name="stageId" value={gate.stageId} />
              {gate.gateId !== null && <input type="hidden" name="gateId" value={gate.gateId} />}
              {gate.headSha !== undefined && <input type="hidden" name="headSha" value={gate.headSha} />}
              <button type="submit" class="manual-gate-approve action-button action-button--secondary">{gate.kind === "follow-up" ? "Done" : "Approve"}</button>
            </form>}
            <p class="manual-gate-status" role="status" data-manual-gate-status />
          </div>}
        </li>
      ))}</ul>
    </SummarySection>
  );
}

function ApprovalBadge({ issue }: { issue: IssueCardViewModel }) {
  return issue.approval ? <> · <span class="approval-badge">Approval needed</span></> : null;
}

function ApprovalBanner({ issue, id, canManage }: { issue: IssueCardViewModel; id: string; canManage: boolean }) {
  if (!issue.approval) return null;
  return (
    <section class="approval-banner" aria-labelledby={`${id}-approval-title`} data-approval-banner>
      <h3 id={`${id}-approval-title`}>Approval needed</h3>
      <ApprovalBody issue={issue} approval={issue.approval} canManage={canManage} csrfToken={issue.csrfToken ?? ""} />
    </section>
  );
}

/** Why a person must approve, the matched files, the change request, and the Approve button (or who may press it). */
function ApprovalBody({ issue, approval, canManage, csrfToken }: { issue: IssueCardViewModel; approval: NonNullable<IssueCardViewModel["approval"]>; canManage: boolean; csrfToken: string }) {
  return (
    <Fragment>
      <span class="approval-reason" data-approval-reason>{approval.reason}</span>
      {approval.paths.length > 0 && <ul class="approval-paths" aria-label="Protected files changed">{approval.paths.map((path) => <li key={path}><code>{path}</code></li>)}</ul>}
      {approval.changeUrl && <span class="approval-change"><a href={approval.changeUrl} target="_blank" rel="noopener noreferrer">Open the change request ↗</a></span>}
      {canManage
        ? <div class="manual-gate-actions approval-actions">
          <form method="post" action="/manual-gates/approve" data-manual-gate-form>
            <input type="hidden" name="csrf" value={csrfToken} />
            <input type="hidden" name="issueId" value={issue.id} />
            <input type="hidden" name="stageId" value={approval.stageId} />
            {approval.gateId !== null && <input type="hidden" name="gateId" value={approval.gateId} />}
            {approval.headSha !== undefined && <input type="hidden" name="headSha" value={approval.headSha} />}
            <button type="submit" class="approval-approve action-button action-button--primary">Approve</button>
          </form>
          <p class="manual-gate-status" role="status" data-manual-gate-status />
        </div>
        : <span class="approval-notice">A superuser must approve this item.</span>}
    </Fragment>
  );
}

function BlockingReasonSection({ issue, id, canManage }: { issue: IssueCardViewModel; id: string; canManage: boolean }) {
  return (
    <SummarySection name="blocking-reason" class="blocked-summary" title="Blocking reason" meta={blockingHeadline(issue)} open>
      {issue.stopExplanation && <StopExplanation issue={issue} explanation={issue.stopExplanation} canManage={canManage} />}
      {issue.reason
        ? <Fragment>
          {!issue.stopExplanation && <p class="blocked-summary-text">{issue.stopHeadline ?? reasonSummary(issue.reason)}</p>}
          <button type="button" class="action-button action-button--secondary" data-full-result-open={`${id}-full-result`} aria-haspopup="dialog">View full result</button>
        </Fragment>
        : <p class="blocked-summary-text">Conveyor received a stopped state, but no reason was recorded. Add the concrete blocker and required action in Conversation before resuming this item.</p>}
      {issue.stoppedRollup && <p>Children can keep running while this parent waits.</p>}
    </SummarySection>
  );
}

function ItemFactsSection({ facts }: { facts: { label: string; value: string }[] }) {
  return (
    <SummarySection name="item-facts" class="details-facts-section" title="Item facts" meta={facts.map((fact) => fact.label).join(", ")} open>
      <dl class="details-facts">
        {facts.map((fact) => <Fragment key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></Fragment>)}
      </dl>
    </SummarySection>
  );
}

/** A criterion needs attention when it lacks reviewer approval, or (unless manual) a linked test. A planned case is not a linked test. */
function needsAttention(criterion: IssueCriterionViewModel): boolean {
  return !criterion.approved || (!criterion.manual && criterion.tests.length === 0);
}

/** The filter is view state of this open panel: it starts off, and a live redraw keeps the component, so it keeps the choice. */
function CriteriaSection({ issue, casesFor, approvedCriteria }: { issue: IssueCardViewModel; casesFor: (criterionId: string) => readonly { id: string; kind: string; proves: string }[]; approvedCriteria: number }) {
  const [filtered, setFiltered] = useState(false);
  const criteria = issue.acceptanceCriteria;
  const attention = criteria.filter(needsAttention).length;
  const shown = filtered ? criteria.filter(needsAttention) : criteria;
  return (
    <SummarySection name="acceptance-criteria" class="criteria" title="Acceptance criteria" meta={`${approvedCriteria} of ${criteria.length} approved`}>
      <p class="criterion-guidance">Marker key: the first check is an implementer-linked test; the second is reviewer approval.</p>
      {criteria.length > 0 && <div class="criteria-filter">
        <button type="button" class="action-button action-button--secondary criteria-filter-button" aria-pressed={filtered ? "true" : "false"} onClick={() => setFiltered(!filtered)}>Needs attention ({attention})</button>
        {attention === 0 && <p class="criteria-none" role="status">No criteria need attention</p>}
      </div>}
      {criteria.length > 0
        ? <ul class="criteria-list criterion-list">{shown.map((criterion) => <CriterionRow key={criterion.id} criterion={criterion} cases={casesFor(criterion.id)} />)}</ul>
        : <p class="details-empty">No acceptance criteria recorded.</p>}
    </SummarySection>
  );
}

function CriterionRow({ criterion, cases }: { criterion: IssueCriterionViewModel; cases: readonly { id: string; kind: string; proves: string }[] }) {
  const state = criterionState(criterion);
  const approvedWithoutTests = !criterion.manual && criterion.approved && criterion.tests.length === 0;
  return (
    <li key={criterion.id}>
      <details class="criterion-evidence" data-criterion-id={criterion.id}>
        <summary class="criterion-summary">
          <span class={`criterion-state ${state.className}`} aria-label={state.label}>
            <span aria-hidden="true">{state.mark}</span> {state.label}
          </span>
          <span class="criterion-text">{criterion.text}</span>
          <span class="criterion-evidence-summary">
            <span class="criterion-test-count">{criterion.tests.length} linked test{criterion.tests.length === 1 ? "" : "s"}</span>
            {approvedWithoutTests && <span class="criterion-no-tests">No test linked</span>}
          </span>
        </summary>
        {criterion.baseSatisfiedReason && <p class="criterion-base-satisfied">Already satisfied on base: {criterion.baseSatisfiedReason}</p>}
        {criterion.manual
          ? <p class="criterion-empty">manual</p>
          : criterion.tests.length === 0
          ? <p class="criterion-empty">no tests linked</p>
          : <ul class="criterion-tests">{criterion.tests.map((test, index) => {
            const sourceUrl = safeUrl(test.sourceUrl);
            const location = `${test.file}${test.line === null ? "" : `:${test.line}`}`;
            return <li class="criterion-test" key={`${test.name}:${test.file}:${index}`}>
              <strong>{test.name}</strong>
              {sourceUrl ? <a class="criterion-test-location" href={sourceUrl}>{location}</a> : <span class="criterion-test-location">{location}</span>}
              {test.description && <span class="criterion-test-description">{test.description}</span>}
            </li>;
          })}</ul>}
        <TestCases cases={cases} />
      </details>
    </li>
  );
}

function ConstraintsSection({ groups, count }: { groups: { label: string; items: readonly string[] }[]; count: number }) {
  return (
    <SummarySection name="constraints" class="criteria test-plan-constraints" title="Constraints" meta={plural(count, "constraint")}>
      {groups.map((group) => (
        <div key={group.label}><strong>{group.label}</strong><ul class="criteria-list">{group.items.map((item, index) => <li key={index}>{item}</li>)}</ul></div>
      ))}
    </SummarySection>
  );
}

function TestPlanFallback({ cases }: { cases: readonly (IssueTestPlanViewModel["cases"][number])[] }) {
  const groups = [...new Set(cases.map((testCase) => testCase.criterionId))].map((criterionId) => ({ id: criterionId, cases: cases.filter((testCase) => testCase.criterionId === criterionId) }));
  return (
    <SummarySection name="test-plan" class="criteria test-plan" title="Test plan" meta={plural(cases.length, "case")}>
      {groups.map((group) => (
        <div class="test-plan-criterion" key={group.id} data-test-plan-criterion={group.id}>
          <h4>{group.id}</h4>
          <TestCases cases={group.cases} />
        </div>
      ))}
    </SummarySection>
  );
}

function TestCases({ cases }: { cases: readonly { id: string; kind: string; proves: string }[] }) {
  if (cases.length === 0) return null;
  return (
    <ul class="criteria-list test-cases">{cases.map((testCase) => (
      <li key={testCase.id} data-test-case={testCase.id}>
        <strong>{testCase.id}</strong> <span class="source-label">{testCase.kind}</span> <span>{testCase.proves}</span>
      </li>
    ))}</ul>
  );
}

function blockingHeadline(issue: IssueCardViewModel): string {
  return issue.stopExplanation?.whatHappened ?? issue.stopHeadline ?? (issue.reason ? reasonSummary(issue.reason) : "No reason recorded");
}

function TodoChecklist({ issue }: { issue: IssueCardViewModel }) {
  const todos = issue.todos;
  if (!todos) return null;
  const marks = { done: "Done", in_progress: "In progress", pending: "Pending", skipped: "Skipped" } as const;
  return (
    <SummarySection name="todos" class="todos" title="Todos" meta={`${todos.items.filter((item) => item.status === "done").length} of ${todos.total} done${todos.skipped > 0 ? `, ${todos.skipped} skipped` : ""} · ${todos.percent}%`}>
      <ol class="todo-list">
        {todos.items.map((item) => (
          <li class={`todo todo--${item.status}`} key={item.id}>
            <span class="todo-mark" aria-label={marks[item.status]} />
            <span class="todo-text">{item.status === "skipped" && <span class="todo-skipped-label">Skipped · </span>}{item.text}</span>
            {item.note && <span class="todo-note">{item.note}</span>}
          </li>
        ))}
      </ol>
    </SummarySection>
  );
}

function stateWords(issue: IssueCardViewModel): string {
  if (issue.working) return "Working";
  const words: Record<string, string> = {
    active: "Queued",
    blocked: "Blocked",
    closed: "Closed",
    completed: "Done",
    done: "Done",
    error: "Stopped",
    inconsistent: "Label problems",
    "in-progress": "Working",
    in_progress: "Working",
    "needs-input": "Needs input",
    "needs-intervention": "Needs intervention",
    paused: "Waiting",
  };
  return words[issue.state] ?? issue.state.replaceAll(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

/**
 * `stageLabel`: the card's station, shown on phones where a family row lists its cards in one column.
 * `thread`: the card is outside its family's row, so it links to its parent.
 */
function boardSearchText(issue: IssueCardViewModel, actors: readonly StageActorViewModel[] = []): string {
  return [issue.title, issue.number, `#${issue.number}`, issue.repository, ...issue.labels,
    issue.issueType ?? "", ...issue.issueFields.flatMap((field) => [field.name, field.value]),
    ...(issue.searchActors ?? actors).map((actor) => actor.name)].join(" ").toLocaleLowerCase();
}

/** The board's three states: an agent works on it, it waits for something healthy, or it needs attention. */
export type BoardState = "working" | "waiting" | "attention";

/** A question, an approval or follow-ups wait for a person: a healthy wait, not a stop. */
function waitsForPerson(issue: IssueCardViewModel): boolean {
  return issue.state === "needs-input" || Boolean(issue.approval) || Boolean(issue.manualGates?.some((gate) => gate.kind === "follow-up" && gate.waiting));
}

/** Needs attention only when it stopped and nothing Conveyor does will move it on; everything else that is not worked on waits. */
export function boardState(issue: IssueCardViewModel): BoardState {
  if (issue.needsAttention && !waitsForPerson(issue)) return "attention";
  if (issue.working) return "working";
  return "waiting";
}

const BOARD_SIGNALS = { working: "run", waiting: "wait", attention: "stop" } as const;

/** Where a card sits in its stage column: blocked first, then waiting for a person, worked on, other waits, and paused last. */
function boardRank(issue: IssueCardViewModel): number {
  if (issue.paused) return 4;
  if (waitsForPerson(issue)) return 1;
  const state = boardState(issue);
  return state === "attention" ? 0 : state === "working" ? 2 : 3;
}

/** A stage column's cards in board order; within a group they keep the order they came in. Backlog and Done keep their own. */
function inBoardOrder(station: Station, issues: readonly IssueCardViewModel[]): readonly IssueCardViewModel[] {
  return station.kind === "stage" ? [...issues].sort((left, right) => boardRank(left) - boardRank(right)) : issues;
}

function boardFilterState(issue: IssueCardViewModel): BoardState {
  return boardState(issue);
}

function IssueCard({ issue, actors = [], stageLabel = null, thread = false }: { issue: IssueCardViewModel; actors?: StageColumnViewModel["actors"]; stageLabel?: string | null; thread?: boolean }) {
  const dialogId = `issue-${issue.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-${issue.number}`;
  const rollup = issue.children.length > 0;
  const glowClass = cardGlow(issue);
  const progress = cardProgress(issue);
  const statusContext = issue.waiting
    ? null
    : issue.working && actors[0]
    ? actors[0].name
    : (issue.tone === "danger" || issue.tone === "warning")
      ? issue.reason ?? issue.activity
      : null;
  const search = boardSearchText(issue, actors);
  const filterState = boardFilterState(issue);
  return (
    <article
      class={`issue issue--${issue.tone}${issue.working ? " issue--working" : ""}${glowClass}${rollup ? " issue--rollup" : ""}${issue.paused ? " issue--paused" : ""}${issue.promoted ? " issue--promoted" : ""}${progress ? " issue--progress" : ""} repo-color-${issue.repositoryColor}`}
      style={progress ? `--progress:${progress.percent}%` : undefined}
      data-issue-id={issue.id}
      data-dialog-open={dialogId}
      data-number={issue.number}
      data-state-word={issue.waiting ? waitingStateWord(issue.waiting.kind) : stateWords(issue)}
      data-waits={idList(issue.dependencies)}
      data-filter-card
      data-board-search={search}
      data-board-repository={issue.repository}
      data-board-state={filterState}
    >
      <p class="issue-kicker"><RepositoryBadge repository={issue.repository} /><span class="issue-number">#{issue.number}</span>{issue.repositoryPaused && <span class="repository-pause-badge">Repository paused</span>}{issue.paused && <span class="repository-pause-badge issue-paused-badge">Paused</span>}{issue.promoted && <span class="repository-pause-badge issue-promoted-badge">Promoted</span>}{boardState(issue) === "attention" && <span class="issue-blocked-badge">Blocked</span>}{stageLabel && <span class="issue-stage">{stageLabel}</span>}</p>
      {thread && <FamilyThread issue={issue} />}
      <h3 class="issue-title"><button type="button" class="card-open" aria-haspopup="dialog">{issue.title}</button></h3>
      <p class="issue-status">
        <span class={`andon andon--${issueSignal(issue)}`} aria-hidden="true" />
        <strong>{issue.waiting ? waitingStateWord(issue.waiting.kind) : stateWords(issue)}</strong><ApprovalBadge issue={issue} />
        {statusContext && <> · <span class="issue-status-context" title={statusContext}>{statusContext}</span></>}
        {!issue.waiting && issue.stateChangedAt && <> · <RelativeTime value={issue.stateChangedAt} /></>}
        {issue.noSplit && <> · <span>No split</span></>}
      </p>
      {issue.machine && <p class="issue-machine" title={issue.machine}>Runs on <strong>{issue.machine}</strong></p>}
      {issue.waiting && <WaitingLine issue={issue} className="issue-waiting" />}
      <RelationshipSummary issue={issue} />
      <IndicatorChips issue={issue} />
      {rollup && <p class="rollup-summary">{partsSummary(issue)}</p>}
      {progress && <TodoProgress progress={progress} />}
      <CardTip issue={issue} progress={progress} stageLabel={stageLabel} agent={issue.working ? actors[0]?.name ?? null : null} />
    </article>
  );
}

function pageHref(view: DashboardView, column: string, page: number): string {
  return `${viewHref(view)}?${new URLSearchParams({ column, page: String(page) })}`;
}

function Pagination({ column, view }: { column: StageColumnViewModel; view: DashboardView }) {
  if (column.totalPages <= 1) return null;
  return (
    <nav class="pagination" aria-label={`${column.name} pages`}>
      {column.page > 1
        ? <a href={pageHref(view, column.id, column.page - 1)} rel="prev">Previous</a>
        : <span aria-disabled="true">Previous</span>}
      <span>Page {column.page} of {column.totalPages}</span>
      {column.page < column.totalPages
        ? <a href={pageHref(view, column.id, column.page + 1)} rel="next">Next</a>
        : <span aria-disabled="true">Next</span>}
    </nav>
  );
}

interface Station {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  count: number;
  actors: StageColumnViewModel["actors"];
  cost: string | null;
  issues: readonly IssueCardViewModel[];
  column: StageColumnViewModel | null;
  kind: "backlog" | "stage" | "done";
}

/** The emoji of a stage with none configured, by its usual id; any other stage shows none. */
// Backlog and Done are Conveyor's own columns around the pipeline. A stage's icon comes only from
// its configuration: Conveyor knows no stage by name.
const BACKLOG_ICON = "📥";
const DONE_ICON = "🏁";

function boardStations(model: DashboardViewModel): Station[] {
  return [
    { id: "backlog", name: "Backlog", icon: BACKLOG_ICON, description: "Enrolled items waiting for their first stage, in the order they will start.", count: model.backlog.length, actors: [], cost: null, issues: model.backlog, column: null, kind: "backlog" },
    ...model.stages.map((column): Station => ({ id: column.id, name: column.name, icon: column.icon ?? null, description: column.description ?? null, count: column.totalIssues, actors: column.actors, cost: column.cost, issues: column.issues, column, kind: "stage" })),
    { id: "done", name: "Done", icon: DONE_ICON, description: "Delivered and closed items, the most recent first.", count: model.done.totalIssues, actors: [], cost: null, issues: model.done.issues, column: model.done, kind: "done" },
  ];
}

const infoIcon = <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.5" /><path d="M8 7.2v4" /><path d="M8 4.8v.01" /></svg>;

function stationSlug(station: Station): string {
  return station.id.replace(/[^a-zA-Z0-9_-]/g, "-");
}

type StateCounts = Record<BoardState, number>;

function stateCount(state: BoardState, count: number): string {
  if (state !== "attention") return `${count} ${state}`;
  return `${count} ${count === 1 ? "needs attention" : "need attention"}`;
}

const inboxIcon = <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13h5l1.5 3h5L16 13h5" /><path d="M5.5 5h13L21 13v6H3v-6z" /></svg>;
const flagIcon = <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4" /><path d="M5 4h11l-2 4 2 4H5" /></svg>;
const STATION_ICONS: Record<Station["kind"], preact.JSX.Element | null> = { backlog: inboxIcon, stage: null, done: flagIcon };

/** What the line's hover card says about one item: who works on it, what it waits for, or why it stopped. */
function lineItemContext(issue: IssueCardViewModel, state: BoardState, actors: readonly StageActorViewModel[]): string | null {
  if (state === "working") return actors[0]?.name ?? null;
  if (state === "attention") return issue.stopHeadline ?? issue.reason;
  if (issue.state === "needs-input") return "Question for you";
  if (issue.approval) return "Approval for you";
  return issue.waiting?.reason ?? (issue.paused ? "Paused" : null);
}

function stationCounts(station: Station): StateCounts {
  const counts: StateCounts = { working: 0, waiting: 0, attention: 0 };
  if (station.kind !== "done") for (const issue of station.issues) counts[boardState(issue)] += 1;
  return counts;
}

/** A station's dot: red when items need attention, green while an agent works, plain when items only wait. */
function stationTone(station: Station, counts: StateCounts): string {
  if (counts.attention > 0) return "attention";
  if (counts.working > 0) return "working";
  return station.count > 0 ? "waiting" : "empty";
}

/** The hover card of a station: its counts by state, its team and its first items. */
function LineTip({ station, counts, chosen, id }: { station: Station; counts: StateCounts; chosen: boolean; id: string }) {
  const done = station.kind === "done";
  const summary = done ? "Finished items" : (Object.keys(counts) as BoardState[]).filter((state) => counts[state] > 0).map((state) => stateCount(state, counts[state])).join(" · ");
  const listed = station.issues.slice(0, 6);
  return (
    <div class="line-tip" id={id}>
      <p class="line-tip-head"><strong>{station.name}</strong> {station.count} {station.count === 1 ? "item" : "items"}</p>
      {summary && <p class="line-tip-summary">{summary}</p>}
      {station.actors.length > 0 && <p class="line-tip-team">{station.actors.map((actor) => actor.name).join(", ")}</p>}
      {listed.length > 0 && <ul class="line-tip-items">{listed.map((issue) => {
        const state = boardState(issue);
        const context = done ? null : lineItemContext(issue, state, station.actors);
        return (
          <li key={issue.id}>
            <a href={issueHref(issue.repository, issue.number)}>
              <span class={`andon andon--${done ? "run" : BOARD_SIGNALS[state]}`} />
              <span class="line-tip-title"><b>#{issue.number}</b> {issue.title}</span>
              {context && <small>{context}</small>}
            </a>
          </li>
        );
      })}</ul>}
      {station.count > listed.length && !chosen && <button type="button" class="line-tip-more" data-line-stage={station.id}>Show all {station.count} in {station.name}</button>}
      {station.count > listed.length && chosen && <p class="line-tip-more">{station.count - listed.length} more on the board</p>}
      <p class="line-tip-hint">{chosen ? "Click the station to show every station" : `Click the station to show only ${station.name}`}</p>
    </div>
  );
}

/** One station on the line; `feedsWork` when the next station has an agent at work, so the gap into it moves. */
function LineStation({ station, counts, chosen, feedsWork }: { station: Station; counts: StateCounts; chosen: boolean; feedsWork: boolean }) {
  const tipId = `line-tip-${stationSlug(station)}`;
  const classes = ["line-station", `line-station--${stationTone(station, counts)}`, `line-station--${station.kind}`];
  // The station before a working one draws the gap into it, so that gap moves.
  if (feedsWork) classes.push("line-station--belt-out");
  if (counts.working > 0) classes.push("line-station--pulse");
  return (
    <li class={classes.join(" ")} data-line-station={station.id}>
      <button type="button" class="line-station-button" data-line-stage={station.id} aria-pressed={chosen ? "true" : "false"} aria-describedby={tipId}>
        <span class="line-station-name">{station.name}</span>
        <span class="line-rail" aria-hidden="true"><span class="line-node">
          {STATION_ICONS[station.kind]}
          {counts.attention > 0 && <span class="line-alert">{counts.attention}</span>}
        </span></span>
        <strong class="line-station-count" data-board-line-count={station.id} data-board-total={station.count}>{station.count}</strong>
      </button>
      <LineTip station={station} counts={counts} chosen={chosen} id={tipId} />
    </li>
  );
}

/**
 * The pipeline at a glance: Backlog, every stage and Done, each with how many items stand there. A station's
 * dot says its state (red with a count when items need attention, beating while an agent works); hovering it
 * lists its items, and choosing it shows that station alone on the board.
 */
function Line({ model }: { model: DashboardViewModel }) {
  const stations = boardStations(model);
  const chosen = model.boardFilters?.stage ?? null;
  const tallies = stations.map(stationCounts);
  return (
    <nav class="line" aria-labelledby="line-heading">
      <h2 id="line-heading">
        <button type="button" class="line-toggle" data-line-toggle aria-expanded="true" aria-controls="line-stations">
          The line
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
        </button>
      </h2>
      <div class="line-body">
      <ol id="line-stations">
        {stations.map((station, index) => (
          <LineStation key={station.id} station={station} counts={tallies[index]!} chosen={chosen === station.id} feedsWork={(tallies[index + 1]?.working ?? 0) > 0} />
        ))}
      </ol>
      </div>
    </nav>
  );
}

/** Opens the stage's information dialog; usable from its heading and, on a phone, from its label in a row. */
function StationInfoButton({ station }: { station: Station }) {
  return <button type="button" class="stage-info card-open" data-dialog-open={`stage-info-${stationSlug(station)}`} aria-haspopup="dialog" aria-label={`About ${station.name}`}>{infoIcon}</button>;
}

/** A stage's heading on the board: its name, an information button and its count. */
function StationHeading({ station }: { station: Station }) {
  const headingId = `stage-${stationSlug(station)}`;
  return (
    <section class={`stage${station.kind === "stage" ? "" : ` stage--${station.kind}`}`} id={stationId(station.id)} data-board-filter-station={station.id} aria-labelledby={headingId} data-dialog-open={`stage-info-${stationSlug(station)}`}>
      <header class="stage-heading">
        {station.icon && <span class="stage-emoji" aria-hidden="true">{station.icon}</span>}
        <h2 id={headingId}>{station.name}</h2>
        {station.actors.length > 0 && <span class="stage-head-actors" aria-label={`${station.actors.map((actor) => actor.name).join(", ")} work in ${station.name}`}>{station.actors.slice(0, 2).map((actor) => <AgentAvatar name={actor.name} script={actor.type === "script"} key={`${actor.type}:${actor.name}`} />)}</span>}
        <StationInfoButton station={station} />
        <span class="count" data-board-station-count={station.id} data-board-total={station.count} aria-label={`${station.count} issues`}>{station.count}</span>
      </header>
    </section>
  );
}

/** What a stage is for, who works there and what it has used. */
function StationDialog({ station }: { station: Station }) {
  const dialogId = `stage-info-${stationSlug(station)}`;
  return (
    <dialog class="stage-dialog" id={dialogId} aria-labelledby={`${dialogId}-title`}>
      <header class="stage-dialog-header">
        <h2 id={`${dialogId}-title`}>{station.icon && <span class="stage-emoji" aria-hidden="true">{station.icon} </span>}{station.name}</h2>
        <form method="dialog"><button type="submit" class="stage-dialog-close" aria-label="Close">×</button></form>
      </header>
      {station.description && <p class="stage-dialog-description">{station.description}</p>}
      <p class="stage-dialog-count"><strong>{station.count}</strong> {station.count === 1 ? "item" : "items"}</p>
      {station.actors.length > 0 && (
        <section class="stage-dialog-team" aria-label={`Who works in ${station.name}`}>
          <h3>Team</h3>
          <ul>{station.actors.map((actor) => (
            <li class="stage-actor" key={`${actor.type}:${actor.name}:${actor.title ?? ""}`}>
              <AgentAvatar name={actor.name} script={actor.type === "script"} />
              <span><strong>{actor.name}</strong>{actor.title && <small>{actor.title}</small>}</span>
            </li>
          ))}</ul>
        </section>
      )}
      <p class="stage-dialog-usage"><span>Usage</span> {station.cost
        ?? (station.actors.length > 0 && station.actors.every((actor) => actor.type === "script")
          ? "Runs without an agent, so it uses no tokens."
          : station.kind === "stage" ? "No agent usage recorded yet." : "Not a stage agents work in.")}</p>
    </dialog>
  );
}

function FoldButton({ target, label }: { target: string; label: string }) {
  return (
    <button type="button" class="row-fold" data-row-fold={target} aria-controls={`${target}-cells`} aria-expanded="true" aria-label={`Fold ${label}`} data-fold-label={label}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
    </button>
  );
}

/** One open parent: its header (the parent itself) and its children, each in its own station's column. */
function FamilyRow({ parent, stations }: { parent: IssueCardViewModel; stations: readonly Station[] }) {
  const rowId = `family-${parent.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const dialogId = `issue-${parent.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-${parent.number}`;
  const done = parent.children.filter((child) => child.satisfied);
  const doneIds = new Set(done.map((child) => child.id));
  const stopped = parent.needsAttention || parent.tone === "danger";
  const parentStation = stations.find((station) => station.issues.some((issue) => issue.id === parent.id));
  const parentActors = parentStation?.actors ?? [];
  return (
    <section class={`board-row family-row repo-color-${parent.repositoryColor}`} data-family-row={parent.id} data-number={parent.number} data-state-word={stateWords(parent)} data-waits={idList(parent.dependencies)} data-parts={idList(parent.children)} aria-label={`#${parent.number} ${parent.title}`}>
      <div class="row-band">
      <div class="family-head" data-dialog-open={dialogId} data-filter-card data-board-search={boardSearchText(parent, parentActors)} data-board-repository={parent.repository} data-board-state={boardFilterState(parent)} data-board-station={parentStation?.id ?? "backlog"}>
        <FoldButton target={rowId} label={`the #${parent.number} family`} />
        <RepositoryBadge repository={parent.repository} />
        <span class="family-number">#{parent.number}</span>
        <strong class="family-title" title={parent.title}>{parent.title}</strong>
        <FamilySquares parent={parent} />
        <span class="family-progress"><strong>{done.length}/{parent.children.length}</strong> done</span>
        {stopped && <span class="family-stop" title={parent.reason ?? undefined}><i class="andon andon--stop" aria-hidden="true" />{stateWords(parent)}</span>}
        <BlocksChip issue={parent} />
        <button type="button" class="family-details card-open" aria-haspopup="dialog">Details</button>
      </div>
      </div>
      <div class="row-body">
      <div class="board-cells" id={`${rowId}-cells`}>
        {stations.map((station) => {
          const cards = station.kind === "done" ? [] : inBoardOrder(station, station.issues.filter((issue) => issue.parent?.id === parent.id && !doneIds.has(issue.id)));
          return (
          <div class="board-cell" data-board-filter-station={station.id} key={station.id}>
              {cards.length > 0 && <ol class="issue-list">{cards.map((issue) => <li key={issue.id}><IssueCard issue={issue} actors={station.actors} stageLabel={station.name} /></li>)}</ol>}
              {station.kind === "done" && done.length > 0 && (
                <ol class="issue-list">{done.map((child) => (
                  <li key={child.id}>
                    <a class={`issue issue--compact issue--success repo-color-${parent.repositoryColor}`} href={issueHref(child.repository, child.number)} data-filter-card data-board-search={`${child.title} ${child.number} #${child.number} ${child.repository}`.toLocaleLowerCase()} data-board-repository={child.repository} data-board-state="waiting">
                      <span class="issue-kicker"><span class="issue-number">#{child.number}</span>{station && <span class="issue-stage">{station.name}</span>}</span>
                      <span class="issue-title">{child.title}</span>
                      <span class="issue-status"><span class="andon andon--run" aria-hidden="true" /><strong>Done</strong></span>
                    </a>
                  </li>
                ))}</ol>
              )}
            </div>
          );
        })}
      </div>
      </div>
    </section>
  );
}

function BacklogCell({ issues, model, canManage, thread }: { issues: readonly IssueCardViewModel[]; model: DashboardViewModel; canManage: boolean; thread: (issue: IssueCardViewModel) => boolean }) {
  return (
    <ol class="issue-list" data-backlog-list>
      {issues.map((issue, index) => (
        <li class="backlog-row" key={issue.id} data-backlog-id={issue.id} draggable>
          <IssueCard issue={issue} thread={thread(issue)} />
          {canManage && <div class="reorder" role="group" aria-label={`Reorder issue #${issue.number}`}>
            {(["up", "down"] as const).map((direction) => {
              const disabled = direction === "up" ? index === 0 : index === issues.length - 1;
              return (
                <form method="post" action="/backlog/reorder" key={direction}>
                  <input type="hidden" name="csrf" value={model.csrfToken} />
                  <input type="hidden" name="issueId" value={issue.id} />
                  <input type="hidden" name="direction" value={direction} />
                  <button type="submit" aria-label={`Move #${issue.number} ${direction}`} disabled={disabled}>{direction === "up" ? "↑" : "↓"}</button>
                </form>
              );
            })}
          </div>}
        </li>
      ))}
    </ol>
  );
}

const searchIcon = <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></svg>;
const chevronIcon = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>;

/** One row above the board: search, then the repositories, state and stage to show; each applies at once. */
function BoardFilters({ model }: { model: DashboardViewModel }) {
  const stations = boardStations(model);
  const active = stations.filter((station) => station.kind !== "done").flatMap((station) => station.issues);
  const byRepository = new Map<string, { count: number; attention: number }>();
  const byState: Record<BoardState, number> = { working: 0, waiting: 0, attention: 0 };
  for (const issue of active) {
    const entry = byRepository.get(issue.repository) ?? { count: 0, attention: 0 };
    entry.count++;
    const state = boardState(issue);
    if (state === "attention") entry.attention++;
    byState[state]++;
    byRepository.set(issue.repository, entry);
  }
  const selected = new Set(model.boardFilters?.repositories ?? []);
  const q = model.boardFilters?.q ?? "";
  const state = model.boardFilters?.state ?? null;
  const stage = model.boardFilters?.stage ?? null;
  const repositories = model.repositories.filter((repository) => byRepository.has(repository.id) || repository.health === "degraded");
  return (
    <section class="board-filters" data-board-filters aria-label="Search and filters">
      <form method="get" action="/board" data-filter-form>
        <label class="filter-search">{searchIcon}<span class="sr-only">Search the board</span>
          <input type="search" name="q" value={q} placeholder="Search titles, numbers, labels, agents" data-filter-search />
        </label>
        <details class="filter-menu" data-filter-menu>
          <summary><span class="filter-label">Repository</span><b data-filter-repositories-label>{selected.size === 0 ? "All" : [...selected].join(", ")}</b>{chevronIcon}</summary>
          <fieldset class="filter-menu-panel"><legend class="sr-only">Repositories</legend>
            {repositories.map((repository) => {
              const counts = byRepository.get(repository.id) ?? { count: 0, attention: 0 };
              return (
                <label class="repository-filter" key={repository.id}>
                  <input type="checkbox" name="repo" value={repository.id} data-filter-repository={repository.id} checked={selected.has(repository.id)} />
                  <i class={`repository-dot repo-color-${repository.color}`} aria-hidden="true" />
                  <span class="repository-filter-name">{repository.id}</span>
                  {repository.pause && <span class="repository-pause-badge">Paused</span>}
                  {counts.attention > 0 && <em title={`${counts.attention} need attention`}>{counts.attention}</em>}
                  {repository.health === "degraded" && <strong aria-label="Degraded">!</strong>}
                  <b>{counts.count}</b>
                </label>
              );
            })}
            <a href="/repositories" class="repository-filter-all">All repositories</a>
          </fieldset>
        </details>
        <label class="filter-select"><span class="filter-label">State</span>
          <select name="state" data-filter-state-select>
            <option value="" selected={state === null}>All</option>
            {([["working", "Working"], ["waiting", "Waiting"], ["attention", "Needs attention"]] as const).map(([value, label]) =>
              <option value={value} selected={state === value} key={value}>{label} ({byState[value]})</option>)}
          </select>
        </label>
        <label class="filter-select"><span class="filter-label">Stage</span>
          <select name="stage" data-filter-stage-select>
            <option value="" selected={stage === null}>All</option>
            {stations.map((station) => <option value={station.id} selected={stage === station.id} key={station.id}>{station.name} ({station.count})</option>)}
          </select>
        </label>
        <button type="button" class="filter-clear action-button action-button--secondary" data-filter-clear hidden>Clear</button>
        <p class="board-filter-summary" data-filter-summary aria-live="polite" />
      </form>
    </section>
  );
}

/**
 * The delivery board: the stations across the top, one foldable row per open parent with its children
 * in their stations, then a row for everything else. A finished family shows only its parent, in Done.
 */
function Board({ model }: { model: DashboardViewModel }) {
  const canManage = canManageDashboard(model);
  const stations = boardStations(model);
  const openParents: IssueCardViewModel[] = [];
  for (const station of stations) {
    if (station.kind === "done") continue;
    for (const issue of station.issues) if (issue.children.length > 0) openParents.push(issue);
  }
  const openIds = new Set(openParents.map((parent) => parent.id));
  const doneIds = new Set(model.done.issues.map((issue) => issue.id));
  const inFamilyRow = (issue: IssueCardViewModel) => Boolean(issue.parent && openIds.has(issue.parent.id));
  // Outside a family row: not an open parent, not in one of their rows, and not a finished family's child.
  const elsewhere = (station: Station) => station.issues.filter((issue) =>
    !openIds.has(issue.id) && !inFamilyRow(issue) && !(station.kind === "done" && issue.parent && doneIds.has(issue.parent.id)));
  const thread = (issue: IssueCardViewModel) => Boolean(issue.parent);
  const columns = (width: string) => stations.map(() => width).join(" ");
  const style = `--board-columns:${columns("min(20rem,86vw)")};--board-columns-phone:${columns("calc(100vw - 1.5rem)")}`;
  return (
    <>
    <p class="trace-banner" data-trace-banner role="status" hidden>
      <span data-trace-text />
      <button type="button" class="trace-clear action-button action-button--secondary" data-trace-clear>Show everything</button>
    </p>
    <section class="board board--rows" aria-label="Delivery board" data-done-total={model.done.totalIssues}>
      <div class="board-track" style={style}>
        <div class="board-columns" aria-hidden="true">{stations.map((station) => <span class="board-column" data-board-filter-station={station.id} key={station.id} />)}</div>
        <div class="board-head">{stations.map((station) => <StationHeading station={station} key={station.id} />)}</div>
        {openParents.map((parent) => <FamilyRow parent={parent} stations={stations} key={parent.id} />)}
        <section class={`board-row other-row${openParents.length === 0 ? " other-row--alone" : ""}`} aria-label="Items without a parent">
          {openParents.length > 0 && (
            <div class="row-band">
              <div class="family-head other-head">
                <FoldButton target="board-other" label="items without a parent" />
                <strong class="family-title">Items without a parent</strong>
              </div>
            </div>
          )}
          <div class="row-body">
          <div class="board-cells" id="board-other-cells">
            {stations.map((station) => {
              const issues = inBoardOrder(station, elsewhere(station));
              const done = station.kind === "done" ? model.done : null;
              const remaining = done ? done.totalIssues - done.issues.length : 0;
              const increment = Math.min(20, remaining);
              return (
                <div class={`board-cell${station.kind === "backlog" ? " stage--backlog" : ""}`} data-station-cell={station.id} data-board-filter-station={station.id} aria-label={station.name} key={station.id}>
                  <p class="board-cell-label"><span>{station.icon && <span class="stage-emoji" aria-hidden="true">{station.icon} </span>}{station.name}</span><StationInfoButton station={station} /><span class="count" data-board-station-count={station.id} data-board-total={station.count}>{station.count}</span></p>
                  {station.kind === "backlog"
                    ? issues.length > 0 && <BacklogCell issues={issues} model={model} canManage={canManage} thread={thread} />
                    : issues.length > 0 && <ol class="issue-list">{issues.map((issue) => <li key={issue.id}><IssueCard issue={issue} actors={station.actors} thread={thread(issue)} /></li>)}</ol>}
                  {station.kind === "stage" && station.column && <Pagination column={station.column} view="board" />}
                  {done && remaining > 0 && (
                    <form class="load-more" method="get" action="/board">
                      {model.boardFilters?.repositories.map((repository) => <input type="hidden" name="repo" value={repository} />)}
                      {model.boardFilters?.q && <input type="hidden" name="q" value={model.boardFilters.q} />}
                      {model.boardFilters?.state && <input type="hidden" name="state" value={model.boardFilters.state} />}
                      <input type="hidden" name="doneLimit" value={done.issues.length + increment} />
                      <button type="submit" class="action-button action-button--secondary">Load {increment} more</button>
                      <span>{done.issues.length} of {done.totalIssues}</span>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
          </div>
        </section>
      </div>
      {stations.map((station) => <StationDialog station={station} key={station.id} />)}
    </section>
    </>
  );
}

const GRAPH_NODE_WIDTH = 248;
const GRAPH_NODE_HEIGHT = 140;
const GRAPH_COLUMN_GAP = 92;
const GRAPH_ROW_GAP = 34;
const GRAPH_GROUP_GAP = 76;
const GRAPH_NODE_TEXT_X = 16;
const GRAPH_NODE_TEXT_WIDTH = GRAPH_NODE_WIDTH - 28;

interface GraphPosition { x: number; y: number; }

interface GraphLayout {
  positions: Map<string, GraphPosition>;
  width: number;
  height: number;
}

function graphEdgeId(relationship: GraphRelationshipViewModel): string {
  return `${relationship.kind}:${relationship.from}:${relationship.to}`;
}

function graphText(text: string, maximumCharacters: number): string {
  return text.length > maximumCharacters ? `${text.slice(0, maximumCharacters - 1)}…` : text;
}

/** Produces stable left-to-right layers while putting unrelated graph components on separate rows. */
function graphLayout(nodes: readonly GraphNodeViewModel[], relationships: readonly GraphRelationshipViewModel[]): GraphLayout {
  const sortedIds = nodes.map((node) => node.id).sort((left, right) => left.localeCompare(right));
  const nodeIds = new Set(sortedIds);
  const neighbours = new Map(sortedIds.map((id) => [id, new Set<string>()]));
  const predecessors = new Map(sortedIds.map((id) => [id, [] as string[]]));
  const successors = new Map(sortedIds.map((id) => [id, [] as string[]]));
  for (const relationship of [...relationships].sort((left, right) => graphEdgeId(left).localeCompare(graphEdgeId(right)))) {
    if (!nodeIds.has(relationship.from) || !nodeIds.has(relationship.to)) continue;
    neighbours.get(relationship.from)?.add(relationship.to);
    neighbours.get(relationship.to)?.add(relationship.from);
    predecessors.get(relationship.to)?.push(relationship.from);
    successors.get(relationship.from)?.push(relationship.to);
  }
  const components: string[][] = [];
  const remaining = new Set(sortedIds);
  while (remaining.size > 0) {
    const first = [...remaining].sort((left, right) => left.localeCompare(right))[0];
    if (!first) break;
    const component: string[] = [];
    const pending = [first];
    remaining.delete(first);
    while (pending.length > 0) {
      const id = pending.shift();
      if (!id) continue;
      component.push(id);
      for (const neighbour of neighbours.get(id) ?? []) {
        if (!remaining.delete(neighbour)) continue;
        pending.push(neighbour);
      }
    }
    components.push(component.sort((left, right) => left.localeCompare(right)));
  }

  const positions = new Map<string, GraphPosition>();
  let offsetY = 24;
  let widestLayer = 1;
  for (const component of components) {
    const componentIds = new Set(component);
    const depths = new Map<string, number>();
    const visiting = new Set<string>();
    const depthOf = (id: string): number => {
      const known = depths.get(id);
      if (known !== undefined) return known;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const depth = Math.max(0, ...(predecessors.get(id) ?? [])
        .filter((predecessor) => componentIds.has(predecessor))
        .map((predecessor) => depthOf(predecessor) + 1));
      visiting.delete(id);
      depths.set(id, depth);
      return depth;
    };
    const layers = new Map<number, string[]>();
    for (const id of component) {
      const depth = depthOf(id);
      const layer = layers.get(depth) ?? [];
      layer.push(id);
      layers.set(depth, layer);
    }
    const layerDepths = [...layers.keys()].sort((left, right) => left - right);
    for (const depth of layerDepths) layers.get(depth)?.sort((left, right) => left.localeCompare(right));
    const orderByNeighbours = (ids: string[], neighboursAtOtherDepth: (id: string) => readonly string[], rowsById: Map<string, number>) => ids.sort((left, right) => {
      const average = (id: string): number | undefined => {
        const rows = neighboursAtOtherDepth(id)
          .map((neighbour) => rowsById.get(neighbour))
          .filter((row): row is number => row !== undefined);
        return rows.length === 0 ? undefined : rows.reduce((total, row) => total + row, 0) / rows.length;
      };
      const leftAverage = average(left);
      const rightAverage = average(right);
      if (leftAverage === undefined && rightAverage === undefined) return left.localeCompare(right);
      if (leftAverage === undefined) return 1;
      if (rightAverage === undefined) return -1;
      return leftAverage - rightAverage || left.localeCompare(right);
    });
    for (const depth of layerDepths.slice(1)) {
      const prior = layers.get(depth - 1) ?? [];
      const priorRows = new Map(prior.map((id, row) => [id, row]));
      const layer = layers.get(depth);
      if (layer) orderByNeighbours(layer, (id) => (predecessors.get(id) ?? []).filter((predecessor) => depths.get(predecessor) === depth - 1), priorRows);
    }
    for (const depth of [...layerDepths].reverse().slice(1)) {
      const next = layers.get(depth + 1) ?? [];
      const nextRows = new Map(next.map((id, row) => [id, row]));
      const layer = layers.get(depth);
      if (layer) orderByNeighbours(layer, (id) => (successors.get(id) ?? []).filter((successor) => depths.get(successor) === depth + 1), nextRows);
    }

    let rows = 1;
    for (const depth of layerDepths) {
      const layer = layers.get(depth) ?? [];
      rows = Math.max(rows, layer.length);
      widestLayer = Math.max(widestLayer, depth + 1);
      layer.forEach((id, row) => positions.set(id, {
        x: 24 + depth * (GRAPH_NODE_WIDTH + GRAPH_COLUMN_GAP),
        y: offsetY + row * (GRAPH_NODE_HEIGHT + GRAPH_ROW_GAP),
      }));
    }
    offsetY += rows * (GRAPH_NODE_HEIGHT + GRAPH_ROW_GAP) + GRAPH_GROUP_GAP;
  }
  return {
    positions,
    width: 48 + widestLayer * GRAPH_NODE_WIDTH + Math.max(0, widestLayer - 1) * GRAPH_COLUMN_GAP,
    height: Math.max(164, offsetY - GRAPH_GROUP_GAP + 24),
  };
}

function GraphFilters({ model }: { model: DashboardViewModel }) {
  const filters = model.graphFilters ?? { repositories: [], stage: null, stages: [] };
  return <section class="board-filters" aria-label="Graph filters">
    <form method="get" action="/graph">
      <div class="board-filter-choices">
        <fieldset><legend>Repositories</legend>
          {model.repositories.map((repository) => <span class="repository-filter" key={repository.id}>
            <label>
              <input type="checkbox" name="repo" value={repository.id} checked={filters.repositories.includes(repository.id)} />
              <i class={`repository-dot repo-color-${repository.color}`} aria-hidden="true" />
              {repository.id}
            </label>
          </span>)}
        </fieldset>
        <fieldset><legend>Stage</legend>
          <select class="board-filter-select" name="stage" aria-label="Graph stage">
            <option value="" selected={!filters.stage}>All stages</option>
            {filters.stages.map((stage) => <option value={stage.id} selected={filters.stage === stage.id} key={stage.id}>{stage.name}</option>)}
          </select>
        </fieldset>
      </div>
      <button type="submit" class="board-filter-submit action-button action-button--secondary">Apply filters</button>
      <a class="board-filter-clear action-button action-button--secondary" href="/graph">Clear</a>
    </form>
  </section>;
}

function GraphRelationshipText({ relationship, nodesById }: { relationship: GraphRelationshipViewModel; nodesById: Map<string, GraphNodeViewModel> }) {
  const from = nodesById.get(relationship.from);
  const to = nodesById.get(relationship.to);
  if (!from || !to) return null;
  return relationship.kind === "parent-child"
    ? <><strong>Parent #{from.number} ({from.title}) → child #{to.number} ({to.title})</strong><span> Family relationship</span></>
    : <><strong>Issue #{to.number} ({to.title}) waits for prerequisite #{from.number} ({from.title})</strong><span> Status: {relationship.status} prerequisite</span></>;
}

/** A read-only, relationship-first view of the current workflow. */
function Graph({ model }: { model: DashboardViewModel }) {
  const nodes = [...model.graph.nodes].sort((left, right) => left.id.localeCompare(right.id));
  const relationships = [...model.graph.relationships].sort((left, right) => graphEdgeId(left).localeCompare(graphEdgeId(right)));
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  if (nodes.length === 0) return <section class="graph-view" aria-labelledby="graph-heading">
    <header class="graph-header"><h2 id="graph-heading">Workflow graph</h2><p>Relationships between current workflow items appear here.</p></header>
    <GraphFilters model={model} />
    <p class="graph-empty">There are no current workflow items to show.</p>
  </section>;
  const layout = graphLayout(nodes, relationships);
  return <section class="graph-view" aria-labelledby="graph-heading">
    <header class="graph-header">
      <h2 id="graph-heading">Workflow graph</h2>
      <p>Nodes show current workflow items and directly related context. Lines point from parents and prerequisites to the items they affect.</p>
    </header>
    <GraphFilters model={model} />
    <div class="graph-canvas" tabindex={0} aria-label="Drawn workflow graph">
      <svg class="graph-svg" viewBox={`0 0 ${layout.width} ${layout.height}`} width={layout.width} height={layout.height} role="group" aria-labelledby="graph-svg-title graph-svg-description">
        <title id="graph-svg-title">Workflow graph</title>
        <desc id="graph-svg-description">A directed graph of current workflow items and their directly related context.</desc>
        <defs>
          <marker id="graph-arrow-parent" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M 0 0 L 8 4 L 0 8 z" /></marker>
          <marker id="graph-arrow-dependency" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M 0 0 L 8 4 L 0 8 z" /></marker>
        </defs>
        {relationships.flatMap((relationship) => {
          const from = layout.positions.get(relationship.from);
          const to = layout.positions.get(relationship.to);
          if (!from || !to) return [];
          const startX = from.x + GRAPH_NODE_WIDTH;
          const startY = from.y + GRAPH_NODE_HEIGHT / 2;
          const endX = to.x;
          const endY = to.y + GRAPH_NODE_HEIGHT / 2;
          const midX = startX + (endX - startX) / 2;
          const statusClass = relationship.kind === "dependency" && relationship.status ? ` graph-edge--${relationship.status}` : "";
          return <g class={`graph-edge graph-edge--${relationship.kind}${statusClass}`} data-graph-edge={graphEdgeId(relationship)} key={graphEdgeId(relationship)}>
            <path d={`M ${startX} ${startY} C ${midX} ${startY}, ${midX} ${endY}, ${endX} ${endY}`} marker-end={`url(#graph-arrow-${relationship.kind === "parent-child" ? "parent" : "dependency"})`} />
            {relationship.kind === "dependency" && <text x={midX} y={(startY + endY) / 2 - 7} text-anchor="middle">{relationship.status === "satisfied" ? "Met" : relationship.status === "stopped" ? "Blocked" : "Waiting"}</text>}
          </g>;
        })}
        {nodes.map((node) => {
          const position = layout.positions.get(node.id);
          if (!position) return null;
          const label = `${node.repository} #${node.number}: ${node.title}${node.stage ? `; stage ${node.stage}` : ""}; state ${node.state}${node.context ? "; context item" : ""}${node.signal === "stop" ? "; stopped" : ""}`;
          const dialogId = `issue-${node.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-${node.number}`;
          const clipId = `graph-node-clip-${node.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
          return <a href={issueHref(node.repository, node.number)} class={`graph-node card-open repo-color-${node.repositoryColor}${node.context ? " graph-node--context" : ""}${node.signal === "stop" ? " graph-node--stop" : ""}`} data-graph-node={node.id} data-dialog-open={dialogId} aria-haspopup="dialog" aria-label={label} tabIndex={0} key={node.id}>
            <title>{label}</title>
            <rect x={position.x} y={position.y} width={GRAPH_NODE_WIDTH} height={GRAPH_NODE_HEIGHT} rx="4" />
            <rect
              class="graph-node-color"
              style="fill:var(--repo-color)"
              x={position.x}
              y={position.y}
              width="7"
              height={GRAPH_NODE_HEIGHT}
              rx="3"
            />
            <clipPath id={clipId}><rect x={position.x + GRAPH_NODE_TEXT_X} y={position.y + 8} width={GRAPH_NODE_TEXT_WIDTH} height={GRAPH_NODE_HEIGHT - 16} /></clipPath>
            <g clip-path={`url(#${clipId})`}>
              <text class="graph-node-reference" x={position.x + GRAPH_NODE_TEXT_X} y={position.y + 23}>{graphText(`${node.repository} #${node.number}`, 27)}</text>
              <text class="graph-node-title" x={position.x + GRAPH_NODE_TEXT_X} y={position.y + 47}>{graphText(node.title, 27)}</text>
              <text class="graph-node-detail" x={position.x + GRAPH_NODE_TEXT_X} y={position.y + 71}>Stage: {graphText(node.stage ?? "None", 27)}</text>
              <text class="graph-node-detail" x={position.x + GRAPH_NODE_TEXT_X} y={position.y + 91}>State: {graphText(node.state, 27)}</text>
              {node.context && <text class="graph-node-badge" x={position.x + GRAPH_NODE_TEXT_X} y={position.y + 110}>Context item</text>}
              {node.signal === "stop" && <text class="graph-node-stop" x={position.x + GRAPH_NODE_TEXT_X} y={position.y + 128}>Stopped</text>}
            </g>
          </a>;
        })}
      </svg>
    </div>
    <section class="graph-relationships sr-only" aria-labelledby="graph-relationships-heading">
      <h3 id="graph-relationships-heading">Graph items and directed relationships</h3>
      <h4>Items</h4>
      <ol>{nodes.map((node) => <li key={node.id}>Issue #{node.number} ({node.title}): stage {node.stage ?? "None"}; state {node.state}{node.context ? "; context item" : ""}{node.signal === "stop" ? "; stopped" : ""}</li>)}</ol>
      <h4>Relationships</h4>
      <ol>{relationships.flatMap((relationship) => {
        if (!nodesById.has(relationship.from) || !nodesById.has(relationship.to)) return [];
        const statusClass = relationship.kind === "dependency" && relationship.status ? ` graph-relationship--${relationship.status}` : "";
        return <li class={`graph-relationship graph-relationship--${relationship.kind}${statusClass}`} key={graphEdgeId(relationship)}><GraphRelationshipText relationship={relationship} nodesById={nodesById} /></li>;
      })}</ol>
    </section>
  </section>;
}

function ApprovalRows({ approvals, canManage, csrfToken }: { approvals: ReturnType<typeof needsYouItems>["approvals"]; canManage: boolean; csrfToken: string }) {
  return (
    <Fragment>
      {approvals.map(({ issue, approval }) => (
        <li class={`needs-you-item needs-you-item--approval repo-color-${issue.repositoryColor}`} key={issue.id}>
          <span class="needs-you-approval" aria-hidden="true">✋</span>
          <div class="approval-body">
            <h3><span class="approval-heading">Approval needed</span><RepositoryBadge repository={issue.repository} /> · #{issue.number} {issue.title}</h3>
            <ApprovalBody issue={issue} approval={approval} canManage={canManage} csrfToken={csrfToken} />
          </div>
          <a class="needs-you-action action-button action-button--secondary" href={issueHref(issue.repository, issue.number)}>Open</a>
        </li>
      ))}
    </Fragment>
  );
}

function NeedsYou({ model }: { model: DashboardViewModel }) {
  const canManage = canManageDashboard(model);
  const { approvals, stopped, followUps, total } = needsYouItems(model);
  return (
    <section class="needs-you" aria-labelledby="needs-you-heading" data-needs-you data-count={total}>
      <header><h2 id="needs-you-heading">
        <button type="button" class="line-toggle" data-fold-toggle="needs-you" aria-expanded={total > 0 ? "true" : "false"} aria-controls="needs-you-body">
          <span>Needs you <span data-needs-you-count>({total})</span></span>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
        </button>
      </h2></header>
      <div class="fold-body" id="needs-you-body"><div class="fold-inner">
      {total === 0 ? <p class="needs-you-empty">No items need your attention right now.</p> : <ol class="needs-you-list">
        <ApprovalRows approvals={approvals} canManage={canManage} csrfToken={model.csrfToken} />
        {stopped.map((issue) => (
          <li class={`needs-you-item repo-color-${issue.repositoryColor}`} key={issue.id}>
            <span class="andon andon--stop" aria-hidden="true" />
            <div>
              <h3><RepositoryBadge repository={issue.repository} /> · #{issue.number} {issue.title}</h3>
              {needsYouReason(issue) !== null && <p>{needsYouReason(issue)}</p>}
              {issue.reason && <Fragment>
                <button type="button" class="action-button action-button--secondary" data-full-result-open={`needs-you-result-${issue.id}`} aria-haspopup="dialog">View full result</button>
                <dialog class="full-result" id={`needs-you-result-${issue.id}`} aria-labelledby={`needs-you-result-${issue.id}-title`}>
                  <header>
                    <h3 id={`needs-you-result-${issue.id}-title`}>Full result · #{issue.number}</h3>
                    <form method="dialog"><button class="dialog-close" aria-label="Close full result">×</button></form>
                  </header>
                  <pre class="full-result-text">{issue.reason}</pre>
                </dialog>
              </Fragment>}
              {issue.awaitingSource && <p>Waiting for the source to show stage {issue.awaitingSource.stage} since <LocalTime value={issue.awaitingSource.since} /></p>}
            </div>
            <a class="needs-you-action action-button action-button--secondary" href={issueHref(issue.repository, issue.number)}>Open</a>
          </li>
        ))}
        {followUps.map(({ issue, gate }) => (
          <li class={`needs-you-item needs-you-item--follow-up repo-color-${issue.repositoryColor}`} key={issue.id}>
            <span class="needs-you-follow-up" aria-hidden="true">✓</span>
            <div>
              <h3><RepositoryBadge repository={issue.repository} /> · #{issue.number} {issue.title}</h3>
              {gate.notes?.map((note) => <p key={note}>{note}</p>)}
            </div>
            {canManage ? <form method="post" action="/manual-gates/approve" data-manual-gate-form>
              <input type="hidden" name="csrf" value={model.csrfToken} />
              <input type="hidden" name="issueId" value={issue.id} />
              <input type="hidden" name="stageId" value={gate.stageId} />
              {gate.gateId !== null && <input type="hidden" name="gateId" value={gate.gateId} />}
              <button type="submit" class="manual-gate-approve action-button action-button--secondary">Done</button>
            </form> : <a class="needs-you-action action-button action-button--secondary" href={issueHref(issue.repository, issue.number)}>Open</a>}
          </li>
        ))}
        {model.questions.map((question) => (
          <li class={`needs-you-item needs-you-item--question repo-color-${question.repositoryColor}`} key={question.id}>
            <span class="needs-you-question" aria-hidden="true">?</span>
            <div>
              <h3><RepositoryBadge repository={question.repository} /> · #{question.issueNumber} {question.prompt}</h3>
              <p>{question.reason}</p>
            </div>
            {canManage && question.answerError ? <p role="alert">{question.answerError}</p> : canManage && <form method="post" action={`/questions/${encodeURIComponent(question.id)}/answer`} data-answer-form>
              <input type="hidden" name="csrf" value={model.csrfToken} />
              <div class="question-answer-fields">
                {question.options.length > 0 && <fieldset class="question-options">
                  <legend>Choose an answer</legend>
                  {question.options.map((option, optionIndex) => (
                    <label class="option" key={option.id}>
                      <input type="radio" name="answer" value={option.id} data-answer-choice required={!question.allowFreeText && optionIndex === 0} />
                      <span class="option-copy"><span>{option.label}</span>{option.description !== undefined && <span class="option-description">{option.description}</span>}</span>
                    </label>
                  ))}
                </fieldset>}
                {question.allowFreeText && <label class="free-text">Or write your own answer<input name="freeText" data-answer-free-text /></label>}
              </div>
              <button class="answer-button action-button action-button--secondary" type="submit">Answer</button>
              <p class="answer-status" role="status" data-answer-status />
            </form>}
          </li>
        ))}
      </ol>}
      </div></div>
    </section>
  );
}

const certaintyLabel = { certain: "Certain", likely: "Likely", unknown: "Not known", reported: "Account, not checked" } as const;

/** What a stopped item's owner reads and can choose: the five parts, then one form per option and a box for their own words. All text is rendered as text. */
function StopExplanation({ issue, explanation, canManage }: { issue: IssueCardViewModel; explanation: StopExplanationView; canManage: boolean }) {
  const route = encodeURIComponent(issue.id);
  return (
    <div class="stop-explanation" data-stop-explanation data-stop-source={explanation.source}>
      <dl class="stop-explanation-parts">
        <dt>What happened</dt><dd data-stop-part="what-happened">{explanation.whatHappened}</dd>
        <dt>Why <span class="stop-certainty">({certaintyLabel[explanation.certainty]})</span></dt><dd data-stop-part="why">{explanation.why}</dd>
        <dt>What it holds up</dt><dd data-stop-part="holds-up">
          {explanation.holdsUp.waiting.length > 0 && <ul>{explanation.holdsUp.waiting.map((title) => <li key={title}>{title}</li>)}</ul>}
          <span>{explanation.holdsUp.summary}</span>
        </dd>
        <dt>Who has to act</dt><dd data-stop-part="who-acts">{explanation.whoActs}</dd>
      </dl>
      <h4>Options</h4>
      <ol class="stop-options">
        {explanation.options.map((option) => (
          <li key={option.id} class={option.recommended ? "stop-option stop-option--recommended" : "stop-option"} data-stop-option={option.id}>
            <strong>{option.label}</strong>
            {option.recommended && <span class="stop-recommended" data-stop-recommended> Recommended: {option.recommendedReason}</span>}
            <p>{option.action}</p>
            <p>Cost or risk: {option.cost}</p>
            {canManage && <form class="retry-form" data-choose-form data-choose-url={`/api/issues/${route}/choose`}>
              <input type="hidden" name="optionId" value={option.id} />
              <button type="submit" class="action-button action-button--secondary">{option.label}</button>
            </form>}
          </li>
        ))}
      </ol>
      {canManage && <Fragment>
        <label for={`${issue.id}-stop-note`}>Optional note for the agent</label>
        <textarea id={`${issue.id}-stop-note`} name="note" rows={2} maxLength={4000} placeholder="Add a note with your choice…" />
        <form class="retry-form" data-stop-answer-form data-stop-answer-url={`/api/issues/${route}/answer`}>
          <label for={`${issue.id}-stop-answer`}>Or answer in your own words</label>
          <textarea id={`${issue.id}-stop-answer`} name="text" rows={2} maxLength={4000} />
          <button type="submit" class="action-button action-button--secondary">Send answer</button>
        </form>
        <span role="status" aria-live="polite" data-stop-status />
      </Fragment>}
    </div>
  );
}

/** Why a listed item needs a person; null when its wait for the source, shown on its own line, is all there is to say. */
function needsYouReason(issue: IssueCardViewModel): string | null {
  const reason = issue.stopExplanation?.whatHappened ?? issue.stopHeadline ?? (issue.reason ? reasonSummary(issue.reason) : null);
  if (reason !== null || issue.awaitingSource) return reason;
  return issue.activity ?? `${issue.state.replaceAll("-", " ")} needs intervention`;
}

/** A card's light: a call for a person breathes, a stop glows red, and work has a light running round the card. */
function cardGlow(issue: IssueCardViewModel): string {
  if (waitsForPerson(issue)) return " issue--glow-you";
  const state = boardState(issue);
  if (state === "attention") return " issue--glow-attention";
  return state === "working" ? " issue--glow-running" : "";
}

/** The andon of an item's board state. */
function issueSignal(issue: IssueCardViewModel): "run" | "wait" | "stop" {
  return BOARD_SIGNALS[boardState(issue)];
}

function needsYouItems(model: DashboardViewModel) {
  const questionIssueIds = new Set(model.questions.map((question) => question.issueId));
  const approvals = model.needsYou.flatMap((issue) => issue.approval && !questionIssueIds.has(issue.id) ? [{ issue, approval: issue.approval }] : []);
  const approvalIssueIds = new Set(approvals.map(({ issue }) => issue.id));
  const followUps = model.needsYou.flatMap((issue) => {
    const gate = issue.manualGates?.find((candidate) => candidate.kind === "follow-up" && candidate.waiting);
    return gate ? [{ issue, gate }] : [];
  });
  const followUpIssueIds = new Set(followUps.map(({ issue }) => issue.id));
  const stopped = model.needsYou.filter((issue) => !questionIssueIds.has(issue.id) && !followUpIssueIds.has(issue.id) && !approvalIssueIds.has(issue.id));
  return { approvals, stopped, followUps, total: model.questions.length + approvals.length + followUps.length + stopped.length };
}

function Navigation({ model }: { model: DashboardViewModel }) {
  const tabs: Array<{ view: DashboardView; label: string; count: number | null }> = [
    { view: "board", label: "Board", count: model.counts.board },
    { view: "graph", label: "Graph", count: null },
    { view: "recent", label: "Recent", count: null },
    { view: "team", label: "Team", count: null },
    { view: "reports", label: "Reports", count: null },
    { view: "repositories", label: "Repositories", count: null },
    { view: "agent", label: "Operator", count: null },
  ];
  if (model.counts.attention > 0 || model.view === "attention") tabs.splice(1, 0, { view: "attention", label: "Label problems", count: model.counts.attention });
  return (
    <nav class="tabs" aria-label="Dashboard views">
      {tabs.map((tab) => (
        <a href={viewHref(tab.view)} class={model.view === tab.view ? "tab tab--active" : "tab"} aria-current={model.view === tab.view ? "page" : undefined} key={tab.view}>
          {tab.label}{tab.count !== null && <span class="tab-count">{tab.count}</span>}
        </a>
      ))}
    </nav>
  );
}

const recentTypeLabels: Record<RecentActivityType, string> = {
  done: "Done",
  stopped: "Stopped",
  "sent-back": "Sent back",
  "moved-forward": "Moved forward",
  new: "New",
  resumed: "Restarted / resumed",
  rollup: "Roll-up",
};

const recentTypes: readonly RecentActivityType[] = ["done", "stopped", "sent-back", "moved-forward", "new", "resumed", "rollup"];

function recentHref(model: DashboardViewModel, cursor?: { occurredAt: string; id: string | null }): string {
  const recent = model.recent!;
  const search = new URLSearchParams();
  for (const type of recent.types) search.append("type", type);
  for (const repository of recent.repositoryIds) search.append("repo", repository);
  if (cursor) {
    search.set("beforeAt", cursor.occurredAt);
    if (cursor.id !== null) search.set("beforeId", cursor.id);
  }
  const query = search.toString();
  return query ? `/recent?${query}` : "/recent";
}

function Recent({ model }: { model: DashboardViewModel }) {
  const recent = model.recent!;
  const typeClass = (type: RecentActivityType) => `recent-type recent-type--${type}`;
  return (
    <section class="recent-activity" aria-labelledby="recent-heading">
      <header class="recent-header">
        <h2 id="recent-heading">Recent activity</h2>
        <p>{recent.rangeStartedAt ? "Events from the last 24 hours." : "Earlier events."}</p>
      </header>
      <form class="recent-filters" action="/recent" method="get">
        <fieldset>
          <legend>Event types</legend>
          <div class="recent-filter-options">
            {recentTypes.map((type) => (
              <label class={typeClass(type)} key={type}>
                <input type="checkbox" name="type" value={type} checked={recent.types.includes(type)} />
                <span>{recentTypeLabels[type]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Repositories</legend>
          <div class="recent-filter-options">
            {model.repositories.map((repository) => (
              <label class="recent-repository-filter" key={repository.id}>
                <input type="checkbox" name="repo" value={repository.id} checked={recent.repositoryIds.includes(repository.id)} />
                <span>{repository.id}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <button class="recent-filter-submit action-button action-button--primary" type="submit">Apply filters</button>
      </form>
      {recent.events.length === 0
        ? <p class="recent-empty" role="status">{recent.rangeStartedAt ? "No activity matches these filters." : "You've reached the end of the activity feed."}</p>
        : <><ol class="recent-list">
          {recent.events.map((event) => (
            <li class="recent-event" key={event.id}>
              <RelativeTime value={event.occurredAt} />
              <span class={typeClass(event.type)}>{recentTypeLabels[event.type]}</span>
              <div class="recent-item">
                <RepositoryBadge repository={event.repository} />
                <a href={event.issueUrl}>#{event.issueNumber} {event.issueTitle}</a>
              </div>
              {event.fromStage && event.toStage && <p class="recent-move"><span>{event.fromStage}</span><span aria-hidden="true">→</span><span>{event.toStage}</span></p>}
              {event.reason
                ? <details class="recent-reason"><summary><span>Reason</span><span>{event.reason}</span></summary><p>{event.reason}</p></details>
                : <p class="recent-no-reason">No reason recorded.</p>}
            </li>
          ))}
        </ol>{!recent.nextCursor && <p class="recent-empty recent-end" role="status">You've reached the end of the activity feed.</p>}</>}
      {recent.nextCursor && <a class="recent-load-more action-button action-button--secondary" href={recentHref(model, recent.nextCursor)}>Load more</a>}
    </section>
  );
}

function StickyFilterSummary({ model }: { model: DashboardViewModel }) {
  const filters = model.boardFilters;
  const labels = [
    ...(filters?.repositories ?? []),
    ...(filters?.q ? [`“${filters.q}”`] : []),
    ...(filters?.state ? [filters.state.replaceAll("-", " ")] : []),
  ];
  const text = `Filters: ${labels.join(", ")}`;
  return <span class="sticky-filter-summary" data-sticky-filter-summary data-filter-count={labels.length} title={text} hidden={labels.length === 0}>{text}</span>;
}

function repositoryHref(id: string): string {
  return `/repositories/${encodeURIComponent(id)}`;
}

function repositoryOrder(left: RepositoryDashboardSummary, right: RepositoryDashboardSummary): number {
  const score = (repository: RepositoryDashboardSummary) => repository.health === "degraded"
    ? 0
    : repository.health === "starting" ? 1
      : repository.items.some((item) => item.state === "Needs you") ? 2
        : repository.items.length > 0 ? 3 : 4;
  return score(left) - score(right) || left.id.localeCompare(right.id);
}

function repositoryStatus(repository: RepositoryDashboardSummary): string {
  if (repository.pause) return "Paused";
  if (repository.errorSummary) return repository.errorSummary;
  if (repository.startup === "waiting") return "Waiting to reconcile";
  if (repository.startup === "onboarding") return "Starting repository setup";
  if (repository.startup === "reconciling") return "Reconciling startup state";
  if (repository.items.length === 0) return "Idle";
  const needsYou = repository.items.filter((item) => item.state === "Needs you").length;
  const running = repository.items.filter((item) => item.state === "Running").length;
  return [
    `${repository.items.length} in progress`,
    needsYou > 0 ? `${needsYou} need${needsYou === 1 ? "s" : ""} you` : null,
    running > 0 ? `${running} running` : null,
  ].filter((value): value is string => Boolean(value)).join(" · ");
}

/** What the checks of the repository's environment say, in words. */
function environmentStatus(repository: RepositoryDashboardSummary): string {
  const environment = repository.environment;
  if (!environment || environment.status === "unchecked") return "Environment not checked yet";
  if (environment.status === "failed") return `Environment problem: ${environment.problems.map((problem) => problem.detail).join("; ")}`;
  return "Environment healthy";
}

function RepositoryCard({ repository }: { repository: RepositoryDashboardSummary }) {
  const health = repository.health === "healthy" ? "Healthy" : repository.health === "starting" ? "Starting" : "Degraded";
  return (
    <a class={`repository-card repo-color-${repository.color} repository-card--${repository.health}`} href={repositoryHref(repository.id)}>
      <span class="repository-card-heading"><i class="repository-dot" aria-hidden="true" /><strong title={repository.id}>{repository.id}</strong>{repository.pause && <span class="repository-pause-badge">Paused</span>}<span class="repository-health" role="img" aria-label={health}>{repository.health === "healthy" ? "✓" : repository.health === "starting" ? "…" : "!"}</span></span>
      <span class="repository-address">{repository.address}</span>
      <span class="repository-status" title={repository.errorSummary ?? undefined}>{repositoryStatus(repository)}</span>
      <span class={`repository-environment repository-environment--${repository.environment?.status ?? "unchecked"}`}>{environmentStatus(repository)}</span>
    </a>
  );
}

function RepositoryEmpty() {
  return <p class="repository-empty">No repositories are configured.</p>;
}

function Repositories({ model }: { model: DashboardViewModel }) {
  const repositories = [...model.repositories].sort(repositoryOrder);
  return (
    <section class="repositories" aria-labelledby="repositories-heading">
      <header class="section-heading repositories-heading">
        <div><h2 id="repositories-heading">Repositories</h2><p>Every configured delivery source</p></div>
      </header>
      {repositories.length === 0 ? <RepositoryEmpty /> : <ol class="repository-grid">{repositories.map((repository) => <li key={repository.id}><RepositoryCard repository={repository} /></li>)}</ol>}
    </section>
  );
}

// The board does not list repositories, so a repository that cannot sync says so here: its items may be stale.
function RepositoryWarnings({ model }: { model: DashboardViewModel }) {
  const degraded = [...model.repositories].filter((repository) => repository.health === "degraded").sort(repositoryOrder);
  const starting = [...model.repositories].filter((repository) => repository.health === "starting").sort(repositoryOrder);
  if (degraded.length === 0 && starting.length === 0) return null;
  return (
    <>
      {starting.length > 0 && <section class="repository-warnings repository-warnings--starting" aria-label="Repository startup progress"><ul>{starting.map((repository) => (
        <li key={repository.id} class={`repo-color-${repository.color}`}>
          <span class="repository-warning-mark" aria-hidden="true">…</span>
          <span class="repository-warning-text"><strong>{repository.id}</strong>: {repositoryStatus(repository)}.</span>
          <a href={repositoryHref(repository.id)}>Details</a>
        </li>
      ))}</ul></section>}
      {degraded.length > 0 && <section class="repository-warnings" aria-label="Repositories that cannot sync">
        <ul>{degraded.map((repository) => (
          <li key={repository.id} class={`repo-color-${repository.color}`}>
            <span class="repository-warning-mark" aria-hidden="true">!</span>
            <span class="repository-warning-text"><strong>{repository.id}</strong> is not syncing{repository.errorSummary ? <>: {repository.errorSummary}</> : null}. Its items may be out of date.</span>
            <a href={repositoryHref(repository.id)}>Details</a>
          </li>
        ))}</ul>
      </section>}
    </>
  );
}

function RepositoryDetail({ model }: { model: DashboardViewModel }) {
  const repository = model.repositories.find((candidate) => candidate.id === model.repositoryId);
  if (!repository) return <section class="repository-detail"><h2>Repository not found</h2><p>The requested repository is not configured.</p></section>;
  const restricted = model.account?.role === "superuser"
    ? model.restrictedRepositories.find((candidate) => candidate.id === repository.id)
    : undefined;
  const addressUrl = safeUrl(repository.addressUrl);
  const line = [`${repository.backlog} backlog`, ...repository.stages.map((stage) => `${stage.count} ${stage.name}`), `${repository.done} completed all-time`];
  const trustStatus = repository.trust.visibility === "public"
    ? "GitHub reports this repository is public."
    : repository.trust.visibility === "private"
      ? "GitHub reports this repository is private; the public-source safeguards are not required."
      : "Repository visibility is uncertain; public-repository safeguards cannot be confirmed.";
  return (
    <article class="repository-detail">
      <header class={`repository-detail-header repo-color-${repository.color}`}>
        <a class="repository-back-link" href="/repositories">‹ Repositories</a>
        <p class="repository-detail-kind"><i class="repository-dot" aria-hidden="true" /> Repository</p>
        <h2>{repository.id}</h2>
        <p class="repository-address">{addressUrl ? <a href={addressUrl}>{repository.address}</a> : repository.address} · <span role="img" aria-label={repository.health === "healthy" ? "Healthy" : "Degraded"}>{repository.health === "healthy" ? "✓ Healthy" : "! Degraded"}</span></p>
        {repository.pause && <p class="repository-paused-detail"><strong>Paused</strong> by {repository.pause.actor} <LocalTime value={repository.pause.pausedAt} />{repository.pause.reason && <> · {repository.pause.reason}</>}</p>}
        {repository.lastReconciledAt && <p class="repository-last-checked">Last checked <RelativeTime value={repository.lastReconciledAt} /></p>}
        {repository.error && <p class="repository-error">{repository.error}</p>}
      </header>
      <section><h3>Environment</h3><p>{repository.environment?.status === "failed" ? "Failing" : repository.environment?.status === "healthy" ? "Healthy" : "Not checked yet"}{repository.environment?.checkedAt && <> · last checked <RelativeTime value={repository.environment.checkedAt} /></>}</p>{repository.environment && repository.environment.problems.length > 0 && <ul class="repository-environment-problems">{repository.environment.problems.map((problem) => <li key={`${problem.prerequisite}:${problem.workerId}`}><strong>{problem.prerequisite}</strong>: {problem.detail}</li>)}</ul>}</section>
      <section><h3>Line</h3><p>{line.join(" · ")}</p><p class="repository-empty">Completed all-time includes completed roll-up parents; Last 30 days counts deliveries only.</p></section>
      <section><h3>Now</h3>{repository.items.length > 0 ? <><p>{repository.capacity.busy} of {repository.capacity.slots} run slots busy</p><ol class="repository-items">{repository.items.map((item) => <li key={item.number}><a href={issueHref(repository.id, item.number)}>#{item.number} {item.title}</a><span>{item.stage ?? "Backlog"} · {item.state}</span></li>)}</ol></> : <p class="repository-empty">No work is in progress.</p>}</section>
      <section><h3>Recently delivered</h3>{repository.deliveries.length > 0 ? <ol class="repository-items">{repository.deliveries.map((delivery) => <li key={delivery.number}><a href={issueHref(repository.id, delivery.number)}>#{delivery.number} {delivery.title}</a><time dateTime={delivery.deliveredAt} data-local-time>…</time></li>)}</ol> : <p class="repository-empty">Nothing has been delivered yet.</p>}</section>
      <section><div class="repository-section-heading"><h3>Setup</h3>{canManageDashboard(model) && <div class="repository-actions"><form class="repository-sync" method="post" action={`${repositoryHref(repository.id)}/sync`} data-repository-sync><input type="hidden" name="csrf" value={model.csrfToken} /><button type="submit" class="action-button action-button--secondary" data-repository-sync-submit>Sync now</button></form>{repository.pause ? <form method="post" action={`${repositoryHref(repository.id)}/resume`}><input type="hidden" name="csrf" value={model.csrfToken} /><button type="submit" class="action-button action-button--secondary">Resume repository</button></form> : <form method="post" action={`${repositoryHref(repository.id)}/pause`}><input type="hidden" name="csrf" value={model.csrfToken} /><label>Pause reason <input name="reason" maxLength={500} /></label><button type="submit" class="action-button action-button--secondary">Pause repository</button></form>}</div>}</div>{canManageDashboard(model) && <p class="repository-sync-status" role="status" data-repository-sync-status>Sync now reads every issue, permission, relationship and pull request again, for changes GitHub sends no webhook for.</p>}<dl class="repository-facts"><dt>Pipeline</dt><dd>{repository.setup.pipeline}</dd><dt>Base branch</dt><dd>{repository.setup.baseBranch}</dd><dt>Item source</dt><dd>{repository.setup.itemProvider} · {repository.setup.itemSync}{repository.setup.webhooks ? ` (${repository.setup.webhooks === "healthy" ? "deliveries healthy" : "deliveries stopped arriving: check the webhook"})` : ""}</dd><dt>GitHub calls, last hour</dt><dd>{repository.setup.githubCalls.total}{repository.setup.githubCalls.bySource.length > 0 ? ` (${repository.setup.githubCalls.bySource.map((entry) => `${entry.source} ${entry.count}`).join(", ")})` : ""}</dd><dt>Slots</dt><dd>{repository.capacity.busy} of {repository.capacity.slots}</dd><dt>CI</dt><dd>{repository.setup.ciProvider ?? "None"} · {repository.setup.ciMode}</dd><dt>System labels</dt><dd>{repository.setup.systemLabels.length > 0 ? repository.setup.systemLabels.join(", ") : "None"}</dd>{restricted && <><dt>Local folder</dt><dd>{restricted.folder}</dd><dt>Agent egress hosts</dt><dd>{restricted.agentEgressHosts.length > 0 ? restricted.agentEgressHosts.join(", ") : "None"}</dd></>}</dl></section>
      <section><h3>Last 30 days</h3><a href={`/reports/${encodeURIComponent(repository.id)}?period=30d`}>Full report →</a><dl class="repository-facts"><dt>Delivered</dt><dd>{repository.report30d.delivered}</dd><dt>Tokens</dt><dd>{repository.report30d.inputTokens.toLocaleString()} in · {repository.report30d.outputTokens.toLocaleString()} out</dd><dt>Agent time</dt><dd>{Math.round(repository.report30d.agentMs / 60_000).toLocaleString()} min</dd></dl></section>
      <section><h3>Public repository trust</h3><p>{trustStatus}</p><dl class="repository-facts"><dt>Default permission threshold</dt><dd>{repository.trust.permissionThreshold}</dd><dt>Extra trusted logins</dt><dd>{repository.trust.extraTrustedLogins.length > 0 ? repository.trust.extraTrustedLogins.join(", ") : "None"}</dd><dt>Ignored inputs</dt><dd><ul class="repository-trust-list">{repository.trust.ignoredInputCategories.map((category) => <li key={category}>{category}</li>)}</ul></dd></dl>{repository.skippedReviewItems.length > 0 ? <p class="repository-empty">Ignored native reviews: {repository.skippedReviewItems.map((item, index) => <span key={item.number}>{index > 0 && ", "}<a href={issueHref(repository.id, item.number, "journey")}>#{item.number} {item.title} Journey history</a> ({item.count})</span>)}</p> : <p class="repository-empty">No ignored native reviews have been recorded. Their text is never shown here.</p>}{repository.trust.warning && <p class="repository-error">Source checks uncertain: {repository.trust.warning}</p>}</section>
    </article>
  );
}

function AgentPanel({ model }: { model: DashboardViewModel }) {
  const steering = model.steering;
  const selected = steering.selected;
  const running = selected?.status === "running";
  const unusable = steering.enabled && Boolean(steering.problem);
  return (
    <section class="agent-panel" data-steering-run={running ? selected.id : undefined}>
      <header class="section-heading agent-heading">
        <div>
          <h2>Operator</h2>
          {unusable
            ? <p class="agent-problem" role="alert"><strong>The Operator cannot work.</strong> {steering.problem}. Point web.steering.agent at an agent on a Codex or Claude Code runner.</p>
            : <p>{steering.enabled ? `Connected to ${steering.agent}. Ask the operator to inspect or change the system.` : "No operator is configured."}</p>}
          {steering.latestFailure && <p class="agent-failure" role="status"><strong>The latest Operator run failed:</strong> {steering.latestFailure}</p>}
        </div>
        {selected && <span class={`run-status run-status--${selected.status}`}>{selected.status}</span>}
      </header>
      <div class="agent-layout">
        <div class="agent-main">
          <ol class="agent-events" id="steering-events" data-next-sequence={(selected?.events.at(-1)?.sequence ?? 0) + 1} aria-live="polite">
            {selected?.events.map((event) => (
              <li class={`agent-event agent-event--${event.type}`} data-sequence={event.sequence} key={event.sequence}>
                <span class="agent-event-role">{event.type === "user" ? "You" : event.type === "report" ? "Report" : "Operator"}</span>
                <Markdown text={event.text} />
                <LocalTime value={event.createdAt} />
              </li>
            ))}
          </ol>
          {!selected && <p class="agent-empty">No conversation yet. Send a concrete request below.</p>}
          {canManageDashboard(model) && <form class="agent-compose" method="post" action="/steering">
            <input type="hidden" name="csrf" value={model.csrfToken} />
            <label for="steering-prompt">Request</label>
            <textarea id="steering-prompt" name="prompt" maxLength={12000} rows={5} required disabled={!steering.enabled || unusable || running} placeholder="For example: inspect why issue #152 is blocked and fix any clear Conveyor configuration problem." />
            <div class="compose-actions">
              <span>{running ? "Wait for the current agent to finish." : "The final response is retained as a report."}</span>
              <button type="submit" class="action-button action-button--primary" disabled={!steering.enabled || unusable || running}>Send to operator</button>
            </div>
          </form>}
        </div>
        {steering.recent.length > 0 && (
          <aside class="agent-history" aria-label="Recent operator runs">
            <h3>Recent</h3>
            <ol>{steering.recent.map((run) => <li key={run.id}><a href={`/operator/runs/${encodeURIComponent(run.id)}`} class={selected?.id === run.id ? "history-active" : undefined}><LocalTime value={run.startedAt} /><small>{run.status}</small></a></li>)}</ol>
          </aside>
        )}
      </div>
    </section>
  );
}

function About({ build = BUILD }: { build?: DashboardViewModel["build"] }) {
  const preOne = build.version.startsWith("0.");
  return (
    <section class="panel about" aria-labelledby="about-heading">
      <header class="section-heading">
        <div>
          <h2 id="about-heading">About</h2>
          {preOne && <p>Conveyor {build.version} is pre-1.0 software.</p>}
        </div>
      </header>
      <dl class="about-facts">
        <dt>Version</dt><dd>Version {build.version}</dd>
        <dt>Build</dt><dd>{build.commit === "development" ? "Development build" : `Commit ${build.commit.slice(0, 12)}`}{build.builtAt ? `, built ${build.builtAt}` : ""}, Bun {build.runtime}</dd>
        <dt>Source</dt><dd><a href="https://github.com/Abaniumbay/conveyor" target="_blank" rel="noopener noreferrer">github.com/Abaniumbay/conveyor</a></dd>
        <dt>Contributors</dt><dd>Conveyor contributors</dd>
        <dt>License</dt><dd>MIT license</dd>
      </dl>
    </section>
  );
}

function Attention({ model }: { model: DashboardViewModel }) {
  const column = model.attention;
  return (
    <section class="panel" aria-labelledby="attention-heading">
      <header class="section-heading"><div><h2 id="attention-heading">Label problems</h2><p>These enrolled issues have a missing, unknown, or conflicting stage label.</p></div><span class="count" aria-label={`${column.totalIssues} issues`}>{column.totalIssues}</span></header>
      {column.issues.length > 0
        ? <ol class="attention-grid">{column.issues.map((issue) => <li key={issue.id}><IssueCard issue={issue} /></li>)}</ol>
        : <p class="empty">No label inconsistencies</p>}
      <Pagination column={column} view="attention" />
    </section>
  );
}

function RunnerStatus({ model }: { model: DashboardViewModel }) {
  const { runnerCount, runnerCapacity, runs } = model.activeWork;
  return (
    <details class="runner-status">
      <summary><strong>{runnerCount} of {runnerCapacity}</strong> runners</summary>
      <div class="header-popover">
        <h2>Active work</h2>
        <ActiveWorkList runs={runs} />
      </div>
    </details>
  );
}

function ActiveWorkList({ runs }: { runs: DashboardViewModel["activeWork"]["runs"] }) {
  return runs.length > 0
    ? <ul>{runs.map((run) => (
      <li key={run.id}>
        <a href={issueHref(run.repository, run.issueNumber)}>
          <span class={`active-work-repository repo-color-${run.repositoryColor}`}>
            <i class="repository-dot" aria-hidden="true" />
            <span class="active-work-repository-id">{run.repository}</span>
          </span>
          <strong>#{run.issueNumber} {run.issueTitle}</strong>
          <span>{run.stageId} · <LocalTime value={run.startedAt} /></span>
          {run.machine && <span class="active-work-machine" title={run.machine}>on <strong>{run.machine}</strong></span>}
        </a>
      </li>
    ))}</ul>
    : <p>No issue is being worked on right now.</p>;
}

const workerHref = (name: string) => `/workers/${encodeURIComponent(name)}`;

/** How many workers are connected, and how many of their slots are taken. */
function workersLine(workers: NonNullable<DashboardViewModel["workers"]>): string {
  const connected = workers.filter(({ presence }) => presence !== "lost");
  const slots = connected.reduce((total, { slots }) => total + (slots ?? 0), 0);
  const taken = connected.reduce((total, { leases }) => total + leases, 0);
  return `${connected.length} of ${workers.length} workers connected, ${taken} of ${slots} slots in use`;
}

const stepEnding = { done: "done", failed: "failed", interrupted: "interrupted", lost: "lost with the worker" } as const;

const timelineLabel = { connected: "Connected", lost: "Lost", drained: "Drained", resumed: "Resumed" } as const;

/** A worker, the steps it ran and what happened to it, the newest first. */
function WorkerPage({ page, clock }: { page: WorkerPageViewModel; clock?: string | undefined }) {
  const { worker } = page;
  return (
    <section class="worker-page" aria-label={`Worker ${worker.name}`}>
      <h2>{worker.name}</h2>
      <p class="worker-page-state">{worker.presence === "lost" ? "Not connected" : worker.presence === "draining" ? "Draining" : "Connected"} since <LocalTime value={worker.since} />{worker.architecture === null ? "" : ` · ${worker.architecture}`}</p>
      <WorkerLoadSections load={worker.load} now={clock ?? page.now} history={page.history} />
      <h3>Steps it ran</h3>
      {page.steps.length === 0 ? <p>{worker.name} ran no steps yet.</p> : <ul class="worker-steps">{page.steps.map((step) => (
        <li key={step.id} class="worker-step" data-step={step.id}>
          {step.repository !== null && step.issueNumber !== null
            ? <a href={issueHref(step.repository, step.issueNumber)}>{step.repository} #{step.issueNumber}</a>
            : <span>An item that left</span>}
          <span class="worker-step-what">{step.stageId} · {step.stepId ?? "agent run"}</span>
          <span class="worker-step-time"><LocalTime value={step.startedAt} />{step.durationMs === null ? "" : ` · ${formatDuration(step.durationMs)}`}</span>
          <strong class={`worker-step-ending worker-step-ending--${step.outcome ?? "running"}`}>{step.outcome === null ? "running" : stepEnding[step.outcome]}</strong>
        </li>
      ))}</ul>}
      <h3>Timeline</h3>
      {page.timeline.length === 0 ? <p>Nothing is recorded yet.</p> : <ul class="worker-timeline">{page.timeline.map((entry, index) => (
        <li key={index} class={`worker-timeline-entry worker-timeline-entry--${entry.kind}`}>
          <strong>{entry.kind === "releaseChanged" ? "Release changed" : timelineLabel[entry.kind]}</strong>
          {entry.kind === "releaseChanged" && <span class="worker-timeline-release"> {entry.from} → {entry.to}</span>}
          {" "}<LocalTime value={entry.at} />
        </li>
      ))}</ul>}
      {page.nextBefore !== null && <p class="worker-older"><a href={`${workerHref(worker.name)}?before=${encodeURIComponent(page.nextBefore)}`}>Older steps</a></p>}
    </section>
  );
}

function Workers({ model }: { model: DashboardViewModel }) {
  if (!model.workers) return null;
  const presence = { connected: "Connected", draining: "Draining", lost: "Not connected" } as const;
  return (
    <section class="worker-list" aria-label="Workers">
      <CoordinatorRow status={model.status} summary={workersLine(model.workers)} />
      {model.workers.length === 0 ? <p>No worker has joined.</p> : <ul>{model.workers.map((worker) => (
        <li key={worker.id}>
          <a href={workerHref(worker.name)}><strong>{worker.name}</strong></a>{" "}
          <span>{presence[worker.presence]} since <LocalTime value={worker.since} />{worker.slots === null ? "" : ` · ${worker.jobs.length} of ${worker.slots} jobs · ${worker.architecture}`}{worker.drained ? " · takes no new jobs" : ""}</span>
          {canManageDashboard(model) && <form method="post" action={`/workers/${encodeURIComponent(worker.name)}/${worker.drained ? "resume" : "drain"}`} data-worker-drain>
            <input type="hidden" name="csrf" value={model.csrfToken} />
            <button type="submit" class="action-button action-button--secondary" aria-label={`${worker.drained ? "Resume" : "Drain"} ${worker.name}`} title={worker.drained ? "Let it take jobs again" : "Let it finish its jobs and take no new ones"}>{worker.drained ? "Resume" : "Drain"}</button>
            <span role="status" data-form-status />
          </form>}
          <LatestLoad load={worker.load} now={model.now} />
          <Problems problems={worker.problems} />
          {worker.jobs.length > 0 && <ul>{worker.jobs.map((job) => (
            <li key={job.id}>{job.repository}{job.issueNumber === null ? "" : ` #${job.issueNumber}`} · {job.stageId} · {job.stepId} since <LocalTime value={job.since} /></li>
          ))}</ul>}
        </li>
      ))}</ul>}
    </section>
  );
}

function HarnessUsage({ model }: { model: DashboardViewModel }) {
  if (model.harnessUsage.length === 0) return null;
  const names = { fiveHour: "5-hour", weekly: "weekly" } as const;
  return (
    <div class="harness-usage" aria-label="Harness usage remaining">
      {model.harnessUsage.map((harness) => (
        <section class="harness-quota" key={harness.id} aria-label={`${harness.name} usage`}>
          <strong>{harness.name}</strong>
          {Object.entries(names).map(([key, label]) => {
            const window = harness.windows[key as keyof typeof names];
            if (!window) return null;
            const remaining = Math.floor(window.remaining);
            const stale = Date.parse(window.resetsAt) <= Date.now();
            return (
              <span
                class={`quota-window${!stale && remaining < 10 ? " quota-window--low" : ""}${stale ? " quota-window--stale" : ""}`}
                data-quota-window
                data-reset-at={window.resetsAt}
                data-reported-at={window.reportedAt}
                data-remaining={remaining}
                data-window-name={label}
                tabIndex={0}
                aria-label={`${harness.name} ${label} usage`}
                key={key}
              >
                <span class="quota-value">{stale ? "Stale" : `${remaining}% left`}</span>
                {!stale && remaining < 10 && <span class="quota-low-label">Low capacity</span>}
                <span class="quota-countdown" data-countdown>{stale ? "stale" : "resets in —"}</span>
                <span class="quota-window-details"><span data-reset-detail></span><br /><span data-reported-detail></span></span>
              </span>
            );
          })}
          {Object.keys(harness.windows).length === 0 && <span class="quota-unavailable">Usage unavailable</span>}
        </section>
      ))}
    </div>
  );
}

function ThemeControl() {
  return (
    <details class="theme-control" data-theme-control>
      <summary><span class="sr-only">Colour theme: </span><strong data-theme-label>System</strong></summary>
      <div class="header-popover theme-popover">
        <h2>Theme</h2>
        <ThemeOptions />
      </div>
    </details>
  );
}

function ThemeOptions() {
  return <div class="theme-options">
    {(["system", "light", "dark"] as const).map((theme) => (
      <button type="button" data-theme-choice={theme} aria-pressed={theme === "system" ? "true" : "false"} key={theme}>
        {theme[0]!.toUpperCase()}{theme.slice(1)}
      </button>
    ))}
  </div>;
}

function MobileSystemControls({ model }: { model: DashboardViewModel }) {
  const { runnerCount, runnerCapacity, runs } = model.activeWork;
  return <div class="mobile-system-controls" data-theme-control>
    <p><strong>{runnerCount} of {runnerCapacity}</strong> runners</p>
    {runs.length > 0 && <section class="mobile-active-work"><h3>Active work</h3><ActiveWorkList runs={runs} /></section>}
    <HarnessUsage model={model} />
    <p class="mobile-total-usage" title={model.totalUsage}>{model.totalUsage}</p>
    <a class="header-link" href="/settings/notifications">Notifications</a>
    <section class="mobile-theme-options" aria-label="Theme">
      <h3>Theme</h3>
      <ThemeOptions />
    </section>
  </div>;
}

/** The view's name for the document title, which it returns to when an item's details are closed. */
export function viewTitle(model: DashboardViewModel): string {
  if (model.view === "repository") return model.repositoryId ?? "Repository";
  if (model.view === "worker") return model.workerPage?.worker.name ?? "Worker";
  if (model.view === "reports" && model.report?.repository) return `Reports · ${model.report.repository}`;
  const names: Record<Exclude<DashboardView, "repository" | "worker">, string> = {
    board: "Board",
    graph: "Graph",
    recent: "Recent",
    attention: "Label problems",
    agent: "Operator",
    team: "Team",
    reports: "Reports",
    repositories: "Repositories",
    about: "About",
    accounts: "Accounts",
    profile: "Profile",
    notifications: "Notifications",
  };
  return names[model.view];
}

function DrainingNotice({ draining }: { draining: DashboardViewModel["draining"] }) {
  if (!draining) return null;
  return <section class="drain-notice" role="status" aria-live="polite" aria-label="Service is draining">
    <strong class="drain-notice-title">Draining</strong>
    <div class="drain-notice-content">
      <span>New work is paused. Work already running continues.</span>
      <span class="drain-notice-reason">Reason: {draining.reason}</span>
      {draining.upgrade && <span class="drain-notice-upgrade">Target version: {draining.upgrade.version} <a href={draining.upgrade.releaseUrl}>View release {draining.upgrade.version}</a></span>}
    </div>
  </section>;
}

/** Everything inside the page body, as the dashboard application renders it. */
export function DashboardBody({ model }: { model: DashboardViewModel }) {
  const canManage = canManageDashboard(model);
  let content: ComponentChildren;
  // A view that loads its own data shows that it is loading, never another view in the meantime.
  if (model.viewStatus === "loading") content = <p class="details-empty status--loading" role="status" aria-live="polite">Loading {viewTitle(model)}…</p>;
  else if (model.viewStatus === "failed") content = <p class="details-empty" role="alert">{viewTitle(model)} could not be loaded. Trying again…</p>;
  else if (model.view === "graph") content = <Graph model={model} />;
  else if (model.view === "recent" && model.recent) content = <Recent model={model} />;
  // The browser application loads Recent's page after the view appears.
  else if (model.view === "recent") content = <p class="details-empty status--loading" role="status" aria-live="polite">Loading recent activity…</p>;
  else if (model.view === "attention") content = <Attention model={model} />;
  else if (model.view === "agent") content = <AgentPanel model={model} />;
  else if (model.view === "team") content = <Team agents={model.team ?? []} />;
  else if (model.view === "reports" && model.report) content = <Reports report={model.report} csrfToken={model.csrfToken} canCorrect={canManageDashboard(model)} />;
  else if (model.view === "repositories") content = <Repositories model={model} />;
  else if (model.view === "repository") content = <RepositoryDetail model={model} />;
  else if (model.view === "worker" && model.workerPage) content = <WorkerPage page={model.workerPage} clock={model.now} />;
  else if (model.view === "about") content = <About {...(model.build ? { build: model.build } : {})} />;
  else if (model.view === "accounts") content = <Accounts accounts={model.accounts ?? []} csrfToken={model.csrfToken} />;
  else if (model.view === "profile" && model.account) content = <Profile account={model.account} csrfToken={model.csrfToken} />;
  else if (model.view === "notifications" && model.notifications) content = <Notifications preferences={model.notifications} csrfToken={model.csrfToken} />;
  else content = <Board model={model} />;
  return (
    <>
    <a class="skip-link" href="#content">Skip to content</a>
    <main class="dashboard">
      <div class="dashboard-sticky">
        <header class="dashboard-header">
          <h1 class="wordmark"><a href="/board">Conveyor</a></h1>
          <details class="server-status" data-server-status>
            <summary aria-label="Connection state: Connecting"><span class="server-dot" aria-hidden="true" /><strong class="connection-state" data-connection-state>Connecting</strong><a data-session-sign-in hidden>Sign in again</a><span class="server-storage-warning" data-storage-warning hidden><span aria-hidden="true">!</span><span class="sr-only">Storage pressure warning</span></span></summary>
          <div class="header-popover server-popover">
            <h2>System</h2>
            <p data-server-metrics>Waiting for server status…</p>
            <p class="updated"><span>Dashboard updated</span> <LocalTime value={model.updatedAt} /></p>
            <Workers model={model} />
            <MobileSystemControls model={model} />
          </div>
          </details>
          <a href="/board#needs-you-heading" class="needs-you-link"><i class="andon andon--stop" aria-hidden="true" /><span><strong>{needsYouItems(model).total}</strong> {needsYouItems(model).total === 1 ? "needs" : "need"} you</span></a>
          <StickyFilterSummary model={model} />
          <span class="header-desktop-control"><RunnerStatus model={model} /></span>
          <span class="header-desktop-control"><HarnessUsage model={model} /></span>
          <span class="total-usage header-desktop-control" title={model.totalUsage}>{model.totalUsage}</span>
          <span class="header-desktop-control"><ThemeControl /></span>
          <a class={`header-link header-desktop-control${model.view === "notifications" ? " header-link--active" : ""}`} href="/settings/notifications" aria-current={model.view === "notifications" ? "page" : undefined}>Notifications</a>
          <details class="account-menu">
          <summary aria-label={`Account menu for ${model.account?.username ?? "user"}`}><span class="account-avatar">{model.account?.avatar ?? "🐼"}</span><span class="account-username">{model.account?.username}</span></summary>
          <div class="header-popover account-popover">
            <a href="/profile" class={model.view === "profile" ? "account-menu-link account-menu-link--active" : "account-menu-link"} aria-current={model.view === "profile" ? "page" : undefined}>Profile</a>
            {canManageDashboard(model) && <a href="/accounts" class={model.view === "accounts" ? "account-menu-link account-menu-link--active" : "account-menu-link"} aria-current={model.view === "accounts" ? "page" : undefined}>Accounts</a>}
            <a href="/about" class={model.view === "about" ? "account-menu-link account-menu-link--active" : "account-menu-link"} aria-current={model.view === "about" ? "page" : undefined}>About Conveyor</a>
            <form class="logout-form" method="post" action="/logout"><input type="hidden" name="csrf" value={model.csrfToken} /><input type="hidden" name="pushEndpoint" value="" /><button class="logout action-button action-button--secondary" type="submit">Sign out</button></form>
          </div>
          </details>
        </header>
        <DrainingNotice draining={model.draining} />
        <Navigation model={model} />
      </div>
      {model.systemWarnings.length > 0 && <section class="system-warnings" role="alert"><h2>System attention</h2><ul>{model.systemWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul></section>}
      <div class="content-anchor" id="content" tabIndex={-1} />
      {model.view === "board" && <><RepositoryWarnings model={model} /><NeedsYou model={model} /><Line model={model} /><BoardFilters model={model} /></>}
      {content}
      {model.selectedIssue && (
        <DetailsDialog
          issue={model.selectedIssue}
          id={`selected-issue-${model.selectedIssue.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-${model.selectedIssue.number}`}
          selected
          canManage={canManageDashboard(model)}
        />
      )}
      <div class="page-loader" role="status" aria-live="polite"><span />Loading…</div>
    </main>
    <p class="sr-only" role="status" data-route-announcer />
    </>
  );
}

/** Sets what the board holds before it renders. */
export function prepareDashboardRender(model: DashboardViewModel): void {
  boardLinks = boardLinksOf(model);
}

export type { DashboardViewModel, IssueCardViewModel, QuestionViewModel, StageColumnViewModel } from "./types";
