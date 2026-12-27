import { createHash, createHmac } from "node:crypto";
import type { DescribedInboxSource, InboxItem, InboxSourceContribution, PluginLib, PollResult, XmlNode } from "../../plugin-api/index.ts";

/*
 * The http family of inbox sources (p5-design.md §4.3): RSS and Atom feeds, health checks, JSON watchers, the HTTP
 * poller contract, Grafana alerts and Datadog monitors, as Household read them before they were this plugin's, byte for
 * byte in what they keep (cursors, ids) and say. Each request reaches only the address the owner typed for the inbox,
 * screened and pinned by Household as it was classified at its save (`ctx.net.fetchOwned`, grant owner-outbound), never
 * by redirect; XML is read with Household's one reading of it (`lib.xml`). What a source says goes back to Household,
 * which masks it before anyone reads it. A failure says its own fixed words (`SourceError`), or Household's of a request
 * (an address refused, a connection that failed: `Passed`), or the generic line; never what a server said.
 */

/** A request as a source makes it: a GET of `url` with the source's headers, cut by `signal`. */
export type Get = (url: URL | string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** A source's own diagnostic, fixed words (no server's text, no address): what the owner and the bots read. */
class SourceError extends Error {}
/** A request's failure, as Household says it (an address refused, a connection failed): handed on untouched. */
class Passed { constructor(readonly error: unknown) {} }

/** What a failure the sources do not word themselves says (it names nothing of the source). */
const POLL_FAILED = "Poll failed. Check connection, credentials and source format.";

// ---- the kinds' fields (household.yaml's, as Household has always held them) ----------------------------------------

/** The kinds this plugin reads, in the order Household has always listed them. */
export const HTTP_KINDS = ["rss", "health", "json-watch", "http", "grafana", "datadog"] as const;
export type HttpKind = (typeof HTTP_KINDS)[number];

/** Each kind's fields beside `kind` (strict), as household.yaml has always held them: what Household fingerprints and masks by. */
export function kindFields(z: PluginLib["z"]) {
  const endpoint = z.string().trim().max(2048).refine(value => {
    try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && !u.hash; } catch { return false; }
  }, "Use an HTTP(S) URL without embedded credentials or fragment");
  const headers = z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/), z.string().max(8192).refine(v => !/[\r\n]/.test(v))).refine(h => Object.keys(h).length <= 20 && !Object.keys(h).some(k => /^(host|content-length|connection|transfer-encoding)$/i.test(k)), "Up to 20 request headers; transport headers cannot be overridden");
  const url = { url: endpoint, headers: headers.default({}) };
  return {
    rss: z.strictObject({ ...url }),
    health: z.strictObject({ ...url, timeoutMs: z.number().int().min(100).max(60000).default(10000), failures: z.number().int().min(1).max(10).default(3), expectedStatus: z.number().int().min(200).max(599).default(200) }),
    "json-watch": z.strictObject({ ...url, pointers: z.array(z.string().max(512).regex(/^(?:\/(?:[^~]|~[01])*)*$/)).max(30).refine(v => new Set(v).size === v.length).default([]) }),
    http: z.strictObject({ ...url }),
    grafana: z.strictObject({ ...url }),
    datadog: z.strictObject({ ...url, monitor: z.string().regex(/^[0-9]+$/) }),
  };
}

const LABELS: Readonly<Record<HttpKind, string>> = { rss: "RSS feed", health: "Health check", "json-watch": "JSON watcher", http: "HTTP source", grafana: "Grafana alerts", datadog: "Datadog monitor" };

/**
 * The kinds as this plugin describes them: their fields, their credentials (each header's value), their owner
 * destination (the URL; an API base for Grafana and Datadog, whose requests go under it), and what Household fingerprints
 * them by (the source without its headers): what Household's own description of them has always said.
 */
export function describedSources(lib: Pick<PluginLib, "z">): DescribedInboxSource[] {
  const fields = kindFields(lib.z);
  return HTTP_KINDS.map((kind) => ({
    kind, label: LABELS[kind], schema: fields[kind], credentials: ["headers.*"],
    destination: { url: "url", ...(kind === "grafana" || kind === "datadog" ? { base: true } : {}) },
    identity: { omit: ["headers"] },
  }));
}

// ---- requests -------------------------------------------------------------------------------------------------------

/** A source's fields as Household hands them (parsed by its kind's schema). */
type Fields = { kind: string; url: string; headers: Record<string, string> } & Record<string, unknown>;

/** `get`'s answer, its own failure handed on as Household's (`Passed`). */
async function fetched(get: Get, url: URL | string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  try { return await get(url, { headers, signal }); } catch (error) { throw new Passed(error); }
}

export async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new SourceError("Source returned an empty body");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2_000_000) throw new SourceError("Source response exceeds 2 MB");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await readText(response);
  try { return JSON.parse(text); }
  catch { throw new SourceError("Source did not return valid JSON"); }
}

/** Bounded requests, no redirect credential forwarding; response bodies and auth never enter errors. */
async function jsonGet(get: Get, url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const response = await fetched(get, url, headers, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
  if (!response.ok) { await response.body?.cancel(); throw new SourceError(`Source returned HTTP ${response.status}`); }
  return readJson(response);
}

/** Canonical JSON: key ordering is irrelevant, array ordering is significant. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical((value as Record<string, unknown>)[k])).join(",") + "}";
  return JSON.stringify(value) ?? "null";
}
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

type Initial = "new" | "latest";

// ---- JSON watcher -------------------------------------------------------------------------------------------------

/** RFC 6901, own properties only. Missing is distinct from an explicit JSON null. */
function select(value: unknown, pointer: string): { present: boolean; value?: unknown } {
  let node = value;
  for (const token of pointer === "" ? [] : pointer.slice(1).split("/").map(t => t.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, token)) return { present: false };
    if (Array.isArray(node) && !/^(0|[1-9][0-9]*)$/.test(token)) return { present: false };
    node = (node as Record<string, unknown>)[token];
  }
  return { present: true, value: node };
}

export async function pollJsonWatch(get: Get, source: Fields & { pointers: string[] }, cursor: string | undefined, initial: Initial, signal: AbortSignal, name?: string): Promise<PollResult> {
  const body = await jsonGet(get, new URL(source.url), source.headers, signal);
  const values = source.pointers.length ? source.pointers.map(path => ({ path, ...select(body, path) })) : [{ path: "", present: true, value: body }];
  const hashes = values.map(value => digest(value));
  const old = cursor ? JSON.parse(cursor) as { hashes: string[]; generation: number } : undefined;
  const changed = values.filter((_, i) => hashes[i] !== old?.hashes[i]);
  if (old && !changed.length) return { items: [], cursor };
  const generation = (old?.generation ?? 0) + 1;
  const next = JSON.stringify({ hashes, generation });
  if (!old && initial === "new") return { items: [], cursor: next };
  const text = source.pointers.length ? changed.map(v => `${v.path || "/ (root)"}: ${v.present ? canonical(v.value) : "[missing]"}`).join("\n") : canonical(body);
  // Which inbox, by its name (a bot told "JSON changed" alone cannot tell which); never its address.
  const which = name ? ` · «${name}»` : "";
  return { cursor: next, items: [{ id: digest([hashes, generation]), title: `${old ? "JSON changed" : "Current JSON snapshot"}${which}`.slice(0, 300), metadata: { mode: source.pointers.length ? "fields" : "whole", changedPaths: changed.map(v => v.path), generation }, text: text.length > 16000 ? text.slice(0, 15960) + "\n[Preview truncated]" : text }] };
}

// ---- health check --------------------------------------------------------------------------------------------------

export async function pollHealth(get: Get, source: Fields & { timeoutMs: number; failures: number; expectedStatus: number }, cursor: string | undefined, initial: Initial, signal: AbortSignal, name?: string): Promise<PollResult> {
  let httpStatus: number | null = null;
  let healthy = false, detail = "Request failed or timed out";
  const start = Date.now();
  try {
    const response = await get(source.url, { headers: source.headers, signal: AbortSignal.any([signal, AbortSignal.timeout(source.timeoutMs)]) });
    httpStatus = response.status;
    healthy = response.status === source.expectedStatus;
    detail = `HTTP ${response.status}; expected ${source.expectedStatus}; ${Date.now() - start} ms`;
    await response.body?.cancel();
  } catch (error) {
    if (signal.aborted) throw new SourceError("Poll cancelled");
    // Its address refused by Household (unavailable, moved): no observation of the site, said as Household says it.
    // Anything else (no answer, a name that did not resolve now) is a failed check.
    if (refusedAddress(error)) throw new Passed(error);
  }
  const old = cursor ? JSON.parse(cursor) as { state: "up" | "down"; failures: number; generation: number } : undefined;
  const failures = healthy ? 0 : Math.min(source.failures, (old?.failures ?? 0) + 1);
  // Default baseline is up: a site already down on setup must still alert after the threshold.
  const state = healthy ? "up" : failures >= source.failures ? "down" : old?.state ?? "up";
  const changed = state !== (old?.state ?? "up");
  const emit = changed || (!old && initial === "latest" && healthy);
  const generation = (old?.generation ?? 0) + (emit ? 1 : 0);
  // Which check, by its inbox's name (two health checks must not read alike), and what it answered; never its address.
  const which = `Health check${name ? ` «${name}»` : ""}`;
  const answer = httpStatus === null ? "no answer" : `HTTP ${httpStatus}`;
  return { baselineHandled: true, cursor: JSON.stringify({ state, failures, generation }), items: emit ? [{
    id: digest([state, generation]), title: `${which} ${state === "down" ? `is down (${answer})` : old?.state === "down" ? "is back" : "is healthy"}`.slice(0, 300),
    metadata: { state, httpStatus, expectedStatus: source.expectedStatus, latencyMs: Date.now() - start, timeoutMs: source.timeoutMs, consecutiveFailures: failures, reason: httpStatus === null ? "network_or_timeout" : healthy ? "expected_status" : "unexpected_status" },
    text: `${detail}\n${state === "down" ? `${failures} consecutive failed checks.` : "Health check passed."}`,
  }] : [] };
}

/**
 * Whether a request's failure is Household's refusal of the address (unavailable, moved since its save: `fetchOwned`
 * rejects with `refused: true`): a health check reports no observation then, rather than a site down.
 */
const refusedAddress = (error: unknown): boolean => !!error && typeof error === "object" && (error as { refused?: unknown }).refused === true;

// ---- feeds (RSS, Atom, RDF), over Household's XML reading ----------------------------------------------------------

/** The child elements of `node` named `name` (as the parser keeps them: one, or a list of the same-named ones). */
const all = (node: XmlNode | undefined, name: string): XmlNode[] => node ? node.children.filter((child) => child.name === name) : [];
/**
 * An element's text as the feeds were always read: an element with no children, its own text; else each child's text
 * (same-named ones together, in the parser's order), then its own, joined by spaces.
 */
export const textOf = (node: XmlNode | undefined): string => {
  if (!node) return "";
  if (node.children.length === 0) return node.text;
  return [...node.children.map(textOf), ...(node.text !== "" ? [node.text] : [])].join(" ");
};
/** The text of same-named elements, each's joined by spaces (one: its own; none: ""), as the feeds were read. */
const textAll = (nodes: readonly XmlNode[]): string => nodes.map(textOf).join(" ");
const plain = (nodes: readonly XmlNode[]) => textAll(nodes).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
/** An absolute http(s) address `value` gives, against `base` if it is relative (none without one). */
const absolute = (value: unknown, base?: string): string | undefined => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try { const url = new URL(value.trim(), base); return ["http:", "https:"].includes(url.protocol) ? url.href : undefined; } catch { return undefined; }
};
/** A feed cursor's version: 2 marks every entry of the feed seen on its first check. */
const CURSOR_VERSION = 2;
/** The elements of the first of `names` an element has (`summary`, else `description`, …), as the feeds were read (`a ?? b`). */
const firstOf = (node: XmlNode, ...names: string[]): XmlNode[] => {
  for (const name of names) { const found = all(node, name); if (found.length) return found; }
  return [];
};
/** Whether an element is something, as the parser's model read it: one with no attribute, child or text was an empty string. */
const something = (node: XmlNode | undefined): node is XmlNode => !!node && (node.children.length > 0 || Object.keys(node.attrs).length > 0 || node.text !== "");
/** An element the parser kept as text alone (no attribute, no child): what a channel's own link was read as. */
const bare = (node: XmlNode) => Object.keys(node.attrs).length === 0 && node.children.length === 0;
/** The first link of `links` that is the alternate one (no `rel`, or `alternate`). */
const alternate = (links: readonly XmlNode[]) => links.find((link) => !link.attrs.rel || link.attrs.rel === "alternate");

export async function pollFeed(get: Get, xml: PluginLib["xml"], source: Fields, cursor: string | undefined, initial: Initial, signal: AbortSignal): Promise<PollResult> {
  const response = await fetched(get, source.url, source.headers, AbortSignal.any([signal, AbortSignal.timeout(20000)]));
  if (!response.ok) { await response.body?.cancel(); throw new SourceError(`Source returned HTTP ${response.status}`); }
  const text = await readText(response);
  let document: XmlNode;
  try { document = xml.parse(text, { maxBytes: 2_000_000 * 4 }); } catch { throw new SourceError("Expected valid RSS or Atom XML without a DTD"); }
  const feedNodes = all(document, "feed"), rss = all(document, "rss")[0], rdf = all(document, "RDF")[0];
  const feed = feedNodes[0];
  // An empty element (`<feed/>`, `<channel/>`: no attribute, no child, no text) is no feed, as the parser's model read it
  // (an empty string): a placeholder answer is refused, never taken for an empty feed's baseline (P5.6 review M4).
  const atom = something(feed);
  // As the parser's model read it: one channel is the channel; several are no one channel (their items not read).
  const channels = all(rss, "channel");
  const channel = channels.length === 1 ? channels[0] : undefined;
  if (!atom && !(channels.length > 1 || something(channel)) && !something(rdf)) throw new SourceError("Expected an RSS or Atom feed");
  const channelItems = channel ? all(channel, "item") : [];
  const entries = atom ? all(feed, "entry") : channelItems.length ? channelItems : all(rdf, "item");
  // Relative links resolve against the site the feed declares (Atom's `xml:base` or alternate link, RSS's channel link),
  // never against the address it was fetched from: that is the inbox's, and bots never get it. None declared: dropped.
  const rdfChannels = all(rdf, "channel");
  const site = atom
    ? absolute(feed!.attrs.base) ?? absolute(alternate(all(feed, "link"))?.attrs.href)
    : absolute((channel ? all(channel, "link") : rss && channels.length ? [] : rdfChannels.length === 1 ? all(rdfChannels[0], "link") : []).filter(bare).map((link) => link.text).find((link) => link.trim() !== ""));
  if (entries.length > 5000) throw new SourceError("Feed exceeds 5,000 entries");
  const previous = cursor ? JSON.parse(cursor) as { v?: number; seen: string[]; newest?: number } : { seen: [] };
  const seen = new Set(previous.seen);
  const legacy = !!cursor && previous.v !== CURSOR_VERSION;
  const ids: string[] = [];
  /** When the newest entry of the feed was published, as far as it says (-Infinity: it does not). */
  let newest = -Infinity;
  // Entries not seen yet, in feed order, with when they were published (NaN when the feed does not say).
  const fresh: { item: InboxItem; at: number; order: number }[] = [];
  for (const [order, entry] of entries.entries()) {
    const title = plain(all(entry, "title")).slice(0, 300) || "Feed entry";
    const body = plain(firstOf(entry, "summary", "description", "encoded", "content")).slice(0, 16000);
    const rawLink = atom ? alternate(all(entry, "link"))?.attrs.href : textAll(all(entry, "link"));
    let url: string | undefined;
    const base = absolute(entry.attrs.base, site) ?? site;
    try { const u = new URL(String(rawLink), base); if (rawLink && ["http:", "https:"].includes(u.protocol) && !u.username && !u.password) { u.hash = ""; if (u.href.length <= 2048) url = u.href; } } catch { /* no link */ }
    const entryId = textAll(firstOf(entry, "id", "guid"));
    const id = digest(entryId || url || [title, body, textAll(firstOf(entry, "published", "pubDate"))]);
    ids.push(id);
    const at = Date.parse(textAll(firstOf(entry, "published", "pubDate", "updated")));
    if (Number.isFinite(at)) newest = Math.max(newest, at);
    if (seen.has(id)) continue;
    fresh.push({ order, at, item: { id, title, text: body, metadata: { entryId: entryId.slice(0, 512), author: plain(firstOf(entry, "author", "creator")).slice(0, 500), categories: all(entry, "category").slice(0, 20).map(c => String(c.attrs.term ?? plain([c])).slice(0, 100)), format: atom ? "atom" : "rss" }, ...(url ? { url } : {}), ...(Number.isFinite(at) ? { occurredAt: new Date(at).toISOString() } : {}) } });
  }
  // The first check takes the feed as it is: everything in it is seen from now on, and only its newest entries come
  // (`latest`: up to 50) or none (`new`). After that, entries new since the last check come oldest first, at most 50
  // a check; the rest stay unseen for the next one, so a burst arrives whole and in order.
  const newestFirst = (a: typeof fresh[number], b: typeof fresh[number]) => (Number.isFinite(b.at) ? b.at : -Infinity) - (Number.isFinite(a.at) ? a.at : -Infinity) || a.order - b.order;
  const oldestFirst = (a: typeof fresh[number], b: typeof fresh[number]) => newestFirst(b, a);
  let taken: typeof fresh;
  // A cursor of an earlier Household (no `v`) may hold a feed's archive unseen, which it brought 50 a check: with a
  // backlog (more than a check's 50) it is taken as a first check, quietly; without one it is a check like any other.
  // A long feed of which nothing is recognised (its ids changed, or it turned over whole since the last check): only
  // what was published after the newest entry seen before comes (newest 50); without dates, nothing, quietly.
  const baseline = !cursor || (legacy && fresh.length > 50);
  const unrecognised = !baseline && !legacy && entries.length > 50 && fresh.length === entries.length;
  if (baseline || unrecognised) {
    for (const entry of fresh) seen.add(entry.item.id);
    const since = previous.newest;
    const wanted = !cursor ? (initial === "latest" ? fresh : []) : unrecognised && typeof since === "number" ? fresh.filter(entry => Number.isFinite(entry.at) && entry.at > since) : [];
    taken = [...wanted].sort(newestFirst).slice(0, 50).sort(oldestFirst);
  } else {
    taken = [...fresh].sort(oldestFirst).slice(0, 50);
    for (const entry of taken) seen.add(entry.item.id);
  }
  const items = taken.map(entry => entry.item);
  // Kept: every id still in the feed (at most 5,000), then as many of the ones gone from it as fit. Dropping the
  // oldest ones first would forget what a sliding feed still shows and bring it again.
  const inFeed = new Set(ids);
  const kept = [...seen].filter(id => inFeed.has(id));
  const room = 5000 - kept.length;
  const gone = room > 0 ? [...seen].filter(id => !inFeed.has(id)).slice(-room) : [];
  const latest = Math.max(newest, previous.newest ?? -Infinity);
  return { items, cursor: JSON.stringify({ v: CURSOR_VERSION, seen: [...gone, ...kept], ...(Number.isFinite(latest) ? { newest: latest } : {}) }) };
}

// ---- the HTTP poller contract, Grafana alerts, Datadog monitors -----------------------------------------------------

/** An alert's state as a cursor keeps it and an event's facts compare it: one of a fixed set, never a source's own words. */
export type AlertState = "firing" | "warn" | "ok" | "no-data" | "suppressed" | "unknown";
export function alertState(state: unknown): AlertState {
  const said = String(state).trim().toLowerCase();
  if (["active", "alert", "alerting", "firing"].includes(said)) return "firing";
  if (["warn", "warning"].includes(said)) return "warn";
  if (["ok", "normal", "inactive", "resolved"].includes(said)) return "ok";
  if (["no data", "nodata", "no-data"].includes(said)) return "no-data";
  if (["suppressed", "silenced"].includes(said)) return "suppressed";
  return "unknown";
}

/**
 * An alert's key as a cursor keeps it and an event names it (`alert`): opaque, keyed by its inbox's own secret (`scope`,
 * Household's, from its install key, by workspace and inbox), never the source's key itself nor anything a bot can guess.
 * Byte for byte Household's (`infra/inbox-pollers.ts`, which the upgrade's migration of kept cursors still uses).
 */
export const alertKey = (scope: string, key: string) => createHmac("sha256", `inbox-alert\0${scope}`).update(key).digest("hex").slice(0, 32);

type Snapshot = Record<string, { state: string; title: string; text: string; metadata?: InboxItem["metadata"] }>;
/**
 * A snapshot's cursor: each alert's opaque key and its state from the fixed set, nothing a source said; `tag`, the scope
 * its keys were made under (opaque too). `rebaseline`: read under another scope (a restore without its install's key).
 */
type AlertCursor = { v: 2; tag?: string; entries: Record<string, { state: AlertState }>; generation: number; rebaseline?: true };
const scopeTag = (scope: string) => alertKey(scope, "\0scope");
const snapshotCursor = (entries: Record<string, { state: AlertState }>, generation: number, scope: string) => JSON.stringify({ v: 2, tag: scopeTag(scope), entries, generation } satisfies AlertCursor);

function readAlertCursor(cursor: string | undefined, scope: string): AlertCursor {
  if (!cursor) return { v: 2, entries: {}, generation: 0 };
  const parsed = JSON.parse(cursor) as { v?: number; entries?: Record<string, { state?: unknown }>; generation?: number };
  const generation = typeof parsed.generation === "number" ? parsed.generation : 0;
  const tag = (parsed as { tag?: unknown }).tag;
  // Made under another scope: nothing in it is these alerts' (a new install key), so nothing of it is compared.
  if (parsed.v === 2 && tag !== undefined && tag !== scopeTag(scope)) return { v: 2, entries: {}, generation, rebaseline: true };
  if (parsed.v === 2) return { v: 2, entries: Object.fromEntries(Object.entries(parsed.entries ?? {}).map(([key, entry]) => [key, { state: alertState(entry?.state) }])), generation };
  return { v: 2, entries: Object.fromEntries(Object.entries(parsed.entries ?? {}).map(([key, entry]) => [alertKey(scope, key), { state: alertState(entry?.state) }])), generation };
}

/**
 * A complete monitor snapshot yields transitions, including disappearance, never a repeated firing every tick. An event
 * says what the source says now (masked by Household as it comes in) and, of before, only the state from the fixed set;
 * an alert gone is named by its opaque key (`alert`, which its earlier events' facts carry too).
 */
export function transitions(current: Snapshot, cursor: string | undefined, scope: string): PollResult {
  const old = readAlertCursor(cursor, scope);
  const generation = old.generation + 1;
  const now = Object.fromEntries(Object.entries(current).map(([key, value]) => [alertKey(scope, key), { value, state: alertState(value.state) }]));
  // Kept under another scope: the alerts now are the baseline, quietly (no false activations nor clearances).
  if (old.rebaseline) return { items: [], cursor: snapshotCursor(Object.fromEntries(Object.entries(now).map(([alert, { state }]) => [alert, { state }])), generation, scope) };
  const items: InboxItem[] = [];
  for (const [alert, { value, state }] of Object.entries(now)) {
    if (old.entries[alert]?.state !== state) items.push({ id: digest([alert, state, generation]), title: `${value.state}: ${value.title}`.slice(0, 300), text: value.text.slice(0, 16000), metadata: { ...value.metadata, alert, state: value.state, previousState: old.entries[alert]?.state ?? null } });
  }
  for (const [alert, entry] of Object.entries(old.entries)) {
    if (!now[alert]) items.push({ id: digest([alert, "cleared", generation]), title: "An alert is no longer active", metadata: { alert, state: "absent", previousState: entry.state }, text: "This alert is no longer present in the source's active-alert snapshot (it may be resolved or removed). Its earlier events carry the same alert key." });
  }
  const kept = Object.fromEntries(Object.entries(now).map(([alert, { state }]) => [alert, { state }]));
  // Keep the old entries for changes beyond this batch, so they are emitted on the next poll.
  if (items.length > 50) {
    const merged = { ...old.entries };
    let count = 0;
    for (const [alert, { state }] of Object.entries(now)) if (old.entries[alert]?.state !== state && count++ < 50) merged[alert] = { state };
    for (const alert of Object.keys(old.entries)) if (!now[alert] && count++ < 50) delete merged[alert];
    return { items: items.slice(0, 50), cursor: snapshotCursor(merged, generation, scope) };
  }
  return { items, cursor: snapshotCursor(kept, generation, scope) };
}

/** The shapes the HTTP contract, Grafana and Datadog answer with (checked; anything else is refused in fixed words). */
function answers(z: PluginLib["z"]) {
  // An item as Household takes one (core's `inboxItemSchema`): what the contract has always checked its items against.
  const endpoint = z.string().trim().max(2048).refine(value => {
    try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && !u.hash; } catch { return false; }
  }, "Use an HTTP(S) URL without embedded credentials or fragment");
  const metadata = z.record(z.string(), z.json()).refine(value => {
    const stack: [unknown, number][] = [[value, 0]];
    while (stack.length) { const [node, depth] = stack.pop()!; if (depth > 8) return false; if (node && typeof node === "object") for (const child of Object.values(node)) stack.push([child, depth + 1]); }
    return new TextEncoder().encode(JSON.stringify(value)).length <= 16384;
  }, "Metadata must be a JSON object up to 16 KiB and 8 levels deep");
  const item = z.strictObject({ id: z.string().min(1).max(512), title: z.string().max(300), text: z.string().max(16000), url: endpoint.optional(), metadata: metadata.optional(), occurredAt: z.string().datetime({ offset: true }).optional() });
  return {
    http: z.strictObject({ version: z.literal(1), items: z.array(item).max(50), nextCursor: z.string().max(4096).optional() }),
    alerts: z.array(z.object({ fingerprint: z.string().max(128), startsAt: z.string().max(100), labels: z.record(z.string(), z.string()), annotations: z.record(z.string(), z.string()).default({}), status: z.object({ state: z.string().max(100) }) })).max(1000),
    monitor: z.object({ id: z.number(), name: z.string(), overall_state: z.string(), message: z.string().optional() }),
  };
}

async function pollHttp(get: Get, z: PluginLib["z"], source: Fields, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
  const url = new URL(source.url);
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  url.searchParams.set("limit", "50");
  const parsed = answers(z).http.safeParse(await jsonGet(get, url, source.headers, signal));
  if (!parsed.success) throw new SourceError("Invalid inbox response: expected version: 1, items (up to 50), and optional nextCursor. See the HTTP poller contract.");
  return { items: parsed.data.items as InboxItem[], cursor: parsed.data.nextCursor ?? cursor };
}

async function pollGrafana(get: Get, z: PluginLib["z"], source: Fields, cursor: string | undefined, initial: Initial, signal: AbortSignal, scope: string): Promise<PollResult> {
  const url = new URL(source.url);
  url.pathname = url.pathname.replace(/\/$/, "") + "/api/alertmanager/grafana/api/v2/alerts";
  url.search = "";
  const parsed = answers(z).alerts.safeParse(await jsonGet(get, url, source.headers, signal));
  if (!parsed.success) throw new SourceError("Invalid Grafana alert snapshot (maximum 1,000 alerts)");
  const snapshot: Snapshot = Object.fromEntries(parsed.data.map(a => [a.fingerprint + ":" + a.startsAt, { metadata: { fingerprint: a.fingerprint, startsAt: a.startsAt, labels: Object.fromEntries(Object.entries(a.labels).slice(0, 30).map(([k, v]) => [k.slice(0, 100), v.slice(0, 200)])) }, state: a.status.state, title: a.labels.alertname ?? "Grafana alert", text: [a.annotations.summary, a.annotations.description, JSON.stringify(a.labels)].filter(Boolean).join("\n").slice(0, 16000) }]));
  // A first baseline must consume the whole snapshot, not backfill remaining pages later.
  if (!cursor && initial === "new") return { items: [], cursor: snapshotCursor(Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [alertKey(scope, key), { state: alertState(value.state) }])), 0, scope) };
  return transitions(snapshot, cursor, scope);
}

async function pollDatadog(get: Get, z: PluginLib["z"], source: Fields & { monitor: string }, cursor: string | undefined, initial: Initial, signal: AbortSignal, scope: string): Promise<PollResult> {
  const url = new URL(source.url);
  url.pathname = url.pathname.replace(/\/$/, "") + "/api/v1/monitor/" + source.monitor;
  url.search = "";
  const parsed = answers(z).monitor.safeParse(await jsonGet(get, url, source.headers, signal));
  if (!parsed.success) throw new SourceError("Invalid Datadog monitor response");
  const m = parsed.data;
  const snapshot: Snapshot = { [String(m.id)]: { metadata: { monitorId: m.id }, state: m.overall_state, title: m.name, text: m.message ?? m.overall_state } };
  if (!cursor && initial === "new") return { items: [], cursor: snapshotCursor(Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [alertKey(scope, key), { state: alertState(value.state) }])), 0, scope) };
  return transitions(snapshot, cursor, scope);
}

// ---- the kinds as Household calls them ------------------------------------------------------------------------------

/** One poll of `source` of its kind: what it says, or a failure in words (its own fixed ones, Household's of a request, or the generic line). */
export async function pollSource(get: Get, lib: Pick<PluginLib, "z" | "xml" | "userError">, source: Fields, cursor: string | undefined, initial: Initial, signal: AbortSignal, name: string | undefined, scope: string): Promise<PollResult> {
  try {
    switch (source.kind as HttpKind) {
      case "rss": return await pollFeed(get, lib.xml, source, cursor, initial, signal);
      case "health": return await pollHealth(get, source as Fields & { timeoutMs: number; failures: number; expectedStatus: number }, cursor, initial, signal, name);
      case "json-watch": return await pollJsonWatch(get, source as Fields & { pointers: string[] }, cursor, initial, signal, name);
      case "http": return await pollHttp(get, lib.z, source, cursor, signal);
      case "grafana": return await pollGrafana(get, lib.z, source, cursor, initial, signal, scope);
      case "datadog": return await pollDatadog(get, lib.z, source as Fields & { monitor: string }, cursor, initial, signal, scope);
      default: throw new SourceError("This kind of source is not one this plugin reads");
    }
  } catch (error) {
    if (signal.aborted) throw lib.userError("Poll cancelled");
    if (error instanceof Passed) throw error.error;
    if (error instanceof SourceError) throw lib.userError(error.message);
    throw lib.userError(POLL_FAILED);
  }
}


/**
 * The kinds' contributions (grant inbox-source): each poll and connection test over `fetchOwned` (the address the owner
 * typed for the inbox polled, screened and pinned by Household; a test's draft for its call alone).
 * A health check's test checks once and says how it answered (its state untouched, as a first check that counts one
 * failure as down); any other reads without acknowledging.
 */
export function inboxSources(fetchOwned: (url: string | URL, init: { headers: Record<string, string>; signal: AbortSignal; timeoutMs: number }) => Promise<Response>, lib: Pick<PluginLib, "z" | "xml" | "userError">): InboxSourceContribution[] {
  // Never a redirect followed (fetchOwned gives a 3xx back): each kind judges the status it got, as it judges any (a
  // feed "Source returned HTTP 301"; a health check against its expected status), never a failure of the plugin's.
  const get: Get = (url, init) => fetchOwned(url, { headers: init.headers, signal: init.signal, timeoutMs: 300_000 });
  return HTTP_KINDS.map((kind): InboxSourceContribution => ({
    kind,
    poll: (source, cursor, initial, signal, name, scope) => pollSource(get, lib, source as Fields, cursor, initial, signal, name, scope),
    test: (source, signal, name) => {
      const fields = source as Fields;
      return pollSource(get, lib, kind === "health" ? { ...fields, failures: 1 } : fields, undefined, kind === "health" ? "latest" : "new", signal, name, "");
    },
  }));
}
