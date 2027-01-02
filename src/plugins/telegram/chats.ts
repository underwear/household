import type { SeenChat } from "../../plugin-api/index.ts";
import { BotApi, isTelegramError, telegramError } from "./bot-api.ts";
import { settledOrCap } from "./release.ts";
import type { TelegramRuntime } from "./runtime.ts";

/** How many chats are kept, and how much of a title (it is cut again where it is shown). */
const MAX_CHATS = 200;
const MAX_TITLE = 256;
/** How long one getUpdates of a watch waits for updates. */
const POLL_SECONDS = 10;
/** How long the last read of a watch is given to be confirmed. */
const CONFIRM_MS = 5_000;
/** What a watch asks Telegram for: messages show a group, `my_chat_member` the bot added to one or taken out. */
const WATCHED = ["message", "edited_message", "my_chat_member"];

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined);
/** A group's id: Telegram's are negative (a user's, positive, is no group). */
const groupId = (value: unknown): number | undefined => (Number.isSafeInteger(value) && (value as number) < 0 ? value as number : undefined);
/** Who did something in a chat (`from`): a user's id, as an owner's is written. */
const senderOf = (value: unknown): string | undefined => {
  const id = fields(value)?.id;
  return Number.isSafeInteger(id) && (id as number) > 0 ? String(id) : undefined;
};

/** A chat as an update names it, when it is a group: its id, title and type, checked field by field (it came off the network). */
function groupOf(chat: unknown): { id: number; title: string; type: string } | undefined {
  const found = fields(chat);
  const id = groupId(found?.id);
  if (!found || id === undefined || (found.type !== "group" && found.type !== "supergroup")) return undefined;
  const title = typeof found.title === "string" ? found.title.slice(0, MAX_TITLE) : "";
  return { id, title, type: found.type === "group" ? "group" : found.is_forum === true ? "group with topics" : "supergroup" };
}

/**
 * The groups a bot has seen, from its updates: one it was added to or written in (newest first), one it left or was
 * removed from no more, and a group that became a supergroup (turning on Topics does) under its new id only. Each
 * says who added the bot there (`by`: whoever last added or promoted it), else who first wrote there. Anyone may add a
 * bot to a group, so past MAX_CHATS the oldest group of whoever brought the most goes first: a stranger's many groups
 * never push out the few of the owner. Whatever an update holds is checked before it counts; anything else is passed over.
 */
export class SeenChats {
  private readonly chats = new Map<string, SeenChat>();
  /** Groups that became supergroups: their old ids, never seen again. */
  private readonly moved = new Set<string>();

  /** Reads one update, as Telegram sent it; `now` stands for when, if it says not. */
  see(update: unknown, now: number): void {
    const read = fields(update);
    if (!read) return;
    for (const key of ["message", "edited_message"]) {
      const message = fields(read[key]);
      if (!message) continue;
      const at = typeof message.date === "number" && Number.isFinite(message.date) ? message.date * 1000 : now;
      const group = groupOf(message.chat);
      const by = senderOf(message.from);
      // A group that became this supergroup: who brought the bot there goes with it, read before the old id goes.
      const from = groupId(message.migrate_from_chat_id);
      const inherited = from === undefined ? undefined : this.chats.get(String(from))?.by;
      if (from !== undefined) this.gone(String(from), true);
      const to = groupId(message.migrate_to_chat_id);
      if (group && to !== undefined) {
        // Who brought the bot to the group goes to the supergroup it became, read before the old id goes, and over
        // whoever wrote first in the supergroup (its notice, or a message, may have come first).
        const was = this.chats.get(String(group.id))?.by;
        this.gone(String(group.id), true);
        this.put({ id: String(to), title: group.title, type: "supergroup", at, ...(was ?? by ? { by: was ?? by } : {}) }, was !== undefined);
      } else if (group) this.put({ ...group, id: String(group.id), at, ...(inherited ?? by ? { by: inherited ?? by } : {}) }, inherited !== undefined);
    }
    const member = fields(read.my_chat_member);
    const group = groupOf(member?.chat);
    if (!member || !group) return;
    const status = fields(member.new_chat_member)?.status;
    if (status === "left" || status === "kicked") this.gone(String(group.id), false);
    else {
      const by = senderOf(member.from);
      this.put({ ...group, id: String(group.id), at: typeof member.date === "number" && Number.isFinite(member.date) ? member.date * 1000 : now, ...(by ? { by } : {}) }, true);
    }
  }

  /** The groups seen, newest first. */
  list(): SeenChat[] {
    return [...this.chats.values()].sort((a, b) => b.at - a.at).map((chat) => ({ ...chat }));
  }

  /** `adds`: the bot was added or promoted there, by `chat.by`; a message's sender only counts where nobody is known yet. */
  private put(chat: SeenChat, adds: boolean): void {
    if (this.moved.has(chat.id)) return;
    const known = this.chats.get(chat.id);
    // A message without a title (an edit) keeps the one known.
    const title = chat.title || known?.title || "";
    const by = adds ? chat.by ?? known?.by : known?.by ?? chat.by;
    this.chats.delete(chat.id);
    this.chats.set(chat.id, { id: chat.id, title, type: chat.type, at: chat.at, ...(by ? { by } : {}) });
    if (this.chats.size > MAX_CHATS) this.evict();
  }

  /** The oldest group of whoever brought the most. */
  private evict(): void {
    const counts = new Map<string, number>();
    for (const chat of this.chats.values()) counts.set(chat.by ?? "", (counts.get(chat.by ?? "") ?? 0) + 1);
    const most = Math.max(...counts.values());
    const oldest = [...this.chats.values()].filter((chat) => counts.get(chat.by ?? "") === most).sort((a, b) => a.at - b.at)[0]!;
    this.chats.delete(oldest.id);
  }

  private gone(id: string, moved: boolean): void {
    this.chats.delete(id);
    if (moved) this.moved.add(id);
  }
}

/** How a list of a bot's chats is asked for (the setup's `watchChats`): Household holds the bot's lock meanwhile. */
export interface WatchChatsOptions {
  signal: AbortSignal; timeoutMs: number; maxUpdates: number; seen: (chats: SeenChat[]) => void;
  /**
   * Told, as it ends, when its reads have been let go by their transport, or the cap (release.ts): Household hands the bot
   * on then, and the watch's last confirmation goes on in that background wait. Not given: the watch waits for its
   * confirmation itself before it returns.
   */
  settled?: (settling: Promise<unknown>) => void;
  releaseCapMs?: number;
}

/**
 * The chats bot `token` sees, read with getUpdates while no channel runs it (the setup's `watchChats`): what Telegram
 * kept for it (up to a day back) first, then what comes, until the time or the updates allowed are used up or `signal`
 * aborts. What it read is confirmed to Telegram as it goes and once more at the end, so a channel made afterwards does
 * not get it again: the messages written to make a group show here never reach a bot later. A 409 (another client polls
 * this bot) ends it with that error, confirming nothing (that would cut the other's poll short); a network failure is
 * waited out (1 s doubling to 30 s).
 */
export async function watchChats(runtime: TelegramRuntime, token: string, { signal, timeoutMs, maxUpdates, seen, settled, releaseCapMs }: WatchChatsOptions): Promise<"timeout" | "full" | "stopped"> {
  const api = new BotApi(runtime, token);
  const chats = new SeenChats();
  const deadline = Date.now() + timeoutMs;
  let offset = 0;
  let read = 0;
  let wait = 1000;
  try {
    while (!signal.aborted) {
      const left = deadline - Date.now();
      if (left <= 0) return "timeout";
      if (read >= maxUpdates) return "full";
      const seconds = Math.max(0, Math.min(POLL_SECONDS, Math.floor(left / 1000)));
      let updates: unknown;
      try {
        updates = await api.call<unknown>("getUpdates", { offset, timeout: seconds, limit: Math.min(100, maxUpdates - read), allowed_updates: WATCHED }, { timeoutMs: (seconds + 10) * 1000, signal });
      } catch (error) {
        if (signal.aborted) return "stopped";
        if (!(isTelegramError(error) && error.code === 0)) {
          if (isTelegramError(error) && error.code === 409) offset = 0; // another client's: never cut its poll short
          throw error;
        }
        await runtime.pause(Math.min(wait, Math.max(0, deadline - Date.now())), signal); // cancelling never waits it out
        wait = Math.min(wait * 2, 30_000);
        continue;
      }
      wait = 1000;
      if (!Array.isArray(updates)) throw telegramError(runtime.lib, "getUpdates", 0, "unreadable answer");
      for (const update of updates) {
        const id = fields(update)?.update_id;
        if (Number.isSafeInteger(id)) offset = Math.max(offset, (id as number) + 1);
        chats.see(update, Date.now());
        read++;
      }
      seen(chats.list());
    }
    return "stopped";
  } finally {
    // The last read confirmed (the next getUpdates with its offset does that; what it answers is left for later), in the
    // background: it ends now, waiting on no slow request (not the form's close, not a reload, not a stop). Household
    // holds the bot until that confirmation and every read before it have been let go by their transport, or the cap,
    // counted from now (release.ts, as every reader of a bot hands it on).
    const confirming = offset > 0 ? api.call("getUpdates", { offset, timeout: 0, limit: 1 }, { timeoutMs: CONFIRM_MS }).catch(() => undefined) : undefined;
    // A caller that is not told when (no `settled`) hands the bot on as the watch returns: the confirmation is waited
    // for here then, never left on its way beside the bot's next reader.
    if (!settled) await confirming;
    else try { settled(settledOrCap(api, runtime, releaseCapMs, confirming)); } catch { /* Household's own bound then */ }
  }
}
