import { timerMs } from "../../core/clock";

/**
 * Waits `ms`, or less if `signal` aborts (at once if it has). A wait longer than a timer takes (a `retry_after` of
 * Telegram's that large) waits that long at most, never overflowing to an at-once retry.
 */
export const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, timerMs(ms));
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
