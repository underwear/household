import type { EventEmitter } from "node:events";
import { describeError, errorKind, withheldDetails } from "../infra/failures";
import { errorRef } from "../infra/mcp-server";

/** What the guard listens on: the daemon's `process`; an emitter of their own in tests. */
export type ProcessEvents = Pick<EventEmitter, "on" | "off">;

/** More uncaught exceptions than this within `STRAY_WINDOW_MS` stop the daemon. */
export const STRAY_LIMIT = 5;
/** The errors of each kind a minute logged one by one; the rest of that minute is one line with their count. */
export const ERRORS_SHOWN = 5;
export const STRAY_WINDOW_MS = 60_000;
/** How long the stop for a crash loop may take before the daemon exits all the same. */
export const CRASH_STOP_TIMEOUT_MS = 5_000;
/** The stack frames a line keeps: enough to find the code, not a page of the log. */
const FRAMES = 6;
/** The most of an error's redacted words and frames a line keeps (`DETAILS_CUT` marks the rest as cut). */
export const DETAILS_MAX = 2_048;
export const DETAILS_CUT = "… [truncated]";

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
  /**
   * Whether the start has finished (p3-design.md §3.2 step 12); finished unless given. Before it every error is logged
   * and ends the process with 1, as Bun's own default would: never a half-started daemon.
   */
  started?(): boolean;
  /** The plugin whose code an error's stack names (app/plugin-breaker.ts `pluginOfStack`), or undefined. */
  attribute?(error: unknown): string | undefined;
  /** Before the start finished: that plugin's death, recorded before the exit (the crash-loop breaker). */
  died?(id: string): void;
  /** Before the start finished, for an error no plugin's frame names: core's own, so no plugin in its start is blamed. */
  startFailed?(): void;
  /**
   * After it: the plugin's error is its own. It is failed and turned off (its reason the ref of the line logged, or of
   * none when the minute's lines were used up); Household runs on, and the error counts toward no crash loop.
   */
  failPlugin?(id: string, ref: string | undefined): void;
  /** The crash loop's stop begins: what the plugins' breaker keeps of this exit (the plugins errors named meanwhile). */
  exiting?(attributed: readonly string[]): void;
  now?: () => number;
  /** Runs `fn` after `ms` (`setTimeout`, not keeping the process up); the answer cancels it. */
  schedule?: (fn: () => void, ms: number) => () => void;
  limit?: number;
  /** The errors of each kind a minute logged one by one (`ERRORS_SHOWN`). */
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

/** The two kinds of error the guard hears, as its lines name them: one of each, and many. */
const KINDS = {
  unhandledRejection: { one: "a promise's rejection nothing handled", many: "promise rejections nothing handled" },
  uncaughtException: { one: "an exception nothing caught", many: "exceptions nothing caught" },
} as const;
type Kind = keyof typeof KINDS;

/**
 * The daemon's last line of defence, the one owner of what an error nothing handled does. Before the start has finished
 * (`started`) every one is logged, redacted, and ends the process with 1, as Bun's own default would: never a
 * half-started daemon; one a plugin's stack frame names (`attribute`) is first recorded as that plugin's death (the
 * crash-loop breaker, app/plugin-breaker.ts). After it, a plugin's error fails that plugin alone (`failPlugin`) and
 * counts toward no crash loop. Any other promise's rejection nothing handled, or exception nothing caught, is logged
 * under a ref, redacted, and the daemon runs on: of each kind, the first `shown` a minute one by one, the rest
 * of that minute as one line with their count. More than `limit` exceptions within `windowMs`, though, mean something
 * is broken for good: the guard says so once, runs the daemon's stop for at most `stopTimeoutMs`, and exits with 1, so
 * that its service manager starts it afresh; the errors that come meanwhile are only counted, and said in one line as
 * it exits. The listeners never throw.
 */
export function guardStrayErrors(options: StrayErrorOptions): StrayErrors {
  const { events, log, redact } = options;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? later;
  const limit = options.limit ?? STRAY_LIMIT;
  const shown = options.shown ?? ERRORS_SHOWN;
  const windowMs = options.windowMs ?? STRAY_WINDOW_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? CRASH_STOP_TIMEOUT_MS;
  let handled = 0;
  let thrown: number[] = [];
  let looping = false;
  /** The errors that came once the crash loop's stop began: only counted. */
  let whileStopping = 0;
  // Each kind's minute: when it began, how many were logged one by one, how many only counted.
  const minutes = new Map<Kind, { from: number; logged: number; counted: number; cancel?: () => void }>();

  const write = (line: string) => { try { log(line); } catch { /* the log is gone: there is nowhere left to say it */ } };
  /** Ends a kind's minute: what it only counted is said in one line. */
  const closeMinute = (kind: Kind) => {
    const ended = minutes.get(kind);
    minutes.delete(kind);
    ended?.cancel?.();
    if (ended?.counted) write(`${ended.counted} more unexpected error(s) (${KINDS[kind].many}) in a minute, not logged one by one; Household runs on`);
  };
  /** Everything counted and not yet said, said: each kind's minute, and what came during the crash loop's stop. */
  const sayCounts = () => {
    for (const kind of [...minutes.keys()]) closeMinute(kind);
    if (whileStopping) write(`${whileStopping} more unexpected error(s) while Household stopped, not logged one by one`);
    whileStopping = 0;
  };
  /**
   * Logs `error` under a ref (resolved to it), unless its kind had its `shown` this minute: then it is counted, for one
   * line at the minute's end. `plugin`: the plugin its stack names, said in the line.
   */
  const report = (kind: Kind, error: unknown, at: number, plugin?: string): string | undefined => {
    const current = minutes.get(kind);
    if (current && at - current.from >= windowMs) closeMinute(kind);
    const minute = minutes.get(kind) ?? { from: at, logged: 0, counted: 0 };
    minutes.set(kind, minute);
    if (minute.logged < shown) {
      minute.logged++;
      const ref = errorRef();
      write(plugin === undefined
        ? `an unexpected error (ref ${ref}, ${KINDS[kind].one}): ${details(error, redact)}; Household runs on`
        : `an unexpected error from plugin ${plugin}'s code (ref ${ref}, ${KINDS[kind].one}): ${details(error, redact)}; the plugin is turned off, Household runs on`);
      return ref;
    }
    if (!minute.counted++) minute.cancel = schedule(() => closeMinute(kind), Math.max(0, minute.from + windowMs - at));
    return undefined;
  };
  /** The plugins whose code errors named since the guard was installed, for the crash loop's record. */
  const attributed = new Set<string>();
  /** The plugin an error's stack names, if any (a failing attribution names none). */
  const pluginOf = (error: unknown) => { try { return options.attribute?.(error); } catch { return undefined; } };
  /**
   * Before the start has finished: the error logged (redacted, with its plugin's name when its stack names one, that
   * plugin's death recorded first), then the exit with 1. True when it was so.
   */
  const whileStarting = (kind: Kind, error: unknown): boolean => {
    if (!options.started || options.started()) return false;
    const plugin = pluginOf(error);
    try { if (plugin !== undefined) options.died?.(plugin); else options.startFailed?.(); } catch { /* the marker cannot be written: the exit still happens */ }
    write(`an unexpected error while Household starts${plugin === undefined ? "" : ` from plugin ${plugin}'s code`} (ref ${errorRef()}, ${KINDS[kind].one}): ${details(error, redact)}; Household stops`);
    options.exit(1);
    return true;
  };
  /** After the start: a plugin's error fails that plugin alone. True when the error was a plugin's. */
  const pluginError = (kind: Kind, error: unknown, at: number): boolean => {
    const plugin = pluginOf(error);
    if (plugin === undefined) return false;
    attributed.add(plugin);
    const ref = report(kind, error, at, plugin);
    try { options.failPlugin?.(plugin, ref); } catch { /* it is failed as far as it can be */ }
    return true;
  };
  const onRejection = (reason: unknown) => {
    handled++;
    try {
      if (whileStarting("unhandledRejection", reason)) return;
      if (looping) { whileStopping++; return; }
      const at = now();
      if (pluginError("unhandledRejection", reason, at)) return;
      report("unhandledRejection", reason, at);
    } catch { /* the clock or the timer failed: this one goes unsaid, the daemon runs on */ }
  };
  const onException = (error: unknown) => {
    handled++;
    try {
      if (whileStarting("uncaughtException", error)) return;
      if (looping) { whileStopping++; return; }
      const at = now();
      if (pluginError("uncaughtException", error, at)) return;
      report("uncaughtException", error, at);
      thrown = [...thrown.filter((each) => at - each < windowMs), at];
      if (thrown.length <= limit) return;
      looping = true;
      write(CRASH_LOOP_LINE);
      try { options.exiting?.([...attributed]); } catch { /* the breaker keeps nothing of this exit */ }
      // The stop's own failure is the stop's to log; whatever it does, the process ends, with 1, its counts said first.
      const deadline = new Promise<void>((resolve) => { schedule(resolve, stopTimeoutMs); });
      const stopped = Promise.resolve().then(() => options.stop()).catch(() => {});
      void Promise.race([stopped, deadline]).then(() => { sayCounts(); options.exit(1); });
    } catch { /* the clock or the timer failed, or the stop could not be started: the daemon runs on */ }
  };
  events.on("unhandledRejection", onRejection);
  events.on("uncaughtException", onException);
  return {
    handled: () => handled,
    remove() {
      events.off("unhandledRejection", onRejection);
      events.off("uncaughtException", onException);
      sayCounts();
    },
  };
}

/**
 * The error's kind, its redacted message and its first stack frames, on one line, cut to `DETAILS_MAX` (redacted
 * first: a cut never leaves part of a secret behind); its kind alone when they cannot be redacted.
 */
function details(error: unknown, redact: (text: string) => string): string {
  try {
    const kind = errorKind(error) ?? (error instanceof Error ? "an error" : "a value thrown");
    const message = error instanceof Error ? error.message : describeError(error);
    const stack = error instanceof Error ? error.stack : undefined;
    const frames = typeof stack === "string" ? stack.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("at ")).slice(0, FRAMES) : [];
    const words = redact(String(message));
    return cut(`${kind}: ${words}${frames.length ? ` (${redact(frames.join(" < "))})` : ""}`);
  } catch (why) {
    return withheldDetails(error, why);
  }
}

/** `text` at most `DETAILS_MAX` long, marked when cut (never in the middle of a surrogate pair). */
function cut(text: string): string {
  if (text.length <= DETAILS_MAX) return text;
  let end = DETAILS_MAX - DETAILS_CUT.length;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
  return text.slice(0, end) + DETAILS_CUT;
}
