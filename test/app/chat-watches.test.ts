import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { BotReservations, botOwners, type BotOwner } from "../../src/app/bot-reservations";
import { chatWatchers } from "../../src/app/channel-fields";
import { openChannels } from "../../src/app/channels";
import { Chat } from "../../src/app/chat";
import { ChatWatches, type WatchedBot } from "../../src/app/chat-watches";
import { Dialogs } from "../../src/app/dialogs";
import { channelBotKey, inboxBotKey, knownChannelKinds } from "../../src/app/kinds";
import { Onboarding } from "../../src/app/onboarding";
import type { SeenChat } from "../../src/core/channel";
import type { ChannelConfig, WatchChats } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { NotFoundError } from "../../src/infra/config-store";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeTelegram } from "../fake-telegram";
import { tempDir, waitFor } from "../helpers";

const TOKEN = "123456:secret-part-of-the-token-0000000";
const BOT = "telegram:123456";
const OLEG = 100200300;
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** A watcher that says `chats` at once and then reads until stopped; each run: its token, its signal, whether its reads ended. */
function fakeWatcher(chats: SeenChat[] = [], failure?: Error) {
  const runs: { token: string; signal: AbortSignal; ended: boolean }[] = [];
  const watcher: WatchChats = async (token, { signal, seen }) => {
    const run = { token, signal, ended: false };
    runs.push(run);
    if (failure) throw failure;
    seen(chats);
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    await Bun.sleep(5); // its last confirmation
    run.ended = true;
    return "stopped";
  };
  return { watcher, runs };
}

/** Lists over one reservation per bot; `live` says what a channel of the house on the bot sees (none: no channel). */
function watches(live: (house: string) => { chats: SeenChat[]; running: boolean } | undefined = () => undefined, taken: string[] = []) {
  let now = 1_000_000;
  const reservations = new BotReservations();
  const made = new ChatWatches({ reservations, live: (house) => live(house), taken: () => taken, owners: (house, platform) => (house === "work" && platform === "telegram" ? [String(OLEG)] : []), now: () => now, sweepMs: 5 });
  stops.push(() => made.stopAll());
  return { made, reservations, advance: (ms: number) => (now += ms) };
}

const of = (watcher: WatchChats, token = TOKEN): WatchedBot => ({ token, bot: BOT, platform: "telegram", watcher });
const group = (id: string, title: string, at = 1, by?: number): SeenChat => ({ id, title, type: "group", at, ...(by === undefined ? {} : { by: String(by) }) });
const owned = (owner: BotOwner) => new Map([[BOT, owner]]);

test("a bot a channel of the workspace runs is not read again: the list is what its channels see, or that the channel isn't running", async () => {
  const { watcher, runs } = fakeWatcher();
  let running = true;
  const { made, reservations } = watches(() => ({ chats: [group("-42", "Family", 1, OLEG)], running }));
  await reservations.own(owned({ kind: "channel", house: "work", name: "DM" }));
  const id = await made.start("work", of(watcher));
  expect(made.status("work", id)).toEqual({ status: "live", chats: [{ id: "-42", title: "Family", type: "group", at: 1, byOwner: true }] });
  running = false;
  expect(made.status("work", id).status).toBe("not-running");
  expect(runs).toEqual([]); // no second reader
});

test("a bot an inbox reads, or another workspace's channel, in any workspace, is refused: one reader per bot", async () => {
  const { watcher, runs } = fakeWatcher();
  const { made, reservations } = watches();
  await reservations.own(owned({ kind: "inbox", house: "work", name: "updates" }));
  await expect(made.start("work", of(watcher))).rejects.toThrow("workspace work's inbox updates reads this bot, and a bot has one reader");
  await reservations.own(owned({ kind: "channel", house: "home", name: "DM" }));
  await expect(made.start("work", of(watcher))).rejects.toThrow("workspace home's channel DM reads this bot");
  expect(runs).toEqual([]);
});

test("a bot nothing owns is watched: the owner's groups first, a stranger's of the same name after and marked; titles safe to show; never its token", async () => {
  const { watcher, runs } = fakeWatcher([group("-666", "Family", 9, 666), group("-1", "Pay‮yap\nnow", 3, OLEG), group("-2", "Taken", 2, OLEG), group("-42", "Family", 1, OLEG), group("-3", "x".repeat(300), 0)]);
  const { made } = watches(() => undefined, ["-2"]);
  const id = await made.start("work", of(watcher));
  await waitFor(() => made.status("work", id).chats.length > 0);
  const view = made.status("work", id);
  expect(view.status).toBe("watching");
  expect(view.chats.map((chat) => [chat.id, chat.byOwner])).toEqual([["-1", true], ["-42", true], ["-666", false], ["-3", false]]);
  expect(view.chats[0]!.title).toBe("Pay⟨U+202E⟩yap now");
  expect([...view.chats[3]!.title]).toHaveLength(80);
  expect(JSON.stringify(view)).not.toContain("secret-part");
  expect(runs).toHaveLength(1);
  expect(runs[0]!.token).toBe(TOKEN);
  expect(() => made.status("home", id)).toThrow(NotFoundError); // another workspace's question finds nothing
  await made.stop("work", id);
  expect(runs[0]!.ended).toBe(true);
  expect(() => made.status("work", id)).toThrow(NotFoundError);
});

test("fifty groups a stranger added the bot to never hide the owner's", async () => {
  const spam = Array.from({ length: 60 }, (_, i) => group(String(-1000 - i), `Spam ${i}`, 100 + i, 666));
  const { watcher } = fakeWatcher([...spam, group("-42", "Family", 1, OLEG)]);
  const { made } = watches();
  const id = await made.start("work", of(watcher));
  await waitFor(() => made.status("work", id).chats.length > 0);
  const { chats } = made.status("work", id);
  expect(chats).toHaveLength(50);
  expect(chats[0]).toMatchObject({ id: "-42", byOwner: true });
  expect(chats.slice(1).every((chat) => !chat.byOwner)).toBe(true);
});

test("a watch that fails says why, with the token taken out of whatever its messenger said", async () => {
  const { watcher } = fakeWatcher([], new Error(`refused for ${TOKEN} (secret-part-of-the-token-0000000)`));
  const { made } = watches();
  const id = await made.start("work", of(watcher));
  await waitFor(() => made.status("work", id).status === "failed");
  const view = made.status("work", id);
  expect(view.error).toContain("refused for");
  expect(view.error).not.toContain("secret-part");
});

test("one reader per bot: of two lists of it started at once, one reads; a later one, once the earlier's reads have ended", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  const { made } = watches();
  const [first, second] = await Promise.all([made.start("work", of(watcher)), made.start("work", of(watcher, "123456:another-token-of-the-same-bot-000"))]);
  await waitFor(() => runs.length === 1);
  await Bun.sleep(20);
  expect(runs.map((run) => run.token)).toEqual(["123456:another-token-of-the-same-bot-000"]); // the first stopped before it read
  expect(made.status("work", first)).toMatchObject({ status: "ended", note: "another list of this bot's groups reads it now" });
  expect(made.status("work", second).status).toBe("watching");
  const third = await made.start("work", of(watcher));
  expect(runs[0]!.ended).toBe(true); // ended before the third began
  await waitFor(() => runs.length === 2);
  expect(made.status("work", second).status).toBe("ended");
  expect(made.status("work", third).status).toBe("watching");
});

test("a channel or an inbox of the bot in ANY workspace, by a reload, a setup or a hand edit, stops the watch before it reads; a saved channel too", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  const { made, reservations } = watches();
  const id = await made.start("work", of(watcher));
  // A reload opens another workspace's channel on the bot (its setup, or a hand edit): the watch's reads end first.
  await reservations.own(owned({ kind: "channel", house: "home", name: "DM" }));
  expect(runs[0]!.ended).toBe(true);
  expect(made.status("work", id)).toMatchObject({ status: "ended", note: "workspace home's channel DM reads this bot now" });
  await reservations.own(new Map());
  const again = await made.start("work", of(watcher));
  await reservations.yield(BOT); // a channel of it about to be saved
  expect(runs[1]!.ended).toBe(true);
  expect(made.status("work", again)).toMatchObject({ status: "ended", note: "a channel of this bot was saved" });
});

test("the setup's wait for a bot and a list of its groups take it from each other, each once the other's reads have ended", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  const { made, reservations } = watches();
  const waits: { signal: AbortSignal; ended: boolean }[] = [];
  const onboarding = new Onboarding({
    watch: async (_token, { signal }) => {
      const wait = { signal, ended: false };
      waits.push(wait);
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      await Bun.sleep(5);
      wait.ended = true;
      return "timeout";
    },
    checkGroup: async (_token, chat) => ({ id: chat, title: "Home", problems: [] }),
    apply: async () => {},
    reserve: async (kind, token, stop) => reservations.take(channelBotKey(kind, token)!, { kind: "setup", stop }),
  });
  stops.push(() => onboarding.stopAll());
  const listen = onboarding.listen(TOKEN, "lab", "telegram-dm", "@bot");
  await waitFor(() => waits.length === 1);
  const id = await made.start("work", of(watcher));
  expect(waits[0]!.ended).toBe(true);
  expect(onboarding.status(listen)).toMatchObject({ status: "failed", error: "Household stopped watching the bot: another list of this bot's groups reads it now" });
  expect(made.status("work", id).status).toBe("watching");
  onboarding.relisten(listen); // the setup watches it again: the list stops first
  await waitFor(() => waits.length === 2);
  expect(runs[0]!.ended).toBe(true);
  expect(made.status("work", id)).toMatchObject({ status: "ended", note: "the setup watches this bot now" });
  // An inbox owns it: the setup's wait stops, and a new one is refused.
  await reservations.own(owned({ kind: "inbox", house: "home", name: "updates" }));
  expect(waits[1]!.ended).toBe(true);
  onboarding.relisten(listen);
  await waitFor(() => onboarding.status(listen).status === "failed");
  expect(onboarding.status(listen).error).toBe("workspace home's inbox updates reads this bot: nothing else may");
  expect(waits).toHaveLength(2);
});

test("a watch nobody asks about stops reading (the form closed), and is forgotten later", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  const { made, advance } = watches();
  const idle = await made.start("work", of(watcher));
  advance(31_000);
  await waitFor(() => runs[0]!.ended);
  expect(made.status("work", idle).status).toBe("ended");
  advance(6 * 60_000);
  await Bun.sleep(30); // a few sweeps (asking would count as being asked about)
  expect(() => made.status("work", idle)).toThrow(NotFoundError);
});

test("the applied config's channels and inboxes own their bots, by bot whatever its token; a built-in channel owns none", () => {
  const house = (name: string, channels: ChannelConfig[], inboxes: House["inboxes"] = []): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [], people: { owners: [] }, channels, inboxes });
  const owners = botOwners([
    house("work", [{ kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: [] }, { kind: "web", token: "", chat: "web:admin", pets: [] }]),
    house("home", [{ kind: "telegram-group", token: "123456:another-token-of-the-same-bot-000", chat: "-100123456789", pets: [] }], [{ name: "updates", title: "Updates", enabled: true, intervalSeconds: 60, channel: "1", pets: [], source: { kind: "telegram-bot", token: "777:inbox-token-0123456789abcdefghij" } } as never]),
  ], knownChannelKinds(), channelBotKey, inboxBotKey);
  expect([...owners]).toEqual([
    [BOT, { kind: "channel", house: "work", name: "Telegram Bot DM" }],
    ["telegram:777", { kind: "inbox", house: "home", name: "updates" }],
  ]);
});

test("with the daemon's chat and a Bot API that answers a second reader with a 409: a watch, then a channel of its bot in another workspace, never read at once", async () => {
  const records = new SqliteStore(":memory:");
  stops.push(() => records.close());
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const delivery = { send: () => ({ activity: "idle" as const, queued: 1 }), answered: () => {}, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  const chat = new Chat(delivery, openChannels({ state: records, events, telegramApi: api.url }), events, new Dialogs(events), records);
  stops.push(() => chat.stop());
  const reservations = new BotReservations();
  const made = new ChatWatches({ reservations, live: (house, bot) => chat.seenChats(house, bot), taken: () => [], owners: () => [String(OLEG)] });
  stops.push(() => made.stopAll());
  const dm: ChannelConfig = { kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling"] };
  const house = (name: string, channels: ChannelConfig[]): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [{ platform: "telegram", id: String(OLEG) }] }, channels });
  const reload = async (houses: House[]) => {
    await reservations.own(botOwners(houses, knownChannelKinds(), channelBotKey, inboxBotKey)); // as the daemon's reload does
    await chat.setHouses(houses);
  };
  const watcher = chatWatchers(api.url).get("telegram-plain-group")!;

  // A new bot: workspace work watches it, and sees the group the owner adds it to.
  await reload([house("work", []), house("home", [])]);
  api.push({ my_chat_member: { chat: { id: -42, type: "group", title: "Family" } as { id: number }, from: { id: OLEG, first_name: "Oleg" }, date: 100, new_chat_member: { status: "member" } } as never });
  const id = await made.start("work", of(watcher));
  await waitFor(() => made.status("work", id).chats.length === 1);
  expect(made.status("work", id)).toMatchObject({ status: "watching", chats: [{ id: "-42", title: "Family", byOwner: true }] });
  // Workspace home's channel of that bot opens (its setup, or a hand edit): the watch ends first, its reads confirmed.
  await reload([house("work", []), house("home", [dm])]);
  await waitFor(() => api.sent("getUpdates").some((call) => call.allowed_updates?.includes("callback_query")));
  expect(made.status("work", id)).toMatchObject({ status: "ended", note: "workspace home's channel Telegram Bot DM reads this bot now" });
  await expect(made.start("work", of(watcher))).rejects.toThrow("workspace home's channel Telegram Bot DM reads this bot");
  // In home, its list is the channel's own view.
  api.push({ message: { message_id: 1, date: 200, chat: { id: -1001, type: "supergroup", title: "Work", is_forum: true } as { id: number }, from: { id: OLEG, first_name: "Oleg" }, text: "@bot hi" } });
  const live = await made.start("home", of(watcher));
  await waitFor(() => made.status("home", live).chats.length === 1);
  expect(made.status("home", live)).toEqual({ status: "live", chats: [{ id: "-1001", title: "Work", type: "group with topics", at: 200_000, byOwner: true }] });
  await Bun.sleep(50);
  expect(api.conflicts).toEqual([]); // never two readers at once
});
