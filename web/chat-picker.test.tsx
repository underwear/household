import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatPickList, ChatPickSession, chatFieldAfter, type ChatPickState, type ChatWatchCalls, type PickClock } from "./components/chat-picker";
import { ChannelDialog } from "./components/channels";
import { telegramDm, telegramPlainGroup } from "../src/channel-adapters/telegram/kind";
import type { ChatWatchView, WorkspaceView } from "./api";

/** Timers that run when the test says: each by its delay, in order. */
function fakeClock() {
  let next = 0;
  const timers = new Map<number, { run: () => void; ms: number }>();
  const clock: PickClock = {
    setTimeout: (run, ms) => (timers.set(++next, { run, ms }), next),
    clearTimeout: (handle) => void timers.delete(handle as number),
  };
  /** Runs the timers due now (those of `ms`), as they were set. */
  const tick = async (ms: number) => {
    for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.run(); }
    await Bun.sleep(1);
  };
  return { clock, timers, tick };
}

/** The daemon's side: every call recorded; reads answered from `views`, the last one again once they run out. */
function fakeCalls(views: ChatWatchView[], refuse?: string) {
  const calls: string[] = [];
  let made = 0;
  const reads = [...views];
  const daemon: ChatWatchCalls = {
    start: async (token) => {
      calls.push(`start ${token}`);
      if (refuse) throw new Error(refuse);
      return { id: `w${++made}`, bot: "@family_bot" };
    },
    read: async (id) => (calls.push(`read ${id}`), reads.length > 1 ? reads.shift()! : reads[0]!),
    stop: async (id) => void calls.push(`stop ${id}`),
  };
  return { daemon, calls };
}

const family = { id: "-42", title: "Family", type: "group", at: 1, byOwner: true };

test("the list of a bot's groups starts once the token rests, is read again while the daemon watches, and stops once it ended", async () => {
  const { clock, timers, tick } = fakeClock();
  const { daemon, calls } = fakeCalls([{ status: "watching", chats: [] }, { status: "watching", chats: [family] }, { status: "ended", chats: [family] }]);
  const shown: ChatPickState[] = [];
  const session = new ChatPickSession(daemon, (state) => shown.push(state), clock);
  session.typed("4242:");
  session.typed(" 4242:token ");
  expect(calls).toEqual([]); // still typing
  await tick(700);
  expect(calls).toEqual(["start 4242:token", "read w1"]);
  await tick(2000);
  await tick(2000);
  expect(calls).toEqual(["start 4242:token", "read w1", "read w1", "read w1"]);
  expect(timers.size).toBe(0); // ended: no more reads
  expect(shown.map((state) => state.phase)).toEqual(["starting", "starting", "starting", "shown", "shown", "shown"]);
  expect(shown.at(-1)).toEqual({ phase: "shown", bot: "@family_bot", status: "ended", chats: [family] });
  // Look again: the same token's list once more.
  session.again();
  await Bun.sleep(1);
  expect(calls.slice(-2)).toEqual(["start 4242:token", "read w2"]);
  session.close();
  expect(calls.at(-1)).toBe("stop w2");
});

test("another token ends the list of the one before (a late answer of it dropped); an empty one shows nothing; closing the form ends the daemon's list", async () => {
  const { clock, timers, tick } = fakeClock();
  const { daemon, calls } = fakeCalls([{ status: "live", chats: [family] }]);
  const shown: ChatPickState[] = [];
  const session = new ChatPickSession(daemon, (state) => shown.push(state), clock);
  session.typed("4242:first");
  await tick(700);
  expect(calls).toEqual(["start 4242:first", "read w1"]);
  expect(timers.size).toBe(1); // a channel runs the bot: its view is read again too
  expect(shown.at(-1)).toMatchObject({ phase: "shown", chats: [family] });
  session.typed("4343:second");
  expect(calls.at(-1)).toBe("stop w1");
  // The first token's groups go at once: nothing of another bot's to pick while the new one rests.
  expect(shown.at(-1)).toEqual({ phase: "starting" });
  expect(timers.size).toBe(1); // only the new token's wait
  session.typed("");
  expect(shown.at(-1)).toEqual({ phase: "idle" });
  expect(timers.size).toBe(0);
  session.typed("4343:second");
  await tick(700);
  session.close();
  expect(calls.slice(-3)).toEqual(["start 4343:second", "read w2", "stop w2"]);
  expect(timers.size).toBe(0);
  const refused = fakeCalls([], "@fake_bot is workspace home's bot, and a bot serves one workspace");
  const states: ChatPickState[] = [];
  const other = new ChatPickSession(refused.daemon, (state) => states.push(state), clock);
  other.typed("4242:token");
  await tick(700);
  expect(states.at(-1)).toEqual({ phase: "refused", error: "@fake_bot is workspace home's bot, and a bot serves one workspace" });
});

test("the groups are a choice that fills the chat field; a title shows as its text, never as markup", () => {
  const state: ChatPickState = { phase: "shown", bot: "@family_bot", status: "watching", chats: [{ id: "-1001", title: "<img src=x onerror=alert(1)> Work⟨U+202E⟩", type: "group with topics", at: 2, byOwner: true }, family, { id: "-5", title: "", type: "group", at: 0, byOwner: false }] };
  const html = renderToStaticMarkup(<ChatPickList state={state} chat="-42" onPick={() => {}} again={() => {}} />);
  expect(html).toContain("Add @family_bot to your group, or mention it there");
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; Work⟨U+202E⟩");
  expect(html).not.toContain("<img");
  expect(html).toMatch(/checked=""[^>]*value="-42"|value="-42"[^>]*checked=""/);
  expect(html).toContain("group with topics · -1001 · added by an owner");
  expect(html).toContain("group · -5 · added by someone else");
  expect(html).toContain("(no title)");
  const ended = renderToStaticMarkup(<ChatPickList state={{ ...state, status: "ended", chats: [], note: "a channel of this bot was saved" }} chat="" onPick={() => {}} again={() => {}} />);
  expect(ended).toContain("Stopped looking for @family_bot&#x27;s groups: a channel of this bot was saved.");
  expect(ended).toContain(">Look again<");
  const down = renderToStaticMarkup(<ChatPickList state={{ ...state, status: "not-running", chats: [] }} chat="" onPick={() => {}} again={() => {}} />);
  expect(down).toContain("@family_bot&#x27;s channel isn&#x27;t running yet, so nothing reads the bot now: its groups show here once it does");
  const live = renderToStaticMarkup(<ChatPickList state={{ ...state, status: "live" }} chat="" onPick={() => {}} again={() => {}} />);
  expect(live).toContain("has seen while its channels run");
  const failed = renderToStaticMarkup(<ChatPickList state={{ ...state, status: "failed", error: "Telegram getUpdates failed (409)" }} chat="" onPick={() => {}} again={() => {}} />);
  expect(failed).toContain("could not be listed: Telegram getUpdates failed (409)");
});

test("a new group channel's form offers the bot's groups under its token; an edit, and a kind whose chat is not picked, do not", () => {
  const house = { name: "work", allow: [], owners: [], channels: [], pets: [], features: { scouts: false, preview: false, sideworkers: true, inboxes: false, httpChannels: false } } as unknown as WorkspaceView;
  const form = renderToStaticMarkup(<ChannelDialog house={house} kinds={[telegramPlainGroup]} kind="telegram-plain-group" onClose={() => {}} save={async () => {}} />);
  expect(form).toContain("Enter the bot&#x27;s token to list the groups it is in.");
  const dm = renderToStaticMarkup(<ChannelDialog house={house} kinds={[telegramDm]} kind="telegram-dm" onClose={() => {}} save={async () => {}} />);
  expect(dm).not.toContain("list the groups");
  const channel = { kind: "telegram-plain-group", chat: "-42", name: "Family", ownName: null, pets: [], fields: {}, shown: {}, secrets: {}, platform: "telegram" };
  const edit = renderToStaticMarkup(<ChannelDialog house={house} kinds={[telegramPlainGroup]} channel={channel as never} onClose={() => {}} save={async () => {}} />);
  expect(edit).not.toContain("list the groups");
});

test("a group picked from one token's list goes when the token changes; an id typed by hand stays", () => {
  const picked = chatFieldAfter({ value: "", picked: false }, { picked: "-42" });
  expect(picked).toEqual({ value: "-42", picked: true });
  expect(chatFieldAfter(picked, { token: true })).toEqual({ value: "", picked: false });
  const typed = chatFieldAfter(picked, { typed: "-1001234567890" });
  expect(chatFieldAfter(typed, { token: true })).toEqual({ value: "-1001234567890", picked: false });
  // Picked, then edited by hand: the owner's own now.
  expect(chatFieldAfter(chatFieldAfter(picked, { typed: "-421" }), { token: true })).toEqual({ value: "-421", picked: false });
});

test("a list of a bot whose channel waits to read it goes on asking, and shows the channel's groups once it reads", async () => {
  const { clock, timers, tick } = fakeClock();
  const { daemon, calls } = fakeCalls([{ status: "not-running", chats: [] }, { status: "not-running", chats: [] }, { status: "live", chats: [family] }]);
  const shown: ChatPickState[] = [];
  const session = new ChatPickSession(daemon, (state) => shown.push(state), clock);
  session.typed("4242:token");
  await tick(700);
  expect(shown.at(-1)).toMatchObject({ phase: "shown", status: "not-running" });
  expect(timers.size).toBe(1); // asked again, at the same pace
  await tick(2000);
  expect(shown.at(-1)).toMatchObject({ phase: "shown", status: "not-running" });
  await tick(2000);
  expect(shown.at(-1)).toEqual({ phase: "shown", bot: "@family_bot", status: "live", chats: [family] });
  expect(calls.filter((call) => call.startsWith("read"))).toHaveLength(3);
  session.close();
});
