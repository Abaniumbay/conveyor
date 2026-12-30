import type { ComponentChildren } from "preact";
import { phoneBoardState } from "./app/derive";
import type { DashboardViewModel, ItemState } from "./types";

/** The four states in the board's order, with the value each sets in the `state` address parameter. */
export const BOARD_STATES: readonly { state: ItemState; param: string; label: string }[] = [
  { state: "needs-you", param: "needs-you", label: "Needs you" },
  { state: "working", param: "running", label: "Working" },
  { state: "blocked", param: "blocked", label: "Blocked" },
  { state: "waiting", param: "waiting", label: "Waiting" },
];

/** The value of the `state` address parameter for an item state. */
export function stateParam(state: ItemState | undefined): string {
  return BOARD_STATES.find((entry) => entry.state === state)?.param ?? "done";
}

/** A state's mark: a filled orange diamond, a filled cobalt circle, a red no-entry sign or a hollow grey ring. */
export function StateMark({ state }: { state: ItemState }) {
  const shapes: Record<ItemState, ComponentChildren> = {
    "needs-you": <path d="M12 2.5 21.5 12 12 21.5 2.5 12z" />,
    working: <circle cx="12" cy="12" r="9.5" />,
    blocked: <><circle cx="12" cy="12" r="8.5" /><path d="M6 6l12 12" /></>,
    waiting: <circle cx="12" cy="12" r="8.5" />,
  };
  return <svg class={`state-mark state-mark--${state}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">{shapes[state]}</svg>;
}

const NO_COUNTS: Record<ItemState, number> = { "needs-you": 0, working: 0, blocked: 0, waiting: 0 };

/** The board's state counts and its filters: the repositories, Find and Clear. */
export function BoardBar({ model }: { model: DashboardViewModel }) {
  const counts = model.boardStates ?? NO_COUNTS;
  const state = model.boardFilters?.state ?? null;
  const q = model.boardFilters?.q ?? "";
  const active = (model.boardFilters?.repositories.length ?? 0) > 0 || q.trim() !== "" || state !== null;
  // A phone always lists one state: the chosen one, else the first with items.
  const listed = phoneBoardState(counts, state);
  return (
    <section class="board-bar" data-board-filters aria-label="States and filters">
      <div class="state-counts" role="group" aria-label="Show a state">
        {BOARD_STATES.map((entry) => (
          <button type="button" class={`state-count state-count--${entry.state}`} data-state-filter={entry.param} aria-pressed={state === entry.param ? "true" : "false"} data-phone-chosen={listed === entry.state || undefined} key={entry.state}>
            <StateMark state={entry.state} /><strong data-state-count={entry.state}>{counts[entry.state]}</strong><span>{entry.label}</span>
          </button>
        ))}
      </div>
      <button type="button" class="board-search-toggle" data-fold-toggle="filters" aria-expanded="true" aria-controls="board-filters-body" aria-label="Search and filters">
        <SearchIcon />
      </button>
      <div class="fold-body board-filter-fields" id="board-filters-body"><div class="fold-inner">
        <form method="get" action="/board" data-filter-form>
          <RepositoryMenu model={model} />
          <label class="board-find">
            <SearchIcon />
            <span class="sr-only">Find</span>
            <input type="search" name="q" value={q} placeholder="Find" data-filter-search />
          </label>
          <button type="submit" class="sr-only">Find</button>
          <button type="button" class="board-filter-clear-button" data-filter-clear hidden={!active}>Clear</button>
        </form>
      </div></div>
      <p class="sr-only" data-filter-summary aria-live="polite" />
    </section>
  );
}

function SearchIcon() {
  return <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5 5" /></svg>;
}

/** The repository filter as a menu of checkboxes, because the address takes several `repo` values; it lists the repositories with unfinished items or a problem. */
function RepositoryMenu({ model }: { model: DashboardViewModel }) {
  const selected = model.boardFilters?.repositories ?? [];
  const unfinished = [...model.backlog, ...model.stages.flatMap((stage) => stage.issues)];
  const counts = new Map<string, { items: number; needsYou: number }>();
  for (const issue of unfinished) {
    const entry = counts.get(issue.repository) ?? { items: 0, needsYou: 0 };
    entry.items += 1;
    if (issue.boardState === "needs-you") entry.needsYou += 1;
    counts.set(issue.repository, entry);
  }
  const label = selected.length === 0 ? "All repositories" : selected.length === 1 ? selected[0] : `${selected.length} repositories`;
  return (
    <details class="repository-menu" data-repository-menu>
      <summary>{label}</summary>
      <fieldset class="repository-menu-list">
        <legend class="sr-only">Repositories</legend>
        {model.repositories.filter((repository) => counts.has(repository.id) || repository.health === "degraded" || selected.includes(repository.id)).map((repository) => {
          const count = counts.get(repository.id) ?? { items: 0, needsYou: 0 };
          return (
            <label class="repository-menu-entry" key={repository.id}>
              <input type="checkbox" name="repo" value={repository.id} data-filter-repository={repository.id} checked={selected.includes(repository.id)} />
              <span class="repository-menu-name">{repository.id}</span>
              <b>{count.items}</b>
              {count.needsYou > 0 && <em>{count.needsYou} needs you</em>}
              {repository.pause && <span class="repository-menu-note">Paused</span>}
              {repository.health === "degraded" && <span class="repository-menu-note repository-menu-note--degraded">Degraded</span>}
            </label>
          );
        })}
        <a href="/repositories" class="repository-menu-all">Repositories</a>
      </fieldset>
    </details>
  );
}
