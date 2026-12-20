/**
 * Whether a bot's Markdown is within what a Markdown parser (micromark, which react-markdown runs) reads in bounded
 * time and depth. The web chat renders a bot's text in the browser only when this says so, and as plain text
 * otherwise: micromark is quadratic on some inputs (60 KB of `a_ ` takes seconds, as do setext headings, many block
 * quotes or list items, runs of `]` and `<?`), and its tree recursion overflows on deep nesting.
 *
 * Checked on the text with its line ends made `\n` (a lone `\r` ends a line too):
 * - at most `MAX_LENGTH` characters (as written);
 * - at most `MAX_NESTING` containers on one line: its `>`, `-`, `*`, `+`, `1.`, `1)` markers, and a level for each
 *   two columns it is indented when it opens one (a nested list item needs two), each four columns otherwise;
 * - at most `MAX_STRUCTURE_LINES` lines in all that open a block quote or a list item, or underline a setext heading
 *   (`===`, `---`): their cost grows with the square of their number, across the whole text;
 * - at most `MAX_REGIONS` regions (text between blank lines): each is at least a block to build and draw;
 * - per region at most `MAX_REGION_LINES` lines and `MAX_REGION_DELIMITERS` of
 *   `*`, `_`, `~`, `[`, `]` and backticks; in all, at most `MAX_DELIMITERS` of them;
 * - the openers that read ahead to the end (`<?`, `<!`, which `<!--` and `<![CDATA[` start with) at most
 *   `MAX_LOOKAHEAD_READS` characters read ahead in all (their count times the length).
 *
 * Pure: no parser here. The bounds were measured with micromark 4 through react-markdown 10 (web/markdown-safe.test.tsx:
 * whatever this accepts renders in well under 150 ms).
 */
export function markdownSafe(markdown: string): boolean {
  if (markdown.length > MAX_LENGTH) return false;
  const text = markdown.replace(/\r\n?/g, "\n");
  const regions = text.split(/\n[ \t]*\n/);
  if (regions.length > MAX_REGIONS) return false;
  let total = 0;
  for (const region of regions) {
    const delimiters = count(region, /[*_~[\]`]/g);
    if (delimiters > MAX_REGION_DELIMITERS || count(region, /\n/g) >= MAX_REGION_LINES) return false;
    total += delimiters;
  }
  return total <= MAX_DELIMITERS
    && count(text, /<[?!]/g) * text.length <= MAX_LOOKAHEAD_READS
    && count(text, /^[ \t]*(?:>|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|=+[ \t]*$|-+[ \t]*$)/gm) <= MAX_STRUCTURE_LINES
    && nesting(text) <= MAX_NESTING;
}

/** The bounds `markdownSafe` checks. */
export const MAX_LENGTH = 64 * 1024, MAX_NESTING = 32, MAX_STRUCTURE_LINES = 1000, MAX_REGIONS = 3000, MAX_REGION_LINES = 2000;
export const MAX_REGION_DELIMITERS = 1000, MAX_DELIMITERS = 4000, MAX_LOOKAHEAD_READS = 8_000_000;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** The most containers one line opens or sits in (its markers, and its indentation), counted to just past the limit. */
function nesting(text: string): number {
  let most = 0;
  for (const line of text.split("\n")) {
    const marker = /[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))/y;
    let depth = 0;
    while (depth <= MAX_NESTING && marker.exec(line)) depth++;
    depth += Math.floor(/^[ \t]*/.exec(line)![0].replaceAll("\t", "    ").length / (depth ? 2 : 4));
    if (depth > most) most = depth;
    if (most > MAX_NESTING) break;
  }
  return most;
}
