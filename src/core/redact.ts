import { channelSecrets, type ChannelKinds } from "./channels";
import type { Household } from "./household";
import { credentialName, credentialShaped, inboxUrlCredentials, inboxUrlUnits } from "./house-inboxes";
import { credentialEntries, destinationOf, knownInboxKind, type SourceFields } from "./inbox-kinds";
import type { DescribedInboxSource } from "./plugin";

/**
 * The credentials household.yaml holds: agent keys, workspace secrets, channel tokens and what the inboxes poll
 * with (an inbox's user and password also as the `user:password` of Basic authentication; its URL's credentials). A log line is checked
 * against them (`redactSecrets`) before it is written.
 */
/** What core reads of an inbox kind's description to redact its sources: where its credentials are, and its URL field. */
export type InboxSecretPaths = Pick<DescribedInboxSource, "credentials" | "messengerBot" | "destination">;

export function householdSecrets(household: Pick<Household, "keys" | "houses">, kinds: ChannelKinds, describe?: (kind: string) => InboxSecretPaths | undefined): string[] {
  return secretsOf(household, kinds, { describe, header: () => true, url: (url) => { const units = inboxUrlUnits(url); return [...units.values, ...units.bounded.filter(({ query }) => query).map(({ unit }) => unit)]; } });
}

/** The shortest value the web chat masks: shorter ones (`1234`, `the`) would garble ordinary words and numbers. */
export const MIN_CHAT_SECRET = 8;
/** Request headers that carry settings: their values are never taken for their shape (`Accept: application/vnd.github.v3+json`). */
const SETTING_HEADER = /^(?:user-agent|accept(?:-[a-z-]+)?|content-(?:type|language|encoding|length)|cache-control|pragma|connection|dnt|referer|origin|prefer|if-(?:none-match|modified-since|match|unmodified-since)|x-requested-with|range|te|upgrade-insecure-requests|x-github-api-version|notion-version)$/i;

/** Whether an inbox header's value is a credential: by its name (`credentialName`), else by its shape (`credentialShaped`), never a setting header's. */
const credentialHeader = (name: string, value: string) =>
  credentialName(name) || (!SETTING_HEADER.test(name.trim()) && credentialShaped(value.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, "")));

/**
 * What the web chat masks, as display hygiene (it is the owner's own view): credentials only, 8 characters or more
 * (`MIN_CHAT_SECRET`). Agent keys, workspace secrets, channel tokens, inbox tokens and passwords, an inbox header's
 * value when its name says credential or the value is shaped as one (`credentialHeader`: a `User-Agent: Household`
 * or an `X-Api-Version: 2022-11-28` must not hide every "Household" and that date), an inbox URL's credentials only
 * (`inboxUrlCredentials`: never `q=…`, a slug or a fragment), and `more` (a scout's values, sign-in tokens).
 */
export function chatSecrets(household: Pick<Household, "keys" | "houses">, kinds: ChannelKinds, more: Iterable<string> = [], describe?: (kind: string) => InboxSecretPaths | undefined): string[] {
  const values = secretsOf(household, kinds, { describe, header: credentialHeader, url: inboxUrlCredentials });
  return [...new Set([...values, ...more])].filter((value) => value.length >= MIN_CHAT_SECRET);
}

/** `kinds`: what tells a channel's secret fields (`channelSecrets`). */
function secretsOf(household: Pick<Household, "keys" | "houses">, kinds: ChannelKinds, take: { header: (name: string, value: string) => boolean; url: (url: string) => string[]; describe?: (kind: string) => InboxSecretPaths | undefined }): string[] {
  const values: string[] = household.keys.map((key) => key.value);
  for (const house of household.houses) {
    for (const secret of house.secrets ?? []) values.push(secret.value);
    for (const channel of house.channels) values.push(...channelSecrets(kinds, channel).map(([, value]) => value));
    for (const { source } of house.inboxes ?? []) values.push(...inboxSecrets(source, take));
  }
  return values;
}

/**
 * An inbox source's secrets, by its kind's described credential paths (`credentialEntries`, p5-design.md §3.7 a): a
 * field's value (beside the source's `username` also as `user:value`, as Basic authentication carries a password), a
 * map's values (a header's: as is, and its credential alone, `Bearer …`, when `take.header` says it is one), and its URL
 * destination's credentials (the log's inventory: its user and password, token-shaped segments, each query pair; the
 * owner's log keeps its host and path; bots never get any of it). A plugin's kind by its description (`describe`: the
 * provider's while it is on, the last one known after); a kind never described: its `token`, `password`, `headers` and
 * `url` fields.
 */
function inboxSecrets(source: SourceFields, take: { header: (name: string, value: string) => boolean; url: (url: string) => string[]; describe?: (kind: string) => InboxSecretPaths | undefined }): string[] {
  const described = knownInboxKind(source.kind) ?? take.describe?.(source.kind) ?? { credentials: ["token", "password", "headers.*"], destination: { url: "url" } };
  const username = typeof source.username === "string" ? source.username : undefined;
  const values = credentialEntries(described, source).flatMap(({ at, value }) => {
    const space = at.indexOf(" ");
    if (space >= 0) return take.header(at.slice(space + 1), value) ? [value, value.replace(/^(Bearer|Basic|token) /i, "")] : [];
    return [value, ...(username !== undefined ? [`${username}:${value}`] : [])];
  });
  const destination = destinationOf(described, source);
  return destination && "url" in destination ? [...values, ...take.url(destination.url)] : values;
}

/** Shorter values are not credentials worth the name; taking out every two-letter match would garble the text. */
const MIN_SECRET = 3;

const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

/**
 * How a value can show up in a diagnostic: as is, URL-encoded, and in base64 (padded or not, URL-safe or not).
 * A value with lone surrogates shows up normalized too (each one U+FFFD, as any encoder writes it), so that form
 * and its own encodings are masked as well. Each form on its own: one that cannot be made (a lone surrogate has
 * no URL encoding) is left out, never the rest.
 */
function encodedForms(value: string): string[] {
  const forms: string[] = [];
  const add = (make: () => string[]) => { try { forms.push(...make()); } catch { /* no such form of this value */ } };
  for (const each of new Set([value, value.toWellFormed()])) {
    forms.push(each);
    add(() => [encodeURIComponent(each)]);
    add(() => {
      const encoded = base64(each), unpadded = encoded.replace(/=+$/, "");
      return [encoded, unpadded, unpadded.replace(/\+/g, "-").replace(/\//g, "_")];
    });
  }
  return forms;
}

/**
 * `text` with each of `values` taken out, as is and in its encoded forms, longest first, once. `min`: the shortest value
 * (and form) taken out, 3 by default (a log's inventory of everything stored); 1 for values that are each one
 * credential of one source (an inbox's password or header value, its URL's units), masked at any length as the
 * inbox redactor always did.
 */
export function redactValues(text: string, values: Iterable<string>, marker = "[redacted]", min = MIN_SECRET): string {
  return valuesRedactor(values, marker, min)(text);
}

/**
 * `redactValues` for many texts against the same values, their forms gathered once. One pattern of the forms,
 * longest first, as it always was; when they are too many or too long for one pattern (the engine refuses a
 * pattern of about a million characters), patterns of bounded size, searched together so that the output is the
 * same: at the earliest place any form matches, the longest one there, once; then on from its end. A form too long
 * for any pattern is searched as plain text. Never throws on the size of `values`.
 */
export function valuesRedactor(values: Iterable<string>, marker = "[redacted]", min = MIN_SECRET, maxPattern = MAX_PATTERN): (text: string) => string {
  const forms = [...new Set([...values].filter((value) => value.length >= min).flatMap(encodedForms).filter((form) => form.length >= min))].sort((a, b) => b.length - a.length);
  if (forms.length === 0) return (text) => text;
  const searches = formSearches(forms, maxPattern);
  // One pass over the text as given, the longest form first at each place: a marker put in is never looked into, and
  // one the text brought itself is text like any other.
  if (searches.length === 1 && searches[0] instanceof RegExp) {
    const pattern = searches[0];
    return (text) => text.replace(pattern, () => marker);
  }
  return (text) => {
    const next = searches.map((search) => find(search, text, 0));
    let out = "", from = 0;
    for (;;) {
      let best: Found | undefined;
      for (const [index, search] of searches.entries()) {
        if (next[index] && next[index].at < from) next[index] = find(search, text, from);
        const found = next[index];
        if (found && (!best || found.at < best.at || (found.at === best.at && found.length > best.length))) best = found;
      }
      if (!best) return out + text.slice(from);
      out += text.slice(from, best.at) + marker;
      from = best.at + best.length;
    }
  };
}

/** The most pattern source one search holds by default (`valuesRedactor`'s `maxPattern`): well under what the engine accepts. */
export const MAX_PATTERN = 256 * 1024;

const escaped = (form: string) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The forms (longest first) as patterns of bounded size, in that order; a form too long for one, as itself. */
function formSearches(forms: string[], maxPattern: number): (RegExp | string)[] {
  const out: (RegExp | string)[] = [];
  let group: string[] = [], size = 0;
  const flush = () => { if (group.length) out.push(new RegExp(group.join("|"), "g")); group = []; size = 0; };
  for (const form of forms) {
    const source = escaped(form);
    if (source.length > maxPattern) { flush(); out.push(form); continue; }
    if (size + source.length + 1 > maxPattern) flush();
    group.push(source);
    size += source.length + 1;
  }
  flush();
  return out;
}

interface Found { at: number; length: number }

/** The earliest match of `search` from `from` (a pattern's: its longest form there). */
function find(search: RegExp | string, text: string, from: number): Found | undefined {
  if (typeof search === "string") {
    const at = text.indexOf(search, from);
    return at === -1 ? undefined : { at, length: search.length };
  }
  search.lastIndex = from;
  const match = search.exec(text);
  return match ? { at: match.index, length: match[0].length } : undefined;
}

/**
 * Text fit for a log. First whatever has a credential's shape, however it got there: a URL's user, password,
 * query and fragment (whatever their names), an authorization header's value, a Telegram bot token, a JWT, the
 * usual provider key prefixes. Then the `values` Household knows to be secret, with their encoded forms: last, so
 * a value that happens to be part of those shapes (`https`, a `?`) cannot hide one from its rule.
 */
export function redactSecrets(text: string, values: Iterable<string> = []): string {
  return secretsRedactor(values)(text);
}

/** How many secret values a log's memory keeps (`secretMemory`): far more than are ever live at once. */
export const REMEMBERED_SECRETS = 2_048;

/** The secret values a log has seen (`secretMemory`). */
export interface SecretMemory {
  /** Keeps `values` (a value kept again counts as seen last). */
  remember(values: Iterable<string>): void;
  /** `current` kept, and with it every value kept so far: what a log line is redacted with. */
  with(current: Iterable<string>): string[];
}

/**
 * The secret values seen since it was made, for a log's redaction: a token that rotated, or a secret taken out of the
 * config, is still taken out of a line written after it went. Bounded by `limit`: past it, the value seen longest ago is
 * forgotten first; what is current is passed again at each line (`with`), so it is never the one missing.
 */
export function secretMemory(limit = REMEMBERED_SECRETS): SecretMemory {
  const seen = new Set<string>();
  const remember = (values: Iterable<string>) => {
    for (const value of values) {
      if (typeof value !== "string" || !value) continue;
      seen.delete(value);
      seen.add(value);
    }
    for (const oldest of seen) {
      if (seen.size <= limit) break;
      seen.delete(oldest);
    }
  };
  return {
    remember,
    with(current) {
      const now = [...current];
      remember(now);
      return [...new Set([...now, ...seen])];
    },
  };
}

/** `redactSecrets` for many texts against the same values, the values' forms gathered once. */
export function secretsRedactor(values: Iterable<string> = []): (text: string) => string {
  const redact = valuesRedactor(values);
  return (text) => redact(shapesRedacted(text));
}

/** `text` with whatever has a credential's shape taken out (`redactSecrets`). */
function shapesRedacted(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]*@)?([^\s/?#]*)([^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi,
      (_match, scheme: string, user: string | undefined, host: string, path: string, query: string | undefined, fragment: string | undefined) =>
        `${scheme}${user ? "[redacted]@" : ""}${host}${path}${query ? "?[redacted]" : ""}${fragment ? "#[redacted]" : ""}`)
    .replace(/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1$2[redacted]")
    .replace(/([?&#;](?:access_token|refresh_token|id_token|token|key|api_key|apikey|secret|client_secret|password|code|sig|signature)=)[^&#;\s]+/gi, "$1[redacted]")
    .replace(/(?<!\d)\d{5,}:[A-Za-z0-9_-]{30,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, "[redacted]")
    // A key as providers print it back, masked in the middle (`sk-abc1****…1234`, `sk-proj-…wxyz`): its ends are still its
    // own. Before the whole-key rule, which would take a long visible start alone and leave the end behind.
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]*(?:[*•…]|\.{2,})(?:[A-Za-z0-9_*•…-]|\.(?=[A-Za-z0-9_*•….-]))*/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]*[A-Za-z0-9](?:\*{3,}|•{3,})[A-Za-z0-9][A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{16,}/g, "[redacted]")
    .replace(/\bx(?:ox[abposr]|app)-[A-Za-z0-9-]{10,}/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]");
}

/**
 * A provider's own words (an API's error description) made fit to show: one line, no control or format
 * characters, credential shapes taken out, at most `max` characters.
 */
export function sanitizeDescription(text: string, max = 300): string {
  const flat = redactSecrets(text.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim());
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The shortest credential part of a stored value (`credentialParts`) an echo is looked for of. */
const MIN_CREDENTIAL = 8;

/**
 * The credential parts of a stored value, raw and percent-encoded: the value of each `name=value` pair (a query's), the
 * password of `user:password`, the token after a scheme (`Bearer <token>`); a value with none of those whole. Never a
 * label, a user name, a sign-in's marker (`word-word:<id>`) or a URL; nothing shorter than `MIN_CREDENTIAL`.
 */
function credentialParts(value: string): string[] {
  if (value.includes("://") || /^[a-z]+(?:-[a-z]+)+:/.test(value)) return [];
  const words = value.trim().split(/\s+/);
  const token = words[words.length - 1]!.replace(/^\?/, "").replace(/@$/, "");
  const parts = token.split("&").flatMap((pair) => {
    const assigned = /^[A-Za-z_][A-Za-z0-9_.\-[\]]*=(.+)$/.exec(pair)?.[1];
    if (assigned !== undefined) return [assigned];
    const password = /^[^:/\s]+:(\S+)$/.exec(pair)?.[1];
    return [password ?? pair];
  });
  // Its encoded form only where it has one (a lone surrogate has none): never a reason the raw form is not checked.
  const encoded = (part: string) => { try { return [encodeURIComponent(part)]; } catch { return []; } };
  return [...new Set(parts.filter((part) => part.length >= MIN_CREDENTIAL).flatMap((part) => [part, ...encoded(part)]))];
}

/** What providers mask the middle of an echoed key with. */
const ECHO_MASKS = ["*", "•", "…", "..."];
/** A whole key, or a key's prefix with its rest masked: the provider key shapes `redactSecrets` knows. */
const KEY_SHAPES = [
  /\b(?:sk|rk)-[A-Za-z0-9_-]{16,}/, /\b(?:sk|rk)-[A-Za-z0-9_-]*(?:\*{2,}|•|…|\.{3,})/, /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\./,
  /(?<!\d)\d{5,}:[A-Za-z0-9_-]{30,}/, /\bx(?:ox[abposr]|app)-[A-Za-z0-9-]{10,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/,
];
/** The shortest piece of a credential (letters and digits both) that counts as an echo anywhere; its start or end beside a mask, `ECHO_END`. */
const ECHO_PIECE = 6;
const ECHO_END = 4;

/**
 * Whether a provider's text echoes one of the credentials Household stores or uses (`parts`: their credential parts,
 * `credentialParts`; the one a provider echoes is one, as the gateway put it there): six characters of one in a row
 * anywhere, letters and digits both; four or more of its start right before a mask, or of its end right after one
 * (`AbCd****…`, `…W+X/9`); or a key's shape (`KEY_SHAPES`), which no error quotes for good. Plain substring scans, no
 * splitting: `/`, `=` and `:` in a key are its characters.
 */
function echoesCredential(text: string, parts: readonly string[]): boolean {
  for (const part of parts) {
    for (let at = 0; at + ECHO_PIECE <= part.length; at++) {
      const piece = part.slice(at, at + ECHO_PIECE);
      if (/[A-Za-z]/.test(piece) && /[0-9]/.test(piece) && text.includes(piece)) return true;
    }
    for (let length = ECHO_END; length <= part.length; length++) {
      const start = part.slice(0, length), end = part.slice(-length);
      if (ECHO_MASKS.some((mask) => text.includes(start + mask) || text.includes(mask + end))) return true;
    }
  }
  return KEY_SHAPES.some((shape) => shape.test(text));
}

/**
 * The error codes and types model providers document, the most telling first: the only words of a refused request's
 * text its fixed sentence ever repeats.
 */
const PROVIDER_ERROR_CODES = [
  "invalid_api_key", "insufficient_quota", "rate_limit_exceeded", "context_length_exceeded", "model_not_found",
  "billing_hard_limit_reached", "billing_not_active", "account_deactivated", "invalid_organization", "unsupported_country_region_territory",
  "insufficient_permissions", "string_above_max_length", "content_policy_violation", "request_too_large", "server_is_overloaded",
  "authentication_error", "permission_error", "not_found_error", "rate_limit_error", "overloaded_error", "billing_error",
  "invalid_request_error", "api_error", "server_error", "timeout_error",
];

/**
 * A provider's or a harness's own error text (a refused key's 401) for the owner's log: as it is, but with whole
 * stored values taken out (`redactSecrets`); or, when it echoes a credential in any part (`echoesCredential`), not
 * at all: a fixed sentence in its place, with its HTTP status and error code when it gives them. Never masked in
 * part: a part masked is a part left.
 */
export function redactProviderText(text: string, values: Iterable<string>): string {
  const stored = [...values];
  if (!echoesCredential(text, stored.flatMap(credentialParts))) return redactSecrets(text, stored);
  const status = /\b(?:HTTP|status)\b\D{0,20}?\b([1-5]\d\d)\b/i.exec(text)?.[1];
  // Never a word of the text itself: only a documented code it names.
  const code = PROVIDER_ERROR_CODES.find((each) => new RegExp(`(?<![A-Za-z0-9_])${each}(?![A-Za-z0-9_])`).test(text));
  const said = [status ? `HTTP ${status}` : undefined, code].filter(Boolean).join(", ");
  return `The model provider refused the request${said ? ` (${said})` : ""}. Its message may have quoted part of a key, so it is not shown.`;
}

/** The most a messenger's words for one of its secrets may be, as they are shown. */
export const SECRET_WORDS_MAX = 100;

/**
 * What a messenger says of one of its secrets (a bot token's check: the bot's name), as Household may show it: `read`'s
 * answer redacted of `value` in every form, made one plain line of at most SECRET_WORDS_MAX characters; undefined when
 * there is nothing to show, when it said anything of the secret at all (a redaction left in it), or when it failed.
 */
export function secretWords(read: () => unknown, value: string): string | undefined {
  let said: unknown;
  try { said = read(); } catch { return undefined; }
  if (typeof said !== "string") return undefined;
  const line = sanitizeDescription(redactValues(said, [value]), SECRET_WORDS_MAX);
  return line && !line.includes("[redacted]") ? line : undefined;
}
