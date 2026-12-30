// Times the browser localises after a draw: a clock time and a time relative to now.

export function LocalClock({ value }: { value: string }) {
  return <time dateTime={value} data-local-clock>…</time>;
}

export function RelativeTime({ value }: { value: string }) {
  return <time dateTime={value} data-relative-time title={value} aria-label={value} tabIndex={0}>recently</time>;
}
