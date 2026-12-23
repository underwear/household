import { useEffect, useRef } from "react";
import type { ChatEntryView, ChatPageView } from "../api";

/** A message's number in its channel (`m42`: 42); undefined for any other id. */
export function entrySeq(id: string): number | undefined {
  const found = /^m(\d+)$/.exec(id);
  return found ? Number(found[1]) : undefined;
}

/**
 * The entries shown and those read again as one list, oldest first, by id: an entry read again replaces the one shown
 * (its buttons, outcome or text changed since), the rest stay (an earlier page loaded by "Load earlier"). An entry
 * that reads the same keeps the object shown, so nothing of it is drawn again for a poll that changed nothing.
 */
export function mergeEntries(shown: readonly ChatEntryView[], read: readonly ChatEntryView[]): ChatEntryView[] {
  const byId = new Map(shown.map((entry) => [entry.id, entry]));
  for (const entry of read) {
    const before = byId.get(entry.id);
    if (!before || JSON.stringify(before) !== JSON.stringify(entry)) byId.set(entry.id, entry);
  }
  return [...byId.values()].sort((a, b) => (entrySeq(a.id) ?? 0) - (entrySeq(b.id) ?? 0));
}

/** What the poll waits with: timers and the time, real in the page, fake in a test. */
export interface PollClock {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export interface ChatPollOptions {
  /** How often the newest page is read again. */
  everyMs: number;
  /** How long it goes on without input in the tab. */
  idleMs: number;
  /** The waits after one failed read, then after two or more in a row. */
  backoffMs: readonly [number, number];
}
export const CHAT_POLL: ChatPollOptions = { everyMs: 1500, idleMs: 15 * 60_000, backoffMs: [3000, 10_000] };

export interface ChatPollEvents<Page> {
  page(view: Page): void;
  failed(message: string): void;
  /** It stopped for want of input (true), or goes on again (false). */
  idle(idle: boolean): void;
}

/**
 * Re-reads a chat's newest page while the tab is visible and the chat is shown (design §11): every `everyMs`, one read
 * at a time; after a failure, `backoffMs` (3 s, then 10 s) until one succeeds. With no input in the tab for `idleMs`
 * it stops (`idle`), to save requests; any input starts it again at once. Hidden, it waits; shown again, it reads at
 * once (that counts as input). A read that answers undefined went stale: another follows at once. `stop` ends it and
 * cancels a read under way.
 */
export class ChatPoller<Page = ChatPageView> {
  private timer?: unknown;
  private reading?: AbortController;
  private failures = 0;
  private lastInput: number;
  private shown = true;
  private stopped = false;
  private idle = false;
  /** A read was asked for while one was under way: another follows it at once. */
  private again = false;

  constructor(
    /** Reads the page; undefined: what it read went stale meanwhile (dropped, and read again at once). */
    private readonly read: (signal: AbortSignal) => Promise<Page | undefined>,
    private readonly on: ChatPollEvents<Page>,
    private readonly clock: PollClock,
    private readonly options: ChatPollOptions = CHAT_POLL,
  ) {
    this.lastInput = clock.now();
  }

  start(): void {
    this.tick();
  }

  /** Input in the tab: the idle wait starts over, and a poll that stopped for it goes on at once. */
  input(): void {
    this.lastInput = this.clock.now();
    if (!this.idle) return;
    this.idle = false;
    this.on.idle(false);
    this.tick();
  }

  /** Read now (after a write or a press), whatever the timer says. */
  refresh(): void {
    if (this.reading) { this.again = true; return; }
    this.tick();
  }

  /** The tab was hidden or shown again; coming back counts as input (a read at once, never "Paused" over old messages). */
  visible(shown: boolean): void {
    if (shown === this.shown) return;
    this.shown = shown;
    if (!shown) { this.cancelTimer(); return; }
    this.lastInput = this.clock.now();
    if (this.idle) { this.idle = false; this.on.idle(false); }
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer();
    this.reading?.abort();
    this.reading = undefined;
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return;
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    if (this.stopped || !this.shown || this.reading) return;
    this.cancelTimer();
    if (this.clock.now() - this.lastInput >= this.options.idleMs) {
      if (!this.idle) { this.idle = true; this.on.idle(true); }
      return;
    }
    const reading = new AbortController();
    this.reading = reading;
    this.read(reading.signal).then(
      (view) => {
        if (reading.signal.aborted) return;
        this.failures = 0;
        if (view === undefined) this.again = true;
        else this.on.page(view);
      },
      (error: unknown) => { if (!reading.signal.aborted) { this.failures++; this.on.failed(error instanceof Error ? error.message : String(error)); } },
    ).finally(() => {
      if (this.reading !== reading) return;
      this.reading = undefined;
      if (this.again) { this.again = false; this.tick(); return; }
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.stopped || !this.shown) return;
    const [first, later] = this.options.backoffMs;
    const wait = this.failures === 0 ? this.options.everyMs : this.failures === 1 ? first : later;
    this.timer = this.clock.setTimeout(() => { this.timer = undefined; this.tick(); }, wait);
  }
}

/** The page's own timers and time, for the polls. */
export const PAGE_CLOCK: PollClock = { setTimeout: (run, ms) => window.setTimeout(run, ms), clearTimeout: (handle) => window.clearTimeout(handle as number), now: () => Date.now() };

/** How often the Chat page reads its list of agents again (a scout run started or ended meanwhile). */
export const AGENTS_EVERY_MS = 12_000;

/**
 * Keeps a list current: `read` now (`now`; else first after `everyMs`), then every `everyMs` while the tab is visible
 * (a hidden tab waits); `again` reads at once (after a send or a press, which may start or end a run), or, while the
 * tab is hidden, as soon as it is shown (`shown`). One read at a time; `stop` ends it.
 */
export function followAgents(read: () => Promise<void>, clock: PollClock, visible: () => boolean, everyMs = AGENTS_EVERY_MS, now = true): { again(): void; shown(): void; stop(): void } {
  let timer: unknown, reading = false, queued = false, stopped = false, due = false;
  const schedule = () => { if (!stopped) timer = clock.setTimeout(() => { timer = undefined; if (visible()) run(); else schedule(); }, everyMs); };
  const run = () => {
    if (stopped) return;
    if (reading) { queued = true; return; }
    if (timer !== undefined) { clock.clearTimeout(timer); timer = undefined; }
    reading = true;
    read().catch(() => {}).finally(() => {
      reading = false;
      if (queued) { queued = false; run(); } else schedule();
    });
  };
  if (now) run();
  else schedule();
  return {
    again: () => { if (visible()) run(); else due = true; },
    shown: () => { if (due && visible()) { due = false; run(); } },
    stop: () => { stopped = true; if (timer !== undefined) clock.clearTimeout(timer); },
  };
}

/** How often a page that shows bots' states reads them again (a VM paused for a backup, stopped, started meanwhile). */
export const STATES_EVERY_MS = 10_000;

/**
 * Keeps the bots' states a page shows current while it is open (`refresh`: the app's read of the workspaces): every
 * STATES_EVERY_MS while the tab is visible, never at once (the page was just read). `stop` ends it.
 */
export const followStates = (refresh: () => Promise<void>, clock: PollClock, visible: () => boolean) =>
  followAgents(refresh, clock, visible, STATES_EVERY_MS, false);

/** `followStates` for as long as the component using it is shown, on the page's clock; the latest `refresh` is read. */
export function useFollowedStates(refresh: () => Promise<void>): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const following = followStates(() => latest.current(), PAGE_CLOCK, () => document.visibilityState === "visible");
    return () => following.stop();
  }, []);
}
