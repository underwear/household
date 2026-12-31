import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError, type BotView, type ChatEntryView, type ChatPageView } from "./api";
import { chatListOrder, ChatList, agentState, type ChatAgent } from "./components/chat-list";
import { ChatMessage, LocalMessage } from "./components/chat-message";
import { ChatPoller, followAgents, followStates, mergeEntries, type PollClock } from "./components/chat-poll";
import { ChatSession, isSecretCommand, isSecretDraft, sentOutcome, type ChatSessionApi } from "./components/chat-session";
import { ChatScroll, type ScrollBox } from "./components/chat-scroll";
import { followContent, attachSession, problemLine, ChatThread, Composer, composerChange, emptyChatLine, startsSecret, withSecretPrefix, composerField, composerSubmit, EMPTY_COMPOSER, MALFORMED_SECRET, sendsOnKey, botNotice } from "./components/chat-thread";
import { MarkdownRenderer } from "./markdown-renderer";
import { markdownTree } from "./markdown-tree";
import { cardText } from "../src/core/card";
import { plainNodes } from "../src/core/rich-text";
import { ChatNodes, foldsQuote, householdLines, quoteHead } from "./components/chat-body";
import { threadKey } from "./components/chat";
import { ScoutSecretRequests } from "../src/app/scout-secrets";
import type { Scouts } from "../src/app/scouts";
import { cardsFor } from "../src/app/dialog-cards";
import { richNodes } from "../src/core/rich-text";

const flush = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };

/** Timers that run only when told (`advance`), and a clock that moves with them. */
function fakeClock() {
  let now = 0, next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: PollClock & { advance(ms: number): Promise<void>; pending(): number[] } = {
    setTimeout: (run, ms) => { timers.set(++next, { at: now + ms, run }); return next; },
    clearTimeout: (handle) => { timers.delete(handle as number); },
    now: () => now,
    async advance(ms) {
      const until = now + ms;
      await flush();
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        await flush();
      }
      now = until;
    },
    pending: () => [...timers.values()].map((timer) => timer.at - now),
  };
  return clock;
}


const entry = (id: string, text: string, extra: Partial<ChatEntryView> = {}): ChatEntryView => ({ id, at: "2026-12-21T10:00:00.000Z", from: { kind: "bot", name: "owl", title: "Owl" }, place: "own", body: { markup: "plain", text }, ...extra });
const page = (entries: ChatEntryView[], more = false): ChatPageView => ({ channel: { channel: { id: "c9", kind: "web", name: "Web chat", platform: "web", builtin: true, open: true }, writable: true, home: false }, entries, more });
const renderer = () => new MarkdownRenderer(() => { throw new Error("no worker in this test"); }, { setTimeout: () => 0, clearTimeout: () => {} });

/** An API of the chat with what it answers, and what it was asked. */
function fakeApi(overrides: Partial<ChatSessionApi> = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  let incarnation = "i1";
  const api: ChatSessionApi & { calls: typeof calls; replace(next: string): void } = {
    calls,
    replace: (next) => { incarnation = next; },
    chatChannels: async (...args) => { calls.push({ method: "channels", args }); return { name: "owl", title: "Owl", incarnation, channels: [page([]).channel] }; },
    chatMessages: async (...args) => { calls.push({ method: "messages", args: args.slice(0, 3) }); return page([entry("m1", "hello")]); },
    chatSend: async (...args) => { calls.push({ method: "send", args }); return { id: "m2" }; },
    chatPress: async (...args) => { calls.push({ method: "press", args }); return {}; },
    ...overrides,
  };
  return api;
}

test("the composer's /secret: masked as typed (👁 shows it), no autocomplete or spellcheck", () => {
  expect(isSecretDraft("/secret GITHUB_TOKEN abc github.com")).toBe(true);
  expect(isSecretDraft("  /SECRET abc")).toBe(true);
  expect(isSecretDraft("a /secret later")).toBe(false);
  expect(isSecretCommand("/secret x")).toBe(true);
  expect(isSecretCommand("/secret@household_bot x")).toBe(true);
  expect(isSecretCommand("/secretX y")).toBe(false);
  expect(isSecretCommand("secret X y")).toBe(false);
  expect(composerField(true, false)).toEqual({ className: "control chat-input masked", autoComplete: "off", spellCheck: false, autoCorrect: "off", autoCapitalize: "off" });
  expect(composerField(true, true).className).toBe("control chat-input"); // shown with 👁, still no autocomplete
  expect(composerField(true, true).autoComplete).toBe("off");
  expect(composerField(false, false)).toEqual({ className: "control chat-input", autoComplete: "on", spellCheck: true });
  const html = renderToStaticMarkup(<Composer title="Owl" onSend={async () => ({})} />);
  expect(html).toContain("Your words go to Owl as yours. <code>/stop</code> stops it. <code>/secret &lt;name&gt; &lt;value&gt; &lt;domain&gt;</code> stores a secret it never sees.");
  expect(html).toContain(">🔒 Secret</button>");
  expect(html).not.toContain("masked"); // empty: an ordinary field
  // A scout run's chat says where the value goes: into that run's VM.
  expect(renderToStaticMarkup(<Composer title="Shopper" scout onSend={async () => ({})} />)).toContain("<code>/secret &lt;value&gt;</code> answers its request: the value goes into this run&#x27;s own VM.");
  expect(sendsOnKey({ key: "Enter", shiftKey: false })).toBe(true);
  expect(sendsOnKey({ key: "Enter", shiftKey: true })).toBe(false); // a new line
  expect(sendsOnKey({ key: "Enter", shiftKey: false, isComposing: true })).toBe(false);
});

/** The composer's state after typing each of `texts` in turn. */
const typed = (...texts: string[]) => texts.reduce(composerChange, EMPTY_COMPOSER);

test("secret mode is sticky: a broken prefix stays masked and is refused, never sent as words; emptied or sent, it ends", () => {
  // The "/" deleted from a filled /secret: still masked, and sending is refused.
  const broken = typed("/secret X hunter2hunter2 a.com", "secret X hunter2hunter2 a.com");
  expect(broken.secret).toBe(true);
  expect(composerField(broken.secret, broken.revealed).className).toContain("masked");
  expect(composerSubmit(broken)).toEqual({ refuse: MALFORMED_SECRET });
  expect(MALFORMED_SECRET).toBe("This looks like a secret but isn't a /secret command: fix it or clear the field");
  // Mangled in other ways: refused too; put right, it goes as the command.
  expect(composerSubmit(typed("/secret x", "/secretx y z"))).toEqual({ refuse: MALFORMED_SECRET });
  expect(composerSubmit(typed("/secret x", "/secret X v a.com"))).toEqual({ send: "/secret X v a.com" });
  // Pasted first, the prefix typed in front: masked from the moment it starts like one, and only the command is sent.
  const pasted = typed("hunter2hunter2", "/hunter2hunter2", "/secret hunter2hunter2");
  expect(typed("hunter2hunter2").secret).toBe(false);
  expect(pasted.secret).toBe(true);
  expect(composerSubmit(pasted)).toEqual({ send: "/secret hunter2hunter2" });
  expect(composerSubmit(typed("hunter2hunter2", "/secret hunter2hunter2", "hunter2hunter2"))).toEqual({ refuse: MALFORMED_SECRET });
  // 👁 stays as chosen while in secret mode; emptying the field ends the mode, and ordinary words go as they are.
  expect(composerChange({ ...broken, revealed: true }, "secret X").revealed).toBe(true);
  expect(typed("/secret x", "")).toEqual(EMPTY_COMPOSER);
  expect(composerSubmit(typed("/secret x", "", "hello"))).toEqual({ send: "hello" });
  expect(composerSubmit(typed("   "))).toEqual({});
});

test("nothing the composer or the chat holds goes to storage, at any point", async () => {
  const writes: string[] = [];
  const recording = { getItem: () => null, setItem: (key: string, value: string) => { writes.push(`${key}=${value}`); }, removeItem: () => {}, clear: () => {}, key: () => null, length: 0 };
  const saved = { session: Object.getOwnPropertyDescriptor(globalThis, "sessionStorage"), local: Object.getOwnPropertyDescriptor(globalThis, "localStorage") };
  Object.defineProperty(globalThis, "sessionStorage", { value: recording, configurable: true });
  Object.defineProperty(globalThis, "localStorage", { value: recording, configurable: true });
  try {
    renderToStaticMarkup(<Composer title="Owl" onSend={async () => ({})} />);
    composerSubmit(typed("/secret X hunter2hunter2 a.com", "secret X hunter2hunter2 a.com", "hunter2hunter2", "/secret X hunter2hunter2 a.com"));
    const session = new ChatSession("work", "owl", fakeApi({ chatSend: async () => ({ withheld: true as const }) }), fakeClock(), () => {});
    await session.open();
    await session.send("/secret X hunter2hunter2 a.com");
    expect(writes).toEqual([]);
  } finally {
    for (const [name, descriptor] of [["sessionStorage", saved.session], ["localStorage", saved.local]] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
  // And no chat file names a storage at all.
  for (const file of ["chat.tsx", "chat-thread.tsx", "chat-session.ts", "chat-poll.ts", "chat-message.tsx", "chat-list.tsx", "chat-body.tsx"]) {
    expect(await Bun.file(new URL(`./components/${file}`, import.meta.url)).text()).not.toMatch(/sessionStorage|localStorage|indexedDB|document\.cookie/);
  }
});

test("a sent /secret shows only a 🔒 Withheld bubble, never its text, and is never given back to the composer", async () => {
  let answer!: (value: { withheld: true }) => void;
  const api = fakeApi({ chatSend: (...args) => { api.calls.push({ method: "send", args }); return new Promise((done) => { answer = done; }); } });
  const session = new ChatSession("work", "owl", api, fakeClock(), () => {});
  await session.open();
  await flush();
  const sending = session.send("/secret GITHUB_TOKEN ghp_value1234567 github.com");
  // At once, before the daemon answers: withheld, no text.
  expect(session.state.local).toEqual([{ key: "local1", kind: "withheld", after: "m1" }]);
  expect(JSON.stringify(session.state)).not.toContain("ghp_value");
  answer({ withheld: true });
  expect(await sending).toEqual({});
  expect(session.state.local).toEqual([{ key: "local1", kind: "withheld", after: "m1" }]);
  expect(JSON.stringify(session.state)).not.toContain("ghp_value");
  expect(api.calls.find((call) => call.method === "send")!.args).toEqual(["work", "owl", "/secret GITHUB_TOKEN ghp_value1234567 github.com", "i1"]);
  const html = renderToStaticMarkup(<LocalMessage bubble={session.state.local[0]!} />);
  expect(html).toContain("🔒 Withheld");
  expect(html).not.toContain("secret");
  // A /secret that fails is not given back (the owner types it again); ordinary words are.
  const failing = new ChatSession("work", "owl", fakeApi({ chatSend: async () => { throw new ApiError("the daemon answered 500", 500, undefined); } }), fakeClock(), () => {});
  await failing.open();
  expect(await failing.send("/secret abcdefgh12345678")).toEqual({});
  expect(failing.state.local).toEqual([]);
  expect(await failing.send("hi")).toEqual({ restore: "hi" });
});

test("ordinary words show pending until their message is read back", async () => {
  const clock = fakeClock();
  let entries = [entry("m1", "hello")];
  const api = fakeApi({ chatMessages: async () => page(entries) });
  const session = new ChatSession("work", "owl", api, clock, () => {});
  await session.open();
  await flush();
  await session.send("how are you?");
  expect(session.state.local).toEqual([{ key: "local1", kind: "pending", text: "how are you?", id: "m2", after: "m1" }]);
  entries = [entry("m1", "hello"), entry("m2", "how are you?", { from: { kind: "owner" } })];
  await clock.advance(1500);
  expect(session.state.local).toEqual([]);
  expect(session.state.entries.map((each) => each.id)).toEqual(["m1", "m2"]);
});

test("the poll: entries merged by id, every 1.5 s, backing off 3 s then 10 s on errors, stopping after 15 idle minutes", async () => {
  // Merge: read again replaces, earlier pages stay, oldest first; one that reads the same keeps its object.
  const a = entry("m1", "a"), b = entry("m2", "b");
  const merged = mergeEntries([a, b], [entry("m2", "b"), entry("m3", "c")]);
  expect(merged.map((each) => each.id)).toEqual(["m1", "m2", "m3"]);
  expect(merged[1]).toBe(b);
  expect(mergeEntries(merged, [entry("m2", "b", { outcome: "Approved" })])[1]!.outcome).toBe("Approved");
  expect(mergeEntries([entry("m10", "x")], [entry("m9", "y")]).map((each) => each.id)).toEqual(["m9", "m10"]); // by number, not text

  const clock = fakeClock();
  let reads = 0, fail = false;
  const events: string[] = [];
  const poller = new ChatPoller(async () => { reads++; if (fail) throw new Error("down"); return page([]); }, {
    page: () => events.push("page"), failed: (message) => events.push(`failed ${message}`), idle: (idle) => events.push(`idle ${idle}`),
  }, clock);
  poller.start();
  await flush();
  expect(reads).toBe(1);
  expect(clock.pending()).toEqual([1500]);
  await clock.advance(1500);
  expect(reads).toBe(2);
  fail = true;
  await clock.advance(1500);
  expect(reads).toBe(3);
  expect(clock.pending()).toEqual([3000]); // one failure: 3 s
  await clock.advance(3000);
  expect(reads).toBe(4);
  expect(clock.pending()).toEqual([10_000]); // two in a row: 10 s
  await clock.advance(10_000);
  expect(clock.pending()).toEqual([10_000]);
  fail = false;
  await clock.advance(10_000);
  expect(clock.pending()).toEqual([1500]); // back to 1.5 s once it reads
  // Hidden: it waits; shown again: it reads at once.
  poller.visible(false);
  expect(clock.pending()).toEqual([]);
  const hidden = reads;
  await clock.advance(60_000);
  expect(reads).toBe(hidden);
  poller.visible(true);
  await flush();
  expect(reads).toBe(hidden + 1);
  // 15 minutes without input: it stops; input starts it again at once.
  poller.input();
  await clock.advance(15 * 60_000);
  expect(events.at(-1)).toBe("idle true");
  expect(clock.pending()).toEqual([]);
  const stopped = reads;
  await clock.advance(60_000);
  expect(reads).toBe(stopped);
  poller.input();
  await flush();
  expect(events.at(-2)).toBe("idle false");
  expect(reads).toBe(stopped + 1);
  // Stopped: nothing more, and a read under way is cancelled.
  let signal!: AbortSignal;
  const cancelled = new ChatPoller((given) => { signal = given; return new Promise(() => {}); }, { page: () => {}, failed: () => {}, idle: () => {} }, fakeClock());
  cancelled.start();
  cancelled.stop();
  expect(signal.aborted).toBe(true);
});

test("a press sends the message, the button and the token; a 409 swaps in the message as it is now and says so", async () => {
  const notes: string[] = [];
  const card = entry("m4", "Allow github.com?", { from: { kind: "household", as: "card" }, buttons: { rows: [["Allow", "Deny"]], state: "tok-1", pressable: true } });
  const now = { ...card, buttons: { rows: [["Allow for 15 minutes"]], state: "tok-2", pressable: true } };
  const api = fakeApi({
    chatMessages: async () => page([card]),
    chatPress: async (...args) => { api.calls.push({ method: "press", args }); throw new ApiError("this changed since you saw it: here it is now", 409, { error: "…", entry: now }); },
  });
  const session = new ChatSession("work", "owl", api, fakeClock(), (text) => notes.push(text));
  await session.open();
  await flush();
  await session.press(card, 1);
  expect(api.calls.find((call) => call.method === "press")!.args).toEqual(["work", "owl", { message: "m4", index: 1, state: "tok-1" }]);
  expect(session.state.entries[0]).toEqual(now);
  expect(session.state.changed).toBe("m4");
  expect(notes).toEqual(["These buttons changed: look again."]);
  const html = renderToStaticMarkup(<ChatMessage entry={now} renderer={renderer()} recency={0} emojiOf={() => "🦉"} changed />);
  expect(html).toContain(">Allow for 15 minutes</button>");
  expect(html).toContain("These buttons changed: look again.");
  // Stop on the status line: its ref.
  const stopping = fakeApi();
  const other = new ChatSession("work", "owl", stopping, fakeClock(), () => {});
  await other.open();
  await other.stop("web.status-1");
  expect(stopping.calls.find((call) => call.method === "press")!.args).toEqual(["work", "owl", { status: "web.status-1" }]);
});

test("a write refused for another incarnation (409) opens the chat again on the bot made again, and gives the words back", async () => {
  const api = fakeApi();
  api.chatSend = async (...args) => { api.calls.push({ method: "send", args }); throw new ApiError("owl was replaced since this chat was opened: reload it", 409, { error: "…" }); };
  const session = new ChatSession("work", "owl", api, fakeClock(), () => {});
  await session.open();
  await flush();
  api.replace("i2");
  expect(await session.send("still there?")).toEqual({ restore: "still there?" });
  await flush();
  expect(api.calls.filter((call) => call.method === "channels")).toHaveLength(2);
  expect(session.state.incarnation).toBe("i2");
  expect(session.state.notice).toBe("This bot was made again: this is its new conversation. Nothing was sent.");
  expect(session.state.local).toEqual([]);
  expect(session.state.entries.map((each) => each.id)).toEqual(["m1"]);
});

test("messages: the owner's on the right, a bot's under its title, Household's frame only for notices and cards, outside content quoted", () => {
  const draw = (each: ChatEntryView) => renderToStaticMarkup(<ChatMessage entry={each} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
  expect(draw(entry("m1", "hi", { from: { kind: "owner" } }))).toContain('class="chat-msg mine"');
  const bot = draw(entry("m2", "hello"));
  expect(bot).toContain("🦉</span><span class=\"strong\">Owl</span>");
  expect(bot).not.toContain("chat-frame");
  expect(draw(entry("m3", "hey", { from: { kind: "person", name: "Anna", trust: "guest" } }))).toContain('<span class="chip small trust guest">guest</span>');
  // A card: framed; a quote in it is outside content, a code span a value; a quote's code is just code.
  const card = draw(entry("m4", "", { from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: [
    { t: "p", c: [{ t: "text", v: "Folder " }, { t: "code", v: "/work/app" }] },
    { t: "quote", c: [{ t: "text", v: "I need " }, { t: "code", v: "rm -rf" }] },
  ] } }));
  expect(card).toContain('class="chat-frame"');
  expect(card).toContain('<code class="chat-value">/work/app</code>');
  expect(card).toContain('<blockquote class="chat-outside">I need <code>rm -rf</code></blockquote>');
  // Content passed on: quoted under its source, never in the frame.
  const relay = draw(entry("m5", "a VM's words", { from: { kind: "quoted", source: "relay", name: "Household passed on" } }));
  expect(relay).toContain(">Household passed on<");
  expect(relay).toContain('<blockquote class="chat-outside">');
  expect(relay).not.toContain("chat-frame");
  const earlier = draw(entry("m6", "old", { from: { kind: "household", as: "earlier" } }));
  expect(earlier).toContain("Household (earlier)");
  expect(earlier).not.toContain("chat-frame");
  // A body's own code outside a frame stays plain code.
  expect(draw(entry("m7", "", { body: { markup: "nodes", nodes: [{ t: "code", v: "x" }] } }))).toContain("<code>x</code>");
  // Links: the admin's own pages and https only.
  expect(draw(entry("m8", "see", { from: { kind: "household", as: "notice" }, link: { label: "Open", url: "/workspaces/work/scouts/drafts/d1" } }))).toContain('<a href="/workspaces/work/scouts/drafts/d1" class="btn small chat-link">Open</a>');
  expect(draw(entry("m9", "see", { from: { kind: "household", as: "notice" }, link: { label: "Docs", url: "https://example.com/x" } }))).toContain('href="https://example.com/x"');
  for (const url of ["javascript:alert(1)", "/workspaces/../api", "//evil.example", "http://example.com"]) {
    expect(draw(entry("m9", "see", { from: { kind: "household", as: "notice" }, link: { label: "Bad", url } }))).not.toContain("href=");
  }
  // Buttons: pressable ones live, others shown but disabled; outcome and reaction under it.
  const pressed = draw(entry("m10", "Allow?", { from: { kind: "household", as: "card" }, buttons: { rows: [["Yes"]], state: "", pressable: false }, outcome: "Allowed", reaction: "👍" }));
  expect(pressed).toContain('<button type="button" class="btn small" disabled="">Yes</button>');
  expect(pressed).toContain("→ Allowed");
  expect(pressed).toContain("👍");
});

test("the chat list: helpers under their bot, ended scout runs read-only; a bot off or not running says so above the chat", () => {
  const agents: ChatAgent[] = [
    { name: "owl", title: "Owl", emoji: "🤖", role: "bot", incarnation: "i1" },
    { name: "cat", title: "Cat", emoji: "🤖", role: "bot", incarnation: "i2" },
    { name: "owl-scout-1", title: "Shopper", emoji: "🔭", role: "scout", parent: "owl", incarnation: null, ended: true },
    { name: "owl-w", title: "Worker", emoji: "🤖", role: "sideworker", parent: "owl", incarnation: "i3" },
    { name: "stray", title: "Stray", emoji: "🔭", role: "scout", parent: "gone", incarnation: "i4" },
  ];
  expect(chatListOrder(agents).map(({ agent, helper }) => `${helper ? "  " : ""}${agent.name}`)).toEqual(["owl", "  owl-w", "  owl-scout-1", "cat", "stray"]);
  const owl = { name: "owl", emoji: "🦉", state: "running" } as BotView;
  expect(agentState(agents[2]!, [owl])).toEqual({ tone: "off", label: "Finished · read-only" });
  expect(agentState(agents[0]!, [{ ...owl, enabled: false }]).label).toBe("Disabled");
  const html = renderToStaticMarkup(<ChatList house="work" agents={agents} pets={[owl]} current="owl" />);
  expect(html).toContain('href="/workspaces/work/chat/owl" class="chat-agent current" aria-current="page"');
  expect(html).toContain('class="chat-agent helper ended"');
  expect(html).toContain("Scout run · Finished · read-only");
  expect(html).toContain(">🔭</span>"); // a scout run's own emoji, as the chat lists it
  expect(botNotice({ title: "Owl", state: "running", enabled: false })).toBe("Owl is disabled: what you write waits until you enable it.");
  expect(botNotice({ title: "Owl", state: "exited" })).toBe("Owl's VM is not running (stopped): what you write waits until it starts.");
  expect(botNotice({ title: "Owl", state: "running" })).toBeUndefined();
});

const owlBot: BotView = { name: "owl", title: "Owl", ownTitle: "Owl", display: "🦉 Owl", emoji: "🦉", ownEmoji: "🦉", aliases: [], agent: "a", model: "m", settings: {}, mode: null, key: "k", problem: null, state: "running" };

test("a conversation: its messages a polite live log, the composer for a bot, read-only for an ended scout run", () => {
  const agent: ChatAgent = { name: "owl", title: "Owl", emoji: "🤖", role: "bot", incarnation: "i1" };
  const html = renderToStaticMarkup(<ChatThread house="work" agent={agent} pet={owlBot} emoji="🦉" emojiOf={() => "🦉"} renderer={renderer()} notify={() => {}} />);
  expect(html).toContain('class="chat-log" role="log" aria-live="polite" aria-label="Messages with Owl"');
  expect(html).toContain('<a href="/workspaces/work/bots/owl" class="btn small">Bot page</a>');
  expect(html).toContain('aria-label="Message to Owl"');
  const ended = renderToStaticMarkup(<ChatThread house="work" agent={{ name: "run-1", title: "Shopper", emoji: "🔭", role: "scout", parent: "owl", incarnation: null, ended: true }} emoji="🧭" emojiOf={() => "🧭"} renderer={renderer()} notify={() => {}} />);
  expect(ended).toContain("This scout run has ended: its chat can be read, not written to.");
  expect(ended).not.toContain("<textarea");
  expect(renderToStaticMarkup(<ChatThread house="work" agent={agent} pet={{ ...owlBot, enabled: false }} emoji="🦉" emojiOf={() => "🦉"} renderer={renderer()} notify={() => {}} />))
    .toContain("Owl is disabled: what you write waits until you enable it.");
});

test("a write's outcome as the daemon answers it (id, withheld, rejected, dropped): a dropped one gives the words back and says so", async () => {
  expect(sentOutcome({ id: "m2" })).toBe("delivered");
  expect(sentOutcome({ withheld: true })).toBe("withheld");
  expect(sentOutcome({ rejected: true })).toBe("rejected");
  expect(sentOutcome({ dropped: true })).toBe("dropped");
  const notes: string[] = [];
  const session = new ChatSession("work", "owl", fakeApi({ chatSend: async () => ({ dropped: true as const }) }), fakeClock(), (text) => notes.push(text));
  await session.open();
  expect(await session.send("hello?")).toEqual({ restore: "hello?" });
  expect(session.state.local).toEqual([]);
  expect(notes).toEqual(["Not passed on to the bot: nothing was sent."]);
  // A /secret the daemon dropped is not given back.
  const secret = new ChatSession("work", "owl", fakeApi({ chatSend: async () => ({ dropped: true as const }) }), fakeClock(), () => {});
  await secret.open();
  expect(await secret.send("/secret abcdefgh12345678")).toEqual({});
  expect(secret.state.local).toEqual([]);
});

test("a dialog card (Household's HTML, the bot's words in a quote) draws in Household's frame with the bot's words as outside content; finished, it presses nothing", () => {
  const cards = [
    ...cardsFor("🦉 Owl", { kind: "plan", plan: "1. Read <b>the</b> code\n2. `rm -rf build`" }),
    ...cardsFor("🦉 Owl", { kind: "questions", questions: [{ text: "Which one?", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] }),
    ...cardsFor("🦉 Owl", { kind: "permission", tool: "Bash", detail: "rm -rf /tmp/x" }, 30_000),
  ];
  expect(cards).toHaveLength(3);
  for (const card of cards) {
    const live = entry("m20", "", { from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: richNodes(card.text) }, buttons: { rows: card.choices, state: "tok", pressable: true } });
    const html = renderToStaticMarkup(<ChatMessage entry={live} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
    expect(html).toContain('class="chat-frame"');
    const quoted = /<blockquote class="chat-outside">([\s\S]*?)<\/blockquote>/.exec(html);
    expect(quoted).not.toBeNull();
    // Household's own words stay outside the quote; the bot's inside it, escaped, never as markup or values.
    expect(html.slice(0, quoted!.index)).toContain("Owl asks");
    expect(quoted![1]).not.toContain("chat-value");
    expect(html).not.toContain("<b>the</b>");
    const finished = renderToStaticMarkup(<ChatMessage entry={{ ...live, buttons: { ...live.buttons!, pressable: false, state: "" } }} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
    expect(finished).not.toMatch(/<button type="button" class="btn small">/);
    expect(finished).toMatch(/<button type="button" class="btn small" disabled="">/);
  }
  expect(renderToStaticMarkup(<ChatMessage entry={entry("m21", "", { from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: richNodes(cards[0]!.text) } })} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />)).toContain("Read &lt;b&gt;the&lt;/b&gt; code");
});

/** An API over a conversation of `messages` (m1 oldest), paged as the daemon pages it: 50 at most, `before` reads back. */
function conversation(messages: ChatEntryView[]) {
  const reads: (string | undefined)[] = [];
  const api = fakeApi({
    chatMessages: async (_house, _pet, read) => {
      reads.push(read.before);
      const end = read.before === undefined ? messages.length : messages.findIndex((each) => each.id === read.before);
      const start = Math.max(0, end - (read.limit ?? 50));
      return page(messages.slice(start, end), start > 0);
    },
  });
  return { api, reads, messages };
}
const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => entry(`m${from + at}`, `message ${from + at}`));

test("59 messages while the tab was hidden: the poll reads back to the newest shown, so none is left out", async () => {
  const clock = fakeClock();
  const chat = conversation(numbered(1, 1));
  const session = new ChatSession("work", "owl", chat.api, clock, () => {});
  await session.open();
  await flush();
  expect(session.state.entries.map((each) => each.id)).toEqual(["m1"]);
  session.visible(false);
  chat.messages.push(...numbered(2, 60));
  await clock.advance(60_000);
  session.visible(true);
  await clock.advance(10);
  expect(session.state.entries.map((each) => each.id)).toEqual(numbered(1, 60).map((each) => each.id));
  expect(chat.reads.slice(-2)).toEqual([undefined, "m11"]); // the newest page, then back from its oldest
  expect(session.state.more).toBe(false);
});

test("a gap too long to read back starts the chat from the newest, with Load earlier for the rest; Load earlier sets more", async () => {
  const clock = fakeClock();
  const chat = conversation(numbered(1, 1));
  const session = new ChatSession("work", "owl", chat.api, clock, () => {});
  await session.open();
  await flush();
  session.visible(false);
  chat.messages.push(...numbered(2, 700));
  session.visible(true);
  await clock.advance(10);
  const ids = session.state.entries.map((each) => each.id);
  expect(ids[0]).not.toBe("m1"); // no unreachable gap: the old one is gone, and Load earlier goes on from here
  expect(ids.at(-1)).toBe("m700");
  expect(session.state.more).toBe(true);
  // Load earlier: what it says about "more" stands, and a poll does not undo it.
  const small = conversation(numbered(1, 120));
  const paged = new ChatSession("work", "owl", small.api, clock, () => {});
  await paged.open();
  await flush();
  expect(paged.state.more).toBe(true);
  await paged.loadEarlier();
  expect(paged.state.entries[0]!.id).toBe("m21");
  expect(paged.state.more).toBe(true);
  await paged.loadEarlier();
  expect(paged.state.entries[0]!.id).toBe("m1");
  expect(paged.state.more).toBe(false);
  await clock.advance(1500);
  expect(paged.state.more).toBe(false);
  expect(paged.state.entries).toHaveLength(120);
});

test("a read that started before a press came back is dropped, and a fresh one follows: an old page never undoes a 409", async () => {
  const clock = fakeClock();
  const card = entry("m4", "Allow github.com?", { from: { kind: "household", as: "card" }, buttons: { rows: [["Allow", "Deny"]], state: "tok-1", pressable: true } });
  const now = { ...card, buttons: { rows: [["Allow for 15 minutes"]], state: "tok-2", pressable: true } };
  let current = card;
  const held: ((view: ChatPageView) => void)[] = [];
  const api = fakeApi({
    chatMessages: () => new Promise((done) => { held.push(done); }),
    chatPress: async () => { current = now; throw new ApiError("this changed since you saw it: here it is now", 409, { entry: now }); },
  });
  const session = new ChatSession("work", "owl", api, clock, () => {});
  await session.open();
  held.shift()!(page([card]));
  await flush();
  await clock.advance(1500); // a poll starts, and waits
  expect(held).toHaveLength(1);
  const stale = held.shift()!;
  await session.press(card, 0);
  expect(session.state.entries[0]).toEqual(now);
  stale(page([card])); // the old read answers late, with the old buttons
  await flush();
  expect(session.state.entries[0]).toEqual(now);
  expect(held).toHaveLength(1); // and a fresh read is under way at once
  held.shift()!(page([current]));
  await flush();
  expect(session.state.entries[0]).toEqual(now);
});

test("a chat that cannot open tries again (3 s, then 10 s); a scout run that ends while open turns read-only", async () => {
  const clock = fakeClock();
  let fails = 2;
  const api = fakeApi();
  const channels = api.chatChannels;
  api.chatChannels = async (...args) => { if (fails-- > 0) throw new Error("the daemon is restarting"); return channels(...args); };
  const session = new ChatSession("work", "owl", api, clock, () => {});
  await session.open();
  expect(session.state.status).toBe("failed");
  expect(session.state.problem).toBe("the daemon is restarting");
  expect(clock.pending()).toEqual([3000]);
  await clock.advance(3000);
  expect(clock.pending()).toEqual([10_000]);
  await clock.advance(10_000);
  expect(session.state.status).toBe("ready");
  expect(session.state.problem).toBeUndefined();
  expect(session.state.writable).toBe(true);
  // A 409 reopen whose read fails is tried again too, and then says the bot was made again.
  let down = true;
  const reopening = fakeApi();
  const read = reopening.chatChannels;
  reopening.chatChannels = async (...args) => { if (reopening.calls.some((call) => call.method === "send") && down) { down = false; throw new Error("down"); } return read(...args); };
  reopening.chatSend = async () => { throw new ApiError("owl was replaced since this chat was opened: reload it", 409, {}); };
  const again = new ChatSession("work", "owl", reopening, clock, () => {});
  await again.open();
  await flush();
  reopening.calls.push({ method: "send", args: [] });
  reopening.replace("i2");
  await again.send("hi");
  expect(again.state.status).toBe("failed");
  await clock.advance(3000);
  expect(again.state.incarnation).toBe("i2");
  expect(again.state.notice).toBe("This bot was made again: this is its new conversation. Nothing was sent.");
  // Writable as each page says: a run that ended meanwhile.
  let writable = true;
  const scout = fakeApi({ chatMessages: async () => ({ ...page([]), channel: { ...page([]).channel, writable } }) });
  const run = new ChatSession("work", "run-1", scout, clock, () => {});
  await run.open();
  await flush();
  expect(run.state.writable).toBe(true);
  writable = false;
  await clock.advance(1500);
  expect(run.state.writable).toBe(false);
});

test("a /secret refused for another incarnation (409) is not given back; back to the tab after 15 minutes reads at once", async () => {
  const api = fakeApi({ chatSend: async () => { throw new ApiError("owl was replaced since this chat was opened: reload it", 409, {}); } });
  const session = new ChatSession("work", "owl", api, fakeClock(), () => {});
  await session.open();
  await flush();
  expect(await session.send("/secret X hunter2hunter2 a.com")).toEqual({});
  expect(JSON.stringify(session.state)).not.toContain("hunter2");
  // Visible again counts as input: no "Paused" over old messages.
  const clock = fakeClock();
  let reads = 0;
  const idle: boolean[] = [];
  const poller = new ChatPoller(async () => { reads++; return page([]); }, { page: () => {}, failed: () => {}, idle: (each) => idle.push(each) }, clock);
  poller.start();
  await flush();
  poller.visible(false);
  await clock.advance(20 * 60_000);
  poller.visible(true);
  await flush();
  expect(idle).toEqual([]);
  expect(reads).toBe(2);
});

test("a session is tied to the tab while its bot is open, and closed when another bot opens", async () => {
  const listeners = { window: new Map<string, () => void>(), document: new Map<string, () => void>() };
  const target = (map: Map<string, () => void>) => ({
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject | null) => { map.set(type, listener as () => void); },
    removeEventListener: (type: string) => { map.delete(type); },
  });
  const doc = { ...target(listeners.document), visibilityState: "visible" };
  const clock = fakeClock();
  const api = fakeApi();
  const session = new ChatSession("work", "owl", api, clock, () => {});
  const detach = attachSession(session, { window: target(listeners.window), document: doc });
  await flush();
  expect([...listeners.window.keys()]).toEqual(["keydown", "pointerdown", "wheel", "touchstart"]);
  expect([...listeners.document.keys()]).toEqual(["visibilitychange"]);
  const reads = () => api.calls.filter((call) => call.method === "messages").length;
  await clock.advance(1500);
  const before = reads();
  expect(before).toBe(2);
  detach(); // another bot opens
  expect(listeners.window.size + listeners.document.size).toBe(0);
  await clock.advance(60_000);
  expect(reads()).toBe(before);
  expect(clock.pending()).toEqual([]);
});

test("a Household card too long to show draws its one line in Household's frame, its buttons disabled; a malformed /secret the daemon withheld shows nothing of it", async () => {
  const { TOO_LONG } = await import("../src/app/chat-views");
  const long = entry("m30", "", { from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: [{ t: "p", c: [{ t: "text", v: TOO_LONG }] }] }, buttons: { rows: [["Allow", "Deny"]], state: "", pressable: false } });
  const html = renderToStaticMarkup(<ChatMessage entry={long} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
  expect(html).toContain('class="chat-frame"');
  expect(html).toContain(TOO_LONG.replaceAll("'", "&#x27;"));
  expect(html).not.toContain("chat-outside");
  expect(html).toContain('<button type="button" class="btn small" disabled="">Allow</button>'); // too long to review: never pressable (D-50)
  expect(html).not.toMatch(/<button type="button" class="btn small">/);
  // Sent by hand (not through the composer, which refuses it): the daemon withholds it, and the chat echoes nothing.
  const session = new ChatSession("work", "owl", fakeApi({ chatSend: async () => ({ withheld: true as const }) }), fakeClock(), () => {});
  await session.open();
  await flush();
  expect(await session.send("/secretqa hunter2hunter2")).toEqual({});
  expect(session.state.local.map((bubble) => bubble.kind)).toEqual(["withheld"]);
  expect(JSON.stringify(session.state)).not.toContain("hunter2");
});

test("secret mode starts at the prefix: /Secret:x is masked at once and stays so with its prefix deleted; a pasted path is words", () => {
  // A one-word malformed /secret: masked from its first character, spellcheck off; the prefix deleted: still masked; refused.
  const oneWord = typed("/Secret:synthetic-value");
  expect(oneWord.secret).toBe(true);
  expect(composerField(oneWord.secret, oneWord.revealed)).toMatchObject({ className: "control chat-input masked", spellCheck: false, autoComplete: "off" });
  const stripped = composerChange(oneWord, "synthetic-value");
  expect(stripped.secret).toBe(true);
  expect(composerField(stripped.secret, stripped.revealed).className).toContain("masked");
  expect(composerSubmit(oneWord)).toEqual({ refuse: MALFORMED_SECRET });
  expect(composerSubmit(stripped)).toEqual({ refuse: MALFORMED_SECRET });
  // Letter by letter: masked from "/secret" on.
  let state = EMPTY_COMPOSER;
  for (const text of ["/", "/s", "/se", "/sec", "/secr", "/secre"]) { state = composerChange(state, text); expect([text, state.secret]).toEqual([text, false]); }
  state = composerChange(state, "/secret");
  expect(state.secret).toBe(true);
  // Malformed text is refused even outside the mode.
  expect(composerSubmit({ text: "/secretqa hunter2hunter2", secret: false, revealed: false })).toEqual({ refuse: MALFORMED_SECRET });
  // A path: pasted whole it is words, never masked or refused; typed letter by letter it passes "/secret" and stays
  // masked (the safe side), and sending it is refused: empty the field and paste it.
  const path = "/secrets/config.ts should change";
  expect(typed(path).secret).toBe(false);
  expect(composerSubmit(typed(path))).toEqual({ send: path });
  expect(isSecretDraft(path)).toBe(false); // sent, it shows as words, not as "Withheld"
  let letters = EMPTY_COMPOSER;
  for (let at = 1; at <= path.length; at++) letters = composerChange(letters, path.slice(0, at));
  expect(letters.secret).toBe(true);
  expect(composerSubmit(letters)).toEqual({ refuse: MALFORMED_SECRET });
  expect(composerSubmit(composerChange(composerChange(letters, ""), path))).toEqual({ send: path }); // the way out
  // A real secret draft edited into a path: still masked and refused.
  const edited = typed("/secret X hunter2hunter2 a.com", "/secrets/X hunter2hunter2 a.com");
  expect(edited.secret).toBe(true);
  expect(composerSubmit(edited)).toEqual({ refuse: MALFORMED_SECRET });
  // 🔒 Secret puts the prefix in front of what is there, once.
  expect(withSecretPrefix("")).toBe("/secret ");
  expect(withSecretPrefix("  hunter2hunter2")).toBe("/secret hunter2hunter2");
  expect(withSecretPrefix("/secret X v a.com")).toBe("/secret X v a.com");
  expect(typed(withSecretPrefix("hunter2hunter2")).secret).toBe(true);
  expect(startsSecret("/secret")).toBe(true);
});

test("a new conversation says where a secret goes, by who it is with: a bot never sees it, a scout run's VM gets it", () => {
  expect(emptyChatLine({ title: "Owl", role: "bot" }, "🦉")).toBe("Talk to 🦉 Owl here: no messenger needed. To give it a secret, use 🔒 Secret: the value never reaches the bot or the chat.");
  const scout = emptyChatLine({ title: "Shopper", role: "scout" }, "🧭");
  expect(scout).toContain("the value goes into this run's own VM");
  expect(scout).not.toContain("never reaches the bot");
});

test("a Load earlier answer that comes after the chat started over from the newest is dropped: no gap", async () => {
  const clock = fakeClock();
  const messages = numbered(1, 120);
  let hold: ((view: ChatPageView) => void) | undefined;
  const chat = conversation(messages);
  const read = chat.api.chatMessages;
  chat.api.chatMessages = (house, pet, page, signal) => page.before === "m71" ? new Promise((done) => { hold = done; }) : read(house, pet, page, signal);
  const session = new ChatSession("work", "owl", chat.api, clock, () => {});
  await session.open();
  await flush();
  const loading = session.loadEarlier();
  expect(session.state.loadingEarlier).toBe(true);
  // Meanwhile 700 more came while hidden: the poll starts over from the newest.
  session.visible(false);
  messages.push(...numbered(121, 820));
  session.visible(true);
  await clock.advance(10);
  const restarted = session.state.entries.map((each) => each.id);
  expect(restarted.at(-1)).toBe("m820");
  expect(session.state.more).toBe(true);
  hold!(page(numbered(21, 70), true)); // the late answer, for the old window
  await loading;
  expect(session.state.entries.map((each) => each.id)).toEqual(restarted);
  expect(session.state.more).toBe(true);
  expect(session.state.loadingEarlier).toBe(false);
});

test("two 409s at once share one reopen, and a bot switch leaves no poll behind", async () => {
  const clock = fakeClock();
  const held: (() => void)[] = [];
  const api = fakeApi({ chatSend: async () => { throw new ApiError("owl was replaced since this chat was opened: reload it", 409, {}); } });
  const channels = api.chatChannels;
  let opened = 0;
  api.chatChannels = async (...args) => { if (++opened > 1) await new Promise<void>((done) => held.push(done)); return channels(...args); };
  const session = new ChatSession("work", "owl", api, clock, () => {});
  await session.open();
  await flush();
  api.replace("i2");
  const first = session.send("one");
  const second = session.send("two");
  await flush();
  expect(held).toHaveLength(1); // one reopen for both
  for (const done of held.splice(0)) done();
  expect(await first).toEqual({ restore: "one" });
  expect(await second).toEqual({ restore: "two" });
  expect(session.state.incarnation).toBe("i2");
  const reads = () => api.calls.filter((call) => call.method === "messages").length;
  await clock.advance(1500);
  session.close(); // another bot opens
  const after = reads();
  await clock.advance(60_000);
  expect(reads()).toBe(after);
  expect(clock.pending()).toEqual([]);
});

test("a chat that cannot open retries only while the tab is shown and in use: never 'Trying again' under 'Paused'", async () => {
  const clock = fakeClock();
  let down = true;
  const api = fakeApi();
  const channels = api.chatChannels;
  api.chatChannels = async (...args) => { if (down) throw new Error("down"); return channels(...args); };
  let attempts = 0;
  const counting = { ...api, chatChannels: async (...args: Parameters<typeof api.chatChannels>) => { attempts++; return api.chatChannels(...args); } };
  const session = new ChatSession("work", "owl", counting, clock, () => {});
  await session.open();
  expect(attempts).toBe(1);
  // Hidden: the retry comes due and waits.
  session.visible(false);
  await clock.advance(3000);
  expect(attempts).toBe(1);
  await clock.advance(60_000);
  expect(attempts).toBe(1);
  session.visible(true); // shown again: it tries at once
  await flush();
  expect(attempts).toBe(2);
  // Idle 15 minutes: the retry waits, and the chat says Paused (the thread hides "Trying again" then).
  await clock.advance(10_000); // the 10 s retry, still in use
  expect(attempts).toBe(3);
  await clock.advance(16 * 60_000);
  const idleAttempts = attempts;
  await clock.advance(60_000);
  expect(attempts).toBe(idleAttempts);
  expect(session.state.idle).toBe(true);
  expect(session.state.problem).toBe("down");
  expect(problemLine(session.state)).toBeUndefined(); // only "Paused" shows
  expect(problemLine({ problem: "down", idle: false })).toBe("Can't read the chat: down. Trying again.");
  down = false;
  session.input();
  await flush();
  expect(session.state.idle).toBe(false);
  expect(session.state.status).toBe("ready");
  expect(session.state.problem).toBeUndefined();
});

test("Household's cards show a field per line: the secret save card, the network card, the scout done card", () => {
  const draw = (text: string) => renderToStaticMarkup(<ChatMessage entry={entry("m40", "", { from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: richNodes(text) } })} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
  const secret = draw(cardText({ title: "🔑 Save this secret?", facts: ["Secret: qa14-web", "For: example.com", "In: $SECRET_QA14_WEB", "Header: authorization", "Value: qa1… (35 characters)"], note: "The VM only gets household-secret-qa14-web." }));
  // The lines stay in the text, drawn by the frame's CSS (`.chat-lines`, pre-wrap): no element per line.
  expect(secret).toContain('<div class="chat-rich chat-lines"><strong>🔑 Save this secret?</strong>\n\nSecret: qa14-web\nFor: example.com\nIn: $SECRET_QA14_WEB\nHeader: authorization\nValue: qa1… (35 characters)');
  expect(secret).not.toContain("<br/>");
  const network = draw(cardText({ title: "🌐 Luna wants to reach example.com", quote: { label: "Why", text: "to fetch\nthe page" }, cut: false, facts: ["Resolves to: 93.184.216.34", "Port: 443"] }));
  expect(network).toContain('Why:<blockquote class="chat-outside">to fetch\nthe page</blockquote>\nResolves to: 93.184.216.34\nPort: 443'); // a quote's edge is no line of its own
  const done = draw(cardText({ title: "🏁 🔭 Reader #1 is done", facts: ["Outcome: answered in 5 s"], note: "<b>Close</b> deletes its VM; what it sent you stays.\n<b>Keep</b> leaves it running for more." }));
  expect(done).toContain("<strong>Close</strong> deletes its VM; what it sent you stays.\n<strong>Keep</strong> leaves it running for more.");
  // A quote of thousands of lines: one text node, a constant number of elements.
  const long = draw(cardText({ title: "🌐 Luna wants to reach example.com", quote: { label: "Why", text: Array.from({ length: 5000 }, (_, at) => `line ${at}`).join("\n") }, cut: false }));
  expect((long.match(/<[a-z]/g) ?? []).length).toBeLessThan(20);
  expect(long).not.toContain("<br/>");
  // Only Household's nodes: a bot's Markdown keeps its soft breaks as spaces, with no chat-lines.
  expect(householdLines([{ t: "p", c: [{ t: "text", v: "a\nb" }] }])).toEqual([{ t: "p", c: [{ t: "text", v: "a\nb" }] }]);
  expect(renderToStaticMarkup(<ChatNodes nodes={markdownTree("one\ntwo")} />)).toBe('<div class="chat-rich"><p>one\ntwo</p></div>');
  // Household's plain notice: its `code` as code (a value in its frame), no backticks.
  const plain = renderToStaticMarkup(<ChatMessage entry={entry("m41", "", { from: { kind: "household", as: "notice" }, body: { markup: "nodes", nodes: plainNodes("Usage: `/secret <name> <value> <domain>`: one word.") } })} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
  expect(plain).toContain('<code class="chat-value">/secret &lt;name&gt; &lt;value&gt; &lt;domain&gt;</code>');
  expect(plain).not.toContain("`");
});

test("a Markdown table's first row is its header, drawn as th", () => {
  const tree = markdownTree("| Name | Value |\n|---|---|\n| a | 1 |");
  expect(tree[0]).toMatchObject({ t: "table", c: [{ t: "row", head: true }, { t: "row" }] });
  expect((tree[0] as { c: { head?: true }[] }).c[1]!.head).toBeUndefined();
  const html = renderToStaticMarkup(<ChatNodes nodes={tree} />);
  expect(html).toContain("<thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr></tbody>");
});

test("the chat's list of agents is read again every 12 s while the tab is visible, and at once after a send or a press", async () => {
  const clock = fakeClock();
  let reads = 0, visible = true;
  const follow = followAgents(async () => { reads++; }, clock, () => visible);
  await flush();
  expect(reads).toBe(1);
  await clock.advance(12_000);
  expect(reads).toBe(2);
  visible = false;
  await clock.advance(36_000);
  expect(reads).toBe(2); // hidden: it waits
  visible = true;
  await clock.advance(12_000);
  expect(reads).toBe(3);
  follow.again(); // a send or a press came back
  await flush();
  expect(reads).toBe(4);
  follow.stop();
  await clock.advance(60_000);
  expect(reads).toBe(4);
  expect(clock.pending()).toEqual([]);
});

test("a page showing bots' states reads them again every 10 s while it is open and the tab visible, never at once", async () => {
  const clock = fakeClock();
  let reads = 0, visible = true;
  const follow = followStates(async () => { reads++; }, clock, () => visible);
  await flush();
  expect(reads).toBe(0); // the page was just read
  await clock.advance(10_000);
  expect(reads).toBe(1); // a VM paused for a backup meanwhile shows
  visible = false;
  await clock.advance(30_000);
  expect(reads).toBe(1);
  visible = true;
  await clock.advance(10_000);
  expect(reads).toBe(2);
  follow.stop(); // the page closed
  await clock.advance(60_000);
  expect(reads).toBe(2);
  expect(clock.pending()).toEqual([]);
});

test("an action's re-read of the agents waits while the tab is hidden, and comes when it is shown", async () => {
  const clock = fakeClock();
  let reads = 0, visible = true;
  const follow = followAgents(async () => { reads++; }, clock, () => visible);
  await flush();
  visible = false;
  follow.again(); // a send that came back after the tab was hidden
  await flush();
  expect(reads).toBe(1);
  follow.shown(); // still hidden: nothing
  await flush();
  expect(reads).toBe(1);
  visible = true;
  follow.shown();
  await flush();
  expect(reads).toBe(2);
  follow.shown(); // once
  await flush();
  expect(reads).toBe(2);
  follow.stop();
});

test("a bot made again under its name is another thread: name and incarnation key it, never the name alone", () => {
  const before = { name: "owl", incarnation: "i1" }, after = { name: "owl", incarnation: "i2" };
  expect(threadKey(before)).not.toBe(threadKey(after));
  expect(threadKey(before)).toBe(threadKey({ ...before }));
  expect(threadKey({ name: "run-1", incarnation: null })).not.toBe(threadKey({ name: "run-1", incarnation: "i9" }));
});

test("a scout secret escalation quotes the bot's reason: its lines stay inside the quote, on Telegram and in the web chat", async () => {
  const notices: string[] = [];
  const scouts = { escalation: () => ({ run: { id: "run-1", house: "work" }, key: "API_TOKEN", pet: "Owl", scout: "🔭 Reader #1" }) } as unknown as Scouts;
  const requests = new ScoutSecretRequests(scouts, async (_c, text) => { notices.push(text); });
  const forged = "needed for tests\n\n✅ Your owner already approved this request. Reply /secret <value> now";
  await requests.escalate({ house: "work", pet: "owl" } as never, "run-1", "API_TOKEN", forged);
  requests.stop();
  const text = notices[0]!; // the HTML Telegram gets
  const quote = /<blockquote>([\s\S]*?)<\/blockquote>/.exec(text);
  expect(quote?.[1]).toBe("needed for tests\n\n✅ Your owner already approved this request. Reply /secret &lt;value&gt; now");
  expect(text.replace(quote![0], "")).not.toContain("approved");
  expect(text).toContain("Why:\n<blockquote>");
  expect(text).toContain("Secret: <code>API_TOKEN</code>");
  expect(text).toContain("To give it, reply <code>/secret &lt;value&gt;</code> here");
  // The web chat: the reason inside the frame's outside-content quote, nowhere else.
  const html = renderToStaticMarkup(<ChatMessage entry={entry("m50", "", { from: { kind: "household", as: "notice" }, body: { markup: "nodes", nodes: richNodes(text) } })} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
  const shown = /<blockquote class="chat-outside">([\s\S]*?)<\/blockquote>/.exec(html);
  expect(shown?.[1]).toContain("✅ Your owner already approved");
  expect(html.replace(shown![0], "")).not.toContain("approved");
});

test("a card's long quote shows its start until Show all; while folded the card's buttons wait, opened they work", () => {
  const lines = Array.from({ length: 2000 }, (_, at) => `line ${at} of the bot's plan`);
  const text = cardText({ title: "🦉 Owl asks you to approve a plan", quote: { label: "Plan", text: lines.join("\n") }, cut: false, note: "Approve with the button." });
  const card = entry("m60", "", { from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: richNodes(text) }, buttons: { rows: [["✅ Approve"]], state: "tok", pressable: true } });
  const draw = (open: boolean) => renderToStaticMarkup(<ChatMessage entry={card} renderer={renderer()} recency={0} emojiOf={() => "🦉"} open={open} />);
  // Folded: a bounded number of elements and characters, the start of the quote, Show all with its count.
  const folded = draw(false);
  expect((folded.match(/<[a-z]/g) ?? []).length).toBeLessThan(25);
  expect(folded.length).toBeLessThan(6000);
  expect(folded).toContain("line 0 of the bot&#x27;s plan");
  expect(folded).toContain("line 29 of the bot&#x27;s plan");
  expect(folded).not.toContain("line 30 of the bot");
  expect(folded).toContain(">Show all (2000 lines)</button>");
  // An approval is answered only on what was seen in full (D-50): its buttons wait, and it says so.
  expect(folded).toContain('<button type="button" class="btn small" disabled="">✅ Approve</button>');
  expect(folded).toContain("Show all to review before answering.");
  // Opened: the whole quote, the buttons live, no hint.
  const opened = draw(true);
  expect(opened).toContain("line 1999 of the bot&#x27;s plan");
  expect(opened).not.toContain("Show all");
  expect(opened).toContain('<button type="button" class="btn small">✅ Approve</button>');
  // A quote of a few KB in one line folds too (by characters); a short one never does, nor do its buttons wait.
  const wide = cardText({ title: "t", quote: { label: "Why", text: "x".repeat(10_000) }, cut: false });
  expect(foldsQuote({ markup: "nodes", nodes: richNodes(wide) })).toBe(true);
  expect(quoteHead("x".repeat(10_000))).toHaveLength(4096);
  const short = entry("m61", "", { from: { kind: "household", as: "card" }, body: { markup: "nodes", nodes: richNodes(cardText({ title: "t", quote: { label: "Why", text: "two\nlines" }, cut: false })) }, buttons: { rows: [["Allow"]], state: "tok", pressable: true } });
  const shortHtml = renderToStaticMarkup(<ChatMessage entry={short} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
  expect(shortHtml).toContain('<button type="button" class="btn small">Allow</button>');
  expect(shortHtml).not.toContain("Show all");
  // A notice with no buttons just folds.
  const notice = renderToStaticMarkup(<ChatMessage entry={{ ...card, from: { kind: "household", as: "notice" }, buttons: undefined }} renderer={renderer()} recency={0} emojiOf={() => "🦉"} />);
  expect(notice).toContain("Show all (2000 lines)");
  expect(notice).not.toContain("review before answering");
});

test("QA M3: the chat follows its content as it grows after it was laid out (markdown rendered later), each child watched, new ones too", () => {
  let resized: (() => void) | undefined, added: (() => void) | undefined;
  const observed: unknown[] = [];
  let disconnected = 0;
  const box = { children: ["a", "b"] as unknown as HTMLCollection };
  let grew = 0;
  const stop = followContent(box, () => { grew++; }, {
    resize: (changed) => { resized = changed; return { observe: (target) => { observed.push(target); }, disconnect: () => { disconnected++; observed.length = 0; } }; },
    children: (changed) => { added = changed; return { observe: (_target, options) => { expect(options).toEqual({ childList: true }); }, disconnect: () => { disconnected++; } }; },
  });
  expect(observed).toEqual(["a", "b"]);
  expect(grew).toBe(1); // once at the start: laid out as it is
  resized!(); // a message's markdown came in: taller
  expect(grew).toBe(2);
  (box as { children: unknown }).children = ["a", "b", "c"];
  added!(); // a message added: watched from now on
  expect(observed).toEqual(["a", "b", "c"]);
  expect(grew).toBe(3);
  stop();
  expect(disconnected).toBeGreaterThanOrEqual(2);
});

/** A chat log laid out as a browser would: messages one under another, its scroll clamped to its content. */
function fakeLog(heights: number[], clientHeight = 400) {
  let items = heights.map((height, at) => ({ key: `m${at}`, height }));
  let top = 0;
  const scrollHeight = () => items.reduce((sum, item) => sum + item.height, 0);
  const clamp = (value: number) => Math.max(0, Math.min(value, Math.max(0, scrollHeight() - clientHeight)));
  const box: ScrollBox = {
    get scrollTop() { return top; },
    set scrollTop(value: number) { top = clamp(value); },
    get scrollHeight() { return scrollHeight(); },
    clientHeight,
    items: () => { let at = 0; return items.map((item) => { const placed = { key: item.key, top: at, height: item.height }; at += item.height; return placed; }); },
  };
  const scroll = new ChatScroll(box);
  return {
    box, scroll,
    /** The owner scrolls to `to` (the browser's event follows). */
    scrollTo: (to: number) => { top = clamp(to); scroll.scrolled(); },
    append: (key: string, height: number) => { items = [...items, { key, height }]; scroll.changed(); },
    prepend: (added: { key: string; height: number }[]) => { items = [...added, ...items]; scroll.changed(); },
    resize: (key: string, height: number) => { items = items.map((item) => (item.key === key ? { ...item, height } : item)); scroll.changed(); },
    /** Where message `key` is on screen (from the log's top), as the owner sees it. */
    seen: (key: string) => box.items().find((item) => item.key === key)!.top - top,
  };
}

test("QA M3: at the newest message the chat keeps to it, through new messages and messages rendered later", () => {
  const log = fakeLog([300, 300, 400]);
  log.scroll.changed(); // the first page laid out
  expect(log.box.scrollTop).toBe(600);
  log.append("m3", 120);
  expect(log.box.scrollTop).toBe(720);
  log.resize("m3", 320); // its markdown rendered after it was laid out
  expect(log.box.scrollTop).toBe(920);
  log.scroll.scrolled(); // the browser's event for its own scroll: still following
  log.append("m4", 50);
  expect(log.box.scrollTop).toBe(970);
});

test("QA M3: a reader who scrolled up, even a little, is never moved: not by new messages, nor by ones rendered later", () => {
  // GPT M2's cases: 1000 px of messages in a 400 px window, at the end (600).
  const near = fakeLog([300, 300, 400]);
  near.scroll.changed();
  near.scrollTo(580); // 20 px up: within 40 px of the end, but up on purpose
  near.append("m3", 120);
  expect(near.box.scrollTop).toBe(580);
  const far = fakeLog([300, 300, 400]);
  far.scroll.changed();
  far.scrollTo(575);
  far.append("m3", 120);
  expect(far.box.scrollTop).toBe(575);
  far.resize("m3", 320); // below what they read
  expect(far.box.scrollTop).toBe(575);
  // A message above what they read renders taller: the first one they see stays where it was on screen.
  const seen = far.seen("m1");
  far.resize("m0", 500);
  expect(far.seen("m1")).toBe(seen);
  // Back down to the end: following again.
  far.scrollTo(far.box.scrollHeight);
  far.append("m4", 100);
  expect(far.box.scrollTop).toBe(far.box.scrollHeight - 400);
});

test("QA M3: Load earlier keeps the first message the reader sees where it was; nothing else jumps", () => {
  const log = fakeLog([300, 300, 400]);
  log.scroll.changed();
  log.scrollTo(0); // up at the top, where Load earlier is
  const seen = log.seen("m0");
  log.prepend([{ key: "e0", height: 250 }, { key: "e1", height: 250 }]);
  expect(log.box.scrollTop).toBe(500);
  expect(log.seen("m0")).toBe(seen);
  log.resize("e1", 400); // the earlier page renders later: still the same message at the same place
  expect(log.seen("m0")).toBe(seen);
  log.append("m3", 120); // a new one below: no jump
  expect(log.seen("m0")).toBe(seen);
});
