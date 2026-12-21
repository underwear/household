import type { StatusView } from "../core/channel";
import { plainNodes } from "../core/rich-text";
import { codeLanguage, entryLinkAllowed, linkAllowed, type ChatAuthor, type ChatBody, type ChatEntryView, type ChatLiveView, type ChatNode } from "../core/chat-view";
import { markHidden } from "../core/hidden-text";
import { valuesRedactor } from "../core/redact";

/**
 * The web chat's masking: display hygiene in the owner's own view, not a security boundary (D-48). Every string an
 * entry or the live status sends goes through the log redactor (`redactValues`, through `valuesRedactor`) with
 * `secrets` (`chatSecrets`: credentials of 8 characters or more), each value taken out as `CHAT_MARKER` (no Markdown
 * syntax: `[redacted]` would read as a link's text or label), then has its hidden characters made visible
 * (`markHidden`). The view is built anew field by field: nothing it does not name passes.
 *
 * A link whose address a value was taken out of, that may not open, or that hides characters is its text; an entry
 * link the same. What it does not catch, as in the logs: a value encoded otherwise or split across strings, short
 * or rotated values. `markHidden` judges each string alone: a joiner at the edge of a mark shows as its code.
 */
/** What a masked value shows as. */
export const CHAT_MARKER = "‹secret›";

export interface ChatMasker {
  entry(entry: ChatEntryView): ChatEntryView;
  live(live: ChatLiveView): ChatLiveView;
  /** One string of a view (an agent's title): masked, its hidden characters shown. */
  text(value: string): string;
}

export function chatMasker(secrets: Iterable<string>): ChatMasker {
  const redact = valuesRedactor(secrets, CHAT_MARKER);
  const text = (value: string) => markHidden(redact(value));
  const url = (value: string) => redact(value) === value && markHidden(value) === value;
  const node = (each: ChatNode): ChatNode[] => {
    switch (each.t) {
      case "text": return [{ t: "text", v: text(each.v) }];
      case "code": return [{ t: "code", v: text(each.v) }];
      case "pre": {
        const lang = codeLanguage(each.lang === undefined ? undefined : redact(each.lang));
        return [{ t: "pre", v: text(each.v), ...(lang ? { lang } : {}) }];
      }
      case "a": {
        const c = each.c.flatMap(node);
        return linkAllowed(each.url) && url(each.url) ? [{ t: "a", url: each.url, c }] : c;
      }
      case "image": return [{ t: "image", alt: text(each.alt) }];
      case "br": return [{ t: "br" }];
      case "hr": return [{ t: "hr" }];
      case "b": case "i": case "s": case "u": return [{ t: each.t, c: each.c.flatMap(node) }];
      case "h": {
        const { level } = each;
        return [{ t: "h", c: each.c.flatMap(node), ...(level !== undefined && Number.isInteger(level) && level >= 1 && level <= 6 ? { level } : {}) }];
      }
      case "p": case "quote": case "li": case "cell": case "row": case "table": case "ul": case "ol": return [{ t: each.t, c: each.c.flatMap(node) }];
      default: return []; // a kind this view does not know: nothing of it
    }
  };
  const body = (each: ChatBody): ChatBody => {
    switch (each.markup) {
      case "markdown": return { markup: "markdown", text: text(each.text) };
      case "nodes": return { markup: "nodes", nodes: each.nodes.flatMap(node) };
      // Household's plain words with code spans: masked whole, then split (a value is never cut in two before masking).
      default: return each.code ? { markup: "nodes", nodes: plainNodes(text(each.text)) } : { markup: "plain", text: text(each.text) };
    }
  };
  return {
    entry: (entry) => {
      const { buttons, link, outcome, reaction } = entry;
      return {
        id: entry.id, at: entry.at, from: author(entry.from, text), ...(entry.relayed ? { relayed: true as const } : {}), place: entry.place,
        body: body(entry.body),
        ...(buttons ? { buttons: { rows: buttons.rows.map((row) => row.map(text)), ...(buttons.note !== undefined ? { note: text(buttons.note) } : {}), state: buttons.state, pressable: buttons.pressable } } : {}),
        ...(outcome !== undefined ? { outcome: text(outcome) } : {}),
        ...(link && entryLinkAllowed(link.url) && url(link.url) ? { link: { label: text(link.label), url: link.url } } : {}),
        ...(reaction !== undefined ? { reaction: text(reaction) } : {}),
      };
    },
    text,
    live: (live) => live.status ? { status: { ref: live.status.ref, view: status(live.status.view, text) }, typing: live.typing } : { typing: live.typing },
  };
}

function author(from: ChatAuthor, text: (value: string) => string): ChatAuthor {
  switch (from.kind) {
    case "owner": return { kind: "owner" };
    case "person": return { kind: "person", name: text(from.name), trust: from.trust };
    case "bot": return { kind: "bot", name: text(from.name), title: text(from.title) };
    case "household": return { kind: "household", as: from.as };
    case "quoted": return { kind: "quoted", source: from.source, name: text(from.name) };
  }
}

function status(view: StatusView, text: (value: string) => string): StatusView {
  if (view.state === "over") return { state: "over", title: text(view.title) };
  return { state: "working", line: text(view.line), ...(view.stop !== undefined ? { stop: text(view.stop) } : {}) };
}
