// A container that reached its process limit: the worker saw the engine's own count of rejected forks, and a run that then
// ended non-zero says so in its error. The text is built in one place so every harness and script step names it alike.

/** What a failed run's error says about its container, or the empty text when it never reached its limit. */
export const processLimitCause = (limit: number | null | undefined): string => (limit ? ` because its container reached its process limit of ${limit} processes and threads` : "");
