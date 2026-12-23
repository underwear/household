import type { EventEmitter } from "node:events";
import { describeError, errorKind, withheldDetails } from "../infra/failures";
import { errorRef } from "../infra/mcp-server";

/** What the guard listens on: the daemon's `process`; an emitter of their own in tests. */
export type ProcessEvents = Pick<EventEmitter, "on" | "off">;

/** More uncaught exceptions than this within `STRAY_WINDOW_MS` stop the daemon. */
export const STRAY_LIMIT = 5;
/** The rejections a minute logged one by one; the rest of that minute is one line with their count. */
export const REJECTIONS_SHOWN = 5;
export const STRAY_WINDOW_MS = 60_000;
/** How long the stop for a crash loop may take before the daemon exits all the same. */
export const CRASH_STOP_TIMEOUT_MS = 5_000;
/** The stack frames a line keeps: enough to find the code, not a page of the log. */
const FRAMES = 6;

export const CRASH_LOOP_LINE = `more than ${STRAY_LIMIT} unexpected errors within a minute: Household stops, so that its service manager starts it afresh`;

/** What `house status` and `house doctor` say of the unexpected errors the running daemon logged and ran on after. */
export function strayErrorsLine(count: number): string {
  return `${count} unexpected error(s) since Household started, each in its log under a ref; it runs on`;
}

export interface StrayErrorOptions {
  events: ProcessEvents;
  /** Writes a line to the owner's log (the event log). */
  log(line: string): void;
  /**
   * An error's text as the log may keep it: every secret Household knows and every credential shape taken out. May
   * throw (the secrets cannot be read): the line then says the error's kind, never its words.
   */
  redact(text: string): string;
  /** The daemon's normal stop, run once when uncaught exceptions come faster than the limit. */
  stop(): Promise<unknown>;
  /** Ends the process (`process.exit`): with 1 once that stop is done or has run out of time. */
  exit(code: number): void;
  now?: () => number;
  /** Runs `fn` after `ms` (`setTimeout`, not keeping the process up); the answer cancels it. */
  schedule?: (fn: () => void, ms: number) => () => void;
  limit?: number;
  shown?: number;
  windowMs?: number;
  stopTimeoutMs?: number;
}

export interface StrayErrors {
  /** How many errors nothing else handled there were since the guard was installed, logged one by one or counted. */
  handled(): number;
  /** Stops listening (the process's own handling, an exit, applies again), and logs the count still unsaid. */
  remove(): void;
}

// Not unref'd: a stop that hangs once all else is closed still ends in the exit with 1, never in a quiet exit with 0.
const later = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

/**
 * The running daemon's last line of defence (installed once its start has completed; a failure before then exits, as
 * ever, so there is never a half-started daemon). A promise's rejection nothing handled is logged under a ref, redacted,
 * and the daemon runs on: the first `shown` a minute one by one, the rest of that minute as one line with their count.
 * An exception nothing caught is logged the same way, and the daemon runs on too, unless more than `limit` come within
 * `windowMs`: then something is broken for good, and the guard says so once, runs the daemon's stop for at most
 * `stopTimeoutMs`, and exits with 1, so that its service manager starts it afresh. The listeners never throw.
 */
export function guardStrayErrors(options: StrayErrorOptions): StrayErrors {
  const { events, log, redact } = options;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? later;
  const limit = options.limit ?? STRAY_LIMIT;
  const shown = options.shown ?? REJECTIONS_SHOWN;
  const windowMs = options.windowMs ?? STRAY_WINDOW_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? CRASH_STOP_TIMEOUT_MS;
  let handled = 0;
  let thrown: number[] = [];
  let looping = false;
  // This minute's rejections: when it began, how many were logged one by one, how many only counted.
  let minute: { from: number; logged: number; counted: number; cancel?: () => void } | undefined;

  const write = (line: string) => { try { log(line); } catch { /* the log is gone: there is nowhere left to say it */ } };
  const report = (error: unknown, what: string) => write(`an unexpected error (ref ${errorRef()}, ${what}): ${details(error, redact)}; Household runs on`);
  /** Ends this minute of rejections: what it only counted is said in one line. */
  const closeMinute = () => {
    const ended = minute;
    minute = undefined;
    ended?.cancel?.();
    if (ended?.counted) write(`${ended.counted} more unexpected error(s) (promise rejections nothing handled) in a minute, not logged one by one; Household runs on`);
  };
  const onRejection = (reason: unknown) => {
    handled++;
    try {
      const at = now();
      if (minute && at - minute.from >= windowMs) closeMinute();
      minute ??= { from: at, logged: 0, counted: 0 };
      if (minute.logged < shown) {
        minute.logged++;
        report(reason, "a promise's rejection nothing handled");
        return;
      }
      if (!minute.counted++) minute.cancel = schedule(closeMinute, Math.max(0, minute.from + windowMs - at));
    } catch { /* the clock or the timer failed: this one goes unsaid, the daemon runs on */ }
  };
  const onException = (error: unknown) => {
    handled++;
    report(error, "an exception nothing caught");
    try {
      const at = now();
      thrown = [...thrown.filter((each) => at - each < windowMs), at];
      if (thrown.length <= limit || looping) return;
      looping = true;
      write(CRASH_LOOP_LINE);
      // The stop's own failure is the stop's to log; whatever it does, the process ends, with 1.
      const deadline = new Promise<void>((resolve) => { schedule(resolve, stopTimeoutMs); });
      const stopped = Promise.resolve().then(() => options.stop()).catch(() => {});
      void Promise.race([stopped, deadline]).then(() => options.exit(1));
    } catch { /* the stop could not be started: the daemon runs on */ }
  };
  events.on("unhandledRejection", onRejection);
  events.on("uncaughtException", onException);
  return {
    handled: () => handled,
    remove() {
      events.off("unhandledRejection", onRejection);
      events.off("uncaughtException", onException);
      closeMinute();
    },
  };
}

/** The error's kind, its redacted message and its first stack frames, on one line; its kind alone when they cannot be redacted. */
function details(error: unknown, redact: (text: string) => string): string {
  try {
    const kind = errorKind(error) ?? (error instanceof Error ? "an error" : "a value thrown");
    const message = error instanceof Error ? error.message : describeError(error);
    const stack = error instanceof Error ? error.stack : undefined;
    const frames = typeof stack === "string" ? stack.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("at ")).slice(0, FRAMES) : [];
    const words = redact(String(message));
    return `${kind}: ${words}${frames.length ? ` (${redact(frames.join(" < "))})` : ""}`;
  } catch (why) {
    return withheldDetails(error, why);
  }
}
