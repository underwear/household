/*
 * Mail headers read strictly, for what an owner approves: a part's Content-Type with its parameters (RFC 2045, with
 * RFC 2231 continuations and extended values), and an address list (RFC 5322, a subset). Anything ambiguous or outside
 * what is handled is undefined, never a guess: the caller refuses what it cannot show as it will be sent.
 */

/** RFC 2045 tspecials, which end a token. */
const TSPECIALS = new Set([..."()<>@,;:\\\"/[]?="]);
const isToken = (char: string) => char > " " && char < "\u007f" && !TSPECIALS.has(char);

/** The WHATWG labels of US-ASCII (a decoder would read them as windows-1252): strict 7-bit here. */
const ASCII = new Set(["us-ascii", "ascii", "ansi_x3.4-1968"]);

/**
 * Bytes as text in `charset`, faithfully, or undefined: an unknown charset, bytes invalid in it, or (US-ASCII declared)
 * any byte above 0x7f. Never a lossy guess with replacement characters.
 */
export function decodeBytes(bytes: Uint8Array, charset: string): string | undefined {
  const label = charset.trim().toLowerCase();
  if (ASCII.has(label)) return bytes.every((byte) => byte < 0x80) ? new TextDecoder("utf-8").decode(bytes) : undefined;
  try { return new TextDecoder(label, { fatal: true }).decode(bytes); } catch { return undefined; }
}

/**
 * A header value's `; name=value` parameters from `at` on (names lowercased; RFC 2231 continuations and extended
 * values joined and decoded): undefined when one is malformed or repeated, given both plainly and by continuation, or
 * its continuations have a gap or a leading zero.
 */
function parameters(value: string, at: number): Map<string, string> | undefined {
  const space = () => { while (at < value.length && /[ \t\r\n]/.test(value[at]!)) at++; };
  const token = () => { const from = at; while (at < value.length && isToken(value[at]!)) at++; return value.slice(from, at); };
  const raw = new Map<string, string>();
  for (;;) {
    space();
    if (at >= value.length) break;
    if (value[at] !== ";") return undefined;
    at++;
    space();
    if (at >= value.length) break; // a trailing «;» is harmless
    const name = token().toLowerCase();
    space();
    if (!name || value[at] !== "=") return undefined;
    at++;
    space();
    let text: string;
    if (value[at] === "\"") {
      at++;
      text = "";
      for (;;) {
        if (at >= value.length) return undefined;
        const char = value[at++]!;
        if (char === "\"") break;
        if (char === "\\") { if (at >= value.length) return undefined; text += value[at++]; } else text += char;
      }
    } else {
      text = token();
      if (!text) return undefined;
    }
    if (raw.has(name)) return undefined; // repeated: which one counts is a guess
    raw.set(name, text);
  }
  // RFC 2231: name*, name*0, name*0*, name*1, … into one value each.
  const params = new Map<string, string>();
  const bases = new Set([...raw.keys()].map((name) => name.replace(/\*(\d+)?\*?$/, "")));
  for (const base of bases) {
    const plain = raw.get(base);
    const extended = raw.get(`${base}*`);
    const pieces = [...raw.keys()].flatMap((name) => {
      const match = /^(.*)\*(\d+)\*?$/.exec(name);
      return match && match[1] === base ? [{ name, digits: match[2]! }] : [];
    });
    if ([plain, extended, pieces.length ? true : undefined].filter((each) => each !== undefined).length > 1) return undefined;
    if (plain !== undefined) { params.set(base, plain); continue; }
    // A leading zero (`name*01`) is no index of RFC 2231's: two pieces could claim one place.
    if (pieces.some((piece) => /^0\d/.test(piece.digits))) return undefined;
    const parts = extended !== undefined ? [{ name: `${base}*`, index: 0 }] : pieces.map((piece) => ({ name: piece.name, index: Number(piece.digits) })).sort((a, b) => a.index - b.index);
    if (parts.some((part, index) => part.index !== index)) return undefined;
    // Every piece's bytes are joined first, then decoded once: a character may be split across pieces.
    let charset = "us-ascii";
    const bytes: number[] = [];
    for (const [index, part] of parts.entries()) {
      let text = raw.get(part.name)!;
      if (index === 0 && part.name.endsWith("*")) {
        const match = /^([^']*)'[^']*'(.*)$/.exec(text);
        if (!match) return undefined;
        charset = match[1] || "us-ascii";
        text = match[2]!;
      }
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) > 0x7f) return undefined;
        if (part.name.endsWith("*") && text[i] === "%") {
          const hex = text.slice(i + 1, i + 3);
          if (!/^[0-9a-f]{2}$/i.test(hex)) return undefined;
          bytes.push(parseInt(hex, 16));
          i += 2;
        } else bytes.push(text.charCodeAt(i));
      }
    }
    const decoded = decodeBytes(new Uint8Array(bytes), charset);
    if (decoded === undefined) return undefined;
    params.set(base, decoded);
  }
  return params;
}

/** A Content-Type value as its type and parameters (`parameters`), or undefined when anything in it is unclear. */
export function parseContentType(value: string): { type: string; params: Map<string, string> } | undefined {
  const match = /^[ \t]*([^\s/;]+)\/([^\s;]+)/.exec(value);
  if (!match || ![...match[1]!, ...match[2]!].every(isToken)) return undefined;
  const params = parameters(value, match[0].length);
  return params && { type: `${match[1]}/${match[2]}`.toLowerCase(), params };
}

/** A Content-Disposition value (`attachment; filename="a.pdf"`) as its kind and parameters, or undefined when unclear. */
export function parseDisposition(value: string): { kind: string; params: Map<string, string> } | undefined {
  const match = /^[ \t]*([^\s;]+)/.exec(value);
  if (!match || ![...match[1]!].every(isToken)) return undefined;
  const params = parameters(value, match[0].length);
  return params && { kind: match[1]!.toLowerCase(), params };
}

type Token = { kind: "atom" | "quoted"; value: string } | { kind: "special"; value: string };
const SPECIALS = new Set([..."<>[]:;@\\,."]);
/** RFC 5322 atext, and (RFC 6532) any character beyond ASCII. */
const isAtext = (char: string) => /[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]/.test(char) || char > "\u007f";

/** An address header's tokens: comments dropped, quoted strings unescaped; undefined when it is not well formed. */
function tokens(value: string): Token[] | undefined {
  const out: Token[] = [];
  let at = 0;
  while (at < value.length) {
    const char = value[at]!;
    if (/[ \t\r\n]/.test(char)) { at++; continue; }
    if (char === "(") {
      let depth = 0;
      do {
        const next = value[at++];
        if (next === undefined) return undefined;
        if (next === "\\") { if (value[at++] === undefined) return undefined; } else if (next === "(") depth++; else if (next === ")") depth--;
      } while (depth > 0);
      continue;
    }
    if (char === "\"") {
      at++;
      let text = "";
      for (;;) {
        const next = value[at++];
        if (next === undefined) return undefined;
        if (next === "\"") break;
        if (next === "\\") { const escaped = value[at++]; if (escaped === undefined) return undefined; text += escaped; } else text += next;
      }
      out.push({ kind: "quoted", value: text });
      continue;
    }
    if (SPECIALS.has(char)) { out.push({ kind: "special", value: char }); at++; continue; }
    if (!isAtext(char)) return undefined;
    let atom = "";
    while (at < value.length && isAtext(value[at]!)) atom += value[at++];
    out.push({ kind: "atom", value: atom });
  }
  return out;
}

/** `local@domain` from an addr-spec's tokens (a dot-atom or quoted local part, a dot-atom domain), or undefined. */
function addrSpec(parts: Token[]): string | undefined {
  const at = parts.findIndex((token) => token.kind === "special" && token.value === "@");
  if (at <= 0 || parts.filter((token) => token.kind === "special" && token.value === "@").length !== 1) return undefined;
  const dotted = (words: Token[], quotedAllowed: boolean): string | undefined => {
    if (words.length === 0 || words.length % 2 === 0) return undefined;
    let text = "";
    for (const [index, word] of words.entries()) {
      if (index % 2 === 1) { if (word.kind !== "special" || word.value !== ".") return undefined; text += "."; continue; }
      if (word.kind === "atom") text += word.value;
      else if (word.kind === "quoted" && quotedAllowed && words.length === 1) text += JSON.stringify(word.value);
      else return undefined;
    }
    return text;
  };
  const local = dotted(parts.slice(0, at), true), domain = dotted(parts.slice(at + 1), false);
  return local && domain ? `${local}@${domain}` : undefined;
}

/** A mailbox as a header names it: its display name (comments dropped; empty when none) and its address. */
export interface Mailbox { name: string; address: string }

/**
 * The mailboxes an address-list header delivers to (RFC 5322: `addr-spec`, or `display-name <addr-spec>`, comments
 * dropped), in order. Undefined for anything else (a group, a domain literal, a route, a stray character, an empty
 * entry): what it is cannot be said for certain, so it is not guessed.
 */
export function parseMailboxes(value: string): Mailbox[] | undefined {
  const all = tokens(value);
  if (!all || all.length === 0) return undefined;
  if (all.some((token) => token.kind === "special" && [":", ";", "[", "]"].includes(token.value))) return undefined;
  const entries: Token[][] = [[]];
  for (const token of all) {
    if (token.kind === "special" && token.value === ",") entries.push([]);
    else entries.at(-1)!.push(token);
  }
  const mailboxes: Mailbox[] = [];
  for (const entry of entries) {
    if (entry.length === 0) return undefined;
    const open = entry.findIndex((token) => token.kind === "special" && token.value === "<");
    if (open < 0) {
      if (entry.some((token) => token.kind === "special" && token.value === ">")) return undefined;
      const address = addrSpec(entry);
      if (!address) return undefined;
      mailboxes.push({ name: "", address });
      continue;
    }
    const close = entry.length - 1;
    if (entry[close]!.kind !== "special" || entry[close]!.value !== ">") return undefined;
    const name = entry.slice(0, open), inside = entry.slice(open + 1, close);
    if (name.some((token) => token.kind === "special" && token.value !== ".")) return undefined;
    if (inside.some((token) => token.kind === "special" && (token.value === "<" || token.value === ">"))) return undefined;
    const address = addrSpec(inside);
    if (!address) return undefined;
    // Words of the name are spaced; an obsolete phrase's dots («John Q. Public») keep to the word before them.
    const words = name.reduce((text, token) => (token.kind === "special" ? `${text}.` : text ? `${text} ${token.value}` : token.value), "");
    mailboxes.push({ name: words, address });
  }
  return mailboxes;
}

/** The addresses an address-list header delivers to (`parseMailboxes`), or undefined when it cannot be read. */
export function parseAddressList(value: string): string[] | undefined {
  return parseMailboxes(value)?.map((mailbox) => mailbox.address);
}
