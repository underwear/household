import { createHmac } from "node:crypto";
import type { SourceFetch } from "./inbox-pollers/common";
import { InboxPollError, type PollResult, type PollSource } from "../core/house-inboxes";

/*
 * Core's own inbox pollers: none since P5.9. The http family (feeds, health checks, JSON watchers, the HTTP contract,
 * Grafana, Datadog) is plugin Inboxes' (src/plugins/inbox/sources.ts, P5.6), a Telegram bot's updates the Telegram
 * plugin's (src/plugins/telegram/inbox.ts, P5.7), mailboxes plugin Mail's (src/plugins/mail/sources.ts, P5.9). What
 * stays here of the alert cursors is the upgrade's: it rewrites cursors kept by older releases (`upgradeAlertCursor`,
 * app/migrations.ts) as the plugin reads them.
 */

/**
 * `name`: the inbox's name, which an event may say; never its address. `scope`: the inbox's own secret (the app's, from
 * its install key: `alertScope`). A source of a kind core does not read is refused.
 */
export type Poller = ((source: PollSource, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, name?: string, scope?: string, get?: SourceFetch) => Promise<PollResult>) & { test?: Poller };
export type { SourceFetch } from "./inbox-pollers/common";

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
 * An alert's key as a cursor keeps it and an event names it (`alert`): opaque, keyed by its inbox's own secret
 * (`scope`: from the install key, by workspace and inbox), never the source's key itself nor anything a bot can guess at.
 */
export const alertKey = (scope: string, key: string) => createHmac("sha256", `inbox-alert\0${scope}`).update(key).digest("hex").slice(0, 32);

/**
 * A snapshot's cursor: each alert's opaque key and its state from the fixed set, nothing a source said; `tag`, the
 * scope its keys were made under (opaque too). `rebaseline`: read under another scope (its install's key not this
 * one's: a restore from a backup without it), so what it holds cannot be told apart from what is new.
 */
type AlertCursor = { v: 2; tag?: string; entries: Record<string, { state: AlertState }>; generation: number; rebaseline?: true };
const scopeTag = (scope: string) => alertKey(scope, "\0scope");
const snapshotCursor = (entries: Record<string, { state: AlertState }>, generation: number, scope: string) => JSON.stringify({ v: 2, tag: scopeTag(scope), entries, generation } satisfies AlertCursor);

/**
 * An alert snapshot's cursor as this version keeps it (`AlertCursor`): one kept before (each alert by the source's own
 * key, its state and title as the source said them) has its keys made opaque and its states set to the fixed set, its
 * titles dropped. What the upgrade's migration rewrites kept cursors with, and what a poll reads an old one as.
 */
export function upgradeAlertCursor(cursor: string, scope: string): string {
  const read = readAlertCursor(cursor, scope);
  // Kept under another scope: left as it is, so its first poll still sees that and takes its baseline quietly.
  if (read.rebaseline) return cursor;
  return snapshotCursor(read.entries, read.generation, scope);
}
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
 * Core reads no source kind itself since P5.9 (each is a plugin's: Inboxes', Telegram's, Mail's): a source handed here
 * (no plugin provides its kind) is refused. What stands in for a plugin's code in a test is a `Poller` too.
 */
export const pollInbox: Poller = async (source) => {
  throw new InboxPollError(`Its source kind ${source.kind} is read by a plugin, not here`);
};
pollInbox.test = pollInbox;
