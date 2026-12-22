import { HouseholdError } from "../core/errors";

/**
 * A reader of a messenger's bot for good: a channel's poller or an inbox. It takes the bot's lock once, as it starts,
 * waiting as long as it takes, and holds it for its whole run. `words`: who it is now (read live, so a bot moved to
 * another workspace or channel is named as it is).
 */
export interface LongReader {
  kind: "channel" | "inbox";
  words: () => string;
}

/**
 * A reader for a while: the setup's wait for a new bot's first message, or a list of a bot's groups. It takes only a
 * bot nothing reads or wants to, and gives way: `stop` ends its reads (`why` said to whoever looks at it) at once and
 * returns; it lets the lock go itself once they have settled.
 */
export interface ShortReader {
  kind: "setup" | "watch";
  stop: (why: string) => void;
}

export type BotReader = LongReader | ShortReader;

const short = (reader: BotReader): reader is ShortReader => reader.kind === "setup" || reader.kind === "watch";

/** A reader in words. */
const readerWords = (reader: BotReader) => (short(reader) ? (reader.kind === "setup" ? "the setup" : "a list of this bot's groups") : reader.words());

interface Held {
  reader: BotReader;
  /** Resolves once the reader let the lock go. */
  released: Promise<void>;
}

/** Waits until `promise` settles or `signal` aborts. */
function until(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void promise.then(done, done);
  });
}

/**
 * One lock per messenger bot (by `<platform>:<bot>`: `channelBotKey`, `inboxBotKey`), held by the reader that reads it:
 * Telegram gives a bot's updates to one reader at a time (a second one cuts the first one's poll short, 409) and
 * forgets what a reader confirmed. Every reader lets the lock go itself, only once its last read has settled: stopping
 * it lets nothing go, so at most one read per bot is ever under way.
 *
 * A reader for good (`hold`) waits for the lock in the background as long as it takes (stopped, it stops waiting),
 * says after `waitMs` who it waits for, and reads the moment it has it; a reader for a while holding it is stopped for
 * it. A reader for a while (`take`) never waits on one for good: it is refused while one holds or wants the bot, and
 * stops another reader for a while (waiting `waitMs` at most for it to let go). Nothing waits on a reader for a while
 * with no end, and no reload waits on any lock.
 */
export class BotReservations {
  private readonly held = new Map<string, Held>();
  /** The readers for good waiting for each bot. */
  private readonly wanting = new Map<string, Set<LongReader>>();

  constructor(private readonly waitMs = 5_000) {}

  /** Who holds `bot`'s lock now, reading it. */
  holderOf(bot: string): BotReader | undefined {
    return this.held.get(bot)?.reader;
  }

  /**
   * `reader`, for good, takes `bot`'s lock, waiting for whoever holds it to let it go (a reader for a while is stopped
   * for it), with no end but `signal`. After `waitMs` still waiting, `waiting` is told who holds it (again whenever that
   * changes). Resolves to the letting go, for the reader to call once its last read has settled; undefined: stopped.
   */
  async hold(bot: string, reader: LongReader, signal: AbortSignal, waiting?: (holder: string) => void): Promise<(() => void) | undefined> {
    const wanting = this.wanting.get(bot) ?? this.wanting.set(bot, new Set()).get(bot)!;
    wanting.add(reader);
    let late = false;
    let told: string | undefined;
    const tell = () => {
      const held = this.held.get(bot);
      if (!late || !held) return;
      const words = readerWords(held.reader);
      if (words !== told) waiting?.((told = words));
    };
    const timer = setTimeout(() => { late = true; tell(); }, this.waitMs);
    try {
      for (;;) {
        if (signal.aborted) return undefined;
        const held = this.held.get(bot);
        if (!held) return this.lock(bot, reader);
        if (short(held.reader)) held.reader.stop(`${reader.words()} reads this bot now`);
        tell();
        await until(held.released, signal);
      }
    } finally {
      clearTimeout(timer);
      wanting.delete(reader);
      if (wanting.size === 0) this.wanting.delete(bot);
    }
  }

  /**
   * A reader for a while takes `bot`'s lock: refused while a reader for good holds or wants it; another reader for a
   * while holding it is stopped first (given `waitMs` to let it go, else this one is refused).
   */
  async take(bot: string, reader: ShortReader): Promise<() => void> {
    for (let deadline = Date.now() + this.waitMs; ;) {
      const wanted = [...this.wanting.get(bot) ?? []][0];
      if (wanted) throw new HouseholdError(`${wanted.words()} is about to read this bot, and a bot has one reader: nothing else may read it now`);
      const held = this.held.get(bot);
      if (!held) return this.lock(bot, reader);
      if (!short(held.reader)) throw new HouseholdError(`${held.reader.words()} reads this bot, and a bot has one reader: nothing else may read it now`);
      const left = deadline - Date.now();
      if (left <= 0) throw new HouseholdError(`${readerWords(held.reader)} still reads this bot: try again in a moment`);
      held.reader.stop(reader.kind === "setup" ? "the setup watches this bot now" : "another list of this bot's groups reads it now");
      const timeout = AbortSignal.timeout(left);
      await until(held.released, timeout);
    }
  }

  /**
   * The written config now gives `bot` to a channel or an inbox: a reader for a while holding it stops at once (`why`
   * said to whoever looks at it), never waited for here; it lets the lock go once its reads have settled.
   */
  stopShort(bot: string, why = "a channel or inbox of this bot was saved"): void {
    const held = this.held.get(bot);
    if (held && short(held.reader)) held.reader.stop(why);
  }

  private lock(bot: string, reader: BotReader): () => void {
    let letGo!: () => void;
    const held: Held = { reader, released: new Promise<void>((resolve) => { letGo = resolve; }) };
    this.held.set(bot, held);
    return () => {
      if (this.held.get(bot) === held) this.held.delete(bot);
      letGo();
    };
  }
}
