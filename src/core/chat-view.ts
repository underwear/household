import type { Choices, LinkButton, StatusView } from "./channel";
import type { Trust } from "./header";

/**
 * What the web chat shows, as data: the admin and the CLI draw these, never markup. A message's text is a tree of
 * `ChatNode`s, built on the server from the bot's Markdown (`app/chat-markdown.ts`), Household's own HTML
 * (`core/rich-text.ts`) or plain text, then masked (`app/chat-mask.ts`). Only these fields: no positions, titles
 * or other metadata a client could be talked into showing.
 *
 * Blocks: `p`, `h` (`level` 1–6), `quote`, `ul` and `ol` (`start`: its first number, when not 1) of `li`, `table` of `row` of `cell`, `pre` (code as
 * written, `lang` only when it is a plain language name, `codeLanguage`), `hr`. Inline: `text`, `b`, `i`, `s`,
 * `u`, `code`, `a` (only a `linkAllowed` address), `br`, `image` (its description only: no address is loaded).
 */
export type ChatNode =
  | { t: "p" | "h" | "quote" | "li" | "cell" | "row" | "table" | "ul" | "ol"; c: ChatNode[]; level?: number; start?: number }
  | { t: "text"; v: string }
  | { t: "b" | "i" | "s" | "u"; c: ChatNode[] }
  | { t: "code"; v: string }
  | { t: "pre"; v: string; lang?: string }
  | { t: "a"; url: string; c: ChatNode[] }
  | { t: "br" }
  | { t: "hr" }
  | { t: "image"; alt: string };

/** The node kinds that stand as blocks of their own (each on its own lines); the rest run inline. */
const BLOCKS: ReadonlySet<ChatNode["t"]> = new Set(["p", "h", "quote", "li", "cell", "row", "table", "ul", "ol", "pre", "hr"]);

export const isBlock = (node: ChatNode): boolean => BLOCKS.has(node.t);

/** `nodes` with adjacent text nodes as one and empty ones gone. */
export function mergedText(nodes: readonly ChatNode[]): ChatNode[] {
  const out: ChatNode[] = [];
  for (const node of nodes) {
    const last = out[out.length - 1];
    if (node.t === "text" && last?.t === "text") out[out.length - 1] = { t: "text", v: last.v + node.v };
    else if (node.t !== "text" || node.v) out.push(node);
  }
  return out;
}

/** A code block's language as a client may show it: a plain name (`ts`, `c++`, `c#`, `objective-c`), else none. */
export function codeLanguage(lang: string | null | undefined): string | undefined {
  return lang && /^[A-Za-z0-9_+#.-]{1,32}$/.test(lang) ? lang : undefined;
}

/**
 * Whether a link may open `url`: `https:`, `http:` or `mailto:`; with `relative`, also a path of the admin's own
 * (`/workspaces/…`, never `//host`). Checked as written: a leading space or a split scheme (`java\tscript:`) is
 * no link.
 */
export function linkAllowed(url: string, relative = false): boolean {
  return /^(?:https?:|mailto:)/i.test(url) || (relative && /^\/workspaces\//.test(url));
}

/** A bot, sideworker or scout of a workspace, as the chat lists them. */
export interface ChatAgentsView {
  agents: { name: string; title: string; role: "bot" | "sideworker" | "scout"; parent?: string; incarnation: string | null; ended?: true }[];
}
export interface ChatChannelView {
  channel: { id: string; kind: string; name: string; platform: string; builtin: boolean; open: boolean };
  writable: boolean;
  home: boolean;
}
export interface ChatChannelsView { name: string; title: string; incarnation: string | null; channels: ChatChannelView[] }

/** Who an entry is from. `household`: Household's own words; `quoted`: content Household passed on from elsewhere. */
export type ChatAuthor =
  | { kind: "owner" }
  | { kind: "person"; name: string; trust: Trust }
  | { kind: "bot"; name: string; title: string }
  | { kind: "household"; as: "notice" | "card" | "earlier" }
  | { kind: "quoted"; source: "peer" | "inbox" | "relay"; name: string };

/** One message of the chat as the client shows it: masked, its hidden characters made visible. */
export interface ChatEntryView {
  id: string;
  at: string;
  from: ChatAuthor;
  relayed?: true;
  place: "own" | "shared";
  body: ChatNode[];
  buttons?: { rows: Choices; note?: string; state: string; pressable: boolean };
  outcome?: string;
  link?: LinkButton;
  reaction?: string;
}

/** What the chat shows live under the newest entry: the turn's status post, and whether the bot is typing. */
export interface ChatLiveView { status?: { ref: string; view: StatusView }; typing: boolean }

export interface ChatPageView { channel: ChatChannelView; entries: ChatEntryView[]; more: boolean; live?: ChatLiveView }
