import { useEffect, useRef, useState } from "react";
import { api, type ChatWatchStartView, type ChatWatchView } from "../api";
import { ChoiceList } from "./fields";

/** What the list of a bot's groups shows: nothing asked yet, asking, or what the daemon answered. */
export type ChatPickState =
  | { phase: "idle" }
  | { phase: "starting" }
  | ({ phase: "shown"; bot: string } & ChatWatchView)
  | { phase: "refused"; error: string };

/** The daemon's side of the list, as the page calls it (`api`), or a fake in a test. */
export interface ChatWatchCalls {
  start(token: string): Promise<ChatWatchStartView>;
  read(id: string): Promise<ChatWatchView>;
  stop(id: string): Promise<unknown>;
}

/** Timers, real in the page, fake in a test. */
export interface PickClock {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** How long typing pauses before a token is asked about, and how often a list is read again. */
export const CHAT_PICK = { settleMs: 700, everyMs: 2000 };

/**
 * The list of the groups a bot sees, for a new channel's form, bound to the token field: once the token rests a moment,
 * the daemon starts a list for it (`/chat-watches`) and it is read again every `everyMs` while the daemon still watches
 * or a channel of the bot runs; another token ends the list before starting its own. `close` (the form closed) ends
 * it, so the daemon stops reading the bot. One read at a time; what a read of an ended list answers is dropped.
 */
export class ChatPickSession {
  private token = "";
  private id?: string;
  private timer?: unknown;
  /** Bumped on every new token and on close: a late answer of an earlier one is dropped. */
  private generation = 0;

  constructor(
    private readonly calls: ChatWatchCalls,
    private readonly show: (state: ChatPickState) => void,
    private readonly clock: PickClock,
    private readonly options = CHAT_PICK,
  ) {}

  /**
   * The token field now: a new (non-empty) token is asked about once it rests; an empty one shows nothing. The groups
   * of the token before go at once, never left to pick from while the new one waits.
   */
  typed(value: string): void {
    const token = value.trim();
    if (token === this.token) return;
    this.token = token;
    this.end();
    if (!token) return this.show({ phase: "idle" });
    this.show({ phase: "starting" });
    const generation = this.generation;
    this.timer = this.clock.setTimeout(() => void this.begin(generation), this.options.settleMs);
  }

  /** Starts the same token's list again (after it ended). */
  again(): void {
    if (!this.token) return;
    this.end();
    void this.begin(this.generation);
  }

  close(): void {
    this.end();
  }

  private async begin(generation: number): Promise<void> {
    this.show({ phase: "starting" });
    let started: ChatWatchStartView;
    try {
      started = await this.calls.start(this.token);
    } catch (error) {
      if (generation === this.generation) this.show({ phase: "refused", error: (error as Error).message });
      return;
    }
    if (generation !== this.generation) return void this.calls.stop(started.id).catch(() => undefined);
    this.id = started.id;
    await this.read(generation, started.bot);
  }

  private async read(generation: number, bot: string): Promise<void> {
    let view: ChatWatchView;
    try {
      view = await this.calls.read(this.id!);
    } catch (error) {
      if (generation === this.generation) this.show({ phase: "refused", error: (error as Error).message });
      return;
    }
    if (generation !== this.generation) return;
    this.show({ phase: "shown", bot, ...view });
    // A channel of the bot waiting to read it (`not-running`) is asked about too: it shows once that channel reads.
    if (view.status === "watching" || view.status === "live" || view.status === "not-running") this.timer = this.clock.setTimeout(() => void this.read(generation, bot), this.options.everyMs);
  }

  /** Ends what runs: the wait, the reads, and the daemon's list. */
  private end(): void {
    this.generation++;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    const id = this.id;
    this.id = undefined;
    if (id) void this.calls.stop(id).catch(() => undefined);
  }
}

/** A new channel's chat field: its value, and whether it was picked from a bot's list of groups (not typed). */
export interface ChatField {
  value: string;
  picked: boolean;
}

/**
 * The chat field after what the owner did: picked a group from the list, typed an id, or changed the bot's token. A
 * group picked from the last token's list goes with that token (it may be no group of the new bot's, and the channel
 * would be saved for it unseen); an id typed by hand stays.
 */
export function chatFieldAfter(field: ChatField, event: { picked: string } | { typed: string } | { token: true }): ChatField {
  if ("picked" in event) return { value: event.picked, picked: true };
  if ("typed" in event) return { value: event.typed, picked: false };
  return field.picked ? { value: "", picked: false } : field;
}

const pageClock: PickClock = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/**
 * Under a new channel's token: the groups its bot sees, to pick the channel's chat with one click (it fills the chat
 * field); the field stays, to type an id. Titles are their members' words: shown as text only, as the daemon gave them
 * (hidden characters marked, cut short).
 */
export function ChatPicker({ house, kind, token, chat, onPick }: { house: string; kind: string; token: string; chat: string; onPick: (chat: string) => void }) {
  const [state, setState] = useState<ChatPickState>({ phase: "idle" });
  const session = useRef<ChatPickSession>(undefined);
  useEffect(() => {
    const made = new ChatPickSession({
      start: (value) => api.startChatWatch(house, { kind, token: value }),
      read: (id) => api.chatWatch(house, id),
      stop: (id) => api.stopChatWatch(house, id),
    }, setState, pageClock);
    session.current = made;
    return () => made.close();
  }, [house, kind]);
  useEffect(() => session.current?.typed(token), [house, kind, token]);
  return <ChatPickList state={state} chat={chat} onPick={onPick} again={() => session.current?.again()} />;
}

/** What the list shows for `state`; `chat`, the chat field now (its group checked). */
export function ChatPickList({ state, chat, onPick, again }: { state: ChatPickState; chat: string; onPick: (chat: string) => void; again: () => void }) {
  if (state.phase === "idle") return <p className="hint">Enter the bot's token to list the groups it is in.</p>;
  if (state.phase === "starting") return <p className="hint">Looking for the bot's groups…</p>;
  if (state.phase === "refused") return <p className="hint">The bot's groups could not be listed: {state.error}</p>;
  if (state.status === "failed") return <p className="hint">The bot's groups could not be listed: {state.error ?? "its messenger refused"}</p>;
  // A bot with Group Privacy on (the default) is told only what mentions it: adding it, or a mention, shows a group.
  const lead = state.status === "watching"
    ? `Add ${state.bot} to your group, or mention it there: the group shows up here.`
    : state.status === "live"
      ? `Groups ${state.bot} has seen while its channels run. Add it to another group, or mention it there, to see that one here.`
      : state.status === "not-running"
        ? `${state.bot}'s channel isn't running yet, so nothing reads the bot now: its groups show here once it does (Channels says why), or type the group's id.`
        : `Stopped looking for ${state.bot}'s groups${state.note ? `: ${state.note}` : ""}.`;
  return (
    <div className="stack gap-2">
      <p className="hint">
        {lead}
        {state.status === "ended" && (
          <>
            {" "}
            <button type="button" className="btn small" onClick={again}>Look again</button>
          </>
        )}
      </p>
      {state.chats.length > 0 && (
        <ChoiceList
          label="Groups the bot sees"
          value={chat.trim()}
          onChange={onPick}
          // Anyone may add the bot to a group of theirs, under any name: the groups your owners brought it to come first.
          options={state.chats.map((each) => ({ value: each.id, label: each.title || "(no title)", description: [each.type, each.id, each.byOwner ? "added by an owner" : "added by someone else"].join(" · ") }))}
        />
      )}
    </div>
  );
}
