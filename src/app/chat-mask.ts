import { decodeNamedCharacterReference } from "decode-named-character-reference";
import type { StatusView } from "../core/channel";
import { codeLanguage, entryLinkAllowed, linkAllowed, type ChatAuthor, type ChatEntryView, type ChatLiveView, type ChatNode } from "../core/chat-view";
import { markHidden, withoutHidden } from "../core/hidden-text";
import { valuesFinder } from "../core/redact";

/**
 * The web chat's secret guard: what leaves the server for a client never shows a value stored as a secret. It
 * masks nothing in part. If any string an entry would send (its text, code, languages, image descriptions, link
 * addresses, list numbers, buttons, note, outcome, link, reaction, author), in any of the forms it could be read
 * back from (`forms`), or the whole message joined, holds any secret (`secrets`: the daemon's whole set) in any of
 * its forms, the entry is withheld: who it is from, and a fixed line. The live status the same: a generic line.
 * An entry that passes is built anew field by field, every string with its hidden characters made visible
 * (`markHidden`); a link that is not allowed, or whose address hides characters, is its text.
 *
 * Limits, as for logs: values under 3 characters are not looked for (nor, with white space taken out, under 8); a
 * value rotated since, or written in a form not listed here (spelled out, re-encoded, split by other text), shows.
 * `markHidden` judges each string alone: a joiner at the edge of a mark (`می‌**خواهم**`) shows as its code.
 * Pure: the values come in.
 */
export interface ChatGuard {
  entry(entry: ChatEntryView): ChatEntryView;
  live(live: ChatLiveView): ChatLiveView;
}

/** What a withheld entry shows. */
export const WITHHELD = "🔒 Hidden: this message contains a value stored as a secret.";
/** What a withheld live status shows. */
const WITHHELD_STATUS = { line: "Working…", stop: "Stop", title: "Interrupted" };
/** What an author shows when its own name holds a secret. */
const HIDDEN_NAME = "🔒 Hidden";

export function chatGuard(secrets: Iterable<string>): ChatGuard {
  const holds = secretFinder(secrets);
  return {
    entry: (entry) => {
      const from = holds(authorStrings(entry.from)) ? hiddenAuthor(entry.from) : shownAuthor(entry.from);
      const header = { id: entry.id, at: entry.at, from, ...(entry.relayed ? { relayed: true as const } : {}), place: entry.place };
      if (holds(entryStrings(entry))) return { ...header, body: [{ t: "p", c: [{ t: "text", v: WITHHELD }] }], withheld: true };
      const { buttons, link, outcome, reaction } = entry;
      return {
        ...header,
        body: entry.body.flatMap(shown),
        ...(buttons ? { buttons: { rows: buttons.rows.map((row) => row.map(markHidden)), ...(buttons.note !== undefined ? { note: markHidden(buttons.note) } : {}), state: buttons.state, pressable: buttons.pressable } } : {}),
        ...(outcome !== undefined ? { outcome: markHidden(outcome) } : {}),
        ...(link && entryLinkAllowed(link.url) && markHidden(link.url) === link.url ? { link: { label: markHidden(link.label), url: link.url } } : {}),
        ...(reaction !== undefined ? { reaction: markHidden(reaction) } : {}),
      };
    },
    live: (live) => {
      if (!live.status) return { typing: live.typing };
      const view = live.status.view, withheld = holds(statusStrings(view));
      const next: StatusView = view.state === "over"
        ? { state: "over", title: withheld ? WITHHELD_STATUS.title : markHidden(view.title) }
        : { state: "working", line: withheld ? WITHHELD_STATUS.line : markHidden(view.line), ...(view.stop !== undefined ? { stop: withheld ? WITHHELD_STATUS.stop : markHidden(view.stop) } : {}) };
      return { status: { ref: live.status.ref, view: next }, typing: live.typing };
    },
  };
}

/** An entry through the guard (`chatGuard`). */
export const maskEntry = (entry: ChatEntryView, secrets: Iterable<string>): ChatEntryView => chatGuard(secrets).entry(entry);
/** A live view through the guard (`chatGuard`). */
export const maskLive = (live: ChatLiveView, secrets: Iterable<string>): ChatLiveView => chatGuard(secrets).live(live);

// ---------------------------------------------------------------------------------------------------------------
// What is looked at

function authorStrings(from: ChatAuthor): string[] {
  switch (from.kind) {
    case "person": case "quoted": return [from.name];
    case "bot": return [from.name, from.title];
    default: return [];
  }
}

function nodeStrings(node: ChatNode): string[] {
  switch (node.t) {
    case "text": case "code": return [node.v];
    case "pre": return [node.v, ...(node.lang !== undefined ? [node.lang] : [])];
    case "a": return [...urlForms(node.url), ...node.c.flatMap(nodeStrings)];
    case "image": return [node.alt];
    case "br": case "hr": return [];
    case "b": case "i": case "s": case "u": return node.c.flatMap(nodeStrings);
    default: return [...(node.start !== undefined ? [String(node.start)] : []), ...node.c.flatMap(nodeStrings)];
  }
}

function entryStrings(entry: ChatEntryView): string[] {
  return [
    ...authorStrings(entry.from), ...entry.body.flatMap(nodeStrings),
    ...(entry.buttons ? [...entry.buttons.rows.flat(), ...(entry.buttons.note !== undefined ? [entry.buttons.note] : [])] : []),
    ...(entry.outcome !== undefined ? [entry.outcome] : []),
    ...(entry.link ? [entry.link.label, ...urlForms(entry.link.url)] : []),
    ...(entry.reaction !== undefined ? [entry.reaction] : []),
  ];
}

const statusStrings = (view: StatusView): string[] => view.state === "over" ? [view.title] : [view.line, ...(view.stop !== undefined ? [view.stop] : [])];

/** An address as written, as a browser reads it (tabs and line breaks gone, `new URL`), each decoded up to three times, `+` as a space too. */
function urlForms(url: string): string[] {
  const out = new Set([url]);
  try { out.add(new URL(url).href); } catch { /* not an absolute address: as written only */ }
  for (const each of [...out]) {
    let decoded = each;
    for (let round = 0; round < 3; round++) {
      decoded = percentDecoded(decoded);
      out.add(decoded).add(decoded.replaceAll("+", " "));
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------------------------------------------
// Forms

/** Each run of `%XX` decoded as UTF-8 where it decodes; left as written where it does not. */
const percentDecoded = (text: string) => text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => { try { return decodeURIComponent(run); } catch { return run; } });

/** Every character reference decoded once: HTML's whole named table, decimal and hexadecimal; a semicolon optional. */
function entitiesDecoded(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,31});?/g, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF) ? String.fromCodePoint(code) : whole;
    }
    const decoded = decodeNamedCharacterReference(name);
    return decoded === false ? whole : decoded;
  });
}

/**
 * The ways a value can sit in a string and still be read back, each alone and one after another: line ends as
 * `\n`; percent-encoding read; character references read; backslash escapes read; NFKC (full-width, ligatures);
 * hidden characters gone; Markdown's marks (`*`, `_`, `~`, backticks) gone; runs of white space as one space.
 */
const STEPS: ((text: string) => string)[] = [
  (text) => text.replace(/\r\n?/g, "\n"),
  percentDecoded,
  entitiesDecoded,
  (text) => text.replace(/\\([!-/:-@[-`{-~])/g, "$1"),
  (text) => text.normalize("NFKC"),
  (text) => withoutHidden(text).text,
  (text) => text.replace(/[*_~`]/g, ""),
  (text) => text.replace(/\s+/g, " "),
];

function forms(text: string): string[] {
  const out = new Set([text]);
  let chained = text;
  for (const step of STEPS) {
    out.add(step(text));
    chained = step(chained);
    out.add(chained);
  }
  return [...out];
}

const spaceless = (text: string) => text.replace(/\s+/g, "");

/**
 * Whether any of `strings` (each, and all joined with nothing and with line breaks), in any of its forms, holds a
 * secret in any of its own: as stored, with `\n` and with `\r\n` line ends, through the same steps (a form shorter
 * than three quarters of the value is not looked for), each also URL-encoded and in base64 (`valuesFinder`). With
 * white space taken out, values of 8 characters or more.
 */
function secretFinder(secrets: Iterable<string>): (strings: string[]) => boolean {
  const values = [...new Set([...secrets].flatMap((value) => [value, value.replace(/\r\n/g, "\n"), value.replace(/\r?\n/g, "\r\n")]))];
  const derived = (value: string, made: string[]) => made.filter((form) => form === value || form.length >= value.length * 0.75);
  const plain = valuesFinder(values.flatMap((value) => derived(value, forms(value))));
  const long = values.filter((value) => value.length >= 8);
  const joined = valuesFinder(long.flatMap((value) => derived(value, forms(value).map(spaceless))), 8);
  return (strings) => [...strings, strings.join(""), strings.join("\n")].some((each) => forms(each).some((form) => plain(form) || joined(spaceless(form))));
}

// ---------------------------------------------------------------------------------------------------------------
// What is shown

function shownAuthor(from: ChatAuthor): ChatAuthor {
  switch (from.kind) {
    case "owner": return { kind: "owner" };
    case "person": return { kind: "person", name: markHidden(from.name), trust: from.trust };
    case "bot": return { kind: "bot", name: markHidden(from.name), title: markHidden(from.title) };
    case "household": return { kind: "household", as: from.as };
    case "quoted": return { kind: "quoted", source: from.source, name: markHidden(from.name) };
  }
}

function hiddenAuthor(from: ChatAuthor): ChatAuthor {
  switch (from.kind) {
    case "person": return { kind: "person", name: HIDDEN_NAME, trust: from.trust };
    case "bot": return { kind: "bot", name: HIDDEN_NAME, title: HIDDEN_NAME };
    case "quoted": return { kind: "quoted", source: from.source, name: HIDDEN_NAME };
    default: return shownAuthor(from);
  }
}

/** A node built anew from its own fields, its strings made to show their hidden characters. */
function shown(node: ChatNode): ChatNode[] {
  switch (node.t) {
    case "text": case "code": return [{ t: node.t, v: markHidden(node.v) }];
    case "pre": {
      const lang = codeLanguage(node.lang);
      return [{ t: "pre", v: markHidden(node.v), ...(lang ? { lang } : {}) }];
    }
    case "a": {
      const c = node.c.flatMap(shown);
      return linkAllowed(node.url) && markHidden(node.url) === node.url ? [{ t: "a", url: node.url, c }] : c;
    }
    case "image": return [{ t: "image", alt: markHidden(node.alt) }];
    case "br": case "hr": return [{ t: node.t }];
    case "b": case "i": case "s": case "u": return [{ t: node.t, c: node.c.flatMap(shown) }];
    default: {
      const { level, start } = node;
      return [{
        t: node.t, c: node.c.flatMap(shown),
        ...(node.t === "h" && level !== undefined && Number.isInteger(level) && level >= 1 && level <= 6 ? { level } : {}),
        ...(node.t === "ol" && start !== undefined && Number.isSafeInteger(start) && start >= 0 ? { start } : {}),
      }];
    }
  }
}
