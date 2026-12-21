import { ApiError, type ChatEntryView, type ChatLiveView, type ChatPageView, type ChatPress, type ChatSent, type ChatChannelsView } from "../api";
import { ChatPoller, mergeEntries, type ChatPollOptions, type PollClock } from "./chat-poll";

/** A draft that is a `/secret`: masked as it is typed, never stored, never shown again once sent. */
export const isSecretDraft = (text: string) => /^\s*\/secret/i.test(text);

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

/**
 * What became of a write, by what the daemon answered: its `outcome` when it names one (delivered, withheld, rejected,
 * dropped), else the flag it set; a message id alone is delivered.
 */
export function sentOutcome(sent: ChatSent): "delivered" | "withheld" | "rejected" | "dropped" {
  if (sent.outcome === "withheld" || sent.withheld) return "withheld";
  if (sent.outcome === "rejected" || sent.rejected) return "rejected";
  if (sent.outcome === "dropped" || sent.dropped) return "dropped";
  return "delivered";
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * One bot's web chat as the page shows it, outside React: what it holds (`state`, told to `subscribe`rs), the poll of
 * its newest page (`ChatPoller`), and what the owner does in it: load earlier messages, write, press a button, stop
 * the bot. Writes carry the incarnation the chat was opened on; a 409 for them opens it again ("This bot was made
 * again"). A press carries the token of what it was pressed on; a 409 swaps in the message as it shows now.
 * A `/secret` is never kept: its bubble says "Withheld", and the text is gone with the call.
 */
export class ChatSession {
  state: ChatSessionState = initial();
  private readonly listeners = new Set<() => void>();
  private poller?: ChatPoller;
  private bubbles = 0;
  private closed = false;
  /** The tab is visible: the poll made when the chat opens starts as it is. */
  private shown = true;

  constructor(
    private readonly house: string,
    private readonly pet: string,
    private readonly api: ChatSessionApi,
    private readonly clock: PollClock,
    private readonly notify: (text: string, warning?: boolean) => void,
    private readonly options?: ChatPollOptions,
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(change: Partial<ChatSessionState>): void {
    if (this.closed) return;
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  /** Reads which bot it is (its incarnation now), then starts the poll of its newest page. */
  async open(): Promise<void> {
    this.poller?.stop();
    try {
      const view = await this.api.chatChannels(this.house, this.pet);
      const channel = view.channels[0];
      this.set({ incarnation: view.incarnation, writable: channel?.writable ?? false, home: channel?.home ?? false });
    } catch (error) {
      this.set({ status: "failed", problem: message(error) });
      return;
    }
    if (this.closed) return;
    this.poller = new ChatPoller(
      (signal) => this.api.chatMessages(this.house, this.pet, {}, signal),
      { page: (view) => this.page(view), failed: (problem) => this.set({ problem }), idle: (idle) => this.set({ idle }) },
      this.clock,
      this.options,
    );
    if (!this.shown) this.poller.visible(false);
    this.poller.start();
  }

  close(): void {
    this.poller?.stop();
    this.closed = true;
    this.listeners.clear();
  }

  /** Input in the tab (the poll's idle stop starts over). */
  input(): void {
    this.poller?.input();
  }

  visible(shown: boolean): void {
    this.shown = shown;
    this.poller?.visible(shown);
  }

  /** The newest page, read again: merged in by id; the pending bubbles whose message came are gone. */
  private page(view: ChatPageView): void {
    const { entries } = this.state;
    const entriesNow = mergeEntries(entries, view.entries);
    const ids = new Set(entriesNow.map((entry) => entry.id));
    // "Load earlier" is the first page's to say until earlier ones are loaded: then theirs.
    const oldest = entries[0]?.id;
    const more = oldest === undefined || view.entries.some((entry) => entry.id === oldest) ? view.more : this.state.more;
    this.set({
      status: "ready",
      problem: undefined,
      entries: entriesNow,
      more,
      live: view.live,
      local: this.state.local.filter((bubble) => bubble.kind !== "pending" || bubble.id === undefined || !ids.has(bubble.id)),
    });
  }

  async loadEarlier(): Promise<void> {
    const oldest = this.state.entries[0]?.id;
    if (oldest === undefined || this.state.loadingEarlier) return;
    this.set({ loadingEarlier: true });
    try {
      const view = await this.api.chatMessages(this.house, this.pet, { before: oldest });
      this.set({ entries: mergeEntries(this.state.entries, view.entries), more: view.more, loadingEarlier: false });
    } catch (error) {
      this.set({ loadingEarlier: false });
      this.notify(message(error), true);
    }
  }

  /**
   * The owner's words to the bot. A pending bubble shows them until their message is read back; a `/secret` shows
   * only "Withheld". What could not be sent comes back to the composer (`restore`), never a `/secret`'s.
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
        this.notify(outcome === "rejected" ? "Not sent: it carries a tag only Household may use." : (sent.error ?? "Not passed on to the bot: nothing was sent."), true);
        return restore;
      } else if (sent.id && !secret) swap({ key, kind: "pending", text, id: sent.id, ...(after ? { after } : {}) });
      else drop();
      this.poller?.refresh();
      return {};
    } catch (error) {
      drop();
      if (error instanceof ApiError && error.status === 409) await this.reopen(message(error));
      else this.notify(message(error), true);
      return restore;
    }
  }

  /** A write was refused for the incarnation it carried: the chat opens again, on the bot as it is now. */
  private async reopen(refusal: string): Promise<void> {
    const before = this.state.incarnation;
    this.poller?.stop();
    this.state = { ...initial(), incarnation: before };
    await this.open();
    const again = this.state.incarnation !== before;
    this.set({ notice: again ? "This bot was made again: this is its new conversation. Nothing was sent." : refusal });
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
      this.poller?.refresh();
    } catch (error) {
      const now = conflictEntry(error);
      if (now) {
        this.set({ entries: this.state.entries.map((each) => (each.id === entry.id ? now : each)), changed: entry.id });
        this.notify("These buttons changed: look again.", true);
      } else this.notify(message(error), true);
    } finally {
      this.set({ pressing: undefined });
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
      this.poller?.refresh();
    } catch (error) {
      this.notify(message(error), true);
    } finally {
      this.set({ pressing: undefined });
    }
  }
}
