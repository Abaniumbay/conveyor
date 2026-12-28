// A timer for a due time that may be further away than the timer API allows.

/** The longest delay `setTimeout` takes: a larger one overflows and fires after 1 ms. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export interface LongTimeout {
  /** Stops the timer; whatever part of the wait is left is not waited for. */
  clear(): void;
}

/** Runs `fire` after `delayMs`, however long: a wait beyond the timer API's limit is made of shorter ones. */
export function setLongTimeout(fire: () => void, delayMs: number): LongTimeout {
  let timer: ReturnType<typeof setTimeout>;
  const wait = (left: number) => {
    if (left > MAX_TIMEOUT_MS) timer = setTimeout(() => wait(left - MAX_TIMEOUT_MS), MAX_TIMEOUT_MS);
    else timer = setTimeout(fire, left);
  };
  wait(delayMs);
  return { clear: () => clearTimeout(timer) };
}
