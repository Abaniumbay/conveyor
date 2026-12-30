import { blockedBy, boardTrack, phoneBoardState, phoneListItems, snakeRows, waitReason } from "./app/derive";
import { icons, itemHref } from "./board-track";
import type { ActiveRunViewModel, DashboardViewModel, IssueCardViewModel, ItemState } from "./types";

/** The state the phone board lists for a view model. */
export function phoneState(model: Pick<DashboardViewModel, "boardStates" | "boardFilters">): ItemState {
  return phoneBoardState(model.boardStates, model.boardFilters?.state);
}

/** A column's centre as a share of the row, in percent. */
const centre = (column: number) => (column - 1) * 25 + 12.5;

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
          <ol class={`snake-row${row.tall ? " snake-row--tall" : ""}`} style={style} key={index}>
            {row.stations.map(({ station, column }) => (
              <li class={`snake-station snake-station--${station.fill}${station.count > 0 ? "" : " snake-station--empty"}${station.kind === "done" ? " snake-station--done" : ""}`} style={`grid-column:${column}`} key={station.id}>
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
    </nav>
  );
}

const EMPTY: Record<Exclude<ItemState, "needs-you">, string> = { working: "Nothing is being worked on", blocked: "Nothing is blocked", waiting: "Nothing is waiting" };
const LABEL: Record<Exclude<ItemState, "needs-you">, string> = { working: "Working", blocked: "Blocked", waiting: "Waiting" };

interface RowContext { runs: readonly ActiveRunViewModel[]; showRepository: boolean }

/** What a row shows at its start and its end for its state: the agent's badge and time, the sign and "by 1080", or the wait's icon and reason. */
function RowEnds({ issue, state, context }: { issue: IssueCardViewModel; state: Exclude<ItemState, "needs-you">; context: RowContext }) {
  if (state === "working") {
    const run = context.runs.find((candidate) => candidate.issueId === issue.id);
    return { start: <span class="work-badge" aria-hidden="true">{run?.agent ? run.agent.slice(0, 1).toUpperCase() : "⚙"}</span>, end: run && <time class="phone-row-side" dateTime={run.startedAt} data-relative-time>…</time> };
  }
  if (state === "blocked") {
    const by = blockedBy(issue);
    return { start: icons.blocked, end: by && <span class="phone-row-side">by {by.number}{by.more > 0 ? ` +${by.more}` : ""}</span> };
  }
  const reason = waitReason(issue);
  const start = reason.kind === "paused" || reason.kind === "repository-paused" ? icons.pause : reason.kind === "queued" ? icons.lines : icons.clock;
  return { start, end: reason.since ? <time class="phone-row-side" dateTime={reason.since} data-relative-time>…</time> : reason.text && <span class="phone-row-side">{reason.text}</span> };
}

/** Under the counts on a phone: the chosen state's items as rows that open the item, or, for Needs you, nothing, as its cards are the list. */
export function PhoneList({ model }: { model: DashboardViewModel }) {
  const state = phoneState(model);
  if (state === "needs-you") return null;
  const items = phoneListItems(model, state);
  const context: RowContext = { runs: model.activeWork.runs, showRepository: model.repositories.length > 1 && model.boardFilters?.repositories.length !== 1 };
  return (
    <section class="phone-list" aria-label={LABEL[state]} data-phone-list={state}>
      {items.length === 0 ? <p class="phone-list-empty">{EMPTY[state]}</p> : (
        <ol>
          {items.map(({ issue, stationId, stationName }) => {
            const ends = RowEnds({ issue, state, context });
            return (
              <li key={issue.id} data-phone-row-station={stationId}>
                <a class={`phone-row phone-row--${state} repo-color-${issue.repositoryColor}`} href={itemHref(issue)} data-phone-row={issue.id}>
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
    </section>
  );
}
