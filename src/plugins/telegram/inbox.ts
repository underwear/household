import type { DescribedInboxSource, InboxSourceContribution, PluginLib, PollResult } from "../../plugin-api/index.ts";
import { noAnswerClass, noAnswerError, type TelegramError } from "./bot-api.ts";
import { tokenBot } from "./kind.ts";
import { failureKind, PollFailures } from "./poll-failures.ts";
import { BOT_API, type TelegramRuntime } from "./runtime.ts";

/*
 * Telegram Bot Updates, an inbox source kind (p5-design.md §4.3, P5.7): the update queue of a bot the owner dedicates
 * to an inbox, read with its token through `ctx.net.fetch` (Telegram's own host, as its channels read theirs). Only
 * three read methods are reachable (getMe, getWebhookInfo, getUpdates): it never sends, edits, deletes or touches a
 * webhook. What it gives (items and cursors) is byte for byte what Household's own reader gave before it was this
 * plugin's, so an inbox keeps its state across the move. Household hands it its own kind's source alone, masks what it
 * returns, and keeps the token from everyone else (the inboxes' plugin never sees it); `lease` takes the bot's one lock
 * through `ctx.messenger.holdBot`, so an inbox and a channel on one bot never read it at once.
 */

/** The kind's name, as a source's `kind` says it in household.yaml. */
export const BOT_UPDATES_KIND = "telegram-bot";

/** The kind as `describe` gives it: Household's own description of it, unchanged (its fingerprint by the bot's id). */
export function describedBotUpdates(lib: Pick<PluginLib, "z">): DescribedInboxSource {
  const z = lib.z;
  const schema = z.strictObject({ token: z.string().trim().max(256).regex(/^[1-9][0-9]*:[A-Za-z0-9_-]{20,}$/) });
  return { kind: BOT_UPDATES_KIND, label: "Bot updates", schema, credentials: ["token"], messengerBot: "token", identity: { botOf: "token" } };
}

/** A source as Household hands it: its kind's own field, parsed by its schema. */
interface Source { kind: string; token: string }

/**
 * A source's own diagnostic: fixed words, never the token, an address or what Telegram said. A request that got no
 * answer carries, for the log alone, why and after how long, as a channel's poller says it (`noAnswer`: rebuilt from
 * known parts, the token taken out); the owner's words stay the fixed ones.
 */
class SourceError extends Error {
  constructor(message: string, readonly noAnswer?: TelegramError) { super(message); }
}

/** What the owner is told of a request that got no answer (or was redirected). */
const TRANSPORT_FAILED = "Telegram request failed. Check the bot token and connection.";

/** What the owner is told of a poll that failed otherwise (an unreadable cursor). */
const POLL_FAILED = "Poll failed. Check connection, credentials and source format.";

/** A response's body as JSON, at most 2 MB (the inbox readers' bound). */
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new SourceError("Source returned an empty body");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2_000_000) throw new SourceError("Source response exceeds 2 MB");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new SourceError("Source did not return valid JSON"); }
}

/** The reader over `runtime` (its `fetch` is `ctx.net.fetch`): `test` and `poll`, as Household's reader had them. */
export function botUpdatesReader(runtime: Pick<TelegramRuntime, "fetch" | "lib" | "mark">) {
  const z = runtime.lib.z;
  const updateSchema = z.looseObject({ update_id: z.number().int().nonnegative().safe() });
  const webhookSchema = z.object({ url: z.string(), pending_update_count: z.number().int().nonnegative() });
  const cursorSchema = z.object({ offset: z.number().int().positive().safe().optional(), skip: z.number().int().nonnegative(), lastUpdateAt: z.number().optional() });
  async function call(source: Source, method: "getMe" | "getWebhookInfo" | "getUpdates", signal: AbortSignal, params: Record<string, string> = {}): Promise<unknown> {
    // Its token kept out of every line Household writes, by its bot (`ctx.secrets.mark`, as its channels' clients do): a
    // draft's being tested too, before any inbox holds it; a rotated one replaces it, the old one redacted a while more.
    runtime.mark(source.token.split(":")[0] ?? "", source.token);
    const started = Date.now();
    try {
      const url = new URL(`${BOT_API}/bot${source.token}/${method}`);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
      // Awaited to its end, a cancelled one too (review M1): a read is over only once its transport has let it go, so the
      // bot's lock never passes on while a request of this inbox may still reach Telegram (as Household's own reader
      // awaited it). A request Household parks (one after the plugin's drain: never dispatched) settles within its park.
      // No redirect is followed (Household gives a 3xx back): taken as a request that failed, as it always was. Each of
      // its methods only reads (getUpdates' offset confirms nothing new when sent again): `ctx.net` may send it twice.
      const response = await runtime.fetch(url.href, { method: "GET", signal: bounded, timeoutMs: 20000, maxBytes: 4_000_000, idempotent: true });
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new SourceError(TRANSPORT_FAILED); }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 409) throw new SourceError("Telegram update queue is in use by a webhook or another poller. Use a dedicated bot.");
        if (response.status === 401 || response.status === 404) throw new SourceError("Telegram bot token was rejected.");
        throw new SourceError(`Telegram returned HTTP ${response.status}`);
      }
      const parsed = z.object({ ok: z.literal(true), result: z.unknown() }).safeParse(await readJson(response));
      if (!parsed.success) throw new SourceError("Telegram returned an invalid or unsuccessful response.");
      return parsed.data.result;
    } catch (error) {
      if (signal.aborted) throw new SourceError("Poll cancelled");
      if (error instanceof SourceError) throw error;
      // Transport errors contain the URL, which contains the token. Never forward them: the log is told why and how long
      // in ctx.net's known forms alone (`noAnswerError`).
      const secret = source.token.slice(source.token.indexOf(":") + 1);
      throw new SourceError(TRANSPORT_FAILED, noAnswerError(runtime.lib, method, noAnswerClass(error, false), error, started, false, (text) => runtime.lib.redact(text, [source.token, secret])));
    }
  }
  async function webhook(source: Source, signal: AbortSignal) {
    const info = webhookSchema.safeParse(await call(source, "getWebhookInfo", signal));
    if (!info.success) throw new SourceError("Invalid Telegram webhook information.");
    if (info.data.url) throw new SourceError("This Telegram bot has a webhook. Use a dedicated polling bot; Household will not remove the webhook.");
    return info.data;
  }
  return {
    async test(source: Source, signal: AbortSignal): Promise<PollResult> {
      const me = z.object({ id: z.number().int().positive(), is_bot: z.literal(true) }).safeParse(await call(source, "getMe", signal));
      if (!me.success || String(me.data.id) !== source.token.split(":")[0]) throw new SourceError("Invalid Telegram bot identity.");
      await webhook(source, signal);
      return { items: [] };
    },
    async poll(source: Source, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal): Promise<PollResult> {
      const info = await webhook(source, signal);
      // A cursor that is no JSON at all fails as any unexpected error does (the generic words), as it always did.
      const saved = cursor ? cursorSchema.safeParse(JSON.parse(cursor)) : undefined;
      if (saved && !saved.success) throw new SourceError("Invalid Telegram polling cursor.");
      const state: { offset?: number | undefined; skip: number; lastUpdateAt?: number | undefined } = saved?.success ? saved.data : { skip: initial === "new" ? info.pending_update_count : 0, offset: undefined, lastUpdateAt: undefined };
      // After a week without updates Telegram may choose a lower random ID.
      if (state.lastUpdateAt && Date.now() - state.lastUpdateAt >= 7 * 86400000) state.offset = undefined;
      // Telegram's own default subscription, said every time: every kind of update but chat_member and the reactions,
      // what a dedicated bot gives when nothing ever narrowed it. Telegram keeps the last list a reader gave, so a list of
      // the bot's groups (or the setup's wait) read before would otherwise leave it narrowed to messages for good.
      const params: Record<string, string> = { limit: "50", timeout: "10", allowed_updates: "[]" };
      if (state.offset !== undefined) params.offset = String(state.offset);
      const parsed = z.array(updateSchema).max(50).safeParse(await call(source, "getUpdates", signal, params));
      if (!parsed.success) throw new SourceError("Invalid Telegram updates response.");
      const updates = parsed.data.sort((a, b) => a.update_id - b.update_id);
      if (updates.some((u, i) => (state.offset !== undefined && u.update_id < state.offset) || (i > 0 && u.update_id === updates[i - 1]!.update_id))) throw new SourceError("Telegram returned out-of-order update IDs.");
      const skip = Math.min(state.skip, updates.length);
      const items = updates.slice(skip).map(update => {
        const kind = Object.keys(update).find(key => key !== "update_id") ?? "update";
        const payload = update[kind];
        const message = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
        const chat = message.chat && typeof message.chat === "object" ? message.chat as Record<string, unknown> : {};
        const title = [kind.replace(/_/g, " "), typeof chat.title === "string" ? chat.title : typeof chat.username === "string" ? `@${chat.username}` : chat.id !== undefined ? `chat ${chat.id}` : ""].filter(Boolean).join(" · ").slice(0, 300);
        const body = JSON.stringify(update, null, 2);
        const from = message.from && typeof message.from === "object" ? message.from as Record<string, unknown> : {};
        const pick = (obj: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter(k => typeof obj[k] === "number" || typeof obj[k] === "boolean" || typeof obj[k] === "string").map(k => [k, typeof obj[k] === "string" ? obj[k].slice(0,500) : obj[k]])) as Record<string, string | number | boolean>;
        const timestamp = typeof message.date === "number" ? message.date * 1000 : NaN;
        return { id: String(update.update_id), title,
          ...(Number.isFinite(timestamp) && Math.abs(timestamp) < 8640000000000000 ? { occurredAt: new Date(timestamp).toISOString() } : {}),
          metadata: { updateId: update.update_id, type: kind, chat: pick(chat,["id","type","title","username"]), from: pick(from,["id","is_bot","username","first_name","last_name"]), ...pick(message,["message_id","message_thread_id","edit_date","id","data","business_connection_id"]) }, text: body.length > 16000 ? body.slice(0, 15960) + "\n[Update preview truncated]" : body };
      });
      if (updates.length) {
        state.offset = updates.at(-1)!.update_id + 1;
        state.lastUpdateAt = Date.now();
      }
      state.skip = updates.length ? state.skip - skip : 0;
      // Offset acknowledges only on the NEXT request, after Household persists this batch and drains delivery.
      return { items, cursor: JSON.stringify(state), baselineHandled: true };
    },
  };
}

/**
 * The kind as `activate` gives it: `poll` and `test` by the reader, their failures in their own fixed words (a
 * `lib.userError`), never the token; `lease`, the bot's one lock for the inbox's whole run (`ctx.messenger.holdBot`:
 * Household names the inbox to whoever waits for it). Its polls' failures are logged as a channel's poller logs its own
 * (`PollFailures`: quiet the first time in a row), each inbox's row of them its own (by Household's scope of it).
 */
export function botUpdatesSource(runtime: Pick<TelegramRuntime, "fetch" | "lib" | "holdBot" | "mark" | "log">): InboxSourceContribution {
  const reader = botUpdatesReader(runtime);
  /** The inboxes whose last poll failed, by their scope: one that polls fine again is let go. */
  const failing = new Map<string, PollFailures>();
  const polled = async (scope: string, name: string, work: () => Promise<PollResult>, signal: AbortSignal): Promise<PollResult> => {
    let result: PollResult;
    try { result = await work(); } catch (error) {
      // Cancelled (the inbox stopping, the plugin turning off): no failure of its source.
      if (!signal.aborted) {
        const told = error instanceof SourceError ? error : undefined;
        let failures = failing.get(scope);
        if (!failures) failing.set(scope, failures = new PollFailures(runtime.log, `telegram inbox «${runtime.lib.sanitizeDescription(name, 100)}»`));
        failures.failed(told?.noAnswer ? failureKind(told.noAnswer) : told?.message ?? POLL_FAILED, `polling failed (${told?.noAnswer?.message ?? told?.message ?? POLL_FAILED}); retrying`);
      }
      throw error;
    }
    failing.get(scope)?.succeeded();
    failing.delete(scope);
    return result;
  };
  const fields = (source: unknown): Source => {
    const token = (source as { token?: unknown } | null)?.token;
    if (typeof token !== "string") throw runtime.lib.userError("This inbox's source settings are not ones its kind takes");
    return { kind: BOT_UPDATES_KIND, token };
  };
  const worded = async (work: () => Promise<PollResult>, signal: AbortSignal): Promise<PollResult> => {
    try { return await work(); } catch (error) {
      if (signal.aborted) throw runtime.lib.userError("Poll cancelled");
      throw runtime.lib.userError(error instanceof SourceError ? error.message : POLL_FAILED);
    }
  };
  return {
    kind: BOT_UPDATES_KIND,
    poll: (source, cursor, initial, signal, name, scope) => worded(() => polled(scope, name, () => reader.poll(fields(source), cursor, initial, signal), signal), signal),
    // Never acknowledges or competes for updates: the bot and its webhook are only looked at.
    test: (source, signal) => worded(() => reader.test(fields(source), signal), signal),
    lease: (source, signal, waiting) => {
      const bot = tokenBot(fields(source).token);
      // A token whose bot can't be told (Telegram's ids are at most 20 digits, as its channels read them): no lock to
      // take, and Household reads no source of a bot without one (it refuses this inbox).
      if (bot === undefined) throw runtime.lib.userError("This inbox's bot can't be told from its token: edit the token");
      // Household says who holds it in its own words (the inbox's workspace and name); these stand in for nothing.
      return runtime.holdBot(bot, { words: () => "an inbox" }, signal, waiting);
    },
  };
}
