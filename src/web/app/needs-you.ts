import { needsYouPlacement } from "./derive";

/** The item each station's Needs you card shows, kept across redraws by the item's id. */
const shown = new Map<string, string>();

function entriesOf(card: Element): HTMLElement[] {
  return [...card.querySelectorAll<HTMLElement>("[data-needs-you-entry]")];
}

function show(card: Element, id: string | undefined): void {
  const entries = entriesOf(card);
  const chosen = entries.find((entry) => entry.dataset.needsYouEntry === id) ?? entries[0];
  for (const entry of entries) entry.hidden = entry !== chosen;
}

/** The pager shows the station's next item, after the last the first again. */
function showNextNeedsYou(pager: HTMLElement): void {
  const card = pager.closest<HTMLElement>("[data-needs-you-station]");
  const current = pager.closest<HTMLElement>("[data-needs-you-entry]");
  if (!card || !current) return;
  const entries = entriesOf(card);
  const next = entries[(entries.indexOf(current) + 1) % entries.length];
  if (!next?.dataset.needsYouEntry) return;
  shown.set(card.dataset.needsYouStation ?? "", next.dataset.needsYouEntry);
  show(card, next.dataset.needsYouEntry);
  next.querySelector<HTMLElement>("[data-needs-you-pager]")?.focus();
}

/**
 * Centres each card above its station, keeps the cards apart and inside the track, and draws the line from each card
 * to its station. A phone stacks the cards instead, and the stylesheet ignores the places.
 */
function placeCards(root: ParentNode): void {
  const area = root.querySelector<HTMLElement>("[data-needs-you]");
  const track = root.querySelector<HTMLElement>(".board .track");
  if (!area || !track) return;
  const cards = [...area.querySelectorAll<HTMLElement>("[data-needs-you-station]")];
  const origin = area.getBoundingClientRect();
  const dots = cards.map((card) => root.querySelector(`[data-station="${CSS.escape(card.dataset.needsYouStation ?? "")}"] .track-dot`)?.getBoundingClientRect());
  const { lefts, cardWidth } = needsYouPlacement(dots.map((dot) => dot ? dot.left + dot.width / 2 - origin.left : 0), origin.width);
  cards.forEach((card, index) => {
    card.style.left = `${lefts[index] ?? 0}px`;
    card.style.width = `${cardWidth}px`;
    const line = area.querySelector(`[data-needs-you-line="${CSS.escape(card.dataset.needsYouStation ?? "")}"]`);
    const dot = dots[index];
    if (!line || !dot) return;
    const bottom = card.getBoundingClientRect().bottom - origin.top;
    line.setAttribute("x1", String((lefts[index] ?? 0) + cardWidth / 2));
    line.setAttribute("y1", String(bottom));
    line.setAttribute("x2", String(dot.left + dot.width / 2 - origin.left));
    line.setAttribute("y2", String(dot.top + dot.height / 2 - origin.top));
  });
}

/** After a redraw: each card shows the item it showed before, while that item still needs the owner, and stands in place. */
export function applyNeedsYouCards(root: ParentNode): void {
  for (const card of root.querySelectorAll<HTMLElement>("[data-needs-you-station]")) show(card, shown.get(card.dataset.needsYouStation ?? ""));
  placeCards(root);
}

/**
 * Sends a card's command with its form's fields. While it is sent the button reads "Sending…"; a refusal is shown as
 * text in the card and the button works again. On success the card stays until the live update takes it away.
 */
async function submitNeedsYouForm(form: HTMLFormElement, fields: URLSearchParams, send: (url: string, fields: URLSearchParams) => Promise<unknown>): Promise<void> {
  const button = form.querySelector("button[type='submit']");
  const error = form.closest("[data-needs-you-entry]")?.querySelector("[data-needs-you-error]");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return;
  const label = button.textContent ?? "";
  button.disabled = true;
  button.textContent = "Sending…";
  if (error) error.textContent = "";
  try {
    await send(form.action, fields);
  } catch (failure) {
    button.disabled = false;
    button.textContent = label;
    if (error) error.textContent = failure instanceof Error ? failure.message : "It could not be sent. Try again.";
  }
}

/** The cards' own listeners: the pager, and the forms that send a card's command. */
export function bindNeedsYouCards(root: HTMLElement, fieldsOf: (form: HTMLFormElement) => URLSearchParams, send: (url: string, fields: URLSearchParams) => Promise<unknown>): void {
  root.addEventListener("click", (event) => {
    const pager = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-needs-you-pager]") : null;
    if (pager) showNextNeedsYou(pager);
  });
  root.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-needs-you-form]")) return;
    event.preventDefault();
    void submitNeedsYouForm(form, fieldsOf(form), send);
  });
}
