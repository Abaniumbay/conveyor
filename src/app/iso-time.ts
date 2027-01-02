/** A time in milliseconds as an ISO string (kept apart so callers that take their time from a clock read no date themselves). */
export const isoAt = (ms: number): string => new Date(ms).toISOString();
