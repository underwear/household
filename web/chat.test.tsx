import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError, type BotView, type ChatEntryView, type ChatPageView } from "./api";
import { chatListOrder, ChatList, agentState, type ChatAgent } from "./components/chat-list";
import { ChatMessage, LocalMessage } from "./components/chat-message";
import { ChatPoller, mergeEntries, type PollClock } from "./components/chat-poll";
import { ChatSession, isSecretDraft, sentOutcome, type ChatSessionApi } from "./components/chat-session";
import { ChatThread, Composer, composerField, draftKey, keepDraft, keptDraft, sendsOnKey, botNotice } from "./components/chat-thread";
import { MarkdownRenderer } from "./markdown-renderer";
import { cardsFor } from "../src/app/dialog-cards";
import { richNodes } from "../src/core/rich-text";

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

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

/** A Storage in memory. */
function memoryStore() {
  const items = new Map<string, string>();
  return { items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); }, removeItem: (key: string) => { items.delete(key); } };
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

test("the composer's /secret: masked as typed (👁 shows it), no autocomplete or spellcheck, and its draft never kept", () => {
  expect(isSecretDraft("/secret GITHUB_TOKEN abc github.com")).toBe(true);
  expect(isSecretDraft("  /SECRET abc")).toBe(true);
  expect(isSecretDraft("a /secret later")).toBe(false);
  expect(composerField(true, false)).toEqual({ className: "control chat-input masked", autoComplete: "off", spellCheck: false, autoCorrect: "off", autoCapitalize: "off" });
  expect(composerField(true, true).className).toBe("control chat-input"); // shown with 👁, still no autocomplete
  expect(composerField(true, true).autoComplete).toBe("off");
  expect(composerField(false, false)).toEqual({ className: "control chat-input", autoComplete: "on", spellCheck: true });
  const store = memoryStore();
  const key = draftKey("work", "owl");
  keepDraft(store, key, "half a thought");
  expect(store.items.get(key)).toBe("half a thought");
  // Turning into a /secret drops the kept draft at once; nothing of it is stored.
  keepDraft(store, key, "/secret hunter2hunter2");
  expect(store.items.has(key)).toBe(false);
  expect([...store.items.values()].join()).not.toContain("hunter2");
  // A /secret somehow there is never brought back.
  store.items.set(key, "/secret leaked");
  expect(keptDraft(store, key)).toBe("");
  const html = renderToStaticMarkup(<Composer house="work" bot="owl" title="Owl" store={store} onSend={async () => ({})} />);
  expect(html).not.toContain("leaked");
  expect(html).toContain("Your words go to Owl as yours. <code>/stop</code> stops it. <code>/secret &lt;name&gt; &lt;value&gt; &lt;domain&gt;</code> stores a secret it never sees.");
  expect(html).toContain(">🔒 Secret</button>");
  expect(html).not.toContain("masked"); // empty: an ordinary field
  store.items.set(key, "a draft");
  expect(renderToStaticMarkup(<Composer house="work" bot="owl" title="Owl" store={store} onSend={async () => ({})} />)).toContain(">a draft</textarea>");
  expect(sendsOnKey({ key: "Enter", shiftKey: false })).toBe(true);
  expect(sendsOnKey({ key: "Enter", shiftKey: true })).toBe(false); // a new line
  expect(sendsOnKey({ key: "Enter", shiftKey: false, isComposing: true })).toBe(false);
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
    { name: "owl", title: "Owl", role: "bot", incarnation: "i1" },
    { name: "cat", title: "Cat", role: "bot", incarnation: "i2" },
    { name: "owl-scout-1", title: "Shopper", role: "scout", parent: "owl", incarnation: null, ended: true },
    { name: "owl-w", title: "Worker", role: "sideworker", parent: "owl", incarnation: "i3" },
    { name: "stray", title: "Stray", role: "scout", parent: "gone", incarnation: "i4" },
  ];
  expect(chatListOrder(agents).map(({ agent, helper }) => `${helper ? "  " : ""}${agent.name}`)).toEqual(["owl", "  owl-w", "  owl-scout-1", "cat", "stray"]);
  const owl = { name: "owl", emoji: "🦉", state: "running" } as BotView;
  expect(agentState(agents[2]!, [owl])).toEqual({ tone: "off", label: "Finished · read-only" });
  expect(agentState(agents[0]!, [{ ...owl, enabled: false }]).label).toBe("Disabled");
  const html = renderToStaticMarkup(<ChatList house="work" agents={agents} pets={[owl]} current="owl" />);
  expect(html).toContain('href="/workspaces/work/chat/owl" class="chat-agent current" aria-current="page"');
  expect(html).toContain('class="chat-agent helper ended"');
  expect(html).toContain("Scout run · Finished · read-only");
  expect(html).toContain("🧭");
  expect(botNotice({ title: "Owl", state: "running", enabled: false })).toBe("Owl is disabled: what you write waits until you enable it.");
  expect(botNotice({ title: "Owl", state: "exited" })).toBe("Owl's VM is not running (stopped): what you write waits until it starts.");
  expect(botNotice({ title: "Owl", state: "running" })).toBeUndefined();
});

const owlBot: BotView = { name: "owl", title: "Owl", ownTitle: "Owl", display: "🦉 Owl", emoji: "🦉", ownEmoji: "🦉", aliases: [], agent: "a", model: "m", settings: {}, mode: null, key: "k", problem: null, state: "running" };

test("a conversation: its messages a polite live log, the composer for a bot, read-only for an ended scout run", () => {
  const agent: ChatAgent = { name: "owl", title: "Owl", role: "bot", incarnation: "i1" };
  const html = renderToStaticMarkup(<ChatThread house="work" agent={agent} pet={owlBot} emoji="🦉" emojiOf={() => "🦉"} renderer={renderer()} notify={() => {}} />);
  expect(html).toContain('class="chat-log" role="log" aria-live="polite" aria-label="Messages with Owl"');
  expect(html).toContain('<a href="/workspaces/work/bots/owl" class="btn small">Bot page</a>');
  expect(html).toContain('aria-label="Message to Owl"');
  const ended = renderToStaticMarkup(<ChatThread house="work" agent={{ name: "run-1", title: "Shopper", role: "scout", parent: "owl", incarnation: null, ended: true }} emoji="🧭" emojiOf={() => "🧭"} renderer={renderer()} notify={() => {}} />);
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
