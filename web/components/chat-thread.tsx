import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { api, type BotView } from "../api";
import type { MarkdownRenderer } from "../markdown-renderer";
import { botPath, chatPath } from "../router";
import { petState } from "./bot-state";
import type { ChatAgent } from "./chat-list";
import { ChatMessage, LocalMessage } from "./chat-message";
import { ChatSession, isSecretDraft, type ChatSessionState, type LocalBubble } from "./chat-session";
import { Link } from "./link";

/** Where a draft is kept between visits (the tab's session only): one per workspace and bot. */
export const draftKey = (house: string, bot: string) => `household.chat-draft:${house}/${bot}`;

/** What a draft store needs (`sessionStorage` in the page). */
export type DraftStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Keeps the draft as typed, so it is there when the owner comes back; a `/secret` never: any kept one goes. */
export function keepDraft(store: DraftStore | undefined, key: string, text: string): void {
  try {
    if (!text || isSecretDraft(text)) store?.removeItem(key);
    else store?.setItem(key, text);
  } catch {
    // Storage full or off: the draft just isn't kept.
  }
}

/** The draft kept for `key`; never a `/secret`. */
export function keptDraft(store: DraftStore | undefined, key: string): string {
  try {
    const text = store?.getItem(key) ?? "";
    return isSecretDraft(text) ? "" : text;
  } catch {
    return "";
  }
}

/** Enter sends; Shift+Enter (and Enter while an input method composes) is a new line. */
export const sendsOnKey = (event: { key: string; shiftKey: boolean; isComposing?: boolean }) => event.key === "Enter" && !event.shiftKey && !event.isComposing;

/**
 * The composer's field as a `/secret` makes it: masked as it is typed (unless shown with 👁), with no autocomplete,
 * spellcheck, autocorrect or capitals, so neither the browser nor its spellchecker keeps or sends what is in it.
 */
export function composerField(secret: boolean, revealed: boolean): { className: string; autoComplete: string; spellCheck: boolean; autoCorrect?: string; autoCapitalize?: string } {
  if (!secret) return { className: "control chat-input", autoComplete: "on", spellCheck: true };
  return { className: `control chat-input${revealed ? "" : " masked"}`, autoComplete: "off", spellCheck: false, autoCorrect: "off", autoCapitalize: "off" };
}

/**
 * Where the owner writes to the bot (the web chat only). Enter sends, Shift+Enter is a new line. "🔒 Secret" starts a
 * `/secret`: while the field starts with it, its text is masked (👁 shows it), and the draft is not kept; on send the
 * field clears at once. What could not be sent comes back (never a `/secret`).
 */
export function Composer({ house, bot, title, store, disabled, onSend, onInput }: {
  house: string;
  bot: string;
  title: string;
  store?: DraftStore;
  disabled?: boolean;
  onSend: (text: string) => Promise<{ restore?: string }>;
  onInput?: () => void;
}) {
  const key = draftKey(house, bot);
  const [text, setText] = useState(() => keptDraft(store, key));
  const [revealed, setRevealed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const secret = isSecretDraft(text);
  const change = (value: string) => {
    setText(value);
    keepDraft(store, key, value);
    if (!isSecretDraft(value)) setRevealed(false);
    onInput?.();
  };
  const submit = async () => {
    const sending = text;
    if (!sending.trim() || disabled) return;
    change("");
    const { restore } = await onSend(sending);
    if (restore !== undefined) {
      setText((now) => (now === "" ? restore : now));
      keepDraft(store, key, restore);
    }
  };
  const props = composerField(secret, revealed);
  return (
    <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="chat-compose-row">
        <textarea
          ref={field}
          {...props}
          aria-label={`Message to ${title}`}
          placeholder={`Write to ${title}`}
          rows={2}
          value={text}
          disabled={disabled}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
            if (!sendsOnKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing })) return;
            event.preventDefault();
            void submit();
          }}
        />
        {secret && (
          <button type="button" className="icon-btn chat-reveal" aria-pressed={revealed} aria-label={revealed ? "Hide what you type" : "Show what you type"} onClick={() => setRevealed(!revealed)}>
            👁
          </button>
        )}
      </div>
      <div className="chat-compose-actions">
        <p className="hint">
          Your words go to {title} as yours. <code>/stop</code> stops it. <code>/secret &lt;name&gt; &lt;value&gt; &lt;domain&gt;</code> stores a secret it never sees.
        </p>
        <button type="button" className="btn small" disabled={disabled} onClick={() => { change("/secret "); field.current?.focus(); }}>
          🔒 Secret
        </button>
        <button type="submit" className="btn small primary" disabled={disabled || !text.trim()}>
          Send
        </button>
      </div>
    </form>
  );
}

/** The local bubbles shown after the message `after` (undefined: before every message). */
const bubblesAfter = (local: readonly LocalBubble[], after: string | undefined) => local.filter((bubble) => bubble.after === after);

/** The page's own timers, for the poll. */
const pageClock = { setTimeout: (run: () => void, ms: number) => window.setTimeout(run, ms), clearTimeout: (handle: unknown) => window.clearTimeout(handle as number), now: () => Date.now() };

/** One session per bot, opened while its chat is shown and closed when it goes; the poll follows the tab's visibility and input. */
function useChatSession(house: string, bot: string, notify: (text: string, warning?: boolean) => void): { session?: ChatSession; state?: ChatSessionState } {
  const [session, setSession] = useState<ChatSession>();
  useEffect(() => {
    const opened = new ChatSession(house, bot, api, pageClock, notify);
    setSession(opened);
    void opened.open();
    const input = () => opened.input();
    const visibility = () => opened.visible(document.visibilityState === "visible");
    const events = ["keydown", "pointerdown", "wheel", "touchstart"] as const;
    for (const event of events) addEventListener(event, input, { passive: true });
    document.addEventListener("visibilitychange", visibility);
    visibility();
    return () => {
      for (const event of events) removeEventListener(event, input);
      document.removeEventListener("visibilitychange", visibility);
      opened.close();
    };
  }, [house, bot, notify]);
  const subscribe = useCallback((listener: () => void) => session?.subscribe(listener) ?? (() => {}), [session]);
  const snapshot = () => session?.state;
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { session, state };
}

/** What the thread says above its messages: the bot is off, or its VM is not running. */
export function botNotice(pet: Pick<BotView, "title" | "state" | "enabled"> | undefined): string | undefined {
  if (!pet) return undefined;
  if (pet.enabled === false) return `${pet.title} is disabled: what you write waits until you enable it.`;
  if (pet.state !== "running") return `${pet.title}'s VM is not running (${petState(pet.state).label.toLowerCase()}): what you write waits until it starts.`;
  return undefined;
}

/**
 * One agent's conversation in the web chat: its messages (with "Load earlier"), what it does now (⏳ its status line
 * with Stop, or that it types), and the composer; an ended scout run is read-only. It reads its newest messages again
 * every 1.5 s while shown (`ChatSession`), and says when it stopped for want of input.
 */
export function ChatThread({ house, agent, pet, emoji, emojiOf, renderer, notify }: {
  house: string;
  agent: ChatAgent;
  /** The bot or sideworker as its page shows it (none for a scout run). */
  pet?: BotView;
  emoji: string;
  emojiOf: (name: string) => string;
  renderer: MarkdownRenderer;
  notify: (text: string, warning?: boolean) => void;
}) {
  const { session, state } = useChatSession(house, agent.name, notify);
  const log = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const count = state?.entries.length ?? 0;
  const newest = state?.entries.at(-1)?.id;
  const local = state?.local.length ?? 0;
  // Keep to the newest while the owner is there; an earlier page loaded above keeps what is on screen in place.
  const height = useRef(0);
  useLayoutEffect(() => {
    const box = log.current;
    if (!box) return;
    if (atBottom.current) box.scrollTop = box.scrollHeight;
    else if (box.scrollHeight > height.current && box.scrollTop < 40) box.scrollTop += box.scrollHeight - height.current;
    height.current = box.scrollHeight;
  }, [count, newest, local, state?.live?.typing, state?.live?.status?.ref]);
  const notice = botNotice(pet);
  const working = state?.live?.status?.view.state === "working" ? state.live.status : undefined;
  const stop = working?.view.state === "working" ? working.view.stop : undefined;
  const store = typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  const empty = state?.status === "ready" && state.entries.length === 0 && state.local.length === 0 && !state.more;
  return (
    <section className="chat-thread" aria-label={`Chat with ${agent.title}`}>
      <header className="chat-thread-head">
        <Link href={chatPath(house)} className="chat-back">← All bots</Link>
        <span className="chat-thread-title">
          <span aria-hidden>{emoji}</span>
          <span className="strong ellipsis">{agent.title}</span>
          {state?.home && <span className="tag" title="Household's notices that belong to no conversation come here">home</span>}
        </span>
        {pet && <Link href={botPath(house, pet.name)} className="btn small">Bot page</Link>}
      </header>
      {notice && <div className="banner chat-banner" role="status">{notice}</div>}
      {state?.notice && <div className="banner chat-banner" role="status">{state.notice}</div>}
      {state?.problem && <div className="banner danger chat-banner" role="alert">Can't read the chat: {state.problem}. Trying again.</div>}
      {state?.idle && (
        <div className="banner chat-banner" role="status">
          Paused after 15 minutes without input.
          <button type="button" className="btn small" onClick={() => session?.input()}>Go on</button>
        </div>
      )}
      <div ref={log} className="chat-log" role="log" aria-live="polite" aria-label={`Messages with ${agent.title}`}
        onScroll={(event) => { const box = event.currentTarget; atBottom.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40; }}>
        {state?.more && (
          <button type="button" className="btn small chat-earlier" disabled={state.loadingEarlier} onClick={() => void session?.loadEarlier()}>
            {state.loadingEarlier ? "Loading…" : "Load earlier"}
          </button>
        )}
        {state?.status === "loading" && <p className="faint chat-empty">Loading…</p>}
        {empty && (agent.ended
          ? <p className="faint chat-empty">Nothing was said in this run.</p>
          : <p className="chat-empty">Talk to {emoji} {agent.title} here: no messenger needed. To give it a secret, use 🔒 Secret: the value never reaches the bot or the chat.</p>)}
        {state && bubblesAfter(state.local, undefined).map((bubble) => <LocalMessage key={bubble.key} bubble={bubble} />)}
        {state?.entries.map((entry, at) => (
          <Fragment key={entry.id}>
            <ChatMessage
              entry={entry}
              renderer={renderer}
              recency={state.entries.length - 1 - at}
              emojiOf={emojiOf}
              pressing={state.pressing !== undefined}
              changed={state.changed === entry.id}
              onPress={(index) => void session?.press(entry, index)}
            />
            {bubblesAfter(state.local, entry.id).map((bubble) => <LocalMessage key={bubble.key} bubble={bubble} />)}
          </Fragment>
        ))}
        {state && state.local.filter((bubble) => bubble.after !== undefined && !state.entries.some((entry) => entry.id === bubble.after)).map((bubble) => <LocalMessage key={bubble.key} bubble={bubble} />)}
      </div>
      {working && working.view.state === "working" && (
        <div className="chat-live">
          <span>⏳ {working.view.line}</span>
          {stop && <button type="button" className="btn small" disabled={state?.pressing !== undefined} onClick={() => void session?.stop(working.ref)}>{stop}</button>}
        </div>
      )}
      {!working && state?.live?.typing && <div className="chat-live faint">{agent.title} is typing…</div>}
      {agent.ended || (state?.status === "ready" && !state.writable) ? (
        <p className="hint chat-readonly">This scout run has ended: its chat can be read, not written to.</p>
      ) : (
        <Composer key={`${house}/${agent.name}`} house={house} bot={agent.name} title={agent.title} store={store} disabled={!session || state?.status !== "ready"} onSend={(text) => session ? session.send(text) : Promise.resolve(isSecretDraft(text) ? {} : { restore: text })} onInput={() => session?.input()} />
      )}
    </section>
  );
}
