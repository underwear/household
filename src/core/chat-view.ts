import type { Choices, LinkButton, StatusView } from "./channel";
import type { Trust } from "./header";

/**
 * What the web chat shows, as data. A message's body (`ChatBody`) is one of:
 * - `markdown`: a bot's text as it wrote it, masked. The daemon never parses it: the web parses it in a Worker into
 *   `ChatNode`s within a time and size budget (web/markdown-renderer.ts), else shows it as plain text.
 * - `nodes`: Household's own HTML, parsed on the server (`core/rich-text.ts`) into `ChatNode`s, masked leaf by leaf.
 * - `plain`: anything else, shown as written (line breaks kept).
 *
 * `ChatNode` blocks: `p`, `h` (`level` 1–6), `quote`, `ul` and `ol` (`start`: its first number, when not 1) of `li`, `table` of `row` (`head`: its header row) of `cell`, `pre`
 * (code as written, `lang` only when it is a plain language name, `codeLanguage`), `hr`. Inline: `text`, `b`, `i`,
 * `s`, `u`, `code`, `a` (only a `linkAllowed` address), `br`, `image` (its description only: no address is loaded).
 * Only these fields: no positions, titles or other metadata a client could be talked into showing.
 */
export type ChatNode =
  | { t: "p" | "h" | "quote" | "li" | "cell" | "row" | "table" | "ul" | "ol"; c: ChatNode[]; level?: number; start?: number; head?: true }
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
 * Whether a link in a message (an `a` node, or a link in a bot's Markdown as the client renders it) may open `url`:
 * `https:`, `http:` or `mailto:`, never a relative address. Checked as written: a leading space or a split scheme
 * (`java\tscript:`) is no link.
 */
export function linkAllowed(url: string): boolean {
  return /^(?:https?:|mailto:)/i.test(url);
}

/**
 * Whether an entry's link button (Household's own, `ChatEntryView.link`) may open `url`: `https:`, or a path of the
 * admin's own: written with no control character (a tab between slashes makes `/\t/host` another host), backslash,
 * `..` or `%2e`, starting with `/workspaces/`, and still there once parsed on the same origin.
 */
export function entryLinkAllowed(url: string): boolean {
  if (/^https:/i.test(url)) return true;
  if (!url.startsWith("/workspaces/") || /[\u0000-\u001F\u007F\\]|\.\.|%2e/i.test(url)) return false;
  try {
    const parsed = new URL(url, "http://x");
    return parsed.origin === "http://x" && parsed.pathname.startsWith("/workspaces/");
  } catch {
    return false;
  }
}

/** A bot, sideworker or scout of a workspace, as the chat lists them. */
export interface ChatAgentsView {
  agents: { name: string; title: string; emoji: string; role: "bot" | "sideworker" | "scout"; parent?: string; incarnation: string | null; ended?: true }[];
  /** Its workspace is paused, and why: its history reads as ever, and what is written is kept for its bots, which wait. */
  paused?: string;
}
export interface ChatChannelView {
  channel: { id: string; kind: string; name: string; platform: string; builtin: boolean; open: boolean };
  writable: boolean;
  home: boolean;
}
export interface ChatChannelsView {
  name: string; title: string; incarnation: string | null; channels: ChatChannelView[];
  /** Its workspace is paused, and why (`ChatAgentsView.paused`). */
  paused?: string;
}

/** Who an entry is from. `household`: Household's own words; `quoted`: content Household passed on from elsewhere. */
export type ChatAuthor =
  | { kind: "owner" }
  | { kind: "person"; name: string; trust: Trust }
  | { kind: "bot"; name: string; title: string }
  | { kind: "household"; as: "notice" | "card" | "earlier" }
  | { kind: "quoted"; source: "peer" | "inbox" | "relay"; name: string };

/**
 * A message's body, by how it is marked up (`ChatNode` above). `plain` with `code`: Household's own plain words, whose
 * spans between backticks are code; the server's masker turns it into `nodes` after masking the whole text, so a value
 * is never split across nodes before it is masked. A client never gets one.
 */
export type ChatBody = { markup: "markdown"; text: string } | { markup: "nodes"; nodes: ChatNode[] } | { markup: "plain"; text: string; code?: true };

/** One message of the chat as the client shows it: masked (`app/chat-mask.ts`), its hidden characters made visible. */
export interface ChatEntryView {
  id: string;
  at: string;
  from: ChatAuthor;
  relayed?: true;
  place: "own" | "shared";
  body: ChatBody;
  buttons?: { rows: Choices; note?: string; state: string; pressable: boolean };
  outcome?: string;
  link?: LinkButton;
  reaction?: string;
}

/** What the chat shows live under the newest entry: the turn's status post, and whether the bot is typing. */
export interface ChatLiveView { status?: { ref: string; view: StatusView }; typing: boolean }

export interface ChatPageView { channel: ChatChannelView; entries: ChatEntryView[]; more: boolean; live?: ChatLiveView }
