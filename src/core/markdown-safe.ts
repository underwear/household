/** The longest bot Markdown the web chat parses at all: longer text shows as plain text, unparsed. */
export const MAX_MARKDOWN = 64 * 1024;

/**
 * Whether a bot's Markdown is short enough to try parsing (`MAX_MARKDOWN`): a cheap first gate. What bounds the
 * parse is the web's Markdown worker, with its time and output budgets (web/markdown-renderer.ts): no reading of
 * the text ahead can tell how long a Markdown parser will take on it.
 */
export function markdownSafe(markdown: string): boolean {
  return markdown.length <= MAX_MARKDOWN;
}
