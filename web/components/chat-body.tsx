import { createContext, memo, startTransition, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatBody, ChatNode } from "../../src/core/chat-view";
import { isBlock, linkAllowed } from "../../src/core/chat-view";
import { richText } from "../../src/core/rich-text";
import { markdownKey, type MarkdownRenderer, type PageEntry } from "../markdown-renderer";

/** A quote in Household's frame longer than this (lines, or characters) shows its start until "Show all". */
export const QUOTE_LINES = 30;
export const QUOTE_CHARS = 4096;

/** How many lines `text` has. */
const linesOf = (text: string) => { let lines = 1; for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines++; return lines; };

/** Whether a quote's text is long enough to fold: past `QUOTE_LINES` lines or `QUOTE_CHARS` characters. */
export const quoteFolds = (text: string) => text.length > QUOTE_CHARS || linesOf(text) > QUOTE_LINES;

/** What a folded quote shows: its first `QUOTE_LINES` lines, at most `QUOTE_CHARS` characters. */
export function quoteHead(text: string): string {
  let end = 0;
  for (let line = 0; line < QUOTE_LINES && end !== -1; line++) end = text.indexOf("\n", end + (line === 0 ? 0 : 1));
  return text.slice(0, Math.min(end === -1 ? text.length : end, QUOTE_CHARS));
}

/** Whether a body holds a quote that folds (Household's own nodes: a card quoting a bot's long words). */
export function foldsQuote(body: ChatBody): boolean {
  if (body.markup !== "nodes") return false;
  const walk = (nodes: readonly ChatNode[]): boolean => nodes.some((node) => node.t === "quote" ? quoteFolds(richText(node.c)) : "c" in node && walk(node.c));
  return walk(body.nodes);
}

/**
 * Whether a message's long quotes are shown whole (`open`), and how to show them (`show`). Without a provider, they are:
 * only a message that folds them (`ChatMessage`) says otherwise.
 */
export const QuoteFold = createContext<{ open: boolean; show: () => void }>({ open: true, show: () => {} });

/**
 * A quote in Household's frame: outside content. A long one (`quoteFolds`) shows its start as text and "Show all (n
 * lines)" until its message opens it; only then is the rest mounted.
 */
function FramedQuote({ node }: { node: { c: ChatNode[] } }) {
  const fold = useContext(QuoteFold);
  const text = useMemo(() => richText(node.c), [node]);
  if (fold.open || !quoteFolds(text)) return <blockquote className="chat-outside">{node.c.map((child, at) => element(child, at, false))}</blockquote>;
  return (
    <blockquote className="chat-outside chat-folded">
      {quoteHead(text)}…
      <button type="button" className="text-btn chat-show-all" onClick={fold.show}>Show all ({linesOf(text)} lines)</button>
    </blockquote>
  );
}

/** A message's text, as plain text: its line breaks kept, nothing read as markup. */
export function PlainText({ text }: { text: string }) {
  return <div className="chat-plain">{text}</div>;
}

/**
 * A tree of `ChatNode`s as React elements: only these elements, no markup from the text, links per `linkAllowed`.
 * Drawn again only for another tree (`memo` on the tree's identity), never for a poll that changed nothing.
 * `framed`: Household's own words (a notice or a card): a quote in them is outside content (a bot's words, a log
 * line), drawn apart from Household's text, and a code span is a value (a folder, a branch), set apart in monospace.
 */
export const ChatNodes = memo(function ChatNodes({ nodes, framed = false, lines = false }: { nodes: readonly ChatNode[]; framed?: boolean; lines?: boolean }) {
  return <div className={lines ? "chat-rich chat-lines" : "chat-rich"}>{nodes.map((node, key) => element(node, key, framed))}</div>;
});

/**
 * What a Markdown body is bound to: its renderer, its message and its exact text. A tree counts only for the binding
 * it was made for: a body that switches renderers, or whose text changes, never shows the tree it held before.
 */
export interface MarkdownBinding { renderer: MarkdownRenderer; id: string; text: string }
/**
 * One registration of a body with its renderer's page budget (`bindMarkdownBody`): every bind makes a new one, so a
 * grant counts only for the registration that received it, never after a rebind (A → B → A, plain → Markdown).
 */
export type MarkdownRegistration = { readonly binding: MarkdownBinding };
/** What a Markdown body holds: the tree made for a binding, and the page's grant for one registration. */
export interface MarkdownBodyState { tree?: MarkdownBinding & { nodes: ChatNode[] }; grant?: { registration: MarkdownRegistration; granted: boolean } }

const same = (a: MarkdownBinding, b: MarkdownBinding) => a.renderer === b.renderer && a.id === b.id && a.text === b.text;

/** The tree to show: only one made for the current registration's binding, granted to that very registration. */
export function shownTree(registration: MarkdownRegistration | undefined, state: MarkdownBodyState): ChatNode[] | undefined {
  return registration && state.tree && state.grant?.registration === registration && state.grant.granted && same(state.tree, registration.binding) ? state.tree.nodes : undefined;
}

/**
 * Binds a Markdown body to its renderer for its message and text: registers it with the page budget (`recency`),
 * asks for its tree (from the cache or the worker), and reports both through `set`. Plain until then: nothing is
 * shown before the grant, not even a cached tree. Returns its new registration (the only one its grants count for),
 * the entry to reorder, and what unbinds it: gives its room back and, if no one else waits for its tree, drops its
 * request.
 */
export function bindMarkdownBody(binding: MarkdownBinding, key: string, recency: number, set: {
  tree: (tree: MarkdownBinding & { nodes: ChatNode[] }) => void;
  grant: (grant: { registration: MarkdownRegistration; granted: boolean }) => void;
}): { registration: MarkdownRegistration; entry: PageEntry; unbind: () => void } {
  const { renderer, id, text } = binding;
  const registration: MarkdownRegistration = { binding };
  let current = true;
  const entry = renderer.register(key, recency, (granted) => { if (current) set.grant({ registration, granted }); });
  const take = (result: ReturnType<MarkdownRenderer["cached"]>) => {
    if (!current || !result) return;
    if ("nodes" in result) set.tree({ ...binding, nodes: result.nodes });
    entry.resize("nodes" in result ? result.size : undefined);
  };
  const known = renderer.cached(id, text);
  const request = known ? undefined : renderer.request(id, text);
  if (known) take(known);
  else void request!.promise.then(take);
  return { registration, entry, unbind: () => { current = false; entry.release(); request?.cancel(); } };
}

/**
 * A message's body (`ChatBody`): Household's nodes as they are; plain text as it is; a bot's Markdown rendered by
 * `renderer` (in its worker, within its budget). It starts as plain text, cached or not, and shows its tree only
 * once the page budget grants it (`MarkdownRenderer.register`, newest first: `recency` counts the messages newer
 * than this one), and only for this exact text (an edited message never shows its old tree). The grant comes in a
 * transition, so a page of trees never blocks input; losing it, or the renderer giving up, shows plain text again.
 */
export function ChatBodyView({ id, body, renderer, recency, framed }: { id: string; body: ChatBody; renderer: MarkdownRenderer; recency: number; framed?: boolean }) {
  const text = body.markup === "nodes" ? "" : body.text;
  const key = body.markup === "markdown" ? markdownKey(id, text) : undefined;
  const [state, setState] = useState<MarkdownBodyState>({});
  const entry = useRef<PageEntry>(undefined);
  const registration = useRef<MarkdownRegistration>(undefined);
  const latest = useRef(recency);
  latest.current = recency;
  useEffect(() => {
    if (key === undefined) return;
    const bound = bindMarkdownBody({ renderer, id, text }, key, latest.current, {
      tree: (tree) => setState((now) => ({ ...now, tree })),
      grant: (grant) => startTransition(() => setState((now) => ({ ...now, grant }))),
    });
    entry.current = bound.entry;
    registration.current = bound.registration;
    return () => { bound.unbind(); entry.current = undefined; registration.current = undefined; };
  }, [key, id, text, renderer]);
  useEffect(() => { entry.current?.reorder(recency); }, [recency]);
  if (body.markup === "nodes") return <HouseholdNodes nodes={body.nodes} framed={framed} />;
  const current = registration.current;
  const nodes = key !== undefined && current && same(current.binding, { renderer, id, text }) ? shownTree(current, state) : undefined;
  return nodes ? <ChatNodes nodes={nodes} /> : <PlainText text={text} />;
}

/**
 * Household's own nodes, with their line breaks kept (a card is written a field per line: "Secret: …", "For: …"). The
 * breaks stay in the text, drawn by the container's CSS (`.chat-lines`: `white-space: pre-wrap`), so no element is made
 * per line, however many lines a quote holds. Made again only for another tree.
 */
function HouseholdNodes({ nodes, framed }: { nodes: readonly ChatNode[]; framed?: boolean }) {
  const edged = useMemo(() => householdLines(nodes), [nodes]);
  return <ChatNodes nodes={edged} framed={framed} lines />;
}

/**
 * Household's own words as `.chat-lines` draws them: the same nodes, with one line break taken off where text meets a
 * block (a quote), which starts on a line of its own anyway. Nothing is added: a bot's Markdown never comes here, its
 * soft breaks stay spaces.
 */
export function householdLines(nodes: readonly ChatNode[]): ChatNode[] {
  const out: ChatNode[] = [];
  nodes.forEach((node, at) => {
    if (node.t === "text") {
      const before = nodes[at - 1], after = nodes[at + 1];
      let text = node.v;
      if (before && isBlock(before)) text = text.replace(/^\n/, "");
      if (after && isBlock(after)) text = text.replace(/\n$/, "");
      if (text) out.push({ t: "text", v: text });
    } else if ("c" in node) out.push({ ...node, c: householdLines(node.c) } as ChatNode);
    else out.push(node);
  });
  return out;
}

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function element(node: ChatNode, key: number, framed = false): ReactNode {
  // Inside a quote it is no longer Household's words: what it holds is drawn as it is anywhere.
  const children = (inner = framed) => "c" in node ? node.c.map((child, at) => element(child, at, inner)) : null;
  switch (node.t) {
    case "text": return node.v;
    case "quote": return framed ? <FramedQuote key={key} node={node} /> : <blockquote key={key}>{children()}</blockquote>;
    case "code": return framed ? <code key={key} className="chat-value">{node.v}</code> : <code key={key}>{node.v}</code>;
    case "p": return <p key={key}>{children()}</p>;
    case "h": { const Heading = HEADINGS[Math.min(Math.max((node.level ?? 3) - 1, 0), 5)]!; return <Heading key={key}>{children()}</Heading>; }
    case "ul": return <ul key={key}>{children()}</ul>;
    case "ol": return <ol key={key} start={Number.isSafeInteger(node.start) ? node.start : undefined}>{children()}</ol>;
    case "li": return <li key={key}>{children()}</li>;
    case "table": {
      const head = node.c.filter((row) => row.t === "row" && row.head), body = node.c.filter((row) => !(row.t === "row" && row.head));
      return <div key={key} className="chat-table"><table>{head.length > 0 && <thead>{head.map((row, at) => element(row, at, framed))}</thead>}<tbody>{body.map((row, at) => element(row, at, framed))}</tbody></table></div>;
    }
    case "row": return node.head
      ? <tr key={key}>{node.c.map((cell, at) => cell.t === "cell" ? <th key={at}>{cell.c.map((child, inner) => element(child, inner, framed))}</th> : element(cell, at, framed))}</tr>
      : <tr key={key}>{children()}</tr>;
    case "cell": return <td key={key}>{children()}</td>;
    case "b": return <strong key={key}>{children()}</strong>;
    case "i": return <em key={key}>{children()}</em>;
    case "s": return <s key={key}>{children()}</s>;
    case "u": return <u key={key}>{children()}</u>;
    case "pre": return <pre key={key} data-lang={node.lang}><code>{node.v}</code></pre>;
    case "a": return linkAllowed(node.url) ? <a key={key} href={node.url} target="_blank" rel="noopener noreferrer nofollow">{children()}</a> : <span key={key}>{children()}</span>;
    case "br": return <br key={key} />;
    case "hr": return <hr key={key} />;
    case "image": return <span key={key} className="chat-image" title="An image: not loaded">🖼 {node.alt}</span>;
    default: return null;
  }
}
