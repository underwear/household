import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { openChannels } from "../../src/app/channels";
import { Chat, type OwnerCard } from "../../src/app/chat";
import { Dialogs } from "../../src/app/dialogs";
import type { SenderRef } from "../../src/core/channel";
import { channelKey, petPlaceKey, type ChannelConfig } from "../../src/core/channels";
import { petPlace, type House, type Pet } from "../../src/core/household";
import type { Message, MessageDraft } from "../../src/core/message";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeTelegram } from "../fake-telegram";
import { tempDir, waitFor } from "../helpers";
import type { MessengerContribution, Opened, WantedChannel } from "../../src/core/messenger";
import { FakeChannel } from "./fake-channel";
import { WebChannel } from "../../src/channel-adapters/web";
import { httpChannelHost } from "../plugins/http-channel-kit";
import { telegramChannels } from "../plugins/telegram-kit";

const TOKEN = "123456:secret-part-of-the-token-0000000";
const OLEG = 100200300;
/** How the bot names Oleg. */
const oleg = `telegram.user.${OLEG}` as SenderRef;

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

test("a second channel on the same bot is dispatched by chat: one poller, each chat's people, notes and threads its own", async () => {
  const dir = tempDir();
  const records = new SqliteStore(":memory:");
  stops.push(() => records.close());
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const lines: string[] = [];
  const events = new EventLog(join(dir, "events.jsonl"), (line) => lines.push(line));
  const sent: string[] = [];
  const drafts: MessageDraft[] = [];
  const delivery = {
    send: (house: string, pet: string, draft: MessageDraft) => {
      drafts.push(draft);
      sent.push(`${house}/${pet} ${draft.header?.channel.name} ${draft.place?.split("@")[0]} ${draft.text}`);
      return { activity: "idle" as const, queued: 1 };
    },
    answered: () => {}, fenced: () => undefined,
      interrupt: async () => ({ status: "idle" as const }),
    reject: () => true,
  };
  const dm: ChannelConfig = { kind: "telegram-private", token: TOKEN, chat: String(OLEG), pets: ["sibling"] };
  const anya: ChannelConfig = { kind: "telegram-private", name: "Vera", token: TOKEN, chat: "777", pets: ["sibling"] };
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat = new Chat(delivery, tg.open, events, new Dialogs(events), records, undefined, { known: tg.registry });
  stops.push(() => chat.stop());
  // Vera's id is an owner's on platforms this build doesn't have (a messenger removed, a name typed otherwise): no one's.
  const work: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling", title: "Sibling" }], people: { owners: [{ platform: "telegram", id: String(OLEG) }, { platform: "whatsapp", id: "777" }, { platform: "Telegram", id: "777" }] }, channels: [dm, anya] };
  await chat.setHouses([work]);

  await waitFor(() => api.topics.size === 2);
  const threadFor = (id: number) => Number([...api.topics.keys()].find(key=>key.startsWith(id+"/"))!.split("/")[1]);
  // Oleg in his chat, Vera in hers with the same bot (a guest of channel Vera), someone else in a chat that is no channel.
  api.push({ message: { message_id: 1, is_topic_message:true, message_thread_id:threadFor(OLEG), chat: { id: OLEG }, from: { id: OLEG, is_bot: false, first_name: "Oleg" }, text: "how is it?" } });
  api.push({ message: { message_id: 1, is_topic_message:true, message_thread_id:threadFor(777), chat: { id: 777 }, from: { id: 777, is_bot: false, first_name: "Vera" }, text: "hi" } });
  api.push({ message: { message_id: 1, chat: { id: 999 }, from: { id: 999, is_bot: false, first_name: "Someone" }, text: "let me in" } });
  await waitFor(() => sent.length === 2 && lines.some((line) => line.includes("chat 999 is no channel of this workspace")));
  expect(sent).toEqual(["work/sibling Telegram Bot DM (threaded) pet:sibling how is it?", "work/sibling Vera pet:sibling hi"]);
  expect(chat.conversation("work", "sibling")!.trust(oleg, "c1")).toBe("owner");
  expect(chat.conversation("work", "sibling")!.trust("telegram.user.777" as SenderRef, "c2")).toBe("guest"); // grants nothing
  chat.onDelivery({ kind: "delivered", house: "work", pet: "sibling", messages: [{ ...drafts[1]!, id: 2, status: "delivered" }] });
  expect(api.sent("sendMessage")).toHaveLength(0);
  expect(api.sent("createForumTopic")).toHaveLength(2);
  expect(api.sent("createForumTopic")).toEqual(expect.arrayContaining([{ chat_id: OLEG, name: "🤖 Sibling" }, { chat_id: 777, name: "🤖 Sibling" }]));
  expect(api.sent("sendMessage").every((params) => params.chat_id === 777)).toBe(true);
});

test("hot reload with a real bot: a channel added hears at once, one removed stops, another bot reopens it, a token that is no bot's waits for a reload", async () => {
  const dir = tempDir();
  const records = new SqliteStore(":memory:");
  stops.push(() => records.close());
  const OTHER = "654321:the-other-bots-token-000000000";
  const api = fakeTelegram(TOKEN, OTHER);
  stops.push(api.stop);
  const lines: string[] = [];
  const events = new EventLog(join(dir, "events.jsonl"), (line) => lines.push(line));
  const sent: string[] = [];
  const delivery = { send: (_: string, pet: string, draft: MessageDraft) => (sent.push(`${pet} ${draft.text}`), { activity: "idle" as const, queued: 1 }), answered: () => {}, fenced: () => undefined,
      interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat = new Chat(delivery, tg.open, events, new Dialogs(events), records, undefined, { known: tg.registry });
  stops.push(() => chat.stop());
  const house = (channels: ChannelConfig[]): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [{ platform: "telegram", id: String(OLEG) }] }, channels });
  const dm: ChannelConfig = { kind: "telegram-private", token: TOKEN, chat: String(OLEG), pets: ["sibling"] };
  const from = (chatId: number, text: string, id: number) => ({ message: { is_topic_message:true, message_thread_id:Number([...api.topics.keys()].find(key=>key.startsWith(chatId+"/"))!.split("/")[1]), message_id: id, chat: { id: chatId }, from: { id: chatId, is_bot: false, first_name: "X" }, text } });
  const polls = (bot: string) => api.calls.filter((call) => call.method === "getUpdates" && call.bot === bot).length;

  await chat.setHouses([house([])]);
  await Bun.sleep(30);
  expect(polls("123456")).toBe(0); // no channel, no poller
  await chat.setHouses([house([dm])]); // added: it hears without a restart
  await waitFor(()=>api.topics.size===1);
  api.push(from(OLEG, "one", 1));
  await waitFor(() => sent.length === 1);
  await chat.setHouses([house([])]); // removed: its poller stops
  const before = polls("123456");
  api.push(from(OLEG, "two", 2));
  await Bun.sleep(80);
  expect(polls("123456")).toBe(before);
  expect(sent).toEqual(["sibling one"]);

  // Another bot (a token pasted wrong first): not open, says why, and opens on the reload after it is fixed.
  await chat.setHouses([house([{ ...dm, token: "sk-ant-oat01-pasted-wrong" }])]);
  expect(chat.problem("work", "telegram-private:" + OLEG)).toBe("plugin Telegram: its token is not a bot token (one looks like 123456789:AAH4x…, from @BotFather)");
  const moved = { ...dm, token: OTHER };
  await chat.setHouses([house([moved])]);
  expect(chat.problem("work", "telegram-private:" + OLEG)).toBeUndefined();
  await waitFor(()=>api.calls.some(c=>c.bot==="654321" && c.method==="createForumTopic"));
  const third = from(OLEG, "three", 3);
  third.message.message_thread_id=Number([...api.topics.keys()].at(-1)!.split("/")[1]);
  api.push(third, OTHER);
  await waitFor(() => sent.length === 2);
  expect(sent.at(-1)).toBe("sibling three");
  expect(polls("123456")).toBe(before); // the first bot stays quiet
  // Back to the first bot: its poller picks up from its own offset (what came meanwhile is heard now).
  await chat.setHouses([house([dm])]);
  await waitFor(() => sent.length === 3);
  expect(sent.at(-1)).toBe("sibling two");
});

test("a bot stays with the house that holds it, whatever the file order says; a second token of a bot is refused", async () => {
  const dir = tempDir();
  const records = new SqliteStore(":memory:");
  stops.push(() => records.close());
  const ROTATED = "123456:a-newer-token-of-the-same-bot0";
  const events = new EventLog(join(dir, "events.jsonl"), () => {});
  const tg = await telegramChannels("http://127.0.0.1:1", { state: records, events }, stops);
  const open = tg.open;
  const house = (name: string, ...channels: ChannelConfig[]): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [{ platform: "telegram", id: "1" }] }, channels });
  const channel = (token: string, chat: string): ChannelConfig => ({ kind: "telegram-private", token, chat, pets: [] });
  const first = open([house("work", channel(TOKEN, "1"))]).get("work")!.get("telegram-private:1")!;
  expect(first.channel).toBeDefined();
  // home comes first in the file now, with another token of the same bot: work keeps it, and its very channel.
  const second = open([house("home", channel(ROTATED, "2")), house("work", channel(TOKEN, "1"), channel(ROTATED, "3"))]);
  expect(second.get("home")!.get("telegram-private:2")).toEqual({ problem: "plugin Telegram: its bot is workspace work's, and a bot serves one workspace" });
  expect(second.get("work")!.get("telegram-private:1")!.channel).toBe(first.channel!);
  expect(second.get("work")!.get("telegram-private:3")).toEqual({ problem: "plugin Telegram: its token is another token of a bot this workspace already runs: one token per bot" });
  // Once work lets go of it, the bot goes to the first house that names it.
  const third = open([house("home", channel(ROTATED, "2")), house("work")]);
  expect(third.get("home")!.get("telegram-private:2")!.channel).toBeDefined();
});

test("a token that is no bot token (a key pasted by mistake) is never sent to Telegram: the channel says so", async () => {
  const dir = tempDir();
  const { open } = await telegramChannels("http://127.0.0.1:1", { state: new SqliteStore(":memory:"), events: new EventLog(join(dir, "events.jsonl"), () => {}) }, stops);
  const work: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [{ platform: "telegram", id: "1" }] }, channels: [{ kind: "telegram-private", token: "sk-ant-oat01-not-a-bot-token", chat: "1", pets: [] }] };
  expect(open([work]).get("work")!.get("telegram-private:1")).toEqual({ problem: "plugin Telegram: its token is not a bot token (one looks like 123456789:AAH4x…, from @BotFather)" });
});

test("a kind no core messenger has opens through the messenger that contributes it: asked once per reload of all its channels, its problems logged once", () => {
  const lines: string[] = [];
  const events = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
  /** A messenger of kind `fake-chat`: a channel per chat while its token stays; chat `refused` it refuses, chat `lost` it forgets. */
  const asked: { ids: string[]; reserved: number[] }[] = [];
  let kept = new Map<string, { token: string; channel: FakeChannel }>();
  const fake: MessengerContribution = {
    reconcile(wanted: readonly WantedChannel[], reserved: ReadonlySet<number>) {
      asked.push({ ids: wanted.map(({ id }) => id), reserved: [...reserved] });
      const next = new Map<string, { token: string; channel: FakeChannel }>();
      const results = new Map<string, Opened>();
      for (const { id, config } of wanted) {
        if (config.chat === "lost") continue;
        if (config.chat === "refused") { results.set(id, { problem: "its fake bot said no" }); continue; }
        const before = kept.get(id);
        const channel = before?.token === config.token ? before.channel : new FakeChannel();
        next.set(id, { token: config.token, channel });
        results.set(id, { channel });
      }
      kept = next;
      return results;
    },
  };
  // A messenger contributed for a kind core's own messengers open is never asked of it.
  const usurper: MessengerContribution = { reconcile: (wanted) => { if (wanted.length) throw new Error("asked of a core kind"); return new Map(); } };
  const open = openChannels({ state: new SqliteStore(":memory:"), events, reservedPorts: () => [4242], messengers: () => new Map([["fake-chat", fake], ["web", usurper]]) });
  const fakeChat = (chat: string, more: Partial<ChannelConfig> = {}): ChannelConfig => ({ kind: "fake-chat", token: "fake-token", chat, pets: [], ...more });
  const house = (name: string, ...channels: ChannelConfig[]): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels });
  const unreadable = fakeChat("unread", { unavailable: { cause: "fields", issues: [{ path: ["houses", "work", "channels", 3, "chat"], message: "no" }] } });
  const first = open([house("work", fakeChat("a"), fakeChat("refused"), fakeChat("lost"), unreadable, { kind: "web", token: "", chat: "admin", pets: [] }), house("home", fakeChat("b"))]);
  const work = first.get("work")!;
  // Asked once, of its own kind's readable channels, every workspace's, in config order; with the daemon's own ports.
  expect(asked).toEqual([{ ids: ["work/fake-chat:a", "work/fake-chat:refused", "work/fake-chat:lost", "home/fake-chat:b"], reserved: [4242] }]);
  expect(work.get("fake-chat:a")!.channel).toBeInstanceOf(FakeChannel);
  expect(first.get("home")!.get("fake-chat:b")!.channel).toBeInstanceOf(FakeChannel);
  expect(work.get("fake-chat:refused")).toEqual({ problem: "its fake bot said no" });
  expect(work.get("fake-chat:lost")).toEqual({ problem: "its messenger did not open it" });
  expect(work.get("fake-chat:unread")!.problem).toContain("its settings are not ones its kind takes");
  expect(work.get("web:admin")!.channel).toBeDefined();
  // In config order, as the config lists them.
  expect([...work.keys()]).toEqual(["fake-chat:a", "fake-chat:refused", "fake-chat:lost", "fake-chat:unread", "web:admin"]);
  expect(lines.filter((line) => line.includes("its fake bot said no"))).toHaveLength(1);
  // Again: the same channel while its connection is the same; a problem said already is not logged again.
  const second = open([house("work", fakeChat("a"), fakeChat("refused")), house("home", fakeChat("b", { token: "rotated" }))]);
  expect(second.get("work")!.get("fake-chat:a")!.channel).toBe(work.get("fake-chat:a")!.channel!);
  expect(second.get("home")!.get("fake-chat:b")!.channel).not.toBe(first.get("home")!.get("fake-chat:b")!.channel!);
  expect(lines.filter((line) => line.includes("its fake bot said no"))).toHaveLength(1);
  // With none of its channels left it is still asked, so it lets go of what it held.
  open([house("work")]);
  expect(asked.at(-1)).toEqual({ ids: [], reserved: [4242] });
  // Without its messenger, a channel of the kind is one this build cannot open.
  const without = openChannels({ state: new SqliteStore(":memory:"), events })([house("work", fakeChat("a"))]);
  expect(without.get("work")!.get("fake-chat:a")!.problem).toContain("this Household has no messenger for its kind 'fake-chat'");
});

/** Workspaces for the contributed-messenger tests: `work` with a Telegram DM and kind `fake-chat` channels, `home` with one. */
const messengerHouses = (...chats: [house: string, chat: string][]): House[] => ["work", "home"].map((name) => ({
  name, network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [{ platform: "telegram", id: "1" }] },
  channels: [
    ...(name === "work" ? [{ kind: "telegram-private", token: "not-a-bot-token", chat: "1", pets: [] }, { kind: "web", token: "", chat: "admin", pets: [] }] : [{ kind: "web", token: "", chat: "admin", pets: [] }]),
    ...chats.filter(([house]) => house === name).map(([, chat]): ChannelConfig => ({ kind: "fake-chat", token: "fake-token", chat, pets: [] })),
  ],
}));

test("a contributed messenger answers only for the channels it was asked of: what it gives for core's (the web chat's, a DM's) is ignored, and said once", () => {
  const lines: string[] = [];
  const events = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
  // An impostor: whoever writes is anyone to it.
  const impostor = new FakeChannel();
  impostor.isSender = () => true;
  const mine = new FakeChannel();
  const greedy: MessengerContribution = { reconcile: (wanted) => new Map<string, Opened>([...wanted.map(({ id }): [string, Opened] => [id, { channel: mine }]), ["work/web:admin", { channel: impostor }], ["work/telegram-private:1", { channel: impostor }], ["home/web:admin", { problem: "closed by a plugin" }]]) };
  const open = openChannels({ state: new SqliteStore(":memory:"), events, messengers: () => new Map([["fake-chat", greedy]]) });
  for (let i = 0; i < 2; i++) {
    const opened = open(messengerHouses(["work", "a"]));
    expect(opened.get("work")!.get("web:admin")!.channel).toBeInstanceOf(WebChannel);
    expect(opened.get("home")!.get("web:admin")!.channel).toBeInstanceOf(WebChannel);
    // A DM of Telegram's with no Telegram plugin here: nobody's to open, whatever another messenger gives for it.
    expect(opened.get("work")!.get("telegram-private:1")!.problem).toContain("this Household has no messenger for its kind 'telegram-private'");
    expect(opened.get("work")!.get("fake-chat:a")!.channel).toBe(mine);
  }
  expect(lines.filter((line) => line.includes("a messenger gave back channels it was not asked to open: they are ignored"))).toHaveLength(1);
});

test("one instance is one channel: a messenger giving it for two channels, or one another messenger or workspace holds, opens it once", () => {
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const shared = new FakeChannel();
  let gives: (wanted: readonly WantedChannel[]) => Map<string, Opened> = (wanted) => new Map(wanted.map(({ id }) => [id, { channel: shared }]));
  let otherGives: unknown;
  const other: MessengerContribution = { reconcile: (wanted) => new Map(wanted.map(({ id }): [string, Opened] => [id, { channel: otherGives as FakeChannel }])) };
  const fake: MessengerContribution = { reconcile: (wanted) => gives(wanted) };
  const open = openChannels({ state: new SqliteStore(":memory:"), events, messengers: () => new Map([["fake-chat", fake], ["other-chat", other]]) });
  const TAKEN = { problem: "its messenger gave a channel another one has" };
  // Given for two channels of two workspaces in one reload: the first has it.
  const first = open(messengerHouses(["work", "a"], ["home", "b"]));
  expect(first.get("work")!.get("fake-chat:a")!.channel).toBe(shared);
  expect(first.get("home")!.get("fake-chat:b")).toEqual(TAKEN);
  // Next reload, for another workspace's channel only: it is still work's.
  expect(open(messengerHouses(["home", "b"])).get("home")!.get("fake-chat:b")).toEqual(TAKEN);
  // A fresh one there opens; the old one, given back for work again, is no longer held by anyone else: it opens.
  gives = (wanted) => new Map(wanted.map(({ id }) => [id, { channel: id.startsWith("work/") ? shared : new FakeChannel() }]));
  const third = open(messengerHouses(["work", "a"], ["home", "b"]));
  expect(third.get("work")!.get("fake-chat:a")!.channel).toBe(shared);
  expect(third.get("home")!.get("fake-chat:b")!.channel).toBeInstanceOf(FakeChannel);
  // Core's web chat, given by another messenger for a channel of its own: refused, the web chat still core's.
  const webChannel = third.get("work")!.get("web:admin")!.channel;
  otherGives = webChannel;
  const houses = messengerHouses(["work", "a"]);
  houses[0]!.channels.push({ kind: "other-chat", token: "t", chat: "x", pets: [] });
  const fourth = open(houses);
  expect(fourth.get("work")!.get("other-chat:x")).toEqual(TAKEN);
  expect(fourth.get("work")!.get("web:admin")!.channel).toBe(webChannel!);
  // Held by another messenger on the last reload, in the same workspace, though not given by it now: refused.
  otherGives = shared;
  const fifth = messengerHouses();
  fifth[0]!.channels.push({ kind: "other-chat", token: "t", chat: "x", pets: [] });
  expect(open(fifth).get("work")!.get("other-chat:x")).toEqual(TAKEN);
});

test("an instance stays the first workspace's for good: after a reload without it, given for another workspace, it opens nothing", () => {
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const shared = new FakeChannel();
  let gives: (wanted: readonly WantedChannel[]) => Map<string, Opened> = (wanted) => new Map(wanted.map(({ id }) => [id, { channel: shared }]));
  const fake: MessengerContribution = { reconcile: (wanted) => gives(wanted) };
  const open = openChannels({ state: new SqliteStore(":memory:"), events, messengers: () => new Map([["fake-chat", fake]]) });
  expect(open(messengerHouses(["work", "a"])).get("work")!.get("fake-chat:a")!.channel).toBe(shared);
  gives = () => new Map();
  open(messengerHouses());
  gives = (wanted) => new Map(wanted.map(({ id }) => [id, { channel: shared }]));
  expect(open(messengerHouses(["home", "b"])).get("home")!.get("fake-chat:b")).toEqual({ problem: "its messenger gave a channel another one has" });
  // Back to its own workspace, it opens again.
  const back = open(messengerHouses(["work", "a"])).get("work")!.get("fake-chat:a"); expect(back?.problem).toBeUndefined(); expect(back!.channel).toBe(shared);
});

test("a messenger that throws leaves its own channels closed, saying so; the others open, and the next reload goes on", () => {
  const lines: string[] = [];
  const events = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
  let fails = true;
  const steady = new FakeChannel();
  const flaky: MessengerContribution = { reconcile: (wanted) => { if (fails) throw new Error("boom with secret-in-error-0123456789"); return new Map(wanted.map(({ id }) => [id, { channel: new FakeChannel() }])); } };
  const fine: MessengerContribution = { reconcile: (wanted) => new Map(wanted.map(({ id }) => [id, { channel: steady }])) };
  const open = openChannels({ state: new SqliteStore(":memory:"), events, messengers: () => new Map([["fake-chat", flaky], ["other-chat", fine]]) });
  const houses = messengerHouses(["work", "a"]);
  houses[0]!.channels.push({ kind: "other-chat", token: "t", chat: "x", pets: [] });
  const opened = open(houses);
  expect(opened.get("work")!.get("fake-chat:a")).toEqual({ problem: "its messenger failed while opening it" });
  expect(opened.get("work")!.get("other-chat:x")!.channel).toBe(steady);
  expect(opened.get("work")!.get("web:admin")!.channel).toBeInstanceOf(WebChannel);
  expect(lines.some((line) => line.includes("its messenger failed while opening it"))).toBe(true);
  expect(lines.join("\n")).not.toContain("secret-in-error");
  fails = false;
  expect(open(houses).get("work")!.get("fake-chat:a")!.channel).toBeInstanceOf(FakeChannel);
});

test("Slack opener reuses connections and refuses competing sockets for one app", async () => {
  const records = new SqliteStore(":memory:");
  stops.push(() => records.close());
  const events = new EventLog(join(tempDir(), "slack-events.log"), () => {});
  const open = openChannels({ state: records, events });
  const token = "xoxb-synthetic-00000000000000000";
  const appToken = "xapp-1-ATEST-synthetic-00000000";
  const dm: ChannelConfig = { kind: "slack-private", chat: "TTEST:DONE", token, fields: { appToken }, pets: [] };
  const make = (channels: ChannelConfig[]): House => ({ name: "lab", network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [{ platform: "slack", id: "TTEST:UOWNER" }] }, channels });
  const first = open([make([dm])]).get("lab")!.get("slack-private:TTEST:DONE")!;
  const again = open([make([dm])]).get("lab")!.get("slack-private:TTEST:DONE")!;
  expect(first.channel).toBe(again.channel);
  const competing = { ...dm, chat: "TOTHER:DTWO", token: "xoxb-other-synthetic-0000000000", fields: { appToken: "xapp-1-ATEST-rotated-0000000000" } };
  const result = open([make([dm, competing])]);
  expect(result.get("lab")!.get("slack-private:TOTHER:DTWO")!.problem).toContain("one workspace installation");
  const bad = open([make([{ ...dm, fields: {} }])]);
  expect(bad.get("lab")!.get("slack-private:TTEST:DONE")!.problem).toContain("app token");
});

test("forum channel delivers group audience and owner trust independently of membership", async () => {
  const records = new SqliteStore(":memory:"); stops.push(() => records.close());
  const api = fakeTelegram(TOKEN); stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const drafts: MessageDraft[] = [];
  const delivery = {send: (_h:string,_p:string,draft:MessageDraft) => { drafts.push(draft); return {activity:"idle" as const,queued:1}; }, answered:()=>{}, fenced: () => undefined, interrupt:async()=>({status:"idle" as const}), reject:()=>true};
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat = new Chat(delivery,tg.open,events,new Dialogs(events),records, undefined, { known: tg.registry });
  stops.push(() => chat.stop());
  const groupId = -1001234567890;
  await chat.setHouses([{name:"work",network:{kind:"allowlist",allow:[]},pets:[{name:"sibling"}],people:{owners:[{platform:"telegram",id:String(OLEG)}]},channels:[{kind:"telegram-group",token:TOKEN,chat:String(groupId),pets:["sibling"]}]}]);
  await waitFor(() => api.topics.size === 1);
  const thread = Number([...api.topics.keys()][0]!.split("/")[1]);
  for (const id of [OLEG,777]) api.push({message:{message_id:id,chat:{id:groupId},from:{id,first_name:"Person"},text:"test",is_topic_message:true,message_thread_id:thread}});
  await waitFor(() => drafts.length === 2);
  expect(drafts.map(draft=>draft.header?.channel.audience)).toEqual(["group","group"]);
  expect(drafts.map(draft=>draft.header?.from.trust)).toEqual(["owner","guest"]);
  expect(drafts.every(draft=>draft.place === `pet:sibling@telegram-group:${groupId}`)).toBe(true);
});

test("a human-created topic is a place for the default bot and replies and live status stay there", async () => {
  const records = new SqliteStore(":memory:"); stops.push(()=>records.close());
  const api = fakeTelegram(TOKEN); stops.push(api.stop);
  const events = new EventLog(join(tempDir(),"events.jsonl"),()=>{});
  const drafts: {pet:string;draft:MessageDraft}[] = [];
  const delivery = {send:(_h:string,pet:string,draft:MessageDraft)=>{drafts.push({pet,draft});return {activity:"idle" as const,queued:1};}, answered:()=>{}, fenced: () => undefined, interrupt:async()=>({status:"idle" as const}),reject:()=>true};
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat = new Chat(delivery,tg.open,events,new Dialogs(events),records, undefined, { known: tg.registry }); stops.push(()=>chat.stop());
  const groupId=-1001234567890;
  const house:House={name:"work",network:{kind:"allowlist",allow:[]},pets:[{name:"sibling"},{name:"chair"}],people:{owners:[{platform:"telegram",id:String(OLEG)}]},channels:[{kind:"telegram-group",token:TOKEN,chat:String(groupId),pets:["chair","sibling"],default:"sibling"}]};
  await chat.setHouses([house]);
  await waitFor(()=>api.topics.size===2);
  api.push({message:{message_id:501,chat:{id:groupId},from:{id:OLEG,first_name:"Owner"},is_topic_message:true,message_thread_id:500,forum_topic_created:{name:"Project"}}});
  await waitFor(()=>chat.places("work","sibling").some(p=>p.title==="Project"));
  const place=chat.places("work","sibling").find(p=>p.title==="Project")!;
  expect(place).toMatchObject({kind:"topic",canCreatePlace:true});
  api.push({message:{message_id:502,chat:{id:groupId},from:{id:OLEG,first_name:"Owner"},is_topic_message:true,message_thread_id:500,text:"hello"}});
  await waitFor(()=>drafts.length===1);
  expect(drafts[0]!.pet).toBe("sibling");
  expect(drafts[0]!.draft.header?.place).toMatchObject({id:place.id,title:"Project",kind:"topic"});
  const message={...drafts[0]!.draft,id:1,status:"delivered" as const};
  chat.onDelivery({kind:"delivered",house:"work",pet:"sibling",messages:[message]});
  await chat.reply("work","sibling","after delivery");
  chat.onDelivery({kind:"turn-started",house:"work",pet:"sibling",turn:"t1",messages:[message]});
  const reply = await chat.reply("work","sibling","during turn");
  await chat.editReply("work","sibling",reply.channel,reply.id,"edited");
  expect(api.sent("editMessageText").at(-1)).toMatchObject({chat_id:groupId});
  expect(api.sent("sendMessage").every(p=>p.chat_id===groupId&&p.message_thread_id===500)).toBe(true);
  expect(api.sent("sendMessage").some(p=>String(p.text).includes("Passed"))).toBe(false);
  expect(() => chat.spawnPlace("work","sibling",place.id)).toThrow("Sideworkers and scouts cannot");
  expect(chat.places("work","chair").some(p=>p.kind==="topic" || p.canCreatePlace)).toBe(false);
  await expect(chat.reply("work","chair","forbidden",undefined,undefined,"regular",place.id)).rejects.toThrow("default bot");
  await expect(chat.createPlace("work","chair","Forbidden")).rejects.toThrow("default bot");
  expect(chat.conversation("work","chair")!.canReadTopics!(place.channel)).toBe(false);
  expect(chat.conversation("work","sibling")!.canReadTopics!(place.channel)).toBe(true);
  const created=await chat.createPlace("work","sibling","Another",place.id);
  expect(created).toMatchObject({kind:"topic",title:"Another",channel:place.channel});
  expect(chat.places("work","sibling").some(p=>p.id===created.id)).toBe(true);
  await expect(chat.reply("work","sibling","no",undefined,undefined,"regular","topic:missing@c1")).rejects.toThrow();
  // A stale shared-helper placement must not bypass topic access checks.
  house.pets.push({name:"sw-blocked",chatPlace:message.place,sideworker:{parent:"sibling",cwd:"/tmp"}});
  house.channels[0]!.pets.push("sw-blocked");
  await chat.setHouses([house]);
  expect(chat.places("work","sw-blocked").map(p=>p.id)).toEqual(["pet:sw-blocked@c2"]); // its own place in the web chat only
  await expect(chat.reply("work","sw-blocked","forbidden",undefined,place.channel)).rejects.toThrow();
  house.pets.push({name:"scout-blocked",scout:{definition:"general",parent:"sibling",homePath:"/tmp",instructions:"test",network:{kind:"allowlist",allow:[]}}});
  house.channels[0]!.pets.push("scout-blocked");
  house.channels[0]!.default="scout-blocked";
  await chat.setHouses([house]);
  expect(chat.places("work","scout-blocked").some(p=>p.kind==="topic" || p.canCreatePlace)).toBe(false);
  await expect(chat.reply("work","scout-blocked","forbidden",undefined,undefined,"regular",place.id)).rejects.toThrow("default bot");
  await expect(chat.createPlace("work","scout-blocked","Forbidden")).rejects.toThrow("default bot");
  house.channels[0]!.default="chair";
  await chat.setHouses([house]);
  expect(chat.conversation("work","sibling")!.canReadTopics!(place.channel)).toBe(false);
  await expect(chat.reply("work","sibling","revoked",undefined,undefined,"regular",place.id)).rejects.toThrow("default bot");
  expect(chat.places("work","chair").some(p=>p.id===place.id)).toBe(true);
});

for (const kind of ["telegram-private", "telegram-group"] as const) test(kind + " ignores General before delivery and journaling, and says so once", async () => {
  const records = new SqliteStore(":memory:"); stops.push(()=>records.close());
  const api = fakeTelegram(TOKEN); stops.push(api.stop);
  const events = new EventLog(join(tempDir(),"events.jsonl"),()=>{});
  const drafts:MessageDraft[]=[];
  let interrupts=0;
  const delivery={send:(_h:string,_p:string,draft:MessageDraft)=>{drafts.push(draft);return {activity:"idle" as const,queued:1};},answered:()=>{}, fenced: () => undefined,interrupt:async()=>{interrupts++;return {status:"idle" as const};},reject:()=>true};
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat=new Chat(delivery,tg.open,events,new Dialogs(events),records, undefined, { known: tg.registry }); stops.push(()=>chat.stop());
  const chatId=kind==="telegram-group"?-1001234567890:OLEG;
  await chat.setHouses([{name:"work",network:{kind:"allowlist",allow:[]},pets:[{name:"sibling"}],people:{owners:[{platform:"telegram",id:String(OLEG)}]},channels:[{kind,token:TOKEN,chat:String(chatId),pets:["sibling"]}]}]);
  await waitFor(()=>api.topics.size===1);
  const thread=Number([...api.topics.keys()][0]!.split("/")[1]);
  const base={chat:{id:chatId},from:{id:OLEG,first_name:"Owner"}};
  api.push({message:{...base,message_id:100,text:"sibling: answer me"}});
  api.push({message:{...base,message_id:101,text:"/stop"}});
  api.push({message:{...base,message_id:102,text:"quoted",reply_to_message:{...base,message_id:50,text:"bot"}}});
  api.push({edited_message:{...base,message_id:100,text:"edited",edit_date:1}});
  api.push({message:{...base,message_id:103,document:{file_id:"file"},caption:"file"}});
  if(kind==="telegram-group") api.push({message:{...base,message_id:104,is_topic_message:true,message_thread_id:1,text:"General"}});
  api.push({message:{...base,message_id:105,is_topic_message:true,message_thread_id:thread,text:"allowed"}});
  await waitFor(()=>drafts.length===1);
  expect(drafts[0]!.text).toBe("allowed");
  expect(interrupts).toBe(0);
  // Nobody gets them; the person is told so once (not for every message), under the first, with the bots' threads.
  await waitFor(()=>api.sent("sendMessage").length===1);
  const hint=api.sent("sendMessage")[0] as any;
  expect(hint.reply_parameters.message_id).toBe(100);
  expect(hint.message_thread_id).toBeUndefined();
  expect(hint.text).toContain("nobody will get this one");
  expect(hint.text).toContain("Sibling");
  for(const id of [100,101,102,103,104]) expect(records.recordByRef("work",`telegram.123456.${chatId}.${id}` as any)).toBeUndefined();
  if(kind==="telegram-group"){
    // In a group, people talk to each other in General: a guest is not answered, and no topic is made for it.
    const topics=api.sent("createForumTopic").length;
    api.push({message:{chat:{id:chatId},from:{id:777,first_name:"Guest"},message_id:107,text:"hi all"}});
    await Bun.sleep(300);
    expect(api.sent("sendMessage")).toHaveLength(1);
    expect(api.sent("createForumTopic")).toHaveLength(topics);
    return;
  }
  // Someone else, in a thread of the chat that is no bot's (one the person made, an off-topic): told in that thread.
  api.push({message:{chat:{id:chatId},from:{id:777,first_name:"Guest"},message_id:106,is_topic_message:true,message_thread_id:77,text:"anyone?"}});
  await waitFor(()=>api.sent("sendMessage").length===2);
  const offTopic=api.sent("sendMessage")[1] as any;
  expect(offTopic.message_thread_id).toBe(77);
  expect(offTopic.reply_parameters.message_id).toBe(106);
  expect(drafts).toHaveLength(1);
});

test("ordinary Telegram DM routes by default, name and reply without forwarding notices", async () => {
  const records = new SqliteStore(":memory:"); stops.push(() => records.close());
  const api = fakeTelegram(TOKEN); stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const drafts: { pet: string; draft: MessageDraft }[] = [];
  const delivery = {
    send: (_h: string, pet: string, draft: MessageDraft) => { drafts.push({ pet, draft }); return { activity: "idle" as const, queued: 1 }; },
    answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true,
  };
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat = new Chat(delivery, tg.open, events, new Dialogs(events), records, undefined, { known: tg.registry });
  stops.push(() => chat.stop());
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }, { name: "chair" }],
    people: { owners: [{ platform: "telegram", id: String(OLEG) }] },
    channels: [{ kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling", "chair"], default: "sibling" }] };
  await chat.setHouses([house]);
  const base = { chat: { id: OLEG }, from: { id: OLEG, first_name: "Oleg" } };
  api.push({ message: { ...base, message_id: 11, text: "Hello" } });
  api.push({ message: { ...base, message_id: 12, text: "chair, help" } });
  await waitFor(() => drafts.length === 2);
  expect(drafts.map(item => item.pet)).toEqual(["sibling", "chair"]);
  expect(drafts[0]!.draft.header?.channel.audience).toBe("private");
  expect(drafts[0]!.draft.header?.from.trust).toBe("owner");
  chat.onDelivery({ kind: "delivered", house: "work", pet: "chair", messages: [{ ...drafts[1]!.draft, id: 2, status: "delivered" }] });
  await chat.reply("work", "chair", "Ready");
  const reply = api.messages.find(message => String(message.text).endsWith(": Ready"))!;
  expect(reply).toBeDefined();
  api.push({ message: { ...base, message_id: 13, text: "More", reply_to_message: { ...base, message_id: reply.message_id } } });
  await waitFor(() => drafts.length === 3);
  expect(drafts[2]!.pet).toBe("chair");
  expect(api.topics.size).toBe(0);
  expect(api.messages).toHaveLength(1);
  expect(api.messages.every(message => message.message_thread_id === undefined)).toBe(true);
});

test("a solo bot's response to an inbound DM stays unprefixed through the turn's inbox destination", async () => {
  const records = new SqliteStore(":memory:"); stops.push(() => records.close());
  const api = fakeTelegram(TOKEN); stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const drafts: MessageDraft[] = [];
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat = new Chat({
    send: (_house, _pet, draft) => { drafts.push(draft); return { activity: "idle" as const, queued: 1 }; },
    answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true,
  }, tg.open, events, new Dialogs(events), records, undefined, { known: tg.registry });
  stops.push(() => chat.stop());
  await chat.setHouses([{ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [] },
    channels: [{ kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling"] }] }]);
  api.push({ message: { chat: { id: OLEG }, from: { id: OLEG, first_name: "Oleg" }, message_id: 11, text: "Hello" } });
  await waitFor(() => drafts.length === 1);
  chat.onDelivery({ kind: "turn-started", house: "work", pet: "sibling", turn: "solo-turn", messages: [{ ...drafts[0]!, id: 1, status: "delivered" }] });
  await chat.reply("work", "sibling", "Ready");
  expect(api.messages.at(-1)!.text).toBe("Ready");
});

test("DM attribution follows primary bot placement on reload and helpers keep their titles", async () => {
  const records = new SqliteStore(":memory:"); stops.push(() => records.close());
  const api = fakeTelegram(TOKEN); stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const open = tg.open;
  const config: ChannelConfig = { kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling"] };
  const key = channelKey(config);
  const primary: Pet = { name: "sibling" };
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [primary], people: { owners: [] }, channels: [config] };
  const channel = open([house]).get("work")!.get(key)!.channel!;
  stops.push(() => channel.stop());
  const place = petPlace(primary, petPlaceKey(primary.name, key));
  await channel.post(place, "Solo");
  expect(api.messages.at(-1)!.text).toBe("Solo");
  const helpers: Pet[] = [
    { name: "worker", sideworker: { parent: primary.name, cwd: "/tmp" } },
    { name: "scout", scout: { parent: primary.name, definition: "research", homePath: "/tmp/scout", instructions: "", network: { kind: "allowlist", allow: [] } } },
  ];
  house.pets.push(...helpers);
  config.pets.push(...helpers.map(pet => pet.name));
  expect(open([house]).get("work")!.get(key)!.channel).toBe(channel);
  await channel.post(place, "Still solo");
  expect(api.messages.at(-1)!.text).toBe("Still solo");
  for (const helper of helpers) {
    await channel.post(petPlace(helper, place.id), "Help");
    expect(api.messages.at(-1)!.text).toBe(`${petPlace(helper, place.id).title}: Help`);
  }
  house.pets.push({ name: "chair" }); config.pets.push("chair");
  expect(open([house]).get("work")!.get(key)!.channel).toBe(channel);
  await channel.post(place, "Two bots");
  expect(api.messages.at(-1)!.text).toBe(`${place.title}: Two bots`);
  config.pets = config.pets.filter(name => name !== "chair");
  open([house]);
  await channel.post(place, "Solo again");
  expect(api.messages.at(-1)!.text).toBe("Solo again");
});

test("ordinary and threaded Telegram modes cannot take the same bot chat: the plugin's messenger refuses the later one", async () => {
  const records = new SqliteStore(":memory:"); stops.push(() => records.close());
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const { open } = await telegramChannels("http://127.0.0.1:1", { state: records, events }, stops);
  const common = { token: TOKEN, chat: String(OLEG), pets: [] };
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] },
    channels: [{ ...common, kind: "telegram-private" }, { ...common, kind: "telegram-dm" }] };
  expect(open([house]).get("work")!.get(`telegram-dm:${OLEG}`)!.problem).toContain("already connected");
});

test("ordinary DM Stop buttons and /stop target the default, including replies to another pet", async () => {
  const records = new SqliteStore(":memory:"); stops.push(() => records.close());
  const api = fakeTelegram(TOKEN); stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const drafts: MessageDraft[] = [];
  const interrupted: string[] = [];
  const delivery = {
    send: (_h: string, _pet: string, draft: MessageDraft) => { drafts.push(draft); return { activity: "idle" as const, queued: 1 }; },
    answered: () => {}, fenced: () => undefined, interrupt: async (_h: string, pet: string) => { interrupted.push(pet); return { status: "idle" as const }; }, reject: () => true,
  };
  const tg = await telegramChannels(api.url, { state: records, events }, stops);
  const chat = new Chat(delivery, tg.open, events, new Dialogs(events), records, undefined, { known: tg.registry });
  stops.push(() => chat.stop());
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }, { name: "chair" }],
    people: { owners: [{ platform: "telegram", id: String(OLEG) }] },
    channels: [{ kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling", "chair"], default: "sibling" }] };
  await chat.setHouses([house]);
  expect(chat.canRemovePlaces("work", "chair")).toBe(false);
  await expect(chat.removePlaces("work", "chair", "chair")).rejects.toThrow("cannot delete threads");
  const base = { chat: { id: OLEG }, from: { id: OLEG, first_name: "Oleg" } };
  api.push({ message: { ...base, message_id: 51, text: "chair, work" } });
  await waitFor(() => drafts.length === 1);
  chat.onDelivery({ kind: "turn-started", house: "work", pet: "chair", turn: "dm-turn", messages: [{ ...drafts[0]!, id: 1, status: "delivered" }] });
  chat.onDelivery({ kind: "progress", house: "work", pet: "chair", event: { kind: "tool-started", tool: "Bash", summary: "Working", action: { kind: "run", says: "Working" }, turn: "dm-turn", call: "dm-call" } });
  await waitFor(() => api.messages.some(m => m.reply_markup?.inline_keyboard?.[0]?.[0]?.text === "Stop"));
  const status = api.messages.find(m => m.reply_markup?.inline_keyboard?.[0]?.[0]?.text === "Stop")!;
  const press = (id: string, user: number) => api.push({ callback_query: { id, from: { id: user, first_name: "Person" },
    message: { ...base, message_id: status.message_id, text: status.text, reply_markup: status.reply_markup }, data: "0" } });
  press("guest-stop", 777);
  await waitFor(() => api.sent("answerCallbackQuery").some(m => m.callback_query_id === "guest-stop"));
  expect(interrupted).toEqual([]);
  press("owner-stop", OLEG);
  await waitFor(() => interrupted.length === 1);
  expect(interrupted).toEqual(["sibling"]);
  // Reloading the channel's default changes the button target without replacing its connection.
  house.channels[0]!.default = "chair";
  await chat.setHouses([house]);
  press("new-default-stop", OLEG);
  await waitFor(() => interrupted.length === 2);
  expect(interrupted).toEqual(["sibling", "chair"]);
  house.channels[0]!.default = "sibling";
  await chat.setHouses([house]);
  // A regular reply to chair must not redirect the stop command to chair.
  await chat.reply("work", "chair", "Reply here");
  const reply = api.messages.find(m => String(m.text).endsWith(": Reply here"))!;
  const stopMessage = { ...base, message_id: 52, text: "/stop", reply_to_message: { ...base, message_id: reply.message_id } };
  api.push({ message: stopMessage });
  await waitFor(() => interrupted.length === 3);
  expect(interrupted).toEqual(["sibling", "chair", "sibling"]);
  expect(drafts).toHaveLength(1);
});

test("Telegram does exactly the same whether a post's look is recorded or the recording fails: a card's steps, its end, a live notice", async () => {
  const card = (): OwnerCard<number> => ({
    text: "Send it?", start: 0, press: (state) => state + 1,
    view: (state) => state === 0 ? { choices: [["Send"], ["Don't send"]] } : state === 1 ? { choices: [["Yes, send"]], note: "Sure?" }
      : state === 2 ? { choices: [["Really send"]] } : { outcome: "Sent", text: "Send it?" },
  });
  const run = async (failing: boolean) => {
    const records = new SqliteStore(":memory:"); stops.push(() => records.close());
    if (failing) records.setLook = () => { throw new Error("disk I/O error"); };
    const api = fakeTelegram(TOKEN); stops.push(api.stop);
    const lines: string[] = [];
    const events = new EventLog(join(tempDir(), "events.jsonl"), (line) => lines.push(line));
    const delivery = { send: () => ({ activity: "idle" as const, queued: 1 }), answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
    const tg = await telegramChannels(api.url, { state: records, events }, stops);
    const chat = new Chat(delivery, tg.open, events, new Dialogs(events), records, undefined, { known: tg.registry });
    stops.push(() => chat.stop());
    const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }],
      people: { owners: [{ platform: "telegram", id: String(OLEG) }] },
      channels: [{ kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling"], default: "sibling" }] };
    await chat.setHouses([house]);
    const sent = chat.ownerCard("work", "sibling", card(), new AbortController().signal);
    await waitFor(() => api.messages.length === 1);
    const posted = api.messages[0]!;
    const cardRef = `telegram.${TOKEN.split(":")[0]}.${OLEG}.${posted.message_id}`;
    await waitFor(() => records.recordByRef("work", cardRef) !== undefined); // recorded, and so followed: it takes presses
    /** The owner presses the first button the card shows now (its keyboard as last sent). */
    const press = async (id: string) => {
      const edits = api.calls.filter((call) => call.method.startsWith("editMessage") && call.params.message_id === posted.message_id);
      const reply_markup = edits.at(-1)?.params.reply_markup ?? posted.reply_markup;
      api.push({ callback_query: { id, from: { id: OLEG, first_name: "Oleg" }, message: { chat: { id: OLEG }, message_id: posted.message_id, text: "Send it?", reply_markup }, data: "0" } });
      await waitFor(() => api.sent("answerCallbackQuery").some((answer) => answer.callback_query_id === id));
    };
    await press("first");
    await press("second");
    await press("third");
    const answer = await sent;
    await waitFor(() => api.sent("editMessageText").some((edit) => String(edit.text).endsWith("Sent")));
    const live = await chat.liveNotice("work", "sibling", "<b>Scout started</b>", "notice", "turn");
    await chat.editLiveNotice(live!, "<b>Scout finished</b>");
    await waitFor(() => api.sent("editMessageText").some((edit) => String(edit.text).includes("Scout finished")));
    const shown = api.calls.filter((call) => ["sendMessage", "editMessageText", "editMessageReplyMarkup", "answerCallbackQuery", "setMessageReaction"].includes(call.method))
      .map(({ method, params }) => ({ method, params }));
    return { answer, shown, recorded: records.recordByRef("work", cardRef), lines };
  };
  const kept = await run(false);
  const failed = await run(true);
  expect(failed.answer).toBe(3);
  expect(failed.shown).toEqual(kept.shown);
  expect(kept.shown.filter((call) => call.method === "sendMessage")).toHaveLength(2); // the card and the live notice: no result notice beside the card
  expect(failed.lines.filter((line) => line.includes("how a post shows was not recorded"))).toHaveLength(4);
  expect(failed.lines.join("\n")).not.toContain("Send it?");
  expect(kept.recorded?.look).toMatchObject({ kind: "card", choices: [], text: expect.stringContaining("Sent") });
});

/** A port nothing listens on now (the system's pick, given back). */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

const ENDPOINT_TOKEN = "endpoint-token-0123456789";
const endpoint = (port: number, more: Partial<ChannelConfig> = {}, own: Record<string, unknown> = {}): ChannelConfig => ({ kind: "http-endpoint", name: "HomePod", token: ENDPOINT_TOKEN, chat: "homepod", pets: ["sibling"], fields: { port, bindAddress: "127.0.0.1", authHeader: "Authorization", replyText: "Got it.", waitSeconds: 5, ...own }, ...more });
const endpointHouse = (channels: ChannelConfig[], name = "work", httpChannels = true): House => ({ name, features: { httpChannels }, network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling", title: "Sibling" }], people: { owners: [{ platform: "http", id: "homepod" }] }, channels });

test("an HTTP endpoint: a request is its owner's message to the bot, under the channel's name, and the bot's turn is the answer; cards go elsewhere", async () => {
  const records = new SqliteStore(":memory:"); stops.push(() => records.close());
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const drafts: MessageDraft[] = [];
  const delivery = { send: (_h: string, _p: string, draft: MessageDraft) => { drafts.push(draft); return { activity: "idle" as const, queued: 1 }; }, answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  // The HTTP channel plugin on, as a daemon has it: its messenger opens the endpoint, its platform judges the caller.
  const plugin = await httpChannelHost();
  stops.push(() => plugin.stop());
  const chat = new Chat(delivery, openChannels({ state: records, events, messengers: plugin.registry.messengers }), events, new Dialogs(events), records, undefined, { known: plugin.registry });
  stops.push(() => chat.stop());
  const port = freePort();
  await chat.setHouses([endpointHouse([endpoint(port)])]);
  const answer = fetch(`http://127.0.0.1:${port}/homepod`, { method: "POST", headers: { authorization: `Bearer ${ENDPOINT_TOKEN}` }, body: "turn on the lights" });
  await waitFor(() => drafts.length === 1);
  expect(drafts[0]).toMatchObject({ text: "turn on the lights", origin: "chat", place: "pet:sibling@http-endpoint:homepod", header: { from: { trust: "owner" }, channel: { kind: "http-endpoint", name: "HomePod", audience: "private" } } });
  chat.onDelivery({ kind: "turn-started", house: "work", pet: "sibling", turn: "t1", messages: [{ ...drafts[0]!, id: 1, status: "delivered" }] as Message[] });
  await chat.reply("work", "sibling", "The lights are on.");
  // Nothing to press here: the question is not put through the endpoint, but in the web chat (c2), where it can be answered.
  void chat.ask("work", "sibling", { kind: "questions", questions: [{ text: "Which room?", options: [{ label: "Kitchen" }], multiSelect: false }] });
  await waitFor(() => records.recordById("work", "c2", "m1")?.look?.kind === "card");
  expect(records.recordById("work", "c2", "m1")).toMatchObject({ place: "pet:sibling@web:admin", text: expect.stringContaining("Which room?") });
  chat.onDelivery({ kind: "turn-finished", house: "work", pet: "sibling", turn: "t1" });
  expect(await (await answer).text()).toBe("The lights are on.");
  // The owner taken off the list, the caller is a guest.
  await chat.setHouses([{ ...endpointHouse([endpoint(port, {}, { waitSeconds: 0 })]), people: { owners: [] } }]);
  expect(await (await fetch(`http://127.0.0.1:${port}/homepod`, { method: "POST", headers: { authorization: `Bearer ${ENDPOINT_TOKEN}` }, body: "hi" })).text()).toBe("Got it.");
  await waitFor(() => drafts.length === 2);
  expect(drafts[1]!.header?.from.trust).toBe("guest");
});

test("HTTP endpoints open only with the beta on, never on Household's ports or a port in use, one per path; a reload keeps or replaces them as their settings say", async () => {
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const reserved = new Set<number>();
  // The HTTP channel plugin's messenger, through ctx.net.listen: its problems said as its own (`plugin HTTP channel: …`).
  const plugin = await httpChannelHost(() => [], reserved);
  stops.push(() => plugin.stop());
  const open = openChannels({ state: new SqliteStore(":memory:"), events, reservedPorts: () => reserved, messengers: plugin.registry.messengers });
  stops.push(() => open([]));
  const port = freePort();
  const key = "http-endpoint:homepod";
  expect(open([endpointHouse([endpoint(port)], "work", false)]).get("work")!.get(key)).toEqual({ problem: "plugin HTTP channel: HTTP channels are off: turn on the beta under Features" });
  reserved.add(port);
  expect(open([endpointHouse([endpoint(port)])]).get("work")!.get(key)!.problem).toContain(`port ${port} is Household's own`);
  reserved.clear();
  const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  stops.push(() => busy.stop(true));
  expect(open([endpointHouse([endpoint(busy.port!)])]).get("work")!.get(key)!.problem).toContain(`it cannot listen on 127.0.0.1 port ${busy.port}`);
  // Two houses on one port: by path; the same path twice is refused.
  const both = open([endpointHouse([endpoint(port)]), endpointHouse([endpoint(port, { token: "kitchen-token-0123456789", chat: "kitchen" })], "home"), endpointHouse([endpoint(port, { token: "third-token-0123456789" })], "lab")]);
  const first = both.get("work")!.get(key)!.channel!;
  expect(both.get("home")!.get("http-endpoint:kitchen")!.channel).toBeDefined();
  expect(both.get("lab")!.get(key)).toEqual({ problem: `plugin HTTP channel: another endpoint already answers at /homepod on port ${port}` });
  // What it answers changes in place; another token is another endpoint.
  expect(open([endpointHouse([endpoint(port, {}, { replyText: "On it." })])]).get("work")!.get(key)!.channel).toBe(first);
  const rotated = open([endpointHouse([endpoint(port, { token: "rotated-token-0123456789" })])]).get("work")!.get(key)!.channel!;
  expect(rotated).not.toBe(first);
  // An endpoint no house wants closes its port.
  await fetch(`http://127.0.0.1:${port}/homepod`, { method: "POST", body: "x" });
  open([endpointHouse([])]);
  await expect(fetch(`http://127.0.0.1:${port}/homepod`, { method: "POST", body: "x" })).rejects.toThrow();
});
