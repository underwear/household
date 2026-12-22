import { channelName, type ChannelKinds } from "../core/channels";
import { HouseholdError } from "../core/errors";
import type { House } from "../core/household";

/**
 * What the applied config gives a messenger's bot to for good: a channel or an inbox. Only a policy, for the readers
 * for a while (a list of a bot's groups, the setup's wait): they never take a bot so given. Who reads a bot is the
 * lock's (`BotReservations.acquire`), never this.
 */
export interface BotOwner {
  kind: "channel" | "inbox";
  house: string;
  /** The channel's or inbox's name, for the words of a refusal. */
  name: string;
}

/**
 * A reader of a bot, as it holds the bot's lock: a channel's poller or an inbox's read (for good), or the setup's wait
 * or a list of a bot's groups (for a while: `stop` ends its reads, `why` said to whoever looks at it, and resolves once
 * they have ended, its last confirmation with the messenger included; its lock is let go then, by the reader).
 */
export type BotReader = BotOwner | { kind: "setup" | "watch"; stop: (why: string) => Promise<void> };

type Temporary = Extract<BotReader, { stop: unknown }>;
/** A reader for a while: the setup's wait, a list of a bot's groups. */
const temporary = (reader: BotReader): reader is Temporary => reader.kind === "setup" || reader.kind === "watch";

/** An owner in words: "workspace work's channel Family". */
export const ownerWords = (owner: BotOwner) => `workspace ${owner.house}'s ${owner.kind} ${owner.name}`;

/** A reader in words. */
const readerWords = (reader: BotReader) => (temporary(reader) ? (reader.kind === "setup" ? "the setup" : "a list of this bot's groups") : ownerWords(reader));

/** Why a reader for a while stops for `next`. */
const stopWords = (next: BotReader) => (temporary(next) ? (next.kind === "setup" ? "the setup watches this bot now" : "another list of this bot's groups reads it now") : `${ownerWords(next)} reads this bot now`);

interface Held {
  reader: BotReader;
  /** Resolves once the reader let the lock go. */
  released: Promise<void>;
}

/**
 * One lock per messenger bot (by `<platform>:<bot>`: `channelBotKey`, `inboxBotKey`), held by the reader that actually
 * reads it: Telegram gives a bot's updates to one reader at a time (a second one cuts the first one's poll short, 409)
 * and forgets what a reader confirmed. A reader takes the lock before its first read and lets it go itself, only once
 * its last read has settled (stopped, and its poll under way returned): stopping a reader lets nothing go. Taking a
 * held lock waits for it to be let go, `waitMs` at most; a reader that could not take it does not read (what was a
 * channel's or an inbox's is said by `settle`). A reader for a while holding it is stopped for any other reader, and
 * the bots the applied config gives a channel or an inbox (`own`) are never taken by one. So at most one read per bot
 * is ever under way, whatever reloads, failures and slow reads come in whatever order.
 */
export class BotReservations {
  private owners = new Map<string, BotOwner>();
  private readonly held = new Map<string, Held>();
  private readonly attempts = new Set<Promise<unknown>>();
  private refused: string[] = [];

  constructor(private readonly waitMs = 5_000) {}

  /** What the applied config gives `bot` to (a channel, an inbox): a policy for the readers for a while, nothing more. */
  ownerOf(bot: string): BotOwner | undefined {
    return this.owners.get(bot);
  }

  /** Who holds `bot`'s lock now, reading it. */
  holderOf(bot: string): BotReader | undefined {
    return this.held.get(bot)?.reader;
  }

  /** What the applied config gives its bots to: a reader for a while of one of them stops (and lets it go) first. */
  async own(owners: ReadonlyMap<string, BotOwner>): Promise<void> {
    this.owners = new Map(owners);
    await Promise.all([...this.held].filter(([bot, { reader }]) => owners.has(bot) && temporary(reader)).map(([bot, held]) => this.drop(bot, held, `${ownerWords(owners.get(bot)!)} reads this bot now`)));
  }

  /**
   * `reader` takes `bot`'s lock: at once when nobody holds it; once a reader for a while holding it has stopped and let
   * it go; else once its holder lets it go, `waitMs` at most. Resolves to the letting go, for the reader to call once
   * its last read has settled; undefined when it could not take it in time, or `signal` aborted first.
   */
  acquire(bot: string, reader: BotReader, signal?: AbortSignal): Promise<(() => void) | undefined> {
    const attempt = this.acquiring(bot, reader, signal);
    this.attempts.add(attempt);
    void attempt.finally(() => this.attempts.delete(attempt));
    return attempt;
  }

  private async acquiring(bot: string, reader: BotReader, signal?: AbortSignal): Promise<(() => void) | undefined> {
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      if (signal?.aborted) return undefined;
      const held = this.held.get(bot);
      if (!held) return this.hold(bot, reader);
      if (temporary(held.reader)) {
        await this.drop(bot, held, stopWords(reader));
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        if (!temporary(reader)) this.refused.push(`${ownerWords(reader)}: ${readerWords(held.reader)} still reads its bot, so it does not start yet; the next reload tries again`);
        return undefined;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      await Promise.race([
        held.released,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, left); }),
        new Promise<void>((resolve) => { onAbort = () => resolve(); signal?.addEventListener("abort", onAbort, { once: true }); }),
      ]);
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  private hold(bot: string, reader: BotReader): () => void {
    let letGo!: () => void;
    const held: Held = { reader, released: new Promise<void>((resolve) => { letGo = resolve; }) };
    this.held.set(bot, held);
    return () => {
      if (this.held.get(bot) === held) this.held.delete(bot);
      letGo();
    };
  }

  /**
   * A reader for a while (`setup`, `watch`) takes `bot`'s lock: refused when the applied config gives the bot to a
   * channel or an inbox, or when its holder does not let it go in time.
   */
  async take(bot: string, reader: Temporary): Promise<() => void> {
    const refuse = (owner: BotOwner) => new HouseholdError(`${ownerWords(owner)} reads this bot: nothing else may`);
    const owner = this.owners.get(bot);
    if (owner) throw refuse(owner);
    const release = await this.acquire(bot, reader);
    if (!release) throw new HouseholdError(`${readerWords(this.held.get(bot)?.reader ?? reader)} still reads this bot: try again in a moment`);
    const now = this.owners.get(bot);
    if (now) {
      release();
      throw refuse(now);
    }
    return release;
  }

  /** A channel of `bot` is about to be saved: a reader for a while of it stops (and lets it go) first. */
  async yield(bot: string): Promise<void> {
    const held = this.held.get(bot);
    if (held && temporary(held.reader)) await this.drop(bot, held, "a channel of this bot was saved");
  }

  /**
   * Resolves once every taking of a lock under way has taken it or given up, to what the channels and inboxes that
   * gave up since it was last asked were told (a reload's warnings).
   */
  async settle(): Promise<string[]> {
    while (this.attempts.size > 0) await Promise.allSettled([...this.attempts]);
    const refused = this.refused;
    this.refused = [];
    return refused;
  }

  private async drop(bot: string, held: Held, why: string): Promise<void> {
    if (temporary(held.reader)) await held.reader.stop(why);
    await held.released;
    if (this.held.get(bot) === held) this.held.delete(bot);
  }
}

/**
 * The bots the houses' channels and inboxes are given, by bot (`channelBotKey`, `inboxBotKey`): what `own` is told at
 * a reload. A built-in channel reads no bot.
 */
export function botOwners(houses: readonly House[], kinds: ChannelKinds, channelBot: (kind: string, token: string) => string | undefined, inboxBot: (source: { kind: string; token?: unknown }) => string | undefined): Map<string, BotOwner> {
  const owners = new Map<string, BotOwner>();
  for (const house of houses) {
    for (const channel of house.channels) {
      const bot = kinds.get(channel.kind)?.builtin ? undefined : channelBot(channel.kind, channel.token);
      if (bot !== undefined && !owners.has(bot)) owners.set(bot, { kind: "channel", house: house.name, name: channelName(kinds, channel) });
    }
    for (const inbox of house.inboxes ?? []) {
      const bot = inboxBot(inbox.source);
      if (bot !== undefined && !owners.has(bot)) owners.set(bot, { kind: "inbox", house: house.name, name: inbox.name });
    }
  }
  return owners;
}
