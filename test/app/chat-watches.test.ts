import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { BotReservations } from "../../src/app/bot-reservations";
import { Chat } from "../../src/app/chat";
import { ChatWatches, type WatchedBot } from "../../src/app/chat-watches";
import { Dialogs } from "../../src/app/dialogs";
import { Onboarding } from "../../src/app/onboarding";
import type { SeenChat } from "../../src/core/channel";
import type { ChannelConfig, WatchChats } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { NotFoundError } from "../../src/infra/config-store";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeTelegram } from "../fake-telegram";
import { telegramChannels } from "../plugins/telegram-kit";
import { bundledRegistry } from "../plugins/http-channel-kit";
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
function watches(live: (house: string) => { chats: SeenChat[]; running: boolean } | undefined = () => undefined, taken: string[] = [], releaseCapMs?: number) {
  let now = 1_000_000;
  const reservations = new BotReservations();
  const made = new ChatWatches({ reservations, live: (house) => live(house), taken: () => taken, owners: (house, platform) => (house === "work" && platform === "telegram" ? [String(OLEG)] : []), now: () => now, sweepMs: 5, ...(releaseCapMs === undefined ? {} : { releaseCapMs }) });
  stops.push(() => made.stopAll());
  return { made, reservations, advance: (ms: number) => (now += ms) };
}

const of = (watcher: WatchChats, token = TOKEN): WatchedBot => ({ token, bot: BOT, platform: "telegram", watcher });
const group = (id: string, title: string, at = 1, by?: number): SeenChat => ({ id, title, type: "group", at, ...(by === undefined ? {} : { by: String(by) }) });
/** A reader for good (a channel's poller, an inbox) of the bot, as `words`: it holds the bot from now, until `stop`. */
function longReader(reservations: BotReservations, words: string, kind: "channel" | "inbox" = "channel") {
  const abort = new AbortController();
  const holding = reservations.hold(BOT, { kind, words: () => words }, abort.signal);
  return { holding, stop: async () => { abort.abort(); (await holding)?.(); } };
}

test("a bot a channel of the workspace runs is not read again: the list is what its channels see, or that the channel isn't running", async () => {
  const { watcher, runs } = fakeWatcher();
  let running = true;
  const { made } = watches(() => ({ chats: [group("-42", "Family", 1, OLEG)], running }));
  const id = await made.start("work", of(watcher));
  expect(made.status("work", id)).toEqual({ status: "live", chats: [{ id: "-42", title: "Family", type: "group", at: 1, byOwner: true }] });
  running = false;
  expect(made.status("work", id).status).toBe("not-running");
  expect(runs).toEqual([]); // no second reader
});

test("a bot an inbox reads, or another workspace's channel, in any workspace, is refused at once: one reader per bot", async () => {
  const { watcher, runs } = fakeWatcher();
  const { made, reservations } = watches();
  const inbox = longReader(reservations, "workspace work's inbox updates", "inbox");
  await inbox.holding;
  await expect(made.start("work", of(watcher))).rejects.toThrow("workspace work's inbox updates reads this bot, and a bot has one reader");
  await inbox.stop();
  const channel = longReader(reservations, "workspace home's channel DM");
  await channel.holding;
  await expect(made.start("work", of(watcher))).rejects.toThrow("workspace home's channel DM reads this bot");
  // One that waits for the bot (another holds it) is not passed by a list either.
  const waiting = longReader(reservations, "workspace home's inbox updates", "inbox");
  await channel.stop();
  await expect(made.start("work", of(watcher))).rejects.toThrow(/workspace home's inbox updates (is about to read|reads) this bot/);
  await waiting.stop();
  expect(runs).toEqual([]);
  // A channel of this workspace the config gives the bot but that does not run yet: refused, never watched meanwhile.
  await expect(made.start("work", of(watcher), true)).rejects.toThrow("this bot's channel is not running yet");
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

test("a channel or an inbox of the bot in ANY workspace, starting, stops the watch and reads only once the watch's reads have ended", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  const { made, reservations } = watches();
  const id = await made.start("work", of(watcher));
  await waitFor(() => runs.length === 1);
  // Another workspace's channel on the bot starts (a reload, its setup, a hand edit): the watch gives way, at once.
  const channel = longReader(reservations, "workspace home's channel DM");
  expect(made.status("work", id)).toMatchObject({ status: "ended", note: "workspace home's channel DM reads this bot now" });
  expect(runs[0]!.ended).toBe(false); // its last confirmation still under way...
  expect(reservations.holderOf(BOT)?.kind).toBe("watch"); // ...so the channel waits for it
  await channel.holding;
  expect(runs[0]!.ended).toBe(true);
  expect(reservations.holderOf(BOT)?.kind).toBe("channel");
  await channel.stop();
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
    reserve: async (_kind, _token, stop) => reservations.take(BOT, { kind: "setup", stop: (why) => void stop(why) }),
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
  // An inbox takes it: the setup's wait stops, and a new one is refused at once.
  const inbox = longReader(reservations, "workspace home's inbox updates", "inbox");
  await inbox.holding;
  expect(waits[1]!.ended).toBe(true);
  onboarding.relisten(listen);
  await waitFor(() => onboarding.status(listen).status === "failed");
  expect(onboarding.status(listen).error).toBe("workspace home's inbox updates reads this bot, and a bot has one reader: nothing else may read it now");
  expect(waits).toHaveLength(2);
  await inbox.stop();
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

test("with the daemon's chat and a Bot API that answers a second reader with a 409: a watch, then a channel of its bot in another workspace, never read at once", async () => {
  const records = new SqliteStore(":memory:");
  stops.push(() => records.close());
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const delivery = { send: () => ({ activity: "idle" as const, queued: 1 }), answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  const reservations = new BotReservations();
  const tg = await telegramChannels(api.url, { state: records, events, reservations }, stops);
  const chat = new Chat(delivery, tg.open, events, new Dialogs(events), records, undefined, { known: tg.registry });
  stops.push(() => chat.stop());
  const made = new ChatWatches({ reservations, live: (house, bot) => chat.seenChats(house, bot), taken: () => [], owners: () => [String(OLEG)] });
  stops.push(() => made.stopAll());
  const dm: ChannelConfig = { kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling"] };
  const house = (name: string, channels: ChannelConfig[]): House => ({ name, network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [{ platform: "telegram", id: String(OLEG) }] }, channels });
  const reload = (houses: House[]) => chat.setHouses(houses);
  // The plugin's list of a bot's chats (its setup's watchChats), as the daemon's chat-watch routes take it.
  const watcher = tg.host.chatWatchers().get("telegram-plain-group")!;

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

/** A config store over a temp file with workspace work (its DM on another bot), followed by a lock as the daemon wires it. */
async function writtenSetup() {
  const { writeFileSync } = await import("node:fs");
  const { ConfigStore } = await import("../../src/infra/config-store");
  const { WrittenBots, followWrittenConfig } = await import("../../src/app/bot-reservations");
  const file = join(tempDir(), "household.yaml");
  writeFileSync(file, `houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: telegram-dm, token: "777:${"D".repeat(35)}", chat: "1", pets: []}\n`);
  // Telegram's kinds are its plugin's: the written config's bots told apart by the live registry, with it on.
  const registry = bundledRegistry();
  const store = new ConfigStore(file, registry.kinds, []);
  const written = new WrittenBots(registry);
  const reservations = new BotReservations(1_000, (bot) => written.usedBy(bot));
  await followWrittenConfig(store, written, reservations);
  const made = new ChatWatches({ reservations, live: () => undefined, taken: () => [], owners: () => [] });
  stops.push(() => made.stopAll());
  return { store, reservations, made };
}

test("a list queued for a bot while a channel on it is saved never reads it: the lock checks the written config as it grants", async () => {
  const { store, made } = await writtenSetup();
  // The first list's reads end slowly once stopped (its last confirmation), so a second one waits for the lock. They end
  // once the channel is saved, never on a clock: the save goes through the file lock and the disk, which take their time.
  const runs: string[] = [];
  const confirmed = Promise.withResolvers<void>();
  const watcher: WatchChats = async (token, { signal }) => {
    runs.push(token);
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    await confirmed.promise;
    return "stopped";
  };
  await made.start("work", of(watcher, "123456:first-token-of-this-bot-00000000"));
  const queued = made.start("work", of(watcher, "123456:second-token-of-this-bot-0000000")).then(() => "listed", (error: Error) => error.message);
  await Bun.sleep(20); // the second waits for the first to let go
  await store.addChannel("work", { kind: "telegram-plain-group", token: TOKEN, chat: "-42", pets: [] }).finally(() => confirmed.resolve());
  expect(await queued).toBe("workspace work's channel Telegram Bot Group uses this bot now: its groups are not listed here");
  expect(runs).toEqual(["123456:first-token-of-this-bot-00000000"]); // the queued one never read
});

test("an inbox saved on a bot stops a list of it at the write, with no reload", async () => {
  const { store, reservations, made } = await writtenSetup();
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  const id = await made.start("work", of(watcher));
  await waitFor(() => runs.length === 1);
  await store.putInbox("work", { name: "updates", title: "Updates", enabled: true, intervalSeconds: 60, channel: "1", pets: [], source: { kind: "telegram-bot", token: TOKEN } } as never, true);
  expect(made.status("work", id)).toMatchObject({ status: "ended", note: "a channel or inbox of this bot was saved" });
  await waitFor(() => reservations.holderOf(BOT) === undefined);
  expect(runs[0]!.ended).toBe(true);
  await expect(made.start("work", of(watcher))).rejects.toThrow("workspace work's inbox updates uses this bot now");
});

test("a list ends at once, but the bot goes only once its reads have been let go by their transport, or at the cap (tg-release review, round 3)", async () => {
  // Load-proof: what must not wait is checked by order (the close is over while the bot is still held), what must wait
  // by lower bounds (a timer never fires early), and the upper bounds are generous yet short of what they tell apart.
  for (const settles of [true, false]) {
    // Settling: a cap far away (it must not be what lets go); never settling: a cap of 2 s.
    const cap = settles ? 60_000 : 2_000;
    const { made, reservations } = watches(undefined, [], cap);
    let letGo!: () => void;
    const transport = new Promise<void>((resolve) => { letGo = resolve; });
    const watcher: WatchChats = async (_token, { signal, settled }) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      settled?.(transport); // its last read still on the way when it ends
      return "stopped";
    };
    const id = await made.start("work", of(watcher));
    const started = Date.now();
    await made.stop("work", id);
    // The form's close is over, and the bot still held: it waited on none of it.
    expect([settles, reservations.holderOf(BOT)?.kind]).toEqual([settles, "watch"]);
    let letGoAt = Number.POSITIVE_INFINITY;
    if (settles) setTimeout(() => { letGoAt = Date.now(); letGo(); }, 150);
    const release = await reservations.hold(BOT, { kind: "channel", words: () => "workspace work's channel DM" }, AbortSignal.timeout(30_000));
    const now = Date.now();
    const granted = now - started;
    // Let go: once its transport did, long before the cap; never let go: at the cap, not before.
    expect([settles, settles ? now >= letGoAt && granted < cap / 2 : granted >= cap - 50 && granted < cap * 10]).toEqual([settles, true]);
    release!();
  }
}, 60_000);

test("a stop waits for a watcher slow to return only within its one deadline, counted from the stop's start (review r2, 2)", async () => {
  const cleanup = Promise.withResolvers<void>();
  const watcher: WatchChats = async (_token, { signal, seen }) => {
    seen([]);
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    await cleanup.promise; // its cleanup inline, for as long as it takes
    return "stopped";
  };
  const reservations = new BotReservations();
  const made = new ChatWatches({ reservations, live: () => undefined, taken: () => [], owners: () => [], sweepMs: 5, stopSettleMs: 300 });
  await made.start("work", of(watcher));
  const started = Date.now();
  await made.stopAll();
  const waited = Date.now() - started;
  expect(waited).toBeGreaterThanOrEqual(250);
  expect(waited).toBeLessThan(3_000);
  expect(reservations.holderOf(BOT)?.kind).toBe("watch"); // its bot still goes by the usual rules: once it has returned
  cleanup.resolve();
  await waitFor(() => reservations.holderOf(BOT) === undefined);
});
