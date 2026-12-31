// Formats the dashboard shows in the reader's own locale and time zone.

export function formatDateTime(value: string | null | undefined): string {
  const date = new Date(value ?? "");
  if (Number.isNaN(date.getTime())) return String(value ?? "");
  return new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);
}

export function formatClock(value: string | null | undefined): string {
  const date = new Date(value ?? "");
  if (Number.isNaN(date.getTime())) return String(value ?? "");
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
}

/** Whole days and hours, hours and minutes, or minutes. */
export function formatElapsed(secondsValue: number): string {
  const total = Math.max(0, Math.floor(Number(secondsValue) || 0));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** How long ago, to the second, as cards show it: "42s", "41m 07s", "1h 45m 03s"; past a day "2d 3h". */
export function formatSince(secondsValue: number): string {
  const total = Math.max(0, Math.floor(Number(secondsValue) || 0));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${String(minutes).padStart(2, "0")}m ${seconds}s`;
  return minutes ? `${minutes}m ${seconds}s` : `${total}s`;
}

/** How long ago something happened, in its largest unit: "just now", "12 min ago", "3 h ago", "2 d ago". */
export function formatAgo(secondsValue: number): string {
  const minutes = Math.floor(Math.max(0, Number(secondsValue) || 0) / 60);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/** How long until something happens: "in 9 min", "in 2 h 9 min", "in 2 d 23 h"; a time that passed reads "now". */
export function formatUntil(secondsValue: number): string {
  const minutes = Math.floor((Number(secondsValue) || 0) / 60);
  if (minutes < 1) return "now";
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  if (days) return `in ${days} d ${hours} h`;
  return hours ? `in ${hours} h ${minutes % 60} min` : `in ${minutes} min`;
}

export function formatBytes(value: number): string {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "unavailable";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = bytes;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount >= 10 || index === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
}
