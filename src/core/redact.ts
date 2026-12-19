import type { Household } from "./household";
import { inboxUrlUnits } from "./house-inboxes";

/**
 * The credentials household.yaml holds: agent keys, workspace secrets, channel tokens and what the inboxes poll
 * with (an inbox's user and password also as the `user:password` of Basic authentication; its URL's credentials). A log line is checked
 * against them (`redactSecrets`) before it is written.
 */
export function householdSecrets(household: Pick<Household, "keys" | "houses">): string[] {
  const values: string[] = household.keys.map((key) => key.value);
  for (const house of household.houses) {
    for (const secret of house.secrets ?? []) values.push(secret.value);
    for (const channel of house.channels) values.push(channel.token, ...(channel.appToken ? [channel.appToken] : []));
    for (const { source } of house.inboxes ?? []) {
      if ("token" in source) values.push(source.token);
      if ("password" in source) values.push(source.password, ...("username" in source ? [`${source.username}:${source.password}`] : []));
      // A header's value as is, and its credential alone (`Bearer …`).
      if ("headers" in source) for (const value of Object.values(source.headers)) values.push(value, value.replace(/^(Bearer|Basic|token) /i, ""));
      // Its URL's credentials: its user and password, token-shaped segments, each query pair (the owner's log keeps its
      // host and path; bots never get any of it).
      if ("url" in source) { const units = inboxUrlUnits(source.url); values.push(...units.values, ...units.bounded.filter(({ query }) => query).map(({ unit }) => unit)); }
    }
  }
  return values;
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
  const forms = [...new Set([...values].filter((value) => value.length >= min).flatMap(encodedForms).filter((form) => form.length >= min))].sort((a, b) => b.length - a.length);
  if (forms.length === 0) return text;
  // One pass over the text as given, the longest form first at each place: a marker put in is never looked into, and
  // one the text brought itself is text like any other.
  return text.replace(new RegExp(forms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), () => marker);
}

/**
 * Text fit for a log. First whatever has a credential's shape, however it got there: a URL's user, password,
 * query and fragment (whatever their names), an authorization header's value, a Telegram bot token, a JWT, the
 * usual provider key prefixes. Then the `values` Household knows to be secret, with their encoded forms: last, so
 * a value that happens to be part of those shapes (`https`, a `?`) cannot hide one from its rule.
 */
export function redactSecrets(text: string, values: Iterable<string> = []): string {
  const shapes = text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]*@)?([^\s/?#]*)([^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi,
      (_match, scheme: string, user: string | undefined, host: string, path: string, query: string | undefined, fragment: string | undefined) =>
        `${scheme}${user ? "[redacted]@" : ""}${host}${path}${query ? "?[redacted]" : ""}${fragment ? "#[redacted]" : ""}`)
    .replace(/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1$2[redacted]")
    .replace(/([?&#;](?:access_token|refresh_token|id_token|token|key|api_key|apikey|secret|client_secret|password|code|sig|signature)=)[^&#;\s]+/gi, "$1[redacted]")
    .replace(/(?<!\d)\d{5,}:[A-Za-z0-9_-]{30,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{16,}/g, "[redacted]")
    .replace(/\bx(?:ox[abposr]|app)-[A-Za-z0-9-]{10,}/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]");
  return redactValues(shapes, values);
}

/**
 * A provider's own words (an API's error description) made fit to show: one line, no control or format
 * characters, credential shapes taken out, at most `max` characters.
 */
export function sanitizeDescription(text: string, max = 300): string {
  const flat = redactSecrets(text.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim());
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
