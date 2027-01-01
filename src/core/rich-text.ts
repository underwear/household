import { codeLanguage, isBlock, linkAllowed, mergedText as merged, type ChatNode } from "./chat-view";

/**
 * Household's own HTML (its notices and cards recorded with format `html`, Telegram's dialect) as a `ChatNode`
 * tree, for clients that never take markup. A hand-written allowlist: `b`/`strong`, `i`/`em`, `u`/`ins`,
 * `s`/`strike`/`del`, `code`, `pre` (a `code class="language-…"` inside names its language), `blockquote`,
 * `a href`, `br`; a spoiler (`span class="tg-spoiler"`, `tg-spoiler`) is its text. Any other tag, a closing tag that
 * closes nothing open, and a tag left open (also one an outer closing tag passes over) are text as written. Entities
 * are decoded once (`&amp;lt;` is `&lt;`); one that is not an entity (`&&`, `&nosuch;`) is text. A link keeps its
 * address only when `linkAllowed`, its first `href` counting; otherwise it is its text.
 *
 * Bounded: past `MAX_RICH` characters the whole text is one text node as written; past `MAX_OPEN` open elements a
 * further tag is text; tags are read by one scan (`tagsOf`) in which a tag never spans a `<`, so each character is
 * read a bounded number of times.
 */
export function richNodes(html: string): ChatNode[] {
  if (html.length > MAX_RICH) return html ? [{ t: "text", v: html }] : [];
  const root: Open = { tag: "", nodes: [], source: "" };
  const stack: Open[] = [root];
  const top = () => stack[stack.length - 1]!;
  let at = 0;
  for (const match of tagsOf(html)) {
    text(top(), html.slice(at, match.index));
    at = match.index + match.source.length;
    const { source, closing } = match, name = match.name.toLowerCase(), rest = match.rest;
    if (closing) {
      // Closing an element: what is still open inside it was never closed, so it is text as written (a `pre`'s own
      // `code` excepted). Inside code, only the code itself closes.
      const index = stack.findLastIndex((open) => open.tag === name);
      const closes = index > 0 && !rest.trim() && (!inCode(stack, stack.length) || stack.slice(index + 1).every((open) => open.inPre));
      if (closes) {
        while (stack.length > index + 1) if (top().inPre) close(stack); else unclosed(stack);
        close(stack);
      } else text(top(), source);
      continue;
    }
    const attrs = attributes(rest);
    if (stack.length > MAX_OPEN) { text(top(), source); continue; }
    if (inCode(stack, stack.length)) {
      // Inside code, only a `pre`'s `code` is markup; anything else is code text as written.
      if (name === "code" && top().tag === "pre" && attrs) {
        top().lang = codeLanguage(/^language-(.+)$/.exec(attrs.class ?? "")?.[1]);
        stack.push({ tag: name, nodes: [], source, inPre: true });
      } else text(top(), source);
      continue;
    }
    if (name === "br" && attrs) { top().nodes.push({ t: "br" }); continue; }
    const spoiler = name === "tg-spoiler" || (name === "span" && attrs?.class === "tg-spoiler");
    if (attrs && (INLINE.has(name) || name === "blockquote" || name === "pre" || (name === "a" && attrs.href !== undefined) || spoiler))
      stack.push({ tag: name, nodes: [], source, href: name === "a" ? attrs.href : undefined });
    else text(top(), source);
  }
  text(top(), html.slice(at));
  while (stack.length > 1) unclosed(stack);
  return merged(root.nodes);
}

/**
 * Household's own plain text (a notice not written as HTML) as nodes: as written, a span between backticks (`/secret
 * <name> …`) a code span, the backticks gone. Nothing else is read as markup.
 */
export function plainNodes(text: string): ChatNode[] {
  const nodes: ChatNode[] = [];
  let at = 0;
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    if (match.index > at) nodes.push({ t: "text", v: text.slice(at, match.index) });
    nodes.push({ t: "code", v: match[1]! });
    at = match.index + match[0].length;
  }
  if (at < text.length) nodes.push({ t: "text", v: text.slice(at) });
  return nodes;
}

/**
 * The text of `nodes` (or of Household HTML): leaves joined, blocks on lines of their own, a row's cells by tabs.
 * `links`: a link's address kept after its text, «Book here (https://…)», where the text is not the address itself.
 */
export function richText(input: ChatNode[] | string, { links = false }: { links?: boolean } = {}): string {
  const nodes = typeof input === "string" ? richNodes(input) : input;
  // A block owes a line break to what follows it; a text that starts with one pays it.
  let out = "", owed = false;
  const put = (text: string) => {
    if (owed && text) { if (!text.startsWith("\n")) out += "\n"; owed = false; }
    out += text;
  };
  const write = (node: ChatNode) => {
    if (isBlock(node) && !owed && out && !out.endsWith("\n")) out += "\n";
    switch (node.t) {
      case "text": case "code": case "pre": put(node.v); break;
      case "br": put("\n"); break;
      case "hr": put("---"); break;
      case "image": put(node.alt); break;
      case "row": node.c.forEach((cell, index) => { if (index) put("\t"); for (const child of cell.t === "cell" ? cell.c : [cell]) write(child); }); break;
      case "a": { const from = out.length; for (const child of node.c) write(child); if (links && out.slice(from).trim() !== node.url) put(` (${node.url})`); break; }
      default: for (const child of node.c) write(child);
    }
    if (isBlock(node)) owed = true;
  };
  for (const node of nodes) write(node);
  return out;
}

/** `&lt;`, `&gt;`, `&amp;`, `&quot;`, `&apos;`, `&nbsp;` and numeric references decoded once; anything else as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF) ? String.fromCodePoint(code) : whole;
    }
    return Object.hasOwn(NAMED, name) ? NAMED[name]! : whole;
  });
}

/**
 * The tags of `html` in order: `<`, an optional `/`, a name (`[a-zA-Z][a-zA-Z0-9-]*`, all of it), then anything but
 * `<` and `>` (quoted parts may hold `>`, never `<`) up to `>`. A `<` that starts none is text. Each attempt reads
 * no further than the next `<`, so the scan is linear.
 */
function* tagsOf(html: string): Generator<{ index: number; source: string; closing: boolean; name: string; rest: string }> {
  const head = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/y;
  for (let at = html.indexOf("<"); at !== -1; ) {
    head.lastIndex = at;
    const found = head.exec(html);
    let end = -1, quote = "", scan = head.lastIndex;
    if (found) {
      for (; scan < html.length; scan++) {
        const character = html[scan]!;
        if (character === "<") break;
        if (quote) { if (character === quote) quote = ""; continue; }
        if (character === '"' || character === "'") quote = character;
        else if (character === ">") { end = scan; break; }
      }
    }
    if (found && end !== -1) {
      yield { index: at, source: html.slice(at, end + 1), closing: found[1] === "/", name: found[2]!, rest: html.slice(head.lastIndex, end) };
      at = html.indexOf("<", end + 1);
    } else at = html.indexOf("<", found ? Math.max(scan, at + 1) : at + 1);
  }
}

/** The longest Household HTML read as markup, and the most elements open at once. */
const MAX_RICH = 64 * 1024, MAX_OPEN = 32;
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };
const INLINE: ReadonlySet<string> = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "code"]);
const MARKS: Record<string, "b" | "i" | "u" | "s"> = { b: "b", strong: "b", i: "i", em: "i", u: "u", ins: "u", s: "s", strike: "s", del: "s" };

/** An element being read: its tag, what it holds so far, and how it was written (for when it is never closed). */
interface Open { tag: string; nodes: ChatNode[]; source: string; href?: string; lang?: string; inPre?: boolean }

/** Whether the element at `index` of the stack sits inside code (`code` or `pre` below it). */
const inCode = (stack: Open[], index: number) => stack.slice(1, index).some((open) => open.tag === "code" || open.tag === "pre");

/** A tag's attributes by name (values decoded), or undefined when they are not plain `name="value"` pairs. */
function attributes(rest: string): Record<string, string> | undefined {
  const found: Record<string, string> = {};
  // Pair after pair from where the last ended, never retried from each place (a long run of spaces stays linear).
  const pair = /\s+([a-zA-Z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/y;
  let at = 0;
  for (let match = pair.exec(rest); match; match = pair.exec(rest)) {
    const name = match[1]!.toLowerCase();
    // The first of a repeated attribute counts, as in a browser.
    if (!Object.hasOwn(found, name)) found[name] = decodeEntities(match[2] ?? match[3] ?? "");
    at = pair.lastIndex;
  }
  const left = rest.slice(at).trim();
  return left === "" || left === "/" ? found : undefined;
}

function text(into: Open, raw: string) {
  if (raw) into.nodes.push({ t: "text", v: decodeEntities(raw) });
}

/** The top element closed: made its node and added to its parent. */
function close(stack: Open[]) {
  const open = stack.pop()!, parent = stack[stack.length - 1]!, children = merged(open.nodes);
  const flat = () => richText(children);
  if (open.tag === "pre") parent.nodes.push({ t: "pre", v: flat(), ...(open.lang ? { lang: open.lang } : {}) });
  else if (open.tag === "code" && open.inPre) parent.nodes.push(...children);
  else if (open.tag === "code") parent.nodes.push({ t: "code", v: flat() });
  else if (open.tag === "blockquote") parent.nodes.push({ t: "quote", c: children });
  else if (open.tag === "a" && open.href !== undefined && linkAllowed(open.href)) parent.nodes.push({ t: "a", url: open.href, c: children });
  else if (Object.hasOwn(MARKS, open.tag)) parent.nodes.push({ t: MARKS[open.tag]!, c: children });
  else parent.nodes.push(...children); // a spoiler, a link that may not open
}

/** The top element never closed: its tag is text as written (decoded like any text), its content stays. */
function unclosed(stack: Open[]) {
  const open = stack.pop()!, parent = stack[stack.length - 1]!;
  text(parent, open.source);
  parent.nodes.push(...open.nodes);
}
