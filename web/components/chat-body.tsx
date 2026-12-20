import { memo, startTransition, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChatBody, ChatNode } from "../../src/core/chat-view";
import { linkAllowed } from "../../src/core/chat-view";
import { markdownKey, type MarkdownRenderer, type PageEntry } from "../markdown-renderer";

/** A message's text, as plain text: its line breaks kept, nothing read as markup. */
export function PlainText({ text }: { text: string }) {
  return <div className="chat-plain">{text}</div>;
}

/**
 * A tree of `ChatNode`s as React elements: only these elements, no markup from the text, links per `linkAllowed`.
 * Drawn again only for another tree (`memo` on the tree's identity), never for a poll that changed nothing.
 */
export const ChatNodes = memo(function ChatNodes({ nodes }: { nodes: readonly ChatNode[] }) {
  return <div className="chat-rich">{nodes.map(element)}</div>;
});

/** What a Markdown body holds: the tree made for a key, and the page's grant for a key. */
export interface MarkdownBodyState { tree?: { key: string; nodes: ChatNode[] }; grant?: { key: string; granted: boolean } }

/** The tree to show for `key`: only one made from this exact text and granted room for it, else none (plain text). */
export function shownTree(key: string | undefined, state: MarkdownBodyState): ChatNode[] | undefined {
  return key !== undefined && state.tree?.key === key && state.grant?.key === key && state.grant.granted ? state.tree.nodes : undefined;
}

/**
 * Binds a Markdown body to `renderer` for `key`: registers it with the page budget (`recency`), takes its tree from
 * the cache or the worker, and reports both through `set`. Plain until then: nothing is shown before the grant,
 * not even a cached tree. Returns what unbinds it (and gives its room back), and the entry to reorder.
 */
export function bindMarkdownBody(renderer: MarkdownRenderer, id: string, text: string, key: string, recency: number, set: {
  tree: (tree: { key: string; nodes: ChatNode[] }) => void;
  grant: (grant: { key: string; granted: boolean }) => void;
}): { entry: PageEntry; unbind: () => void } {
  let current = true;
  const entry = renderer.register(recency, (granted) => { if (current) set.grant({ key, granted }); });
  const take = (result: ReturnType<MarkdownRenderer["cached"]>) => {
    if (!current || !result) return;
    if ("nodes" in result) set.tree({ key, nodes: result.nodes });
    entry.resize("nodes" in result ? result.size : undefined);
  };
  const known = renderer.cached(id, text);
  if (known) take(known);
  else void renderer.render(id, text).then(take);
  return { entry, unbind: () => { current = false; entry.release(); } };
}

/**
 * A message's body (`ChatBody`): Household's nodes as they are; plain text as it is; a bot's Markdown rendered by
 * `renderer` (in its worker, within its budget). It starts as plain text, cached or not, and shows its tree only
 * once the page budget grants it (`MarkdownRenderer.register`, newest first: `recency` counts the messages newer
 * than this one), and only for this exact text (an edited message never shows its old tree). The grant comes in a
 * transition, so a page of trees never blocks input; losing it, or the renderer giving up, shows plain text again.
 */
export function ChatBodyView({ id, body, renderer, recency }: { id: string; body: ChatBody; renderer: MarkdownRenderer; recency: number }) {
  const text = body.markup === "nodes" ? "" : body.text;
  const key = body.markup === "markdown" ? markdownKey(id, text) : undefined;
  const [state, setState] = useState<MarkdownBodyState>({});
  const entry = useRef<PageEntry>(undefined);
  const latest = useRef(recency);
  latest.current = recency;
  useEffect(() => {
    if (key === undefined) return;
    const bound = bindMarkdownBody(renderer, id, text, key, latest.current, {
      tree: (tree) => setState((now) => ({ ...now, tree })),
      grant: (grant) => startTransition(() => setState((now) => ({ ...now, grant }))),
    });
    entry.current = bound.entry;
    return () => { bound.unbind(); entry.current = undefined; };
  }, [key, id, text, renderer]);
  useEffect(() => { entry.current?.reorder(recency); }, [recency]);
  if (body.markup === "nodes") return <ChatNodes nodes={body.nodes} />;
  const nodes = shownTree(key, state);
  return nodes ? <ChatNodes nodes={nodes} /> : <PlainText text={text} />;
}

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function element(node: ChatNode, key: number): ReactNode {
  const children = () => "c" in node ? node.c.map(element) : null;
  switch (node.t) {
    case "text": return node.v;
    case "p": return <p key={key}>{children()}</p>;
    case "h": { const Heading = HEADINGS[Math.min(Math.max((node.level ?? 3) - 1, 0), 5)]!; return <Heading key={key}>{children()}</Heading>; }
    case "quote": return <blockquote key={key}>{children()}</blockquote>;
    case "ul": return <ul key={key}>{children()}</ul>;
    case "ol": return <ol key={key} start={Number.isSafeInteger(node.start) ? node.start : undefined}>{children()}</ol>;
    case "li": return <li key={key}>{children()}</li>;
    case "table": return <div key={key} className="chat-table"><table><tbody>{children()}</tbody></table></div>;
    case "row": return <tr key={key}>{children()}</tr>;
    case "cell": return <td key={key}>{children()}</td>;
    case "b": return <strong key={key}>{children()}</strong>;
    case "i": return <em key={key}>{children()}</em>;
    case "s": return <s key={key}>{children()}</s>;
    case "u": return <u key={key}>{children()}</u>;
    case "code": return <code key={key}>{node.v}</code>;
    case "pre": return <pre key={key} data-lang={node.lang}><code>{node.v}</code></pre>;
    case "a": return linkAllowed(node.url) ? <a key={key} href={node.url} target="_blank" rel="noopener noreferrer nofollow">{children()}</a> : <span key={key}>{children()}</span>;
    case "br": return <br key={key} />;
    case "hr": return <hr key={key} />;
    case "image": return <span key={key} className="chat-image" title="An image: not loaded">🖼 {node.alt}</span>;
    default: return null;
  }
}
