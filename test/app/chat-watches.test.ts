import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { chatWatchers } from "../../src/app/channel-fields";
import { openChannels } from "../../src/app/channels";
import { Chat } from "../../src/app/chat";
import { ChatWatches } from "../../src/app/chat-watches";
import { Dialogs } from "../../src/app/dialogs";
import type { SeenChat } from "../../src/core/channel";
import type { ChannelConfig, WatchChats } from "../../src/core/channels";
import type { House } from "../../src/core/household";
import { NotFoundError } from "../../src/infra/config-store";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeTelegram } from "../fake-telegram";
import { tempDir, waitFor } from "../helpers";

const TOKEN = "123456:secret-part-of-the-token-0000000";
const OLEG = 100200300;
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const sameBot = (token: string) => (theirs: string) => theirs.split(":")[0] === token.split(":")[0];

/** A watcher that says `chats` at once and then reads until stopped; what it was asked, and whether it is still reading. */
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

function watches(live: (house: string) => SeenChat[] | undefined = () => undefined, taken: string[] = []) {
  let now = 1_000_000;
  const made = new ChatWatches({ live: (house) => live(house), taken: () => taken, now: () => now, sweepMs: 5 });
  stops.push(() => made.stopAll());
  return { made, advance: (ms: number) => (now += ms) };
}

const group = (id: string, title: string, at = 1): SeenChat => ({ id, title, type: "group", at });

test("a bot a channel of the workspace runs is not read again: the list is what its channels see", async () => {
  const { watcher, runs } = fakeWatcher();
  const { made } = watches(() => [group("-42", "Family")]);
  const id = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  expect(made.status("work", id)).toEqual({ status: "live", chats: [{ id: "-42", title: "Family", type: "group", at: 1 }] });
  expect(runs).toEqual([]); // no second reader
});

test("a bot no channel runs is watched: its groups, titles safe to show, those the workspace is in already left out; never its token", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Pay‮yap\nnow", 3), group("-2", "Taken", 2), group("-3", "x".repeat(300), 1)]);
  const { made } = watches(() => undefined, ["-2"]);
  const id = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  await waitFor(() => made.status("work", id).chats.length > 0);
  const view = made.status("work", id);
  expect(view.status).toBe("watching");
  expect(view.chats.map((chat) => chat.id)).toEqual(["-1", "-3"]);
  expect(view.chats[0]!.title).toBe("Pay⟨U+202E⟩yap now");
  expect([...view.chats[1]!.title]).toHaveLength(80);
  expect(JSON.stringify(view)).not.toContain("secret-part");
  expect(runs).toHaveLength(1);
  expect(runs[0]!.token).toBe(TOKEN);
  // Another workspace's question about it finds nothing.
  expect(() => made.status("home", id)).toThrow(NotFoundError);
  await made.stop("work", id);
  expect(runs[0]!.ended).toBe(true);
  expect(() => made.status("work", id)).toThrow(NotFoundError);
});

test("a watch that fails says why, with the token taken out of whatever its messenger said", async () => {
  const { watcher } = fakeWatcher([], new Error(`refused for ${TOKEN} (secret-part-of-the-token-0000000)`));
  const { made } = watches();
  const id = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  await waitFor(() => made.status("work", id).status === "failed");
  const view = made.status("work", id);
  expect(view.error).toContain("refused for");
  expect(view.error).not.toContain("secret-part");
});

test("one watch per bot; a channel of the bot about to be saved, or opened by a reload, stops it first, waiting for its reads to end", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  const { made } = watches();
  const first = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  const second = await made.start("work", "123456:another-token-of-the-same-bot-000", sameBot(TOKEN), watcher);
  expect(runs[0]!.ended).toBe(true);
  expect(() => made.status("work", first)).toThrow(NotFoundError);
  await made.release("123456:yet-another-token-of-that-bot-0000");
  expect(runs[1]!.ended).toBe(true);
  expect(made.status("work", second).status).toBe("ended");
  const third = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  await made.yieldTo([{ name: "home", channels: [{ token: TOKEN }] }]); // another workspace's: not this one's channel
  expect(runs[2]!.ended).toBe(false);
  await made.yieldTo([{ name: "work", channels: [{ token: "999:other-bot-token-000000000000000000" }, { token: TOKEN }] }]);
  expect(runs[2]!.ended).toBe(true);
  expect(made.status("work", third).status).toBe("ended");
});

test("a watch nobody asks about stops reading (the form closed), and is forgotten later; one whose bot a channel runs now shows that channel's view", async () => {
  const { watcher, runs } = fakeWatcher([group("-1", "Family")]);
  let live: SeenChat[] | undefined;
  const { made, advance } = watches(() => live);
  const idle = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  advance(31_000);
  await waitFor(() => runs[0]!.ended);
  expect(made.status("work", idle).status).toBe("ended");
  advance(6 * 60_000);
  await Bun.sleep(30); // a few sweeps (asking would count as being asked about)
  expect(() => made.status("work", idle)).toThrow(NotFoundError);
  const asked = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  live = [group("-9", "Work")];
  expect(made.status("work", asked)).toMatchObject({ status: "live", chats: [{ id: "-9", title: "Work" }] });
  await waitFor(() => runs[1]!.signal.aborted);
  live = undefined; // its channel went: nothing reads the bot now
  expect(made.status("work", asked).status).toBe("ended");
});

test("with the daemon's chat: a running channel's bot is listed from its poller only, and a watch of a new bot yields to its channel before that polls", async () => {
  const records = new SqliteStore(":memory:");
  stops.push(() => records.close());
  const api = fakeTelegram(TOKEN);
  stops.push(api.stop);
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const delivery = { send: () => ({ activity: "idle" as const, queued: 1 }), answered: () => {}, interrupt: async () => ({ status: "idle" as const }), reject: () => true };
  const chat = new Chat(delivery, openChannels({ state: records, events, telegramApi: api.url }), events, new Dialogs(events), records);
  stops.push(() => chat.stop());
  const made = new ChatWatches({ live: (house, same) => chat.seenChats(house, same), taken: () => [] });
  stops.push(() => made.stopAll());
  const dm: ChannelConfig = { kind: "telegram-dm", token: TOKEN, chat: String(OLEG), pets: ["sibling"] };
  const house = (channels: ChannelConfig[]): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [{ platform: "telegram", id: String(OLEG) }] }, channels });
  const watcher = chatWatchers(api.url).get("telegram-plain-group")!;
  /** Each getUpdates by who made it: the channel's poller asks for presses too, a watch does not. */
  const readers = () => api.sent("getUpdates").map((call) => (call.allowed_updates?.includes("callback_query") ? "poller" : call.allowed_updates ? "watch" : "confirm"));

  // A new bot, no channel yet: the daemon watches it, and sees the group it is added to.
  await chat.setHouses([house([])]);
  api.push({ my_chat_member: { chat: { id: -42, type: "group", title: "Family" } as { id: number }, date: 100, new_chat_member: { status: "member" } } });
  const id = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  await waitFor(() => made.status("work", id).chats.length === 1);
  expect(made.status("work", id)).toMatchObject({ status: "watching", chats: [{ id: "-42", title: "Family" }] });
  // Its channel is saved: the watch ends (what it read confirmed) before the channel's poller asks once.
  const next = house([dm]);
  await made.yieldTo([next]);
  await chat.setHouses([next]);
  await waitFor(() => readers().includes("poller"));
  const order = readers();
  expect(order.slice(order.indexOf("poller")).every((reader) => reader === "poller")).toBe(true);
  expect(order.at(order.indexOf("poller") - 1)).toBe("confirm");
  // From now the bot's groups come from its poller; a new list of it reads nothing itself.
  api.push({ message: { message_id: 1, date: 200, chat: { id: -1001, type: "supergroup", title: "Work", is_forum: true } as { id: number }, from: { id: OLEG, first_name: "Oleg" }, text: "hi" } });
  const again = await made.start("work", TOKEN, sameBot(TOKEN), watcher);
  await waitFor(() => made.status("work", again).chats.length === 1);
  expect(made.status("work", again)).toEqual({ status: "live", chats: [{ id: "-1001", title: "Work", type: "group with topics", at: 200_000 }] });
  const polled = readers().length;
  await Bun.sleep(50);
  expect(readers().slice(polled).every((reader) => reader === "poller")).toBe(true);
});
