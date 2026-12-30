// The board's motion from real work: when a live change moves an item to another station, a dot travels along
// the line from where it stood to where it stands now, and every count that changed bumps once. Nothing moves
// without a change behind it, nothing moves under reduced motion, and the first draw only records.

import type { DashboardViewModel } from "../types";
import { itemStations, stationMoves, travelPath } from "./derive";

const TRAVEL_MS = 1400;
const MOST_TRAVELLERS = 6;

let stations: Map<string, string> | null = null;
let counts = new Map<string, string>();

/** The track the reader sees, the phone's or the wide one, with the centre of each station's dot inside it. */
function visibleTrack(root: ParentNode): { track: HTMLElement; centres: Map<string, { x: number; y: number }> } | null {
  const phone = root.querySelector<HTMLElement>(".phone-track");
  const wide = root.querySelector<HTMLElement>(".board > .track");
  const track = phone && phone.getClientRects().length > 0 ? phone : wide && wide.getClientRects().length > 0 ? wide : null;
  if (!track) return null;
  const box = track.getBoundingClientRect();
  const centres = new Map<string, { x: number; y: number }>();
  for (const dot of track.querySelectorAll<HTMLElement>("[data-phone-station] .snake-dot, [data-station] .track-dot")) {
    const id = dot.closest<HTMLElement>("[data-phone-station]")?.dataset.phoneStation ?? dot.closest<HTMLElement>("[data-station]")?.dataset.station;
    const bounds = dot.getBoundingClientRect();
    if (id) centres.set(id, { x: bounds.left + bounds.width / 2 - box.left + track.scrollLeft, y: bounds.top + bounds.height / 2 - box.top + track.scrollTop });
  }
  return { track, centres };
}

/** Sends one dot along the track from a station to another, through every station between them. */
function travel(track: HTMLElement, centres: Map<string, { x: number; y: number }>, from: string, to: string): void {
  const order = [...centres.keys()];
  const start = order.indexOf(from);
  const end = order.indexOf(to);
  if (start < 0 || end < 0) return;
  const passed = (start <= end ? order.slice(start, end + 1) : order.slice(end, start + 1).reverse()).map((id) => centres.get(id)!);
  const keyframes = travelPath(passed, track.clientWidth / 2);
  if (keyframes.length === 0) return;
  const traveller = document.createElement("span");
  traveller.className = "track-traveller";
  traveller.setAttribute("aria-hidden", "true");
  track.append(traveller);
  traveller.animate(keyframes, { duration: TRAVEL_MS, easing: "ease-in-out", fill: "forwards" }).finished.then(() => traveller.remove(), () => traveller.remove());
}

/** Bumps each station count and state count whose number changed since the last draw. */
function bumpCounts(root: ParentNode, animate: boolean): void {
  const next = new Map<string, string>();
  for (const element of root.querySelectorAll<HTMLElement>("[data-phone-station] .snake-dot, [data-station] .track-count, [data-state-count]")) {
    const key = element.closest<HTMLElement>("[data-phone-station]")?.dataset.phoneStation ?? element.closest<HTMLElement>("[data-station]")?.dataset.station ?? element.dataset.stateCount;
    if (!key) continue;
    const name = `${element.className}:${key}`;
    const text = element.textContent ?? "";
    next.set(name, text);
    const before = counts.get(name);
    if (animate && before !== undefined && before !== text) element.animate([{ transform: "scale(1)" }, { transform: "scale(1.3)" }, { transform: "scale(1)" }], { duration: 480, easing: "ease-out" });
  }
  counts = next;
}

/** Records the board after a draw and shows what moved since the last one. */
export function animateBoard(root: ParentNode, model: DashboardViewModel): void {
  if (model.view !== "board") {
    stations = null;
    counts = new Map();
    return;
  }
  const now = itemStations(model);
  const moves = stations ? stationMoves(stations, now) : [];
  const animate = stations !== null && !document.hidden && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  stations = now;
  bumpCounts(root, animate);
  if (!animate || moves.length === 0) return;
  const seen = visibleTrack(root);
  if (!seen) return;
  for (const move of moves.slice(0, MOST_TRAVELLERS)) travel(seen.track, seen.centres, move.from, move.to);
}
