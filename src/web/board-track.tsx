import type { ComponentChildren } from "preact";
import { blockedBy, boardFilterMatch, boardSearchText, boardTrack, selectionSentence, stationItems, waitReason, type BoardTrackStation } from "./app/derive";
import { BOARD_STATES, stateParam } from "./board-bar";
import type { ActiveRunViewModel, DashboardViewModel, IssueCardViewModel, IssueRelationViewModel } from "./types";

/** The id of a station's dialog, from the station's id. */
export function stationDialogId(stationId: string): string {
  return `stage-info-${stationId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/** The address of an item's page. */
export function itemHref(issue: Pick<IssueCardViewModel, "repository" | "number">): string {
  return `/issues/${encodeURIComponent(issue.repository)}/${issue.number}`;
}

function openIds(relations: readonly IssueRelationViewModel[]): string | undefined {
  const ids = relations.filter((relation) => !relation.satisfied).map((relation) => relation.id);
  return ids.length > 0 ? ids.join(" ") : undefined;
}

interface ItemContext {
  canManage: boolean;
  /** Whether a card names its repository: with more than one configured and not exactly one chosen. */
  showRepository: boolean;
  runs: readonly ActiveRunViewModel[];
  parents: ReadonlyMap<string, IssueCardViewModel>;
}

/** The icons of the cards and chips under the track, which the phone list reuses. */
export const icons = {
  blocked: <svg class="chip-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="M3.8 12.2l8.4-8.4" /></svg>,
  pause: <svg class="chip-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5.5 3v10M10.5 3v10" /></svg>,
  clock: <svg class="chip-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="M8 4.8V8l2.2 1.4" /></svg>,
  lines: <svg class="chip-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3 5h10M3 8h10M3 11h7" /></svg>,
  promoted: <svg class="promoted-mark" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 10V2M2.8 5.2L6 2l3.2 3.2" /></svg>,
};

/**
 * What every card and chip under the track carries: the attributes the filters, the trace and the selection bar
 * read, the full title and reason as its accessible name, and the button that selects it.
 */
function ItemShell({ issue, context, className, label, children }: { issue: IssueCardViewModel; context: ItemContext; className: string; label: string; children: ComponentChildren }) {
  const run = context.runs.find((candidate) => candidate.issueId === issue.id);
  const sentence = selectionSentence(issue, run);
  const parent = issue.parent ? context.parents.get(issue.parent.id) ?? null : null;
  const progress = issue.parentProgress ? ` · ${issue.parentProgress.done} of ${issue.parentProgress.total} done` : "";
  const name = `#${issue.number}${issue.promoted ? " (promoted)" : ""} ${issue.title}: ${label}`;
  return (
    <article
      class={`issue ${className}${issue.promoted ? " issue--promoted" : ""} repo-color-${issue.repositoryColor}`}
      data-issue-id={issue.id}
      data-number={issue.number}
      data-item-title={issue.title}
      data-item-href={itemHref(issue)}
      data-sentence={sentence.text}
      data-sentence-since={sentence.since}
      data-sentence-next={sentence.nextCheckAt}
      data-pause-url={context.canManage && issue.pausable ? `/api/issues/${encodeURIComponent(issue.id)}/pause` : undefined}
      data-resume-url={context.canManage && issue.resumable ? `/api/issues/${encodeURIComponent(issue.id)}/resume` : undefined}
      data-parent-href={issue.parent ? itemHref(issue.parent) : undefined}
      data-parent-label={issue.parent ? `#${issue.parent.number} ${parent?.title ?? issue.parent.title}${progress}` : undefined}
      data-waits={openIds(issue.dependencies)}
      data-state-word={label}
      data-filter-card
      data-board-search={boardSearchText(issue)}
      data-board-repository={issue.repository}
      data-board-state={stateParam(issue.boardState)}
      title={name}
    >
      <button type="button" class="card-open" aria-label={name}>{children}</button>
    </article>
  );
}

function ItemNumber({ issue }: { issue: IssueCardViewModel }) {
  return <strong class="chip-number">{issue.number}{issue.promoted && icons.promoted}</strong>;
}

/** A card for an item worked on: the agent's badge, number and time, the title, and the todos done. */
function WorkCard({ issue, context }: { issue: IssueCardViewModel; context: ItemContext }) {
  const run = context.runs.find((candidate) => candidate.issueId === issue.id);
  const agent = run?.agent ?? null;
  // Progress shows while a todo is open; a finished or closed-out list stays in the item's details.
  const todos = issue.todos?.current && issue.todos.total > 0 ? issue.todos : null;
  return (
    <ItemShell issue={issue} context={context} className="work-card" label={`${agent ? `${agent} works on it` : "Working"}${todos ? `, ${todos.finished} of ${todos.total} todos finished` : ""}`}>
      <span class="work-card-head">
        <span class="work-badge" aria-hidden="true">{agent ? agent.slice(0, 1).toUpperCase() : "⚙"}</span>
        <ItemNumber issue={issue} />
        {run && <time class="work-time" dateTime={run.startedAt} data-relative-time>…</time>}
      </span>
      <span class="work-title">{issue.title}</span>
      {context.showRepository && <span class="work-repository">{issue.repository}</span>}
      {todos && <span class="work-progress" aria-hidden="true"><span style={{ width: `${Math.round((todos.finished / todos.total) * 100)}%` }} /></span>}
    </ItemShell>
  );
}

function BlockedChip({ issue, context }: { issue: IssueCardViewModel; context: ItemContext }) {
  const by = blockedBy(issue);
  return (
    <ItemShell issue={issue} context={context} className="chip chip--blocked" label={by ? `Blocked by ${by.number}${by.more > 0 ? ` and ${by.more} more` : ""}` : "Blocked"}>
      {icons.blocked}<ItemNumber issue={issue} />{by && <span class="chip-reason">by {by.number}{by.more > 0 ? ` +${by.more}` : ""}</span>}
    </ItemShell>
  );
}

function WaitingChip({ issue, context }: { issue: IssueCardViewModel; context: ItemContext }) {
  const reason = waitReason(issue);
  const icon = reason.kind === "paused" || reason.kind === "repository-paused" ? icons.pause : reason.kind === "queued" ? icons.lines : icons.clock;
  const label = reason.kind === "queued" ? "Queued" : reason.kind === "wait" ? issue.waiting?.reason ?? "Waiting" : reason.kind === "ci" ? `CI ${reason.text}` : reason.text;
  return (
    <ItemShell issue={issue} context={context} className={`chip chip--waiting chip--${reason.kind}`} label={label}>
      {icon}<ItemNumber issue={issue} />
      {reason.since ? <time class="chip-reason" dateTime={reason.since} data-relative-time>…</time> : reason.text && <span class="chip-reason">{reason.text}</span>}
    </ItemShell>
  );
}

/** The cards and chips under one station. */
function StationItems({ station, issues, context }: { station: BoardTrackStation; issues: readonly IssueCardViewModel[]; context: ItemContext }) {
  const items = stationItems(issues);
  if (items.working.length + items.blocked.length + items.waiting.length === 0) return null;
  const more = (count: number, word: "blocked" | "waiting") => count > 0 && (
    <button type="button" class={`station-more station-more--${word}`} data-dialog-open={stationDialogId(station.id)} aria-haspopup="dialog" aria-label={`${count} more ${word} at ${station.name}`}>
      {word === "waiting" && <span class="station-more-lines" aria-hidden="true">{Array.from({ length: Math.min(count, 24) }, (_, index) => <i key={index} />)}</span>}
      +{count}{word === "blocked" ? " blocked" : ""}
    </button>
  );
  return (
    <div class="station-items">
      {items.working.length > 0 && <ol class={`work-cards${items.working.length > 2 ? " work-cards--two" : ""}`}>{items.working.map((issue) => <li key={issue.id}><WorkCard issue={issue} context={context} /></li>)}</ol>}
      {items.blocked.length > 0 && <ol class="chips">{items.blocked.map((issue) => <li key={issue.id}><BlockedChip issue={issue} context={context} /></li>)}</ol>}
      {more(items.moreBlocked, "blocked")}
      {items.waiting.length > 0 && <ol class="chips">{items.waiting.map((issue) => <li key={issue.id}><WaitingChip issue={issue} context={context} /></li>)}</ol>}
      {more(items.moreWaiting, "waiting")}
    </div>
  );
}

/** One chip per open parent: its number, title and how many parts are done. It opens the parent. */
function ParentsRow({ parents }: { parents: readonly IssueCardViewModel[] }) {
  if (parents.length === 0) return null;
  return (
    <section class="parents-row" aria-labelledby="parents-heading">
      <h2 id="parents-heading">Parents</h2>
      <ul>{parents.map((parent) => {
        const done = parent.children.filter((child) => child.satisfied).length;
        return (
          <li key={parent.id}>
            <a class={`parent-chip repo-color-${parent.repositoryColor}`} href={itemHref(parent)} data-parent-chip={parent.id} data-number={parent.number} data-waits={openIds(parent.dependencies)} data-parts={openIds(parent.children)} title={`#${parent.number} ${parent.title}`}>
              <strong>{parent.number}</strong><span class="parent-chip-title">{parent.title}</span><span class="parent-chip-count">{done}/{parent.children.length}</span>
            </a>
          </li>
        );
      })}</ul>
    </section>
  );
}

function ItemLink({ issue }: { issue: IssueCardViewModel }) {
  return <a class="station-panel-link" href={itemHref(issue)}><strong>#{issue.number}</strong> {issue.title}</a>;
}

/** The Backlog in the order its items start: drag a row or use its arrows. */
function BacklogList({ issues, csrfToken, canManage }: { issues: readonly IssueCardViewModel[]; csrfToken: string; canManage: boolean }) {
  return (
    <ol class="station-panel-list" data-backlog-list>
      {issues.map((issue, index) => (
        <li class="backlog-row" key={issue.id} data-backlog-id={issue.id} draggable={canManage}>
          <ItemLink issue={issue} />
          {canManage && <div class="reorder" role="group" aria-label={`Reorder issue #${issue.number}`}>
            {(["up", "down"] as const).map((direction) => (
              <form method="post" action="/backlog/reorder" key={direction}>
                <input type="hidden" name="csrf" value={csrfToken} />
                <input type="hidden" name="issueId" value={issue.id} />
                <input type="hidden" name="direction" value={direction} />
                <button type="submit" aria-label={`Move #${issue.number} ${direction}`} disabled={direction === "up" ? index === 0 : index === issues.length - 1}>{direction === "up" ? "↑" : "↓"}</button>
              </form>
            ))}
          </div>}
        </li>
      ))}
    </ol>
  );
}

/** The finished items loaded, the most recent first, and a button that loads more. */
function DoneList({ model }: { model: DashboardViewModel }) {
  const done = model.done;
  // A finished family is its parent alone, as its parts are done with it.
  const finishedParents = new Set(done.issues.filter((issue) => issue.children.length > 0).map((issue) => issue.id));
  // Under a filter it lists the finished items that match, which the board asks the server for.
  const matches = boardFilterMatch(model.boardFilters);
  const shown = done.issues.filter((issue) => (!issue.parent || !finishedParents.has(issue.parent.id)) && matches(issue));
  const remaining = done.totalIssues - done.issues.length;
  const increment = Math.min(20, remaining);
  return (
    <>
      {shown.length > 0 && <ul class="station-panel-list">{shown.map((issue) => <li key={issue.id}><ItemLink issue={issue} /></li>)}</ul>}
      {remaining > 0 && (
        <form class="load-more" method="get" action="/board">
          {model.boardFilters?.repositories.map((repository) => <input type="hidden" name="repo" value={repository} key={repository} />)}
          {model.boardFilters?.q && <input type="hidden" name="q" value={model.boardFilters.q} />}
          {model.boardFilters?.state && <input type="hidden" name="state" value={model.boardFilters.state} />}
          <input type="hidden" name="doneLimit" value={done.issues.length + increment} />
          <button type="submit" class="action-button action-button--secondary">Load {increment} more</button>
          <span>{done.issues.length} of {done.totalIssues}</span>
        </form>
      )}
    </>
  );
}

/** A station's items in its dialog: the Backlog's order, Done's finished items, or a stage's items by state. */
export function StationPanelItems({ kind, issues, model, canManage }: { kind: BoardTrackStation["kind"]; issues: readonly IssueCardViewModel[]; model: DashboardViewModel; canManage: boolean }) {
  if (kind === "done") return <DoneList model={model} />;
  if (kind === "backlog") return issues.length > 0 ? <BacklogList issues={issues} csrfToken={model.csrfToken} canManage={canManage} /> : null;
  return (
    <>
      {BOARD_STATES.map(({ state, label }) => {
        const group = issues.filter((issue) => issue.boardState === state);
        return group.length > 0 && (
          <section class="station-group" key={state} aria-label={label}>
            <h3>{label} <span>{group.length}</span></h3>
            <ul class="station-panel-list">{group.map((issue) => <li key={issue.id}><ItemLink issue={issue} /></li>)}</ul>
          </section>
        );
      })}
    </>
  );
}

/** The bar a chosen item opens at the bottom of the window; the application fills it from the item's attributes. */
function SelectionBar() {
  return (
    <section class="selection-bar" data-selection-bar aria-label="Selected item" hidden>
      <p class="selection-text">
        <strong data-selection-number />
        <a class="selection-title" data-selection-title href="/board" />
        <span class="selection-sentence" data-selection-sentence />
        <a class="selection-parent" data-selection-parent href="/board" hidden />
      </p>
      <span class="selection-actions">
        <button type="button" class="action-button action-button--secondary" data-pause-card data-selection-pause hidden>Pause</button>
        <button type="button" class="action-button action-button--secondary" data-resume-card data-selection-resume hidden>Resume</button>
        <a class="action-button" data-selection-open href="/board">Open</a>
        <button type="button" class="selection-close" data-selection-close aria-label="Close">×</button>
      </span>
    </section>
  );
}

/**
 * The board: Backlog, every configured stage and Done as stations along one track, with what stands at each
 * station under it. A station with items is a large circle with its count; moving dashes lead into a station
 * where work runs. A station's name and count open its dialog, which the caller draws as `children`.
 */
export function TrackBoard({ model, canManage, children }: { model: DashboardViewModel; canManage: boolean; children: ComponentChildren }) {
  const stations = boardTrack(model);
  const columns = stations.map((station) => `minmax(${station.count > 0 ? 92 : 56}px,${station.weight}fr)`).join(" ");
  const issuesOf = new Map<string, readonly IssueCardViewModel[]>([["backlog", model.backlog], ...model.stages.map((stage) => [stage.id, stage.issues] as const)]);
  const openParents = [...issuesOf.values()].flat().filter((issue) => issue.children.length > 0);
  const filters = model.boardFilters;
  const matches = boardFilterMatch(filters);
  const active = Boolean(filters && (filters.repositories.length > 0 || filters.q.trim() || filters.state));
  const context: ItemContext = {
    canManage,
    showRepository: model.repositories.length > 1 && filters?.repositories.length !== 1,
    runs: model.activeWork.runs,
    parents: new Map(openParents.map((parent) => [parent.id, parent])),
  };
  return (
    <section class="board" aria-label="Delivery board" data-done-total={model.done.totalIssues}>
      <div class="track">
        <ol class="track-stations" aria-label="Stations" style={{ gridTemplateColumns: columns }}>
          {stations.map((station, index) => (
            <li class={`track-station track-station--${station.fill}${station.count > 0 ? "" : " track-station--empty"}`} data-station={station.id} key={station.id}>
              <span class={`track-rail${station.working > 0 ? " track-rail--belt-in" : ""}${(stations[index + 1]?.working ?? 0) > 0 ? " track-rail--belt-out" : ""}`} aria-hidden="true"><i class="track-dot" /></span>
              <button type="button" class="track-station-button card-open" data-dialog-open={stationDialogId(station.id)} aria-haspopup="dialog">
                {station.count > 0 && <strong class="track-count" data-board-line-count={station.id} data-board-total={station.count} data-board-matching={station.matching}>{active ? `${station.matching} of ${station.count}` : station.count}</strong>}
                {station.count > 0 && <span class="sr-only"> items at </span>}
                <span class="track-name">{station.name}</span>
              </button>
              {station.kind !== "done" && <StationItems station={station} issues={(issuesOf.get(station.id) ?? []).filter(matches)} context={context} />}
            </li>
          ))}
        </ol>
      </div>
      <ParentsRow parents={openParents.filter(matches)} />
      {children}
      <SelectionBar />
    </section>
  );
}
