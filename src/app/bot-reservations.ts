import { channelName, type ChannelKinds } from "../core/channels";
import { HouseholdError } from "../core/errors";
import type { House } from "../core/household";

/**
 * What reads a messenger's bot for good, as the applied config says: a channel (its poller) or an inbox (its own
 * poller). Each is the bot's one reader: Telegram gives a bot's updates to one reader at a time (a second one cuts the
 * first one's poll short, 409) and forgets what a reader confirmed.
 */
export interface BotOwner {
  kind: "channel" | "inbox";
  house: string;
  /** The channel's or inbox's name, for the words of a refusal. */
  name: string;
}

/**
 * A reader for a while (the setup's wait for a new bot's first message, a list of the groups a bot sees), only of a
 * bot nothing owns. `stop` ends its reads, `why` said to whoever looks at it, and resolves once they have ended
 * (its last confirmation with the messenger included).
 */
export interface BotReader {
  kind: "setup" | "watch";
  stop: (why: string) => Promise<void>;
}

/** An owner in words: "workspace work's channel Family". */
export const ownerWords = (owner: BotOwner) => `workspace ${owner.house}'s ${owner.kind} ${owner.name}`;

/**
 * One reservation per bot, held by the daemon and asked by every reader (by bot, `<platform>:<bot>`: `channelBotKey`,
 * `inboxBotKey`). The applied config's channels and inboxes own their bots (`own`, at every reload, before they read);
 * a reader for a while takes only a bot nobody owns (`take`), and the one reading it before stops first, whatever
 * workspace either is for. A bot that comes to be owned stops its reader before its owner reads (`own`, `yield`).
 * Every stop waits for the reads to end, so two readers never overlap.
 */
export class BotReservations {
  private owners = new Map<string, BotOwner>();
  private readonly readers = new Map<string, BotReader>();

  ownerOf(bot: string): BotOwner | undefined {
    return this.owners.get(bot);
  }

  /** What owns each bot now. */
  owned(): ReadonlyMap<string, BotOwner> {
    return this.owners;
  }

  /** What the applied config reads for good, by bot: a reader of one of them stops first. */
  async own(owners: ReadonlyMap<string, BotOwner>): Promise<void> {
    this.owners = new Map(owners);
    await Promise.all([...this.readers].filter(([bot]) => owners.has(bot)).map(([bot, reader]) => this.drop(bot, reader, `${ownerWords(owners.get(bot)!)} reads this bot now`)));
  }

  /**
   * `reader` reads `bot` from now: refused when something owns it; the one reading it before stops first. Resolves to
   * the reservation's end, to call once its reads have ended (after its last confirmation).
   */
  async take(bot: string, reader: BotReader): Promise<() => void> {
    for (;;) {
      const owner = this.owners.get(bot);
      if (owner) throw new HouseholdError(`${ownerWords(owner)} reads this bot: nothing else may`);
      const before = this.readers.get(bot);
      if (!before) break;
      await this.drop(bot, before, reader.kind === "setup" ? "the setup watches this bot now" : "another list of this bot's groups reads it now");
    }
    this.readers.set(bot, reader);
    return () => {
      if (this.readers.get(bot) === reader) this.readers.delete(bot);
    };
  }

  /** A channel of `bot` is about to be saved: its reader for a while stops first. */
  async yield(bot: string): Promise<void> {
    const reader = this.readers.get(bot);
    if (reader) await this.drop(bot, reader, "a channel of this bot was saved");
  }

  /** Whether a reader for a while reads `bot` now. */
  reading(bot: string): boolean {
    return this.readers.has(bot);
  }

  private async drop(bot: string, reader: BotReader, why: string): Promise<void> {
    await reader.stop(why);
    if (this.readers.get(bot) === reader) this.readers.delete(bot);
  }
}

/**
 * What a reload owns while it runs: the bots of the config it applies and of the one before, the new owner where both
 * name one. A bot leaves its old owner only once that owner's reader has stopped (the reload owns `next` alone then),
 * so nothing that may still read a bot is ever without its reservation, a reload that fails included.
 */
export function ownedDuring(before: ReadonlyMap<string, BotOwner>, next: ReadonlyMap<string, BotOwner>): Map<string, BotOwner> {
  return new Map([...before, ...next]);
}

/**
 * The bots the houses' channels and inboxes read, by bot (`channelBotKey`, `inboxBotKey`): what `own` is given at a
 * reload. A built-in channel reads no bot.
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
