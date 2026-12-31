import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { PAGE_CLOCK } from "./chat-poll";
import { api, type BotView } from "../api";
import type { MarkdownRenderer } from "../markdown-renderer";
import { botPath, chatPath } from "../router";
import { petState } from "./bot-state";
import type { ChatAgent } from "./chat-list";
import { ChatMessage, LocalMessage } from "./chat-message";
import { ChatSession, isSecretCommand, isSecretDraft, type ChatSessionState, type LocalBubble } from "./chat-session";
import { Link } from "./link";
import { secretCommandShape } from "../../src/core/secret-command";

/**
 * The composer as it stands: its text, whether it is in secret mode, and whether 👁 shows the text. Nothing of it is
 * stored anywhere: no draft outlives the field.
 *
 * The rule for secret mode, by the daemon's own reading of the text (`secretCommandShape`), chosen to be safe first:
 * - it starts the moment the text is the `/secret` command or looks like it (`command` or `malformed`: `/secret`,
 *   `/Secret:value`), with no wait for a space: a value written right after the prefix is masked from its first
 *   character. Only `path` and `none` leave the field as it is;
 * - it is sticky: from then on the field stays masked until it is emptied or sent, whatever is typed or deleted
 *   meanwhile (deleting the prefix, an edit into a path). Only a well-formed `/secret` is sent from it; anything else,
 *   and any `malformed` text even outside the mode, is refused (`composerSubmit`), never sent as words.
 * - The price: a path that starts with `/secret` (`/secrets/config.ts should change`) typed letter by letter passes
 *   `/secret` on the way and stays masked, and sending it is refused. Pasted whole it is a path from the start and goes
 *   as words; the way out of the mode is to empty the field (then paste it, or start the message with other words).
 */
export interface ComposerState { text: string; secret: boolean; revealed: boolean }
export const EMPTY_COMPOSER: ComposerState = { text: "", secret: false, revealed: false };

/** Whether `text` starts secret mode: the daemon would hold it back as a secret (the command, or what looks like it). */
export const startsSecret = (text: string) => isSecretDraft(text);

/** The composer after the field changed to `text`. */
export function composerChange(state: ComposerState, text: string): ComposerState {
  if (text === "") return EMPTY_COMPOSER;
  const secret = state.secret || startsSecret(text);
  return { text, secret, revealed: secret && state.revealed };
}

/** What 🔒 Secret makes of the field: `/secret ` in front of what is there (once). */
export const withSecretPrefix = (text: string) => (isSecretCommand(text) ? text : `/secret ${text.replace(/^\s+/, "")}`);

export const MALFORMED_SECRET = "This looks like a secret but isn't a /secret command: fix it or clear the field";

/**
 * What sending does: the text to send, or a refusal. In secret mode only a well-formed `/secret` command goes (the one
 * Household takes as a secret); anything else is refused, never sent as ordinary words.
 */
export function composerSubmit(state: ComposerState): { send?: string; refuse?: string } {
  if (!state.text.trim()) return {};
  if ((state.secret || isSecretDraft(state.text)) && !isSecretCommand(state.text)) return { refuse: MALFORMED_SECRET };
  return { send: state.text };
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
 * `/secret`: from then on the field is masked (👁 shows it) until it is emptied or sent, and only a well-formed
 * `/secret` is sent from it. Nothing typed is stored. On send the field clears at once; what could not be sent comes
 * back (never a `/secret`). `scout`: a scout run's chat, where a secret's value goes into its VM.
 */
export function Composer({ title, scout, disabled, onSend, onInput }: {
  title: string;
  scout?: boolean;
  disabled?: boolean;
  onSend: (text: string) => Promise<{ restore?: string }>;
  onInput?: () => void;
}) {
  const [state, setState] = useState(EMPTY_COMPOSER);
  const [refused, setRefused] = useState<string>();
  const field = useRef<HTMLTextAreaElement>(null);
  const change = (value: string) => {
    setState((now) => composerChange(now, value));
    setRefused(undefined);
    onInput?.();
  };
  const submit = async () => {
    if (disabled) return;
    const { send, refuse } = composerSubmit(state);
    if (refuse) { setRefused(refuse); return; }
    if (send === undefined) return;
    setState(EMPTY_COMPOSER);
    const { restore } = await onSend(send);
    if (restore !== undefined) setState((now) => (now.text === "" ? composerChange(EMPTY_COMPOSER, restore) : now));
  };
  const props = composerField(state.secret, state.revealed);
  return (
    <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="chat-compose-row">
        <textarea
          ref={field}
          {...props}
          aria-label={`Message to ${title}`}
          aria-invalid={refused ? true : undefined}
          placeholder={`Write to ${title}`}
          rows={2}
          value={state.text}
          disabled={disabled}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
            if (!sendsOnKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing })) return;
            event.preventDefault();
            void submit();
          }}
        />
        {state.secret && (
          <button type="button" className="icon-btn chat-reveal" aria-pressed={state.revealed} aria-label={state.revealed ? "Hide what you type" : "Show what you type"} onClick={() => setState((now) => ({ ...now, revealed: !now.revealed }))}>
            👁
          </button>
        )}
      </div>
      {refused && <p className="hint danger" role="alert">{refused}{secretCommandShape(state.text) === "path" ? ". A path that starts with /secret: empty the field and paste it whole, or start with other words." : ""}</p>}
      <div className="chat-compose-actions">
        <p className="hint">
          Your words go to {title} as yours. <code>/stop</code> stops it.{" "}
          {scout
            ? <><code>/secret &lt;value&gt;</code> answers its request: the value goes into this run&apos;s own VM.</>
            : <><code>/secret &lt;name&gt; &lt;value&gt; &lt;domain&gt;</code> stores a secret it never sees.</>}
        </p>
        <button type="button" className="btn small" disabled={disabled} onClick={() => { change(withSecretPrefix(state.text)); field.current?.focus(); }}>
          🔒 Secret
        </button>
        <button type="submit" className="btn small primary" disabled={disabled || !state.text.trim()}>
          Send
        </button>
      </div>
    </form>
  );
}

/** The local bubbles shown after the message `after` (undefined: before every message). */
const bubblesAfter = (local: readonly LocalBubble[], after: string | undefined) => local.filter((bubble) => bubble.after === after);


/** Where a session listens for input and visibility (the window and the document in the page; fakes in a test). */
export interface SessionSurroundings {
  window: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  document: Pick<EventTarget, "addEventListener" | "removeEventListener"> & { readonly visibilityState: string };
}

/**
 * Opens `session` and ties it to the tab: input restarts its idle wait, the document's visibility pauses and resumes its
 * poll. Returns what unties and closes it (when the thread goes, or another bot opens).
 */
export function attachSession(session: ChatSession, around: SessionSurroundings): () => void {
  void session.open();
  const input = () => session.input();
  const visibility = () => session.visible(around.document.visibilityState === "visible");
  const events = ["keydown", "pointerdown", "wheel", "touchstart"] as const;
  for (const event of events) around.window.addEventListener(event, input, { passive: true });
  around.document.addEventListener("visibilitychange", visibility);
  visibility();
  return () => {
    for (const event of events) around.window.removeEventListener(event, input);
    around.document.removeEventListener("visibilitychange", visibility);
    session.close();
  };
}

/** What `followContent` needs of the page's observers (the real ones in the page; fakes in a test). */
export interface ContentObservers {
  resize: (changed: () => void) => { observe(target: Element): void; disconnect(): void };
  children: (changed: () => void) => { observe(target: Node, options: { childList: true }): void; disconnect(): void };
}

/**
 * Calls `grew` whenever what `box` (the chat's log) holds may have changed its height after it was laid out: a
 * message's markdown rendered later (the renderer's worker), a card's buttons, an image. Each child of the box is
 * watched for its size, and children added or removed are watched from then on. Returns what stops it.
 */
export function followContent(box: Pick<HTMLElement, "children">, grew: () => void, observers: ContentObservers): () => void {
  const sizes = observers.resize(grew);
  const watch = () => {
    sizes.disconnect();
    for (const child of Array.from(box.children)) sizes.observe(child);
    grew();
  };
  const children = observers.children(watch);
  children.observe(box as unknown as Node, { childList: true });
  watch();
  return () => { sizes.disconnect(); children.disconnect(); };
}

/** The page's own observers, when it has them. */
const PAGE_OBSERVERS = (): ContentObservers | undefined => typeof ResizeObserver === "undefined" || typeof MutationObserver === "undefined" ? undefined : {
  resize: (changed) => new ResizeObserver(changed),
  children: (changed) => new MutationObserver(changed),
};

/** One session per bot, opened while its chat is shown and closed when it goes or another bot opens. */
function useChatSession(house: string, bot: string, notify: (text: string, warning?: boolean) => void): { session?: ChatSession; state?: ChatSessionState } {
  const [session, setSession] = useState<ChatSession>();
  useEffect(() => {
    const opened = new ChatSession(house, bot, api, PAGE_CLOCK, notify);
    setSession(opened);
    return attachSession(opened, { window, document });
  }, [house, bot, notify]);
  const subscribe = useCallback((listener: () => void) => session?.subscribe(listener) ?? (() => {}), [session]);
  const snapshot = () => session?.state;
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { session, state };
}

/**
 * What a new conversation says: talk here, and how a secret goes. A bot or sideworker gets only a placeholder; a scout
 * run's own VM gets the value it asked for.
 */
export function emptyChatLine(agent: Pick<ChatAgent, "title" | "role">, emoji: string): string {
  return agent.role === "scout"
    ? `Talk to ${emoji} ${agent.title} here: no messenger needed. To answer its request for a secret, use 🔒 Secret: the value goes into this run's own VM, never into the chat.`
    : `Talk to ${emoji} ${agent.title} here: no messenger needed. To give it a secret, use 🔒 Secret: the value never reaches the bot or the chat.`;
}

/** What the thread says of a read that failed: it tries again, except while paused (then only "Paused" shows). */
export const problemLine = (state: Pick<ChatSessionState, "problem" | "idle">) => (state.problem && !state.idle ? `Can't read the chat: ${state.problem}. Trying again.` : undefined);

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
export function ChatThread({ house, agent, pet, emoji, emojiOf, renderer, notify, onChanged }: {
  house: string;
  agent: ChatAgent;
  /** The bot or sideworker as its page shows it (none for a scout run). */
  pet?: BotView;
  emoji: string;
  emojiOf: (name: string) => string;
  renderer: MarkdownRenderer;
  notify: (text: string, warning?: boolean) => void;
  /** A send or a press came back (it may have started or ended a scout run). */
  onChanged?: () => void;
}) {
  const { session, state } = useChatSession(house, agent.name, notify);
  const after = <T,>(done: Promise<T> | undefined) => { void done?.finally(() => onChanged?.()); return done; };
  const log = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const count = state?.entries.length ?? 0;
  const newest = state?.entries.at(-1)?.id;
  const local = state?.local.length ?? 0;
  // Keep to the newest while the owner is there; an earlier page loaded above keeps what is on screen in place.
  const height = useRef(0);
  // Where Household last put the log (its bottom then): a scroll that leaves it there is its own, never the owner's
  // leaving the newest, even when the content grew under it meanwhile.
  const pinned = useRef<number>(undefined);
  const toBottom = (box: HTMLDivElement) => { box.scrollTop = box.scrollHeight; pinned.current = box.scrollTop; };
  useLayoutEffect(() => {
    const box = log.current;
    if (!box) return;
    if (atBottom.current) toBottom(box);
    else if (box.scrollHeight > height.current && box.scrollTop < 40) box.scrollTop += box.scrollHeight - height.current;
    height.current = box.scrollHeight;
  }, [count, newest, local, state?.live?.typing, state?.live?.status?.ref]);
  // Messages grow after they are first laid out (their markdown renders later): the newest stays in view meanwhile.
  useEffect(() => {
    const box = log.current, observers = PAGE_OBSERVERS();
    if (!box || !observers) return;
    return followContent(box, () => { if (atBottom.current) toBottom(box); height.current = box.scrollHeight; }, observers);
  }, []);
  const notice = botNotice(pet);
  const working = state?.live?.status?.view.state === "working" ? state.live.status : undefined;
  const stop = working?.view.state === "working" ? working.view.stop : undefined;
  const empty = state?.status === "ready" && state.entries.length === 0 && state.local.length === 0 && !state.more;
  return (
    <section className="chat-thread" aria-label={`Chat with ${agent.title}`}>
      <header className="chat-thread-head">
        <Link href={chatPath(house)} className="chat-back">← All bots</Link>
        <span className="chat-thread-title">
          <span aria-hidden>{emoji}</span>
          <span className="strong ellipsis">{agent.title}</span>
          {state?.home && agent.role === "bot" && <span className="tag" title="Household's notices that belong to no conversation come here">home</span>}
        </span>
        {pet && <Link href={botPath(house, pet.name)} className="btn small">Bot page</Link>}
      </header>
      {notice && <div className="banner chat-banner" role="status">{notice}</div>}
      {state?.notice && <div className="banner chat-banner" role="status">{state.notice}</div>}
      {state && problemLine(state) && <div className="banner danger chat-banner" role="alert">{problemLine(state)}</div>}
      {state?.idle && (
        <div className="banner chat-banner" role="status">
          Paused after 15 minutes without input.
          <button type="button" className="btn small" onClick={() => session?.input()}>Go on</button>
        </div>
      )}
      <div ref={log} className="chat-log" role="log" aria-live="polite" aria-label={`Messages with ${agent.title}`}
        onScroll={(event) => { const box = event.currentTarget; atBottom.current = box.scrollTop === pinned.current || box.scrollHeight - box.scrollTop - box.clientHeight < 40; }}>
        {state?.more && (
          <button type="button" className="btn small chat-earlier" disabled={state.loadingEarlier} onClick={() => void session?.loadEarlier()}>
            {state.loadingEarlier ? "Loading…" : "Load earlier"}
          </button>
        )}
        {state?.status === "loading" && <p className="faint chat-empty">Loading…</p>}
        {empty && (agent.ended
          ? <p className="faint chat-empty">Nothing was said in this run.</p>
          : <p className="chat-empty">{emptyChatLine(agent, emoji)}</p>)}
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
              onPress={(index) => void after(session?.press(entry, index))}
            />
            {bubblesAfter(state.local, entry.id).map((bubble) => <LocalMessage key={bubble.key} bubble={bubble} />)}
          </Fragment>
        ))}
        {state && state.local.filter((bubble) => bubble.after !== undefined && !state.entries.some((entry) => entry.id === bubble.after)).map((bubble) => <LocalMessage key={bubble.key} bubble={bubble} />)}
      </div>
      {working && working.view.state === "working" && (
        <div className="chat-live">
          <span>⏳ {working.view.line}</span>
          {stop && <button type="button" className="btn small" disabled={state?.pressing !== undefined} onClick={() => void after(session?.stop(working.ref))}>{stop}</button>}
        </div>
      )}
      {!working && state?.live?.typing && <div className="chat-live faint">{agent.title} is typing…</div>}
      {agent.ended || (state?.status === "ready" && !state.writable) ? (
        <p className="hint chat-readonly">This scout run has ended: its chat can be read, not written to.</p>
      ) : (
        <Composer key={`${house}/${agent.name}`} title={agent.title} scout={agent.role === "scout"} disabled={!session || state?.status !== "ready"} onSend={(text) => session ? after(session.send(text))! : Promise.resolve(isSecretDraft(text) ? {} : { restore: text })} onInput={() => session?.input()} />
      )}
    </section>
  );
}
