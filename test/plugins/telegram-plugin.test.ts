import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { BotReservations, WrittenBots } from "../../src/app/bot-reservations";
import { ConfigStore } from "../../src/infra/config-store";
import { openChannels } from "../../src/app/channels";
import { Chat } from "../../src/app/chat";
import { Dialogs } from "../../src/app/dialogs";
import { ChannelRegistry, CORE_KNOWN, knownChannelKinds, messengerBots } from "../../src/app/kinds";
import type { Channel, InboundMessage, SenderRef } from "../../src/core/channel";
import { channelKey, type ChannelConfig } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import type { MessengerContribution, MessengerDescription } from "../../src/core/messenger";
import type { MessageDraft } from "../../src/core/message";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { FakeChannel, ref } from "../app/fake-channel";
import { fakeTelegram } from "../fake-telegram";
import { tempDir, waitFor } from "../helpers";
import { telegramDescription, telegramHost } from "./telegram-kit";
import { outboundOriginsText } from "../../src/app/plugin-host";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { parseOutboundOrigins } from "../../src/core/outbound";
import { validateManifest } from "../../src/core/plugin-manifest";
import { VERSION } from "../../src/app/version";
import telegramManifest from "../../src/plugins/telegram/package.json" with { type: "json" };

/*
 * Telegram as a bundled plugin (p4-design.md §4.10, P4.2): turned off and on again, its bots' lock beside an inbox's,
 * and who it makes an owner (H1). Over the fake Bot API, through its host and core's openChannels, as a daemon runs it.
 */

const TOKEN = "4242:AAH4xTelegramPluginTestToken000000000";
const BOT = "telegram:4242";
const OWNER = 1001;
const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

const dm: ChannelConfig = { kind: "telegram-dm", token: TOKEN, chat: String(OWNER), pets: ["sibling"] };
const workspace = (channels: ChannelConfig[], owners = [{ platform: "telegram", id: String(OWNER) }]): House =>
  ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners }, channels } as unknown as House);
const from = (id: number) => ({ id, is_bot: false, first_name: id === OWNER ? "Oleg" : "Eve" });

/** What Telegram keeps in Household's key-value records (`telegram.*`), by key. */
const telegramRecords = (kv: SqliteStore) => Object.fromEntries(kv.entriesWithPrefix("telegram.", 10_000, 1_000_000).rows.map(({ key, value }) => [key, value]));

/** The plugin on over a fake Bot API, its records in `kv`, its bots' lock `reservations`'; core's opener through its registry. */
async function plugin(reservations = new BotReservations(50)) {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const kv = new SqliteStore(":memory:");
  const lines: string[] = [];
  const events = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
  // A plugin turned off may be turned on again at once here (its window for a late token write is the drain tests').
  const tg = await telegramHost(api.url, { kv, reservations, events, timeouts: { refreshWindow: 0 } });
  stops.push(() => tg.stop());
  const open = openChannels({ events, messengers: tg.registry.messengers, needs: tg.registry.needs, kinds: tg.registry.kinds });
  const channelOf = (house = workspace([dm])) => open([house]).get("work")!.get(channelKey(dm))!;
  return { api, kv, tg, open, channelOf, reservations, lines };
}

test("turned off: its channel is unavailable, said with its plugin; its bot let go; nothing lost. On again: the same records, the same offset, no update twice", async () => {
  const { api, kv, tg, channelOf, reservations } = await plugin();
  const received: InboundMessage[] = [];
  const first = channelOf().channel!;
  first.start(async (message) => void received.push(message));
  api.push({ message: { message_id: 7, chat: { id: OWNER, type: "private" }, from: from(OWNER), text: "before" } } as never);
  await waitFor(() => received.length === 1 && kv.get("telegram.4242.offset") === "2");
  expect(reservations.holderOf(BOT)?.kind).toBe("channel");
  const records = telegramRecords(kv);

  // Off (the owner's choice): core asks again; the channel is unavailable, in words naming the plugin and how to bring it
  // back; core stops the one it had; the bot's lock is let go; Telegram's records stay as they were.
  await tg.host.reconcile({ telegram: { enabled: false } });
  expect(channelOf().problem).toBe("unavailable: it needs plugin Telegram, which is off (Settings → Plugins, or `house plugin enable telegram`); it stays in the config as it is, its history kept, and opens once the plugin is on");
  await first.stop();
  await waitFor(() => reservations.holderOf(BOT) === undefined);
  expect(telegramRecords(kv)).toEqual(records);

  // Written meanwhile: Telegram keeps it for the bot; nobody reads it while the plugin is off.
  api.push({ message: { message_id: 8, chat: { id: OWNER, type: "private" }, from: from(OWNER), text: "while off" } } as never);
  const polls = api.sent("getUpdates").length;
  await Bun.sleep(150);
  expect(api.sent("getUpdates").length).toBe(polls);

  // On again: a new channel, polling from the offset kept; what came meanwhile arrives once, what came before never again.
  await tg.host.reconcile({ telegram: { enabled: true } });
  const again = channelOf().channel!;
  again.start(async (message) => void received.push(message));
  await waitFor(() => received.length === 2);
  expect(api.sent("getUpdates")[polls]!.offset).toBe(2);
  expect(received.map((message) => (message as { text?: string }).text)).toEqual(["before", "while off"]);
  expect(reservations.holderOf(BOT)?.kind).toBe("channel");
  await again.stop();
});

test("the bot's one lock, beside an inbox reading the same bot: the channel waits, says so, and reads only once the inbox let go; and the other way round", async () => {
  const reservations = new BotReservations(50);
  const { api, channelOf } = await plugin(reservations);
  // An inbox keys the bot as the plugin's channels do.
  expect(CORE_KNOWN.inboxBot?.({ kind: "telegram-bot", token: TOKEN })).toBe(BOT);
  const inbox = await reservations.hold(BOT, { kind: "inbox", words: () => "workspace home's inbox feed" }, new AbortController().signal);
  const received: InboundMessage[] = [];
  const opened = channelOf().channel!;
  opened.start(async (message) => void received.push(message));
  await waitFor(() => opened.readerProblem?.() !== undefined);
  expect(opened.readerProblem?.()).toBe("waiting for workspace home's inbox feed to stop reading this bot");
  expect(api.sent("getUpdates")).toEqual([]); // never read beside the inbox
  inbox!();
  api.push({ message: { message_id: 1, chat: { id: OWNER, type: "private" }, from: from(OWNER), text: "hi" } } as never);
  await waitFor(() => received.length === 1);
  expect(opened.readerProblem?.()).toBeUndefined();
  // Now the channel holds it: an inbox saved on the bot waits, and gets it only once the channel stopped.
  const stopper = new AbortController();
  let inboxHas = false;
  const waiting = reservations.hold(BOT, { kind: "inbox", words: () => "workspace home's inbox feed" }, stopper.signal).then((release) => { inboxHas = true; return release; });
  await Bun.sleep(100);
  expect(inboxHas).toBe(false);
  await opened.stop();
  (await waiting)!();
  expect(inboxHas).toBe(true);
});

test("H1: Telegram's owners are trusted only through Telegram's channels; another messenger's sender who claims the id is a guest; with the plugin off, they make nobody an owner", async () => {
  const { tg, api } = await plugin();
  const records = new SqliteStore(":memory:");
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  // A messenger of another platform whose channel says anyone is anyone (`isSender` always true): an impostor.
  const room = new FakeChannel();
  room.isSender = () => true;
  const roomMessenger: MessengerContribution = { reconcile: (wanted) => new Map(wanted.map(({ id }) => [id, { channel: room as Channel }])) };
  const roomDescription: MessengerDescription = {
    platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }],
    kinds: [{ spec: { kind: "room-chat", platform: "room", audience: "private", label: "Room", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: telegramDescription.kinds[0]!.schema, checks: {} }],
  };
  const registry = new ChannelRegistry();
  registry.attach({ described: () => [...tg.host.messengerDescriptions(), roomDescription], messengers: () => new Map([...tg.host.messengerMap(), ["room-chat", roomMessenger]]), needs: (kind) => tg.host.offOwner("kind", kind) });
  const drafts: MessageDraft[] = [];
  const delivery = { send: (_house: string, _pet: string, draft: MessageDraft) => { drafts.push(draft); return { activity: "idle" as const, queued: 1 }; }, answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  const chat = new Chat(delivery, openChannels({ events, messengers: registry.messengers, needs: registry.needs, kinds: registry.kinds }), events, new Dialogs(events), records, undefined, { known: registry });
  stops.push(() => chat.stop());
  const roomChannel: ChannelConfig = { kind: "room-chat", token: "", chat: "lobby", pets: ["sibling"] };
  await chat.setHouses([workspace([dm, roomChannel])]);
  const trustOf = async (text: string) => { await waitFor(() => drafts.some((draft) => draft.text === text)); return drafts.find((draft) => draft.text === text)!.header!.from.trust; };
  // The owner, writing in the Telegram DM: an owner.
  api.push({ message: { message_id: 1, chat: { id: OWNER, type: "private" }, from: from(OWNER), text: "owner in telegram" } } as never);
  expect(await trustOf("owner in telegram")).toBe("owner");
  // Someone in the room, whose channel would say they are the owner's Telegram id: asked of no Telegram channel, a guest.
  await room.say({ kind: "text", ref: ref("r1"), external: {}, from: { ref: "room.user.eve" as SenderRef, name: "Eve" }, text: "owner in room?" });
  expect(await trustOf("owner in room?")).toBe("guest");
  // Off: Telegram's platform is no one's now; `people.owners.telegram` trusts nobody, the room's impostor included.
  await tg.host.reconcile({ telegram: { enabled: false } });
  await chat.setHouses([workspace([dm, roomChannel])]);
  await room.say({ kind: "text", ref: ref("r2"), external: {}, from: { ref: "room.user.eve" as SenderRef, name: "Eve" }, text: "owner now?" });
  expect(await trustOf("owner now?")).toBe("guest");
});

test("an upgrade from main's data: the same bot polls from the same offset, its places keep their threads, and a card posted before the move is answered once when pressed", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const path = join(tempDir(), "household.db");
  // What main (65ab9480) left: Telegram's own records, as its core channel wrote them in Household's key-value records
  // (`telegram.<bot>.offset`, `telegram.<bot>.<chat>.thread|title|place.…`), and Household's own records of the chat
  // (its card, one of Household's posts with buttons, under its channel: core's store, unchanged by the move).
  const threaded: ChannelConfig = { kind: "telegram-private", token: TOKEN, chat: String(OWNER), pets: ["sibling"] };
  const place = `pet:sibling@${channelKey(threaded)}`;
  const main = new SqliteStore(path);
  main.set("telegram.4242.offset", "3");
  main.set(`telegram.4242.${OWNER}.thread.${place}`, "100");
  main.set(`telegram.4242.${OWNER}.title.${place}`, "🤖 Sibling");
  main.set(`telegram.4242.${OWNER}.place.100`, place);
  const card = `telegram.4242.${OWNER}.900`;
  main.remember("work", { refs: [card], place, pet: "sibling", journals: [], sender: { kind: "household" }, text: "Send the email?", excerpt: "Send the email?", outgoing: { format: "regular", parts: 1, buttons: [["Send", "Don't send"]] } });
  main.close();
  // Two updates main read and confirmed already (Telegram still has them until the next offset says so), then one new.
  api.push({ message: { message_id: 1, chat: { id: OWNER, type: "private" }, from: from(OWNER), text: "read by main" } } as never);
  api.push({ message: { message_id: 2, chat: { id: OWNER, type: "private" }, from: from(OWNER), text: "read by main too" } } as never);
  api.push({ message: { message_id: 3, chat: { id: OWNER, type: "private" }, message_thread_id: 100, is_topic_message: true, from: from(OWNER), text: "after the upgrade" } } as never);

  // v0.22: the same database, Telegram a plugin now (on by default), its records adopted in place.
  const records = new SqliteStore(path);
  stops.push(() => records.close());
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const tg = await telegramHost(api.url, { kv: records, events });
  stops.push(() => tg.stop());
  const drafts: MessageDraft[] = [];
  const delivery = { send: (_house: string, _pet: string, draft: MessageDraft) => { drafts.push(draft); return { activity: "idle" as const, queued: 1 }; }, answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  // The card's record is no longer waiting (the start cancelled it, or it was decided): what a press on it is told.
  const ended = (_house: string, _channel: string, post: string) => (post === card ? "Cancelled: Household restarted before you answered" : undefined);
  const chat = new Chat(delivery, openChannels({ events, messengers: tg.registry.messengers, needs: tg.registry.needs, kinds: tg.registry.kinds }), events, new Dialogs(events), records, undefined, { known: tg.registry, endedCard: ended });
  stops.push(() => chat.stop());
  await chat.setHouses([workspace([threaded])]);

  // The same bot polls from the same offset: what main confirmed never comes again; what came after does, once, in its thread.
  await waitFor(() => drafts.length === 1);
  expect(api.sent("getUpdates")[0]!.offset).toBe(3);
  expect(drafts.map((draft) => [draft.text, draft.place])).toEqual([["after the upgrade", place]]);
  // Its place's thread is the one main made: a reply goes there, and no topic is made again.
  await chat.reply("work", "sibling", "hello again");
  await waitFor(() => api.sent("sendMessage").length === 1);
  expect(api.sent("sendMessage")[0]).toMatchObject({ chat_id: OWNER, message_thread_id: 100 });
  expect(api.sent("createForumTopic")).toEqual([]);

  // The owner presses the card main posted: answered once, with what its record says now; nothing goes to the bot.
  api.push({ callback_query: { id: "press-1", from: from(OWNER), message: { message_id: 900, chat: { id: OWNER }, message_thread_id: 100, is_topic_message: true, text: "Send the email?", reply_markup: { inline_keyboard: [[{ text: "Send", callback_data: "0" }, { text: "Don't send", callback_data: "1" }]] } }, data: "0" } } as never);
  await waitFor(() => api.sent("answerCallbackQuery").length === 1);
  await Bun.sleep(100);
  expect(api.sent("answerCallbackQuery")).toEqual([{ callback_query_id: "press-1", text: "Cancelled: Household restarted before you answered" }]);
  expect(drafts).toHaveLength(1);
  expect(records.get("telegram.4242.offset")).toBe("5");
});

test("HOUSEHOLD_TELEGRAM_API, for one more release, stands for Telegram's outbound override unless the overrides name its host already; one origin only", () => {
  const api = "http://127.0.0.1:9911";
  const text = (env: Record<string, string>) => outboundOriginsText(env, LEGACY_GRANTS);
  expect(text({ HOUSEHOLD_TELEGRAM_API: api })).toEqual({ text: `api.telegram.org=${api}`, problems: [] });
  expect(parseOutboundOrigins(text({ HOUSEHOLD_TELEGRAM_API: api }).text).origins.get("api.telegram.org:443")).toEqual({ scheme: "http", address: "127.0.0.1", port: 9911 });
  expect(text({ HOUSEHOLD_TELEGRAM_API: api, HOUSEHOLD_OUTBOUND_ORIGINS: "api.example.org=http://127.0.0.1:1" }).text).toBe(`api.example.org=http://127.0.0.1:1,api.telegram.org=${api}`);
  expect(text({ HOUSEHOLD_TELEGRAM_API: api, HOUSEHOLD_OUTBOUND_ORIGINS: "api.telegram.org=http://127.0.0.1:2" }).text).toBe("api.telegram.org=http://127.0.0.1:2");
  expect(text({})).toEqual({ text: undefined, problems: [] });
  // A list smuggled in through it (another host sent to a local server): left out, and said.
  expect(text({ HOUSEHOLD_TELEGRAM_API: `${api},api.example.org=http://127.0.0.1:3` })).toEqual({ text: undefined, problems: ["HOUSEHOLD_TELEGRAM_API: it takes one local test server (http://127.0.0.1:<port>), not a list: left out"] });
  // Anything but a local server's origin is refused by the overrides' own parse, as for any override.
  expect(parseOutboundOrigins(text({ HOUSEHOLD_TELEGRAM_API: "https://example.org/bot" }).text).origins.size).toBe(0);
});

test("with Telegram's plugin off, a Telegram channel's bot is still its: an inbox on it is refused, and nothing else is given it", async () => {
  const path = join(tempDir(), "household.yaml");
  const yaml = `houses:\n  work:\n    network: {allow: []}\n    features: {inboxes: true}\n    channels:\n      - {kind: telegram-dm, token: "${TOKEN}", chat: ${OWNER}, pets: []}\n`;
  await Bun.write(path, yaml);
  // Read with core's kinds alone (the plugin off, or not there): the channel is closed, its kind unknown.
  const off = new ConfigStore(path, knownChannelKinds, [], undefined, undefined, undefined, undefined, messengerBots(CORE_KNOWN));
  const [house] = (await off.load()).houses;
  expect(house!.channels[0]!.unavailable).toEqual({ cause: "kind" });
  // An inbox on the same bot (another token of it, too) is refused as it is with the plugin on.
  const inbox = { name: "feed", title: "Feed", enabled: true, intervalSeconds: 3600, channel: String(OWNER), pets: [], quiet: [], delivery: "announce", initial: "new", source: { kind: "telegram-bot", token: "4242:zzzzzzzzzzzzzzzzzzzzzzzzzzzz" } };
  await expect(off.putInbox("work", inbox as never, true)).rejects.toThrow("Telegram bot is already used by a channel or another inbox");
  // The config as written gives the bot that channel: no reader for a while is granted it (`WrittenBots`, core's kinds).
  const written = new WrittenBots();
  written.set((await off.load()).houses);
  expect(written.usedBy(BOT)).toBe("workspace work's channel telegram-dm");
});

test("its manifest connects to Telegram's own host alone: exactly api.telegram.org, port 443", () => {
  const manifest = telegramManifest as { household: { grants: string[]; outbound: { hosts: string[] } } };
  expect(manifest.household.outbound.hosts).toEqual(["api.telegram.org"]);
  const validated = validateManifest(telegramManifest, { version: VERSION, reservedIds: new Set(), bundled: true });
  expect(validated.outbound).toEqual([{ host: "api.telegram.org", port: 443, wildcard: false }]);
});

test("every bot token it holds is marked for redaction as its bot is made: Household's lines never show it", async () => {
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const tg = await telegramHost(api.url);
  stops.push(() => tg.stop());
  expect(tg.host.redactMarked(`failed ${TOKEN}`)).toContain(TOKEN);
  // Opening a channel makes its bot: its token is marked by the bot's slot.
  tg.host.messengers()[0]!.reconcile([{ id: `work/${channelKey(dm)}`, house: workspace([dm]), key: channelKey(dm), config: dm }], new Set());
  expect(tg.host.redactMarked(`failed ${TOKEN}`)).not.toContain(TOKEN.split(":")[1]!);
});
