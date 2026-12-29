import type { SeenChat } from "../../plugin-api/index.ts";
import { BotApi, isTelegramError } from "./bot-api.ts";
import { SeenChats } from "./chats.ts";
import { failureKind, PollFailures } from "./poll-failures.ts";
import { handOff } from "./release.ts";
import { isWebhookConflict, WEBHOOK_WORDS } from "./webhook.ts";
import type { TelegramRuntime } from "./runtime.ts";
import type { Update } from "./updates.ts";

export interface TelegramBotOptions {
  /** For log lines, e.g. `house work`. */
  name: string;
  token: string;
  runtime: TelegramRuntime;
  /** First wait after a failed poll; it doubles up to a minute. */
  retryMs?: number;
  /** How long one getUpdates waits for updates. */
  pollSeconds?: number;
  /**
   * The most a stopped poller keeps its bot for requests its transport has not let go yet (one that ignores the
   * abort): Household's own bound for a finishing run's locks (`NET_TIMEOUT_MAX_MS`, five minutes) unless given.
   */
  releaseCapMs?: number;
  /**
   * Who reads the bot, in the owner's words (read live: the bot kept while its workspace or channel changes), as its lock
   * names its poller (`ctx.messenger.holdBot`).
   */
  reader?: () => string;
}

/** One chat's side of the bot (a channel): it takes the updates of its chat. */
export interface BotChat {
  take(update: Update): Promise<void>;
}

const MAX_RETRY_MS = 60_000;

/** The chat an update is in; undefined for one that names none (a press on a message too old to be shown). */
function chatOf(update: Update): number | undefined {
  return (update.message ?? update.edited_message)?.chat.id ?? update.callback_query?.message?.chat.id ?? update.message_reaction?.chat.id ?? update.widget_query?.chat?.id;
}

/**
 * A bot and its one poller (two would take each other's updates), shared by the channels it serves: each update
 * goes to the channel of its chat. An update of any other chat (someone else's private chat with the bot, a group
 * it was added to) is ignored, one log line per chat per run; a press there is still answered, so its button stops
 * spinning. Updates come by long polling, from a persisted offset, while a channel listens; nothing that goes
 * wrong stops it.
 */
export class TelegramBot {
  readonly api: BotApi;
  /** The bot's public id (the token's part before `:`). */
  readonly id: string;
  private readonly chats = new Map<number, BotChat>();
  private readonly listening = new Set<BotChat>();
  /** Chats that are no channel of this bot, already logged. */
  private readonly strangers = new Set<number>();
  /** The groups its updates showed while it polled, for the owner to pick one as a new channel's chat. */
  private readonly seen = new SeenChats();
  private run?: { abort: AbortController; polling: Promise<void> };

  constructor(readonly options: TelegramBotOptions) {
    this.api = new BotApi(options.runtime, options.token);
    this.id = options.token.split(":")[0]!;
  }

  /** Household's records of the bot's chats (`telegram.*`), and its log. */
  get state() { return this.options.runtime.state; }
  get log() { return this.options.runtime.log; }

  private name?: Promise<string | undefined>;

  /** The bot's @username (getMe, asked once; asked again after a failure); undefined when Telegram does not say. */
  username(): Promise<string | undefined> {
    this.name ??= this.api.call<{ username?: string }>("getMe", {}).then(
      (me) => me.username,
      () => {
        this.name = undefined;
        return undefined;
      },
    );
    return this.name;
  }

  /** The groups the bot was added to or written in while it polled here, newest first (`SeenChats`). */
  seenChats(): SeenChat[] {
    return this.seen.list();
  }

  /** The channel of `chat`; one chat has one (the one it replaces has left first). */
  add(chat: number, channel: BotChat): void {
    if (this.chats.has(chat)) throw new Error(`chat ${chat} is a channel of this bot already`);
    this.chats.set(chat, channel);
  }

  /** The channel takes its updates from now on; the first one starts polling. */
  listen(channel: BotChat): void {
    this.listening.add(channel);
    if (this.run && !this.run.abort.signal.aborted) return;
    const abort = new AbortController();
    const run = { abort, polling: Promise.resolve() };
    run.polling = this.poll(abort.signal).finally(() => {
      if (this.run === run) this.run = undefined;
    });
    this.run = run;
  }

  /** The channel takes no more, and is no channel of its chat any more; when none listens, polling stops (resolves once it has). */
  async leave(channel: BotChat): Promise<void> {
    this.listening.delete(channel);
    for (const [chat, taker] of this.chats) if (taker === channel) this.chats.delete(chat);
    const run = this.run;
    if (!run || this.listening.size > 0) return;
    run.abort.abort();
    await run.polling;
  }

  /** The plugin is turned off (or Household stops): its poll ends now, whoever still listens (the lock let go once it has). */
  halt(): void {
    this.listening.clear();
    this.run?.abort.abort();
  }

  /** Who it has waited a while for, to read the bot (another reader holds its lock); none: it reads, or is about to. */
  private waitingFor?: string;

  /** Why it cannot read the bot for good: its lock refused (`holdBot`), or Telegram refuses its token. */
  private refused?: string;

  /**
   * Why it does not read the bot now: it has waited a while for another reader of it to stop, its lock was refused, or
   * Telegram does not take its token (said by `house status` and `house doctor`, as the doctor once asked Telegram).
   */
  problem(): string | undefined {
    if (this.refused !== undefined) return this.refused;
    return this.waitingFor === undefined ? undefined : `waiting for ${this.waitingFor} to stop reading this bot`;
  }

  /** The bot's lock held (`holdBot`) for as long as it polls, let go once its last read has settled. */
  private async poll(signal: AbortSignal): Promise<void> {
    const { runtime, name, reader } = this.options;
    let release: (() => void) | undefined;
    try {
      release = await runtime.holdBot(this.id, { words: () => reader?.() ?? `workspace ${name}` }, signal, (holder) => { this.waitingFor = holder; });
    } catch (error) {
      // Refused (no channel of it names this bot, or the plugin is turning off): said, and nothing is read.
      if (signal.aborted) return;
      this.refused = `this bot's lock was refused (${(error as Error).message})`;
      try { runtime.log.error(`telegram ${name}: ${this.refused}`); } catch { /* the log itself failing changes nothing */ }
      return;
    }
    this.waitingFor = undefined;
    if (!release) return; // stopped while it waited
    try {
      await this.reading(signal);
    } catch {
      // Its loop catches everything it can; what is left (the plugin turned off under it) ends the read, quietly.
    } finally {
      // Its poll ends now (no one waits on a slow cancellation: not a reload, not a stop); its bot goes once its
      // requests have been let go by their transport, or at the cap (release.ts, as every reader of a bot hands it on).
      handOff(this.api, this.options.runtime, release, this.options.releaseCapMs);
    }
  }

  /**
   * Long polling until stopped. Any failure (Telegram, the network, the state store, the log) waits 1 s … a
   * minute (429: what Telegram asks) and polls again from the saved offset; its log lines as `PollFailures` says them
   * (the first failure in a row an info line, an ERROR from the second, a line once it polls again after one).
   */
  private async reading(signal: AbortSignal): Promise<void> {
    const { runtime, name, retryMs = 1_000, pollSeconds = 25 } = this.options;
    const { state } = runtime;
    const offset = `telegram.${this.id}.offset`;
    let wait = retryMs;
    const failures = new PollFailures(runtime.log, `telegram ${name}`);
    while (!signal.aborted) {
      try {
        const params = { offset: Number(state.get(offset) ?? 0), timeout: pollSeconds, allowed_updates: ["message", "edited_message", "callback_query", "message_reaction", "widget_query", "my_chat_member"] };
        const updates = await this.api.call<Update[]>("getUpdates", params, { timeoutMs: (pollSeconds + 10) * 1000, signal });
        delete this.refused;
        wait = retryMs;
        for (const update of updates) {
          if (signal.aborted) return; // a stopped bot confirms nothing more
          try { this.seen.see(update, Date.now()); } catch {} // what it saw is a list for a form: never a reason to stop
          // The bot added to a group or taken out of one: that list's only, no channel's.
          if (!update.my_chat_member) await this.dispatch(update);
          // After handling: a crash in between replays the update, and the receiver drops repeats by ref.
          state.set(offset, String(update.update_id + 1));
        }
        // Only once its batch is handled and confirmed: a poll whose update could not be handled or whose offset could
        // not be saved failed (it is asked again from the same offset), however well Telegram answered it.
        failures.succeeded();
      } catch (error) {
        if (signal.aborted) return;
        const { message, code, retryAfter } = isTelegramError(error) ? error : { message: (error as Error)?.message ?? String(error), code: 0, retryAfter: undefined };
        // 401, 404: Telegram does not know the token (revoked, or mistyped): what the channel says it waits on.
        if (code === 401 || code === 404) this.refused = "Telegram does not accept its bot token (revoked, or mistyped?): replace it in the channel's settings";
        // Its kind: a call that got no answer by its class and why, not how long it ran. 409: another getUpdates on this
        // bot (a second poller, a curl).
        // A webhook set on the bot: what it is and how to remove it, as the channel's problem too, not Telegram's words.
        const webhook = isWebhookConflict(error);
        if (webhook) this.refused = WEBHOOK_WORDS;
        failures.failed(isTelegramError(error) ? failureKind(error) : message, webhook ? `${WEBHOOK_WORDS} (retrying)` : `polling failed (${message})${code === 409 ? ", another client polls this bot" : ""}; retrying`);
        await runtime.pause(retryAfter ? retryAfter * 1000 : wait, signal);
        wait = Math.min(wait * 2, MAX_RETRY_MS);
      }
    }
  }

  /** The update to the channel of its chat; one of another chat is passed over. */
  private async dispatch(update: Update): Promise<void> {
    const chat = chatOf(update);
    const channel = chat === undefined ? undefined : this.chats.get(chat);
    if (channel && this.listening.has(channel)) return channel.take(update);
    const { name } = this.options;
    const { log } = this.options.runtime;
    if (update.widget_query) {
      await this.api.call("answerWidgetQuery", { widget_query_id: update.widget_query.id, data: '{"received":false}' }, { timeoutMs: 5000 })
        .catch(error => log.error(`telegram ${name}: widget query was not answered: ${(error as Error).message}`));
    }
    if (update.callback_query) {
      await this.api
        .call("answerCallbackQuery", { callback_query_id: update.callback_query.id })
        .catch((error) => log.error(`telegram ${name}: a press was not answered: ${(error as Error).message}`));
    }
    if (chat === undefined) return log.info(`telegram ${name}: update ${update.update_id} skipped (it names no chat)`);
    if (this.strangers.has(chat)) return;
    this.strangers.add(chat);
    log.info(`telegram ${name}: chat ${chat} is no channel of this workspace: its updates are ignored`);
  }
}
