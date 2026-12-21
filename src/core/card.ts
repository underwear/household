/** Text escaped for Telegram-style HTML: it shows as written, never as markup. */
export const html = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The most of a card's quote, escaped (`html`), that a card holds: with the rest of it, a card stays well under a client's render cap (64 KB). */
export const QUOTE_MAX = 48 * 1024;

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
 * `title`, `facts` and `note` are HTML (escape what comes from elsewhere); the quote is escaped here, cut so that it
 * fits (`QUOTE_MAX`, counted escaped): a card is never so long a client shows it as plain text. A fact is one line:
 * a line break in what it shows (a file's name) never starts a line of its own.
 */
export function cardText({ title, quote, facts = [], note }: { title: string; quote?: { label: string; text: string }; facts?: readonly string[]; note?: string }): string {
  return [
    `<b>${title}</b>`,
    ...(quote ? [`${quote.label}:\n<blockquote>${escapedUpTo(quote.text, QUOTE_MAX)}</blockquote>`] : []),
    ...(facts.length ? [facts.map((fact) => fact.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ")).join("\n")] : []),
    ...(note ? [note] : []),
  ].join("\n\n");
}
