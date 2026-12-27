import { STOP_BOUND_MS } from "../core/stop-bounds";

/*
 * The stop's hard bound (p6-design.md §4.7, core/stop-bounds.ts): armed at the signal, it ends the process non-zero if
 * the stop is not done by then, whatever it was waiting for. Its timer holds the process open on purpose: a stop that
 * hangs on a promise nothing settles exits by it, never as a clean stop.
 */

/** The words the hard stop says as it exits. */
export const HARD_STOP_WORDS = `stopping: not done ${STOP_BOUND_MS / 1000} s after the signal: exiting now`;

/** Arms the hard stop for a signal that came at `signalledAt`: `exit` runs once its bound has passed. Resolves to its cancel. */
export function armHardStop(options: { signalledAt: number; boundMs?: number; now?: () => number; timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }; exit(): void; log(text: string): void }): () => void {
  const timers = options.timers ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  const left = Math.max(0, options.signalledAt + (options.boundMs ?? STOP_BOUND_MS) - (options.now ?? Date.now)());
  let done = false;
  const handle = timers.set(() => {
    if (done) return;
    done = true;
    try { options.log(HARD_STOP_WORDS); } catch { /* the log's failure never keeps the process alive */ }
    options.exit();
  }, left);
  return () => { done = true; timers.clear(handle); };
}
