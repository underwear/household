import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { toString } from "mdast-util-to-string";
import { gfm } from "micromark-extension-gfm";
import { codeLanguage, isBlock, linkAllowed, mergedText as merged, type ChatNode } from "../src/core/chat-view";
import { markHidden } from "../src/core/hidden-text";
import { decodeEntities } from "../src/core/rich-text";

type Root = ReturnType<typeof fromMarkdown>;
type Node = Root | Root["children"][number];

/** The most nodes a message's tree may have, and table cells in all; past either it shows as plain text. */
export const MARKDOWN_BUDGET = { nodes: 5_000, cells: 5_000 };
/** How deep the tree is mapped; a deeper subtree is its plain text. */
const MAX_TREE = 96;

/** The tree grew past its budget (`MARKDOWN_BUDGET`): the message shows as plain text. */
export class MarkdownBudgetExceeded extends Error {}

/**
 * A bot's Markdown (GFM) as a `ChatNode` tree, in the web chat's Markdown worker (`markdown-worker.ts`): never
 * markup, only the allowlisted nodes the chat draws as React elements. Blocks map to blocks, strong/emphasis/delete
 * to `b`/`i`/`s`, inline code to `code`, a code block to `pre` (its language only when a plain name, never its
 * meta), a link to `a` when `linkAllowed` (else its text), an image to its description (a placeholder: nothing is
 * loaded). Raw HTML is skipped. References and definitions stay text as written, never resolved. A node this does
 * not know is its plain text. Rows keep their own cells (never padded to the header's width). Every string it emits
 * shows its hidden characters (`markHidden`): the parser decodes character references (`&#x202E;`,
 * `&ZeroWidthSpace;`), which the server's masking saw only as written; a link whose address hides one is its text.
 *
 * Throws `MarkdownBudgetExceeded` past `budget`; how long parsing may take is the caller's (`markdown-renderer.ts`).
 */
export function markdownTree(markdown: string, budget = MARKDOWN_BUDGET): ChatNode[] {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  let nodes = 0, cells = 0;
  const made = <T extends ChatNode[]>(out: T): T => {
    nodes += out.length;
    if (nodes > budget.nodes || cells > budget.cells) throw new MarkdownBudgetExceeded();
    return out;
  };
  const map = (node: Node, depth: number): ChatNode[] => {
    if (depth > MAX_TREE) return made(flat(node));
    const each = (children: Node[]) => children.flatMap((child) => map(child, depth + 1));
    const inline = (children: Node[]) => merged(each(children));
    switch (node.type) {
      case "root": return each(node.children);
      case "paragraph": return made([{ t: "p", c: inline(node.children) }]);
      case "heading": return made([{ t: "h", level: node.depth, c: inline(node.children) }]);
      case "thematicBreak": return made([{ t: "hr" }]);
      case "blockquote": return made([{ t: "quote", c: blocks(each(node.children)) }]);
      case "list": return made([{ t: node.ordered ? "ol" : "ul", c: each(node.children), ...(node.ordered && typeof node.start === "number" && node.start !== 1 ? { start: node.start } : {}) }]);
      case "listItem": {
        const content = blocks(each(node.children));
        if (typeof node.checked !== "boolean") return made([{ t: "li", c: content }]);
        // A task: its box as text before its first line.
        const box: ChatNode = { t: "text", v: node.checked ? "☑ " : "☐ " }, [first, ...rest] = content;
        return made([{ t: "li", c: first?.t === "p" ? [{ t: "p", c: merged([box, ...first.c]) }, ...rest] : [{ t: "p", c: [box] }, ...content] }]);
      }
      case "code": {
        const lang = codeLanguage(node.lang);
        return made([{ t: "pre", v: node.value, ...(lang ? { lang } : {}) }]);
      }
      // A GFM table's first row is its header.
      case "table": return made([{ t: "table", c: each(node.children).map((row, at) => (at === 0 && row.t === "row" ? { ...row, head: true as const } : row)) }]);
      case "tableRow": return made([{ t: "row", c: each(node.children) }]);
      case "tableCell": cells++; return made([{ t: "cell", c: inline(node.children) }]);
      case "text": return made([{ t: "text", v: node.value }]);
      case "strong": return made([{ t: "b", c: inline(node.children) }]);
      case "emphasis": return made([{ t: "i", c: inline(node.children) }]);
      case "delete": return made([{ t: "s", c: inline(node.children) }]);
      case "inlineCode": return made([{ t: "code", v: node.value }]);
      case "break": return made([{ t: "br" }]);
      case "link": return linkAllowed(node.url) ? made([{ t: "a", url: node.url, c: inline(node.children) }]) : inline(node.children);
      case "image": return made([{ t: "image", alt: node.alt ?? "" }]);
      case "html": return [];
      // References and definitions as written, never resolved.
      case "linkReference": return made(merged([{ t: "text", v: "[" }, ...inline(node.children), { t: "text", v: `]${referenceEnd(node)}` }]));
      case "imageReference": return made([{ t: "text", v: `![${node.alt ?? ""}]${referenceEnd(node)}` }]);
      case "footnoteReference": return made([{ t: "text", v: `[^${label(node.label, node.identifier)}]` }]);
      case "definition": return made([{ t: "p", c: [{ t: "text", v: `[${label(node.label, node.identifier)}]: ${node.url}${node.title ? ` "${node.title}"` : ""}` }] }]);
      case "footnoteDefinition": {
        const content = blocks(each(node.children)), [first, ...rest] = content, mark: ChatNode = { t: "text", v: `[^${label(node.label, node.identifier)}]: ` };
        return made(first?.t === "p" ? [{ t: "p", c: merged([mark, ...first.c]) }, ...rest] : [{ t: "p", c: [mark] }, ...content]);
      }
      case "yaml": return made([{ t: "text", v: node.value }]);
      default: return made(unknown(node));
    }
  };
  return blocks(map(tree, 0)).flatMap(shown);
}

/** A node with every string made to show its hidden characters; a link whose address hides one, its text. */
function shown(node: ChatNode): ChatNode[] {
  switch (node.t) {
    case "text": case "code": return [{ t: node.t, v: markHidden(node.v) }];
    case "pre": return [{ ...node, v: markHidden(node.v) }];
    case "image": return [{ t: "image", alt: markHidden(node.alt) }];
    case "a": {
      const c = merged(node.c.flatMap(shown));
      return markHidden(node.url) === node.url ? [{ t: "a", url: node.url, c }] : c;
    }
    case "br": case "hr": return [node];
    default: return [{ ...node, c: merged(node.c.flatMap(shown)) }];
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

/** A label as written, its escapes and character references read. */
const label = (raw: string | null | undefined, identifier: string) => decodeEntities((raw ?? identifier).replace(/\\([!-/:-@[-`{-~])/g, "$1"));

/** Block content: runs of inline nodes made paragraphs. */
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
