import type { SeenChat } from "../../core/channel";
import type { WatchChats } from "../../core/channels";
import { BotApi, TelegramError } from "./bot-api";

/** How many chats are kept (the newest), and how much of a title (it is cut again where it is shown). */
const MAX_CHATS = 50;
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

/** A chat as an update names it, when it is a group: its id, title and type, checked field by field (it came off the network). */
function groupOf(chat: unknown): { id: number; title: string; type: string } | undefined {
  const found = fields(chat);
  const id = groupId(found?.id);
  if (!found || id === undefined || (found.type !== "group" && found.type !== "supergroup")) return undefined;
  const title = typeof found.title === "string" ? found.title.slice(0, MAX_TITLE) : "";
  return { id, title, type: found.type === "group" ? "group" : found.is_forum === true ? "group with topics" : "supergroup" };
}

/**
 * The groups a bot has seen, from its updates: one it was added to or written in (newest first, the last
 * MAX_CHATS), one it left or was removed from no more, and a group that became a supergroup (turning on Topics does)
 * under its new id only. Whatever an update holds is checked before it counts; anything else is passed over.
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
      const from = groupId(message.migrate_from_chat_id);
      if (from !== undefined) this.gone(String(from), true);
      const to = groupId(message.migrate_to_chat_id);
      if (group && to !== undefined) {
        this.gone(String(group.id), true);
        this.put({ id: String(to), title: group.title, type: "supergroup", at });
      } else if (group) this.put({ ...group, id: String(group.id), at });
    }
    const member = fields(read.my_chat_member);
    const group = groupOf(member?.chat);
    if (!member || !group) return;
    const status = fields(member.new_chat_member)?.status;
    if (status === "left" || status === "kicked") this.gone(String(group.id), false);
    else this.put({ ...group, id: String(group.id), at: typeof member.date === "number" && Number.isFinite(member.date) ? member.date * 1000 : now });
  }

  /** The groups seen, newest first. */
  list(): SeenChat[] {
    return [...this.chats.values()].sort((a, b) => b.at - a.at).map((chat) => ({ ...chat }));
  }

  private put(chat: SeenChat): void {
    if (this.moved.has(chat.id)) return;
    // A message without a title (an edit) keeps the one known.
    const title = chat.title || this.chats.get(chat.id)?.title || "";
    this.chats.delete(chat.id);
    this.chats.set(chat.id, { ...chat, title });
    if (this.chats.size > MAX_CHATS) this.chats.delete(this.list().at(-1)!.id);
  }

  private gone(id: string, moved: boolean): void {
    this.chats.delete(id);
    if (moved) this.moved.add(id);
  }
}

/**
 * The chats bot `token` sees, read with getUpdates while no channel runs it (`WatchChats`): what Telegram kept for it
 * (up to a day back) first, then what comes, until the time or the updates allowed are used up or `signal` aborts.
 * What it read is confirmed to Telegram as it goes and once more at the end, so a channel made afterwards does not get
 * it again: the messages written to make a group show here never reach a bot later. A 409 (another client polls this
 * bot) ends it with that error, confirming nothing (that would cut the other's poll short); a network failure is
 * waited out (1 s doubling to 30 s).
 */
export function watchChats(apiBase?: string): WatchChats {
  return async (token, { signal, timeoutMs, maxUpdates, seen }) => {
    const api = new BotApi(token, apiBase);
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
          if (!(error instanceof TelegramError && error.code === 0)) {
            if (error instanceof TelegramError && error.code === 409) offset = 0; // another client's: never cut its poll short
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, Math.min(wait, Math.max(0, deadline - Date.now()))));
          wait = Math.min(wait * 2, 30_000);
          continue;
        }
        wait = 1000;
        if (!Array.isArray(updates)) throw new TelegramError("getUpdates", 0, "unreadable answer");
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
      // The last read confirmed (the next getUpdates with its offset does that); what it answers is left for later.
      if (offset > 0) await api.call("getUpdates", { offset, timeout: 0, limit: 1 }, { timeoutMs: CONFIRM_MS }).catch(() => undefined);
    }
  };
}
