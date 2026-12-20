import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { toString } from "mdast-util-to-string";
import { gfm } from "micromark-extension-gfm";
import { codeLanguage, isBlock, linkAllowed, mergedText as merged, type ChatNode } from "../core/chat-view";
import { decodeEntities } from "../core/rich-text";

type Root = ReturnType<typeof fromMarkdown>;
type Node = Root | Root["children"][number];

/**
 * A bot's Markdown (GFM) as a `ChatNode` tree for the web chat: parsed on the server, never handed to a client as
 * markup. Every mdast node is mapped: blocks to blocks, strong/emphasis/delete to `b`/`i`/`s`, inline code to
 * `code`, a code block to `pre` (its language only when it is a plain name, its meta dropped), a link to `a` when
 * `linkAllowed` (else its text), an image to its description. Raw HTML, references and definitions are text as
 * written: a reference is never resolved into a link. A node this mapper does not know is its plain text
 * (`mdast-util-to-string`). Only `ChatNode` fields come out: no positions, titles or data.
 *
 * Bounded, as a bot writes it, because the parser runs on the daemon's one thread and is quadratic on some inputs
 * (`parseable`): text it could stall on, or nest too deep, is never parsed; a subtree deeper than `MAX_TREE` is its
 * plain text; and should parsing or mapping throw all the same (a stack overflow), the text is one plain paragraph
 * as written. The secret guard
 * (`app/chat-mask.ts`) then judges it like anything else. Nothing is logged: this module stays pure, and the
 * caller may count it. `parse`: a seam for tests.
 */
export function markdownNodes(markdown: string, parse: (markdown: string) => Root = gfmTree): ChatNode[] {
  if (!parseable(markdown)) return plain(markdown);
  try {
    return mdastNodes(parse(markdown));
  } catch {
    return plain(markdown);
  }
}

/** The most characters parsed as Markdown, containers opened on one line, and levels of the tree mapped. */
const MAX_MARKDOWN = 64 * 1024, MAX_NESTING = 32, MAX_TREE = 96;
/**
 * The most emphasis, strike, bracket and backtick characters in one paragraph-like region (text between blank
 * lines) and in all; and the most `<` times the length (each `<?`, `<!` or `<![CDATA[` reads ahead to the end).
 * Measured with micromark 4.0.3 at 64 KB: within these, its worst known inputs take about 100 ms; past them, seconds
 * (60 KB of `a_ ` takes 7 s, of `]` lines 9 s, of `<?` 5 s).
 */
const MAX_REGION_DELIMITERS = 1000, MAX_DELIMITERS = 4000, MAX_ANGLE_READS = 32_000_000;

/** Whether `markdown` is within what the parser reads in bounded time and depth (`MAX_*`). */
function parseable(markdown: string): boolean {
  if (markdown.length > MAX_MARKDOWN) return false;
  let total = 0;
  for (const region of markdown.split(/\n[ \t]*\n/)) {
    const delimiters = region.match(/[*_~[\]`]/g)?.length ?? 0;
    if (delimiters > MAX_REGION_DELIMITERS) return false;
    total += delimiters;
  }
  const angles = markdown.match(/</g)?.length ?? 0;
  return total <= MAX_DELIMITERS && angles * markdown.length <= MAX_ANGLE_READS && nesting(markdown) <= MAX_NESTING;
}

const gfmTree = (markdown: string): Root => fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

const plain = (markdown: string): ChatNode[] => markdown ? [{ t: "p", c: [{ t: "text", v: markdown }] }] : [];

/**
 * The most containers one line opens or sits in, counted no further than past the limit: its markers (`>`, `-`,
 * `*`, `+`, `1.`, `1)`), and a level for each four columns it is indented (a nested list needs at least two).
 */
function nesting(markdown: string): number {
  let most = 0;
  for (const line of markdown.split("\n")) {
    const marker = /[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))/y;
    let depth = Math.floor((/^[ \t]*/.exec(line)![0].replaceAll("\t", "    ").length) / 4);
    while (depth <= MAX_NESTING && marker.exec(line)) depth++;
    if (depth > most) most = depth;
    if (most > MAX_NESTING) break;
  }
  return most;
}

/** An mdast tree as `ChatNode`s (`markdownNodes`). */
export function mdastNodes(tree: Root): ChatNode[] {
  return blocks(map(tree, 0));
}

function map(node: Node, depth: number): ChatNode[] {
  if (depth > MAX_TREE) return flat(node);
  const each = (children: Node[]) => children.flatMap((child) => map(child, depth + 1));
  const inline = (children: Node[]) => merged(each(children));
  switch (node.type) {
    case "root": return each(node.children);
    case "paragraph": return [{ t: "p", c: inline(node.children) }];
    case "heading": return [{ t: "h", level: node.depth, c: inline(node.children) }];
    case "thematicBreak": return [{ t: "hr" }];
    case "blockquote": return [{ t: "quote", c: blocks(each(node.children)) }];
    case "list": return [{ t: node.ordered ? "ol" : "ul", c: each(node.children), ...(node.ordered && typeof node.start === "number" && node.start !== 1 ? { start: node.start } : {}) }];
    case "listItem": {
      const content = blocks(each(node.children));
      if (typeof node.checked !== "boolean") return [{ t: "li", c: content }];
      // A task: its box as text before its first line.
      const box: ChatNode = { t: "text", v: node.checked ? "☑ " : "☐ " }, [first, ...rest] = content;
      return [{ t: "li", c: first?.t === "p" ? [{ t: "p", c: merged([box, ...first.c]) }, ...rest] : [{ t: "p", c: [box] }, ...content] }];
    }
    case "code": {
      const lang = codeLanguage(node.lang);
      return [{ t: "pre", v: node.value, ...(lang ? { lang } : {}) }];
    }
    case "table": return [{ t: "table", c: each(node.children) }];
    case "tableRow": return [{ t: "row", c: each(node.children) }];
    case "tableCell": return [{ t: "cell", c: inline(node.children) }];
    case "text": return [{ t: "text", v: node.value }];
    case "strong": return [{ t: "b", c: inline(node.children) }];
    case "emphasis": return [{ t: "i", c: inline(node.children) }];
    case "delete": return [{ t: "s", c: inline(node.children) }];
    case "inlineCode": return [{ t: "code", v: node.value }];
    case "break": return [{ t: "br" }];
    case "link": return linkAllowed(node.url) ? [{ t: "a", url: node.url, c: inline(node.children) }] : inline(node.children);
    case "image": return [{ t: "image", alt: node.alt ?? "" }];
    case "html": return [{ t: "text", v: node.value }];
    // References and definitions as written, never resolved.
    case "linkReference": return merged([{ t: "text", v: "[" }, ...inline(node.children), { t: "text", v: `]${referenceEnd(node)}` }]);
    case "imageReference": return [{ t: "text", v: `![${node.alt ?? ""}]${referenceEnd(node)}` }];
    case "footnoteReference": return [{ t: "text", v: `[^${label(node.label, node.identifier)}]` }];
    case "definition": return [{ t: "p", c: [{ t: "text", v: `[${label(node.label, node.identifier)}]: ${node.url}${node.title ? ` "${node.title}"` : ""}` }] }];
    case "footnoteDefinition": {
      const content = blocks(each(node.children)), [first, ...rest] = content, mark: ChatNode = { t: "text", v: `[^${label(node.label, node.identifier)}]: ` };
      return first?.t === "p" ? [{ t: "p", c: merged([mark, ...first.c]) }, ...rest] : [{ t: "p", c: [mark] }, ...content];
    }
    case "yaml": return [{ t: "text", v: node.value }];
    default: return unknown(node);
  }
}

/** A node this mapper has no case for (an extension's, a future mdast's): its plain text. */
const unknown = (node: never): ChatNode[] => flat(node);

/** A node as its plain text. */
function flat(node: unknown): ChatNode[] {
  const text = toString(node);
  return text ? [{ t: "text", v: text }] : [];
}

/** How a reference ends as written: `[label]` (full), `[]` (collapsed) or nothing (shortcut). */
const referenceEnd = (node: { referenceType: "full" | "collapsed" | "shortcut"; label?: string | null; identifier: string }) =>
  node.referenceType === "full" ? `[${label(node.label, node.identifier)}]` : node.referenceType === "collapsed" ? "[]" : "";

/** A label as written, its escapes and character references read (`sk\-…`, `&#45;` show as what they stand for). */
const label = (raw: string | null | undefined, identifier: string) => decodeEntities((raw ?? identifier).replace(/\\([!-/:-@[-`{-~])/g, "$1"));

/** Block content: runs of inline nodes (raw HTML, a definition's neighbours) made paragraphs. */
function blocks(nodes: ChatNode[]): ChatNode[] {
  const out: ChatNode[] = [];
  let run: ChatNode[] = [];
  const flush = () => { if (run.length) out.push({ t: "p", c: merged(run) }); run = []; };
  for (const node of nodes) {
    if (isBlock(node)) { flush(); out.push(node); }
    else run.push(node);
  }
  flush();
  return out;
}
