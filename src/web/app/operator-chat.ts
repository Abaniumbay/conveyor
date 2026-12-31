// The Operator chat: a panel that opens over any view from the floating button. It keeps its own
// state, loads the conversation it shows, and streams a running request as it happens.

import type { SteeringEventViewModel, SteeringViewModel } from "../types";

const STORAGE_KEY = "conveyor:operator-chat";

/** Whether the chat is open, the run it shows (null: the latest), and what was loaded for it. */
export const operatorChat: {
  open: boolean;
  run: string | null;
  steering: SteeringViewModel | null;
  failed: boolean;
  loadedFor: string | null;
  stamp: string;
  request: number;
} = { open: false, run: null, steering: null, failed: false, loadedFor: null, stamp: "", request: 0 };

let source: EventSource | null = null;

function remember(): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ open: operatorChat.open, run: operatorChat.run }));
  } catch { /* A browser without storage forgets the chat on reload. */ }
}

/** Restores the chat a reload left open in this tab. */
export function restoreOperatorChat(): void {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null");
    if (!saved || typeof saved !== "object") return;
    const { open, run } = saved as { open?: unknown; run?: unknown };
    operatorChat.open = open === true;
    operatorChat.run = typeof run === "string" && /^[A-Za-z0-9-]{1,100}$/.test(run) ? run : null;
  } catch { /* Nothing saved. */ }
}

/** Opens the chat on a run, or on the latest conversation when run is null. */
export function openOperatorChat(run: string | null = operatorChat.run): void {
  operatorChat.open = true;
  operatorChat.run = run;
  remember();
}

export function closeOperatorChat(): void {
  operatorChat.open = false;
  remember();
}

function stop(): void {
  source?.close();
  source = null;
}

function stream(schedule: () => void): void {
  const selected = operatorChat.steering?.selected;
  if (!selected || selected.status !== "running" || source) return;
  const loadedFor = operatorChat.loadedFor;
  const last = selected.events.at(-1)?.sequence ?? 0;
  const opened = new EventSource(`/steering/${encodeURIComponent(selected.id)}/events?after=${last}`);
  source = opened;
  opened.addEventListener("update", (message) => {
    const steering = operatorChat.steering;
    const current = steering?.selected;
    if (operatorChat.loadedFor !== loadedFor || !steering || !current) return;
    try {
      const event = JSON.parse(message.data) as SteeringEventViewModel;
      if (!Number.isSafeInteger(event.sequence) || current.events.some((existing) => existing.sequence === event.sequence)) return;
      operatorChat.steering = { ...steering, selected: { ...current, events: [...current.events, event] } };
      schedule();
    } catch { /* A malformed event is skipped. */ }
  });
  opened.addEventListener("done", () => {
    stop();
    // The finished run's status and final report come with a fresh read.
    if (operatorChat.loadedFor === loadedFor) {
      operatorChat.stamp = "";
      setTimeout(schedule, 500);
    }
  });
}

/**
 * Loads what the open chat shows: again when another run is chosen, and when the Operator's runs
 * changed (stamp), keeping the conversation on screen until the new one arrives.
 */
export function syncOperatorChat(stamp: string, schedule: () => void): void {
  if (!operatorChat.open) {
    stop();
    operatorChat.loadedFor = null;
    return;
  }
  const url = `/api/v1/views/operator${operatorChat.run ? `?run=${encodeURIComponent(operatorChat.run)}` : ""}`;
  // A failed read is tried again when the Operator's runs change or the chat is opened again.
  if (url === operatorChat.loadedFor && stamp === operatorChat.stamp) return;
  if (url !== operatorChat.loadedFor) {
    operatorChat.steering = null;
    stop();
  }
  operatorChat.loadedFor = url;
  operatorChat.stamp = stamp;
  operatorChat.failed = false;
  const request = ++operatorChat.request;
  void fetch(url, { headers: { accept: "application/json" }, cache: "no-store" })
    .then(async (response) => {
      if (response.status === 401) return location.assign(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
      const body = await response.json().catch(() => null) as { steering?: SteeringViewModel } | null;
      if (operatorChat.request !== request) return;
      if (!response.ok || !body?.steering) throw new Error("unavailable");
      operatorChat.steering = body.steering;
      stream(schedule);
      schedule();
    })
    .catch(() => {
      if (operatorChat.request !== request) return;
      operatorChat.failed = true;
      schedule();
    });
}
