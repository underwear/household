import { tagFreeJson } from "../core/tags";
import type { InboxSuppression } from "../infra/sqlite-store";
import { inboxMetadataSchema, inboxUrlUnits, maskCredentialQueries, maskUrlUnits, type InboxItem } from "../core/house-inboxes";
import { credentialEntries, knownInboxKind, type SourceFields } from "../core/inbox-kinds";
import type { DescribedInboxSource } from "../core/plugin";
import { redactValues } from "../core/redact";

/**
 * What an inbox's text becomes as it is kept, by the shape of what is kept. Two operations, never more:
 *
 * - **masking**, exactly once, at ingestion, from the raw text a source sent (`ingestItem`, at the source seam): what
 *   is kept is masked then. Masking it again (`remaskItem`, at delivery, p5-design.md §3.7 c) is a no-op on it by
 *   construction (m2): that mask splits its input on the markers, masks each piece, and rejoins them with the markers
 *   untouched, so no marker, and no credential inside one, is ever masked twice; and ingestion leaves nothing that
 *   mask would change (it runs to that mask's fixed point);
 * - **suppression**, once, of what inboxes kept before this version (the upgrade's state migration): its titles, links
 *   and errors were made of the inbox's address; its content fields are replaced by `HIDDEN`.
 *
 * Each function names its shape's content fields (what a source said, what a person reads). Everything else (ids,
 * refs, hashes, keys, cursors, statuses, times) and every JSON key and bit of structure is copied as it is.
 */
export type Mask = (text: string) => string;
export interface Maskers {
  /** A text a source sent or a title that names it. */
  text: Mask;
  /** An event's own link: kept whole, or dropped ("") when masking would cut it (`inboxLinkRedactor`). */
  link: Mask;
}

/** What suppressed content reads as. */
export const HIDDEN = "(hidden: kept before this version of Household)";

/** A JSON value with each string value masked; keys, numbers, booleans and the structure as they are. */
export function maskValues(value: unknown, mask: Mask): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((each) => maskValues(each, mask));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, maskValues(each, mask)]));
  return value;
}

/**
 * A source's own metadata (free-form: its keys are the source's) with each string value masked and every entry whose
 * key holds something masked dropped (a key is no content to rewrite: it goes whole). Household's own keys hold no
 * credential, so they always stay.
 */
function maskMetadata(value: unknown, mask: Mask): unknown {
  if (typeof value === "string") return mask(value);
  // A number or a boolean a source sends for one (`"pin": 482913`): masked by its text; masked, it is the marker's text.
  if (typeof value === "number" || typeof value === "boolean") { const text = String(value), masked = mask(text); return masked === text ? value : masked; }
  if (Array.isArray(value)) return value.map((each) => maskMetadata(each, mask));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).flatMap(([key, each]) => (mask(key) === key ? [[key, maskMetadata(each, mask)]] : [])));
  return value;
}

/** An inbox item as it comes in (raw): its title, text, link and metadata masked, once. Its id is its identity: as it is. */
export function maskItem<T extends { title?: unknown; text?: unknown; url?: unknown; metadata?: unknown }>(item: T, maskers: Maskers): T {
  return {
    ...item,
    ...(typeof item.title === "string" ? { title: maskers.text(item.title) } : {}),
    ...(typeof item.text === "string" ? { text: maskers.text(item.text) } : {}),
    ...(typeof item.url === "string" ? { url: maskers.link(item.url) } : {}),
    ...(item.metadata !== undefined ? { metadata: maskMetadata(item.metadata, maskers.text) } : {}),
  };
}

/** A kept item (pending, a notice) suppressed: title and text `HIDDEN`, no link, no metadata; its id and the rest kept. */
export function suppressItem<T extends Record<string, unknown>>(item: T): T {
  const { url: _url, metadata: _metadata, ...kept } = item;
  return { ...kept, ...(typeof item.title === "string" ? { title: HIDDEN } : {}), ...(typeof item.text === "string" ? { text: HIDDEN } : {}) } as T;
}

/** An archived event (a row of the inbox events' journal) suppressed: the inbox's title as it is now, the event's title and text `HIDDEN`, no metadata, no link. */
export function suppressEventRow<T extends { inbox_title: string; title: string; text: string; metadata: string; url: string | null }>(row: T, inboxTitle: string): T {
  return { ...row, inbox_title: inboxTitle, title: HIDDEN, text: HIDDEN, metadata: "{}", url: null };
}

/** What identifies an inbox's post or delivery, kept through suppression: its inbox's id, its source's kind, its times. */
const IDENTIFYING = new Set(["inbox", "source", "receivedAt", "occurredAt"]);

/** A JSON value with each string value `HIDDEN`, but those under an identifying key; keys and structure as they are. */
function hideFacts(value: unknown, key?: string): unknown {
  if (typeof value === "string") return key !== undefined && IDENTIFYING.has(key) ? value : HIDDEN;
  if (Array.isArray(value)) return value.map((each) => hideFacts(each));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, each]) => [name, hideFacts(each, name)]));
  return value;
}

/**
 * The chat record of an inbox's post (as `Chat.postInbox` makes it) suppressed: its text and excerpt `HIDDEN`, its
 * facts' string values too (the inbox's and the event's titles), but its inbox's id, its source's kind and its times.
 */
export function suppressRecordRow<T extends { text: string | null; excerpt: string; facts: string | null }>(row: T): T {
  let facts = row.facts;
  if (facts !== null) { try { facts = JSON.stringify(hideFacts(JSON.parse(facts))); } catch { facts = null; } }
  return { ...row, text: row.text === null ? null : HIDDEN, excerpt: HIDDEN, facts };
}

/**
 * A delivery of an inbox event (`messages`, as `Chat.deliverInbox` makes it) suppressed: its first line kept, its event
 * (JSON) with its title, text and inbox's title `HIDDEN`, no link, no metadata, its id and times kept; its header's
 * sender name and its channel's `meta` inbox and event titles `HIDDEN` (what a digest shows: `inboxDigest`), the
 * inbox's id, its source's kind and the times kept. A text that is no such JSON is `HIDDEN` after its first line.
 */
export function suppressMessageRow<T extends { text: string; meta: string | null }>(row: T): T {
  const cut = row.text.indexOf("\n");
  const head = cut >= 0 ? row.text.slice(0, cut) : "";
  let text = cut >= 0 ? `${head}\n${HIDDEN}` : HIDDEN;
  if (cut >= 0) {
    try {
      const event = JSON.parse(row.text.slice(cut + 1)) as Record<string, unknown>;
      if (event && typeof event === "object" && !Array.isArray(event)) {
        const { url: _url, metadata: _metadata, ...kept } = event;
        for (const field of ["title", "text", "inbox"]) if (typeof kept[field] === "string") kept[field] = HIDDEN;
        text = `${head}\n${tagFreeJson(kept)}`;
      }
    } catch { /* no event in it: hidden whole */ }
  }
  let meta = row.meta;
  if (meta !== null) {
    try {
      const header = JSON.parse(meta) as { from?: { name?: unknown }; channel?: { meta?: Record<string, unknown> } };
      if (typeof header.from?.name === "string") header.from.name = HIDDEN;
      const facts = header.channel?.meta;
      if (facts) for (const field of ["inboxTitle", "eventTitle"]) if (typeof facts[field] === "string") facts[field] = HIDDEN;
      meta = JSON.stringify(header);
    } catch { meta = null; }
  }
  return { ...row, text, meta };
}

/**
 * An inbox's polling state (`house.inboxes.v1.<house>/<inbox>`, JSON) suppressed: its recent events' titles and its
 * error `HIDDEN`, its pending and notice items suppressed (`suppressItem`); its cursor rewritten by `cursor` when its
 * kind keeps what a source said there (an alert snapshot's: `upgradeAlertCursor`), any other byte for byte. Seen ids,
 * fingerprint, counts, statuses and every id as they are.
 */
export function suppressInboxState(json: string, cursor?: (kept: string) => string): string {
  let state: { recent?: { title?: unknown }[]; error?: unknown; cursor?: unknown; pending?: { item?: Record<string, unknown> }[]; notifications?: { item?: Record<string, unknown> }[] };
  try { state = JSON.parse(json); } catch { return json; }
  for (const each of state.recent ?? []) if (typeof each.title === "string") each.title = HIDDEN;
  if (typeof state.error === "string") state.error = HIDDEN;
  for (const each of [...state.pending ?? [], ...state.notifications ?? []]) if (each.item) each.item = suppressItem(each.item);
  if (cursor && typeof state.cursor === "string") { try { state.cursor = cursor(state.cursor); } catch { delete state.cursor; } }
  return JSON.stringify(state);
}

/**
 * How `suppressInbox` rewrites an inbox's rows (the upgrade's state migration): `title`, the inbox's title now (its
 * events name it); `cursor`, what rewrites its cursor (an alert snapshot's kind only).
 */
export function inboxSuppression(title: string, cursor?: (kept: string) => string): InboxSuppression {
  return { event: (row) => suppressEventRow(row, title), record: suppressRecordRow, message: suppressMessageRow, state: (json) => suppressInboxState(json, cursor) };
}

/** What a masked credential reads as. */
export const MARK = "[redacted credential]";
/** Where something was masked within one pass, until the marker goes in (a NUL the source sent comes out a marker too). */
const CUT = "\u0000";
/** The most passes masking takes to its fixed point; past it (never seen: each pass that changes anything masks more), all of it is hidden. */
const MAX_PASSES = 64;

/**
 * The values a source's credentials may be echoed as, from its kind's described paths (`credentialEntries`): each value,
 * without a `Bearer `/`Basic ` scheme, and a field's beside the source's `username` as `user:value` (as a URL or a Basic
 * credential carries a password). For today's kinds: a bot's token; a password and `user:password`; each header's value.
 */
function credentialValues(described: Pick<DescribedInboxSource, "credentials" | "messengerBot">, source: SourceFields): string[] {
  const username = typeof source.username === "string" ? source.username : undefined;
  return credentialEntries(described, source).flatMap(({ at, value }) => [value, value.replace(/^(Bearer|Basic) /i, ""), ...(username !== undefined && !at.includes(" ") ? [`${username}:${value}`] : [])]);
}

/** The described kind of a source core describes (today's kinds): what the redactors below default to. */
const describedOf = (source: SourceFields): DescribedInboxSource => {
  const described = knownInboxKind(source.kind);
  if (!described) throw new Error(`no description of inbox source kind ${source.kind}`);
  return described;
};

/**
 * One pass of masking over `text` as given: its URL's units first (a value inside one masked before would break the
 * unit around it), credential queries, then its credentials' values; each step puts in `CUT` (no unit or value matches
 * it), the marker only at the end, so no step looks into what another masked.
 */
function onePass(source: SourceFields, described: DescribedInboxSource): Mask {
  const values = credentialValues(described, source);
  const destination = described.destination;
  const url = destination && "url" in destination && typeof source[destination.url] === "string" ? source[destination.url] as string : undefined;
  // A source that requests under its URL (an API base): what it echoes of those requests too.
  const units = url === undefined ? undefined : inboxUrlUnits(url, destination !== undefined && "url" in destination && destination.base === true);
  const all = [...values, ...units?.values ?? []];
  return (text) => {
    const unitsMasked = maskCredentialQueries(units ? maskUrlUnits(text, units, CUT) : text, CUT);
    return redactValues(unitsMasked, all, CUT, 1).split(CUT).join(MARK);
  };
}

/**
 * Masking that is idempotent by construction (m2): `text` split on the markers, each piece masked once, rejoined with
 * the markers untouched, to its fixed point (a piece's ends may now meet a unit's boundary). Never looks into a marker.
 */
function piecewise(pass: Mask): Mask {
  return (text) => {
    let current = text;
    for (let n = 0; n < MAX_PASSES; n++) {
      const next = current.split(MARK).map(pass).join(MARK);
      if (next === current) return current;
      current = next;
    }
    return MARK;
  };
}

/** How an inbox's items are masked: at ingestion, from the raw text a source sent (`ingest`); again, on what is kept (`again`). */
export interface InboxMasks {
  ingest: Maskers;
  again: Maskers;
}

/** A link masked by `text`: kept whole, or dropped ("") when masking would cut it (it echoes the address, a query secret, a credential). */
const linkOf = (text: Mask): Mask => (url) => {
  const masked = text(url);
  return masked.includes(MARK) ? "" : masked;
};

/**
 * What masks what a source of `described` kind sent (its kind's described credentials and URL destination). `ingest`
 * reads raw text as raw (a marker the source wrote itself is text like any other: a 1-character credential in it is
 * masked), then takes it to `again`'s fixed point, so what is kept is never changed by `again`.
 */
export function inboxMasks(source: SourceFields, described: DescribedInboxSource = describedOf(source)): InboxMasks {
  const pass = onePass(source, described);
  const again = piecewise(pass);
  const ingest: Mask = (text) => again(pass(text));
  return { ingest: { text: ingest, link: linkOf(ingest) }, again: { text: again, link: linkOf(again) } };
}

/**
 * `text` cut to `max` characters, never inside a marker: a marker the cut would halve goes whole (half a marker is no
 * marker, and masking again would look into it).
 */
export function cutMasked(text: string, max: number): string {
  if (text.length <= max) return text;
  for (let at = text.indexOf(MARK); at >= 0 && at < max; at = text.indexOf(MARK, at + 1)) if (at + MARK.length > max) return text.slice(0, at);
  return text.slice(0, max);
}

/** An item masked by `maskers` and fit to an item's shape: its metadata checked again, a link masked away dropped, its title and text cut. */
function shaped(item: InboxItem, maskers: Maskers): InboxItem {
  // Its content fields only (`maskItem`): its id is its identity (dedup, delivered marks, refs) and stays as it is.
  const masked = maskItem(item, maskers);
  const metadata = masked.metadata ? inboxMetadataSchema.safeParse(masked.metadata) : undefined;
  const { url, ...rest } = masked;
  return { ...rest, ...(url ? { url } : {}), ...(metadata ? { metadata: metadata.success ? metadata.data : { truncated: true } } : {}), title: cutMasked(masked.title, 300), text: cutMasked(masked.text, 16000) };
}

/** `item` taken to `again`'s fixed point, as a whole (its metadata's keys too): masking it again changes nothing. */
function settled(item: InboxItem, again: Maskers): InboxItem {
  let current = item;
  for (let n = 0; n < MAX_PASSES; n++) {
    const next = shaped(current, again);
    if (JSON.stringify(next) === JSON.stringify(current)) return current;
    current = next;
  }
  return { id: item.id, title: MARK, text: MARK };
}

/**
 * An item as a source sent it, masked once as it is kept (the source seam): a source that echoes its authentication
 * material or its own address never forwards it into a chat or a VM, or into what is kept and shown.
 */
export function ingestItem(item: InboxItem, masks: InboxMasks): InboxItem {
  return settled(shaped(item, masks.ingest), masks.again);
}

/** An item masked again (delivery): a no-op on one `ingestItem` gave; a consumer's own item (a notice) is masked here. */
export function remaskItem(item: InboxItem, masks: InboxMasks): InboxItem {
  return settled(shaped(item, masks.again), masks.again);
}
