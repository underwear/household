import { entryLinkAllowed } from "../../src/core/chat-view";
import type { ChatEntryView } from "../api";
import type { MarkdownRenderer } from "../markdown-renderer";
import { useMemo, useState } from "react";
import { ChatBodyView, foldsQuote, QuoteFold } from "./chat-body";
import type { LocalBubble } from "./chat-session";
import { Link } from "./link";

/** Trust as the chat names it beside a person: owners are yours, the rest guests or automations. */
const TRUST_WORDS = { owner: "owner", guest: "guest", automation: "automation" } as const;

/** When a message was written: its time today, else its day and time; the whole date on hover. */
function Time({ at }: { at: string }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const today = new Date().toDateString() === date.toDateString();
  const shown = today ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return <time className="chat-time" dateTime={at} title={date.toLocaleString()}>{shown}</time>;
}

/** A link button of Household's: one the admin opens (its own page), an https address in a new tab, or only its label. */
export function EntryLink({ link }: { link: NonNullable<ChatEntryView["link"]> }) {
  if (!entryLinkAllowed(link.url)) return <span className="chat-link faint">{link.label}</span>;
  if (link.url.startsWith("/")) return <Link href={link.url} className="btn small chat-link">{link.label}</Link>;
  return <a href={link.url} className="btn small chat-link" target="_blank" rel="noopener noreferrer nofollow">{link.label} ↗</a>;
}

export interface ChatMessageProps {
  entry: ChatEntryView;
  renderer: MarkdownRenderer;
  /** How many messages are newer than it (0: the newest): its renderer's priority. */
  recency: number;
  /** A bot's emoji, by name. */
  emojiOf: (name: string) => string;
  /** A press is under way (on this or another message): its buttons wait. */
  pressing?: boolean;
  /** Its buttons changed under a press: it shows them as they are now, and says so. */
  changed?: boolean;
  onPress?: (index: number) => void;
  /** Its long quotes start shown whole (a test's; the chat starts them folded). */
  open?: boolean;
}

/**
 * One message of the chat, by who it is from:
 * - the owner's own on the right;
 * - a bot's on the left, under its emoji and title; a person's under their name and how far they are trusted;
 * - Household's own words (a notice, a card) in Household's frame: only those. Inside it a quote is outside content
 *   and a code span a value (`ChatNodes` `framed`);
 * - Household's from before its kinds were recorded as "Household (earlier)", unframed;
 * - content Household passed on (another bot's message, an inbox's event, outside text it relayed) quoted, under its
 *   source ("Household passed on" for relayed text), never as Household's words.
 * Then its buttons (pressable or not), what they came to, its link and reaction.
 *
 * A long quote in Household's frame (`quoteFolds`) shows its start until "Show all", so a page of long cards stays
 * light; only then is the rest mounted. While it is folded, the card's buttons wait (D-50: an approval is answered only
 * on what was seen in full), with a line saying so.
 */
export function ChatMessage({ entry, renderer, recency, emojiOf, pressing, changed, onPress, open: startOpen = false }: ChatMessageProps) {
  const { from } = entry;
  const framed = from.kind === "household" && from.as !== "earlier";
  const [open, setOpen] = useState(startOpen);
  const folds = useMemo(() => framed && foldsQuote(entry.body), [framed, entry.body]);
  const folded = folds && !open;
  const fold = useMemo(() => ({ open: !folded, show: () => setOpen(true) }), [folded]);
  const body = <QuoteFold.Provider value={fold}><ChatBodyView id={entry.id} body={entry.body} renderer={renderer} recency={recency} framed={framed} /></QuoteFold.Provider>;
  const tags = (
    <>
      {entry.relayed && <span className="tag" title="Someone else's words, passed on">passed on</span>}
      {entry.place === "shared" && <span className="tag" title="Written where others read too">shared place</span>}
    </>
  );
  const extras = (
    <>
      {entry.buttons && (
        <div className="chat-buttons">
          {(() => {
            let index = 0;
            return entry.buttons.rows.map((row, at) => (
              <div key={at} className="chat-buttons-row">
                {row.map((label) => {
                  const mine = index++;
                  return (
                    <button key={mine} type="button" className="btn small" disabled={!entry.buttons!.pressable || pressing || folded} onClick={() => onPress?.(mine)}>
                      {label}
                    </button>
                  );
                })}
              </div>
            ));
          })()}
          {entry.buttons.note && <p className="hint">{entry.buttons.note}</p>}
          {folded && <p className="hint busy" role="note">Show all to review before answering.</p>}
          {changed && <p className="hint busy" role="status">These buttons changed: look again.</p>}
        </div>
      )}
      {entry.outcome && <p className="chat-outcome">→ {entry.outcome}</p>}
      {entry.link && <EntryLink link={entry.link} />}
      {entry.reaction && <span className="chat-reaction" aria-label={`Reaction: ${entry.reaction}`}>{entry.reaction}</span>}
    </>
  );
  switch (from.kind) {
    case "owner":
      return (
        <article className="chat-msg mine" aria-label="You">
          <div className="chat-head">{tags}<Time at={entry.at} /></div>
          <div className="chat-bubble">{body}</div>
          {extras}
        </article>
      );
    case "bot":
      return (
        <article className="chat-msg" aria-label={from.title}>
          <div className="chat-head"><span aria-hidden>{emojiOf(from.name)}</span><span className="strong">{from.title}</span>{tags}<Time at={entry.at} /></div>
          <div className="chat-bubble">{body}</div>
          {extras}
        </article>
      );
    case "person":
      return (
        <article className="chat-msg" aria-label={from.name}>
          <div className="chat-head"><span className="strong">{from.name}</span><span className={`chip small trust ${from.trust}`}>{TRUST_WORDS[from.trust]}</span>{tags}<Time at={entry.at} /></div>
          <div className="chat-bubble">{body}</div>
          {extras}
        </article>
      );
    case "household":
      if (from.as === "earlier") {
        return (
          <article className="chat-msg earlier" aria-label="Household (earlier)">
            <div className="chat-head"><span className="strong">Household (earlier)</span>{tags}<Time at={entry.at} /></div>
            <div className="chat-bubble">{body}</div>
            {extras}
          </article>
        );
      }
      return (
        <article className="chat-msg household" aria-label={from.as === "card" ? "Household card" : "Household"}>
          <div className="chat-frame">
            <div className="chat-head"><span className="chat-mark" aria-hidden>H</span><span className="strong">Household</span>{tags}<Time at={entry.at} /></div>
            {body}
            {extras}
          </div>
        </article>
      );
    case "quoted":
      return (
        <article className="chat-msg quoted" aria-label={from.name}>
          <div className="chat-head"><span className="strong">{from.name}</span>{tags}<Time at={entry.at} /></div>
          <blockquote className="chat-outside">{body}</blockquote>
          {extras}
        </article>
      );
  }
}

/**
 * The owner's bubble the chat has no message for yet: words on their way (as typed), or a `/secret` kept out of the
 * chat, which shows "Withheld" and never a word of what was typed.
 */
export function LocalMessage({ bubble }: { bubble: LocalBubble }) {
  return (
    <article className="chat-msg mine local" aria-label="You">
      <div className="chat-bubble">
        {bubble.kind === "withheld" ? <span className="chat-withheld">🔒 Withheld: kept out of the chat, away from the bot</span> : <div className="chat-plain">{bubble.text}</div>}
      </div>
      {bubble.kind === "pending" && bubble.id === undefined && <span className="chat-time faint">sending…</span>}
    </article>
  );
}
