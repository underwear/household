import type { Update } from "../src/plugins/telegram/updates.ts";

export interface BotCall {
  method: string;
  params: Record<string, any>;
  /** The bot's id (the token's part before `:`). */
  bot: string;
}

/**
 * A fake Bot API on 127.0.0.1: records every call, serves queued updates to getUpdates (honouring the offset,
 * which confirms and drops what came before it, and the limit, like Telegram; a second reader's poll cuts the one
 * under way short with a 409, recorded in `conflicts`), answers createForumTopic with fresh thread ids (editForumTopic renames them, as Telegram does:
 * TOPIC_NOT_MODIFIED for the same name; deleteForumTopic deletes them) and sendMessage with fresh message ids (kept in `messages`). `fail` makes the next calls of a method fail.
 * Files added with `file` are given by getFile and downloaded from `/file/bot<token>/<path>` (method `file` for `fail`).
 * An inbox's reads (GETs, their parameters in the query) are taken as a channel's are; getWebhookInfo says no webhook
 * unless `webhook.url` is set (getUpdates then answers 409, as Telegram does; deleteWebhook clears it, and its waiting
 * updates with `drop_pending_updates`).
 */
export function fakeTelegram(token: string, ...others: string[]) {
  const calls: BotCall[] = [];
  const messages: (Record<string, any> & { message_id: number })[] = [];
  /** Each bot's own updates, by token (Telegram keeps one queue per bot). */
  const queues = new Map([token, ...others].map((known) => [known, [] as Update[]]));
  const failures = new Map<string, { code: number; description: string; retry_after?: number }[]>();
  const chatInfo = { type: "supergroup", is_forum: true };
  const botMember = { status: "administrator", can_manage_topics: true, can_delete_messages: true };
  const botInfo = { has_topics_enabled: true };
  /** The bots' webhooks (`url` empty: none, polled), as getWebhookInfo says them: set one, and getUpdates answers 409. */
  const webhook = { url: "" };
  let nextUpdate = 1;
  /** Each bot's long poll under way, by `bot<token>`; the bots whose poll a second reader cut short (409), by id. */
  const polling = new Map<string, { cut: boolean; gone: AbortSignal }>();
  const conflicts: string[] = [];
  /** How long a method answers after, by `method` or `method <bot id>`. */
  const slow = new Map<string, number>();
  /** Calls of a method that wait for a promise before answering, by `method` or `method <bot id>` (`gate`). */
  const gates = new Map<string, Promise<void>>();
  let nextThread = 100;
  /** Thread names, by chat and thread id (`chat/thread`). */
  const topics = new Map<string, string>();
  let nextMessage = 1000;
  /** Files by id: where getFile says they are, and their bytes. */
  const files = new Map<string, { path: string; bytes: Uint8Array }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/file/")) {
        const [, , bot = "", ...path] = url.pathname.split("/");
        calls.push({ method: "file", params: { path: path.join("/") }, bot: bot.slice(3).split(":")[0]! });
        const failure = failures.get("file")?.shift();
        if (failure) return new Response(failure.description, { status: failure.code });
        const found = queues.has(bot.slice(3)) && [...files.values()].find((file) => file.path === path.join("/"));
        return found ? new Response(new Blob([Buffer.from(found.bytes)])) : new Response("Not Found", { status: 404 });
      }
      const [, bot = "", method = ""] = url.pathname.split("/");
      const updates = queues.get(bot.slice(3));
      if (!bot.startsWith("bot") || !updates) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
      const params = (request.headers.get("content-type")?.startsWith("multipart/form-data")
        ? Object.fromEntries(await request.formData())
        : await request.json().catch(() => ({}))) as Record<string, any>;
      // A GET's parameters in its query (an inbox's reads), each as JSON when it is (`allowed_updates=[]`, numbers).
      for (const [key, value] of url.searchParams) { try { params[key] = JSON.parse(value); } catch { params[key] = value; } }
      calls.push({ method, params, bot: bot.slice(3).split(":")[0]! });
      const delay = slow.get(`${method} ${bot.slice(3).split(":")[0]}`) ?? slow.get(method);
      if (delay) await Bun.sleep(delay);
      const gated = gates.get(`${method} ${bot.slice(3).split(":")[0]}`) ?? gates.get(method);
      if (gated) await gated;
      const failure = failures.get(method)?.shift();
      if (failure) {
        const { code, description, retry_after } = failure;
        return Response.json({ ok: false, error_code: code, description, parameters: { retry_after } }, { status: code });
      }
      if (method === "getUpdates" && webhook.url) {
        return Response.json({ ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first" }, { status: 409 });
      }
      if (method === "getUpdates") {
        // A second reader of the bot cuts the first one's long poll short with a 409, as Telegram does.
        const before = polling.get(bot);
        if (before) before.cut = true;
        const mine = { cut: false, gone: request.signal };
        polling.set(bot, mine);
        try {
          // An offset confirms what came before it: Telegram forgets those updates.
          if (params.offset > 0) updates.splice(0, updates.length, ...updates.filter((update) => update.update_id >= params.offset));
          const pending = () => updates.filter((update) => update.update_id >= (params.offset ?? 0));
          // A short long poll: answers as soon as there is something, or empty after a moment.
          for (let i = 0; i < 10 && pending().length === 0 && !mine.cut; i++) await Bun.sleep(10);
          if (mine.cut) {
            // Only a reader still waiting for its answer is cut short: one that hung up (cancelled) is no second reader.
            if (!mine.gone.aborted) conflicts.push(bot.slice(3).split(":")[0]!);
            return Response.json({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" }, { status: 409 });
          }
          return Response.json({ ok: true, result: pending().slice(0, params.limit ?? 100) });
        } finally {
          if (polling.get(bot) === mine) polling.delete(bot);
        }
      }
      if (method === "getFile") {
        const file = files.get(params.file_id);
        if (!file) return Response.json({ ok: false, error_code: 400, description: "Bad Request: invalid file_id" }, { status: 400 });
        return Response.json({ ok: true, result: { file_id: params.file_id, file_path: file.path, file_size: file.bytes.byteLength } });
      }
      // No webhook unless one is set: a bot polled (an inbox's reads look first), with what is waiting for it.
      if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: webhook.url, pending_update_count: updates.length } });
      if (method === "deleteWebhook") {
        webhook.url = "";
        // Its waiting updates go too when asked (`drop_pending_updates`), as Telegram drops them.
        if (params.drop_pending_updates) updates?.splice(0);
        return Response.json({ ok: true, result: true });
      }
      if (method === "getMe") return Response.json({ ok: true, result: { id: Number(bot.slice(3).split(":")[0]), is_bot: true, username: "fake_bot", ...botInfo } });
      if (method === "getChat") return Response.json({ ok: true, result: chatInfo });
      if (method === "getChatMember") return Response.json({ ok: true, result: botMember });
      if (method === "createForumTopic") {
        topics.set(`${params.chat_id}/${nextThread}`, params.name);
        return Response.json({ ok: true, result: { message_thread_id: nextThread++, name: params.name } });
      }
      if (method === "editForumTopic") {
        const topic = `${params.chat_id}/${params.message_thread_id}`;
        const refuse = (description: string) => Response.json({ ok: false, error_code: 400, description }, { status: 400 });
        if (!topics.has(topic)) return refuse("Bad Request: message thread not found");
        if (topics.get(topic) === params.name) return refuse("Bad Request: TOPIC_NOT_MODIFIED");
        topics.set(topic, params.name);
        return Response.json({ ok: true, result: true });
      }
      if (method === "deleteForumTopic") {
        const topic = `${params.chat_id}/${params.message_thread_id}`;
        if (!topics.delete(topic)) return Response.json({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }, { status: 400 });
        return Response.json({ ok: true, result: true });
      }
      if (["sendWidget", "sendMessage", "sendRichMessage", "sendDocument", "sendPhoto", "sendVoice", "sendVideo"].includes(method)) {
        messages.push({ ...params, message_id: nextMessage++ });
        return Response.json({ ok: true, result: { message_id: messages.at(-1)!.message_id, text: params.text } });
      }
      return Response.json({ ok: true, result: true });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls, chatInfo, botMember, botInfo, webhook,
    /** The bots (by id) whose long poll another reader cut short with a 409: two readers at once. */
    conflicts,
    /** Messages sent, with the ids they got. */
    messages,
    /** Thread names as Telegram has them, by `chat/thread`. */
    topics,
    /** Calls of one method, their params. */
    sent: (method: string) => calls.filter((call) => call.method === method).map((call) => call.params),
    /** Queues an update for the bot of `to` (the first token's, unless given); `update_id` is filled in. */
    push(update: Omit<Update, "update_id">, to = token): number {
      const id = nextUpdate++;
      queues.get(to)!.push({ update_id: id, ...update });
      return id;
    },
    /** A file the bot can download, by its id. */
    file(id: string, bytes: Uint8Array, path = `documents/${id}`) {
      files.set(id, { path, bytes });
    },
    /** Calls of `method` (of bot `bot` only, by its id, when given) answer `ms` later. */
    slow(method: string, ms: number, bot?: string) {
      slow.set(bot === undefined ? method : `${method} ${bot}`, ms);
    },
    /** Calls of `method` (of bot `bot` only, by its id, when given) answer only once `until` settles; `undefined`: at once again. */
    gate(method: string, until: Promise<void> | undefined, bot?: string) {
      const key = bot === undefined ? method : `${method} ${bot}`;
      if (until === undefined) gates.delete(key); else gates.set(key, until);
    },
    fail(method: string, code: number, description: string, times = 1, retry_after?: number) {
      const list = failures.get(method) ?? [];
      for (let i = 0; i < times; i++) list.push({ code, description, retry_after });
      failures.set(method, list);
    },
    stop: () => server.stop(true),
  };
}
