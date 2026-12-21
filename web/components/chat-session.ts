import { ApiError, type ChatEntryView, type ChatLiveView, type ChatPageView, type ChatPress, type ChatSent, type ChatChannelsView } from "../api";
import { secretCommandShape } from "../../src/core/secret-command";
import { CHAT_POLL, ChatPoller, entrySeq, mergeEntries, type ChatPollOptions, type PollClock } from "./chat-poll";

/**
 * Text the daemon holds back as a secret (`secretCommandShape`, the rule it uses itself): the `/secret` command, or
 * what looks like it and is none (`/secretqa …`). A path that starts like it (`/secrets/config.ts`) is ordinary words.
 */
export const isSecretDraft = (text: string) => { const shape = secretCommandShape(text); return shape === "command" || shape === "malformed"; };

/** A well-formed `/secret` command, as Household takes one. */
export const isSecretCommand = (text: string) => secretCommandShape(text) === "command";

/** What a chat needs of the daemon's API (`api.chat…`; a test gives a fake). */
export interface ChatSessionApi {
  chatChannels(house: string, pet: string): Promise<ChatChannelsView>;
  chatMessages(house: string, pet: string, read: { before?: string; limit?: number }, signal?: AbortSignal): Promise<ChatPageView>;
  chatSend(house: string, pet: string, text: string, incarnation: string | null): Promise<ChatSent>;
  chatPress(house: string, pet: string, press: ChatPress): Promise<{ answer?: string }>;
}

/**
 * A bubble of the owner's that the chat has no message for (yet): `pending`, words on their way (until their message
 * is read back); `withheld`, a `/secret` that Household kept out of the chat, shown without a word of it. `after`: the
 * newest message when it was sent, which it follows.
 */
export type LocalBubble = { key: string; after?: string } & ({ kind: "pending"; text: string; id?: string } | { kind: "withheld" });

export interface ChatSessionState {
  status: "loading" | "ready" | "failed";
  /** The incarnation of the bot the chat was opened on: sent with every write. */
  incarnation: string | null;
  /** It may be written to (not an ended scout run). */
  writable: boolean;
  /** The web chat is its home now. */
  home: boolean;
  entries: ChatEntryView[];
  /** There are earlier messages ("Load earlier"). */
  more: boolean;
  loadingEarlier: boolean;
  live?: ChatLiveView;
  local: LocalBubble[];
  /** The poll stopped for want of input. */
  idle: boolean;
  /** Why the last read failed, until one succeeds. */
  problem?: string;
  /** A message whose buttons changed under a press: it says so. */
  changed?: string;
  /** What a press is under way on: a message's id, or `stop`. */
  pressing?: string;
  /** Said above the chat: it was opened again on the bot made again. */
  notice?: string;
}

const initial = (): ChatSessionState => ({ status: "loading", incarnation: null, writable: false, home: false, entries: [], more: false, loadingEarlier: false, local: [], idle: false });

/** The entry a 409 answered with (the message as it shows now), if it is one. */
function conflictEntry(error: unknown): ChatEntryView | undefined {
  if (!(error instanceof ApiError) || error.status !== 409) return undefined;
  const entry = (error.data as { entry?: unknown } | undefined)?.entry;
  return entry && typeof entry === "object" && typeof (entry as ChatEntryView).id === "string" ? (entry as ChatEntryView) : undefined;
}

/** What became of a write, by what the daemon answered (`ChatSent`). */
export function sentOutcome(sent: ChatSent): "delivered" | "withheld" | "rejected" | "dropped" {
  if ("withheld" in sent && sent.withheld) return "withheld";
  if ("rejected" in sent && sent.rejected) return "rejected";
  if ("dropped" in sent && sent.dropped) return "dropped";
  return "delivered";
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How many pages back a poll reads to close a gap after a long absence; past them it starts the chat from the newest. */
const GAP_PAGES = 10;
const MADE_AGAIN = "This bot was made again: this is its new conversation. Nothing was sent.";

/**
 * One bot's web chat as the page shows it, outside React: what it holds (`state`, told to `subscribe`rs), the poll of
 * its newest page (`ChatPoller`), and what the owner does in it: load earlier messages, write, press a button, stop
 * the bot.
 * - Opening it reads which bot it is; a failure is tried again after 3 s, then every 10 s.
 * - A poll whose page does not reach the newest message shown (many came while the tab was hidden) reads back to it
 *   before merging, so no message is left out between them.
 * - Every read carries a generation: one that started before a write, a press or a Stop came back is dropped, and a
 *   fresh one follows, so an old page never undoes what the answer showed.
 * - Writes carry the incarnation the chat was opened on; a 409 for them opens it again ("This bot was made again").
 *   A press carries the token of what it was pressed on; a 409 swaps in the message as it shows now.
 * - A `/secret` is never kept: its bubble says "Withheld", and the text is gone with the call.
 */
export class ChatSession {
  state: ChatSessionState = initial();
  private readonly listeners = new Set<() => void>();
  private poller?: ChatPoller;
  private bubbles = 0;
  private closed = false;
  /** The tab is visible: the poll made when the chat opens starts as it is. */
  private shown = true;
  /** Bumped when a write, press or Stop comes back: reads started before it are stale. */
  private generation = 0;
  /** Opening failed this many times in a row; its retry. */
  private openFailures = 0;
  private retry?: unknown;
  /** A retry came due while the tab was hidden or idle: it waits for the tab to be shown or used. */
  private retryDue = false;
  /** Input in the tab, last (for the retry's idle wait; the poll keeps its own). */
  private lastInput: number;
  /** Each open's number: an open superseded by a later one (or by `close`) makes no poller. */
  private opens = 0;
  /** The reopen under way after a write's 409: every 409 meanwhile shares it. */
  private reopening?: Promise<void>;
  /** The history window's number: bumped when the chat starts over from the newest (a reset, a reopen). */
  private window = 0;
  /** Opened again after a write's 409: the incarnation it had, and what the daemon said. */
  private reopened?: { from: string | null; refusal: string };

  constructor(
    private readonly house: string,
    private readonly pet: string,
    private readonly api: ChatSessionApi,
    private readonly clock: PollClock,
    private readonly notify: (text: string, warning?: boolean) => void,
    private readonly options: ChatPollOptions = CHAT_POLL,
  ) {
    this.lastInput = clock.now();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(change: Partial<ChatSessionState>): void {
    if (this.closed) return;
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  /**
   * Reads which bot it is (its incarnation now), then starts the poll of its newest page. A failure is tried again
   * after 3 s, then 10 s, but only while the tab is shown and in use: a retry due while it is hidden or idle waits for
   * it to be shown or used. Only the latest open makes a poller.
   */
  async open(): Promise<void> {
    const mine = ++this.opens;
    this.poller?.stop();
    this.poller = undefined;
    this.cancelRetry();
    this.retryDue = false;
    let view: ChatChannelsView;
    try {
      view = await this.api.chatChannels(this.house, this.pet);
    } catch (error) {
      if (this.closed || mine !== this.opens) return;
      this.openFailures++;
      this.set({ status: "failed", problem: message(error) });
      const [first, later] = this.options.backoffMs;
      this.retry = this.clock.setTimeout(() => {
        this.retry = undefined;
        if (this.shown && !this.isIdle()) { void this.open(); return; }
        this.retryDue = true;
        if (this.shown) this.set({ idle: true });
      }, this.openFailures === 1 ? first : later);
      return;
    }
    if (this.closed || mine !== this.opens) return;
    this.openFailures = 0;
    const channel = view.channels[0];
    const reopened = this.reopened;
    this.reopened = undefined;
    this.set({
      incarnation: view.incarnation, writable: channel?.writable ?? false, home: channel?.home ?? false, problem: undefined,
      ...(reopened ? { notice: view.incarnation !== reopened.from ? MADE_AGAIN : reopened.refusal } : {}),
    });
    this.poller = new ChatPoller(
      (signal) => this.read(signal),
      { page: (page) => this.page(page), failed: (problem) => this.set({ problem }), idle: (idle) => this.set({ idle }) },
      this.clock,
      this.options,
    );
    if (!this.shown) this.poller.visible(false);
    this.poller.start();
  }

  private isIdle(): boolean {
    return this.clock.now() - this.lastInput >= this.options.idleMs;
  }

  /** A retry that waited for the tab: now. */
  private resume(): void {
    if (!this.retryDue || this.closed) return;
    this.retryDue = false;
    this.set({ idle: false });
    void this.open();
  }

  private cancelRetry(): void {
    if (this.retry === undefined) return;
    this.clock.clearTimeout(this.retry);
    this.retry = undefined;
  }

  close(): void {
    this.opens++;
    this.poller?.stop();
    this.poller = undefined;
    this.cancelRetry();
    this.closed = true;
    this.listeners.clear();
  }

  /** Input in the tab (the poll's idle stop starts over; a retry that waited for it goes now). */
  input(): void {
    this.lastInput = this.clock.now();
    this.resume();
    this.poller?.input();
  }

  /** The tab was hidden or shown; shown again counts as input. */
  visible(shown: boolean): void {
    this.shown = shown;
    if (shown) { this.lastInput = this.clock.now(); this.resume(); }
    this.poller?.visible(shown);
  }

  /** A write, press or Stop came back: reads under way are stale, and a fresh one follows. */
  private changed(): void {
    this.generation++;
    this.poller?.refresh();
  }

  /** The newest page, with what it skipped read back to the newest message shown; undefined when it went stale meanwhile. */
  private async read(signal: AbortSignal): Promise<ChatPage | undefined> {
    const generation = this.generation;
    const view = await this.api.chatMessages(this.house, this.pet, {}, signal);
    const page = await this.filled(view, signal);
    return generation === this.generation ? page : undefined;
  }

  /**
   * `view` with the messages between it and the newest one shown (read back by `before`); when that is more than
   * `GAP_PAGES` pages, the chat starts again from what was read (`reset`), with "Load earlier" for the rest.
   */
  private async filled(view: ChatPageView, signal: AbortSignal): Promise<ChatPage> {
    const newest = this.state.entries.at(-1);
    const shownSeq = newest && entrySeq(newest.id);
    if (shownSeq === undefined) return view;
    let earlier: ChatEntryView[] = [];
    let more = view.more;
    for (let pages = 0; ; pages++) {
      const oldest = earlier[0] ?? view.entries[0];
      const oldestSeq = oldest && entrySeq(oldest.id);
      if (!oldest || oldestSeq === undefined || oldestSeq <= shownSeq || !more) return { ...view, entries: [...earlier, ...view.entries], more };
      if (pages === GAP_PAGES) return { ...view, entries: [...earlier, ...view.entries], more, reset: true };
      const back = await this.api.chatMessages(this.house, this.pet, { before: oldest.id }, signal);
      earlier = [...back.entries, ...earlier];
      more = back.more;
    }
  }

  /** The newest page, read again: merged in by id; the pending bubbles whose message came are gone. */
  private page(view: ChatPage): void {
    const { entries } = this.state;
    if (view.reset) this.window++;
    const entriesNow = view.reset ? mergeEntries([], view.entries) : mergeEntries(entries, view.entries);
    const ids = new Set(entriesNow.map((entry) => entry.id));
    // "Load earlier" is the first page's to say until earlier ones are loaded: then theirs.
    const oldest = entries[0]?.id;
    const more = view.reset ? true : oldest === undefined || view.entries.some((entry) => entry.id === oldest) ? view.more : this.state.more;
    this.set({
      status: "ready",
      problem: undefined,
      writable: view.channel.writable,
      entries: entriesNow,
      more,
      live: view.live,
      local: this.state.local.filter((bubble) => bubble.kind !== "pending" || bubble.id === undefined || !ids.has(bubble.id)),
    });
  }

  /**
   * The page before the oldest message shown. An answer that comes after the chat started over from the newest (a
   * reset, a reopen) is dropped: merged in, it would make a gap no "Load earlier" reaches.
   */
  async loadEarlier(): Promise<void> {
    const oldest = this.state.entries[0]?.id;
    if (oldest === undefined || this.state.loadingEarlier) return;
    const window = this.window;
    const current = () => window === this.window && this.state.entries[0]?.id === oldest;
    this.set({ loadingEarlier: true });
    try {
      const view = await this.api.chatMessages(this.house, this.pet, { before: oldest });
      if (current()) this.set({ entries: mergeEntries(this.state.entries, view.entries), more: view.more, loadingEarlier: false });
      else this.set({ loadingEarlier: false });
    } catch (error) {
      this.set({ loadingEarlier: false });
      if (current()) this.notify(message(error), true);
    }
  }

  /**
   * The owner's words to the bot. A pending bubble shows them until their message is read back; a `/secret` shows
   * only "Withheld". What could not be sent comes back to the composer (`restore`), never a `/secret`'s. A 409 (the
   * bot replaced, before or as it took them) opens the chat again.
   */
  async send(text: string): Promise<{ restore?: string }> {
    if (!text.trim()) return {};
    const secret = isSecretDraft(text);
    const restore = secret ? {} : { restore: text };
    this.input();
    const key = `local${++this.bubbles}`;
    const after = this.state.entries.at(-1)?.id;
    const bubble: LocalBubble = secret ? { key, kind: "withheld", ...(after ? { after } : {}) } : { key, kind: "pending", text, ...(after ? { after } : {}) };
    this.set({ local: [...this.state.local, bubble] });
    const drop = () => this.set({ local: this.state.local.filter((each) => each.key !== key) });
    const swap = (next: LocalBubble) => this.set({ local: this.state.local.map((each) => (each.key === key ? next : each)) });
    try {
      const sent = await this.api.chatSend(this.house, this.pet, text, this.state.incarnation);
      const outcome = sentOutcome(sent);
      if (outcome === "withheld") swap({ key, kind: "withheld", ...(after ? { after } : {}) });
      else if (outcome === "rejected" || outcome === "dropped") {
        drop();
        this.notify(outcome === "rejected" ? "Not sent: it carries a tag only Household may use." : "Not passed on to the bot: nothing was sent.", true);
        return restore;
      } else if ("id" in sent && sent.id && !secret) swap({ key, kind: "pending", text, id: sent.id, ...(after ? { after } : {}) });
      else drop();
      return {};
    } catch (error) {
      drop();
      if (error instanceof ApiError && error.status === 409) await this.reopen(message(error));
      else this.notify(message(error), true);
      return restore;
    } finally {
      this.changed();
    }
  }

  /**
   * A write was refused for the incarnation it carried: the chat opens again, on the bot as it is now. 409s that come
   * while a reopen is under way share it.
   */
  private reopen(refusal: string): Promise<void> {
    if (this.reopening) return this.reopening;
    const from = this.state.incarnation;
    this.poller?.stop();
    this.poller = undefined;
    this.window++;
    this.reopened = { from, refusal };
    this.state = { ...initial(), incarnation: from };
    this.reopening = this.open().finally(() => { this.reopening = undefined; });
    return this.reopening;
  }

  /** A press on button `index` of `entry`; a 409 swaps in the message as it shows now, and says so. */
  async press(entry: ChatEntryView, index: number): Promise<void> {
    const buttons = entry.buttons;
    if (!buttons?.pressable || this.state.pressing) return;
    this.input();
    this.set({ pressing: entry.id, changed: undefined });
    try {
      const { answer } = await this.api.chatPress(this.house, this.pet, { message: entry.id, index, state: buttons.state });
      if (answer) this.notify(answer);
    } catch (error) {
      const now = conflictEntry(error);
      if (now) {
        this.set({ entries: this.state.entries.map((each) => (each.id === entry.id ? now : each)), changed: entry.id });
        this.notify("These buttons changed: look again.", true);
      } else this.notify(message(error), true);
    } finally {
      this.set({ pressing: undefined });
      this.changed();
    }
  }

  /** Stop on the bot's status line: what it does now stops. */
  async stop(ref: string): Promise<void> {
    if (this.state.pressing) return;
    this.input();
    this.set({ pressing: "stop" });
    try {
      const { answer } = await this.api.chatPress(this.house, this.pet, { status: ref });
      if (answer) this.notify(answer);
    } catch (error) {
      this.notify(message(error), true);
    } finally {
      this.set({ pressing: undefined });
      this.changed();
    }
  }
}

/** A newest page as a poll gives it: `reset` when what it skipped was too much to read back (the chat starts from it). */
type ChatPage = ChatPageView & { reset?: true };
