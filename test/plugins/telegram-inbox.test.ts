import { afterEach, expect, test } from "bun:test";
import { ChannelRegistry, messengerBots } from "../../src/app/kinds";
import { WrittenBots } from "../../src/app/bot-reservations";
import { messengerDescription } from "../../src/core/messenger";
import { describedMessengers } from "../../src/app/bundled-kinds";
import { pluginLib } from "../../src/app/plugin-host";
import { houseInboxSchema } from "../../src/core/house-inboxes";
import type { House } from "../../src/core/household";
import { inboxBotFindings } from "../../src/core/workspace-problems";
import type { PluginFetchInit } from "../../src/plugin-api/index.ts";
import { botUpdatesSource, describedBotUpdates } from "../../src/plugins/telegram/inbox";
import { describe as describeTelegram } from "../../src/plugins/telegram/daemon";
import { BOT_UPDATES_SOURCE } from "../../src/core/inbox-kinds/telegram";
import { createTelegramBotReader } from "../fixtures/inbox-pollers-p56/telegram";

/*
 * The Telegram plugin's inbox source kind (P5.7): Household's reader of a bot's updates, moved into the plugin, reading
 * through `ctx.net.fetch`. Its items and cursors are byte for byte the reader's of v0.25.0 (the fixture), so an inbox
 * keeps its state across the move; it never consumes updates on a test, never touches a webhook, and no error it says
 * holds the token.
 */

const token = "12345:ABCDEFGHIJKLMNOPQRSTUVWXYZ_test";
const source = { kind: "telegram-bot" as const, token };
const signal = () => new AbortController().signal;
const lib = pluginLib();
const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

type Transport = (url: string, init: PluginFetchInit) => Promise<Response>;
/** The plugin's source over `transport` (what `ctx.net.fetch` would answer), its lock never asked for here. */
const plugin = (transport: Transport) => botUpdatesSource({ lib, fetch: transport, holdBot: async () => undefined, mark: () => {}, log: { info() {}, error() {} } });

/** A fake Bot API: queued updates, a webhook to set, a status to fail with; every URL it was asked. */
function fixture() {
  let updates: Record<string, unknown>[] = [], webhook = "", failure = 0;
  const calls: URL[] = [];
  const answer = (u: URL): Response => {
    const method = u.pathname.split("/").at(-1);
    if (failure) return new Response(token, { status: failure });
    if (method === "getMe") return Response.json({ ok: true, result: { id: 12345, is_bot: true } });
    if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: webhook, pending_update_count: updates.length } });
    if (method !== "getUpdates") throw Error("Forbidden method");
    const offset = Number(u.searchParams.get("offset") ?? 0);
    updates = updates.filter((v) => Number(v.update_id) >= offset);
    return Response.json({ ok: true, result: updates.slice(0, 50) });
  };
  const transport: Transport = async (url, init) => {
    const u = new URL(url);
    calls.push(u);
    expect(init.method).toBe("GET");
    expect(u.origin).toBe("https://api.telegram.org");
    // Every read says the subscription it wants: Telegram's default, never a list another reader left behind.
    expect(u.searchParams.get("allowed_updates")).toBe(u.pathname.endsWith("/getUpdates") ? "[]" : null);
    return answer(u);
  };
  return {
    reader: plugin(transport), calls,
    // The v0.25.0 reader over the same server (its own transport: redirect "error", as it asked).
    old: createTelegramBotReader(async (url) => answer(new URL(url))),
    put: (n: number) => { updates.push({ update_id: n, message: { message_id: n, chat: { id: -100123, title: "Test" }, from: { id: 9 }, date: 1794225600, text: `Message ${n}` } }); },
    webhook: (s: string) => { webhook = s; }, fail: (n: number) => { failure = n; },
  };
}

test("its description is Household's own of the kind: the fingerprint, masking and redaction of an inbox never change with the move", () => {
  const described = describedBotUpdates(lib);
  const { schema, ...rest } = described;
  const { schema: coreSchema, ...core } = BOT_UPDATES_SOURCE;
  expect(rest).toEqual(core);
  for (const value of [{ token }, { token: ` ${token} ` }, { token: "1:short" }, { token, extra: 1 }, {}]) expect(JSON.stringify(schema.safeParse(value))).toBe(JSON.stringify(coreSchema.safeParse(value)));
  // The plugin describes it beside its messenger, whose platform tells the bot it reads.
  expect(describeTelegram(lib).inboxSources?.map((each) => each.kind)).toEqual(["telegram-bot"]);
});

test("Telegram probe never consumes updates or changes a webhook", async () => {
  const f = fixture(); f.put(1);
  await f.reader.test!(source, signal());
  expect(f.calls.map((u) => u.pathname.split("/").at(-1))).toEqual(["getMe", "getWebhookInfo"]);
  f.webhook("https://private.example/hook");
  await expect(f.reader.test!(source, signal())).rejects.toThrow("webhook");
  await expect(f.reader.poll(source, undefined, "latest", signal(), "Updates", "scope")).rejects.toThrow("webhook");
  expect(f.calls.some((u) => u.pathname.endsWith("/getUpdates"))).toBe(false);
});

test("Telegram baseline drains more than one page, delivers new arrivals, and acknowledges on the next poll", async () => {
  const f = fixture(); for (let n = 1; n <= 75; n++) f.put(n);
  const first = await f.reader.poll(source, undefined, "new", signal(), "Updates", "scope");
  expect(first.items).toHaveLength(0); expect(first.baselineHandled).toBe(true);
  expect(f.calls.at(-1)!.searchParams.has("offset")).toBe(false);
  f.put(76);
  const second = await f.reader.poll(source, first.cursor, "new", signal(), "Updates", "scope");
  expect(second.items.map((i) => i.id)).toEqual(["76"]);
  expect(second.items[0]!.metadata).toMatchObject({ type: "message", updateId: 76, chat: { id: -100123 }, from: { id: 9 }, message_id: 76 });
  expect(second.items[0]!.occurredAt).toBeDefined();
  expect(f.calls.at(-1)!.searchParams.get("offset")).toBe("51");
  const restart = await f.reader.poll(source, second.cursor, "new", signal(), "Updates", "scope");
  expect(restart.items).toHaveLength(0);
  expect(f.calls.at(-1)!.searchParams.get("offset")).toBe("77");
});

test("Telegram import, non-message updates, token-safe errors and idle reset", async () => {
  const f = fixture(); f.put(10);
  expect((await f.reader.poll(source, undefined, "latest", signal(), "Updates", "scope")).items).toHaveLength(1);
  await f.reader.poll(source, JSON.stringify({ offset: 999, skip: 0, lastUpdateAt: Date.now() - 8 * 86400000 }), "new", signal(), "Updates", "scope");
  expect(f.calls.at(-1)!.searchParams.has("offset")).toBe(false);
  f.fail(409); await expect(f.reader.poll(source, undefined, "new", signal(), "Updates", "scope")).rejects.toThrow("another poller");
  f.fail(401); await expect(f.reader.poll(source, undefined, "new", signal(), "Updates", "scope")).rejects.toThrow("Telegram bot token was rejected.");
  // A transport error holds the URL, which holds the token: never said.
  const broken = plugin(async () => { throw Error(`fetch failed https://api.telegram.org/bot${token}/getMe`); });
  const failed = await broken.test!(source, signal()).then(() => undefined, (error: Error) => error.message);
  expect(failed).toBe("Telegram request failed. Check the bot token and connection.");
  // A redirect Household gives back (it follows none) is a request that failed, as it always was.
  const moved = plugin(async () => new Response(null, { status: 302, headers: { location: `https://elsewhere.example/bot${token}` } }));
  expect(await moved.test!(source, signal()).then(() => undefined, (error: Error) => error.message)).toBe("Telegram request failed. Check the bot token and connection.");
  const callback = plugin(async (u) => Response.json({ ok: true, result: u.endsWith("getWebhookInfo") ? { url: "", pending_update_count: 1 } : [{ update_id: 2, callback_query: { id: "cb", data: "action", from: { id: 4 } } }] }));
  expect((await callback.poll(source, undefined, "latest", signal(), "Updates", "scope")).items[0]!.metadata).toMatchObject({ type: "callback_query", data: "action" });
});

test("an inbox says its subscription on every read, so a narrower one a list of the bot's groups left behind never sticks", async () => {
  const f = fixture(); f.put(1);
  await f.reader.poll(source, undefined, "latest", signal(), "Updates", "scope");
  await f.reader.poll(source, JSON.stringify({ offset: 2, skip: 0 }), "latest", signal(), "Updates", "scope");
  const reads = f.calls.filter((u) => u.pathname.endsWith("/getUpdates"));
  expect(reads).toHaveLength(2);
  expect(reads.map((u) => JSON.parse(u.searchParams.get("allowed_updates")!))).toEqual([[], []]); // Telegram's default: all but chat_member and reactions
});

test("feed equivalence: the plugin's items and cursors are byte for byte the v0.25.0 reader's, read after read, and so are its refusals", async () => {
  Date.now = () => 1_800_000_000_000;
  const sequences: { name: string; steps: ((f: ReturnType<typeof fixture>) => void)[]; initial: "new" | "latest" }[] = [
    { name: "baseline new, then arrivals", initial: "new", steps: [(f) => { for (let n = 1; n <= 75; n++) f.put(n); }, (f) => f.put(76), () => {}, (f) => { f.put(77); f.put(78); }] },
    { name: "import latest", initial: "latest", steps: [(f) => { for (let n = 1; n <= 60; n++) f.put(n); }, () => {}, () => {}, (f) => f.put(61)] },
    { name: "nothing at all", initial: "new", steps: [() => {}, () => {}] },
  ];
  for (const { name, steps, initial } of sequences) {
    const mine = fixture(), theirs = fixture();
    let cursorMine: string | undefined, cursorTheirs: string | undefined;
    for (const [at, step] of steps.entries()) {
      step(mine); step(theirs);
      const now = await mine.reader.poll(source, cursorMine, initial, signal(), "Updates", "scope");
      const old = await theirs.old.poll(source, cursorTheirs, initial, signal());
      expect([name, at, JSON.stringify(now)]).toEqual([name, at, JSON.stringify(old)]);
      cursorMine = now.cursor; cursorTheirs = old.cursor;
    }
  }
  // Odd updates (no chat, a channel post, a long one, a date out of range) read the same.
  const odd = [{ update_id: 5, poll: { id: "p" } }, { update_id: 6, channel_post: { chat: { id: -1, username: "chan" }, date: 1e15, text: "x".repeat(20000) } }, { update_id: 7, edited_message: { chat: { id: 3 }, from: { id: 1, is_bot: false, first_name: "A".repeat(600) }, date: 1794225600, edit_date: 1794225700 } }];
  const answer = async (u: string) => Response.json({ ok: true, result: u.includes("getWebhookInfo") ? { url: "", pending_update_count: 0 } : odd });
  expect(JSON.stringify(await plugin(answer).poll(source, undefined, "latest", signal(), "Updates", "scope"))).toBe(JSON.stringify(await createTelegramBotReader(answer).poll(source, undefined, "latest", signal())));
  // What it refused, it refuses with the same words.
  for (const [status, body] of [[409, ""], [401, ""], [404, ""], [500, ""], [200, "not json"], [200, JSON.stringify({ ok: false })], [200, JSON.stringify({ ok: true, result: [{ update_id: 3 }, { update_id: 3 }] })]] as const) {
    const respond = async (u: string) => (u.includes("getWebhookInfo") ? Response.json({ ok: true, result: { url: "", pending_update_count: 0 } }) : new Response(body, { status }));
    const mine = await plugin(respond).poll(source, undefined, "latest", signal(), "Updates", "scope").then(() => "ok", (error: Error) => error.message);
    const old = await createTelegramBotReader(respond).poll(source, undefined, "latest", signal()).then(() => "ok", (error: Error) => error.message);
    expect([status, body, mine]).toEqual([status, body, old]);
  }
  // A kept cursor that is no JSON: core's poller worded the old reader's error ("Poll failed…"); the plugin words it so itself.
  const webhookOnly = async () => Response.json({ ok: true, result: { url: "", pending_update_count: 0 } });
  expect(await plugin(webhookOnly).poll(source, "not json", "latest", signal(), "Updates", "scope").then(() => "ok", (error: Error) => error.message)).toBe("Poll failed. Check connection, credentials and source format.");
  expect(await createTelegramBotReader(webhookOnly).poll(source, "not json", "latest", signal()).then(() => "ok", (error: Error) => error.name)).toBe("SyntaxError");
  const bad = JSON.stringify({ skip: -1 });
  expect(await plugin(webhookOnly).poll(source, bad, "latest", signal(), "Updates", "scope").then(() => "ok", (error: Error) => error.message)).toBe(await createTelegramBotReader(webhookOnly).poll(source, bad, "latest", signal()).then(() => "ok", (error: Error) => error.message));
});

test("its lease takes the inbox's own bot through the messenger's lock, by the bot's id; a cancelled poll says so", async () => {
  const held: string[] = [];
  const source2 = botUpdatesSource({ lib, fetch: async () => new Response(null, { status: 500 }), holdBot: async (bot) => { held.push(String(bot)); return () => {}; }, mark: () => {}, log: { info() {}, error() {} } });
  const release = await source2.lease!({ kind: "telegram-bot", token }, signal(), () => {});
  expect(typeof release).toBe("function");
  expect(held).toEqual(["12345"]);
  const stop = new AbortController();
  stop.abort();
  await expect(source2.poll({ kind: "telegram-bot", token }, undefined, "new", stop.signal, "Updates", "scope")).rejects.toThrow("Poll cancelled");
});

test("Telegram bots cannot share queues with another inbox or Household channel: with the plugin on, and with it off (its bots told apart all the same)", () => {
  const inbox = houseInboxSchema.parse({ name: "updates", title: "Updates", channel: "one", pets: [], source });
  const h: House = { name: "work", pets: [], people: { owners: [] }, network: { kind: "allowlist", allow: [] }, channels: [], inboxes: [inbox] };
  const on = new ChannelRegistry();
  const messengers = describedMessengers([{ id: "telegram", label: "Telegram", on: true, kinds: [], platforms: [], switches: [], described: describeTelegram(lib) } as never]);
  expect(messengers[0]!.inboxBots).toEqual([{ kind: "telegram-bot", field: "token", platform: "telegram" }]);
  on.attach({ described: () => messengers, messengers: () => new Map() });
  for (const [name, bots] of [["on", messengerBots(on)], ["off", messengerBots(new ChannelRegistry())]] as const) {
    expect([name, inboxBotFindings([h], bots)]).toEqual([name, []]);
    expect([name, inboxBotFindings([h, { ...h, name: "other" }], bots).map(({ message }) => message)]).toEqual([name, ["Inbox 'other/updates': Telegram bot is already used by a channel or another inbox. Use a dedicated bot."]]);
  }
  // A channel on another token of the same bot: with the plugin on (its kind known), and off (its channel closed).
  const withChannel: House = { ...h, channels: [{ kind: "telegram-private", chat: "one", token: "12345:rotatedrotatedrotatedrotated", pets: [] }] };
  expect(inboxBotFindings([withChannel], messengerBots(on))).toHaveLength(1);
  expect(inboxBotFindings([{ ...withChannel, channels: [{ ...withChannel.channels[0]!, unavailable: { cause: "kind" } }] }], messengerBots(new ChannelRegistry()))).toHaveLength(1);
  // The registry keys an inbox's bot as Telegram's channels key theirs: one lock.
  expect(on.inboxBot(source)).toBe("telegram:12345");
  expect(new ChannelRegistry().inboxBot(source)).toBe("telegram:12345");
  expect(on.inboxBot({ kind: "rss", url: "https://example.com" })).toBeUndefined();
  // One rule for a bot's id, as the plugin's platform and the registry read it: at most 20 digits, on or off.
  for (const registry of [on, new ChannelRegistry()]) {
    expect(registry.inboxBot({ kind: "telegram-bot", token: `${"9".repeat(20)}:${"A".repeat(30)}` })).toBe(`telegram:${"9".repeat(20)}`);
    expect(registry.inboxBot({ kind: "telegram-bot", token: `${"9".repeat(21)}:${"A".repeat(30)}` })).toBeUndefined();
  }
  // The config as written gives the bot to the inbox (`WrittenBots`): no reader for a while is granted it, on or off.
  for (const known of [on, new ChannelRegistry()]) {
    const written = new WrittenBots(known);
    written.set([h]);
    expect(written.usedBy("telegram:12345")).toBe("workspace work's inbox updates");
  }
});

test("a messenger plugin's own inbox kind that names its bot: told apart by that plugin's platform, its finding and its written bot (Opus m2)", () => {
  // A fixture messenger ("rooms") whose bots are named unlike Telegram's: `key-<bot>` tokens.
  const rooms = messengerDescription({
    messenger: { platforms: [{ platform: "rooms", label: "Rooms", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Rooms user id" }, valid: () => true, botOf: (token: string) => /^key-(\w+)$/.exec(token)?.[1] }], kinds: [{ spec: { kind: "rooms-room", platform: "rooms", audience: "group", label: "Room", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [{ key: "token", label: "Bot token", secret: true }] }, schema: lib.z.object({}).passthrough() }] },
    inboxSources: [{ kind: "rooms-feed", messengerBot: "key" }],
  })!;
  expect(rooms.inboxBots).toEqual([{ kind: "rooms-feed", field: "key", platform: "rooms" }]);
  const registry = new ChannelRegistry();
  registry.attach({ described: () => [rooms], messengers: () => new Map() });
  expect(registry.inboxBot({ kind: "rooms-feed", key: "key-alpha" })).toBe("rooms:alpha");
  expect(registry.inboxBot({ kind: "rooms-feed", key: "not-a-key" })).toBeUndefined();
  // Off (not described): its inboxes read no bot, weighed against nothing.
  expect(new ChannelRegistry().inboxBot({ kind: "rooms-feed", key: "key-alpha" })).toBeUndefined();
  const feed = { ...houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "r1", pets: [], source }), source: { kind: "rooms-feed", key: "key-alpha" } } as never;
  const h: House = { name: "work", pets: [], people: { owners: [] }, network: { kind: "allowlist", allow: [] }, channels: [{ kind: "rooms-room", chat: "r1", token: "key-alpha", pets: [] }], inboxes: [feed] };
  expect(inboxBotFindings([h], messengerBots(registry)).map(({ message }) => message)).toEqual(["Inbox 'work/feed': Rooms bot is already used by a channel or another inbox. Use a dedicated bot."]);
  const written = new WrittenBots(registry);
  written.set([{ ...h, channels: [] }]);
  expect(written.usedBy("rooms:alpha")).toBe("workspace work's inbox feed");
});
