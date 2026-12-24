/**
 * How refusals are counted: the window an address's repeats are folded in, the most addresses counted one by one,
 * how many refusals from one address within the last window are a problem worth saying (`alarm`), and how many from
 * all addresses together (`spread`: probing from many addresses, each of them quiet).
 */
export const REFUSAL_FOLDING = { windowMs: 10 * 60_000, addresses: 1000, alarm: 50, spread: 200 };

/** A line about refusals: `info` for each refusal and its repeats, `error` only for probing that keeps on. */
export type RefusalLine = { level: "info" | "error"; text: string };

/** One refusal: where from (`sourceOf`), why (the same source and reason fold together), and how it is said. */
export interface Refusal {
  source: string;
  reason: string;
  /** Its line, said as it comes when it is the first of its source and reason in a window. */
  text: string;
  /** The line for `count` more of the same, `span` being how long they went on ("in 3 min"). */
  more(count: number, span: string): string;
}

/** The problem lines and the line for the counts of sources no longer counted one by one. */
export interface RefusalWords {
  /** `count` refusals from `source` within the last window. */
  alarm(source: string, count: number): string;
  /** `count` refusals from all sources within the last window. */
  spread(count: number): string;
  /** `count` more refusals from `sources` sources set aside (too many to count one by one), over `span`. */
  others(count: number, sources: number, span: string): string;
}

/**
 * Who a refusal is counted against: an IPv4 address (an IPv4-mapped IPv6 one as IPv4), or an IPv6 address's /64,
 * which one host or one network usually holds whole: counting its addresses one by one would count nobody.
 */
export function sourceOf(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right];
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return address;
  return `${groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * Whether `count` came within the last window, exactly: the times of the last `count` only (a ring, bounded whatever
 * comes); `count` of them within `windowMs` of the newest, ends included, is the problem.
 */
class Recent {
  private readonly times: number[] = [];
  private next = 0;

  constructor(private readonly count: number, private readonly windowMs: number) {}

  /** One more at `at`: whether the last `count` came within the window. */
  add(at: number): boolean {
    if (this.times.length < this.count) this.times.push(at);
    else this.times[this.next] = at;
    this.next = (this.next + 1) % this.count;
    // Full, the oldest of the last `count` is the one to be overwritten next.
    return this.times.length === this.count && at - this.times[this.next % this.times.length]! <= this.windowMs;
  }
}

interface Repeats {
  refusal: Refusal;
  first: number;
  last: number;
  count: number;
}

interface Source {
  /** When its folding window began: its repeats are said once it is over. */
  since: number;
  reasons: Map<string, Repeats>;
  recent: Recent;
  last: number;
  alarmedAt?: number;
}

const span = (ms: number) => (ms < 60_000 ? `in ${Math.max(Math.round(ms / 1000), 1)} s` : `in ${Math.round(ms / 60_000)} min`);
/** Whether a problem said at `at` is still the one for `now`: one per window. */
const quiet = (at: number | undefined, now: number, windowMs: number) => at !== undefined && now - at < windowMs;

/**
 * Refusals of an HTTP listener with a source's repeats folded together, as the gateway folds a bot's policy denies: a
 * stranger probing the port must not fill the log, and none of it is a problem the owner has to act on, so every line
 * is information. The first refusal of a source for a reason (no such endpoint, an endpoint's token missing or wrong)
 * within the source's window is said as it comes; the same again is counted, and the count is one more line once the
 * window is over (when the next one comes, or by `expire`). Probing that keeps on is one problem line per window: a
 * source refused `alarm` times within the last window, and all sources together `spread` times. At most `addresses`
 * sources are counted one by one; a new one past them sets the least recent aside, its counts added to one line for
 * all those set aside.
 */
export class RefusalFolding {
  private readonly sources = new Map<string, Source>();
  private readonly all: Recent;
  private spreadAt?: number;
  private others?: { count: number; sources: number; first: number; last: number };

  constructor(
    private readonly write: (line: RefusalLine) => void,
    private readonly words: RefusalWords,
    private readonly now: () => number,
    private readonly options = REFUSAL_FOLDING,
  ) {
    this.all = new Recent(Math.max(options.spread, 1), options.windowMs);
  }

  refused(refusal: Refusal): void {
    const now = this.now();
    const { windowMs } = this.options;
    let source = this.sources.get(refusal.source);
    if (source) {
      this.sources.delete(refusal.source); // most recent last: the least recent is set aside first
      if (now - source.since >= windowMs) this.closeWindow(source, now);
    } else {
      if (this.sources.size >= this.options.addresses) this.setAside(this.sources.keys().next().value!, now);
      source = { since: now, reasons: new Map(), recent: new Recent(Math.max(this.options.alarm, 1), this.options.windowMs), last: now };
    }
    this.sources.set(refusal.source, source);
    source.last = now;
    const repeats = source.reasons.get(refusal.reason);
    if (repeats) {
      repeats.count++;
      repeats.last = now;
    } else {
      source.reasons.set(refusal.reason, { refusal, first: now, last: now, count: 0 });
      this.write({ level: "info", text: refusal.text });
    }
    if (source.recent.add(now) && !quiet(source.alarmedAt, now, windowMs)) {
      source.alarmedAt = now;
      this.write({ level: "error", text: this.words.alarm(refusal.source, this.options.alarm) });
    }
    if (this.all.add(now) && !quiet(this.spreadAt, now, windowMs)) {
      this.spreadAt = now;
      this.write({ level: "error", text: this.words.spread(this.options.spread) });
    }
  }

  /**
   * Windows that are over: their counts are said. A source is forgotten only once all it keeps is strictly older than
   * a window (its newest too): a refusal at the window's very end still counts the ones it began with.
   */
  expire(): void {
    const now = this.now();
    const { windowMs } = this.options;
    for (const [key, source] of [...this.sources]) {
      if (now - source.since >= windowMs) this.closeWindow(source, now);
      if (now - source.last > windowMs && !quiet(source.alarmedAt, now, windowMs)) this.sources.delete(key);
    }
    if (this.others && now - this.others.first >= windowMs) this.sayOthers();
  }

  /** Every count so far is said now (the listener closes). */
  stop(): void {
    const now = this.now();
    for (const source of this.sources.values()) this.closeWindow(source, now);
    this.sources.clear();
    this.sayOthers();
  }

  private closeWindow(source: Source, now: number): void {
    for (const { refusal, first, last, count } of source.reasons.values()) {
      if (count > 0) this.write({ level: "info", text: refusal.more(count, span(last - first)) });
    }
    source.reasons.clear();
    source.since = now;
  }

  /** A source no longer counted one by one: what it still had to say goes into the line for all those set aside. */
  private setAside(key: string, now: number): void {
    const source = this.sources.get(key)!;
    this.sources.delete(key);
    const pending = [...source.reasons.values()].filter((repeats) => repeats.count > 0);
    if (pending.length === 0) return;
    this.others ??= { count: 0, sources: 0, first: now, last: 0 };
    for (const repeats of pending) {
      this.others.count += repeats.count;
      this.others.first = Math.min(this.others.first, repeats.first);
      this.others.last = Math.max(this.others.last, repeats.last);
    }
    this.others.sources++;
  }

  private sayOthers(): void {
    if (this.others) this.write({ level: "info", text: this.words.others(this.others.count, this.others.sources, span(this.others.last - this.others.first)) });
    this.others = undefined;
  }
}
