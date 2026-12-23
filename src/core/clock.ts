/** What time it is, and running something later (returns how to cancel it): a batch's quiet window, a live message's next edit. */
export interface Clock {
  now(): number;
  after(ms: number, run: () => void): () => void;
}

/**
 * The longest a timer can wait: a longer delay overflows to 1 ms (and fires in a loop when re-armed). A wait that may
 * be longer (a token's expiry weeks ahead) waits at most this, then looks again.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export const CLOCK: Clock = {
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};
