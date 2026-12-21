import { afterEach, expect, test } from "bun:test";
import { SeenChats, TelegramBot, TelegramChannel, watchChats } from "../../src/channel-adapters/telegram";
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
  expect(seen.list()).toEqual([
    { id: "-6", title: "", type: "group", at: 1_700_000_000_000 }, // a title that is no text: none
    { id: "-1001", title: "Work", type: "group with topics", at: 300_000 },
    { id: "-1002", title: "Club", type: "supergroup", at: 200_000 },
    { id: "-42", title: "Family", type: "group", at: 100_000 },
  ]);
});

test("a group the bot left or was removed from goes; one that became a supergroup is seen under its new id only; a long title is cut; the newest fifty are kept", () => {
  const seen = new SeenChats();
  seen.see(said({ id: -42, type: "group", title: "Family" }, 100), 0);
  seen.see(said({ id: -42, type: "group", title: "Family" }, 101, { migrate_to_chat_id: -100042 }), 0);
  seen.see(said({ id: -100042, type: "supergroup", title: "Family" }, 102, { migrate_from_chat_id: -42 }), 0);
  seen.see(said({ id: -42, type: "group", title: "Family" }, 103), 0); // late: never back
  seen.see({ my_chat_member: { chat: { id: -7, type: "group", title: "Gone" }, date: 104, new_chat_member: { status: "member" } } }, 0);
  expect(seen.list().map((chat) => chat.id)).toEqual(["-7", "-100042"]);
  seen.see({ my_chat_member: { chat: { id: -7, type: "group", title: "Gone" }, date: 105, new_chat_member: { status: "kicked" } } }, 0);
  expect(seen.list()).toEqual([{ id: "-100042", title: "Family", type: "supergroup", at: 102_000 }]);
  seen.see(said({ id: -8, type: "group", title: "x".repeat(1000) }, 106), 0);
  expect(seen.list()[0]!.title).toHaveLength(256);
  for (let i = 1; i <= 60; i++) seen.see(said({ id: -1000 - i, type: "group", title: `G${i}` }, 200 + i), 0);
  expect(seen.list()).toHaveLength(50);
  expect(seen.list()[0]!.title).toBe("G60");
  expect(seen.list().at(-1)!.title).toBe("G11");
});

test("a watch reads what Telegram kept and what comes, says the groups after each read, and confirms what it read at the end", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  api.push(said({ id: -42, type: "group", title: "Family" }, 100));
  const lists: string[][] = [];
  const abort = new AbortController();
  const watching = watchChats(api.url)(TOKEN, { signal: abort.signal, timeoutMs: 5000, maxUpdates: 100, seen: (chats) => lists.push(chats.map((chat) => chat.title)) });
  await waitFor(() => lists.some((list) => list.includes("Family")));
  const last = api.push({ my_chat_member: { chat: { id: -1001, type: "supergroup", title: "Work" } as { id: number }, date: 200, new_chat_member: { status: "administrator" } } });
  await waitFor(() => lists.some((list) => list[0] === "Work"));
  abort.abort();
  expect(await watching).toBe("stopped");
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
    name: "house work", token: TOKEN, apiBase: api.url, retryMs: 10, pollSeconds: 1,
    log: { info: (line) => lines.push(line), error: (line) => lines.push(`ERROR ${line}`) },
    state: { get: (key) => state.get(key), set: (key, value) => void state.set(key, value) },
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
    { id: "-42", title: "Family", type: "group", at: 200_000 },
    { id: "-1001", title: "Work", type: "group with topics", at: 100_000 },
  ]);
  expect(api.sent("getUpdates")[0]!.allowed_updates).toContain("my_chat_member");
  // The group's message is a stranger's, as before; the bot's own membership is no update anyone is told of.
  expect(lines.filter((line) => line.includes("skipped"))).toEqual([]);
  expect(lines.some((line) => line.includes("chat -42 is no channel"))).toBe(true);
});
