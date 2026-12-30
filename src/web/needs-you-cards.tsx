import type { ComponentChildren } from "preact";
import { boardFilterMatch, needsYouStations, phoneBoardState, optionShortLabel, type NeedsYouKind } from "./app/derive";
import { itemHref } from "./board-track";
import { approvalHeadline } from "./state-card";
import { LocalClock } from "./times";
import type { DashboardViewModel, IssueCardViewModel, QuestionViewModel } from "./types";

const icon = (path: ComponentChildren) => <svg class="needs-you-icon" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{path}</svg>;
const ICONS = {
  check: icon(<path d="M4 10.5l4 4 8-9" />),
  loop: icon(<path d="M15.5 7.5A6 6 0 1 0 16 12M16 3.5v4h-4" />),
  clock: icon(<><circle cx="10" cy="10" r="7" /><path d="M10 6v4l2.6 1.6" /></>),
  list: icon(<path d="M4 6h12M4 10h12M4 14h8" />),
  question: <span class="needs-you-icon needs-you-icon--question" aria-hidden="true">?</span>,
};
const KIND_ICON: Record<NeedsYouKind, keyof typeof ICONS> = {
  approval: "check", stopped: "loop", "stopped-parent": "loop", "retry-planned": "clock", "follow-up": "list", question: "question", "source-late": "clock",
};

interface CardContext {
  canManage: boolean;
  showRepository: boolean;
  stageName: (id: string) => string;
}

type Entry = { kind: NeedsYouKind; issue: IssueCardViewModel; question: QuestionViewModel | null };

/** A form that sends one existing command; the application posts it and shows "Sending…" and any refusal in the card. */
function CommandButton({ action, fields, label, full }: { action: string; fields: Record<string, string | null | undefined>; label: string; full?: string }) {
  return (
    <form class="needs-you-form" method="post" action={action} data-needs-you-form>
      {Object.entries(fields).map(([name, value]) => value === null || value === undefined ? null : <input type="hidden" name={name} value={value} key={name} />)}
      <button type="submit" class="needs-you-main" title={full ?? label} aria-label={full ?? label}>{label}</button>
    </form>
  );
}

function headline(entry: Entry, context: CardContext): string {
  const { issue } = entry;
  switch (entry.kind) {
    case "question": return entry.question?.prompt ?? "Question";
    case "approval": return issue.approval ? approvalHeadline(issue, issue.approval) : "Approval needed";
    case "follow-up": return "Follow-ups to do";
    case "stopped-parent": return "Stopped";
    case "source-late": return `${context.stageName(issue.awaitingSource?.stage ?? "")} is not visible at the source yet`;
    default: return issue.stopCause ?? "Stopped";
  }
}

/** The command a superuser's main button sends for the entry, or null when its kind has none. */
function mainCommand(entry: Entry, context: CardContext) {
  const { issue } = entry;
  const route = `/api/issues/${encodeURIComponent(issue.id)}`;
  if (entry.kind === "approval" && issue.approval) {
    const approval = issue.approval;
    return <CommandButton action="/manual-gates/approve" label="Approve" fields={{ issueId: issue.id, stageId: approval.stageId, gateId: approval.gateId, headSha: approval.headSha }} />;
  }
  if (entry.kind === "follow-up") {
    const gate = issue.manualGates?.find((candidate) => candidate.kind === "follow-up" && candidate.waiting);
    return gate ? <CommandButton action="/manual-gates/approve" label="Done" fields={{ issueId: issue.id, stageId: gate.stageId, gateId: gate.gateId }} /> : null;
  }
  if (entry.kind === "stopped-parent") return <CommandButton action={`${route}/resume-waiting`} label="Resume" fields={{}} />;
  if (entry.kind !== "stopped") return null;
  const options = issue.stopExplanation?.options ?? [];
  const option = options.find((candidate) => candidate.recommended) ?? options[0];
  if (option) return <CommandButton action={`${route}/choose`} label={optionShortLabel(option, context.stageName)} full={`${option.label}: ${option.action}`} fields={{ optionId: option.id, note: "" }} />;
  return issue.retryable ? <CommandButton action={`${route}/retry`} label="Retry" fields={{ note: "" }} /> : null;
}

/** The main and second buttons of section 4.4, or the words that stand in for a decision the reader may not take. */
function Actions({ entry, context }: { entry: Entry; context: CardContext }) {
  const href = itemHref(entry.issue);
  if (entry.kind === "question") return <a class="needs-you-main" href={href}>Answer</a>;
  if (entry.kind === "source-late") {
    const since = entry.issue.awaitingSource?.since;
    return <><a class="needs-you-main" href={href}>Open</a>{since && <span class="needs-you-note">Since <LocalClock value={since} /></span>}</>;
  }
  const retryAt = entry.kind === "retry-planned" ? entry.issue.stopExplanation?.retryAt : null;
  const command = context.canManage ? mainCommand(entry, context) : null;
  const second = entry.kind === "approval" || entry.kind === "follow-up" || entry.kind === "retry-planned" ? "Open" : "More";
  return (
    <>
      {retryAt ? <span class="needs-you-note">Retries at <LocalClock value={retryAt} /></span>
        : command ?? (!context.canManage && <span class="needs-you-note">A superuser must decide</span>)}
      <a class="needs-you-second" href={href}>{second}</a>
    </>
  );
}

function NeedsYouEntry({ entry, index, count, context }: { entry: Entry; index: number; count: number; context: CardContext }) {
  const { issue } = entry;
  const text = headline(entry, context);
  return (
    <article
      class={`needs-you-entry needs-you-entry--${entry.kind} repo-color-${issue.repositoryColor}`}
      data-needs-you-entry={issue.id}
      hidden={index > 0}
      aria-label={`${text}: #${issue.number} ${issue.title}`}
    >
      <header class="needs-you-head"><h3 class="needs-you-headline" title={text}>{text}</h3>{ICONS[KIND_ICON[entry.kind]]}</header>
      <p class="needs-you-line" title={`#${issue.number} ${issue.title}`}>
        <strong>{issue.number}</strong>
        {context.showRepository && <span class="needs-you-repository">{issue.repository}</span>}
        <span class="needs-you-title">{issue.title}</span>
      </p>
      <div class="needs-you-actions">
        <Actions entry={entry} context={context} />
        {count > 1 && <button type="button" class="needs-you-pager" data-needs-you-pager aria-label={`Item ${index + 1} of ${count}, show the next`}>{index + 1}/{count}<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5" /></svg></button>}
      </div>
      <p class="needs-you-error" role="status" data-needs-you-error />
    </article>
  );
}

/**
 * The cards above the track: one per station with items that need the owner, the first item shown and a pager to the
 * rest. The application centres each card above its station and draws the line that joins them.
 */
export function NeedsYouCards({ model, canManage }: { model: DashboardViewModel; canManage: boolean }) {
  const stations = needsYouStations([{ id: "backlog", issues: model.backlog }, ...model.stages], model.questions);
  const total = stations.reduce((sum, station) => sum + station.entries.length, 0);
  const filters = model.boardFilters;
  const context: CardContext = {
    canManage,
    showRepository: model.repositories.length > 1 && filters?.repositories.length !== 1,
    stageName: (id) => model.stages.find((stage) => stage.id === id || stage.id === `stage:${id}`)?.name ?? id,
  };
  // A filter never hides a card: a card none of whose items match it, or another chosen state, fades it.
  const matches = boardFilterMatch(filters);
  const otherState = Boolean(filters?.state) && filters?.state !== "needs-you";
  // A phone shows the cards only while Needs you is the state it lists.
  const phoneHidden = phoneBoardState(model.boardStates, model.boardFilters?.state) !== "needs-you" || undefined;
  // The heading is the target of the header's Needs you link, also when nothing needs the reader.
  if (total === 0) return <section class="needs-you needs-you--empty" aria-labelledby="needs-you-heading" data-needs-you data-count={0} data-phone-hidden={phoneHidden}><h2 class="sr-only" id="needs-you-heading">Needs you (0)</h2><p class="needs-you-empty">Nothing needs you</p></section>;
  return (
    <section class="needs-you" aria-labelledby="needs-you-heading" data-needs-you data-count={total} data-phone-hidden={phoneHidden}>
      <h2 class="sr-only" id="needs-you-heading">Needs you ({total})</h2>
      <svg class="needs-you-lines" aria-hidden="true">{stations.map(({ station }) => <line key={station} data-needs-you-line={station} />)}</svg>
      <ol class="needs-you-cards">
        {stations.map(({ station, entries }, index) => (
          <li class="needs-you-card" key={station} style={`--needs-you-index:${index}`} data-needs-you-station={station} data-count={entries.length} data-faded={otherState || !entries.some((entry) => matches(entry.issue)) ? "" : undefined}>
            {entries.map((entry, index) => <NeedsYouEntry key={entry.issue.id} entry={entry} index={index} count={entries.length} context={context} />)}
          </li>
        ))}
      </ol>
    </section>
  );
}
