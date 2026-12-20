import { memo, startTransition, useEffect, useState, type ReactNode } from "react";
import type { ChatBody, ChatNode } from "../../src/core/chat-view";
import { linkAllowed } from "../../src/core/chat-view";
import { markdownKey, type MarkdownRenderer } from "../markdown-renderer";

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

/** A cached tree this small is drawn at once; a larger one in a transition, so a page of them never blocks input. */
const LIGHT_TREE = 300;

/**
 * A message's body (`ChatBody`): Household's nodes as they are; plain text as it is; a bot's Markdown rendered by
 * `renderer` (in its worker, within its budget), as plain text until its tree for this exact text arrives (an edited
 * message never shows its old tree), whenever the renderer gives up, and while the page already shows its most
 * trees (`MarkdownRenderer.mount`).
 */
export function ChatBodyView({ id, body, renderer }: { id: string; body: ChatBody; renderer: MarkdownRenderer }) {
  const text = body.markup === "nodes" ? "" : body.text;
  const key = body.markup === "markdown" ? markdownKey(id, text) : undefined;
  const [shown, setShown] = useState<{ key: string; nodes?: ChatNode[] } | undefined>(() => {
    const known = key === undefined ? undefined : renderer.cached(id, text);
    return key !== undefined && known && "nodes" in known && known.size <= LIGHT_TREE ? { key, nodes: known.nodes } : undefined;
  });
  useEffect(() => {
    if (key === undefined) return;
    let current = true, release: (() => void) | undefined;
    const show = (result: ReturnType<MarkdownRenderer["cached"]>) => {
      if (!current || !result) return;
      release = "nodes" in result ? renderer.mount(result.size) : undefined;
      const nodes = release && "nodes" in result ? result.nodes : undefined;
      startTransition(() => setShown({ key, ...(nodes ? { nodes } : {}) }));
    };
    const known = renderer.cached(id, text);
    if (known) show(known);
    else void renderer.render(id, text).then(show);
    return () => { current = false; release?.(); };
  }, [key, id, text, renderer]);
  if (body.markup === "nodes") return <ChatNodes nodes={body.nodes} />;
  if (key !== undefined && shown?.key === key && shown.nodes) return <ChatNodes nodes={shown.nodes} />;
  return <PlainText text={text} />;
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
