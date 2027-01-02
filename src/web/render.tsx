import { createContext, Fragment, type ComponentChildren } from "preact";
import { useContext, useState } from "preact/hooks";
import { Reports } from "./report-page";
import { currentWindows, StatusPage } from "./status-page";

import { SectionScope, SummarySection, plural, sectionDomId } from "./disclosure";
import { IndicatorChips, IndicatorDetails } from "./indicators";
import { Team } from "./agent-pages";
import { AgentAvatar } from "./avatar";
import { chevronIcon, HeadedPanel } from "./fold-panel";
import type { StopExplanationView } from "../core/stop-explanation";
import { formatDuration, reasonSummary } from "./format";
import { WorkerLoadSections } from "./worker-load";
import { renderSafeMarkdown } from "./markdown";
import type {
  DashboardView,
  DashboardViewModel,
  IssueCardViewModel,
  IssueTodosViewModel,
  GroupViewModel,
  IssueCriterionViewModel,
  IssueTestPlanViewModel,
  IssueRelationViewModel,
  OperatorDecisionViewModel,
  RecentActivityEventViewModel,
  RecentActivityType,
  RepositoryDashboardSummary,
  SetupRepositoryViewModel,
  SetupGateViewModel,
  SetupStageViewModel,
  SetupStepViewModel,
  SetupViewModel,
  StageActorViewModel,
  StageColumnViewModel,
  WorkerPageViewModel,
} from "./types";

function safeUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function criterionState(criterion: IssueCriterionViewModel): { label: string; hint: string; className: string } {
  if (criterion.manual) return { label: "Manual", hint: "Checked by a person, not by a test", className: "criterion-state--manual" };
  if (criterion.approved) return { label: "Approved", hint: "The reviewer approved it", className: "criterion-state--approved" };
  if (criterion.tests.length > 0) return { label: "Tests linked", hint: "Tests are linked; waiting for the reviewer", className: "criterion-state--tests-linked" };
  return { label: "Waiting", hint: "No linked test and no approval yet", className: "criterion-state--waiting" };
}

/** The state's icon: a tick once approved, a hollow tick while only tests are linked, a dashed ring for manual, an empty ring while waiting. */
function CriterionIcon({ className }: { className: string }) {
  const tick = <path d="M7.5 12.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />;
  return (
    <svg class="criterion-state-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      {className === "criterion-state--manual"
        ? <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 3" />
        : className === "criterion-state--waiting"
        ? <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2" />
        : <><circle cx="12" cy="12" r="10" class="criterion-state-disc" />{tick}</>}
    </svg>
  );
}

function issueHref(repository: string, number: number, tab?: "conversation" | "journey" | "logs"): string {
  const suffix = tab ? `/${tab}` : "";
  return `/issues/${encodeURIComponent(repository)}/${number}${suffix}`;
}

function viewHref(view: DashboardView): string {
  if (view === "recent") return "/activity";
  if (view === "setup") return "/setup";
  if (view === "team") return "/team";
  if (view === "reports") return "/reports";
  if (view === "repositories") return "/repositories";
  if (view === "status") return "/status";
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

export type DetailTab = "summary" | "delivery" | "conversation" | "journey" | "activity";

/** The browser application's live details: the selected tab and the content of the loaded tabs. */
export interface LiveDetails {
  tab: DetailTab;
  description: ComponentChildren;
  usage: ComponentChildren;
  conversation: ComponentChildren;
  journey: ComponentChildren;
  activity: ComponentChildren;
}

/** The application provides each open item's tabs; without it (a test rendering a page) they are empty and Item is shown. */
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

function DetailsDialog({ issue, id, selected = false, canManage = false, question = null }: { issue: IssueCardViewModel; id: string; selected?: boolean; canManage?: boolean; question?: DashboardViewModel["questions"][number] | null }) {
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
  const deliveryId = `${id}-delivery`;
  const stopped = Boolean(issue.blocked || issue.stopExplanation);
  const hasFields = Boolean(issue.issueType) || issue.issueFields.length > 0;
  const hasGates = Boolean(issue.manualGates && issue.manualGates.length > 0);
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
            {url && <a class="details-source-link" href={url} target="_blank" rel="noopener noreferrer">Open issue source ↗</a>}
          </p>
          <h2 id={`${id}-title`}>{issue.title}</h2>
        </div>
        <div class="details-header-actions">
          <form method="dialog"><button class="dialog-close" aria-label="Close issue details">{closeIcon}</button></form>
        </div>
      </header>
      <nav class="details-tabs" aria-label="Issue detail sections" role="tablist">
        <button type="button" role="tab" id={`${summaryId}-tab`} aria-controls={summaryId} {...tabProps("summary")} data-detail-tab="summary">Item</button>
        <button type="button" role="tab" id={`${deliveryId}-tab`} aria-controls={deliveryId} {...tabProps("delivery")} data-detail-tab="delivery">Delivery</button>
        <button type="button" role="tab" id={`${conversationId}-tab`} aria-controls={conversationId} {...tabProps("conversation")} data-detail-tab="conversation">Conversation</button>
        <button type="button" role="tab" id={`${journeyId}-tab`} aria-controls={journeyId} {...tabProps("journey")} data-detail-tab="journey">Journey</button>
        <button type="button" role="tab" id={`${activityId}-tab`} aria-controls={activityId} {...tabProps("activity")} data-detail-tab="activity"><span class="tab-wide">Technical logs</span><span class="tab-narrow" aria-hidden="true">Logs</span></button>
      </nav>
      <section id={summaryId} role="tabpanel" aria-labelledby={`${summaryId}-tab`} data-detail-panel="summary" hidden={hiddenUnless("summary")}>
        <SectionScope.Provider value={id}>
        <div class="item-layout">
        <aside class="item-side">
        <div class="item-overview">
          <div class="item-stage" data-item-stage>
            <span class="item-stage-label">Stage</span>
            <strong class="item-stage-name">
              {stageBadge?.icon && <span class="details-stage-icon" aria-hidden="true">{stageBadge.icon}</span>}
              {stageBadge?.name ?? "Not started"}
            </strong>
            <span class="details-status">
              <span class={`andon andon--${issueSignal(issue)}`} aria-hidden="true" />
              <span>{issue.waiting ? waitingStateWord(issue.waiting.kind) : stateWords(issue)}</span>
              {issue.promoted && <span class="issue-promoted-mark" data-promoted>· Promoted</span>}
              {issue.children.length > 0 && <span>· Roll-up</span>}
            </span>
          </div>
          {canManage && <ItemActions issue={issue} />}
        </div>
        {(issue.labels.length > 0 || hasFields) && <section class="item-section" aria-labelledby={`${id}-labels-heading`} data-source-labels>
          <h3 id={`${id}-labels-heading`}>Labels</h3>
          <div class="source-labels">
            {issue.issueType && <span class="source-label" data-issue-type>Type: {issue.issueType}</span>}
            {issue.issueFields.map((field) => <span class="source-label" key={field.name}>{field.name}: {field.value}</span>)}
            {issue.labels.map((label) => <span class="source-label" key={label}>{label}</span>)}
          </div>
        </section>}
        <Relationships issue={issue} />
        </aside>
        <div class="item-main">
        {question && <ItemQuestion question={question} id={id} canManage={canManage} csrfToken={issue.csrfToken ?? ""} />}
        <ApprovalBanner issue={issue} id={id} canManage={canManage} />
        {stopped && !(question && !issue.reason && !issue.stopExplanation) && <BlockingReasonSection issue={issue} id={id} canManage={canManage} />}
        <section class="item-section" aria-labelledby={`${id}-description-heading`}>
          <h3 id={`${id}-description-heading`}>Description</h3>
          {live?.description ?? null}
        </section>
        </div>
        </div>
        </SectionScope.Provider>
      </section>
      <section id={deliveryId} role="tabpanel" aria-labelledby={`${deliveryId}-tab`} data-detail-panel="delivery" hidden={hiddenUnless("delivery")}>
        <SectionScope.Provider value={id}>
        {(issue.closable || issue.noSplit) && <div class="details-status">
          {issue.closable && <span>Closable</span>}
          {issue.closable && issue.noSplit && <span>·</span>}
          {issue.noSplit && <span>No split</span>}
        </div>}
        {issue.approvalWarnings && issue.approvalWarnings.length > 0 && <ul class="issue-label-warnings" aria-label="Label warnings" data-approval-warnings>{issue.approvalWarnings.map((warning) => <li key={warning} class="issue-label-warning" role="alert">Warning: {warning}</li>)}</ul>}
        {issue.waiting && <WaitingLine issue={issue} className="waiting-detail" />}
        {!rollup && <CriteriaSection issue={issue} casesFor={casesFor} approvedCriteria={approvedCriteria} />}
        {strayCases.length > 0 && <TestPlanFallback cases={strayCases} />}
        {constraintCount > 0 && <ConstraintsSection groups={constraintGroups} count={constraintCount} />}
        <TodoChecklist issue={issue} />
        <NotesSection issue={issue} />
        {hasGates && issue.manualGates && <ManualGatesSection issue={issue} gates={issue.manualGates} canManage={canManage} />}
        <IndicatorDetails issue={issue} />
        <ItemFactsSection id={id} facts={facts} usage={live?.usage} />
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
          <label for={`${conversationId}-message`}>Message to the current or next agent <span>· shared with the next run</span></label>
          <div class="conversation-compose-row">
            <textarea id={`${conversationId}-message`} name="message" rows={2} maxLength={4000} required placeholder="Add context or steer the work…" />
            <button type="submit" class="action-button action-button--primary">Send</button>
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
            <h3 id={`${id}-full-result-title`} autoFocus tabIndex={-1}>Full result · #{issue.number}</h3>
            <form method="dialog"><button class="dialog-close" aria-label="Close full result">{closeIcon}</button></form>
          </header>
          <pre class="full-result-text">{issue.reason}</pre>
        </dialog>
      )}
    </dialog>
  );
}

const actionIcon = (path: string, filled = false) => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill={filled ? "currentColor" : "none"} stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d={path} /></svg>
);

/** One action on the item as an icon button; its name is its tooltip and its accessible name. */
function ItemAction({ form, url, label, icon }: { form: "pause" | "resume" | "promote" | "unpromote" | "resume-rollup"; url: string; label: string; icon: ComponentChildren }) {
  const attribute = (suffix: string) => ({ [`data-${form}-${suffix}`]: suffix === "url" ? url : true });
  return (
    <form class="item-action" {...attribute("form")} {...attribute("url")}>
      <button type="submit" class="icon-action" aria-label={label} data-tip={label} {...attribute("submit")}>{icon}</button>
      <span class="item-action-status" role="status" aria-live="polite" {...attribute("status")} />
    </form>
  );
}

/** Pause or resume the item, promote it or undo that, and resume a roll-up's wait for its children. */
function ItemActions({ issue }: { issue: IssueCardViewModel }) {
  const base = `/api/issues/${encodeURIComponent(issue.id)}`;
  return (
    <div class="item-actions" data-item-actions>
      {issue.promotable && !issue.promoted && <ItemAction form="promote" url={`${base}/promote`} label="Promote: take it before the others" icon={actionIcon("M6 12.5l6-6 6 6M6 18.5l6-6 6 6")} />}
      {issue.promoted && <ItemAction form="unpromote" url={`${base}/unpromote`} label="Undo promotion" icon={actionIcon("M9 14 4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3")} />}
      {issue.pausable && <ItemAction form="pause" url={`${base}/pause`} label="Pause" icon={actionIcon("M9 5v14M15 5v14")} />}
      {issue.resumable && <ItemAction form="resume" url={`${base}/resume`} label="Resume" icon={actionIcon("M8 5.5v13l10-6.5z", true)} />}
      {issue.resumableRollup && <ItemAction form="resume-rollup" url={`${base}/resume-waiting`} label="Resume waiting for children" icon={actionIcon("M3 12a9 9 0 1 0 3-6.7M3 4v5h5")} />}
    </div>
  );
}

function RelativeTime({ value }: { value: string }) {
  return <time dateTime={value} data-relative-time title={value} aria-label={value} tabIndex={0}>recently</time>;
}

/** The card's time: the current stage's working time (counting while the item is active) or a finished item's whole time. */
function CardTime({ issue }: { issue: IssueCardViewModel }) {
  const time = issue.stageTime;
  if (!time) return issue.stateChangedAt ? <RelativeTime value={issue.stateChangedAt} /> : null;
  return <time data-card-time data-seconds={time.seconds} dateTime={time.since} tabIndex={0}>recently</time>;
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
        <CardTime issue={issue} />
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
    <SummarySection name="manual-gates" class="criteria" title="Manual gate approvals" meta={`${waiting} waiting`} open>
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
  const explanation = issue.stopExplanation;
  return (
    <section class="stop-card" id={sectionDomId(id, "blocking-reason")} aria-labelledby={`${id}-stop-title`} data-blocking-reason>
      <header class="stop-card-header">
        <span class="stop-card-icon" aria-hidden="true">!</span>
        <div class="stop-card-heading">
          <p class="stop-card-kicker">{stoppedWord(issue)}</p>
          <h3 id={`${id}-stop-title`}>{issue.reason || explanation ? blockingHeadline(issue) : "No reason was recorded"}</h3>
        </div>
        {issue.reason && <button type="button" class="action-button action-button--secondary stop-card-full" data-full-result-open={`${id}-full-result`} aria-haspopup="dialog">Full result</button>}
      </header>
      {explanation
        ? <StopExplanation issue={issue} explanation={explanation} canManage={canManage} />
        : !issue.reason && <p class="stop-card-text">Conveyor received a stopped state, but no reason was recorded. Add the concrete blocker and required action in Conversation before resuming this item.</p>}
      {issue.stoppedRollup && <p class="stop-card-text">Children can keep running while this parent waits.</p>}
      {canManage && issue.retryable && !(explanation && explanation.options.length > 0) && <form class="stop-retry" data-retry-form data-retry-url={`/api/issues/${encodeURIComponent(issue.id)}/retry`}>
        <label for={`${id}-retry-note`}>{issue.retryTargetStage ? `Retry from ${issue.retryTargetStage}, with a note for the next attempt` : "Retry, with a note for the next attempt"}</label>
        <div class="stop-retry-row">
          <textarea id={`${id}-retry-note`} name="note" rows={1} maxLength={4000} placeholder="Optional note…" />
          <button type="submit" class="action-button action-button--secondary" data-retry-submit>Retry</button>
        </div>
        <span role="status" aria-live="polite" data-retry-status />
      </form>}
    </section>
  );
}

/** The word for how an item stopped, from its recorded state. */
function stoppedWord(issue: IssueCardViewModel): string {
  if (issue.state === "needs-intervention") return "Needs you";
  if (issue.state === "error") return "Failed";
  if (issue.state === "rejected") return "Turned down";
  return "Blocked";
}

/** What the item is doing now and what it used in all, as tiles, then where its time and tokens went stage by stage. */
function ItemFactsSection({ id, facts, usage }: { id: string; facts: { label: string; value: string }[]; usage?: ComponentChildren }) {
  return (
    <section class="item-section item-facts" aria-labelledby={`${id}-facts-heading`} data-item-facts>
      <h3 id={`${id}-facts-heading`}>Item facts</h3>
      {facts.length > 0 && <dl class="item-fact-tiles">
        {facts.map((fact) => <div class="item-fact-tile" key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
      </dl>}
      <h4 class="item-facts-subtitle">Time and usage by stage</h4>
      {usage ?? <p class="stage-usage-status">Usage by stage loads with the item.</p>}
    </section>
  );
}


function CriteriaSection({ issue, casesFor, approvedCriteria }: { issue: IssueCardViewModel; casesFor: (criterionId: string) => readonly { id: string; kind: string; proves: string }[]; approvedCriteria: number }) {
  const criteria = issue.acceptanceCriteria;
  return (
    <SummarySection name="acceptance-criteria" class="criteria" title="Acceptance criteria" meta={`${approvedCriteria} of ${criteria.length} approved`} open>
      {criteria.length > 0
        ? <ul class="criteria-list criterion-list">{criteria.map((criterion) => <CriterionRow key={criterion.id} criterion={criterion} cases={casesFor(criterion.id)} />)}</ul>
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
          <span class={`criterion-state ${state.className}`} title={state.hint}>
            <CriterionIcon className={state.className} />
            <span class="criterion-state-label">{state.label}</span>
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
    <SummarySection name="constraints" class="criteria test-plan-constraints" title="Constraints" meta={plural(count, "constraint")} open>
      {groups.map((group) => (
        <div key={group.label}><strong>{group.label}</strong><ul class="criteria-list">{group.items.map((item, index) => <li key={index}>{item}</li>)}</ul></div>
      ))}
    </SummarySection>
  );
}

function TestPlanFallback({ cases }: { cases: readonly (IssueTestPlanViewModel["cases"][number])[] }) {
  const groups = [...new Set(cases.map((testCase) => testCase.criterionId))].map((criterionId) => ({ id: criterionId, cases: cases.filter((testCase) => testCase.criterionId === criterionId) }));
  return (
    <SummarySection name="test-plan" class="criteria test-plan" title="Test plan" meta={plural(cases.length, "case")} open>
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

const TODO_MARKS = { done: "Done", in_progress: "In progress", pending: "Pending", skipped: "Skipped" } as const;

function TodoItems({ items }: { items: IssueTodosViewModel["items"] }) {
  return (
    <ol class="todo-list">
      {items.map((item) => (
        <li class={`todo todo--${item.status}`} key={item.id}>
          <span class="todo-mark" aria-label={TODO_MARKS[item.status]} />
          <span class="todo-text">{item.status === "skipped" && <span class="todo-skipped-label">Skipped · </span>}{item.text}</span>
          {item.note && <span class="todo-note">{item.note}</span>}
        </li>
      ))}
    </ol>
  );
}

function TodoChecklist({ issue }: { issue: IssueCardViewModel }) {
  const todos = issue.todos;
  const rounds = issue.todoRounds ?? [];
  if (!todos && rounds.length === 0) return null;
  const meta = todos
    ? `${todos.items.filter((item) => item.status === "done").length} of ${todos.total} done${todos.skipped > 0 ? `, ${todos.skipped} skipped` : ""} · ${todos.percent}%`
    : "no todos in this round";
  return (
    <SummarySection name="todos" class="todos" title="Todos" meta={meta} open>
      {todos && <TodoItems items={todos.items} />}
      {rounds.map((round, index) => (
        <details class="todo-round" key={index}>
          <summary>{`Earlier round ${index + 1} · ${plural(round.items.length, "todo")}`}</summary>
          <TodoItems items={round.items} />
        </details>
      ))}
    </SummarySection>
  );
}

const NOTE_KIND_LABELS = { decision: "Decision", "dead-end": "Dead end", "watch-out": "Watch out" } as const;

/** The notes agents left on the item: claims for later runs, shown as plain text. */
function NotesSection({ issue }: { issue: IssueCardViewModel }) {
  const notes = issue.notes;
  if (!notes || notes.length === 0) return null;
  return (
    <SummarySection name="notes" class="notes" title="Notes" meta={plural(notes.length, "note")}>
      <ol class="note-list">
        {notes.map((note) => (
          <li class={`note note--${note.kind}`} key={note.id}>
            <span class="note-kind">{NOTE_KIND_LABELS[note.kind]}</span>
            <span class="note-text">{note.text}</span>
            {note.paths.length > 0 && <ul class="note-paths">{note.paths.map((path) => <li key={path}>{path}</li>)}</ul>}
            <span class="note-meta">{note.author} · {note.stage} · <time dateTime={note.createdAt}>{note.createdAt}</time></span>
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

/** The State filter's answer: Needs attention gathers what is stopped and what waits for a person's input. */
function boardFilterState(issue: IssueCardViewModel): BoardState {
  return waitsForPerson(issue) ? "attention" : boardState(issue);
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
        {(issue.stageTime || (!issue.waiting && issue.stateChangedAt)) && <> · <CardTime issue={issue} /></>}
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
      <h2 id="line-heading" class="sr-only">The line</h2>
      <ol id="line-stations">
        {stations.map((station, index) => (
          <LineStation key={station.id} station={station} counts={tallies[index]!} chosen={chosen === station.id} feedsWork={(tallies[index + 1]?.working ?? 0) > 0} />
        ))}
      </ol>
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
        <h2 id={`${dialogId}-title`} autoFocus tabIndex={-1}>{station.icon && <span class="stage-emoji" aria-hidden="true">{station.icon} </span>}{station.name}</h2>
        <form method="dialog"><button type="submit" class="stage-dialog-close" aria-label="Close">{closeIcon}</button></form>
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

/** One row above the board: search, then the repositories, state and stage to show; each applies at once. */
function BoardFilters({ model }: { model: DashboardViewModel }) {
  const stations = boardStations(model);
  const active = stations.filter((station) => station.kind !== "done").flatMap((station) => station.issues);
  const byRepository = new Map<string, { count: number; attention: number }>();
  const byState: Record<BoardState, number> = { working: 0, waiting: 0, attention: 0 };
  for (const issue of active) {
    const entry = byRepository.get(issue.repository) ?? { count: 0, attention: 0 };
    entry.count++;
    if (boardState(issue) === "attention") entry.attention++;
    byState[boardFilterState(issue)]++;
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
          <summary><span class="filter-label">Repo<span class="filter-label-rest">sitory</span></span><b data-filter-repositories-label>{selected.size === 0 ? "All" : [...selected].join(", ")}</b>{chevronIcon}</summary>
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
            <a href="/setup#repositories" class="repository-filter-all">All repositories</a>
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

/** The Board: the search, the filters and the columns, always shown. */
function BoardSection({ model }: { model: DashboardViewModel }) {
  return (
    <section class="board-section" id="board-section" aria-label="Board" data-board-section>
      <BoardFilters model={model} />
      <Board model={model} />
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

type NeedsYouKind = "blocked" | "question" | "approval" | "follow-up";
const NEEDS_YOU_KIND: Record<NeedsYouKind, string> = { blocked: "Blocked", question: "Question", approval: "Approval needed", "follow-up": "Follow-up" };

interface NeedsYouEntry { kind: NeedsYouKind; id: string; repository: string; repositoryColor: number; number: number; title: string; why: string | null; since: string | null; opens: string | null }

/**
 * One Needs you entry: a small card edged red for a stop or blue for a call for a person, with its number, title and why.
 * A click opens where it is unblocked: the item's details, or for a question the answer dialog beside the card.
 */
function NeedsYouCard({ entry, children = null }: { entry: NeedsYouEntry; children?: ComponentChildren }) {
  return (
    <li class={`needs-you-item needs-you-item--${entry.kind} repo-color-${entry.repositoryColor}`} key={entry.id}>
      <article class={`issue needs-you-card needs-you-card--${entry.kind === "blocked" ? "blocked" : "input"} repo-color-${entry.repositoryColor}`} title={entry.repository} data-issue-id={entry.id} data-board-repository={entry.repository} data-number={entry.number} data-full-result-open={entry.opens ?? undefined}>
        <h3 class="issue-title"><button type="button" class="card-open" aria-haspopup="dialog"><span class="sr-only">{entry.repository} </span><span class="issue-number">#{entry.number}</span> {entry.title}</button></h3>
        <p class="needs-you-why">
          <span class={`needs-you-kind needs-you-kind--${entry.kind}`}>{NEEDS_YOU_KIND[entry.kind]}</span>
          {entry.why !== null && <span class="needs-you-reason" title={entry.why}>{entry.why}</span>}
          {entry.since && <span class="needs-you-since"><RelativeTime value={entry.since} /></span>}
        </p>
      </article>
      {children}
    </li>
  );
}

function issueEntry(kind: NeedsYouKind, issue: IssueCardViewModel, why: string | null, since: string | null = null): NeedsYouEntry {
  return { kind, id: issue.id, repository: issue.repository, repositoryColor: issue.repositoryColor, number: issue.number, title: issue.title, why, since, opens: null };
}

function stoppedWhy(issue: IssueCardViewModel): string | null {
  return issue.awaitingSource ? `Waiting for the source to show stage ${issue.awaitingSource.stage}` : needsYouReason(issue);
}

/** A question's card opens a dialog with the question, why it was asked and the answer form. */
function QuestionNeedsYou({ question, canManage, csrfToken }: { question: DashboardViewModel["questions"][number]; canManage: boolean; csrfToken: string }) {
  const dialogId = `needs-you-answer-${question.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const entry: NeedsYouEntry = { kind: "question", id: question.id, repository: question.repository, repositoryColor: question.repositoryColor, number: question.issueNumber, title: question.issueTitle, why: question.prompt, since: null, opens: dialogId };
  return (
    <NeedsYouCard entry={entry}>
      <dialog class="full-result needs-you-answer" id={dialogId} aria-labelledby={`${dialogId}-title`}>
        <header>
          <h3 id={`${dialogId}-title`} autoFocus tabIndex={-1}>Question · #{question.issueNumber} {question.issueTitle}</h3>
          <form method="dialog"><button class="dialog-close" aria-label="Close the question">{closeIcon}</button></form>
        </header>
        <p class="needs-you-prompt">{question.prompt}</p>
        <p class="needs-you-asked">{question.reason}</p>
        <QuestionHandover question={question} />
        <QuestionAnswer question={question} canManage={canManage} csrfToken={csrfToken} />
      </dialog>
    </NeedsYouCard>
  );
}

/** What the owner's last answer or retry of a group did for an item, as text. */
function GroupItemResult({ result }: { result: string | null }) {
  return result === null ? null : <span class="group-item-result" data-group-item-result>{result}</span>;
}

/**
 * Questions and stops with one cause as one Needs you entry: the cause, and in its dialog every item, one answer form for the
 * questions and one retry form for the stops. Every item gets its own result. Cause, titles and reasons are rendered as text.
 */
function GroupNeedsYou({ group, canManage, csrfToken }: { group: GroupViewModel; canManage: boolean; csrfToken: string }) {
  const dialogId = `needs-you-group-${group.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const route = encodeURIComponent(group.id);
  const words = `${group.items.length} ${group.items.length === 1 ? "item" : "items"}`;
  return (
    <li class="needs-you-item needs-you-item--group" key={group.id} data-group-id={group.id}>
      <article class="issue needs-you-card needs-you-card--input" data-full-result-open={dialogId}>
        <h3 class="issue-title" id={`${dialogId}-title`}><button type="button" class="card-open" aria-haspopup="dialog">{group.cause}</button></h3>
        <p class="needs-you-why">
          <span class="needs-you-kind needs-you-kind--group">One cause</span>
          <span class="needs-you-reason">{words}</span>
        </p>
      </article>
      <dialog class="full-result needs-you-answer needs-you-group" id={dialogId} aria-labelledby={`${dialogId}-title`}>
        <header>
          <h3>Items with one cause · {words}</h3>
          <form method="dialog"><button class="dialog-close" aria-label="Close the group">{closeIcon}</button></form>
        </header>
        <ul class="group-items" data-group-items>
          {group.items.map((item) => (
            <li class={`group-item repo-color-${item.repositoryColor}`} key={item.issueId} data-group-item={item.issueId}>
              <span class="group-item-title"><span class="sr-only">{item.repository} </span><span class="issue-number">#{item.number}</span> {item.title}</span>
              <span class="needs-you-kind">{item.kind === "question" ? "Question" : "Blocked"}</span>
              {item.detail !== null && <span class="group-item-detail">{item.detail}</span>}
              <GroupItemResult result={item.result} />
            </li>
          ))}
        </ul>
        {!canManage ? <p class="needs-you-asked">A superuser must answer or retry this group.</p> : <>
          {group.hasQuestions && <form class="needs-you-answer-form" method="post" action={`/groups/${route}/answer`} data-answer-form data-group-form>
            <input type="hidden" name="csrf" value={csrfToken} />
            <div class="question-answer-fields">
              {group.options.length > 0 && <fieldset class="question-options">
                <legend>Answer every question</legend>
                {group.options.map((option) => (
                  <label class="option" key={option.id}>
                    <input type="radio" name="answer" value={option.id} data-answer-choice />
                    <span class="option-copy"><span>{option.label}</span>{option.description !== undefined && <span class="option-description">{option.description}</span>}</span>
                  </label>
                ))}
              </fieldset>}
              {group.allowFreeText && <label class="free-text">Or write your own answer<input name="freeText" data-answer-free-text /></label>}
            </div>
            <p class="needs-you-asked">A question this answer does not fit stays open and is named in the result.</p>
            <button class="answer-button action-button action-button--primary" type="submit">Answer the group</button>
            <p class="answer-status" role="status" data-answer-status />
          </form>}
          {group.hasStops && <form class="needs-you-answer-form" method="post" action={`/groups/${route}/retry`} data-group-form data-group-retry>
            <input type="hidden" name="csrf" value={csrfToken} />
            <label for={`${dialogId}-note`}>Note for the agents, sent with the retry</label>
            <textarea id={`${dialogId}-note`} name="note" rows={1} maxLength={4000} placeholder="Optional…" />
            <button class="action-button action-button--primary" type="submit">Retry the group</button>
            <p class="answer-status" role="status" data-answer-status />
          </form>}
        </>}
        <ul class="group-results" data-group-results aria-live="polite" />
      </dialog>
    </li>
  );
}

/** A question in the item's own dialog: what the agent asks, why, and the answer form. */
function ItemQuestion({ question, id, canManage, csrfToken }: { question: DashboardViewModel["questions"][number]; id: string; canManage: boolean; csrfToken: string }) {
  return (
    <section class="ask-card" aria-labelledby={`${id}-question-title`} data-item-question>
      <header class="stop-card-header">
        <span class="stop-card-icon ask-card-icon" aria-hidden="true">?</span>
        <div class="stop-card-heading">
          <p class="stop-card-kicker">An agent asks</p>
          <h3 id={`${id}-question-title`}>{question.prompt}</h3>
        </div>
      </header>
      {question.reason && <p class="stop-card-text">{question.reason}</p>}
      <QuestionHandover question={question} />
      <QuestionAnswer question={question} canManage={canManage} csrfToken={csrfToken} />
    </section>
  );
}

/** The Operator kept this question for the owner: the category that keeps it theirs and the option it recommends, as text. */
function QuestionHandover({ question }: { question: DashboardViewModel["questions"][number] }) {
  if (!question.handover) return null;
  return <p class="question-handover" data-question-handover>Yours to decide ({question.handover.category}). The Operator recommends <strong>{question.handover.recommended}</strong>: {question.handover.reason}</p>;
}

function QuestionAnswer({ question, canManage, csrfToken }: { question: DashboardViewModel["questions"][number]; canManage: boolean; csrfToken: string }) {
  return canManage && question.answerError ? <p role="alert">{question.answerError}</p> : canManage ? <form class="needs-you-answer-form" method="post" action={`/questions/${encodeURIComponent(question.id)}/answer`} data-answer-form>
          <input type="hidden" name="csrf" value={csrfToken} />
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
          <button class="answer-button action-button action-button--primary" type="submit">Answer</button>
          <p class="answer-status" role="status" data-answer-status />
        </form> : <p class="needs-you-asked">A superuser must answer this question.</p>;
}

const needsYouIcon = <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-4 0v5" /><path d="M14 10V4a2 2 0 0 0-4 0v6" /><path d="M10 10.5V6a2 2 0 0 0-4 0v8" /><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" /></svg>;

/** Needs you in the header: a hand with how many things wait for a person, red when one of them is a stop; it opens their list. */
function NeedsYou({ model }: { model: DashboardViewModel }) {
  const canManage = canManageDashboard(model);
  const { approvals, stopped, followUps, total } = needsYouItems(model);
  const input = total - stopped.length;
  const words = total === 0 ? "Nothing needs you" : [stopped.length > 0 ? `${stopped.length} blocked` : "", input > 0 ? `${input} waiting for your input` : ""].filter(Boolean).join(", ");
  return (
    <details class={`needs-you-menu needs-you-menu--${stopped.length > 0 ? "blocked" : total > 0 ? "input" : "none"}`} data-needs-you data-count={total}>
      <summary aria-label={`Needs you: ${words}`} title={words}>
        {needsYouIcon}
        {total > 0 && <span class="needs-you-count" data-needs-you-count>{total}</span>}
      </summary>
      <div class="header-popover needs-you-popover">
        <header class="needs-you-popover-header">
          <strong>Needs you</strong>
          {total > 0 && (
            <p class="needs-you-tally">
              {stopped.length > 0 && <span class="needs-you-tally-blocked"><i class="andon andon--stop" aria-hidden="true" />{stopped.length} blocked</span>}
              {input > 0 && <span class="needs-you-tally-input"><i aria-hidden="true" />{input} waiting for your input</span>}
            </p>
          )}
        </header>
        {total === 0 ? <p class="needs-you-empty">No items need your attention right now.</p> : <ol class="needs-you-list">
          {stopped.map((issue) => <NeedsYouCard entry={issueEntry("blocked", issue, stoppedWhy(issue), issue.awaitingSource?.since ?? issue.stateChangedAt ?? null)} key={issue.id} />)}
          {(model.groups ?? []).map((group) => <GroupNeedsYou group={group} canManage={canManage} csrfToken={model.csrfToken} key={group.id} />)}
          {model.questions.map((question) => <QuestionNeedsYou question={question} canManage={canManage} csrfToken={model.csrfToken} key={question.id} />)}
          {approvals.map(({ issue, approval }) => <NeedsYouCard entry={issueEntry("approval", issue, approval.reason)} key={issue.id} />)}
          {followUps.map(({ issue, gate }) => <NeedsYouCard entry={issueEntry("follow-up", issue, gate.notes?.[0] ?? "Check it, then mark it done.")} key={issue.id} />)}
        </ol>}
      </div>
    </details>
  );
}

const certaintyLabel = { certain: "Certain", likely: "Likely", unknown: "Not known", reported: "Account, not checked" } as const;

/** What a stopped item's owner reads and can choose: the five parts, then one form per option and a box for their own words. All text is rendered as text. */
function StopExplanation({ issue, explanation, canManage }: { issue: IssueCardViewModel; explanation: StopExplanationView; canManage: boolean }) {
  const route = encodeURIComponent(issue.id);
  return (
    <div class="stop-explanation" data-stop-explanation data-stop-source={explanation.source}>
      <dl class="stop-facts">
        <div class="stop-fact stop-fact--why">
          <dt>Why <span class={`stop-certainty stop-certainty--${explanation.certainty}`}>{certaintyLabel[explanation.certainty]}</span></dt>
          <dd data-stop-part="why">{explanation.why}</dd>
        </div>
        <div class="stop-fact">
          <dt>Holds up</dt>
          <dd data-stop-part="holds-up">
            {explanation.holdsUp.waiting.length > 0 && <ul>{explanation.holdsUp.waiting.map((title) => <li key={title}>{title}</li>)}</ul>}
            <span>{explanation.holdsUp.summary}</span>
          </dd>
        </div>
        <div class="stop-fact">
          <dt>Who acts</dt>
          <dd data-stop-part="who-acts">{explanation.whoActs}</dd>
        </div>
      </dl>
      <p class="sr-only" data-stop-part="what-happened">{explanation.whatHappened}</p>
      {explanation.options.length > 0 && <>
        <h4 class="stop-options-title">What you can do</h4>
        {canManage && <div class="stop-note">
          <label for={`${issue.id}-stop-note`}>Note for the agent, sent with your choice</label>
          <textarea id={`${issue.id}-stop-note`} name="note" rows={1} maxLength={4000} placeholder="Optional…" />
        </div>}
        <ol class="stop-options">
          {explanation.options.map((option) => (
            <li key={option.id} class={option.recommended ? "stop-option stop-option--recommended" : "stop-option"} data-stop-option={option.id}>
              <div class="stop-option-head">
                <strong>{option.label}</strong>
                {option.recommended && <span class="stop-recommended" data-stop-recommended title={option.recommendedReason ?? undefined}>Recommended</span>}
              </div>
              {option.action !== option.label && <p class="stop-option-action">{option.action}</p>}
              {option.recommended && option.recommendedReason && <p class="stop-option-reason">{option.recommendedReason}</p>}
              <p class="stop-option-cost"><span>Cost</span> {option.cost}</p>
              {canManage && <form class="stop-option-form" data-choose-form data-choose-url={`/api/issues/${route}/choose`}>
                <input type="hidden" name="optionId" value={option.id} />
                <button type="submit" class={`action-button ${option.recommended ? "action-button--primary" : "action-button--secondary"}`}>Choose</button>
              </form>}
            </li>
          ))}
        </ol>
      </>}
      {canManage && <div class="stop-reply">
        <details class="stop-own-words" open={explanation.options.length === 0}>
          <summary>Answer in your own words instead</summary>
          <form class="stop-answer" data-stop-answer-form data-stop-answer-url={`/api/issues/${route}/answer`}>
            <label class="sr-only" for={`${issue.id}-stop-answer`}>Your answer</label>
            <div class="stop-retry-row">
              <textarea id={`${issue.id}-stop-answer`} name="text" rows={2} maxLength={4000} placeholder="Tell the agent what to do…" />
              <button type="submit" class="action-button action-button--secondary">Send</button>
            </div>
          </form>
        </details>
        <span class="stop-status" role="status" aria-live="polite" data-stop-status />
      </div>}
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
  return { approvals, stopped, followUps, total: (model.groups?.length ?? 0) + model.questions.length + approvals.length + followUps.length + stopped.length };
}

function Navigation({ model }: { model: DashboardViewModel }) {
  const tabs: Array<{ view: DashboardView; label: string; count: number | null }> = [
    { view: "board", label: "Board", count: model.counts.board },
    { view: "recent", label: "Activity", count: null },
    { view: "setup", label: "Setup", count: null },
    { view: "reports", label: "Reports", count: null },
    { view: "status", label: "Status", count: null },
  ];
  // Team, Repositories and a repository's page are parts of Setup.
  const current: DashboardView = model.view === "team" || model.view === "repositories" || model.view === "repository" ? "setup" : model.view === "worker" ? "status" : model.view;
  return (
    <nav class="tabs" aria-label="Dashboard views">
      {tabs.map((tab) => (
        <a href={viewHref(tab.view)} class={current === tab.view ? "tab tab--active" : "tab"} aria-current={current === tab.view ? "page" : undefined} key={tab.view}>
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
  question: "Question",
  decision: "Decision",
  change: "Change",
  run: "Agent run",
  system: "System",
};

/** The filter's two groups: how items moved through the stages, and what happened around them. */
const recentTypeGroups: ReadonlyArray<readonly [string, readonly RecentActivityType[]]> = [
  ["Transitions", ["done", "stopped", "sent-back", "moved-forward", "new", "resumed", "rollup"]],
  ["Events", ["question", "decision", "change", "run", "system"]],
];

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
  return query ? `/activity?${query}` : "/activity";
}

const recentTypeClass = (type: RecentActivityType) => `recent-type recent-type--${type}`;

/** The day an entry happened, in words, for the list's day headings. */
function activityDay(value: string, now: Date): string {
  const day = new Date(value);
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).valueOf();
  const days = Math.round((start(now) - start(day)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

/** The kinds shown when none are chosen in the address. */
const defaultActivityTypes: readonly RecentActivityType[] = recentTypeGroups.flatMap(([, types]) => types).filter((type) => type !== "rollup" && type !== "run");

function ActivityRow({ event }: { event: RecentActivityEventViewModel }) {
  const move = event.fromStage || event.toStage;
  return (
    <tr class={`recent-event recent-event--${event.type} repo-color-${event.repositoryColor}`}>
      <td class="recent-when"><LocalClock value={event.occurredAt} /></td>
      <td class="recent-kind"><span class={recentTypeClass(event.type)}>{recentTypeLabels[event.type]}</span></td>
      <td class="recent-item">
        {event.repository !== null && <RepositoryBadge repository={event.repository} />}
        {event.issueUrl !== null
          ? <a href={event.issueUrl}>#{event.issueNumber} {event.issueTitle}</a>
          : event.repository === null && <span class="recent-system">Conveyor</span>}
      </td>
      <td class="recent-what">
        {event.summary !== null && <span class="recent-summary">{event.summary}</span>}
        {move && <span class="recent-move">
          {event.fromStage && <span>{event.fromStage}</span>}{event.fromStage && event.toStage && <span aria-hidden="true">→</span>}{event.toStage && <span>{event.toStage}</span>}
        </span>}
        {event.reason && <details class="recent-reason"><summary><span>Reason</span><span>{event.reason}</span></summary><p>{event.reason}</p></details>}
      </td>
      <td class="recent-by">{event.actor !== null && <span class="recent-actor">{event.actor}</span>}</td>
    </tr>
  );
}

/** The Activity filter bar, shaped like the board's: a menu of kinds, a menu of repositories, and Clear. */
function ActivityFilters({ model }: { model: DashboardViewModel }) {
  const recent = model.recent!;
  const chosen = new Set(recent.types);
  const repositories = new Set(recent.repositoryIds);
  const defaults = recent.types.length === defaultActivityTypes.length && defaultActivityTypes.every((type) => chosen.has(type));
  const kindsLabel = defaults ? "Default" : recent.types.length === 1 ? recentTypeLabels[recent.types[0]!] : `${recent.types.length} chosen`;
  return (
    <section class="board-filters activity-filters" data-activity-filters aria-label="Activity filters">
      <form method="get" action="/activity">
        <details class="filter-menu">
          <summary><span class="filter-label">Kinds</span><b>{kindsLabel}</b>{chevronIcon}</summary>
          <div class="filter-menu-panel">
            {recentTypeGroups.map(([legend, types]) => (
              <fieldset class="activity-kind-group" key={legend}><legend>{legend}</legend>
                {types.map((type) => (
                  <label class="repository-filter" key={type}>
                    <input type="checkbox" name="type" value={type} data-activity-type={type} checked={chosen.has(type)} />
                    <i class={`activity-kind-dot recent-type--${type}`} aria-hidden="true" />
                    <span class="repository-filter-name">{recentTypeLabels[type]}</span>
                  </label>
                ))}
              </fieldset>
            ))}
          </div>
        </details>
        <details class="filter-menu">
          <summary><span class="filter-label">Repository</span><b>{repositories.size === 0 ? "All" : [...repositories].join(", ")}</b>{chevronIcon}</summary>
          <fieldset class="filter-menu-panel"><legend class="sr-only">Repositories</legend>
            {model.repositories.map((repository) => (
              <label class="repository-filter" key={repository.id}>
                <input type="checkbox" name="repo" value={repository.id} data-activity-repository={repository.id} checked={repositories.has(repository.id)} />
                <i class={`repository-dot repo-color-${repository.color}`} aria-hidden="true" />
                <span class="repository-filter-name">{repository.id}</span>
              </label>
            ))}
          </fieldset>
        </details>
        {(!defaults || repositories.size > 0) && <a class="filter-clear action-button action-button--secondary" href="/activity">Clear</a>}
        <p class="board-filter-summary">{recent.rangeStartedAt ? "Last 24 hours" : "Earlier activity"}</p>
      </form>
    </section>
  );
}

function Recent({ model }: { model: DashboardViewModel }) {
  const recent = model.recent!;
  const now = new Date(model.updatedAt);
  const days: Array<{ day: string; events: RecentActivityEventViewModel[] }> = [];
  for (const event of recent.events) {
    const day = activityDay(event.occurredAt, now);
    if (days.at(-1)?.day !== day) days.push({ day, events: [] });
    days.at(-1)!.events.push(event);
  }
  return (
    <section class="recent-activity" aria-labelledby="recent-heading">
      <header class="recent-header">
        <h2 id="recent-heading">Activity</h2>
      </header>
      <ActivityFilters model={model} />
      {recent.events.length === 0
        ? <p class="recent-empty" role="status">{recent.rangeStartedAt ? "No activity matches these filters." : "You've reached the end of the activity feed."}</p>
        : <>
          <table class="recent-table">
            <thead><tr><th scope="col">When</th><th scope="col">Kind</th><th scope="col">Item</th><th scope="col">What happened</th><th scope="col">By</th></tr></thead>
            {days.map(({ day, events }) => (
              <tbody key={day}>
                <tr class="recent-day-row"><th scope="rowgroup" colSpan={5}>{day}</th></tr>
                {events.map((event) => <ActivityRow event={event} key={event.id} />)}
              </tbody>
            ))}
          </table>
          {!recent.nextCursor && <p class="recent-empty recent-end" role="status">{"You've reached the end of the activity feed."}</p>}
        </>}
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

/** One panel of Setup: a heading and its content, always shown. */
function SetupPanel({ id, title, count, children }: { id: string; title: string; count?: number; children: ComponentChildren }) {
  return (
    <HeadedPanel name={id} title={title} {...(count === undefined ? {} : { count })} class="setup-panel">
      <div class="setup-panel-body">{children}</div>
    </HeadedPanel>
  );
}

function SetupAgents({ ids, names }: { ids: readonly string[]; names: ReadonlyMap<string, string> }) {
  return (
    <span class="setup-agents">
      {ids.map((id, index) => (
        <a key={id} href={`/team/${encodeURIComponent(id)}`} class="setup-agent" title={index > 0 ? `When ${ids[index - 1]} cannot` : undefined}>
          <AgentAvatar name={names.get(id) ?? id} />{names.get(id) ?? id}
        </a>
      ))}
    </span>
  );
}

function SetupSteps({ label, steps, names }: { label: string; steps: readonly SetupStepViewModel[]; names: ReadonlyMap<string, string> }) {
  if (steps.length === 0) return null;
  return (
    <div class="setup-steps">
      <h4>{label}</h4>
      <ol>{steps.map((step, index) => (
        <li key={`${step.task}-${index}`}>
          <code>{step.task}</code>
          {step.manual && <span class="setup-chip setup-chip--wait">Approval</span>}
          {step.when && <span class="setup-chip">{step.when}</span>}
          {step.agents.length > 0 && <SetupAgents ids={step.agents} names={names} />}
          {step.onFail && <small>On failure {step.onFail}</small>}
        </li>
      ))}</ol>
    </div>
  );
}

function GateSettings({ values }: { values: Record<string, unknown> | null }) {
  return values ? <pre class="setup-gate-with"><code>{JSON.stringify(values, null, 2)}</code></pre> : <span class="setup-gate-none">No settings</span>;
}

function SetupGateEntry({ gate, names }: { gate: SetupGateViewModel; names: ReadonlyMap<string, string> }) {
  return (
    <li class="setup-gate" data-gate-kind={gate.kind}>
      <div class="setup-gate-head">
        <code>{gate.name}</code>
        <span class="setup-chip">{gate.kind === "function" ? "Function gate" : "Built-in check"}</span>
        <small>id {gate.id}</small>
        {gate.manual && <span class="setup-chip setup-chip--wait">Approval</span>}
        {gate.when && <span class="setup-chip">{gate.when}</span>}
        {gate.agents.length > 0 && <SetupAgents ids={gate.agents} names={names} />}
      </div>
      {gate.description && <p class="setup-gate-description">{gate.description}</p>}
      <GateSettings values={gate.with} />
      <small>On failure {gate.onFail}</small>
      {gate.repositories.map((entry) => (
        <div class="setup-gate-repository" key={entry.repository}>
          <strong>{entry.repository}</strong> overrides this entry{entry.file ? <> in <code>{entry.file}</code></> : null}: <GateSettings values={entry.with} /> <small>On failure {entry.onFail}</small>
        </div>
      ))}
      {gate.file && <small>Defined in <code>{gate.file}</code>.</small>}
      {gate.gateFile && <small>To change the code, edit <code>{gate.gateFile}</code>.{gate.gateFileNote ? ` ${gate.gateFileNote}` : ""}</small>}
      {gate.kind === "function" && (gate.code !== null
        ? <pre class="setup-gate-code"><code>{gate.code}</code></pre>
        : <p class="setup-gate-problem">{gate.codeProblem}</p>)}
    </li>
  );
}

function SetupGates({ label, gates, names }: { label: string; gates: readonly SetupGateViewModel[]; names: ReadonlyMap<string, string> }) {
  if (gates.length === 0) return null;
  return (
    <div class="setup-steps setup-gates">
      <h4>{label}</h4>
      <ol>{gates.map((gate) => <SetupGateEntry key={gate.id} gate={gate} names={names} />)}</ol>
    </div>
  );
}

function SetupStage({ stage, names }: { stage: SetupStageViewModel; names: ReadonlyMap<string, string> }) {
  return (
    <li class="setup-stage" id={`setup-stage-${stage.id}`}>
      <header>
        <h3>{stage.icon && <span aria-hidden="true">{stage.icon}</span>}{stage.name}</h3>
        <span class="setup-chip" title="Items this stage works on at once">{stage.concurrency} at once</span>
      </header>
      {stage.description && <p class="setup-stage-description">{stage.description}</p>}
      <p class="setup-stage-facts">
        {stage.retries !== null && <span>{stage.retries} {stage.retries === 1 ? "retry" : "retries"}</span>}
        {stage.manualApproval && <span class="setup-chip setup-chip--wait">Approval to enter</span>}
        {stage.skippedBy.length > 0 && <span>Skipped by {stage.skippedBy.join(", ")}</span>}
      </p>
      <SetupSteps label="Does" steps={stage.actions} names={names} />
      <SetupGates label="Enter gates" gates={stage.enterGates} names={names} />
      {stage.exitGates.length > 0 ? <SetupGates label="Exit gates" gates={stage.exitGates} names={names} /> : <SetupSteps label="Exit gate" steps={stage.gate} names={names} />}
    </li>
  );
}

function SetupFacts({ facts, stacked = false }: { facts: ReadonlyArray<readonly [string, string]>; stacked?: boolean }) {
  return <dl class={stacked ? "setup-facts setup-facts--stacked" : "setup-facts"}>{facts.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}</dl>;
}

function SetupLoading() {
  return <p class="details-empty status--loading" role="status" aria-live="polite">Loading the setup…</p>;
}

function SetupLines({ setup, names }: { setup: SetupViewModel; names: ReadonlyMap<string, string> }) {
  return (
    <>
      {setup.pipelines.map((pipeline) => (
        <SetupPanel key={pipeline.id} id={`setup-line-${pipeline.id}`} title={setup.pipelines.length > 1 ? `The line · ${pipeline.id}` : "The line"} count={pipeline.stages.length}>
          <p class="setup-note">{pipeline.repositories.length > 0
            ? <>Followed by {pipeline.repositories.map((id) => <RepositoryBadge key={id} repository={id} />)}</>
            : "No repository follows this pipeline."}</p>
          <ol class="setup-line">{pipeline.stages.map((stage) => <SetupStage key={stage.id} stage={stage} names={names} />)}</ol>
        </SetupPanel>
      ))}
    </>
  );
}

function setupRepositoryFacts(repository: SetupRepositoryViewModel): Array<readonly [string, string]> {
  return [
    ["Pipeline", repository.pipeline],
    ["Base branch", repository.baseBranch],
    ["Items from", repository.source],
    ["CI", repository.ci],
    ["Items at once", String(repository.concurrency)],
    ...(repository.inFlight ? [["In flight", repository.inFlight] as const] : []),
    ...(repository.services.length > 0 ? [["Services", repository.services.join(", ")] as const] : []),
    ...(repository.systemLabels.length > 0 ? [["System labels", repository.systemLabels.join(", ")] as const] : []),
    ["Agent web access", repository.egressHosts === 0 ? "None" : `${repository.egressHosts} ${repository.egressHosts === 1 ? "host" : "hosts"}`],
  ];
}

/** Each repository's live card, with its configuration beneath once Setup has loaded. */
function SetupRepositories({ model }: { model: DashboardViewModel }) {
  const configured = new Map((model.setup?.repositories ?? []).map((repository) => [repository.id, repository]));
  const repositories = [...model.repositories].sort(repositoryOrder);
  return (
    <SetupPanel id="repositories" title="Repositories" count={repositories.length}>
      {repositories.length === 0 ? <RepositoryEmpty /> : <ol class="setup-grid">{repositories.map((repository) => {
        const setup = configured.get(repository.id);
        return (
          <li key={repository.id} class={`setup-repository repo-color-${repository.color}`}>
            <RepositoryCard repository={repository} />
            {setup && <SetupFacts facts={setupRepositoryFacts(setup)} />}
          </li>
        );
      })}</ol>}
    </SetupPanel>
  );
}

function SetupRunners({ setup, names }: { setup: SetupViewModel; names: ReadonlyMap<string, string> }) {
  return (
    <SetupPanel id="runners" title="Runners and workers" count={setup.runners.length}>
      <p class="setup-note">{setup.runnerSlots} {setup.runnerSlots === 1 ? "run" : "runs"} at once across every repository.</p>
      <ol class="setup-grid">
        {setup.runners.map((runner) => (
          <li key={runner.id} class="setup-card">
            <header><h3>{runner.id}</h3><span class="setup-chip">{runner.type}</span></header>
            {runner.agents.length > 0 ? <SetupAgents ids={runner.agents} names={names} /> : <p class="setup-muted">No agent uses it.</p>}
          </li>
        ))}
        {setup.workers && (
          <li class="setup-card">
            <header><h3>Workers</h3><span class="setup-chip">{setup.workers.machines.length} configured</span></header>
            <SetupFacts facts={[
              ...setup.workers.machines.map((machine) => [machine.name, machine.slots === null ? "Default slots" : `${machine.slots} ${machine.slots === 1 ? "slot" : "slots"}`] as const),
              ["Heartbeat", setup.workers.heartbeat],
              ["Lease", setup.workers.lease],
            ]} />
          </li>
        )}
      </ol>
    </SetupPanel>
  );
}

function SetupRules({ setup }: { setup: SetupViewModel }) {
  return (
    <SetupPanel id="rules" title="Rules">
      <ol class="setup-grid">
        {setup.rules.map((group) => (
          <li key={group.title} class="setup-card">
            <header><h3>{group.title}</h3></header>
            <SetupFacts stacked facts={group.facts.map((fact) => [fact.label, fact.value] as const)} />
          </li>
        ))}
      </ol>
    </SetupPanel>
  );
}

/**
 * Everything configured, read-only: the line, the repositories, the team, where runs go, and the
 * rules. The repositories and the team are drawn from what the page already has; the rest waits for
 * the configuration to load.
 */
function Setup({ model }: { model: DashboardViewModel }) {
  const setup = model.setup;
  const team = model.team ?? [];
  const names = new Map(team.map((agent) => [agent.id, agent.name]));
  return (
    <section class="setup" aria-labelledby="setup-heading">
      <h2 class="sr-only" id="setup-heading">Setup</h2>
      {setup ? <SetupLines setup={setup} names={names} /> : <SetupLoading />}
      <SetupRepositories model={model} />
      <SetupPanel id="team" title="Team" count={team.length}>
        <Team agents={team} />
      </SetupPanel>
      {setup && <SetupRunners setup={setup} names={names} />}
      {setup && <SetupRules setup={setup} />}
    </section>
  );
}

function RepositoryEmpty() {
  return <p class="repository-empty">No repositories are configured.</p>;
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

/** A repository's details, in a dialog over the view it was opened from. */
function RepositoryDialog({ model, repositoryId }: { model: DashboardViewModel; repositoryId: string }) {
  const repository = model.repositories.find((candidate) => candidate.id === repositoryId);
  return (
    <dialog class="issue-details issue-inspector repository-dialog" data-repository-dialog={repositoryId} aria-labelledby="repository-dialog-title">
      <div class="repository-dialog-close"><form method="dialog"><button class="dialog-close" aria-label="Close repository details">{closeIcon}</button></form></div>
      {repository
        ? <RepositoryDetail model={model} repository={repository} />
        : <section class="repository-detail"><h2 id="repository-dialog-title" autoFocus tabIndex={-1}>Repository not found</h2><p>The requested repository is not configured.</p></section>}
    </dialog>
  );
}

type RepositoryView = DashboardViewModel["repositories"][number];

/** How sure Conveyor is that a repository is public or private, from what GitHub reports. */
function trustStatusOf(repository: RepositoryView): string {
  if (repository.trust.visibility === "public") return "GitHub reports this repository is public.";
  if (repository.trust.visibility === "private") return "GitHub reports this repository is private; the public-source safeguards are not required.";
  return "Repository visibility is uncertain; public-repository safeguards cannot be confirmed.";
}

function environmentStatusOf(repository: RepositoryView): string {
  if (repository.environment?.status === "failed") return "Failing";
  return repository.environment?.status === "healthy" ? "Healthy" : "Not checked yet";
}

function RepositoryHeader({ repository }: { repository: RepositoryView }) {
  const addressUrl = safeUrl(repository.addressUrl);
  const healthy = repository.health === "healthy";
  return (
    <header class={`repository-detail-header repo-color-${repository.color}`}>
      <p class="repository-detail-kind"><i class="repository-dot" aria-hidden="true" /> Repository</p>
      <h2 id="repository-dialog-title" autoFocus tabIndex={-1}>{repository.id}</h2>
      <p class="repository-address">{addressUrl ? <a href={addressUrl}>{repository.address}</a> : repository.address} · <span role="img" aria-label={healthy ? "Healthy" : "Degraded"}>{healthy ? "✓ Healthy" : "! Degraded"}</span></p>
      {repository.pause && <p class="repository-paused-detail"><strong>Paused</strong> by {repository.pause.actor} <LocalTime value={repository.pause.pausedAt} />{repository.pause.reason && <> · {repository.pause.reason}</>}</p>}
      {repository.lastReconciledAt && <p class="repository-last-checked">Last checked <RelativeTime value={repository.lastReconciledAt} /></p>}
      {repository.error && <p class="repository-error">{repository.error}</p>}
    </header>
  );
}

function RepositoryEnvironment({ repository }: { repository: RepositoryView }) {
  const environment = repository.environment;
  return <section><h3>Environment</h3><p>{environmentStatusOf(repository)}{environment?.checkedAt && <> · last checked <RelativeTime value={environment.checkedAt} /></>}</p>{environment && environment.problems.length > 0 && <ul class="repository-environment-problems">{environment.problems.map((problem) => <li key={`${problem.prerequisite}:${problem.workerId}`}><strong>{problem.prerequisite}</strong>: {problem.detail}{problem.engineMessage !== undefined && <> <span class="repository-environment-engine-message">Engine message: {problem.engineMessage}</span></>}</li>)}</ul>}</section>;
}

function RepositoryNow({ repository }: { repository: RepositoryView }) {
  return <section><h3>Now</h3>{repository.items.length > 0 ? <><p>{repository.capacity.busy} of {repository.capacity.slots} run slots busy</p><ol class="repository-items">{repository.items.map((item) => <li key={item.number}><a href={issueHref(repository.id, item.number)}>#{item.number} {item.title}</a><span>{item.stage ?? "Backlog"} · {item.state}</span></li>)}</ol></> : <p class="repository-empty">No work is in progress.</p>}</section>;
}

function RepositoryDelivered({ repository }: { repository: RepositoryView }) {
  return <section><h3>Recently delivered</h3>{repository.deliveries.length > 0 ? <ol class="repository-items">{repository.deliveries.map((delivery) => <li key={delivery.number}><a href={issueHref(repository.id, delivery.number)}>#{delivery.number} {delivery.title}</a><time dateTime={delivery.deliveredAt} data-local-time>…</time></li>)}</ol> : <p class="repository-empty">Nothing has been delivered yet.</p>}</section>;
}

function RepositoryActions({ model, repository }: { model: DashboardViewModel; repository: RepositoryView }) {
  return <div class="repository-actions"><form class="repository-sync" method="post" action={`${repositoryHref(repository.id)}/sync`} data-repository-sync><input type="hidden" name="csrf" value={model.csrfToken} /><button type="submit" class="action-button action-button--secondary" data-repository-sync-submit>Sync now</button></form>{repository.pause ? <form method="post" action={`${repositoryHref(repository.id)}/resume`}><input type="hidden" name="csrf" value={model.csrfToken} /><button type="submit" class="action-button action-button--secondary">Resume repository</button></form> : <form method="post" action={`${repositoryHref(repository.id)}/pause`}><input type="hidden" name="csrf" value={model.csrfToken} /><label>Pause reason <input name="reason" maxLength={500} /></label><button type="submit" class="action-button action-button--secondary">Pause repository</button></form>}</div>;
}

function RepositorySetupFacts({ repository, restricted }: { repository: RepositoryView; restricted: DashboardViewModel["restrictedRepositories"][number] | undefined }) {
  const { setup } = repository;
  const webhooks = setup.webhooks ? ` (${setup.webhooks === "healthy" ? "deliveries healthy" : "deliveries stopped arriving: check the webhook"})` : "";
  const calls = setup.githubCalls.bySource.length > 0 ? ` (${setup.githubCalls.bySource.map((entry) => `${entry.source} ${entry.count}`).join(", ")})` : "";
  return <dl class="repository-facts"><dt>Pipeline</dt><dd>{setup.pipeline}</dd><dt>Base branch</dt><dd>{setup.baseBranch}</dd><dt>Item source</dt><dd>{setup.itemProvider} · {setup.itemSync}{webhooks}</dd><dt>GitHub calls, last hour</dt><dd>{setup.githubCalls.total}{calls}</dd><dt>Slots</dt><dd>{repository.capacity.busy} of {repository.capacity.slots}</dd><dt>CI</dt><dd>{setup.ciProvider ?? "None"} · {setup.ciMode}</dd><dt>System labels</dt><dd>{setup.systemLabels.length > 0 ? setup.systemLabels.join(", ") : "None"}</dd>{restricted && <><dt>Local folder</dt><dd>{restricted.folder}</dd><dt>Agent egress hosts</dt><dd>{restricted.agentEgressHosts.length > 0 ? restricted.agentEgressHosts.join(", ") : "None"}</dd></>}</dl>;
}

function RepositoryReport({ repository }: { repository: RepositoryView }) {
  return <section><h3>Last 30 days</h3><a href={`/reports/${encodeURIComponent(repository.id)}?period=30d`}>Full report →</a><dl class="repository-facts"><dt>Delivered</dt><dd>{repository.report30d.delivered}</dd><dt>Tokens</dt><dd>{repository.report30d.inputTokens.toLocaleString()} in · {repository.report30d.outputTokens.toLocaleString()} out</dd><dt>Agent time</dt><dd>{Math.round(repository.report30d.agentMs / 60_000).toLocaleString()} min</dd></dl></section>;
}

function RepositoryTrust({ repository }: { repository: RepositoryView }) {
  return <section><h3>Public repository trust</h3><p>{trustStatusOf(repository)}</p><dl class="repository-facts"><dt>Default permission threshold</dt><dd>{repository.trust.permissionThreshold}</dd><dt>Extra trusted logins</dt><dd>{repository.trust.extraTrustedLogins.length > 0 ? repository.trust.extraTrustedLogins.join(", ") : "None"}</dd><dt>Ignored inputs</dt><dd><ul class="repository-trust-list">{repository.trust.ignoredInputCategories.map((category) => <li key={category}>{category}</li>)}</ul></dd></dl>{repository.skippedReviewItems.length > 0 ? <p class="repository-empty">Ignored native reviews: {repository.skippedReviewItems.map((item, index) => <span key={item.number}>{index > 0 && ", "}<a href={issueHref(repository.id, item.number, "journey")}>#{item.number} {item.title} Journey history</a> ({item.count})</span>)}</p> : <p class="repository-empty">No ignored native reviews have been recorded. Their text is never shown here.</p>}{repository.trust.warning && <p class="repository-error">Source checks uncertain: {repository.trust.warning}</p>}</section>;
}

function RepositoryDetail({ model, repository }: { model: DashboardViewModel; repository: RepositoryView }) {
  const restricted = model.account?.role === "superuser"
    ? model.restrictedRepositories.find((candidate) => candidate.id === repository.id)
    : undefined;
  const line = [`${repository.backlog} backlog`, ...repository.stages.map((stage) => `${stage.count} ${stage.name}`), `${repository.done} completed all-time`];
  return (
    <article class="repository-detail">
      <RepositoryHeader repository={repository} />
      <div class="repository-sections">
      <RepositoryEnvironment repository={repository} />
      <section><h3>Line</h3><p>{line.join(" · ")}</p><p class="repository-empty">Completed all-time includes completed roll-up parents; Last 30 days counts deliveries only.</p></section>
      <RepositoryNow repository={repository} />
      <RepositoryDelivered repository={repository} />
      <section><div class="repository-section-heading"><h3>Setup</h3>{canManageDashboard(model) && <RepositoryActions model={model} repository={repository} />}</div>{canManageDashboard(model) && <p class="repository-sync-status" role="status" data-repository-sync-status>Sync now reads every issue, permission, relationship and pull request again, for changes GitHub sends no webhook for.</p>}<RepositorySetupFacts repository={repository} restricted={restricted} /></section>
      <RepositoryReport repository={repository} />
      <RepositoryTrust repository={repository} />
      </div>
    </article>
  );
}

const chatIcon = <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12.5a7.5 7.5 0 0 1-11.1 6.6L4 20.5l1.4-4.6A7.5 7.5 0 1 1 20 12.5z" /><path d="M9 11.5h.01M12.5 11.5h.01M16 11.5h.01" /></svg>;
const closeIcon = <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>;

/** What the Operator chat shows: the live summary of the Operator and, once loaded, the conversation. */
export interface OperatorChatProps {
  summary: DashboardViewModel["steering"];
  open: boolean;
  steering: DashboardViewModel["steering"] | null;
  status: "loading" | "failed" | null;
  canSend: boolean;
  csrfToken: string;
}

type SteeringView = DashboardViewModel["steering"];
type SteeringRunView = NonNullable<SteeringView["selected"]>;

const OPERATOR_EVENT_ROLES: Record<string, string> = { user: "You", report: "Report" };

function OperatorChatHeader({ shown, selected, unusable }: { shown: SteeringView; selected: SteeringRunView | null; unusable: boolean }) {
  const connection = unusable ? "Cannot work" : shown.enabled ? `Connected to ${shown.agent}` : "No operator is configured";
  return (
    <header class="operator-chat-header">
      <div class="operator-chat-name">
        <h2 id="operator-chat-title">Operator</h2>
        <small>{connection}</small>
      </div>
      {shown.recent.length > 0 && (
        <details class="operator-chat-history">
          <summary>Earlier{chevronIcon}</summary>
          <ol>{shown.recent.map((run) => (
            <li key={run.id}><button type="button" data-operator-run={run.id} aria-current={selected?.id === run.id ? "true" : undefined}><LocalTime value={run.startedAt} /><small>{run.status}</small></button></li>
          ))}</ol>
        </details>
      )}
      <button type="button" class="operator-chat-close" data-operator-close aria-label="Close the Operator chat">{closeIcon}</button>
    </header>
  );
}

function OperatorEvents({ selected }: { selected: SteeringRunView | null }) {
  return (
    <ol class="agent-events" id="steering-events" data-next-sequence={(selected?.events.at(-1)?.sequence ?? 0) + 1} aria-live="polite">
      {selected?.events.map((event) => (
        <li class={`agent-event agent-event--${event.type}`} data-sequence={event.sequence} key={event.sequence}>
          <span class="agent-event-role">{OPERATOR_EVENT_ROLES[event.type] ?? "Operator"}</span>
          <Markdown text={event.text} />
          <LocalTime value={event.createdAt} />
        </li>
      ))}
      {selected?.status === "running" && <li class="operator-chat-working" role="status">The Operator is working…</li>}
    </ol>
  );
}

/** What the chat says in place of a conversation: that it is loading, could not be loaded, or has none yet. */
function OperatorChatEmpty({ status, selected }: { status: OperatorChatProps["status"]; selected: SteeringRunView | null }) {
  if (status === "failed") return <p class="agent-empty" role="alert">The conversation could not be loaded.</p>;
  if (selected) return null;
  return status === "loading"
    ? <p class="agent-empty" role="status">Loading the conversation…</p>
    : <p class="agent-empty">No conversation yet. Ask the Operator to inspect or change the system.</p>;
}

function OperatorCompose({ csrfToken, sendable, waiting }: { csrfToken: string; sendable: boolean; waiting: boolean }) {
  return (
    <form class="agent-compose" method="post" action="/steering">
      <input type="hidden" name="csrf" value={csrfToken} />
      <label for="steering-prompt" class="sr-only">Message to the Operator</label>
      <textarea id="steering-prompt" name="prompt" maxLength={12000} rows={2} required disabled={!sendable} placeholder="Ask the Operator, for example: why is #152 blocked?" />
      <div class="compose-actions">
        <span>{waiting ? "Wait for the current request to finish." : "Each message starts a new request."}</span>
        <button type="submit" class="action-button action-button--primary" disabled={!sendable}>Send</button>
      </div>
    </form>
  );
}

/** What the Operator decided for the owner, newest first: the choice and its reason as text, and, while the item is not merged, the control to change it. */
function OperatorDecisions({ decisions, canChange, csrfToken }: { decisions: readonly OperatorDecisionViewModel[]; canChange: boolean; csrfToken: string }) {
  return (
    <section class="operator-decisions" aria-labelledby="operator-decisions-title" data-operator-decisions>
      <h3 id="operator-decisions-title">Decided for you</h3>
      {decisions.length === 0 ? <p class="agent-empty">The Operator has decided nothing for you yet.</p> : <ol>
        {decisions.map((decision) => (
          <li class={`operator-decision operator-decision--${decision.state}`} key={decision.id} data-operator-decision={decision.id}>
            <p class="operator-decision-item">#{decision.issueNumber} {decision.issueTitle} · {decision.kind === "answer" ? "Question" : "Approval"}</p>
            <p class="operator-decision-subject">{decision.subject}</p>
            <p class="operator-decision-choice"><strong>{decision.choice}</strong>{decision.state !== "decided" && <small> · {decision.state === "changed" ? "changed by you" : "withdrawn by you"}</small>}</p>
            <p class="operator-decision-reason">{decision.reason}</p>
            <LocalTime value={decision.createdAt} />
            {canChange && decision.changeable && decision.kind === "answer" && (
              <form method="post" action={`/operator-decisions/${decision.id}/change`} class="operator-decision-form">
                <input type="hidden" name="csrf" value={csrfToken} />
                <label>Another answer<select name="answer">{decision.options.filter((option) => option !== decision.choice).map((option) => <option value={option} key={option}>{option}</option>)}</select></label>
                <button type="submit" class="action-button">Change answer</button>
              </form>
            )}
            {canChange && decision.changeable && decision.kind === "approval" && (
              <form method="post" action={`/operator-decisions/${decision.id}/withdraw`} class="operator-decision-form">
                <input type="hidden" name="csrf" value={csrfToken} />
                <button type="submit" class="action-button">Withdraw approval</button>
              </form>
            )}
          </li>
        ))}
      </ol>}
    </section>
  );
}

function OperatorChatPanel({ shown, selected, status, canSend, csrfToken }: { shown: SteeringView; selected: SteeringRunView | null } & Pick<OperatorChatProps, "status" | "canSend" | "csrfToken">) {
  const selectedRunning = selected?.status === "running";
  const unusable = shown.enabled && Boolean(shown.problem);
  const sendable = shown.enabled && !unusable && !selectedRunning;
  return (
    <section id="operator-chat" class="operator-chat" role="dialog" aria-labelledby="operator-chat-title" data-steering-run={selectedRunning ? selected.id : undefined}>
      <OperatorChatHeader shown={shown} selected={selected} unusable={unusable} />
      {unusable && <p class="agent-problem" role="alert"><strong>The Operator cannot work.</strong> {shown.problem}. Point web.steering.agent at an agent on a Codex or Claude Code runner.</p>}
      {shown.latestFailure && <p class="agent-failure" role="status"><strong>The latest Operator run failed:</strong> {shown.latestFailure}</p>}
      <OperatorEvents selected={selected} />
      <OperatorChatEmpty status={status} selected={selected} />
      {shown.decisions !== undefined && <OperatorDecisions decisions={shown.decisions} canChange={canSend} csrfToken={csrfToken} />}
      {canSend && <OperatorCompose csrfToken={csrfToken} sendable={sendable} waiting={selectedRunning} />}
    </section>
  );
}

/** The floating button that opens a chat with the Operator over any view, and the chat itself. */
export function OperatorChat({ summary, open, steering, status, canSend, csrfToken }: OperatorChatProps) {
  if (!summary.enabled && summary.recent.length === 0) return null;
  const running = summary.recent[0]?.status === "running";
  return (
    <div class="operator-chat-root">
      {open && <OperatorChatPanel shown={steering ?? summary} selected={steering?.selected ?? null} status={status} canSend={canSend} csrfToken={csrfToken} />}
      <button type="button" class="operator-fab" data-operator-toggle aria-expanded={open ? "true" : "false"} aria-controls="operator-chat" aria-label={open ? "Close the Operator chat" : "Chat with the Operator"} title="Operator">
        {open ? closeIcon : chatIcon}
        {running && !open && <i class="operator-fab-running" aria-hidden="true" />}
      </button>
    </div>
  );
}

/** The runners in use out of all of them, as a ring; it opens the items running now, as cards like Needs you's. */
function RunnerStatus({ model }: { model: DashboardViewModel }) {
  const { runnerCount, runnerCapacity, runs } = model.activeWork;
  const circumference = 2 * Math.PI * 8;
  const share = runnerCapacity > 0 ? Math.min(1, runnerCount / runnerCapacity) : 0;
  const words = `${runnerCount} of ${runnerCapacity} runners in use`;
  return (
    <details class={`runner-status${runnerCount >= runnerCapacity && runnerCapacity > 0 ? " runner-status--full" : ""}`}>
      <summary aria-label={`Runners: ${words}`} title={words}>
        <svg class="usage-ring-mark runner-ring" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
          <circle class="usage-ring-track" cx="10" cy="10" r="8" />
          <circle class="usage-ring-value" cx="10" cy="10" r="8" stroke-dasharray={`${share * circumference} ${circumference}`} transform="rotate(-90 10 10)" />
        </svg>
        <span class="runner-status-count"><strong>{runnerCount}</strong>/{runnerCapacity}</span>
        <span class="runner-status-label">runners</span>
      </summary>
      <div class="header-popover header-panel runner-popover">
        <header class="header-panel-header">
          <strong>Running now</strong>
          <p class="header-panel-note">{words}</p>
        </header>
        {runs.length === 0 ? <p class="header-panel-empty">Nothing runs right now.</p> : <ol class="needs-you-list">
          {runs.map((run) => <RunningCard run={run} stageName={model.stages.find((stage) => stage.id === `stage:${run.stageId}`)?.name ?? run.stageId} key={run.id} />)}
        </ol>}
      </div>
    </details>
  );
}

/** One running item, drawn as a Needs you card edged green: its number, title, stage, machine and how long it has run. */
function RunningCard({ run, stageName }: { run: DashboardViewModel["activeWork"]["runs"][number]; stageName: string }) {
  return (
    <li class={`needs-you-item needs-you-item--running repo-color-${run.repositoryColor}`}>
      <article class={`issue needs-you-card needs-you-card--running repo-color-${run.repositoryColor}`} title={run.repository} data-issue-id={run.issueId} data-board-repository={run.repository} data-number={run.issueNumber}>
        <h3 class="issue-title"><button type="button" class="card-open" aria-haspopup="dialog"><span class="sr-only">{run.repository} </span><span class="issue-number">#{run.issueNumber}</span> {run.issueTitle}</button></h3>
        <p class="needs-you-why">
          <span class="needs-you-kind needs-you-kind--running">{stageName}</span>
          <span class="needs-you-reason">{run.machine ? <>on <strong title={run.machine}>{run.machine}</strong></> : run.repository}</span>
          <span class="needs-you-since"><RelativeTime value={run.startedAt} /></span>
        </p>
      </article>
    </li>
  );
}

const workerHref = (name: string) => `/workers/${encodeURIComponent(name)}`;

const stepEnding = { done: "done", failed: "failed", interrupted: "interrupted", lost: "lost with the worker" } as const;

const timelineLabel = { connected: "Connected", lost: "Lost", drained: "Drained", resumed: "Resumed" } as const;

/** A worker, the steps it ran and what happened to it, the newest first. */
function WorkerPage({ page, clock }: { page: WorkerPageViewModel; clock?: string | undefined }) {
  const { worker } = page;
  return (
    <section class="worker-page" aria-label={`Worker ${worker.name}`}>
      <a class="worker-back-link" href="/status">‹ Status</a>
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

/** One small ring per harness with the least share left of its current windows; hovering or focusing it shows each window. */
function UsageRings({ model }: { model: DashboardViewModel }) {
  const now = Date.parse(model.now ?? "") || Date.now();
  const harnesses = model.harnessUsage.map((harness) => ({ harness, windows: currentWindows(harness, now) })).filter(({ windows }) => windows.length > 0);
  if (harnesses.length === 0) return null;
  const circumference = 2 * Math.PI * 8;
  return (
    <div class="usage-rings" aria-label="Agent usage left">
      {harnesses.map(({ harness, windows }) => {
        const lowest = Math.min(...windows.map(({ remaining }) => remaining));
        const level = lowest < 10 ? "low" : lowest < 30 ? "mid" : "ok";
        return (
          <div class={`usage-ring usage-ring--${level} harness-quota`} tabIndex={0} aria-label={`${harness.name}: ${lowest}% left`} data-usage-ring key={harness.id}>
            <svg class="usage-ring-mark" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
              <circle class="usage-ring-track" cx="10" cy="10" r="8" />
              <circle class="usage-ring-value" cx="10" cy="10" r="8" stroke-dasharray={`${(lowest / 100) * circumference} ${circumference}`} transform="rotate(-90 10 10)" />
            </svg>
            <strong class="usage-ring-name">{harness.name}</strong>
            <span class="usage-ring-share">{lowest}%</span>
            <div class="header-popover usage-popover" role="tooltip">
              <p class="usage-popover-title">{harness.name}</p>
              {windows.map((window) => (
                <div class={`usage-window usage-window--${window.remaining < 10 ? "low" : window.remaining < 30 ? "mid" : "ok"}`} key={window.key} data-quota-window data-reset-at={window.resetsAt} data-reported-at={window.reportedAt} data-remaining={window.remaining} data-window-name={window.label}>
                  <span class="usage-window-name">{window.label}</span>
                  <span class="usage-window-value"><b>{window.remaining}%</b> left</span>
                  <span class="usage-window-bar" aria-hidden="true"><span style={`width:${window.remaining}%`} /></span>
                  <span class="usage-window-reset" data-countdown>resets in —</span>
                </div>
              ))}
              <p class="usage-window-reported">Reported <time data-ago dateTime={windows.reduce((newest, window) => (window.reportedAt > newest ? window.reportedAt : newest), windows[0]!.reportedAt)}>…</time></p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ThemeOptions() {
  return <div class="theme-options">
    {(["system", "light", "dark"] as const).map((theme) => (
      <button type="button" data-theme-choice={theme} aria-pressed={theme === "system" ? "true" : "false"} key={theme}>
        {theme[0]!.toUpperCase()}{theme.slice(1)}
      </button>
    ))}
  </div>;
}

const menuIcon = (path: string) => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d={path} /></svg>;
const settingsIcon = menuIcon("M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4");
const aboutIcon = menuIcon("M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M12 16v-4M12 8h.01");
const signOutIcon = menuIcon("M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9");

/** The signed-in person's avatar; it opens who they are and their menu: Settings, About and Sign out. */
function AccountMenu({ model }: { model: DashboardViewModel }) {
  const account = model.account;
  const name = account?.username ?? "You";
  return (
    <details class="account-menu">
      <summary aria-label={`Account menu for ${name}`} title={name}><span class="account-avatar">{account?.avatar ?? "🐼"}</span></summary>
      <div class="header-popover header-panel account-popover">
        <header class="account-popover-header">
          <span class="account-popover-avatar account-avatar" aria-hidden="true">{account?.avatar ?? "🐼"}</span>
          <span class="account-popover-who"><strong>{name}</strong><span>{account?.role === "superuser" ? "Superuser" : "User"}</span></span>
        </header>
        <div class="account-menu-items">
          <button type="button" class="account-menu-link" data-open-dialog="settings">{settingsIcon}Settings</button>
          <button type="button" class="account-menu-link" data-open-dialog="about">{aboutIcon}About Conveyor</button>
        </div>
        <form class="logout-form" method="post" action="/logout"><input type="hidden" name="csrf" value={model.csrfToken} /><input type="hidden" name="pushEndpoint" value="" /><button class="account-menu-link logout" type="submit">{signOutIcon}Sign out</button></form>
      </div>
    </details>
  );
}

/** The view's name for the document title, which it returns to when an item's details are closed. */
export function viewTitle(model: DashboardViewModel): string {
  if (model.view === "repository") return model.repositoryId ?? "Repository";
  if (model.view === "worker") return model.workerPage?.worker.name ?? "Worker";
  if (model.view === "reports" && model.report?.repository) return `Reports · ${model.report.repository}`;
  const names: Record<Exclude<DashboardView, "repository" | "worker">, string> = {
    board: "Board",
    recent: "Activity",
    setup: "Setup",
    team: "Team",
    reports: "Reports",
    repositories: "Repositories",
    status: "Status",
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
const setupPage = (model: DashboardViewModel) => <Setup model={model} />;
// Each view's page; a view without its data yet, and any other, shows the board's columns.
const VIEW_PAGES: Partial<Record<DashboardViewModel["view"], (model: DashboardViewModel) => ComponentChildren>> = {
  // The browser application loads Recent's page after the view appears.
  recent: (model) => model.recent ? <Recent model={model} /> : <p class="details-empty status--loading" role="status" aria-live="polite">Loading activity…</p>,
  setup: setupPage,
  team: setupPage,
  repositories: setupPage,
  reports: (model) => model.report ? <Reports report={model.report} repositories={model.repositories} /> : <Board model={model} />,
  worker: (model) => model.workerPage ? <WorkerPage page={model.workerPage} clock={model.now} /> : <Board model={model} />,
  status: (model) => <StatusPage model={model} />,
  board: (model) => <BoardSection model={model} />,
};

/** The page of the current view; a view that loads its own data shows that it is loading, never another view in the meantime. */
function viewContent(model: DashboardViewModel): ComponentChildren {
  if (model.viewStatus === "loading") return <p class="details-empty status--loading" role="status" aria-live="polite">Loading {viewTitle(model)}…</p>;
  if (model.viewStatus === "failed") return <p class="details-empty" role="alert">{viewTitle(model)} could not be loaded. Trying again…</p>;
  const page = VIEW_PAGES[model.view];
  return page ? page(model) : <Board model={model} />;
}

export function DashboardBody({ model }: { model: DashboardViewModel }) {
  const content = viewContent(model);
  return (
    <>
    <a class="skip-link" href="#content">Skip to content</a>
    <main class="dashboard">
      <div class="dashboard-sticky">
        <header class="dashboard-header">
          <h1 class="wordmark"><a href="/board">Conveyor</a></h1>
          <span class="server-status" data-server-status data-connected="false" role="status" aria-label="Connecting to the server"><span class="server-dot" aria-hidden="true" /><span class="server-tip" aria-hidden="true"><strong data-server-tip-title>Connecting</strong><span data-server-tip-detail>Reaching the server</span></span></span>
          <StickyFilterSummary model={model} />
          <div class="header-tools">
          <span class="header-desktop-control"><RunnerStatus model={model} /></span>
          <UsageRings model={model} />
          <NeedsYou model={model} />
          <AccountMenu model={model} />
          </div>
        </header>
        <DrainingNotice draining={model.draining} />
        <Navigation model={model} />
      </div>
      {model.systemWarnings.length > 0 && <section class="system-warnings" role="alert"><h2>System attention</h2><ul>{model.systemWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul></section>}
      <div class="content-anchor" id="content" tabIndex={-1} />
      {model.view === "board" && <><Line model={model} /><RepositoryWarnings model={model} /></>}
      {content}
      {model.repositoryDialog && <RepositoryDialog key={model.repositoryDialog} model={model} repositoryId={model.repositoryDialog} />}
      {model.selectedIssue && (
        <DetailsDialog
          issue={model.selectedIssue}
          id={`selected-issue-${model.selectedIssue.id.replace(/[^a-zA-Z0-9_-]/g, "-")}-${model.selectedIssue.number}`}
          selected
          canManage={canManageDashboard(model)}
          question={model.questions.find((candidate) => candidate.issueId === model.selectedIssue?.id) ?? null}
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
