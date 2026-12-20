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
 * Should the parser throw (a release bundle carries its development builds, whose assertions throw), the text is
 * one plain paragraph as written, masked like any other. Nothing is logged: the caller may count it. `parse`: a seam
 * for tests.
 */
export function markdownNodes(markdown: string, parse: (markdown: string) => Root = gfmTree): ChatNode[] {
  let tree: Root;
  try { tree = parse(markdown); }
  catch { return markdown ? [{ t: "p", c: [{ t: "text", v: markdown }] }] : []; }
  return mdastNodes(tree);
}

const gfmTree = (markdown: string): Root => fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

/** An mdast tree as `ChatNode`s (`markdownNodes`). */
export function mdastNodes(tree: Root): ChatNode[] {
  return blocks(map(tree));
}

function map(node: Node): ChatNode[] {
  switch (node.type) {
    case "root": return node.children.flatMap(map);
    case "paragraph": return [{ t: "p", c: inline(node.children) }];
    case "heading": return [{ t: "h", level: node.depth, c: inline(node.children) }];
    case "thematicBreak": return [{ t: "hr" }];
    case "blockquote": return [{ t: "quote", c: blocks(node.children.flatMap(map)) }];
    case "list": return [{ t: node.ordered ? "ol" : "ul", c: node.children.flatMap(map), ...(node.ordered && typeof node.start === "number" && node.start !== 1 ? { start: node.start } : {}) }];
    case "listItem": {
      const content = blocks(node.children.flatMap(map));
      if (typeof node.checked !== "boolean") return [{ t: "li", c: content }];
      // A task: its box as text before its first line.
      const box: ChatNode = { t: "text", v: node.checked ? "☑ " : "☐ " }, [first, ...rest] = content;
      return [{ t: "li", c: first?.t === "p" ? [{ t: "p", c: merged([box, ...first.c]) }, ...rest] : [{ t: "p", c: [box] }, ...content] }];
    }
    case "code": {
      const lang = codeLanguage(node.lang);
      return [{ t: "pre", v: node.value, ...(lang ? { lang } : {}) }];
    }
    case "table": return [{ t: "table", c: node.children.flatMap(map) }];
    case "tableRow": return [{ t: "row", c: node.children.flatMap(map) }];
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
      const content = blocks(node.children.flatMap(map)), [first, ...rest] = content, mark: ChatNode = { t: "text", v: `[^${label(node.label, node.identifier)}]: ` };
      return first?.t === "p" ? [{ t: "p", c: merged([mark, ...first.c]) }, ...rest] : [{ t: "p", c: [mark] }, ...content];
    }
    case "yaml": return [{ t: "text", v: node.value }];
    default: return unknown(node);
  }
}

/** A node this mapper has no case for (an extension's, a future mdast's): its plain text. */
function unknown(node: never): ChatNode[] {
  const text = toString(node);
  return text ? [{ t: "text", v: text }] : [];
}

/** How a reference ends as written: `[label]` (full), `[]` (collapsed) or nothing (shortcut). */
const referenceEnd = (node: { referenceType: "full" | "collapsed" | "shortcut"; label?: string | null; identifier: string }) =>
  node.referenceType === "full" ? `[${label(node.label, node.identifier)}]` : node.referenceType === "collapsed" ? "[]" : "";

/** A label as written, its escapes and character references read (`sk\-…`, `&#45;` show as what they stand for). */
const label = (raw: string | null | undefined, identifier: string) => decodeEntities((raw ?? identifier).replace(/\\([!-/:-@[-`{-~])/g, "$1"));

function inline(children: Node[]): ChatNode[] {
  return merged(children.flatMap(map));
}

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
