import { blockedBy, boardTrack, phoneBoardState, phoneDoneItems, phoneListItems, snakeRows, waitReason, type PhoneListItem } from "./app/derive";
import { icons, itemHref } from "./board-track";
import type { ActiveRunViewModel, DashboardViewModel, IssueCardViewModel, ItemState } from "./types";

/** The state the phone board lists for a view model. */
export function phoneState(model: Pick<DashboardViewModel, "boardStates" | "boardFilters">): ItemState {
  return phoneBoardState(model.boardStates, model.boardFilters?.state);
}

/** A column's centre as a share of the row, in percent. */
const centre = (column: number) => (column - 1) * 25 + 12.5;

/** Moving dashes lead into a station while a run works there: its incoming half and the station before it in the row's outgoing half. */
function belts(stations: readonly { station: { working: number } }[], place: number): string {
  const into = place > 0 && stations[place]!.station.working > 0 ? " snake-station--belt-in" : "";
  const onward = (stations[place + 1]?.station.working ?? 0) > 0 ? " snake-station--belt-out" : "";
  return into + onward;
}

/**
 * The phone's track: rows of four stations that turn back at each end. A station with items is a circle with its
 * count inside; choosing a station limits the list under the counts to it, and choosing it again clears that.
 */
export function PhoneTrack({ model }: { model: DashboardViewModel }) {
  return (
    <nav class="phone-track" aria-label="Stations">
      {snakeRows(boardTrack(model)).map((row, index) => {
        const columns = row.stations.map((entry) => entry.column);
        const style = `--from:${centre(Math.min(...columns))}%;--to:${100 - centre(Math.max(...columns))}%`;
        return (
          <ol class={`snake-row${row.tall ? " snake-row--tall" : ""}${index % 2 === 1 ? " snake-row--back" : ""}`} style={style} key={index}>
            {row.stations.map(({ station, column }, place) => (
              <li class={`snake-station snake-station--${station.fill}${station.count > 0 ? "" : " snake-station--empty"}${station.kind === "done" ? " snake-station--done" : ""}${belts(row.stations, place)}`} style={`grid-column:${column}`} key={station.id}>
                <button type="button" class="snake-button" data-phone-station={station.id} aria-pressed="false" aria-label={`${station.name}, ${station.count} ${station.count === 1 ? "item" : "items"}`}>
                  <span class="snake-dot">{station.count > 0 && station.count}</span>
                  <span class="snake-name">{station.name}</span>
                </button>
              </li>
            ))}
            {row.turn && <li class={`snake-turn snake-turn--${row.turn}`} aria-hidden="true" />}
          </ol>
        );
      })}
      <p class="phone-station-head" data-phone-station-head hidden>
        <strong data-phone-station-title />
        <button type="button" class="phone-station-clear" data-phone-station-clear>Show all</button>
      </p>
    </nav>
  );
}

type RowGroup = Exclude<ItemState, "needs-you"> | "done";
const GROUPS: readonly RowGroup[] = ["working", "blocked", "waiting", "done"];
const EMPTY: Record<RowGroup, string> = { working: "Nothing is being worked on", blocked: "Nothing is blocked", waiting: "Nothing is waiting", done: "Nothing is done yet" };
const LABEL: Record<RowGroup, string> = { working: "Working", blocked: "Blocked", waiting: "Waiting", done: "Done" };
const check = <svg class="chip-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" /></svg>;

interface RowContext { runs: readonly ActiveRunViewModel[]; showRepository: boolean }

/** What a row shows at its start and its end: the agent's badge and time, the sign and "by 1080", the wait's icon and reason, or a check and when it finished. */
function RowEnds({ issue, group, context }: { issue: IssueCardViewModel; group: RowGroup; context: RowContext }) {
  if (group === "working") {
    const run = context.runs.find((candidate) => candidate.issueId === issue.id);
    return { start: <span class="work-badge" aria-hidden="true">{run?.agent ? run.agent.slice(0, 1).toUpperCase() : "⚙"}</span>, end: run && <time class="phone-row-side" dateTime={run.startedAt} data-relative-time>…</time> };
  }
  if (group === "blocked") {
    const by = blockedBy(issue);
    return { start: icons.blocked, end: by && <span class="phone-row-side">by {by.number}{by.more > 0 ? ` +${by.more}` : ""}</span> };
  }
  if (group === "done") return { start: check, end: issue.stateChangedAt && <time class="phone-row-side" dateTime={issue.stateChangedAt} data-relative-time>…</time> };
  const reason = waitReason(issue);
  const start = reason.kind === "paused" || reason.kind === "repository-paused" ? icons.pause : reason.kind === "queued" ? icons.lines : icons.clock;
  return { start, end: reason.since ? <time class="phone-row-side" dateTime={reason.since} data-relative-time>…</time> : reason.text && <span class="phone-row-side">{reason.text}</span> };
}

/** One group of rows: a state's items, or Done's finished ones, each a link to the item. */
function RowList({ group, items, context, hidden }: { group: RowGroup; items: readonly PhoneListItem[]; context: RowContext; hidden: boolean }) {
  return (
    <div class="phone-group" data-phone-group={group} hidden={hidden}>
      <h3 class="phone-group-head">{LABEL[group]}</h3>
      {items.length === 0 ? <p class="phone-list-empty">{EMPTY[group]}</p> : (
        <ol>
          {items.map(({ issue, stationId, stationName }) => {
            const ends = RowEnds({ issue, group, context });
            return (
              <li key={issue.id} data-phone-row-station={stationId}>
                <a class={`phone-row phone-row--${group} repo-color-${issue.repositoryColor}`} href={itemHref(issue)} data-phone-row={issue.id}>
                  <span class="phone-row-icon">{ends.start}</span>
                  <span class="phone-row-text">
                    <span class="phone-row-title">{issue.title}</span>
                    <span class="phone-row-meta"><strong>{issue.number}</strong> {context.showRepository && <span>{issue.repository} </span>}{stationName}</span>
                  </span>
                  {ends.end}
                </a>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

/**
 * Under the counts on a phone: the chosen state's items as rows that open the item; for Needs you its cards are
 * the list. Every state's rows and Done's are drawn, so a chosen station can show all of its items.
 */
export function PhoneList({ model }: { model: DashboardViewModel }) {
  const listed = phoneState(model);
  const context: RowContext = { runs: model.activeWork.runs, showRepository: model.repositories.length > 1 && model.boardFilters?.repositories.length !== 1 };
  return (
    <section class="phone-list" aria-label={listed === "needs-you" ? "Items" : LABEL[listed]} data-phone-list={listed}>
      {GROUPS.map((group) => (
        <RowList key={group} group={group} items={group === "done" ? phoneDoneItems(model) : phoneListItems(model, group)} context={context} hidden={group !== listed} />
      ))}
    </section>
  );
}
