// The phone board's station choice: choosing a station on the phone's track limits the list under the counts to
// it, and choosing it again clears that. The choice lives here, so a live redraw keeps it.

let chosen: string | null = null;

/** Applies the chosen station to the track's buttons, the list's rows and the Needs you cards; a station gone from the track clears it. */
export function applyPhoneStation(root: ParentNode): void {
  const buttons = [...root.querySelectorAll<HTMLElement>("[data-phone-station]")];
  if (chosen !== null && !buttons.some((button) => button.dataset.phoneStation === chosen)) chosen = null;
  for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.phoneStation === chosen));
  for (const row of root.querySelectorAll<HTMLElement>("[data-phone-row-station]")) row.hidden = chosen !== null && row.dataset.phoneRowStation !== chosen;
  for (const card of root.querySelectorAll<HTMLElement>("[data-needs-you-station]")) card.toggleAttribute("data-phone-away", chosen !== null && card.dataset.needsYouStation !== chosen);
}

/** Listens for a choice of station on the phone's track. */
export function bindPhoneBoard(root: HTMLElement): void {
  root.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-phone-station]") : null;
    if (!button) return;
    const station = button.dataset.phoneStation ?? null;
    chosen = chosen === station ? null : station;
    applyPhoneStation(root);
  });
}
