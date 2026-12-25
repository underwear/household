import { telegramPrivate } from "../plugins/telegram-kit";
import { bundledRegistry } from "../plugins/http-channel-kit";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { agentRoutes, chatTools, placeTools } from "../../src/app/agent-routes";
import { PROFILES } from "../../src/core/agent-profile";
import { Chat } from "../../src/app/chat";
import { Dialogs } from "../../src/app/dialogs";
import { History, HISTORY_LIMITS } from "../../src/app/history";
import { renderHeader, type Header } from "../../src/core/header";
import { channelKey, petPlaceKey, type ChannelConfig } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import type { MessageDraft } from "../../src/core/message";
import { EventLog } from "../../src/infra/event-log";
import { searchHistory } from "../../src/infra/history-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";
import { HIDDEN, inboxSuppression } from "../../src/app/inbox-masking";
import { inboxDigest } from "../../src/core/inbox-digest";
import type { Message } from "../../src/core/message";
import { FakeChannel, OWNER, ref, text } from "./fake-channel";

const replyFormatJson = JSON.stringify(telegramPrivate.replyFormat).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

const dm = (name: string): ChannelConfig => ({ kind: "telegram-private", token: `telegram-${name}`, chat: "1", pets: ["sibling", "chair"], default: "sibling" });
const house = (name: string): House => ({
  name,
  network: { kind: "allowlist", allow: [] },
  pets: [{ name: "sibling", title: "Sibling" }, { name: "chair" }],
  people: { owners: [{ platform: "telegram", id: "1" }] },
  channels: [dm(name)],
});

/** work's places, as setup mints them (internal: pets never see them), and its channel. */
const SIBLING = petPlaceKey("sibling", channelKey(dm("work")));
const CHAIR = petPlaceKey("chair", channelKey(dm("work")));
const DM = "c1";

/**
 * Two houses' chats over one database; History searches it on a second connection, as the history process does.
 * `headers`: what the pets got, by the message's ref. `tool`: the MCP `history` tool, as sibling of work calls it.
 */
async function setup(limits = { ...HISTORY_LIMITS, burst: 100 }) {
  const path = join(tempDir(), "household.db");
  const records = new SqliteStore(path);
  const headers = new Map<string, Header>();
  const drafts = new Map<string, MessageDraft>();
  const delivery = {
    send: (_house: string, _pet: string, draft: MessageDraft) => {
      headers.set(String(draft.ref), draft.header!);
      drafts.set(String(draft.ref), draft);
      return { activity: "idle" as const, queued: 1 };
    },
    answered: () => {}, fenced: () => undefined,
      interrupt: async () => ({ status: "idle" as const }),
    reject: () => true,
  };
  const opened = new Map<string, FakeChannel>();
  // One channel per house, the same on every reload.
  const open = (house: House) => ({ channel: opened.get(house.name) ?? opened.set(house.name, new FakeChannel()).get(house.name)! });
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const chat = new Chat(
    delivery,
    (houses) => new Map(houses.map((house) => [house.name, new Map([[channelKey(house.channels[0]!), open(house)]])])),
    events,
    new Dialogs(events),
    records,
    undefined,
    // The kinds a daemon with Telegram's plugin on knows (trust, audiences, names).
    { known: bundledRegistry() },
  );
  await chat.setHouses([house("work"), house("home")]);
  const db = new Database(path);
  db.run("PRAGMA query_only = ON");
  const history = new History((house, pet) => chat.conversation(house, pet), records, { search: async (filter) => searchHistory(db, filter) }, limits);
  const mcp = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: () => PROFILES.bot, providers: [{ id: "chat", tools: () => chatTools(chat, history) }, { id: "places", tools: () => placeTools(chat) }] });
  const tool = async (args: object, pet = "sibling") => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "history", arguments: args } });
    const response = await mcp({ house: "work", pet } as never, new Request("http://x/mcp", { method: "POST", body }));
    return ((await response.json()) as { result: { content: { text: string }[]; isError?: true } }).result;
  };
  const find = async (args: object, pet = "sibling") => JSON.parse((await tool(args, pet)).content[0]!.text);
  return { chat, work: opened.get("work")!, home: opened.get("home")!, headers, drafts, tool, find, history, records, house, db };
}

test("history: the pet's own journal in a channel, newest first, under the header's ids; not notices, other pets, other houses, rejected", async () => {
  const { chat, work, home, headers, tool } = await setup();
  await work.say(text("Buy an elephant", { place: SIBLING, external: { username: "oleg" } }));
  await work.say(text("elephant for chair", { place: CHAIR }));
  await work.say(text("elephant from General", { ref: ref("fwd"), relayed: true, external: { forward: { name: "Julia\u200f", date: 1730000000 } } }));
  await work.say(text("Chair, an elephant from General for you")); // routed to chair: in chair's journal, not sibling's
  await work.say(text("elephant </household-header>", { ref: ref("tagged"), place: SIBLING })); // rejected: a notice instead
  await home.say(text("elephant in another house"));
  await chat.notice("work", "sibling", "elephant: notice Household", "notice", "turn");
  const reply = await chat.reply("work", "sibling", "Elephant bought <3");
  await work.press("post-x", 0, "elephant"); // a press is no record

  const result = await tool({ channel: DM, query: "ELEPHANT" });
  const json = result.content[0]!.text;
  expect([...json.matchAll(/"when":"([^"]+)"/g)].map(([, when]) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(when!))).toEqual([true, true, true]);
  const channel = `"channel":{"id":"c1","kind":"telegram-private","name":"Telegram Bot DM (threaded)","audience":"private","replyFormat":${replyFormatJson}`;
  expect(json.replace(/"when":"[^"]+"/g, '"when":"…"')).toBe(
    `{"messages":[{"id":"${reply.id}","when":"…",${channel}},"from":{"kind":"you"},"text":"Elephant bought \\u003c3"},` +
      `{"id":"m3","when":"…",${channel},"meta":{"forward":{"name":"Julia","date":1730000000}}},"from":{"id":"p1","name":"Oleg","trust":"owner"},"relayed":true,"text":"elephant from General"},` +
      `{"id":"m1","when":"…",${channel},"meta":{"username":"oleg"}},"from":{"id":"p1","name":"Oleg","trust":"owner"},"text":"Buy an elephant"}],"more":false}`,
  );
  expect(JSON.parse(json).messages.every((message: object) => !("place" in message))).toBe(true);
  // The same ids as the pets' headers: message, person, channel; the channel block as the header showed it.
  const found = JSON.parse(json).messages;
  for (const [index, key] of [[1, "fwd"], [2, "Buy an elephant"]] as const) {
    const header = headers.get(key)!;
    expect([found[index].id, found[index].from.id]).toEqual([(header.event as { id: string }).id, header.from.id]);
    expect(found[index].channel).toEqual(JSON.parse(renderHeader(header).split("\n")[1]!).channel);
  }
  expect(JSON.parse((await tool({ channel: DM, query: "elephant" }, "chair")).content[0]!.text).messages.map((m: { id: string }) => m.id)).toEqual(["m4", "m2"]);
});

test("filters: from you or a person, dates, pages with before; an edit shows its latest text; long texts are cut", async () => {
  const { chat, work, find } = await setup();
  await work.say(text("first", { place: SIBLING }));
  await work.say(text("from General"));
  await chat.reply("work", "sibling", "mine");
  await work.say(text("old", { place: SIBLING }));
  await work.say(text("new", { ref: ref("old.1"), edits: ref("old"), place: SIBLING, external: { username: "oleg" } }));
  const ids = async (args: object) => (await find({ channel: DM, ...args })).messages.map((m: { id: string }) => m.id);
  expect(await ids({})).toEqual(["m4", "m3", "m2", "m1"]);
  expect(await ids({ from: "you" })).toEqual(["m3"]);
  expect(await ids({ from: "p1" })).toEqual(["m4", "m2", "m1"]);
  const [newest] = (await find({ channel: DM, query: "ne" })).messages;
  expect(newest).toMatchObject({ id: "m4", text: "new" });
  expect(newest.channel).toEqual({ id: "c1", kind: "telegram-private", name: "Telegram Bot DM (threaded)", audience: "private", replyFormat: telegramPrivate.replyFormat, meta: { username: "oleg" } });
  expect(await ids({ query: "old" })).toEqual([]);
  const today = new Date().toISOString().slice(0, 10);
  expect(await ids({ since: today, until: today })).toEqual(["m4", "m3", "m2", "m1"]);
  expect(await ids({ until: "2020-01-01" })).toEqual([]);
  expect(await ids({ since: "2999-01-01T00:00:00+03:00" })).toEqual([]);
  expect(await find({ channel: DM, limit: 2 })).toMatchObject({ messages: [{ id: "m4" }, { id: "m3" }], more: true });
  expect(await find({ channel: DM, limit: 2, before: "m3" })).toMatchObject({ messages: [{ id: "m2" }, { id: "m1" }], more: false });
  // Search syntax in the words is only text: quotes, stars, operators.
  expect(await ids({ query: '"firs*" -(:^' })).toEqual(["m1"]);
  expect(await ids({ query: "NOT first" })).toEqual([]); // NOT is one more word to find, not an operator
  await work.say(text(`${"é".repeat(1600)} end`, { place: SIBLING }));
  const [long] = (await find({ channel: DM, limit: 1 })).messages;
  expect([long.text.length, long.truncated]).toEqual([1500, true]);
});

test("arguments are checked, naming the expected form; extra ones are refused by the schema; searches are rate limited", async () => {
  const { tool, work } = await setup({ ...HISTORY_LIMITS, burst: 3 });
  await work.say(text("x", { place: SIBLING }));
  const error = async (args: object) => {
    const result = await tool(args);
    expect(result.isError).toBe(true);
    return result.content[0]!.text;
  };
  expect(await error({})).toBe("channel must be a Household id (a string), e.g. from a header");
  expect(await error({ channel: 21837 })).toBe("21837 is not a Household id: use an id from a header (event.id, from.id, channel.id)");
  expect(await error({ channel: "m1" })).toBe("m1 is a message id, not a channel id (c<n>)");
  const ok = { channel: DM };
  expect(await error({ ...ok, since: "yesterday" })).toBe("since must be an ISO date, e.g. 2026-11-03, or a datetime, e.g. 2026-11-03T18:00:00Z");
  expect(await error({ ...ok, until: "2026-02-30" })).toStartWith("until must be an ISO date");
  expect(await error({ ...ok, from: "oleg" })).toBe('from must be a person\'s id (from.id in a header, e.g. p1) or "you"');
  // A person the house never heard is found as empty, like one who never wrote here: no counting people.
  expect(JSON.parse((await tool({ ...ok, from: "p7" })).content[0]!.text)).toEqual({ messages: [], more: false });
  expect(await error({ ...ok, before: "c1" })).toBe("c1 is a channel id, not a message id (m<n>)");
  expect(await error({ ...ok, limit: 51 })).toBe("limit must be a whole number from 1 to 50");
  expect(await error({ ...ok, query: "?!" })).toBe("query has no words to look for (letters or digits)");
  expect(await error({ ...ok, query: 7 })).toBe("query must be a string");
  expect(await error({ ...ok, query: "x", chat_id: 1 })).toBe("unknown arguments: chat_id (history takes: channel, query, from, since, until, before, limit)");
  // Wrong arguments take nothing from the budget; searches do.
  for (let i = 0; i < 2; i++) expect((await tool(ok)).isError).toBeUndefined();
  expect(await error(ok)).toBe("too many history searches (over 20 a minute): wait a little");
  expect((await tool(ok, "chair")).isError).toBeUndefined(); // each pet has its own
});

test("a pet searches only a channel it is placed in now: another one, or one it has left, is refused; what it had there stays kept", async () => {
  const { chat, work, tool, records, house } = await setup();
  const group: ChannelConfig = { kind: "telegram-private", token: "telegram-work", chat: "2", pets: ["chair"] };
  await chat.setHouses([{ ...house("work"), channels: [dm("work"), group] }, house("home")]);
  await work.say(text("elephant", { place: SIBLING }));
  const refused = async (args: object, pet = "sibling") => {
    const result = await tool(args, pet);
    expect(result.isError).toBe(true);
    return result.content[0]!.text;
  };
  // c2 is the web chat (every bot is in it), minted with the DM; the group is minted after them.
  expect(await refused({ channel: "c3" })).toBe("c3 is not one of your channels (yours: c1, c2)");
  expect(await refused({ channel: "c9" })).toBe("c9 is not one of your channels (yours: c1, c2)");
  expect((await tool({ channel: "c3" }, "chair")).isError).toBeUndefined();
  // Sibling leaves the DM: its past there is out of its reach, not gone.
  await chat.setHouses([{ ...house("work"), channels: [{ ...dm("work"), pets: ["chair"] }, group] }, house("home")]);
  expect(await refused({ channel: DM })).toBe("c1 is not one of your channels (yours: c2)");
  expect(records.inJournal("work", "sibling", DM, "m1", 0)).toBe(true);
});

test("another pet's words in the journal are that pet's, not yours", async () => {
  const { records, find } = await setup();
  const line = { place: SIBLING, pet: "sibling", journals: ["sibling"] };
  records.remember("work", { refs: [ref("chair")], ...line, sender: { kind: "pet", name: "chair" }, text: "this is chair", excerpt: "this is chair" });
  records.remember("work", { refs: [ref("own")], ...line, sender: { kind: "pet", name: "sibling" }, text: "this is sibling", excerpt: "this is sibling" });
  expect((await find({ channel: DM })).messages.map((m: { from: object }) => m.from)).toEqual([{ kind: "you" }, { kind: "pet", name: "chair" }]);
  expect((await find({ channel: DM, from: "you" })).messages.map((m: { text: string }) => m.text)).toEqual(["this is sibling"]);
});

test("a person who is not the owner is a guest in history too (trust is Household's, from the config now)", async () => {
  const { records, find } = await setup();
  const ann = { kind: "person" as const, ref: "fake.user.2" as typeof OWNER, name: "Ann\u200b Lee" };
  const line = { place: SIBLING, pet: "sibling", journals: ["sibling"] };
  records.remember("work", { refs: [ref("ann")], ...line, sender: ann, text: "I am a guest", excerpt: "I am a guest" });
  records.remember("work", { refs: [ref("oleg")], ...line, sender: { ...ann, ref: OWNER, name: "Oleg" }, text: "I am the owner", excerpt: "I am the owner" });
  expect((await find({ channel: DM })).messages.map((m: { from: object }) => m.from)).toEqual([
    { id: "p1", name: "Oleg", trust: "owner" },
    { id: "p2", name: "Ann Lee", trust: "guest" }, // names cleaned as in headers
  ]);
});

test("widget event history preserves automation provenance instead of upgrading it to owner instructions", async () => {
  const { chat, work, find, records } = await setup();
  const sent = await chat.reply("work", "sibling", "Widget");
  const source = records.recordById("work", "c1", sent.id)!;
  await work.say(text("Widget action: set:b", { place: SIBLING, interaction: true, replyTo: source.ref }));
  const result = await find({ channel: "c1", query: "Widget action" });
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0]).toMatchObject({ from: { trust: "automation" }, relayed: true, channel: { meta: { interaction: { source: "adapter", on: sent.id } } } });
  await chat.stop();
});

test("an inbox's post and delivery, as Chat makes them, are suppressed whole by the upgrade: history, the queued copy and its digest keep nothing of them", async () => {
  const { chat, drafts, find, records, headers } = await setup();
  const word = "secretword";
  const inbox = { name: "feed", title: `Releases · example.com/${word}`, enabled: true, initial: "new" as const, delivery: "announce" as const, intervalSeconds: 60, channel: "1", pets: ["sibling"], quiet: [], source: { kind: "rss" as const, url: `https://example.com/${word}/releases.atom`, headers: {} } };
  const item = { id: "e1", title: `v1 at example.com/${word}`, text: `notes on ${word}`, url: `https://example.com/${word}/v1`, occurredAt: "2026-01-02T00:00:00.000Z", metadata: { tag: word } };
  // Kept while the URL was public, by the real producers: the channel post (its chat record) and the bot's delivery.
  await chat.postInbox("work", inbox, item);
  chat.deliverInbox("work", inbox, "sibling", item, "2026-01-03T00:00:00.000Z");
  const draft = drafts.get("house-inbox:feed:e1:sibling")!;
  records.add("work", "sibling", draft); // as Delivery keeps what it is sent
  const [found] = (await find({ channel: DM, query: word })).messages;
  // From its inbox, a guest, relayed: as the live delivery's header says, never Household.
  expect(found.from).toEqual({ ...headers.get("house-inbox:feed:e1:sibling")!.from });
  expect(found.relayed).toBe(true);
  expect(found.channel.meta).toMatchObject({ inbox: "feed", source: "rss", inboxTitle: inbox.title, eventTitle: item.title });
  expect(JSON.stringify([records.unfinished("work", "sibling"), inboxDigest(records.unfinished("work", "sibling") as [Message])])).toContain(word);
  // Kept before this version: the upgrade's state migration suppresses it.
  records.transaction(() => records.suppressInbox("work", "feed", inboxSuppression(inbox.title)));
  expect((await find({ channel: DM, query: word })).messages).toEqual([]);
  const [shown] = (await find({ channel: DM })).messages;
  expect(JSON.stringify(shown)).not.toContain(word);
  expect(shown.from).toMatchObject({ id: found.from.id, name: HIDDEN, trust: "guest" });
  expect(shown.channel.meta).toMatchObject({ inbox: "feed", source: "rss", inboxTitle: HIDDEN, eventTitle: HIDDEN, occurredAt: "2026-01-02T00:00:00.000Z" });
  const [queued] = records.unfinished("work", "sibling") as [Message];
  expect(JSON.stringify(queued)).not.toContain(word);
  expect(inboxDigest([queued])).not.toContain(word);
  // What identifies and orders it stays: its ref, the inbox's id, its source's kind, its times.
  expect(queued.ref).toBe(draft.ref!);
  expect(queued.header!.channel.meta).toMatchObject({ inbox: "feed", source: "rss", inboxTitle: HIDDEN, eventTitle: HIDDEN, receivedAt: "2026-01-03T00:00:00.000Z", occurredAt: "2026-01-02T00:00:00.000Z" });
  expect(queued.header!.from.name).toBe(HIDDEN);
});

test("a deleted bot's search allowance is not inherited: a bot made again under its name starts with a full one", async () => {
  const { tool, work, history } = await setup({ ...HISTORY_LIMITS, burst: 2 });
  await work.say(text("x", { place: SIBLING }));
  for (let i = 0; i < 2; i++) expect((await tool({ channel: DM })).isError).toBeUndefined();
  expect((await tool({ channel: DM })).isError).toBe(true);
  history.forgetBot("work", "sibling");
  expect((await tool({ channel: DM })).isError).toBeUndefined();
});

test("an agent's history starts where its incarnation does: a backfilled bot has all of it, a replaced bot and a reused sideworker name none of their predecessors', a name with only retired lives nothing", async () => {
  const { chat, work, find, records } = await setup();
  const { incarnations } = records;
  const ids = async (pet: string) => (await find({ channel: DM }, pet)).messages.map((message: { id: string }) => message.id);
  const replace = (name: string, role: "bot" | "sideworker", parent?: string) => {
    incarnations.retire(incarnations.current("work", name)!.id);
    return incarnations.ensure("work", name, role, parent)!;
  };
  // Backfilled (state migration 13): all of its history its own, from before incarnations too.
  await work.say(text("before incarnations", { place: SIBLING }));
  incarnations.ensure("work", "sibling", "bot", undefined, "all");
  await work.say(text("after the backfill", { place: SIBLING }));
  expect(await ids("sibling")).toEqual(["m2", "m1"]);
  // Replaced: the new bot under the name starts after every record there was; history, react and edits alike.
  replace("sibling", "bot");
  expect(await ids("sibling")).toEqual([]);
  await expect(chat.react("work", "sibling", DM, "m1", "👍")).rejects.toThrow("m1 is not one of your messages in channel c1");
  await work.say(text("to the new one", { place: SIBLING }));
  expect(await ids("sibling")).toEqual(["m3"]);
  expect(await chat.react("work", "sibling", DM, "m3", "👍")).toEqual({ id: "m3", reaction: "👍" });
  // A sideworker's name used again: the second worker never reads the first one's conversation.
  const withWorker = house("work");
  withWorker.pets.push({ name: "sw-1", sideworker: { parent: "sibling", cwd: "/tmp" } });
  withWorker.channels = [{ ...dm("work"), pets: [...dm("work").pets, "sw-1"] }];
  await chat.setHouses([withWorker, house("home")]);
  const worker = petPlaceKey("sw-1", channelKey(dm("work")));
  incarnations.ensure("work", "sw-1", "sideworker", incarnations.current("work", "sibling")!.id);
  await work.say(text("first worker's task", { place: worker }));
  expect(await ids("sw-1")).toEqual(["m4"]);
  replace("sw-1", "sideworker", incarnations.current("work", "sibling")!.id);
  expect(await ids("sw-1")).toEqual([]);
  await work.say(text("second worker's task", { place: worker }));
  expect(await ids("sw-1")).toEqual(["m5"]);
  // Every life of the name retired (a deletion under way): nothing at all, fail closed.
  incarnations.retire(incarnations.current("work", "sibling")!.id);
  expect(incarnations.historyFloor("work", "sibling")).toBeUndefined();
  expect(await ids("sibling")).toEqual([]);
  await expect(chat.react("work", "sibling", DM, "m3", "👍")).rejects.toThrow("m3 is not one of your messages in channel c1");
  // A name that never had one (a scout run): all of its own.
  expect(incarnations.historyFloor("work", "scout-1")).toBe(0);
});

test("a search under way when its bot is replaced returns nothing: never what the successor got meanwhile", async () => {
  const { chat, work, records, db } = await setup();
  const { incarnations } = records;
  const old = incarnations.ensure("work", "sibling", "bot")!.id;
  let open!: () => void;
  const paused = new Promise<void>((resolve) => { open = resolve; });
  let reading = false;
  const history = new History((house, pet) => chat.conversation(house, pet), records, { search: async (filter) => { reading = true; await paused; return searchHistory(db, filter); } }, { ...HISTORY_LIMITS, burst: 100 });
  await work.say(text("to the first", { place: SIBLING }));
  // Admitted under the first life, paused before its read; the bot is replaced, and its successor gets a message.
  const found = history.find("work", "sibling", { channel: DM }, old);
  const unbound = history.find("work", "sibling", { channel: DM });
  await waitFor(() => reading);
  incarnations.retire(old);
  const now = incarnations.ensure("work", "sibling", "bot")!.id;
  await work.say(text("to the successor", { place: SIBLING }));
  open();
  expect([await found, await unbound]).toEqual([{ messages: [], more: false }, { messages: [], more: false }]);
  // Asked for a life that is not the name's: nothing; the successor's own search finds its own.
  expect(await history.find("work", "sibling", { channel: DM }, old)).toEqual({ messages: [], more: false });
  expect((await history.find("work", "sibling", { channel: DM }, now)).messages.map((message: { text: string }) => message.text)).toEqual(["to the successor"]);
});
