import { randomUUID } from "node:crypto";
import type { SeenChat } from "../core/channel";
import { shownChatTitle, type WatchChats } from "../core/channels";
import { redactValues } from "../core/redact";
import { NotFoundError } from "../infra/config-store";

/** How long a watch reads its bot's updates at most, and how many. */
export const WATCH_MS = 2 * 60_000;
export const WATCH_UPDATES = 300;
/** A watch nobody asked about for this long ends (the form that asked was closed); an ended one is forgotten after KEPT_MS. */
const IDLE_MS = 30_000;
const KEPT_MS = 5 * 60_000;
/** How many watches run at once (the oldest ends for a new one), and how many chats one lists. */
const MAX_WATCHES = 8;
const MAX_LISTED = 50;

/**
 * Where a watch's chats come from, and whether it goes on: `watching`, its own reads of the bot's updates (its bot is
 * no channel's); `live`, what the workspace's open channels on that bot receive anyway; `ended`, it read for as long
 * or as much as it may (or its bot's channel came and went); `failed`, the messenger refused (`error` says why).
 */
export type ChatWatchStatus = "watching" | "live" | "ended" | "failed";

/** A watch as the form and the CLI see it: the chats found, newest first, each title safe to show as text. Never its token. */
export interface ChatWatchView {
  status: ChatWatchStatus;
  chats: SeenChat[];
  error?: string;
}

export interface ChatWatchDeps {
  /** What the house's channels on the bot `sameBot` names see; undefined when none of its channels is on that bot (`Chat.seenChats`). */
  live: (house: string, sameBot: (token: string) => boolean) => SeenChat[] | undefined;
  /** The chats the house's channels are in now: no chat to pick again. */
  taken: (house: string) => readonly string[];
  now?: () => number;
  /** How often what nobody asks about is swept (tests: shorter). */
  sweepMs?: number;
}

interface Watch {
  house: string;
  token: string;
  /** Whether a token is of this watch's bot. */
  sameBot: (token: string) => boolean;
  watcher: WatchChats;
  abort: AbortController;
  /** Its reads, until they end (confirmed with Telegram, or whatever its messenger does at the end). */
  running: Promise<void>;
  status: ChatWatchStatus;
  chats: SeenChat[];
  error?: string;
  /** When it was last asked about. */
  at: number;
}

/**
 * Lists the chats a bot sees, for the owner to pick a new channel's chat by its title rather than type its id. A bot
 * one of the workspace's channels runs is never read a second time (two readers take each other's updates): its
 * channels say what they receive. One no channel runs is watched by the daemon for a while (`WatchChats`, at most
 * WATCH_MS and WATCH_UPDATES), one watch per bot, ending when the form closes (its DELETE, or IDLE_MS without a
 * question), when a channel of that bot is about to be saved (`release`) or opened by a reload (`yieldTo`), whichever
 * comes first; each waits for the watch's reads to end. The token stays here, under the watch's id: never in a view,
 * an error or a log line.
 */
export class ChatWatches {
  private readonly watches = new Map<string, Watch>();
  private readonly now: () => number;
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(private readonly deps: ChatWatchDeps) {
    this.now = deps.now ?? Date.now;
    this.sweeper = setInterval(() => void this.sweep(), deps.sweepMs ?? 10_000);
    this.sweeper.unref?.();
  }

  /**
   * A watch of bot `token` (checked already: the house's own, or no house's) for house `house`: its channels' view of
   * the bot when one of them runs it, else `watcher`'s reads. A watch of the same bot that runs ends first.
   */
  async start(house: string, token: string, sameBot: (token: string) => boolean, watcher: WatchChats): Promise<string> {
    await this.sweep();
    await Promise.all([...this.watches].filter(([, other]) => other.sameBot(token)).map(([id]) => this.end(id)));
    const oldest = [...this.watches.entries()].sort(([, a], [, b]) => a.at - b.at);
    while (oldest.length >= MAX_WATCHES) await this.end(oldest.shift()![0]);
    const id = randomUUID();
    const watch: Watch = { house, token, sameBot, watcher, abort: new AbortController(), running: Promise.resolve(), status: "watching", chats: [], at: this.now() };
    this.watches.set(id, watch);
    if (this.deps.live(house, sameBot) === undefined) this.read(watch);
    else watch.status = "live";
    return id;
  }

  /** What watch `id` of house `house` found so far: the chats, newest first, none the house's channels are in already. */
  status(house: string, id: string): ChatWatchView {
    const watch = this.watches.get(id);
    if (!watch || watch.house !== house) throw new NotFoundError("no such list of chats (it ended, or Household restarted): enter the token again");
    watch.at = this.now();
    const live = this.deps.live(house, watch.sameBot);
    if (live !== undefined) {
      // A channel runs the bot now: its reads are the channel's; this watch's stopped already (`yieldTo`), or stops here.
      watch.abort.abort();
      watch.status = "live";
      watch.chats = live;
    } else if (watch.status === "live") watch.status = "ended"; // its channel went: nothing reads the bot now
    const taken = new Set(this.deps.taken(house));
    const chats = watch.chats.filter((chat) => !taken.has(chat.id)).slice(0, MAX_LISTED).map((chat) => ({ ...chat, title: shownChatTitle(chat.title), type: shownChatTitle(chat.type) }));
    return { status: watch.status, chats, ...(watch.error ? { error: watch.error } : {}) };
  }

  /** Ends watch `id` (the form closed), once its reads have. */
  async stop(house: string, id: string): Promise<void> {
    if (this.watches.get(id)?.house === house) await this.end(id);
  }

  /** A channel of bot `token` is about to be saved: a watch of that bot stops reading first (the channel's from now). */
  async release(token: string): Promise<void> {
    await Promise.all([...this.watches.values()].filter((watch) => watch.sameBot(token)).map((watch) => this.halt(watch)));
  }

  /** A reload is about to open the channels of `houses`: a watch whose bot one of its house's channels names stops reading first. */
  async yieldTo(houses: readonly { name: string; channels: readonly { token: string }[] }[]): Promise<void> {
    await Promise.all([...this.watches.values()]
      .filter((watch) => houses.some((house) => house.name === watch.house && house.channels.some((channel) => watch.sameBot(channel.token))))
      .map((watch) => this.halt(watch)));
  }

  async stopAll(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.all([...this.watches.keys()].map((id) => this.end(id)));
  }

  private read(watch: Watch): void {
    const { signal } = watch.abort;
    watch.running = watch.watcher(watch.token, { signal, timeoutMs: WATCH_MS, maxUpdates: WATCH_UPDATES, seen: (chats) => { if (!signal.aborted) watch.chats = chats; } }).then(
      () => { if (watch.status === "watching") watch.status = "ended"; },
      (error) => {
        if (watch.status !== "watching") return;
        watch.status = "failed";
        // A messenger's error never holds the token; made sure of here all the same.
        watch.error = redactValues(error instanceof Error ? error.message : String(error), [watch.token, watch.token.slice(watch.token.indexOf(":") + 1)]);
      },
    );
  }

  /** Stops a watch's reads and waits for them to end; it is still answered (live, or ended). */
  private async halt(watch: Watch): Promise<void> {
    watch.abort.abort();
    if (watch.status === "watching") watch.status = "ended";
    await watch.running;
  }

  private async end(id: string): Promise<void> {
    const watch = this.watches.get(id);
    if (!watch) return;
    this.watches.delete(id);
    await this.halt(watch);
  }

  /** Ends what nobody asks about any more, and forgets what ended long ago. */
  private async sweep(): Promise<void> {
    const now = this.now();
    await Promise.all([...this.watches].flatMap(([id, watch]) => {
      if (watch.at < now - KEPT_MS) return [this.end(id)];
      if (watch.at < now - IDLE_MS && watch.status === "watching") return [this.halt(watch)];
      return [];
    }));
  }
}
