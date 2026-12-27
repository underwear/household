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

/**
 * The stop's one controller (p6-design.md §4.7): `begin(signalledAt)`, called synchronously at the signal before anything
 * else (and at a failed start's cleanup), sets every gate the stop needs at once, each hook isolated from the others: the
 * fence on plugins' reloads, the built-in keepers' `mayRenew`, the plugins' lease admission and their lease deadline's
 * timer. Hooks registered after it began run at once. Only the first `begin` counts: every deadline counts from it.
 */
export class StopController {
  private at?: number;
  private readonly hooks = new Set<(signalledAt: number) => void>();

  /** When the stop's signal came; none before. */
  get signalledAt(): number | undefined { return this.at; }

  /** The stop begins at `signalledAt` (once): every hook runs now, one's failure never skipping the next. */
  begin(signalledAt: number): boolean {
    if (this.at !== undefined) return false;
    this.at = signalledAt;
    for (const hook of this.hooks) { try { hook(signalledAt); } catch { /* the other gates close all the same */ } }
    return true;
  }

  /** Runs `hook` as the stop begins (now, if it has). */
  onBegin(hook: (signalledAt: number) => void): void {
    this.hooks.add(hook);
    if (this.at !== undefined) { try { hook(this.at); } catch { /* as in `begin` */ } }
  }

  /** Whether a stop that ends now ended past its hard bound: no clean stop then, exit 1 (both exit paths ask this). */
  overdue(boundMs: number = STOP_BOUND_MS, now: number = Date.now()): boolean {
    return this.at !== undefined && now - this.at > boundMs;
  }
}
