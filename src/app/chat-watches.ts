import { randomUUID } from "node:crypto";
import type { SeenChat } from "../core/channel";
import { shownChatTitle, type WatchChats } from "../core/channels";
import { HouseholdError } from "../core/errors";
import { NET_TIMEOUT_MAX_MS } from "../core/plugin";
import { redactValues } from "../core/redact";
import { NotFoundError } from "../infra/config-store";
import type { BotReservations } from "./bot-reservations";

/** How long a watch reads its bot's updates at most, and how many. */
export const WATCH_MS = 2 * 60_000;
export const WATCH_UPDATES = 300;
/** A watch nobody asked about for this long ends (the form that asked was closed); an ended one is forgotten after KEPT_MS. */
const IDLE_MS = 30_000;
const KEPT_MS = 5 * 60_000;
/** How many lists are kept at once (the oldest goes for a new one), and how many chats one shows. */
const MAX_WATCHES = 8;
const MAX_LISTED = 50;
/**
 * At a stop, the most it waits for the watches that ended to be let go (their last confirmation to the messenger among
 * it: Telegram's takes 5 s at most) before the plugins stop: past it, a confirmation still on its way is given up.
 */
export const STOP_SETTLE_MS = 6_000;

/**
 * Where a list's chats come from, and whether it goes on: `watching`, its own reads of the bot's updates (nothing
 * owns the bot); `live`, what the workspace's open channels on that bot receive anyway; `not-running`, a channel of
 * the workspace runs the bot but is not open (nothing reads the bot now); `ended`, it read for as long or as much as it
 * may, or stopped for another reader (`note` says which); `failed`, the messenger refused (`error` says why).
 */
export type ChatWatchStatus = "watching" | "live" | "not-running" | "ended" | "failed";

/** A chat as a list shows it: its title safe to show as text, and whether one of the workspace's owners brought the bot there. */
export interface ShownChat {
  id: string;
  title: string;
  type: string;
  at: number;
  byOwner: boolean;
}

/**
 * A list as the form and the CLI see it: the chats found, those an owner brought the bot to first, then the rest
 * (anyone may add a bot to a group of theirs, under any name), each newest first. Never its token.
 */
export interface ChatWatchView {
  status: ChatWatchStatus;
  chats: ShownChat[];
  note?: string;
  error?: string;
}

export interface ChatWatchDeps {
  /** The one reservation per bot (`BotReservations`). */
  reservations: Pick<BotReservations, "take">;
  /**
   * What the house's open channels on `bot` see, and whether one of them is open; undefined when none of the house's
   * channels (as applied) is on it (`Chat.seenChats`).
   */
  live: (house: string, bot: string) => { chats: SeenChat[]; running: boolean } | undefined;
  /** The chats the house's channels are in now: no chat to pick again. */
  taken: (house: string) => readonly string[];
  /** The ids of the house's owners on `platform`: the groups they brought the bot to come first. */
  owners: (house: string, platform: string) => readonly string[];
  now?: () => number;
  /** The most a watch that ended keeps its bot for reads not let go yet (`NET_TIMEOUT_MAX_MS` unless given: a test's). */
  releaseCapMs?: number;
  /** How often what nobody asks about is swept (tests: shorter). */
  sweepMs?: number;
  /** The most a stop waits for ended watches to be let go (`STOP_SETTLE_MS` unless given: a test's). */
  stopSettleMs?: number;
}

/** A bot to list the chats of: its token (kept only while it is read), its bot (`channelBotKey`), its messenger, how its kind watches one. */
export interface WatchedBot {
  token: string;
  bot: string;
  platform: string;
  watcher: WatchChats;
}

interface Watch {
  house: string;
  /** Only while its reads may go on: dropped once they stop. */
  token?: string;
  bot: string;
  platform: string;
  abort: AbortController;
  /** Its reads, until they end (its last confirmation with the messenger included) and its reservation with them. */
  running: Promise<void>;
  status: ChatWatchStatus;
  chats: SeenChat[];
  note?: string;
  error?: string;
  /** When it was last asked about. */
  at: number;
}

/**
 * Lists the chats a bot sees, for the owner to pick a new channel's chat by its title rather than type its id. Every
 * read of a bot goes through the one reservation per bot (`BotReservations`): a bot a channel of this workspace runs is
 * listed from what that channel receives; one any other channel or an inbox reads, in any workspace, is refused; one
 * nothing owns is watched by the daemon for a while (`WatchChats`, at most WATCH_MS and WATCH_UPDATES) under a
 * reservation, which a later list or the setup's wait of the same bot, or the bot coming to be owned (a channel saved,
 * a reload), takes over once the watch's reads have ended. It also ends when the form closes (its DELETE, or IDLE_MS
 * without a question). The token stays here while it is read: never in a view, an error or a log line.
 */
export class ChatWatches {
  private readonly watches = new Map<string, Watch>();
  /**
   * Each watch that reads, from its first read until its bot goes (its reads let go by their transport, or the cap),
   * whether it is still listed or already ended (a form's close, a sweep): a stop waits for them, bounded
   * (`STOP_SETTLE_MS`), so a last confirmation still on its way reaches the messenger while its plugin still runs.
   */
  private readonly releasing = new Set<Promise<void>>();
  /** A stop began: no list starts any more. */
  private closing = false;
  private readonly now: () => number;
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(private readonly deps: ChatWatchDeps) {
    this.now = deps.now ?? Date.now;
    this.sweeper = setInterval(() => void this.sweep(), deps.sweepMs ?? 10_000);
    this.sweeper.unref?.();
  }

  /**
   * A list of `bot`'s chats for house `house` (its token checked already): its channels' view when one of them (as
   * applied) is on it, else a watch of it under the bot's lock, refused while anything else reads or wants to read it
   * (another workspace's channel, an inbox). `configured`: the config gives the bot a channel of this house, which then
   * must run (not yet: refused, never watched meanwhile).
   */
  async start(house: string, { token, bot, platform, watcher }: WatchedBot, configured = false): Promise<string> {
    const stopping = () => new HouseholdError("Household is stopping: ask for the list again once it has started");
    if (this.closing) throw stopping();
    await this.sweep();
    const live = this.deps.live(house, bot) !== undefined;
    if (configured && !live) throw new HouseholdError("this bot's channel is not running yet (Household has not applied it): wait for it to run, then ask again");
    for (const [id] of [...this.watches.entries()].sort(([, a], [, b]) => a.at - b.at).slice(0, Math.max(0, this.watches.size - MAX_WATCHES + 1))) await this.end(id);
    const id = randomUUID();
    const watch: Watch = { house, token, bot, platform, abort: new AbortController(), running: Promise.resolve(), status: live ? "live" : "watching", chats: [], at: this.now() };
    if (!live) {
      const release = await this.deps.reservations.take(bot, { kind: "watch", stop: (why) => void this.halt(watch, why) });
      // A stop that began while it waited for the bot: nothing read, the bot let go at once.
      if (this.closing) { release(); throw stopping(); }
      this.read(watch, watcher, release);
    } else delete watch.token;
    this.watches.set(id, watch);
    return id;
  }

  /** What list `id` of house `house` found so far: the chats, those an owner brought the bot to first, none the house's channels are in. */
  status(house: string, id: string): ChatWatchView {
    const watch = this.watches.get(id);
    if (!watch || watch.house !== house) throw new NotFoundError("no such list of chats (it ended, or Household restarted): enter the token again");
    watch.at = this.now();
    const live = this.deps.live(house, watch.bot);
    if (live !== undefined) {
      // A channel of the house runs the bot now: the list is its view (its own reads stopped before that channel read).
      watch.abort.abort();
      watch.status = live.running ? "live" : "not-running";
      watch.chats = live.chats;
      delete watch.note; // why its own reads stopped is no longer what it shows
    } else if (watch.status === "live" || watch.status === "not-running") watch.status = "ended"; // its channel went
    const taken = new Set(this.deps.taken(house));
    const owners = new Set(this.deps.owners(house, watch.platform));
    const chats = watch.chats
      .filter((chat) => !taken.has(chat.id))
      .map((chat) => ({ id: chat.id, title: shownChatTitle(chat.title), type: shownChatTitle(chat.type), at: chat.at, byOwner: chat.by !== undefined && owners.has(chat.by) }))
      .sort((a, b) => Number(b.byOwner) - Number(a.byOwner) || b.at - a.at)
      .slice(0, MAX_LISTED);
    return { status: watch.status, chats, ...(watch.note ? { note: watch.note } : {}), ...(watch.error ? { error: watch.error } : {}) };
  }

  /** Ends list `id` (the form closed), once its reads have. */
  async stop(house: string, id: string): Promise<void> {
    if (this.watches.get(id)?.house === house) await this.end(id);
  }

  /**
   * Closes to new lists, ends every list, and waits for every watch that read (these, those that ended before, those
   * closing now) to end and be let go, all within one deadline from its call (`STOP_SETTLE_MS`): what a plugin still
   * sends as its watch ends (Telegram's last confirmation) goes out before the plugins stop, and neither a watcher slow
   * to return nor a transport that never lets go holds the stop longer than that. Their bots go by the usual rules (their
   * reads let go, or the cap), in the background.
   */
  async stopAll(): Promise<void> {
    this.closing = true;
    clearInterval(this.sweeper);
    let bound: ReturnType<typeof setTimeout> | undefined;
    const capped = new Promise<void>((resolve) => { bound = setTimeout(resolve, this.deps.stopSettleMs ?? STOP_SETTLE_MS); bound.unref?.(); });
    const ending = [...this.watches.keys()].map((id) => this.end(id));
    await Promise.race([Promise.all([...ending, ...this.releasing]), capped]);
    clearTimeout(bound);
  }

  private read(watch: Watch, watcher: WatchChats, releaseBot: () => void): void {
    const { signal } = watch.abort;
    const token = watch.token!;
    // From now until its bot goes, among what a stop waits for, whether it is still listed or not.
    const lifetime = Promise.withResolvers<void>();
    this.releasing.add(lifetime.promise);
    const release = () => { releaseBot(); this.releasing.delete(lifetime.promise); lifetime.resolve(); };
    if (signal.aborted) { // stopped for another reader before it began
      delete watch.token;
      return release();
    }
    // When its reads have been let go by their transport, as the watcher says it ends (none said: as it ends).
    let settling: Promise<unknown> | undefined;
    watch.running = watcher(token, { signal, timeoutMs: WATCH_MS, maxUpdates: WATCH_UPDATES, seen: (chats) => { if (!signal.aborted) watch.chats = chats; }, settled: (given) => { settling = given; } }).then(
      () => { if (watch.status === "watching") watch.status = "ended"; },
      (error) => {
        if (watch.status !== "watching") return;
        watch.status = "failed";
        // A messenger's error never holds the token; made sure of here all the same.
        watch.error = redactValues(error instanceof Error ? error.message : String(error), [token, token.slice(token.indexOf(":") + 1)]);
      },
    ).finally(() => {
      delete watch.token;
      // The watch is over now (a reload, a stop, the form's close wait on nothing more); the bot is handed on once its
      // reads have been let go by their transport, or at the cap, in the background: never beside one still on its way.
      const capMs = this.deps.releaseCapMs ?? NET_TIMEOUT_MAX_MS;
      let bound: ReturnType<typeof setTimeout> | undefined;
      const capped = new Promise<void>((resolve) => { bound = setTimeout(resolve, capMs); bound.unref?.(); });
      void Promise.race([(settling ?? Promise.resolve()).then(() => undefined, () => undefined), capped]).then(() => { clearTimeout(bound); release(); });
    });
  }

  /** Stops a watch's reads (`why`, said in its view) and waits for them to end; it is still answered. */
  private async halt(watch: Watch, why?: string): Promise<void> {
    watch.abort.abort();
    if (watch.status === "watching") {
      watch.status = "ended";
      if (why) watch.note = why;
    }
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
      if (watch.at < now - IDLE_MS && watch.status === "watching") return [this.halt(watch, "nobody looked at it for a while")];
      return [];
    }));
  }
}
