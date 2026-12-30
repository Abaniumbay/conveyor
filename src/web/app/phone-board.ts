// The phone board's station choice: choosing a station on the phone's track lists every item it holds, whatever
// state the tabs list: its Needs you cards, each item shown, then its rows by state. Choosing it again, Show all or
// a tab clears it. The choice lives here, so a live redraw keeps it.

let chosen: string | null = null;

/** Names the chosen station and its count above the counts, or hides the heading without one. */
function showStationHead(root: ParentNode, station: HTMLElement | undefined): void {
  const head = root.querySelector<HTMLElement>("[data-phone-station-head]");
  const title = head?.querySelector("[data-phone-station-title]");
  if (!head || !title) return;
  head.hidden = !station;
  const count = Number(station?.querySelector(".snake-dot")?.textContent || 0);
  title.textContent = station ? `${station.querySelector(".snake-name")?.textContent ?? ""} · ${count} ${count === 1 ? "item" : "items"}` : "";
}

/** Shows the chosen station's heading, its Needs you cards and its rows, or without one the listed state's rows. */
export function applyPhoneStation(root: ParentNode): void {
  const buttons = [...root.querySelectorAll<HTMLElement>("[data-phone-station]")];
  const station = buttons.find((button) => button.dataset.phoneStation === chosen);
  if (!station) chosen = null;
  for (const button of buttons) button.setAttribute("aria-pressed", String(button === station));
  const open = chosen !== null;
  if (root instanceof HTMLElement) root.toggleAttribute("data-phone-station-open", open);
  showStationHead(root, station);
  const listed = root.querySelector<HTMLElement>("[data-phone-list]")?.dataset.phoneList;
  for (const group of root.querySelectorAll<HTMLElement>("[data-phone-group]")) {
    const rows = [...group.querySelectorAll<HTMLElement>("[data-phone-row-station]")];
    for (const row of rows) row.hidden = open && row.dataset.phoneRowStation !== chosen;
    group.hidden = open ? !rows.some((row) => !row.hidden) : group.dataset.phoneGroup !== listed;
  }
  const cards = [...root.querySelectorAll<HTMLElement>("[data-needs-you-station]")];
  for (const card of cards) card.toggleAttribute("data-phone-away", open && card.dataset.needsYouStation !== chosen);
  root.querySelector("[data-needs-you]")?.toggleAttribute("data-phone-station-cards", open && cards.some((card) => card.dataset.needsYouStation === chosen));
}

/** Listens for a choice of station on the phone's track, for Show all, and for a tab, which lists its state again. */
export function bindPhoneBoard(root: HTMLElement): void {
  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLElement>("[data-phone-station]");
    if (button) {
      const station = button.dataset.phoneStation ?? null;
      chosen = chosen === station ? null : station;
    } else if (target?.closest("[data-phone-station-clear], [data-state-filter]") && chosen !== null) {
      chosen = null;
    } else return;
    applyPhoneStation(root);
  });
}
