import { afterEach, expect, test } from "bun:test";
import { SeenChats, watchChats as watchWith, type WatchChatsOptions } from "../../src/plugins/telegram/chats.ts";
import { TelegramBot } from "../../src/plugins/telegram/bot.ts";
import { TelegramChannel } from "../../src/plugins/telegram/channel.ts";
import { testRuntime } from "./telegram-kit";

/** The setup's list of a bot's chats over the Bot API at `api` (a fake's), as the plugin runs it. */
const watchChats = (api: string) => (token: string, options: WatchChatsOptions) => watchWith(testRuntime(api), token, options);
import type { InboundMessage } from "../../src/core/channel";
import { fakeTelegram } from "../fake-telegram";
import { waitFor } from "../helpers";

const TOKEN = "123456:secret-part-of-the-token-0123456789";
const OWNER = 100200300;
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A message in chat `chat` (a group's fields as Telegram sends them), at `date` seconds. */
const said = (chat: object, date = 1_700_000_000, more: object = {}) => ({ message: { message_id: 1, date, chat, from: { id: OWNER, first_name: "Oleg" }, text: "hi", ...more } }) as never; // a fake's update, any shape

test("the groups a bot's updates show: groups and supergroups by type, newest first; private chats, channels and anything malformed passed over", () => {
  const seen = new SeenChats();
  seen.see(said({ id: -42, type: "group", title: "Family" }, 100), 0);
  seen.see(said({ id: -1001, type: "supergroup", title: "Work", is_forum: true }, 300), 0);
  seen.see(said({ id: -1002, type: "supergroup", title: "Club" }, 200), 0);
  seen.see(said({ id: OWNER, type: "private", first_name: "Oleg" }, 400), 0);
  seen.see({ channel_post: { chat: { id: -1003, type: "channel", title: "News" }, date: 500 } }, 0);
  for (const junk of [null, 7, "x", [], { message: "x" }, said({ id: "-5", type: "group" }), said({ id: 5, type: "group" }), said({ id: -6, type: "group", title: 7 }), said({ id: -7.5, type: "group" })]) seen.see(junk, 0);
  const by = String(OWNER); // who wrote there first
  expect(seen.list()).toEqual([
    { id: "-6", title: "", type: "group", at: 1_700_000_000_000, by }, // a title that is no text: none
    { id: "-1001", title: "Work", type: "group with topics", at: 300_000, by },
    { id: "-1002", title: "Club", type: "supergroup", at: 200_000, by },
    { id: "-42", title: "Family", type: "group", at: 100_000, by },
  ]);
});

test("a group the bot left or was removed from goes; one that became a supergroup is seen under its new id only; a long title is cut", () => {
  const seen = new SeenChats();
  seen.see(said({ id: -42, type: "group", title: "Family" }, 100), 0);
  seen.see(said({ id: -42, type: "group", title: "Family" }, 101, { migrate_to_chat_id: -100042 }), 0);
  seen.see(said({ id: -100042, type: "supergroup", title: "Family" }, 102, { migrate_from_chat_id: -42 }), 0);
  seen.see(said({ id: -42, type: "group", title: "Family" }, 103), 0); // late: never back
  seen.see({ my_chat_member: { chat: { id: -7, type: "group", title: "Gone" }, date: 104, new_chat_member: { status: "member" } } }, 0);
  expect(seen.list().map((chat) => chat.id)).toEqual(["-7", "-100042"]);
  seen.see({ my_chat_member: { chat: { id: -7, type: "group", title: "Gone" }, date: 105, new_chat_member: { status: "kicked" } } }, 0);
  expect(seen.list()).toEqual([{ id: "-100042", title: "Family", type: "supergroup", at: 102_000, by: String(OWNER) }]);
  seen.see(said({ id: -8, type: "group", title: "x".repeat(1000) }, 106), 0);
  expect(seen.list()[0]!.title).toHaveLength(256);
});

/** The bot added to group `chat` by user `from`, at `date`. */
const added = (chat: object, from: number, date: number) => ({ my_chat_member: { chat, from: { id: from, first_name: "X" }, date, new_chat_member: { status: "member" } } });

test("a group says who brought the bot there: whoever added it, else who wrote there first; a stranger's many groups never push out the owner's", () => {
  const seen = new SeenChats();
  seen.see(added({ id: -42, type: "group", title: "Family" }, OWNER, 100), 0);
  seen.see(said({ id: -42, type: "group", title: "Family" }, 101, { from: { id: 777, first_name: "Guest" } }), 0); // a guest writing there
  seen.see(said({ id: -43, type: "group", title: "Club" }, 102, { from: { id: 777, first_name: "Guest" } }), 0);
  seen.see(said({ id: -43, type: "group", title: "Club" }, 103), 0);
  seen.see(added({ id: -666, type: "group", title: "Family" }, 666, 104), 0); // a stranger's group of the same name
  expect(seen.list().map((chat) => [chat.id, chat.by])).toEqual([["-666", "666"], ["-43", "777"], ["-42", String(OWNER)]]);
  // The owner promotes the bot in the group the guest started: the owner brought it there now.
  seen.see(added({ id: -43, type: "group", title: "Club" }, OWNER, 105), 0);
  expect(seen.list().find((chat) => chat.id === "-43")!.by).toBe(String(OWNER));
  // A stranger adds the bot to 500 groups, all newer: the owner's two stay, the stranger's oldest go.
  for (let i = 1; i <= 500; i++) seen.see(added({ id: -10_000 - i, type: "group", title: `Spam ${i}` }, 666, 1000 + i), 0);
  const kept = seen.list();
  expect(kept).toHaveLength(200);
  expect(kept.filter((chat) => chat.by === String(OWNER)).map((chat) => chat.id)).toEqual(["-43", "-42"]);
  expect(kept[0]!.title).toBe("Spam 500");
  expect(kept.some((chat) => chat.title === "Spam 1")).toBe(false);
});

test("a watch reads what Telegram kept and what comes, says the groups after each read, and confirms what it read at the end", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.push(said({ id: -42, type: "group", title: "Family" }, 100));
  const lists: string[][] = [];
  const abort = new AbortController();
  let settled: Promise<unknown> | undefined;
  const watching = watchChats(api.url)(TOKEN, { signal: abort.signal, timeoutMs: 5000, maxUpdates: 100, seen: (chats) => lists.push(chats.map((chat) => chat.title)), settled: (given) => { settled = given; } });
  await waitFor(() => lists.some((list) => list.includes("Family")));
  const last = api.push({ my_chat_member: { chat: { id: -1001, type: "supergroup", title: "Work" } as { id: number }, date: 200, new_chat_member: { status: "administrator" } } });
  await waitFor(() => lists.some((list) => list[0] === "Work"));
  abort.abort();
  expect(await watching).toBe("stopped");
  // Confirmed as it ends, in the background: the bot handed on once that confirmation has been let go.
  await settled;
  const reads = api.sent("getUpdates");
  expect(reads[0]).toMatchObject({ offset: 0, allowed_updates: ["message", "edited_message", "my_chat_member"] });
  // The last call confirms all it read: a channel made later starts after it.
  expect(reads.at(-1)).toMatchObject({ offset: last + 1, timeout: 0 });
});

test("a watch ends at its time or once it read as many updates as it may; one nobody reads from confirms nothing", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const watch = watchChats(api.url);
  const nothing = () => {};
  expect(await watch(TOKEN, { signal: new AbortController().signal, timeoutMs: 150, maxUpdates: 100, seen: nothing })).toBe("timeout");
  expect(api.sent("getUpdates").every((call) => call.offset === 0)).toBe(true); // read nothing, confirmed nothing
  for (let i = 0; i < 5; i++) api.push(said({ id: -50 - i, type: "group", title: `G${i}` }, 100 + i));
  let seen: string[] = [];
  expect(await watch(TOKEN, { signal: new AbortController().signal, timeoutMs: 5000, maxUpdates: 3, seen: (chats) => (seen = chats.map((chat) => chat.title)) })).toBe("full");
  expect(seen).toEqual(["G2", "G1", "G0"]);
  // Not told when its reads settle (no `settled`): confirmed before it returned.
  expect(api.sent("getUpdates").at(-1)).toMatchObject({ timeout: 0, limit: 1 });
  expect(api.sent("getUpdates").filter((call) => call.timeout !== 0).at(-1)).toMatchObject({ limit: 3 });
});

test("a watch refused by Telegram throws its words, never the token; a 409 (another client polls the bot) confirms nothing", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.push(said({ id: -42, type: "group", title: "Family" }));
  api.fail("getUpdates", 401, `Unauthorized: bot${TOKEN} is not known`);
  const error = await watchChats(api.url)(TOKEN, { signal: new AbortController().signal, timeoutMs: 5000, maxUpdates: 10, seen: () => {} }).catch((caught: Error) => caught);
  expect(String(error)).toContain("Telegram getUpdates failed (401)");
  expect(String(error)).not.toContain("secret-part");
  const before = api.sent("getUpdates").length;
  api.fail("getUpdates", 409, "Conflict: terminated by other getUpdates request");
  await expect(watchChats(api.url)(TOKEN, { signal: new AbortController().signal, timeoutMs: 5000, maxUpdates: 10, seen: () => {} })).rejects.toThrow("(409)");
  expect(api.sent("getUpdates")).toHaveLength(before + 1); // its one read, and no confirmation after it
});

test("a running bot keeps the groups its poller sees, for a form to list, from what it receives anyway: the bot added to a group reaches no channel", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const lines: string[] = [];
  const state = new Map<string, string>();
  const bot = new TelegramBot({
    name: "house work", token: TOKEN, retryMs: 10, pollSeconds: 1,
    runtime: testRuntime(api.url, { log: { info: (line) => lines.push(line), error: (line) => lines.push(`ERROR ${line}`) }, state: { get: (key) => state.get(key), set: (key, value) => void state.set(key, value) } }),
  });
  const channel = new TelegramChannel(bot, OWNER, "house work", "dm");
  stops.push(() => channel.stop());
  const received: InboundMessage[] = [];
  channel.start(async (message) => void received.push(message));
  api.push({ my_chat_member: { chat: { id: -1001, type: "supergroup", title: "Work", is_forum: true } as { id: number }, date: 100, new_chat_member: { status: "administrator" } } });
  api.push(said({ id: -42, type: "group", title: "Family" }, 200));
  api.push({ message: { message_id: 5, date: 300, chat: { id: OWNER, type: "private" } as { id: number }, from: { id: OWNER, first_name: "Oleg" }, text: "hello" } });
  await waitFor(() => received.length === 1);
  expect(channel.seenChats()).toEqual([
    { id: "-42", title: "Family", type: "group", at: 200_000, by: String(OWNER) },
    { id: "-1001", title: "Work", type: "group with topics", at: 100_000 },
  ]);
  expect(api.sent("getUpdates")[0]!.allowed_updates).toContain("my_chat_member");
  // The group's message is a stranger's, as before; the bot's own membership is no update anyone is told of.
  expect(lines.filter((line) => line.includes("skipped"))).toEqual([]);
  expect(lines.some((line) => line.includes("chat -42 is no channel"))).toBe(true);
});

test("a watch that cannot reach Telegram waits before it asks again, and stops at once when cancelled, never waiting it out", async () => {
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${closed.port}`;
  closed.stop(true); // nothing answers there now: every call fails as unreachable
  const abort = new AbortController();
  const started = Date.now();
  const watching = watchChats(url)(TOKEN, { signal: abort.signal, timeoutMs: 60_000, maxUpdates: 10, seen: () => {} });
  await Bun.sleep(100); // in its wait after the first failure
  abort.abort();
  expect(await watching).toBe("stopped");
  // That wait is a second long and began after the watch did: a cancel that waited it out could not end sooner.
  expect(Date.now() - started).toBeLessThan(1000);
});

test("the fake Bot API, as Telegram, cuts a reader's poll short with a 409 when a second one reads the bot", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const abort = new AbortController();
  const first = watchChats(api.url)(TOKEN, { signal: abort.signal, timeoutMs: 5000, maxUpdates: 10, seen: () => {} }).catch((error: Error) => error);
  await waitFor(() => api.sent("getUpdates").length === 1); // the first one's poll is at Telegram
  const second = watchChats(api.url)(TOKEN, { signal: abort.signal, timeoutMs: 5000, maxUpdates: 10, seen: () => {} }).catch((error: Error) => error);
  expect(String(await first)).toContain("(409)"); // cut short, it gives up by itself
  abort.abort();
  await second;
  expect(api.conflicts).toEqual(["123456"]);
});

test("a group that becomes a supergroup (Topics turned on) keeps who brought the bot there, whichever of its two notices comes first", () => {
  const admin = { from: { id: 555, first_name: "Admin" } };
  for (const order of ["old first", "new first"]) {
    const seen = new SeenChats();
    seen.see(added({ id: -42, type: "group", title: "Family" }, OWNER, 100), 0);
    const toNew = () => seen.see(said({ id: -42, type: "group", title: "Family" }, 101, { ...admin, migrate_to_chat_id: -100042 }), 0);
    const fromOld = () => seen.see(said({ id: -100042, type: "supergroup", title: "Family" }, 101, { ...admin, migrate_from_chat_id: -42 }), 0);
    if (order === "old first") { toNew(); fromOld(); } else { fromOld(); toNew(); }
    expect([order, seen.list().map((chat) => [chat.id, chat.by])]).toEqual([order, [["-100042", String(OWNER)]]]);
  }
});

test("a supergroup someone wrote in before its group's migration notices came keeps who brought the bot to the group, in either order", () => {
  const admin = { from: { id: 555, first_name: "Admin" } };
  for (const order of ["old first", "new first"]) {
    const seen = new SeenChats();
    seen.see(added({ id: -42, type: "group", title: "Family" }, OWNER, 100), 0);
    seen.see(said({ id: -100042, type: "supergroup", title: "Family" }, 101, admin), 0); // the supergroup, by its first writer
    const toNew = () => seen.see(said({ id: -42, type: "group", title: "Family" }, 102, { ...admin, migrate_to_chat_id: -100042 }), 0);
    const fromOld = () => seen.see(said({ id: -100042, type: "supergroup", title: "Family" }, 102, { ...admin, migrate_from_chat_id: -42 }), 0);
    if (order === "old first") { toNew(); fromOld(); } else { fromOld(); toNew(); }
    expect([order, seen.list().map((chat) => [chat.id, chat.by])]).toEqual([order, [["-100042", String(OWNER)]]]);
  }
});
