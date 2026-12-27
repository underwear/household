// Core's feed, health and JSON readers as P5.5 shipped them (src/infra/inbox-pollers/watchers.ts at 085f7a5c), kept
// verbatim as a fixture: plugin Inboxes' readers (src/plugins/inbox/sources.ts) must give byte for byte what these gave.
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { InboxPollError, type InboxItem, type PollResult, type PollSource } from "../../../src/core/house-inboxes";
import { canonical, digest, directFetch, jsonGet, readText, type SourceFetch } from "./common";

type Source<K extends PollSource["kind"]> = Extract<PollSource, { kind: K }>;
type Initial = "new" | "latest";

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
export async function pollJsonWatch(source: Source<"json-watch">, cursor: string | undefined, initial: Initial, signal: AbortSignal, name?: string, _scope?: string, get: SourceFetch = directFetch): Promise<PollResult> {
  const body = await jsonGet(new URL(source.url), source.headers, signal, get);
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

export async function pollHealth(source: Source<"health">, cursor: string | undefined, initial: Initial, signal: AbortSignal, name?: string, _scope?: string, get: SourceFetch = directFetch): Promise<PollResult> {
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
    if (signal.aborted) throw new InboxPollError("Poll cancelled");
    // Its address refused by Household (unavailable, moved): no observation of the site, said as it is. Anything else
    // (no answer, a name that did not resolve now) is a failed check.
    if (error instanceof InboxPollError) throw error;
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

const list = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
/** A field of a parsed XML element (its child elements, `@_` attributes); a text node has none. */
const field = (node: unknown, key: string): unknown => typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : undefined;
const textOf = (value: unknown): string => typeof value === "string" || typeof value === "number" ? String(value) : value && typeof value === "object" ? Object.entries(value).filter(([k]) => !k.startsWith("@_")).map(([, v]) => list(v).map(textOf).join(" ")).join(" ") : "";
const plain = (value: unknown) => textOf(value).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
/** An absolute http(s) address `value` gives, against `base` if it is relative (none without one). */
const absolute = (value: unknown, base?: string): string | undefined => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try { const url = new URL(value.trim(), base); return ["http:", "https:"].includes(url.protocol) ? url.href : undefined; } catch { return undefined; }
};
/** A feed cursor's version: 2 marks every entry of the feed seen on its first check. */
const CURSOR_VERSION = 2;

export async function pollFeed(source: Source<"rss">, cursor: string | undefined, initial: Initial, signal: AbortSignal, _name?: string, _scope?: string, get: SourceFetch = directFetch): Promise<PollResult> {
  const response = await get(source.url, { headers: source.headers, signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
  if (!response.ok) { await response.body?.cancel(); throw new InboxPollError(`Source returned HTTP ${response.status}`); }
  const xml = await readText(response);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) throw new InboxPollError("Expected valid RSS or Atom XML without a DTD");
  const parsed = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, parseAttributeValue: false }).parse(xml);
  const atom = !!parsed.feed;
  if (!atom && !parsed.rss?.channel && !parsed.RDF) throw new InboxPollError("Expected an RSS or Atom feed");
  const entries = list(atom ? parsed.feed.entry : parsed.rss?.channel?.item ?? parsed.RDF?.item);
  // Relative links resolve against the site the feed declares (Atom's `xml:base` or alternate link, RSS's channel link),
  // never against the address it was fetched from: that is the inbox's, and bots never get it. None declared: dropped.
  const site = atom
    ? absolute(field(parsed.feed, "@_base")) ?? absolute(field(list(field(parsed.feed, "link")).find(l => !field(l, "@_rel") || field(l, "@_rel") === "alternate"), "@_href"))
    : absolute(list(parsed.rss?.channel?.link ?? parsed.RDF?.channel?.link).find(l => typeof l === "string" && l.trim() !== ""));
  if (entries.length > 5000) throw new InboxPollError("Feed exceeds 5,000 entries");
  const previous = cursor ? JSON.parse(cursor) as { v?: number; seen: string[]; newest?: number } : { seen: [] };
  const seen = new Set(previous.seen);
  const legacy = !!cursor && previous.v !== CURSOR_VERSION;
  const ids: string[] = [];
  /** When the newest entry of the feed was published, as far as it says (-Infinity: it does not). */
  let newest = -Infinity;
  // Entries not seen yet, in feed order, with when they were published (NaN when the feed does not say).
  const fresh: { item: InboxItem; at: number; order: number }[] = [];
  for (const [order, entry] of entries.entries()) {
    const of = (key: string) => field(entry, key);
    const title = plain(of("title")).slice(0, 300) || "Feed entry";
    const body = plain(of("summary") ?? of("description") ?? of("encoded") ?? of("content")).slice(0, 16000);
    const rawLink = atom ? field(list(of("link")).find(l => !field(l, "@_rel") || field(l, "@_rel") === "alternate"), "@_href") : textOf(of("link"));
    let url: string | undefined;
    const base = absolute(field(entry, "@_base"), site) ?? site;
    try { const u = new URL(String(rawLink), base); if (rawLink && ["http:", "https:"].includes(u.protocol) && !u.username && !u.password) { u.hash = ""; if (u.href.length <= 2048) url = u.href; } } catch {}
    const id = digest(textOf(of("id") ?? of("guid")) || url || [title, body, textOf(of("published") ?? of("pubDate"))]);
    ids.push(id);
    const at = Date.parse(textOf(of("published") ?? of("pubDate") ?? of("updated")));
    if (Number.isFinite(at)) newest = Math.max(newest, at);
    if (seen.has(id)) continue;
    fresh.push({ order, at, item: { id, title, text: body, metadata: { entryId: textOf(of("id") ?? of("guid")).slice(0,512), author: plain(of("author") ?? of("creator")).slice(0,500), categories: list(of("category")).slice(0,20).map(c => String(field(c, "@_term") ?? plain(c)).slice(0,100)), format: atom ? "atom" : "rss" }, ...(url ? { url } : {}), ...(Number.isFinite(at) ? { occurredAt: new Date(at).toISOString() } : {}) } });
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
