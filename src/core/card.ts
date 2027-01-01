import { HouseholdError } from "./errors";

/** Text escaped for Telegram-style HTML: it shows as written, never as markup. */
export const html = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * How long a card's text (its HTML) may be and still be rendered by every client (Markdown or Household's HTML in the
 * web chat, the `house chat` CLI): past it, a card of Household's shows only that it is too long.
 */
export const RENDER_CAP = 64 * 1024;

/** The most of a notice's quote, escaped (`html`), that it holds when cut: with the rest of it, a notice stays well under `RENDER_CAP`. */
export const QUOTE_MAX = 48 * 1024;

/**
 * Why an approval is refused when the owner could not see all of it (D-50): an approval is granted only for what the
 * owner sees in full, so one too long to show is never put to them, and nothing is done.
 */
export const TOO_LONG_TO_REVIEW = "Too long to review here; nothing was done.";

/** Whether a card's text (HTML) shows in full in every client: past `RENDER_CAP` it is never an approval (D-50). */
export const showsInFull = (text: string): boolean => text.length <= RENDER_CAP;

/**
 * Room kept for the reference a channel adds to a card it splits over several posts (`Card 12`, app/chat.ts): a card
 * checked with it (`showsWithReference`) still shows in full once the reference is in, whatever channel posts it.
 */
export const CARD_REFERENCE_RESERVE = 64;
export const showsWithReference = (text: string): boolean => text.length + CARD_REFERENCE_RESERVE <= RENDER_CAP;

/** A card's title (HTML) as bold can hold it: its `code` and `pre` tags dropped, their words kept (Telegram refuses code inside bold). */
export const boldTitle = (title: string): string => title.replace(/<\/?(?:code|pre)(?:\s[^>]*)?>/gi, "");

/** A line break of any kind: in a fact it never starts a line of its own. */
const BREAKS = /\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g;

/** `text` escaped, cut on grapheme clusters so the escaped form is at most `max` units long (a `"` is six of them); `…` when cut. */
function escapedUpTo(text: string, max: number): string {
  let out = "";
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    const escaped = html(segment);
    if (out.length + escaped.length > max) return `${out}\n…`;
    out += escaped;
  }
  return out;
}

/**
 * The text of one of Household's cards (an HTML notice with buttons; the channel puts Household's name above it).
 * Every card reads the same way, block by block with a blank line between:
 *
 *   <b>Who wants what</b>
 *
 *   Why:                      ← the words it is about, as someone wrote them, quoted under a label
 *   ┃ …
 *
 *   Network: open internet    ← facts, one per line, label first
 *   Expires in: 10 minutes
 *
 *   What the buttons do, or what to do.
 *
 * `title`, `facts` and `note` are HTML (escape what comes from elsewhere); the quote is escaped here. A card with a
 * quote says what happens when it is long (`cut`): a notice's is cut so that it fits (`QUOTE_MAX`, counted escaped),
 * and a card is never so long a client shows it as plain text; an approval's never is (D-50: the owner approves only
 * what they see in full): an approval that would not show in full (`showsInFull`) throws a `HouseholdError`
 * (`TOO_LONG_TO_REVIEW`), and the request it is for is refused. A fact is one line: a line break of any kind in what
 * it shows (a file's name) never starts a line of its own; a block of lines is one fact per line. The title is bold,
 * and code can't be inside bold in every messenger (Telegram refuses the whole card): a code span in a title shows as
 * its words, in bold (`boldTitle`).
 */
export function cardText(card: { title: string; facts?: readonly string[]; note?: string } & ({ quote?: undefined } | { quote: { label: string; text: string }; cut: boolean })): string {
  const { title, quote, facts = [], note } = card;
  const cut = "cut" in card && card.cut;
  const text = [
    `<b>${boldTitle(title)}</b>`,
    ...(quote ? [`${quote.label}:\n<blockquote>${cut ? escapedUpTo(quote.text, QUOTE_MAX) : html(quote.text)}</blockquote>`] : []),
    ...(facts.length ? [facts.map((fact) => fact.replace(BREAKS, " ")).join("\n")] : []),
    ...(note ? [note] : []),
  ].join("\n\n");
  if (quote && !cut && !showsInFull(text)) throw new HouseholdError(TOO_LONG_TO_REVIEW);
  return text;
}
