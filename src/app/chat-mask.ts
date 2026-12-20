import type { StatusView } from "../core/channel";
import { codeLanguage, isBlock, linkAllowed, mergedText, type ChatAuthor, type ChatEntryView, type ChatLiveView, type ChatNode } from "../core/chat-view";
import { markHidden } from "../core/hidden-text";
import { valuesRedactor } from "../core/redact";
import { decodeEntities, richText } from "../core/rich-text";

/**
 * What the web chat sends a client, masked: every secret value Household holds (`secrets`, the daemon's whole set;
 * values under 3 characters are not masked) taken out of every string that leaves the server, then every hidden
 * character made visible (`markHidden`). Pure: the values come in.
 *
 * A message's tree is masked leaf by leaf: text, code, a code block and its language (kept only while still a plain
 * name), a link's address (masked: no link, its text stays), an image's description. Then each block is checked
 * whole: a value split across nodes (`ab**cd**`, `ab\`cd\``), or written with character references or escapes the
 * leaves still carry (raw HTML is text as written), makes that block masked plain text.
 */
export interface ChatMasker {
  nodes(nodes: readonly ChatNode[]): ChatNode[];
  entry(entry: ChatEntryView): ChatEntryView;
  live(live: ChatLiveView): ChatLiveView;
  /** One string: masked, its hidden characters made visible. */
  text(value: string): string;
}

export function chatMasker(secrets: Iterable<string>): ChatMasker {
  const redact = valuesRedactor(secrets);
  const text = (value: string) => markHidden(redact(value));
  const nodes = (all: readonly ChatNode[]) => groups(all.map((node) => leaves(node, redact))).flatMap((group) => checked(group, redact)).map(shown);
  return {
    nodes,
    text,
    entry: (entry) => {
      const { buttons, link, outcome, reaction, ...rest } = entry;
      return {
        ...rest,
        from: author(entry.from, text),
        body: nodes(entry.body),
        ...(buttons ? { buttons: { ...buttons, rows: buttons.rows.map((row) => row.map(text)), ...(buttons.note !== undefined ? { note: text(buttons.note) } : {}) } } : {}),
        ...(outcome !== undefined ? { outcome: text(outcome) } : {}),
        // A link whose address held a value goes: half an address opens somewhere else.
        ...(link && redact(link.url) === link.url && linkAllowed(link.url, true) ? { link: { label: text(link.label), url: markHidden(link.url) } } : {}),
        ...(reaction !== undefined ? { reaction: text(reaction) } : {}),
      };
    },
    live: (live) => live.status ? { ...live, status: { ref: live.status.ref, view: status(live.status.view, text) } } : live,
  };
}

/** `nodes` masked against `secrets` (`chatMasker`). */
export const maskNodes = (nodes: readonly ChatNode[], secrets: Iterable<string>): ChatNode[] => chatMasker(secrets).nodes(nodes);
/** Every string of an entry masked against `secrets`, its hidden characters made visible (`chatMasker`). */
export const maskEntry = (entry: ChatEntryView, secrets: Iterable<string>): ChatEntryView => chatMasker(secrets).entry(entry);
/** The live status line and its stop label masked against `secrets` (`chatMasker`). */
export const maskLive = (live: ChatLiveView, secrets: Iterable<string>): ChatLiveView => chatMasker(secrets).live(live);

type Redact = (text: string) => string;

function author(from: ChatAuthor, text: (value: string) => string): ChatAuthor {
  switch (from.kind) {
    case "person": return { ...from, name: text(from.name) };
    case "bot": return { ...from, name: text(from.name), title: text(from.title) };
    case "quoted": return { ...from, name: text(from.name) };
    default: return from;
  }
}

function status(view: StatusView, text: (value: string) => string): StatusView {
  if (view.state === "over") return { state: "over", title: text(view.title) };
  return { state: "working", line: text(view.line), ...(view.stop !== undefined ? { stop: text(view.stop) } : {}) };
}

/** A block's numbers (a heading's level, an ordered list's start), as they are. */
const numbers = (node: { level?: number; start?: number }) => ({ ...(node.level !== undefined ? { level: node.level } : {}), ...(node.start !== undefined ? { start: node.start } : {}) });

/** Step one: each leaf field masked; a link whose address changed (or may not open) is its text; a language no longer a plain name goes. */
function leaves(node: ChatNode, redact: Redact): ChatNode[] {
  switch (node.t) {
    case "text": case "code": return [{ t: node.t, v: redact(node.v) }];
    case "pre": {
      const lang = node.lang === undefined ? undefined : codeLanguage(redact(node.lang));
      return [{ t: "pre", v: redact(node.v), ...(lang ? { lang } : {}) }];
    }
    case "a": {
      const c = mergedText(node.c.flatMap((child) => leaves(child, redact)));
      return redact(node.url) === node.url && linkAllowed(node.url, true) ? [{ t: "a", url: node.url, c }] : c;
    }
    case "image": return [{ t: "image", alt: redact(node.alt) }];
    case "br": case "hr": return [{ t: node.t }];
    case "b": case "i": case "s": case "u": return [{ t: node.t, c: mergedText(node.c.flatMap((child) => leaves(child, redact))) }];
    default: return [{ t: node.t, c: mergedText(node.c.flatMap((child) => leaves(child, redact))), ...numbers(node) }];
  }
}

/** The top level as the units checked whole: each block, and each run of inline nodes between blocks. */
function groups(all: ChatNode[][]): { inline: boolean; nodes: ChatNode[] }[] {
  const out: { inline: boolean; nodes: ChatNode[] }[] = [];
  for (const node of all.flat()) {
    const last = out[out.length - 1];
    if (isBlock(node)) out.push({ inline: false, nodes: [node] });
    else if (last?.inline) last.nodes.push(node);
    else out.push({ inline: true, nodes: [node] });
  }
  return out.map((group) => group.inline ? { ...group, nodes: mergedText(group.nodes) } : group);
}

/** Backslash escapes as what they stand for. */
const unescaped = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, "$1");

/**
 * Step two: a unit whose text as a whole (or with its character references and escapes read) still holds a value
 * is masked plain text, its lines kept; an inline run stays inline, a block is a paragraph.
 */
function checked(group: { inline: boolean; nodes: ChatNode[] }, redact: Redact): ChatNode[] {
  const plain = richText(group.nodes);
  const leak = [plain, decodeEntities(plain), unescaped(plain), unescaped(decodeEntities(plain))].find((form) => redact(form) !== form);
  if (leak === undefined) return group.nodes;
  const lines = redact(leak).split("\n").flatMap((line, index): ChatNode[] => [...(index ? [{ t: "br" } as const] : []), ...(line ? [{ t: "text", v: line } as const] : [])]);
  return group.inline ? lines : [{ t: "p", c: lines }];
}

/** Step three: every string made to show its hidden characters. */
function shown(node: ChatNode): ChatNode {
  switch (node.t) {
    case "text": case "code": return { t: node.t, v: markHidden(node.v) };
    case "pre": return { t: "pre", v: markHidden(node.v), ...(node.lang ? { lang: markHidden(node.lang) } : {}) };
    case "a": return { t: "a", url: markHidden(node.url), c: node.c.map(shown) };
    case "image": return { t: "image", alt: markHidden(node.alt) };
    case "br": case "hr": return { t: node.t };
    case "b": case "i": case "s": case "u": return { t: node.t, c: node.c.map(shown) };
    default: return { t: node.t, c: node.c.map(shown), ...numbers(node) };
  }
}
